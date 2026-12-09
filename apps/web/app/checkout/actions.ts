'use server';

import { placeOrderRequest, type OrderLine } from '../orders-api';

export type PlaceOrderResult =
  | { kind: 'ok'; orderNo: string; replayed: boolean }
  | { kind: 'rejected'; status: number; code?: string; orderNo?: string; message: string; items?: { sku: string; requested: number; available: number }[] }
  | { kind: 'unknown'; message: string }
  | { kind: 'account_changed' };

/**
 * 브라우저가 보관한 요청 키와 품목, 화면에서 입력한 배송지로 주문을 보냅니다. 금액은 보내지 않으며 API가 상품 단가와 배송비 설정으로 계산합니다.
 * 배송지는 API가 검사하며, 이 함수는 배송지를 로그에 남기지 않습니다.
 * 형식 검사는 API가 다시 하므로 여기서는 전달할 수 있는 모양인지만 봅니다.
 * expectedUserId는 주문 화면을 연 고객입니다. 지금 세션의 고객이 다르면 주문 API를 부르지 않습니다(권한은 API가 세션으로 따로 확인합니다).
 */
export async function placeOrder(expectedUserId: unknown, key: unknown, lines: unknown, shipping: unknown): Promise<PlaceOrderResult> {
  const items: OrderLine[] = Array.isArray(lines)
    ? lines.map((line) => ({
      sku: String((line as OrderLine)?.sku ?? ''),
      quantity: Number((line as OrderLine)?.quantity),
      cartVersion: (line as OrderLine)?.cartVersion,
    }))
    : [];
  if (!Number.isSafeInteger(expectedUserId) || typeof key !== 'string' || items.length === 0) {
    return { kind: 'rejected', status: 400, message: '주문 요청 형식이 올바르지 않습니다.' };
  }
  const result = await placeOrderRequest(expectedUserId as number, key, items, shipping);
  if (result.kind === 'ok') return { kind: 'ok', orderNo: result.order.orderNo, replayed: result.replayed };
  return result;
}
