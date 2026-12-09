import { orderResult } from '../result';

export const dynamic = 'force-dynamic';

/**
 * Toss 결제창 실패 주소(failUrl). 쿼리: code, message, orderId. 사용자가 결제를 취소하면 code가 PAY_PROCESS_CANCELED이고
 * orderId가 오지 않습니다(Toss 결제창 연동 가이드). 승인을 요청하지 않았으므로 주문과 결제는 바뀌지 않습니다.
 * Toss가 보낸 메시지 원문은 화면에 옮기지 않고 코드만 넘깁니다.
 */
export async function GET(request: Request, { params }: RouteContext<'/orders/[orderNo]/payment/fail'>) {
  const { orderNo } = await params;
  const code = new URL(request.url).searchParams.get('code') ?? '';
  if (code === 'PAY_PROCESS_CANCELED') return orderResult(orderNo, 'canceled');
  return orderResult(orderNo, 'failed', code);
}
