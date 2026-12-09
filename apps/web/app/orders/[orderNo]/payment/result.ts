/** 결제 결과를 주문 화면으로 넘기는 주소. 결제 식별자(paymentKey)는 넣지 않습니다. */
export function orderResult(orderNo: string, payment: string, code?: string) {
  const query = new URLSearchParams({ payment });
  if (code) query.set('code', /^[A-Z0-9_]{1,64}$/.test(code) ? code : 'UNKNOWN');
  // 상대 주소로 보내 컨테이너 안의 호스트 이름(0.0.0.0 등)이 주소에 들어가지 않게 합니다.
  return new Response(null, {
    status: 303,
    headers: { location: `/orders/${encodeURIComponent(orderNo)}?${query}`, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' },
  });
}
