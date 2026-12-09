/**
 * 발송 처리 결과를 확인하지 못했을 때의 안내. 판단 규칙만 두어 node --test로 확인합니다(실행: npm test -w @commerceops/web).
 * unconfirmed는 adminRequest가 정합니다: API의 503 outcome 'unknown'(COMMIT 이후 오류), 응답 없음, 시간 초과.
 * 이때는 발송이 이미 반영됐을 수 있으므로 미반영으로 안내하지 않고, 해당 주문의 발송 완료 목록을 먼저 확인하게 합니다.
 */
export type ShipFailure = { status: number; message: string; unconfirmed?: boolean };
export type UnconfirmedShipNotice = { error: string; checkHref: string };

export const UNCONFIRMED_SHIP_MESSAGE =
  '발송 처리 결과를 확인하지 못했습니다. 이미 발송 처리되었을 수 있으니, 다시 등록하기 전에 발송 완료 목록에서 이 주문을 먼저 확인해 주세요. 목록에 없을 때만 다시 등록해 주세요.';

/** 주문번호로 발송 완료 목록을 조회하는 주소. */
export function shippedLookupHref(orderNo: string): string {
  return `/admin/orders?${new URLSearchParams({ status: 'SHIPPED', orderNo })}`;
}

/** 결과 미확인이면 안내와 조회 주소, 그 밖의 실패(입력 오류·409·커밋 전 503 등)는 undefined입니다. */
export function unconfirmedShipNotice(failure: ShipFailure, orderNo: string): UnconfirmedShipNotice | undefined {
  if (!failure.unconfirmed) return undefined;
  return { error: UNCONFIRMED_SHIP_MESSAGE, checkHref: shippedLookupHref(orderNo) };
}
