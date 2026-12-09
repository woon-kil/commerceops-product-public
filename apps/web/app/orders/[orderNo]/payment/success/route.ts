import { confirmPaymentRequest, getOrderRequest } from '../../../../orders-api';
import { needsOrderLookup, paymentReturn } from '../../../../payment-return';
import { orderResult } from '../result';

export const dynamic = 'force-dynamic';

/**
 * Toss 결제창 인증 성공 주소(successUrl). 쿼리: paymentKey, orderId, amount(SDK 2.10.0 타입 정의 기준, 주문서형은 paymentType도 붙음).
 * 주소의 주문번호와 쿼리의 orderId가 같을 때만 승인 API를 부르고, 금액은 API가 서버의 최종 합계와 다시 비교합니다.
 * 승인 결과만 주문 화면으로 넘기고 paymentKey는 주소·로그에 남기지 않습니다.
 */
export async function GET(request: Request, { params }: RouteContext<'/orders/[orderNo]/payment/success'>) {
  const { orderNo } = await params;
  const query = new URL(request.url).searchParams;
  const paymentKey = query.get('paymentKey') ?? '';
  const amount = Number(query.get('amount'));
  if (query.get('orderId') !== orderNo || !paymentKey || !Number.isSafeInteger(amount) || amount < 0) {
    return orderResult(orderNo, 'invalid');
  }
  const result = await confirmPaymentRequest(orderNo, paymentKey, amount);
  // 확인 중(202·응답 없음·앞선 결제 확인 중)과 이미 결제됨·결제 불가 409는 본인 주문을 다시 조회해 정합니다.
  // 조회에 실패하면 결과를 단정하지 않고 확인 중으로 넘겨 주문 화면이 다시 조회하게 합니다.
  const lookup = needsOrderLookup(result) ? await getOrderRequest(orderNo) : undefined;
  const target = paymentReturn(result, lookup?.ok ? lookup.order.status : undefined);
  return orderResult(orderNo, target.payment, target.code);
}
