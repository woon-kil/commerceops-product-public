'use server';

import { redirect } from 'next/navigation';
import { adminRequest, failureMessage } from '../admin-api';
import { unconfirmedShipNotice } from './ship-result';

export type TrackFormState = { error?: string };

export type ShipFormState = { error?: string; unconfirmed?: boolean; checkHref?: string; values: Record<string, string> };

function field(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === 'string' ? value : '';
}

/** 택배사·운송장 번호 검사와 정규화는 API가 합니다. 실패하면 입력값을 유지해 고쳐 다시 보낼 수 있습니다. */
export async function shipOrder(orderNo: string, _previous: ShipFormState, form: FormData): Promise<ShipFormState> {
  const values = { carrier: field(form, 'carrier'), trackingNumber: field(form, 'trackingNumber') };
  const result = await adminRequest('POST', `/orders/${encodeURIComponent(orderNo)}/shipment`, values);
  if (!result.ok) {
    // 결과 미확인이면 이미 발송됐을 수 있으므로, 다시 등록하기 전에 발송 완료 목록을 확인하게 합니다.
    const notice = unconfirmedShipNotice(result, orderNo);
    if (notice) return { ...notice, unconfirmed: true, values };
    return { error: failureMessage(result), values };
  }
  redirect(`/admin/orders?shipped=${encodeURIComponent(orderNo)}`);
}

/** 외부 배송조회로 배송 상태를 갱신합니다. 실패하면 API가 마지막 성공 상태를 유지하고, 화면은 사유를 보여 줍니다. */
export async function refreshTracking(orderNo: string, _previous: TrackFormState, _form: FormData): Promise<TrackFormState> {
  const result = await adminRequest('POST', `/orders/${encodeURIComponent(orderNo)}/shipment/tracking`, {});
  if (!result.ok) return { error: failureMessage(result) };
  redirect(`/admin/orders?status=SHIPPED&tracked=${encodeURIComponent(orderNo)}`);
}

/** 미접수가 확정된 발송 알림만 다시 대기열에 넣습니다. 발송 결과는 기다리지 않고 목록에서 상태로 확인합니다. */
export async function retryNotification(orderNo: string, _previous: TrackFormState, _form: FormData): Promise<TrackFormState> {
  const result = await adminRequest('POST', `/orders/${encodeURIComponent(orderNo)}/shipment/notification/retry`, {});
  if (!result.ok) return { error: failureMessage(result) };
  redirect(`/admin/orders?status=SHIPPED&notified=${encodeURIComponent(orderNo)}`);
}
