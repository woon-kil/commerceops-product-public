import { classifyConfirmResponse, type PaymentConfirmResult } from './payment-return';
import { apiInternalUrl, sessionCookieHeader } from './session';

export type OrderStatus = 'PENDING_PAYMENT' | 'EXPIRED' | 'PAID' | 'SHIPPED' | 'DELIVERED' | 'CANCELED';
export type ShippingAddress = { recipientName: string; phone: string; postalCode: string; address1: string; address2: string };
/** 마지막으로 성공한 외부 배송조회 결과. status는 Delivery Tracker 상태 코드입니다. */
export type ShipmentTracking = { status: string; eventAt: string | null; checkedAt: string };
export type Shipment = { carrier: string; carrierName: string; trackingNumber: string; shippedAt: string; tracking: ShipmentTracking | null };

/** Delivery Tracker 상태 코드(TrackEventStatusCode)의 화면 표시 이름. 모르는 코드는 '확인 중'입니다. */
const TRACKING_STATUS_LABEL: Record<string, string> = {
  UNKNOWN: '확인 중', INFORMATION_RECEIVED: '접수', AT_PICKUP: '집화', IN_TRANSIT: '이동 중', OUT_FOR_DELIVERY: '배송 출발',
  ATTEMPT_FAIL: '배송 실패', DELIVERED: '배송 완료', AVAILABLE_FOR_PICKUP: '수령 대기', EXCEPTION: '배송 이상',
};
export const trackingStatusLabel = (status: string) => TRACKING_STATUS_LABEL[status] ?? '확인 중';
export type Order = {
  orderNo: string;
  status: OrderStatus;
  /** 상품 소계 + 배송비 */
  totalKrw: number;
  subtotalKrw: number;
  shippingFeeKrw: number;
  /** 배송지 기능 이전 주문은 null */
  shipping: ShippingAddress | null;
  items: { sku: string; name: string; unitPriceKrw: number; quantity: number }[];
  /** 관리자가 운송장을 등록한 주문만 값이 있습니다. */
  shipment: Shipment | null;
};
export type OrderLine = { sku: string; quantity: number; cartVersion?: string };

/**
 * 응답의 의미를 화면 처리 기준으로 나눕니다.
 * - ok: 주문이 저장되어 있음(새 주문 201 또는 같은 요청 키의 기존 주문 200)
 * - rejected: 주문이 저장되지 않았음이 확실함(입력 오류, 재고 부족, 로그인 필요, 저장 전 실패 등)
 * - unknown: 요청은 보냈지만 결과를 모름(응답 유실, 시간 초과, COMMIT 이후 실패). 같은 요청 키·같은 내용으로 다시 확인해야 함
 */
export type OrderResult =
  | { kind: 'ok'; status: number; order: Order; replayed: boolean }
  | { kind: 'rejected'; status: number; code?: string; orderNo?: string; message: string; items?: { sku: string; requested: number; available: number }[] }
  | { kind: 'unknown'; message: string }
  /** 현재 세션의 고객이 화면을 연 고객과 달라 주문 API를 호출하지 않았음 */
  | { kind: 'account_changed' };

type Problem = { message?: unknown; code?: unknown; outcome?: unknown; items?: unknown; orderNo?: unknown };

function problemMessage(payload: Problem | undefined, fallback: string) {
  return typeof payload?.message === 'string' ? payload.message : fallback;
}

/** 브라우저의 세션 쿠키를 붙여 주문 API를 내부 주소로 호출합니다. 주문 고객은 API가 세션으로 정합니다. */
async function orderFetch(cookie: string, method: 'GET' | 'POST', path: string, init: { key?: string; body?: unknown; timeoutMs: number }) {
  const headers: Record<string, string> = { cookie };
  if (init.key) headers['idempotency-key'] = init.key;
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  return fetch(apiInternalUrl(`/api/v1/orders${path}`), {
    method,
    cache: 'no-store',
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: AbortSignal.timeout(init.timeoutMs),
  });
}

