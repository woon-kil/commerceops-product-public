import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { productPrice } from '../../catalog';
import { getCheckoutRequest, getOrderRequest, trackingStatusLabel } from '../../orders-api';
import { paymentNoticeKind, type PaymentNoticeKind } from '../../payment-return';
import { ORDER_STATUS } from '../status';
import { PayButton } from './pay-button';
import { PaymentStatusCheck } from './payment-status-check';
import { kakaoLoginUrl } from '../../session';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: '주문 상세 | CommerceOps' };

const shippedAt = new Intl.DateTimeFormat('ko-KR', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Seoul' });

export default async function OrderPage({ params, searchParams }: PageProps<'/orders/[orderNo]'>) {
  const [{ orderNo }, { result: outcome, payment, code }] = await Promise.all([params, searchParams]);
  const result = await getOrderRequest(orderNo);
  if (!result.ok) {
    if (result.status === 404) notFound();
    return (
      <>
        <h1>주문 상세</h1>
        <div className="notice" role={result.status === 401 ? 'status' : 'alert'}>
          {result.status === 401 ? (
            <>
              <p>주문은 주문한 고객만 볼 수 있습니다.</p>
              <a href={kakaoLoginUrl()}>카카오 로그인</a>
            </>
          ) : (
            <>
              <p>{result.message}</p>
              {(payment === 'paid' || payment === 'pending' || payment === 'not_payable') && (
                <p data-testid="payment-unverified">결제 결과는 아직 확인하지 못했습니다. 다시 결제하지 말고 주문 상태를 다시 확인해 주세요.</p>
              )}
              <a href={retryHref(orderNo, payment, code)}>다시 시도</a>
            </>
          )}
        </div>
      </>
    );
  }

  const { order } = result;
  const status = ORDER_STATUS[order.status] ?? { label: order.status, detail: '' };
  // 결제창은 결제 대기 주문에서만 엽니다. 결제 값(주문번호·최종 합계)은 API가 서버 저장값으로 돌려줍니다.
  const checkout = order.status === 'PENDING_PAYMENT' ? await getCheckoutRequest(order.orderNo) : undefined;
  const reason = typeof code === 'string' ? code : '';
  return (
    <>
      <h1>주문 상세</h1>
      <Link href="/orders">내 주문 목록</Link>
      {outcome === 'created' && <p className="notice" role="status">주문을 접수했습니다.</p>}
      {outcome === 'existing' && (
        <p className="notice" role="status">이미 저장된 주문을 열었습니다. 같은 주문을 다시 만들거나 재고를 더 예약하지 않았습니다.</p>
      )}
      {outcome === 'address_kept' && (
        <p className="notice" role="status">
          같은 주문 요청이 처음 입력한 배송지로 이미 접수되어 있어, 새로 입력한 배송지는 반영하지 않았습니다. 아래 배송지를 확인해 주세요.
          주문을 다시 만들거나 재고를 더 예약하지 않았습니다.
        </p>
      )}
      <PaymentNotice kind={paymentNoticeKind(payment, order.status)} reason={reason} />
      <dl className="order-summary">
        <dt>주문번호</dt>
        <dd data-testid="order-no">{order.orderNo}</dd>
        <dt>상품 소계</dt>
        <dd data-testid="order-subtotal">{productPrice.format(order.subtotalKrw)}</dd>
        <dt>배송비</dt>
        <dd data-testid="order-shipping-fee">{order.shippingFeeKrw === 0 ? '무료' : productPrice.format(order.shippingFeeKrw)}</dd>
        <dt>최종 합계</dt>
        <dd data-testid="order-total"><strong>{productPrice.format(order.totalKrw)}</strong></dd>
        <dt>상태</dt>
        <dd><span className={`order-status status-${order.status.toLowerCase()}`} data-testid="order-status">{status.label}</span></dd>
      </dl>
      {status.detail && <p className="field-note">{status.detail}</p>}
      {checkout && (checkout.ok ? (
        <PayButton checkout={checkout.checkout} />
      ) : (
        <p className="field-note" data-testid="payment-unavailable">
          {checkout.code === 'PAYMENTS_UNAVAILABLE' ? '테스트 결제가 설정되지 않아 결제창을 열 수 없습니다.' : checkout.message}
        </p>
      ))}
      {order.shipment && (
        <>
          <h2>발송 정보</h2>
          <dl className="order-summary" data-testid="order-shipment">
            <dt>택배사</dt>
            <dd>{order.shipment.carrierName}</dd>
            <dt>운송장 번호</dt>
            <dd>{order.shipment.trackingNumber}</dd>
            <dt>발송 시각</dt>
            <dd>{shippedAt.format(new Date(order.shipment.shippedAt))}</dd>
            <dt>배송 상태</dt>
            <dd data-testid="order-tracking">
              {order.shipment.tracking
                ? `${trackingStatusLabel(order.shipment.tracking.status)} (조회 시각 ${shippedAt.format(new Date(order.shipment.tracking.checkedAt))})`
                : '아직 조회 전입니다.'}
            </dd>
          </dl>
        </>
      )}
      <h2>배송지</h2>
      {order.shipping ? (
        <dl className="order-summary" data-testid="order-shipping">
          <dt>받는 분</dt>
          <dd>{order.shipping.recipientName}</dd>
          <dt>연락처</dt>
          <dd>{order.shipping.phone}</dd>
          <dt>주소</dt>
          <dd>({order.shipping.postalCode}) {order.shipping.address1}{order.shipping.address2 && ` ${order.shipping.address2}`}</dd>
        </dl>
      ) : (
        <p className="field-note" data-testid="order-shipping">배송지 입력 기능 이전에 접수한 주문이라 배송지 정보가 없습니다.</p>
      )}
      <ul className="cart-items">
        {order.items.map((item) => (
          <li key={item.sku} className="cart-item">
            <div className="cart-item-head">
              <h2>{item.name}</h2>
              <span>{productPrice.format(item.unitPriceKrw)} × {item.quantity}개 = <strong>{productPrice.format(item.unitPriceKrw * item.quantity)}</strong></span>
            </div>
          </li>
        ))}
      </ul>
      <Link href="/">상품 목록으로</Link>
    </>
  );
}

/** 주문 조회를 다시 시도하는 주소. 결제 결과 안내(payment·code)를 유지해 다시 조회한 주문 상태로 결과를 정합니다. */
function retryHref(orderNo: string, payment: unknown, code: unknown) {
  const query = new URLSearchParams();
  if (typeof payment === 'string') query.set('payment', payment);
  if (typeof code === 'string') query.set('code', code);
  const search = query.toString();
  return `/orders/${encodeURIComponent(orderNo)}${search ? `?${search}` : ''}`;
}

/**
 * 결제창에서 돌아온 결과. 결제 완료는 주문 상태가 결제 완료일 때만 보이고, 확인 중이면 주문 상태를 다시 조회합니다.
 * 결제할 수 없는 주문(409 ORDER_NOT_PAYABLE)은 최신 주문 상태(예약 만료·주문 취소)로 안내합니다.
 */
function PaymentNotice({ kind, reason }: { kind: PaymentNoticeKind; reason: string }) {
  switch (kind) {
    case 'paid':
      return <p className="notice" role="status" data-testid="payment-result">결제가 완료되었습니다.</p>;
    case 'confirmed':
      return <p className="notice" role="status" data-testid="payment-result">결제가 확인되었습니다.</p>;
    case 'checking':
      return <PaymentStatusCheck />;
    case 'expired':
      return <p className="notice" role="alert" data-testid="payment-result">결제 시간이 지나 예약이 풀린 주문이라 결제를 승인하지 않았습니다. 다시 사려면 장바구니에서 새로 주문해 주세요.</p>;
    case 'order_canceled':
      return <p className="notice" role="alert" data-testid="payment-result">취소된 주문이라 결제를 승인하지 않았습니다.</p>;
    case 'canceled':
      return <p className="notice" role="status" data-testid="payment-result">결제를 취소했습니다. 주문은 결제 대기로 남아 있어 예약 시간 안에 다시 결제할 수 있습니다.</p>;
    case 'rejected':
      return <p className="notice" role="alert" data-testid="payment-result">결제가 승인되지 않았습니다({reason}). 새로 결제해 주세요.</p>;
    case 'failed':
      return <p className="notice" role="alert" data-testid="payment-result">결제창에서 결제를 마치지 못했습니다({reason}). 다시 시도해 주세요.</p>;
    case 'invalid':
      return <p className="notice" role="alert" data-testid="payment-result">결제 결과가 이 주문과 맞지 않아 승인을 요청하지 않았습니다.</p>;
    case 'login':
      return <p className="notice" role="alert" data-testid="payment-result">로그인이 끊겨 결제 승인을 요청하지 못했습니다. 다시 로그인한 뒤 주문 상태를 확인해 주세요.</p>;
    default:
      return null;
  }
}
