import { apiInternalUrl, sessionCookieHeader } from '../session';

export type AdminProduct = {
  sku: string;
  name: string;
  description: string;
  priceKrw: number;
  stock: number;
  active: boolean;
};

/** unconfirmed: 요청이 API에 닿아 처리됐을 수 있지만 결과를 받지 못한 경우(응답 없음, 시간 초과, API의 outcome 'unknown'). */
export type AdminFailure = { ok: false; status: number; message: string; unconfirmed?: boolean };
export type AdminResult<T> = { ok: true; data: T } | AdminFailure;

/**
 * 브라우저의 세션 쿠키를 붙여 관리자 API를 내부 주소로 호출합니다.
 * 권한 판정은 API가 요청마다 하고, 화면은 그 결과(401·403·409 등)를 보여 주기만 합니다.
 */
export async function adminRequest<T>(method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown): Promise<AdminResult<T>> {
  const cookie = await sessionCookieHeader();
  if (!cookie) return { ok: false, status: 401, message: '로그인이 필요합니다.' };
  try {
    const response = await fetch(apiInternalUrl(`/api/v1/admin${path}`), {
      method,
      cache: 'no-store',
      headers: body === undefined ? { cookie } : { cookie, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(4000),
    });
    const payload: unknown = await response.json().catch(() => undefined);
    if (response.ok) return { ok: true, data: payload as T };
    const message = typeof payload === 'object' && payload !== null && 'message' in payload && typeof payload.message === 'string'
      ? payload.message
      : '요청을 처리하지 못했습니다.';
    const unconfirmed = typeof payload === 'object' && payload !== null && 'outcome' in payload && payload.outcome === 'unknown';
    return { ok: false, status: response.status, message, ...(unconfirmed && { unconfirmed }) };
  } catch (error) {
    console.error('Admin API request failed', error instanceof Error ? error.name : 'unknown');
    return { ok: false, status: 503, message: '관리자 API에 연결할 수 없습니다. 잠시 후 다시 시도해 주세요.', unconfirmed: true };
  }
}

export function failureMessage(failure: AdminFailure): string {
  if (failure.status === 401) return '로그인이 필요합니다. 카카오로 다시 로그인해 주세요.';
  if (failure.status === 403) return '관리자 권한이 필요합니다.';
  return failure.message;
}
