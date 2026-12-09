import Link from 'next/link';
import { notFound } from 'next/navigation';
import { setCartQuantity } from '../../cart/actions';
import { QuantityForm } from '../../cart/quantity-form';
import { cartRequest, MAX_CART_QUANTITY, type Cart } from '../../cart-api';
import { getProduct, productPrice, type Product } from '../../catalog';
import { ProductImage } from '../../product-image';
import { getCurrentUser, kakaoLoginUrl } from '../../session';

export const dynamic = 'force-dynamic';

const loginPrompt = () => <p className="cart-panel"><a href={kakaoLoginUrl()}>카카오 로그인</a>하면 장바구니에 담을 수 있습니다.</p>;

/**
 * 로그인 고객에게만 담기 폼을 보여 줍니다. 이미 담았으면 담은 수량을 기본값으로 두고 수량을 바꾸게 합니다.
 * 장바구니 조회에 실패하면 담은 수량을 모르므로 폼을 숨깁니다. 폼을 보이면 기본값 1이 담은 수량을 덮어쓸 수 있습니다.
 */
async function CartPanel({ product, added }: { product: Product; added?: string }) {
  if (product.stock === 0) return null;
  const user = await getCurrentUser();
  if (!user) return loginPrompt();
  const cart = await cartRequest<Cart>('GET', '');
  if (!cart.ok) {
    if (cart.status === 401) return loginPrompt();
    return (
      <div className="cart-panel notice" role="alert">
        <p>장바구니를 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.</p>
        <a href={`/products/${encodeURIComponent(product.sku)}`}>다시 시도</a>
      </div>
    );
  }
  const inCart = cart.data.items.find((item) => item.sku === product.sku)?.quantity;
  const max = Math.min(product.stock, MAX_CART_QUANTITY);
  return (
    <section className="cart-panel" aria-label="장바구니 담기">
      {added && inCart !== undefined && (
        <p className="notice" role="status">장바구니에 {inCart}개 담았습니다. <Link href="/cart">장바구니 보기</Link></p>
      )}
      {!added && inCart !== undefined && <p>장바구니에 {inCart}개 담겨 있습니다. <Link href="/cart">장바구니 보기</Link></p>}
      <QuantityForm
        action={setCartQuantity.bind(null, product.sku, 'product')}
        quantity={Math.min(inCart ?? 1, max)}
        max={max}
        label={inCart === undefined ? '장바구니에 담기' : '담은 수량 변경'}
        pendingLabel="담는 중…"
      />
    </section>
  );
}

export default async function ProductPage({ params, searchParams }: PageProps<'/products/[sku]'>) {
  const { sku } = await params;
  const { added } = await searchParams;
  let product: Product | null;

  try {
    product = await getProduct(sku);
  } catch (error) {
    console.error('Catalog detail request failed', error);
    return (
      <>
        <Link href="/">상품 목록으로</Link>
        <h1 className="detail-title">상품 상세</h1>
        <div className="notice" role="alert">
          <p>상품을 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.</p>
          <a href={`/products/${encodeURIComponent(sku)}`}>다시 시도</a>
        </div>
      </>
    );
  }

  if (!product) notFound();

  return (
    <>
      <Link href="/">상품 목록으로</Link>
      <article className="product-detail">
        <h1>{product.name}</h1>
        <ProductImage sku={product.sku} detail />
        <p>{product.description}</p>
        <div className="details">
          <strong>{productPrice.format(product.priceKrw)}</strong>
          <span className={product.stock > 0 ? 'available' : 'sold-out'}>
            {product.stock > 0 ? '구매 가능' : '품절'}
          </span>
        </div>
        <CartPanel product={product} added={typeof added === 'string' ? added : undefined} />
      </article>
    </>
  );
}
