import type { Metadata } from 'next';
import Link from 'next/link';
import { productPrice } from '../catalog';
import { getOrdersRequest } from '../orders-api';
import { kakaoLoginUrl } from '../session';
import { ORDER_STATUS } from './status';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: '내 주문 | CommerceOps' };

const orderedAt = new Intl.DateTimeFormat('ko-KR', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Seoul' });
const pageHref = (page: number) => page === 1 ? '/orders' : `/orders?page=${page}`;

export default async function OrdersPage({ searchParams }: PageProps<'/orders'>) {
  const { page: input } = await searchParams;
  const page = typeof input === 'string' && /^[1-9][0-9]{0,8}$/.test(input) ? Number(input) : 1;
  const result = await getOrdersRequest(page);

  return (
    <>
      <h1>내 주문</h1>
      {!result.ok ? (
        result.status === 401 ? (
          <div className="notice"><p>로그인하면 내 주문을 볼 수 있습니다.</p><a href={kakaoLoginUrl()}>카카오 로그인</a></div>
        ) : (
          <div className="notice" role="alert"><p>{result.message}</p><Link href={pageHref(page)}>다시 시도</Link></div>
        )
      ) : (
        <>
          {result.data.orders.length === 0 ? (
            <div className="notice">
              <p>{page === 1 ? '아직 주문한 상품이 없습니다.' : '이 페이지에는 주문이 없습니다.'}</p>
              {page === 1 ? <Link href="/">상품 둘러보기</Link> : <Link href="/orders">첫 페이지</Link>}
            </div>
          ) : (
            <ul className="cart-items">
              {result.data.orders.map((order) => (
                <li className="cart-item" key={order.orderNo}>
                  <div className="cart-item-head">
                    <h2><Link href={`/orders/${encodeURIComponent(order.orderNo)}`}>{order.orderNo}</Link></h2>
                    <strong>{ORDER_STATUS[order.status]?.label ?? order.status}</strong>
                  </div>
                  <p><time dateTime={order.createdAt}>{orderedAt.format(new Date(order.createdAt))}</time> · {productPrice.format(order.totalKrw)}</p>
                </li>
              ))}
            </ul>
          )}
          {(page > 1 || result.data.hasNext) && (
            <nav className="cart-item-head" aria-label="주문 목록 페이지">
              {page > 1 && <Link href={pageHref(page - 1)}>이전</Link>}
              <span>{page}페이지</span>
              {result.data.hasNext && <Link href={pageHref(page + 1)}>다음</Link>}
            </nav>
          )}
        </>
      )}
    </>
  );
}
