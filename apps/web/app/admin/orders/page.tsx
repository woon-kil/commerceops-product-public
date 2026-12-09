import type { Metadata } from 'next';
import Link from 'next/link';
import { productPrice } from '../../catalog';
import { trackingStatusLabel, type Shipment } from '../../orders-api';
import { adminRequest } from '../admin-api';
import { AdminProblem } from '../admin-problem';
import { refreshTracking, retryNotification, shipOrder } from './actions';
import { NotifyRetryForm } from './notify-retry-form';
import { ShipForm } from './ship-form';
import { TrackForm } from './track-form';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: '발송 관리 | CommerceOps' };

type AdminOrder = {
  orderNo: string; status: string; totalKrw: number; itemCount: number; createdAt: string; shipment: Shipment | null;
  trackingError: { code: string; failedAt: string } | null;
  notification: { status: string; errorCode: string | null; resultCode: string | null; attempts: number; updatedAt: string } | null;
};
type AdminOrderList = { status: string; items: AdminOrder[] };

/** API의 허용 목록(apps/api/src/shipments.ts CARRIERS)과 같은 코드입니다. 다른 값은 API가 400으로 거절합니다. */
const CARRIERS = [
  { code: 'CJ', name: 'CJ대한통운' },
  { code: 'HANJIN', name: '한진택배' },
  { code: 'LOTTE', name: '롯데택배' },
  { code: 'EPOST', name: '우체국택배' },
  { code: 'LOGEN', name: '로젠택배' },
];
const STATUS_LABEL: Record<string, string> = { PAID: '결제 완료(발송 대기)', SHIPPED: '발송 완료' };
/** 발송 알림(SMS) 상태. 재처리는 미접수가 확정된 FAILED만 할 수 있습니다. 확인 대기는 중복 발송을 막기 위해 버튼이 없습니다. */
const NOTIFICATION_LABEL: Record<string, string> = {
  PENDING: '발송 대기', SENDING: '처리 중', ACCEPTED: '접수됨', FAILED: '미접수', UNKNOWN: '접수 여부 확인 중',
};
const notificationResult = (code: string | null) => code === null || code === '2000' || code === '3000' ? '' : code === '4000' ? ' · 수신 완료' : ` · 수신 실패(${code})`;
const orderedAt = new Intl.DateTimeFormat('ko-KR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Seoul' });

export default async function AdminOrdersPage({ searchParams }: PageProps<'/admin/orders'>) {
  const { status, orderNo, shipped, tracked, notified } = await searchParams;
  const selected = status === 'SHIPPED' ? 'SHIPPED' : 'PAID';
  const search = typeof orderNo === 'string' ? orderNo.trim() : '';
  // 검증은 API가 합니다. 잘못된 주문번호면 400 안내가 나옵니다.
  const query = new URLSearchParams({ status: selected });
  if (search) query.set('orderNo', search);
  const result = await adminRequest<AdminOrderList>('GET', `/orders?${query}`);
  return (
    <>
      <h1>발송 관리</h1>
      {typeof shipped === 'string' && <p className="notice" role="status">{shipped} 주문을 발송 처리했습니다.</p>}
      {typeof tracked === 'string' && <p className="notice" role="status">{tracked} 주문의 배송 상태를 갱신했습니다.</p>}
      {typeof notified === 'string' && <p className="notice" role="status">{notified} 주문의 발송 알림을 다시 보내도록 요청했습니다.</p>}
      <div className="admin-actions">
        <form className="admin-search" action="/admin/orders" role="search">
          <label>
            상태
            <select name="status" defaultValue={selected}>
              <option value="PAID">{STATUS_LABEL.PAID}</option>
              <option value="SHIPPED">{STATUS_LABEL.SHIPPED}</option>
            </select>
          </label>
          <label>
            주문번호 <input name="orderNo" defaultValue={search} maxLength={20} placeholder="예: O20261208-0123456789" />
          </label>
          <button type="submit">검색</button>
          {search && <Link href={`/admin/orders?status=${selected}`}>전체 보기</Link>}
        </form>
      </div>
      {!result.ok ? (
        <AdminProblem failure={result} retryHref="/admin/orders" />
      ) : result.data.items.length === 0 ? (
        <p className="notice">{search ? '조건과 일치하는 주문이 없습니다.' : `${STATUS_LABEL[selected]} 주문이 없습니다.`}</p>
      ) : (
        <>
          <p className="field-note">{STATUS_LABEL[selected]} · 최근 주문 순 최대 50건</p>
          <table className="admin-table" aria-label="주문 목록">
            <thead>
              <tr><th>주문번호</th><th>주문 시각</th><th>수량</th><th>합계</th><th>{selected === 'PAID' ? '운송장 등록' : '운송장'}</th>{selected === 'SHIPPED' && <><th>배송 상태</th><th>발송 알림</th></>}</tr>
            </thead>
            <tbody>
              {result.data.items.map((order) => (
                <tr key={order.orderNo}>
                  <td>{order.orderNo}</td>
                  <td>{orderedAt.format(new Date(order.createdAt))}</td>
                  <td className="number">{order.itemCount}</td>
                  <td className="number">{productPrice.format(order.totalKrw)}</td>
                  <td>
                    {order.shipment
                      ? `${order.shipment.carrierName} ${order.shipment.trackingNumber}`
                      : <ShipForm action={shipOrder.bind(null, order.orderNo)} carriers={CARRIERS} />}
                  </td>
                  {selected === 'SHIPPED' && (
                    <td>
                      {order.shipment?.tracking
                        ? `${trackingStatusLabel(order.shipment.tracking.status)} · 조회 ${orderedAt.format(new Date(order.shipment.tracking.checkedAt))}`
                        : '조회 전'}
                      {order.trackingError && (
                        <p className="form-error">
                          마지막 조회 실패({order.trackingError.code}, {orderedAt.format(new Date(order.trackingError.failedAt))})
                        </p>
                      )}
                      <TrackForm action={refreshTracking.bind(null, order.orderNo)} />
                    </td>
                  )}
                  {selected === 'SHIPPED' && (
                    <td>
                      {order.notification
                        ? `${NOTIFICATION_LABEL[order.notification.status] ?? order.notification.status}${notificationResult(order.notification.resultCode)}`
                        : '없음'}
                      {order.notification?.errorCode && (
                        <p className="form-error">
                          사유 {order.notification.errorCode} · 시도 {order.notification.attempts}회
                        </p>
                      )}
                      {order.notification?.status === 'FAILED' && <NotifyRetryForm action={retryNotification.bind(null, order.orderNo)} />}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </>
  );
}
