import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { logout } from './auth-actions';
import { getCurrentUser, kakaoLoginUrl } from './session';
import './styles.css';

export const metadata: Metadata = { title: '상품 목록 | CommerceOps' };

async function AccountStatus() {
  const user = await getCurrentUser();
  if (!user) {
    return <a className="account-link" href={kakaoLoginUrl()}>카카오 로그인</a>;
  }
  return (
    <form className="account" action={logout}>
      {/* 메뉴 표시는 편의 기능입니다. 권한은 관리자 API가 요청마다 확인합니다. */}
      {user.role === 'ADMIN' && <a className="account-link" href="/admin/products">상품 관리</a>}
      {user.role === 'ADMIN' && <a className="account-link" href="/admin/orders">발송 관리</a>}
      <a className="account-link" href="/cart">장바구니</a>
      <a className="account-link" href="/orders">내 주문</a>
      <span role="status">카카오 고객으로 로그인됨</span>
      <button type="submit">로그아웃</button>
    </form>
  );
}

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="ko">
      <body>
        <header>
          <a href="/">CommerceOps</a>
          <AccountStatus />
        </header>
        <main>{children}</main>
      </body>
    </html>
  );
}
