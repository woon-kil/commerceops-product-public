import type { Metadata } from 'next';
import Link from 'next/link';
import { productPrice } from '../catalog';
import { cartRequest, MAX_CART_QUANTITY, type Cart, type CartItem } from '../cart-api';
import { kakaoLoginUrl } from '../session';
import { removeCartItem, setCartQuantity } from './actions';
import { QuantityForm, RemoveForm } from './quantity-form';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: '장바구니 | CommerceOps' };

function itemNotice(item: CartItem) {
  if (item.status === 'unavailable') return '판매가 중지된 상품입니다. 합계에서 제외했습니다. 삭제해 주세요.';
  if (item.status === 'insufficient_stock') {
    return item.stock === 0
      ? '품절되었습니다. 합계에서 제외했습니다. 삭제해 주세요.'
      : `재고가 ${item.stock}개뿐입니다. 합계에서 제외했습니다. 수량을 ${item.stock}개 이하로 바꿔 주세요.`;
  }
  return null;
}

export default async function CartPage({ searchParams }: PageProps<'/cart'>) {
  const { updated, removed } = await searchParams;
  const result = await cartRequest<Cart>('GET', '');

  if (!result.ok) {
    return (
      <>
        <h1>장바구니</h1>
        <div className="notice" role={result.status === 401 ? 'status' : 'alert'}>
          {result.status === 401 ? (
            <>
              <p>장바구니는 로그인한 고객만 사용할 수 있습니다.</p>
              <a href={kakaoLoginUrl()}>카카오 로그인</a>
            </>
          ) : (
            <>
              <p>{result.message}</p>
              <a href="/cart">다시 시도</a>
            </>
          )}
        </div>
      </>
    );
  }

  const cart = result.data;
  const changed = cart.items.find((item) => item.sku === updated);
  return (
    <>
      <h1>장바구니</h1>
      {changed && <p className="notice" role="status">{changed.name} 수량을 {changed.quantity}개로 바꿨습니다.</p>}
      {typeof removed === 'string' && <p className="notice" role="status">상품을 장바구니에서 삭제했습니다.</p>}
      {cart.items.length === 0 ? (
        <div className="notice" role="status">
          <p>장바구니가 비어 있습니다.</p>
          <Link href="/">상품 둘러보기</Link>
        </div>
      ) : (
        <>
          {cart.hasProblems && (
            <p className="form-error" role="alert">재고가 바뀌었거나 판매가 중지된 상품이 있습니다. 아래 안내를 확인해 주세요.</p>
          )}
          <ul className="cart-items">
            {cart.items.map((item) => {
              const notice = itemNotice(item);
              return (
                <li key={item.sku} className={notice ? 'cart-item has-problem' : 'cart-item'}>
                  <div className="cart-item-head">
                    <h2>{item.status === 'unavailable' ? item.name : <Link href={`/products/${encodeURIComponent(item.sku)}`}>{item.name}</Link>}</h2>
                    <span>{productPrice.format(item.priceKrw)} × {item.quantity}개 = <strong>{productPrice.format(item.lineTotalKrw)}</strong></span>
                  </div>
                  {notice && <p className="cart-notice" role="alert">{notice}</p>}
                  <div className="cart-item-actions">
                    {item.status !== 'unavailable' && item.stock > 0 && (
                      <QuantityForm
                        action={setCartQuantity.bind(null, item.sku, 'cart')}
                        quantity={Math.min(item.quantity, item.stock, MAX_CART_QUANTITY)}
                        max={Math.min(item.stock, MAX_CART_QUANTITY)}
                        label="수량 변경"
                        pendingLabel="변경 중…"
                      />
                    )}
                    <RemoveForm action={removeCartItem.bind(null, item.sku)} name={item.name} />
                  </div>
                </li>
              );
            })}
          </ul>
          <p className="cart-total">
            합계 {cart.totalQuantity}개 · <strong>{productPrice.format(cart.totalKrw)}</strong>
          </p>
          <p className="field-note">장바구니에 담아도 재고는 예약되지 않습니다. 주문을 접수하면 재고가 30분간 예약됩니다.</p>
          <p className="checkout-link"><Link href="/checkout">주문서 작성</Link></p>
        </>
      )}
    </>
  );
}
