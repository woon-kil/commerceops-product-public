import { Injectable } from '@nestjs/common';
import { createHmac, randomBytes } from 'node:crypto';

/**
 * SOLAPI 문자 발송 호출. 근거(2026-12-08 확인, https://solapi.com/developers/api/...):
 * - 인증(authentication-api-key): Authorization: HMAC-SHA256 apiKey=<키>, date=<ISO 8601>, salt=<12~64바이트, 요청마다 새 값>,
 *   signature=<HMAC-SHA256(API Secret, date + salt) hex>. 서버 시각 ±15분, 같은 서명 재사용 불가.
 * - 그룹 방식(msg-groups-*): POST /messages/v4/groups(빈 그룹, PENDING) → PUT /messages/v4/groups/:groupId/messages(메시지 추가,
 *   응답 errorCount·resultList[].statusCode, 2000 정상 접수) → POST /messages/v4/groups/:groupId/send("PENDING 상태인 그룹만 발송").
 * - 조회: GET /messages/v4/groups/:groupId(그룹 status·count), GET /messages/v4/groups/:groupId/messages(메시지 statusCode, 4000 수신 완료).
 * - 오류(start): { errorCode, errorMessage }. errorMessage는 저장·로그하지 않습니다.
 * 수신번호·발신번호·키는 로그에 남기지 않습니다. 실서버로는 검증하지 않았습니다(실발송 없음).
 */

export type SolapiFailure = { kind: 'failed'; code: string };
/** groupId는 응답에 담긴 그룹 ID입니다(없으면 null). 호출한 그룹과 같은지는 쓰는 쪽이 대조합니다. */
export type GroupInfo = { groupId: string | null; status: string; total: number; registeredFailed: number };

type Response<T> = { kind: 'ok'; body: T } | SolapiFailure;

const CODE_MAX = 64;
const asCode = (value: unknown) => typeof value === 'string' && value.trim() !== '' ? value.slice(0, CODE_MAX) : undefined;

function parseGroup(body: unknown): GroupInfo | undefined {
  const group = body as { groupId?: unknown; status?: unknown; count?: { total?: unknown; registeredFailed?: unknown } } | undefined;
  if (typeof group?.status !== 'string') return undefined;
  return { groupId: typeof group.groupId === 'string' ? group.groupId : null, status: group.status, total: Number(group.count?.total ?? 0), registeredFailed: Number(group.count?.registeredFailed ?? 0) };
}

@Injectable()
export class SolapiClient {
  private readonly apiKey = process.env.SOLAPI_API_KEY ?? '';
  private readonly apiSecret = process.env.SOLAPI_API_SECRET ?? '';
  private readonly sender = process.env.SOLAPI_SENDER_NUMBER ?? '';
  private readonly baseUrl = (process.env.SOLAPI_API_URL || 'https://api.solapi.com').replace(/\/$/, '');
  // 그룹 생성·추가·발송 세 번을 합쳐도 짧게 끝나도록 한 번에 2초를 둡니다.
  readonly timeoutMs = Number(process.env.SOLAPI_TIMEOUT_MS || 2_000);

  /** 키·시크릿·발신번호가 모두 있어야 호출합니다. 하나라도 없으면 대기 항목은 PENDING으로 남습니다. */
  get configured() {
    return this.apiKey !== '' && this.apiSecret !== '' && this.sender !== '';
  }

  private authorization() {
    const date = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const salt = randomBytes(16).toString('hex');
    const signature = createHmac('sha256', this.apiSecret).update(date + salt).digest('hex');
    return `HMAC-SHA256 apiKey=${this.apiKey}, date=${date}, salt=${salt}, signature=${signature}`;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<Response<T>> {
    let response: globalThis.Response;
    let payload: unknown;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: { 'content-type': 'application/json', authorization: this.authorization() },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      payload = await response.json().catch(() => undefined);
    } catch (error: unknown) {
      return { kind: 'failed', code: error instanceof Error && error.name === 'TimeoutError' ? 'TIMEOUT' : 'NETWORK_ERROR' };
    }
    if (!response.ok) {
      return { kind: 'failed', code: asCode((payload as { errorCode?: unknown } | undefined)?.errorCode) ?? `HTTP_${response.status}` };
    }
    if (typeof payload !== 'object' || payload === null) return { kind: 'failed', code: 'INVALID_RESPONSE' };
    return { kind: 'ok', body: payload as T };
  }

