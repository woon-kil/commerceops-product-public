import type { OrderStatus } from './orders-api';

/**
 * 결제창에서 돌아온 뒤의 판단 규칙. 서버 호출이 없는 순수 함수라 웹 테스트(apps/web/test)에서 직접 검사합니다.
 * 런타임 import를 두지 않습니다(Node 타입 제거 실행에서 확장자 없는 import를 해석하지 못함).
 */

/**
 * 결제 승인 API 응답을 화면 처리 기준으로 나눕니다.
 * - paid: 승인 확정(200)
 * - pending: 결과 확인 중(202), 응답 없음(시간 초과·연결 실패·5xx), 또는 이 주문의 앞선 결제를 확인 중(409 PAYMENT_IN_PROGRESS)
 * - already_paid: 이 주문은 이미 결제가 완료됨(409 ALREADY_PAID). 주문을 조회해 확인합니다.
 * - not_payable: 결제할 수 없는 주문 상태(409 ORDER_NOT_PAYABLE). 최신 주문 상태로 안내합니다.
 * - rejected: 승인되지 않았음(409 PAYMENT_REJECTED의 Toss 사유, 금액 불일치 등). code는 거절 사유입니다.
 */
export type PaymentConfirmResult =
  | { kind: 'paid' }
  | { kind: 'pending' }
  | { kind: 'already_paid' }
  | { kind: 'not_payable' }
  | { kind: 'rejected'; code: string }
  | { kind: 'login' }
  | { kind: 'not_found' };

type ConfirmPayload = { code?: unknown; reason?: unknown; outcome?: unknown } | undefined;

/** status가 undefined면 응답을 받지 못한 경우(시간 초과·연결 실패)입니다. */
export function classifyConfirmResponse(status: number | undefined, payload: ConfirmPayload): PaymentConfirmResult {
  if (status === undefined) return { kind: 'pending' };
  if (status === 200) return { kind: 'paid' };
  // 503 중 결제 미설정과 승인 요청 전 실패(outcome: not_confirmed)는 승인하지 않았음이 확실하므로 거절로 봅니다.
  const notConfirmed = status === 503 && (payload?.code === 'PAYMENTS_UNAVAILABLE' || payload?.outcome === 'not_confirmed');
  if (status === 202 || (status >= 500 && !notConfirmed)) return { kind: 'pending' };
  if (status === 401) return { kind: 'login' };
  if (status === 404) return { kind: 'not_found' };
  // 409는 code로 먼저 나눕니다. 거절 사유(reason)는 PAYMENT_REJECTED에만 있습니다.
  if (status === 409 && payload?.code === 'PAYMENT_IN_PROGRESS') return { kind: 'pending' };
  if (status === 409 && payload?.code === 'ALREADY_PAID') return { kind: 'already_paid' };
  if (status === 409 && payload?.code === 'ORDER_NOT_PAYABLE') return { kind: 'not_payable' };
  const code = typeof payload?.reason === 'string' ? payload.reason : typeof payload?.code === 'string' ? payload.code : `HTTP_${status}`;
  return { kind: 'rejected', code };
}

/** 결제가 확정된 뒤의 주문 상태 */
export function isPaidStatus(status: OrderStatus | undefined) {
  return status === 'PAID' || status === 'SHIPPED' || status === 'DELIVERED';
}

export type PaymentReturn = { payment: 'paid' | 'pending' | 'not_payable' | 'rejected' | 'login' | 'not_found'; code?: string };

/** 주문 조회가 필요한 결과인지. 승인 결과를 모르거나(pending) 주문 상태로 정해야 하는 409입니다. */
export function needsOrderLookup(result: PaymentConfirmResult) {
  return result.kind === 'pending' || result.kind === 'already_paid' || result.kind === 'not_payable';
}

/**
 * 주문 화면으로 넘길 결과. orderStatus는 승인 응답 뒤 다시 조회한 본인 주문 상태이고, 조회에 실패하면 undefined입니다.
 * 조회에 실패하면 결제 결과를 단정하지 않고 확인 중(pending)으로 넘겨 주문 화면이 다시 조회하게 합니다.
 */
export function paymentReturn(result: PaymentConfirmResult, orderStatus: OrderStatus | undefined): PaymentReturn {
  switch (result.kind) {
    case 'pending':
    case 'already_paid':
      return { payment: isPaidStatus(orderStatus) ? 'paid' : 'pending' };
    case 'not_payable':
      if (orderStatus === undefined) return { payment: 'pending' };
      return { payment: isPaidStatus(orderStatus) ? 'paid' : 'not_payable' };
    case 'rejected':
      return { payment: 'rejected', code: result.code };
    default:
      return { payment: result.kind };
  }
}

/**
 * 주문 화면에 보일 결제 안내. 주소의 payment 값은 돌아온 경로의 판단일 뿐이므로, 결제 완료는 주문 상태가 결제 완료일 때만 보입니다.
 * - paid / confirmed: 결제 완료(돌아온 즉시 확정 / 확인 중이던 결제가 확정)
 * - checking: 주문 상태를 다시 조회하며 기다림
 * - expired / order_canceled: 결제할 수 없는 최신 주문 상태
 */
export type PaymentNoticeKind =
  | 'paid' | 'confirmed' | 'checking' | 'expired' | 'order_canceled'
  | 'canceled' | 'rejected' | 'failed' | 'invalid' | 'login' | 'none';

export function paymentNoticeKind(payment: unknown, orderStatus: OrderStatus): PaymentNoticeKind {
  switch (payment) {
    case 'paid':
    case 'pending':
    case 'not_payable':
      if (isPaidStatus(orderStatus)) return payment === 'paid' ? 'paid' : 'confirmed';
      if (orderStatus === 'EXPIRED') return 'expired';
      if (orderStatus === 'CANCELED') return 'order_canceled';
      return 'checking';
    case 'canceled':
    case 'rejected':
    case 'failed':
    case 'invalid':
    case 'login':
      return payment;
    default:
      return 'none';
  }
}
