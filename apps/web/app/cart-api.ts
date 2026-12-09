import { apiInternalUrl, sessionCookieHeader } from './session';

export type CartItem = {
  sku: string;
  name: string;
  priceKrw: number;
  quantity: number;
  version: string;
  stock: number;
  lineTotalKrw: number;
  status: 'ok' | 'unavailable' | 'insufficient_stock';
};
/** totalKrw는 상품 소계, shippingFeeKrw는 현재 배송비 설정(실제 배송비는 주문할 때 서버가 정해 저장) */
export type Cart = { items: CartItem[]; totalQuantity: number; totalKrw: number; hasProblems: boolean; shippingFeeKrw: number };

/** 화면에서 고를 수 있는 최대 수량. API 상한과 같습니다. */
export const MAX_CART_QUANTITY = 99;

export type CartResult<T> = { ok: true; data: T } | { ok: false; status: number; message: string };

/**
 * 브라우저의 세션 쿠키를 붙여 장바구니 API를 내부 주소로 호출합니다.
 * 장바구니 주인은 API가 세션으로 정하므로 화면은 고객 번호를 보내지 않습니다.
 */
export async function cartRequest<T>(method: 'GET' | 'PUT' | 'DELETE', path: string, body?: unknown): Promise<CartResult<T>> {
  const cookie = await sessionCookieHeader();
  if (!cookie) return { ok: false, status: 401, message: '로그인이 필요합니다.' };
  try {
    const response = await fetch(apiInternalUrl(`/api/v1/cart${path}`), {
      method,
      cache: 'no-store',
      headers: body === undefined ? { cookie } : { cookie, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(4000),
    });
    const payload: unknown = response.status === 204 ? undefined : await response.json().catch(() => undefined);
    if (response.ok) return { ok: true, data: payload as T };
    if (response.status === 401) return { ok: false, status: 401, message: '로그인이 필요합니다. 카카오로 다시 로그인해 주세요.' };
    const message = typeof payload === 'object' && payload !== null && 'message' in payload && typeof payload.message === 'string'
      ? payload.message
      : '장바구니를 처리하지 못했습니다.';
    return { ok: false, status: response.status, message };
  } catch (error) {
    console.error('Cart API request failed', error instanceof Error ? error.name : 'unknown');
    return { ok: false, status: 503, message: '장바구니에 연결할 수 없습니다. 잠시 후 다시 시도해 주세요.' };
  }
}