/** 세션 쿠키가 가리키는 고객 번호. 401이면 'none', 확인 자체가 실패하면 'error'입니다. */
async function sessionOwner(cookie: string): Promise<number | 'none' | 'error'> {
  try {
    const response = await fetch(apiInternalUrl('/api/v1/me'), { cache: 'no-store', headers: { cookie }, signal: AbortSignal.timeout(2000) });
    if (response.status === 401) return 'none';
    const user = response.ok ? await response.json() as { userId?: unknown } : undefined;
    return typeof user?.userId === 'number' ? user.userId : 'error';
  } catch (error) {
    console.error('Session check failed', error instanceof Error ? error.name : 'unknown');
    return 'error';
  }
}

/**
 * 같은 요청 키·같은 품목으로 다시 보내면 API는 기존 주문을 돌려주고 재고를 더 예약하지 않습니다.
 * 주문 API를 부르기 전에 세션의 고객이 화면을 연 고객(expectedUserId)과 같은지 확인합니다.
 * 확인과 주문에 이 요청의 같은 세션 쿠키를 쓰므로 그 사이에 고객이 바뀌지 않습니다.
 */
export async function placeOrderRequest(expectedUserId: number, key: string, items: OrderLine[], shipping: unknown): Promise<OrderResult> {
  const cookie = await sessionCookieHeader();
  const owner = cookie ? await sessionOwner(cookie) : 'none';
  if (owner === 'none') return { kind: 'rejected', status: 401, message: '로그인이 필요합니다. 카카오로 다시 로그인해 주세요.' };
  // 확인하지 못하면 보내지 않습니다. 앞서 보낸 요청의 결과는 여전히 모르므로 요청을 남겨 둡니다.
  if (owner === 'error') return { kind: 'unknown', message: '로그인 상태를 확인하지 못해 주문을 보내지 않았습니다. 같은 내용으로 다시 확인해 주세요.' };
  if (owner !== expectedUserId) return { kind: 'account_changed' };
  let response: Response;
  try {
    response = await orderFetch(cookie!, 'POST', '', { key, body: { items, shipping }, timeoutMs: 8000 });
  } catch (error) {
    // 연결 실패·시간 초과는 API가 주문을 저장했는지 알 수 없습니다.
    console.error('Order API request failed', error instanceof Error ? error.name : 'unknown');
    return { kind: 'unknown', message: '주문 결과를 확인하지 못했습니다. 같은 내용으로 다시 확인해 주세요.' };
  }
  const payload = await response.json().catch(() => undefined) as (Problem & { order?: Order; replayed?: boolean }) | undefined;
  if ((response.status === 201 || response.status === 200) && payload?.order) {
    return { kind: 'ok', status: response.status, order: payload.order, replayed: payload.replayed === true };
  }
  if (response.status === 401) return { kind: 'rejected', status: 401, message: '로그인이 필요합니다. 카카오로 다시 로그인해 주세요.' };
  // 503은 API가 저장 전 실패(not_placed)라고 밝힌 경우만 확정 실패로 봅니다. 나머지 5xx와 형식이 다른 응답은 결과 미확인입니다.
  if (response.status >= 500 || !payload) {
    if (response.status === 503 && payload?.outcome === 'not_placed') {
      return { kind: 'rejected', status: 503, message: problemMessage(payload, '주문하지 못했습니다. 잠시 후 다시 시도해 주세요.') };
    }
    return { kind: 'unknown', message: '주문 결과를 확인하지 못했습니다. 같은 내용으로 다시 확인해 주세요.' };
  }
  return {
    kind: 'rejected',
    status: response.status,
    code: typeof payload.code === 'string' ? payload.code : undefined,
    orderNo: typeof payload.orderNo === 'string' ? payload.orderNo : undefined,
    message: problemMessage(payload, '주문하지 못했습니다.'),
    items: Array.isArray(payload.items) ? payload.items : undefined,
  };
}

export type OrderSummary = Pick<Order, 'orderNo' | 'status' | 'totalKrw'> & { createdAt: string };
type OrderList = { orders: OrderSummary[]; page: number; hasNext: boolean };
type OrderListResult = { ok: true; data: OrderList } | { ok: false; status: number; message: string };

export async function getOrdersRequest(page: number): Promise<OrderListResult> {
  const cookie = await sessionCookieHeader();
  if (!cookie) return { ok: false, status: 401, message: '로그인이 필요합니다.' };
  const fallback = '주문 목록을 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.';
  try {
    const response = await orderFetch(cookie, 'GET', `?page=${page}`, { timeoutMs: 4000 });
    if (!response.ok) {
      const problem = await response.json().catch(() => undefined) as Problem | undefined;
      return { ok: false, status: response.status, message: problemMessage(problem, fallback) };
    }
    return { ok: true, data: await response.json() as OrderList };
  } catch (error) {
    console.error('Order list request failed', error instanceof Error ? error.name : 'unknown');
    return { ok: false, status: 503, message: fallback };
  }
}

