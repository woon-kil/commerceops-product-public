import { z } from 'zod';

// API의 parseAdjustment와 같은 규칙입니다(docs/openapi/stock-adjustments.openapi.json 참고). 서버도 같은 검사를 다시 합니다.
export const DELTA_MAX = 1_000_000;
export const REASON_MAX = 200;

export const DELTA_MESSAGE = `증감 수량은 0이 아닌 -${DELTA_MAX.toLocaleString('ko-KR')}~${DELTA_MAX.toLocaleString('ko-KR')} 정수여야 합니다.`;
export const REASON_MESSAGE = `조정 사유는 앞뒤 공백을 뺀 1~${REASON_MAX}자여야 합니다.`;

/** 서버처럼 앞뒤 공백을 지운 뒤 유니코드 코드 포인트로 셉니다. 이모지 하나도 한 글자입니다(UTF-16 길이를 세는 z.max·maxLength와 다름). */
export const reasonLength = (value: string) => [...value.trim()].length;

export const stockFormSchema = z.object({
  delta: z
    .string()
    .trim()
    .regex(/^[+-]?\d+$/, DELTA_MESSAGE)
    .transform(Number)
    .refine((n) => Number.isSafeInteger(n) && n !== 0 && Math.abs(n) <= DELTA_MAX, DELTA_MESSAGE),
  reason: z
    .string()
    .refine((value) => reasonLength(value) >= 1 && reasonLength(value) <= REASON_MAX, REASON_MESSAGE)
    .transform((value) => value.trim()),
});

export type StockFormInput = z.input<typeof stockFormSchema>;
export type StockFormValues = z.output<typeof stockFormSchema>;

export type StockAdjustment = {
  id: number;
  delta: number;
  stockBefore: number;
  stockAfter: number;
  reason: string;
  adminUserId: number;
  createdAt: string;
};
export type StockSnapshot = { sku: string; stock: number; items: StockAdjustment[] };
export type AdjustmentRequest = { requestId: string; delta: number; reason: string };

/**
 * 저장 결과의 세 갈래입니다.
 * applied: 반영됨(새로 반영 201 또는 이미 처리된 요청 200). unconfirmed: 반영됐을 수 있음(503 outcome unknown, 응답 없음).
 * rejected: 반영되지 않았음이 확정(4xx, outcome이 없는 503).
 */
export type AdjustOutcome =
  | { kind: 'applied'; adjustment: StockAdjustment; replayed: boolean; nextRequestId: string }
  | { kind: 'unconfirmed'; message: string }
  | { kind: 'rejected'; status: number; message: string };

export const UNCONFIRMED_MESSAGE = '재고 반영 결과를 확인하지 못했습니다. 반영되었을 수 있습니다. '
  + '「같은 내용으로 다시 반영」을 누르면 같은 요청으로 다시 보내며, 몇 번 보내도 한 번만 반영됩니다. '
  + '새로 고치면 새 조정으로 처리되니, 새로 고쳤다면 먼저 최근 조정 이력을 확인해 주세요.';

type ApiResult =
  | { ok: true; data: { adjustment: StockAdjustment; replayed: boolean } }
  | { ok: false; status: number; message: string; unconfirmed?: boolean };

/** 관리자 API 결과를 세 갈래로 나눕니다. adminRequest는 outcome 'unknown'과 응답 없음을 모두 unconfirmed로 표시합니다. */
export function classifyAdjustResult(result: ApiResult, nextRequestId: string, rejectedMessage: string): AdjustOutcome {
  if (result.ok) return { kind: 'applied', adjustment: result.data.adjustment, replayed: result.data.replayed, nextRequestId };
  if (result.unconfirmed) return { kind: 'unconfirmed', message: UNCONFIRMED_MESSAGE };
  return { kind: 'rejected', status: result.status, message: rejectedMessage };
}

export type SaveNotice =
  | { kind: 'applied'; adjustment: StockAdjustment; replayed: boolean }
  | { kind: 'unconfirmed' | 'rejected'; message: string };

/** 저장 결과를 받은 뒤의 화면 상태입니다. pendingRetry가 있으면 입력을 잠그고 그 값으로만 다시 보냅니다. */
export type SaveSettlement = { pendingRetry: AdjustmentRequest | null; notice: SaveNotice; retryError: string | null };

/**
 * 저장 결과를 화면 상태로 바꿉니다. sent는 실제로 보낸 값, retrying은 미확인 요청을 같은 값으로 다시 보낸 경우입니다.
 * 미확인 요청의 재시도가 거절(403·409·outcome 없는 503 등)돼도 처음 요청은 서버에 반영됐을 수 있으므로 미확인으로 남기고 잠금을 유지합니다.
 * 잠금은 반영 확인(200·201)으로만 풉니다. 처음 제출이 거절되면 반영되지 않았음이 확정이므로 입력을 고칠 수 있게 풉니다.
 */
export function settleSave(sent: AdjustmentRequest, retrying: boolean, outcome: AdjustOutcome): SaveSettlement {
  if (outcome.kind === 'applied') {
    return { pendingRetry: null, notice: { kind: 'applied', adjustment: outcome.adjustment, replayed: outcome.replayed }, retryError: null };
  }
  if (outcome.kind === 'unconfirmed') return { pendingRetry: sent, notice: outcome, retryError: null };
  if (retrying) {
    return {
      pendingRetry: sent,
      notice: { kind: 'unconfirmed', message: UNCONFIRMED_MESSAGE },
      retryError: `다시 반영 요청이 거절됐습니다: ${outcome.message} 처음 요청은 아직 확인되지 않았으니, 원인을 해결한 뒤 같은 내용으로 다시 반영해 주세요.`,
    };
  }
  return { pendingRetry: null, notice: { kind: 'rejected', message: outcome.message }, retryError: null };
}
