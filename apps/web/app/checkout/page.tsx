import type { Metadata } from 'next';
import Link from 'next/link';
import { productPrice } from '../catalog';
import { cartRequest, type Cart, type CartItem } from '../cart-api';
import { getCurrentUser, kakaoLoginUrl } from '../session';
import { CheckoutForm } from './checkout-form';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: '주문서 | CommerceOps' };

/** 주문할 수 없는 항목마다 고객이 할 일을 알려 줍니다. */
function resolution(item: CartItem) {
  if (item.status === 'unavailable') return '판매가 중지된 상품입니다. 장바구니에서 삭제해 주세요.';
  if (item.status === 'insufficient_stock') {
    return item.stock === 0
      ? '품절되었습니다. 장바구니에서 삭제해 주세요.'
      : `지금 주문할 수 있는 수량은 ${item.stock}개입니다. 장바구니에서 수량을 ${item.stock}개 이하로 바꿔 주세요.`;
  }
  return null;
}

export default async function CheckoutPage() {
  const [user, result] = await Promise.all([getCurrentUser(), cartRequest<Cart>('GET', '')]);

  if (!user || (!result.ok && result.status === 401)) {
    return (
      <>
        <h1>주문서</h1>
        <div className="notice" role="status">
          <p>주문은 로그인한 고객만 할 수 있습니다.</p>
          <a href={kakaoLoginUrl()}>카카오 로그인</a>
        </div>
      </>
    );
  }
  if (!result.ok) {
    return (
      <>
        <h1>주문서</h1>
        <div className="notice" role="alert">
          <p>{result.message}</p>
          <a href="/checkout">다시 시도</a>
        </div>
      </>
    );
  }

  const cart = result.data;
  const blocked = cart.items.filter((item) => item.status !== 'ok');
  const lines = cart.items.filter((item) => item.status === 'ok').map(({ sku, name, quantity, version }) => ({ sku, name, quantity, cartVersion: version }));
  // 결과를 모르는 주문 요청은 브라우저에 있으므로, 장바구니가 비었거나 막혀 있어도 주문 폼은 항상 그립니다.
  // 보류 요청이 있으면 폼이 재시도 안내만 보여 주고 아래 장바구니 요약은 숨깁니다(요약에 그 요청의 예약이 반영됐을 수 있음).
  const summary = cart.items.length === 0 ? (
    <div className="notice" role="status">
      <p>장바구니가 비어 있어 주문할 상품이 없습니다.</p>
      <Link href="/">상품 둘러보기</Link>
    </div>
  ) : (
    <>
      {blocked.length > 0 && (
        <div className="form-error" role="alert">
          <p>주문할 수 없는 상품이 있어 지금은 주문할 수 없습니다. 아래 안내대로 <Link href="/cart">장바구니</Link>를 고친 뒤 다시 확인해 주세요.</p>
        </div>
      )}
      <ul className="cart-items">
        {cart.items.map((item) => {
          const notice = resolution(item);
          return (
            <li key={item.sku} className={notice ? 'cart-item has-problem' : 'cart-item'}>
              <div className="cart-item-head">
                <h2>{item.name}</h2>
                <span>{productPrice.format(item.priceKrw)} × {item.quantity}개 = <strong>{productPrice.format(item.lineTotalKrw)}</strong></span>
              </div>
              {notice && <p className="cart-notice">{notice}</p>}
            </li>
          );
        })}
      </ul>
      <dl className="order-summary" data-testid="checkout-amounts">
        <dt>상품 소계({cart.totalQuantity}개)</dt>
        <dd>{productPrice.format(cart.totalKrw)}</dd>
        <dt>배송비</dt>
        <dd>{cart.shippingFeeKrw === 0 ? '무료' : productPrice.format(cart.shippingFeeKrw)}</dd>
        <dt>예상 합계</dt>
        <dd><strong>{productPrice.format(cart.totalKrw + cart.shippingFeeKrw)}</strong></dd>
      </dl>
      <p className="field-note">
        예상 합계는 현재 가격과 배송비 기준입니다. 주문 금액은 주문할 때 서버가 다시 계산해 확정하며, 주문하면 30분 동안 재고가 예약됩니다. 주문 상세에서 테스트 결제를 진행할 수 있습니다.
      </p>
    </>
  );
  return (
    <>
      <h1>주문서</h1>
      <CheckoutForm userId={user.userId} lines={lines} canOrder={blocked.length === 0 && lines.length > 0} summary={summary} loginUrl={kakaoLoginUrl()} />
    </>
  );
}