export type OrderLookup = { ok: true; order: Order } | { ok: false; status: number; message: string };

/** 본인 주문만 돌려받습니다. 다른 고객의 주문과 없는 주문은 같은 404입니다. */
export async function getOrderRequest(orderNo: string): Promise<OrderLookup> {
  const cookie = await sessionCookieHeader();
  if (!cookie) return { ok: false, status: 401, message: '로그인이 필요합니다.' };
  try {
    const response = await orderFetch(cookie, 'GET', `/${encodeURIComponent(orderNo)}`, { timeoutMs: 4000 });
    const payload = await response.json().catch(() => undefined) as (Problem & { order?: Order }) | undefined;
    if (response.ok && payload?.order) return { ok: true, order: payload.order };
    return { ok: false, status: response.status, message: problemMessage(payload, '주문을 불러오지 못했습니다.') };
  } catch (error) {
    console.error('Order API request failed', error instanceof Error ? error.name : 'unknown');
    return { ok: false, status: 503, message: '주문을 불러올 수 없습니다. 잠시 후 다시 시도해 주세요.' };
  }
}

/** 결제창을 열 값. 주문번호·금액은 서버(API)에 저장된 값이고 시크릿 키는 들어 있지 않습니다. */
export type PaymentCheckout = {
  clientKey: string;
  /** payment: API 개별 연동 키(test_ck)로 결제창, widget: 주문서형 연동 키(test_gck)로 결제 UI */
  keyType: 'payment' | 'widget';
  orderId: string;
  amount: number;
  orderName: string;
  customerKey: string;
};
export type CheckoutLookup = { ok: true; checkout: PaymentCheckout } | { ok: false; status: number; code?: string; message: string };

/** 본인의 결제 대기 주문에서만 결제창 값을 받습니다(다른 고객·없는 주문 404, 결제할 수 없는 상태 409, 결제 미설정 503). */
export async function getCheckoutRequest(orderNo: string): Promise<CheckoutLookup> {
  const cookie = await sessionCookieHeader();
  if (!cookie) return { ok: false, status: 401, message: '로그인이 필요합니다.' };
  try {
    const response = await orderFetch(cookie, 'GET', `/${encodeURIComponent(orderNo)}/payments/checkout`, { timeoutMs: 4000 });
    const payload = await response.json().catch(() => undefined) as (Problem & { checkout?: PaymentCheckout }) | undefined;
    if (response.ok && payload?.checkout) return { ok: true, checkout: payload.checkout };
    return {
      ok: false, status: response.status, code: typeof payload?.code === 'string' ? payload.code : undefined,
      message: problemMessage(payload, '결제창을 준비하지 못했습니다.'),
    };
  } catch (error) {
    console.error('Payment checkout request failed', error instanceof Error ? error.name : 'unknown');
    return { ok: false, status: 503, message: '결제창을 준비하지 못했습니다. 잠시 후 다시 시도해 주세요.' };
  }
}

/**
 * 결제창 인증 뒤 승인 API를 부릅니다. paymentKey는 결제 식별자이므로 로그에 남기지 않습니다.
 * API의 Toss 승인 시간 초과(10초)보다 길게 기다리고, 그래도 응답이 없으면 결과 미확인으로 봅니다.
 */
export async function confirmPaymentRequest(orderNo: string, paymentKey: string, amount: number): Promise<PaymentConfirmResult> {
  const cookie = await sessionCookieHeader();
  if (!cookie) return { kind: 'login' };
  let response: Response;
  try {
    response = await orderFetch(cookie, 'POST', `/${encodeURIComponent(orderNo)}/payments/confirm`, { body: { paymentKey, amount }, timeoutMs: 15000 });
  } catch (error) {
    console.error('Payment confirm request failed', error instanceof Error ? error.name : 'unknown');
    return classifyConfirmResponse(undefined, undefined);
  }
  const payload = await response.json().catch(() => undefined) as (Problem & { reason?: unknown }) | undefined;
  return classifyConfirmResponse(response.status, payload);
}
