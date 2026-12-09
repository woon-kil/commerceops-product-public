import { cookies } from 'next/headers';

export const SESSION_COOKIE = 'co_session';

export type CurrentUser = { userId: number; provider: 'kakao'; role: 'CUSTOMER' | 'ADMIN' };

export function apiInternalUrl(path: string) {
  return new URL(path, process.env.API_INTERNAL_URL ?? 'http://127.0.0.1:3001');
}

/** 브라우저가 카카오 로그인을 시작할 공개 API 주소입니다. 화면과 같은 호스트 이름이어야 쿠키가 공유됩니다. */
export function kakaoLoginUrl() {
  return `${process.env.API_PUBLIC_ORIGIN ?? 'http://localhost:3001'}/api/v1/auth/kakao/start`;
}

export async function sessionCookieHeader(): Promise<string | undefined> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  return token ? `${SESSION_COOKIE}=${token}` : undefined;
}

/** 로그인 상태 확인이 실패해도 상품 화면은 비로그인 상태로 계속 보여 줍니다. */
export async function getCurrentUser(): Promise<CurrentUser | null> {
  const cookie = await sessionCookieHeader();
  if (!cookie) return null;
  try {
    const response = await fetch(apiInternalUrl('/api/v1/me'), {
      cache: 'no-store',
      headers: { cookie },
      signal: AbortSignal.timeout(2000),
    });
    return response.ok ? await response.json() : null;
  } catch (error) {
    console.error('Session check failed', error instanceof Error ? error.name : 'unknown');
    return null;
  }
}

/** 서버 세션을 실제로 폐기했을 때(204)만 true를 돌려줍니다. */
export async function endSession(cookie: string): Promise<boolean> {
  try {
    const response = await fetch(apiInternalUrl('/api/v1/auth/logout'), {
      method: 'POST',
      cache: 'no-store',
      headers: { cookie },
      signal: AbortSignal.timeout(2000),
    });
    if (response.status === 204) return true;
    console.error('Logout request rejected', response.status);
  } catch (error) {
    console.error('Logout request failed', error instanceof Error ? error.name : 'unknown');
  }
  return false;
}