  async createGroup(): Promise<{ kind: 'ok'; groupId: string } | SolapiFailure> {
    const result = await this.request<{ groupId?: unknown }>('POST', '/messages/v4/groups', {});
    if (result.kind === 'failed') return result;
    const groupId = result.body.groupId;
    return typeof groupId === 'string' && groupId !== '' ? { kind: 'ok', groupId } : { kind: 'failed', code: 'INVALID_RESPONSE' };
  }

  /** SMS 한 건을 그룹에 추가합니다. rejected는 공급사가 응답으로 접수를 거절한 경우(메시지 단위 상태 코드)입니다. */
  async addSms(groupId: string, to: string, text: string): Promise<{ kind: 'ok'; messageId: string | null } | { kind: 'rejected'; code: string } | SolapiFailure> {
    const result = await this.request<{ errorCount?: unknown; resultList?: unknown }>(
      'PUT', `/messages/v4/groups/${encodeURIComponent(groupId)}/messages`, { messages: [{ to, from: this.sender, text, type: 'SMS' }] },
    );
    if (result.kind === 'failed') return result;
    const first = (Array.isArray(result.body.resultList) ? result.body.resultList[0] : undefined) as { statusCode?: unknown; messageId?: unknown } | undefined;
    const statusCode = asCode(first?.statusCode);
    if (Number(result.body.errorCount ?? 0) > 0 || (statusCode !== undefined && statusCode !== '2000')) {
      return { kind: 'rejected', code: statusCode ?? 'REGISTER_FAILED' };
    }
    if (statusCode !== '2000') return { kind: 'failed', code: 'INVALID_RESPONSE' };
    return { kind: 'ok', messageId: typeof first?.messageId === 'string' ? first.messageId.slice(0, 40) : null };
  }

  async sendGroup(groupId: string): Promise<{ kind: 'ok'; group: GroupInfo } | SolapiFailure> {
    const result = await this.request<unknown>('POST', `/messages/v4/groups/${encodeURIComponent(groupId)}/send`, {});
    if (result.kind === 'failed') return result;
    const group = parseGroup(result.body);
    return group ? { kind: 'ok', group } : { kind: 'failed', code: 'INVALID_RESPONSE' };
  }

  async getGroup(groupId: string): Promise<{ kind: 'ok'; group: GroupInfo } | SolapiFailure> {
    const result = await this.request<unknown>('GET', `/messages/v4/groups/${encodeURIComponent(groupId)}`);
    if (result.kind === 'failed') return result;
    const group = parseGroup(result.body);
    return group ? { kind: 'ok', group } : { kind: 'failed', code: 'INVALID_RESPONSE' };
  }

  /** 그룹의 첫 메시지 상태 코드(4000 수신 완료 등). 아직 코드가 없으면 null입니다. */
  async getMessageStatus(groupId: string): Promise<{ kind: 'ok'; statusCode: string | null } | SolapiFailure> {
    const result = await this.request<{ messageList?: unknown }>('GET', `/messages/v4/groups/${encodeURIComponent(groupId)}/messages?limit=1`);
    if (result.kind === 'failed') return result;
    const list = result.body.messageList;
    if (typeof list !== 'object' || list === null) return { kind: 'failed', code: 'INVALID_RESPONSE' };
    const first = Object.values(list)[0] as { statusCode?: unknown } | undefined;
    return { kind: 'ok', statusCode: asCode(first?.statusCode)?.slice(0, 16) ?? null };
  }
}
