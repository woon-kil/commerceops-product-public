import { Injectable } from '@nestjs/common';

/**
 * Toss Payments 승인·조회 호출. 근거: https://docs.tosspayments.com/reference
 * - 승인: POST /v1/payments/confirm {paymentKey, orderId, amount}. Idempotency-Key 헤더로 같은 승인을 다시 보내면 첫 응답을 돌려받습니다(15일).
 * - 조회: GET /v1/payments/{paymentKey}. status가 DONE이면 승인된 결제입니다.
 * - 인증: Authorization: Basic base64("{시크릿 키}:").
 * 결과는 화면 처리 기준으로 나눕니다. 결제 식별자와 응답 본문은 로그에 남기지 않습니다.
 */

export interface TossPayment {
  paymentKey: string;
  orderId: string;
  status: string;
  totalAmount: number;
}

export type TossResult =
  | { kind: 'ok'; payment: TossPayment }
  /** Toss가 처리하지 않았음이 확실한 거절(카드 거절, 인증 만료, 잘못된 요청 등) */
  | { kind: 'rejected'; code: string }
  /** 결과를 모름: 연결 실패·시간 초과·5xx·일시 오류·이미 처리됨. 조회로 확정해야 합니다. */
  | { kind: 'unknown'; code: string };

/**
 * 승인 응답 중 결과를 모르는 것으로 볼 코드. 이미 처리됨(ALREADY_PROCESSED_PAYMENT)은 우리 이전 요청이 승인됐을 수 있으므로
 * 실패로 확정하지 않고 조회합니다. 일시 오류와 멱등 요청 처리 중도 같습니다.
 */
const UNKNOWN_CODES = new Set(['ALREADY_PROCESSED_PAYMENT', 'PROVIDER_ERROR', 'FAILED_PAYMENT_INTERNAL_SYSTEM_PROCESSING',
  'IDEMPOTENT_REQUEST_PROCESSING', 'FAILED_INTERNAL_SYSTEM_PROCESSING', 'UNKNOWN_PAYMENT_ERROR']);

/**
 * 연동 키 유형. 근거: https://docs.tosspayments.com/reference/using-api/api-keys, @tosspayments/tosspayments-sdk 2.10.0 타입 정의
 * - payment: API 개별 연동 키(클라이언트 test_ck, 시크릿 test_sk). SDK의 payment()(결제창)로 엽니다.
 * - widget: 주문서형·결제창형 연동 키(클라이언트 test_gck, 시크릿 test_gsk). SDK의 widgets()로 엽니다.
 * 이 POC는 실결제를 막기 위해 test_로 시작하는 테스트 키만 받습니다. 라이브 키(live_)면 결제 기능을 끕니다.
 */
export type TossKeyType = 'payment' | 'widget';

function secretKeyType(secretKey: string): TossKeyType | undefined {
  if (secretKey.startsWith('test_sk_')) return 'payment';
  if (secretKey.startsWith('test_gsk_')) return 'widget';
  return undefined;
}

const CLIENT_KEY_PREFIX: Record<TossKeyType, string> = { payment: 'test_ck_', widget: 'test_gck_' };

@Injectable()
export class TossClient {
  readonly secretKey = process.env.TOSS_SECRET_KEY ?? '';
  private readonly base = process.env.TOSS_API_BASE || 'https://api.tosspayments.com';
  private readonly timeoutMs = Number(process.env.TOSS_TIMEOUT_MS || 10_000);

  /** 시크릿 키가 테스트 키일 때만 true입니다. 라이브 키나 형식을 모르는 키로는 승인·조회를 호출하지 않습니다. */
  get configured() {
    return secretKeyType(this.secretKey) !== undefined;
  }

  /**
   * 브라우저 결제창에 넘길 클라이언트 키(TOSS_CLIENT_KEY). 시크릿 키와 같은 유형의 테스트 키일 때만 돌려줍니다.
   * 짝이 다른 키를 섞으면 Toss가 INVALID_API_KEY로 거절하므로 결제창을 열기 전에 막습니다.
   */
  checkoutKey(): { clientKey: string; keyType: TossKeyType } | undefined {
    const keyType = secretKeyType(this.secretKey);
    const clientKey = process.env.TOSS_CLIENT_KEY ?? '';
    if (!keyType || !clientKey.startsWith(CLIENT_KEY_PREFIX[keyType])) return undefined;
    return { clientKey, keyType };
  }

  confirm(paymentKey: string, orderId: string, amount: number, idempotencyKey: string): Promise<TossResult> {
    return this.request('POST', '/v1/payments/confirm', { paymentKey, orderId, amount }, idempotencyKey);
  }

  lookup(paymentKey: string): Promise<TossResult> {
    return this.request('GET', `/v1/payments/${encodeURIComponent(paymentKey)}`);
  }

  private async request(method: 'GET' | 'POST', path: string, body?: unknown, idempotencyKey?: string): Promise<TossResult> {
    const headers: Record<string, string> = { authorization: `Basic ${Buffer.from(`${this.secretKey}:`).toString('base64')}` };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
    let response: Response;
    let payload: Record<string, unknown> | undefined;
    try {
      response = await fetch(`${this.base}${path}`, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(this.timeoutMs),
      });
      payload = await response.json().catch(() => undefined) as Record<string, unknown> | undefined;
    } catch (error: unknown) {
      return { kind: 'unknown', code: error instanceof Error && error.name === 'TimeoutError' ? 'TIMEOUT' : 'NETWORK_ERROR' };
    }
    if (response.ok && payload && typeof payload.paymentKey === 'string' && typeof payload.status === 'string') {
      return {
        kind: 'ok',
        payment: { paymentKey: payload.paymentKey, orderId: String(payload.orderId), status: payload.status, totalAmount: Number(payload.totalAmount) },
      };
    }
    const code = typeof payload?.code === 'string' ? payload.code : `HTTP_${response.status}`;
    if (response.status >= 500 || !payload || UNKNOWN_CODES.has(code)) return { kind: 'unknown', code };
    return { kind: 'rejected', code };
  }
}
