import Link from 'next/link';
import { kakaoLoginUrl } from '../session';
import { failureMessage, type AdminFailure } from './admin-api';

/** 관리자 API가 거절한 이유를 그대로 안내합니다. */
export function AdminProblem({ failure, retryHref }: { failure: AdminFailure; retryHref: string }) {
  return (
    <div className="notice" role="alert">
      <p>{failure.status === 404 ? '상품을 찾을 수 없습니다.' : failureMessage(failure)}</p>
      {failure.status === 401 && <a href={kakaoLoginUrl()}>카카오 로그인</a>}
      {failure.status === 403 && <Link href="/">상품 목록으로</Link>}
      {failure.status === 404 && <Link href="/admin/products">상품 관리로</Link>}
      {failure.status >= 500 && <a href={retryHref}>다시 시도</a>}
    </div>
  );
}
