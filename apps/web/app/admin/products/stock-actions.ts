'use server';

import { randomUUID } from 'node:crypto';
import { adminRequest, failureMessage } from '../admin-api';
import { classifyAdjustResult, type AdjustmentRequest, type AdjustOutcome, type StockSnapshot } from './stock-schema';

export type StockLoad = { ok: true; data: StockSnapshot } | { ok: false; status: number; message: string };

const path = (sku: string) => `/products/${encodeURIComponent(sku)}/stock-adjustments`;

/** 현재 재고와 최근 이력을 관리자 API에서 읽습니다. 인증은 기존처럼 서버가 세션 쿠키를 붙여 처리합니다. */
export async function loadStock(sku: string): Promise<StockLoad> {
  const result = await adminRequest<StockSnapshot>('GET', path(sku));
  return result.ok ? result : { ok: false, status: result.status, message: failureMessage(result) };
}

/**
 * 재고 조정을 한 번 보냅니다. 값 검증은 API가 다시 하므로 받은 값을 그대로 전달합니다.
 * 반영되면 다음 조정에 쓸 새 요청 식별자를 함께 돌려줍니다(브라우저 crypto.randomUUID는 HTTPS에서만 동작).
 */
export async function submitStockAdjustment(sku: string, input: AdjustmentRequest): Promise<AdjustOutcome> {
  const result = await adminRequest<{ adjustment: StockSnapshot['items'][number]; replayed: boolean }>('POST', path(sku), {
    requestId: input.requestId,
    delta: input.delta,
    reason: input.reason,
  });
  return classifyAdjustResult(result, randomUUID(), result.ok ? '' : failureMessage(result));
}
