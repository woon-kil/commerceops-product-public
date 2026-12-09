import type { OrderStatus } from '../orders-api';

export const ORDER_STATUS: Record<OrderStatus, { label: string; detail: string }> = {
  PENDING_PAYMENT: {
    label: '결제 대기',
    detail: '재고를 예약해 두었습니다. 주문 후 30분 안에 결제하지 않으면 예약이 풀리고 주문은 예약 만료로 바뀝니다.',
  },
  EXPIRED: {
    label: '예약 만료',
    detail: '결제 시간이 지나 재고 예약이 풀렸습니다. 이 주문은 결제할 수 없습니다. 다시 사려면 장바구니에서 새로 주문해 주세요.',
  },
  PAID: { label: '결제 완료', detail: '결제가 확정되었습니다.' },
  SHIPPED: { label: '배송 중', detail: '상품이 발송되었습니다.' },
  DELIVERED: { label: '배송 완료', detail: '상품이 배송되었습니다.' },
  CANCELED: { label: '주문 취소', detail: '주문이 취소되었습니다.' },
};
