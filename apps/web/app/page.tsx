import Link from 'next/link';
import { Suspense } from 'react';
import { getProducts, productPrice, type Product } from './catalog';
import { ProductImage } from './product-image';

export const dynamic = 'force-dynamic';

async function ProductList() {
  let products: Product[];
  try {
    products = await getProducts();
  } catch (error) {
    console.error('Catalog request failed', error);
    return (
      <>
        <div className="notice" role="alert">
          <p>상품을 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.</p>
          <a href="/">다시 시도</a>
        </div>
      </>
    );
  }

  return (
    <>
      {products.length === 0 ? (
        <p className="notice">판매 중인 상품이 없습니다.</p>
      ) : (
        <ul className="products" aria-label="판매 중인 상품">
          {products.map((product) => (
            <li key={product.sku}>
              <h2>
                <Link className="product-link" href={`/products/${encodeURIComponent(product.sku)}`}>
                  <ProductImage sku={product.sku} />
                  {product.name}
                </Link>
              </h2>
              <p>{product.description}</p>
              <div className="details">
                <strong>{productPrice.format(product.priceKrw)}</strong>
                <span className={product.stock > 0 ? 'available' : 'sold-out'}>
                  {product.stock > 0 ? '구매 가능' : '품절'}
                </span>
              </div>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

const loginMessages: Record<string, string> = {
  failed: '카카오 로그인을 완료하지 못했습니다. 다시 시도해 주세요.',
  unavailable: '카카오 로그인이 아직 설정되지 않았습니다. 상품은 로그인 없이 볼 수 있습니다.',
};

export default async function ProductsPage({ searchParams }: PageProps<'/'>) {
  const { login, logout } = await searchParams;
  const loginMessage = logout === 'failed'
    ? '로그아웃하지 못했습니다. 잠시 후 다시 시도해 주세요.'
    : typeof login === 'string' ? loginMessages[login] : undefined;
  return (
    <>
      <h1>상품 목록</h1>
      {loginMessage && <p className="notice" role="alert">{loginMessage}</p>}
      <Suspense fallback={<p role="status">상품을 불러오는 중입니다.</p>}>
        <ProductList />
      </Suspense>
    </>
  );
}
