'use client';

import { useState } from 'react';
import type { TossPaymentsWidgets } from '@tosspayments/tosspayments-sdk';
import type { PaymentCheckout } from '../../orders-api';

type Notice = { state: 'none' } | { state: 'canceled' } | { state: 'error'; code: string };

const errorCode = (error: unknown) => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'UNKNOWN';
};

/**
 * Toss 테스트 결제창(SDK v2, @tosspayments/tosspayments-sdk). 값은 서버가 돌려준 주문번호·최종 합계만 씁니다.
 * 결제창 인증이 끝나면 Toss가 successUrl(승인 API 호출) 또는 failUrl로 이동시킵니다. 결제 식별자는 이 화면에 저장하지 않습니다.
 * 결제창을 닫아 SDK가 USER_CANCEL을 던지면 이 화면에서 취소로 보여 줍니다.
 */
export function PayButton({ checkout }: { checkout: PaymentCheckout }) {
  const [loading, setLoading] = useState(false);
  /** 주문서형: 결제 UI를 그린 뒤 구매자가 결제수단을 고르고 결제 요청을 누릅니다. */
  const [widgets, setWidgets] = useState<TossPaymentsWidgets | null>(null);
  const [notice, setNotice] = useState<Notice>({ state: 'none' });
  const base = () => `${window.location.origin}/orders/${encodeURIComponent(checkout.orderId)}/payment`;
  const redirect = () => ({ successUrl: `${base()}/success`, failUrl: `${base()}/fail` });
  const amount = { currency: 'KRW', value: checkout.amount };
  const fail = (error: unknown) => {
    const code = errorCode(error);
    setNotice(code === 'USER_CANCEL' ? { state: 'canceled' } : { state: 'error', code });
    setLoading(false);
  };

  async function open() {
    setLoading(true);
    setNotice({ state: 'none' });
    try {
      // SDK는 브라우저에서만 불러옵니다(서버 렌더링에서 실행하지 않음).
      const { loadTossPayments } = await import('@tosspayments/tosspayments-sdk');
      const toss = await loadTossPayments(checkout.clientKey);
      if (checkout.keyType === 'payment') {
        await toss.payment({ customerKey: checkout.customerKey }).requestPayment({
          method: 'CARD', amount, orderId: checkout.orderId, orderName: checkout.orderName, ...redirect(),
        });
        return;
      }
      const created = toss.widgets({ customerKey: checkout.customerKey });
      await created.setAmount(amount);
      await Promise.all([
        created.renderPaymentMethods({ selector: '#toss-payment-methods' }),
        created.renderAgreement({ selector: '#toss-agreement' }),
      ]);
      setWidgets(created);
      setLoading(false);
    } catch (error) {
      fail(error);
    }
  }

  async function requestWidgetPayment(ready: TossPaymentsWidgets) {
    setLoading(true);
    setNotice({ state: 'none' });
    try {
      await ready.requestPayment({ orderId: checkout.orderId, orderName: checkout.orderName, ...redirect() });
    } catch (error) {
      fail(error);
    }
  }

  return (
    <section className="payment" aria-label="결제">
      {checkout.keyType === 'widget' && (
        <>
          <div id="toss-payment-methods" />
          <div id="toss-agreement" />
        </>
      )}
      {widgets ? (
        <button type="button" onClick={() => requestWidgetPayment(widgets)} disabled={loading}>결제 요청</button>
      ) : (
        <button type="button" onClick={open} disabled={loading} data-testid="pay-button">
          {loading ? '결제창을 여는 중' : '테스트 결제하기'}
        </button>
      )}
      <p className="field-note">Toss 테스트 결제입니다. 실제로 돈이 나가지 않습니다.</p>
      {notice.state === 'canceled' && (
        <p className="notice" role="status">결제를 취소했습니다. 주문은 결제 대기로 남아 있어 예약 시간 안에 다시 결제할 수 있습니다.</p>
      )}
      {notice.state === 'error' && <p className="notice" role="alert">결제를 진행하지 못했습니다({notice.code}). 잠시 후 다시 시도해 주세요.</p>}
    </section>
  );
}
