import { Injectable } from '@nestjs/common';

/**
 * Delivery Tracker 배송조회 호출. 근거(2026-12-08 확인):
 * - 엔드포인트·인증: https://tracker.delivery/en/docs/authentication
 *   POST https://apis.tracker.delivery/graphql, Authorization: TRACKQL-API-KEY {client_id}:{client_secret}
 * - 조회: https://tracker.delivery/en/docs/api-schema/operations/queries/track  track(carrierId, trackingNumber): TrackInfo
 *   lastEvent는 "가장 최근에 일어났을 가능성이 높은 이벤트"이며 events의 마지막 항목과 다를 수 있습니다(objects/track-info).
 * - 상태 코드: https://tracker.delivery/en/docs/api-schema/types/enums/track-event-status-code
 * - 오류: https://tracker.delivery/en/docs/error-handling  HTTP 200 응답에도 errors[].extensions.code가 올 수 있습니다.
 * - 택배사 ID: https://tracker.delivery/en/carriers  CJ대한통운 = kr.cjlogistics
 * 보낸 사람·받는 사람(sender·recipient·contact)은 개인정보라 요청하지 않습니다. 응답 본문은 로그에 남기지 않습니다.
 * 실서버 응답으로는 아직 검증하지 않았습니다(자격증명 미확보). 쿼리 형태는 공개 스키마 문서로 만들었습니다.
 */

export const TRACK_STATUS_CODES = [
  'UNKNOWN', 'INFORMATION_RECEIVED', 'AT_PICKUP', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'ATTEMPT_FAIL', 'DELIVERED', 'AVAILABLE_FOR_PICKUP', 'EXCEPTION',
] as const;
export type TrackStatusCode = (typeof TRACK_STATUS_CODES)[number];

/** 우리 택배사 코드 → Delivery Tracker 택배사 ID. 이번 배치는 CJ대한통운 한 곳만 지원합니다. */
export const TRACKER_CARRIER_IDS: Record<string, string> = { CJ: 'kr.cjlogistics' };

export interface TrackEvent {
  status: TrackStatusCode;
  /** UTC. 시각이 없는 이벤트는 null입니다. */
  time: Date | null;
  description: string | null;
}

export type TrackResult =
  | { kind: 'ok'; lastEvent: TrackEvent | null; events: TrackEvent[] }
  /** 실패 사유 코드: Delivery Tracker의 ErrorCode(NOT_FOUND 등), HTTP_5xx, TIMEOUT, NETWORK_ERROR, INVALID_RESPONSE, TRACKING_NUMBER_MISSING, TRACKING_NUMBER_MISMATCH */
  | { kind: 'failed'; code: string };

const TRACK_QUERY = `query Track($carrierId: ID!, $trackingNumber: String!) {
  track(carrierId: $carrierId, trackingNumber: $trackingNumber) {
    trackingNumber
    lastEvent { time status { code } description }
    events(last: 50) { edges { node { time status { code } description } } }
  }
}`;

const DESCRIPTION_MAX = 200;

const normalizeTrackingNumber = (value: string) => value.replace(/[-\s]/g, '');

function parseEvent(value: unknown): TrackEvent | null {
  if (typeof value !== 'object' || value === null) return null;
  const node = value as { time?: unknown; status?: { code?: unknown }; description?: unknown };
  const code = node.status?.code;
  const status = (TRACK_STATUS_CODES as readonly unknown[]).includes(code) ? code as TrackStatusCode : 'UNKNOWN';
  // RFC3339 시각은 오프셋을 반영해 UTC로 바꿉니다. 해석할 수 없으면 시각 없는 이벤트로 봅니다.
  const parsed = typeof node.time === 'string' ? new Date(node.time) : null;
  const time = parsed && !Number.isNaN(parsed.getTime()) ? parsed : null;
  const description = typeof node.description === 'string' ? node.description.slice(0, DESCRIPTION_MAX) : null;
  return { status, time, description };
}

@Injectable()
export class DeliveryTrackerClient {
  private readonly clientId = process.env.DELIVERY_TRACKER_CLIENT_ID ?? '';
  private readonly clientSecret = process.env.DELIVERY_TRACKER_CLIENT_SECRET ?? '';
  private readonly url = process.env.DELIVERY_TRACKER_API_URL || 'https://apis.tracker.delivery/graphql';
  // 문서 권장 상한은 15초지만, 웹 서버가 관리자 API를 4초에 끊으므로 그보다 먼저 정리된 실패 응답을 돌려주도록 3초로 둡니다.
  private readonly timeoutMs = Number(process.env.DELIVERY_TRACKER_TIMEOUT_MS || 3_000);

  get configured() {
    return this.clientId !== '' && this.clientSecret !== '';
  }

  async track(carrierId: string, trackingNumber: string): Promise<TrackResult> {
    let response: Response;
    let payload: unknown;
    try {
      response = await fetch(this.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `TRACKQL-API-KEY ${this.clientId}:${this.clientSecret}` },
        body: JSON.stringify({ query: TRACK_QUERY, variables: { carrierId, trackingNumber } }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      payload = await response.json().catch(() => undefined);
    } catch (error: unknown) {
      return { kind: 'failed', code: error instanceof Error && error.name === 'TimeoutError' ? 'TIMEOUT' : 'NETWORK_ERROR' };
    }
    const body = typeof payload === 'object' && payload !== null ? payload as { errors?: unknown; data?: { track?: unknown } } : undefined;
    // HTTP 상태보다 errors를 먼저 봅니다. 200 응답에도 오류가 올 수 있습니다.
    if (Array.isArray(body?.errors) && body.errors.length > 0) {
      const code = (body.errors[0] as { extensions?: { code?: unknown } })?.extensions?.code;
      return { kind: 'failed', code: typeof code === 'string' ? code.slice(0, 64) : 'GRAPHQL_ERROR' };
    }
    if (!response.ok) return { kind: 'failed', code: `HTTP_${response.status}` };
    const track = body?.data?.track;
    if (typeof track !== 'object' || track === null) return { kind: 'failed', code: 'INVALID_RESPONSE' };
    const info = track as { trackingNumber?: unknown; lastEvent?: unknown; events?: { edges?: unknown } };
    // 다른 운송장의 응답을 이 배송의 결과로 저장하지 않도록 응답 번호를 요청 번호와 대조합니다.
    // 등록할 때와 같이 하이픈·공백을 빼고 비교합니다. 번호가 없거나 다르면 실패로 봅니다(lastEvent가 null인 것은 정상).
    if (typeof info.trackingNumber !== 'string' || info.trackingNumber.trim() === '') return { kind: 'failed', code: 'TRACKING_NUMBER_MISSING' };
    if (normalizeTrackingNumber(info.trackingNumber) !== normalizeTrackingNumber(trackingNumber)) return { kind: 'failed', code: 'TRACKING_NUMBER_MISMATCH' };
    const edges = Array.isArray(info.events?.edges) ? info.events.edges : [];
    const events = edges.map((edge) => parseEvent((edge as { node?: unknown })?.node)).filter((event): event is TrackEvent => event !== null);
    return { kind: 'ok', lastEvent: parseEvent(info.lastEvent), events };
  }
}
