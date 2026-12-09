'use server';

import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { endSession, SESSION_COOKIE, sessionCookieHeader } from './session';

/**
 * 서버 세션을 종료하고 브라우저 쿠키를 지운 뒤 상품 목록으로 돌아갑니다.
 * 서버 세션 폐기를 확인하지 못하면 쿠키를 남기고 실패를 안내해 다시 시도하게 합니다.
 */
export async function logout() {
  const cookie = await sessionCookieHeader();
  if (cookie && !(await endSession(cookie))) redirect('/?logout=failed');
  (await cookies()).delete(SESSION_COOKIE);
  redirect('/');
}
