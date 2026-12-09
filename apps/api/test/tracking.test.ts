/**
 * 외부 배송조회(Delivery Tracker) 수동 갱신 통합 테스트.
 * 격리 DB(compose test 프로필의 tmpfs MySQL)와 테스트 프로세스 안의 모의 GraphQL 서버를 씁니다. 실서버는 호출하지 않습니다.
 * 운송장 번호·자격증명은 모두 가짜 값입니다.
 */
import { strict as assert } from 'node:assert';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import * as http from 'node:http';
import { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, test } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { createConnection, Connection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';

process.env.DB_HOST = process.env.TEST_DB_HOST ?? 'test-db';
process.env.DB_PORT = process.env.TEST_DB_PORT ?? '3306';
process.env.DB_USER ??= 'commerceops';
process.env.DB_NAME ??= 'commerceops';
process.env.DB_ALLOW_PUBLIC_KEY_RETRIEVAL = '1';
process.env.APP_ORIGIN = 'http://localhost:3000';
process.env.RESERVATION_EXPIRY_INTERVAL_MS = '0';
process.env.PAYMENT_RECONCILE_INTERVAL_MS = '0';
process.env.DELIVERY_TRACKER_CLIENT_ID = 'mock-client-id';
process.env.DELIVERY_TRACKER_CLIENT_SECRET = 'mock-client-secret';
process.env.DELIVERY_TRACKER_TIMEOUT_MS = '300';

const APP_ORIGIN = 'http://localhost:3000';
const runId = Date.now() % 1_000_000_000;
const sha256 = (value: string) => createHash('sha256').update(value).digest();

type Reply = { status?: number; body?: unknown; raw?: string; delayMs?: number };
/** 모의 공급사: 다음 응답을 차례로 꺼내 씁니다. 받은 요청은 기록합니다. */
const mock = { replies: [] as Reply[], requests: [] as { authorization?: string; query: string; variables: Record<string, unknown> }[] };
let mockServer: http.Server;

const event = (time: string, code: string, description: string) => ({ time, status: { code, name: code }, description });
/** 이 값을 trackingNumber에 두면 모의 서버가 요청한 운송장 번호로 바꿔 응답합니다. */
const ECHO_TRACKING_NUMBER = '__ECHO__';
const trackReply = (
  events: ReturnType<typeof event>[], lastEvent: ReturnType<typeof event> | null = events[events.length - 1], trackingNumber: string = ECHO_TRACKING_NUMBER,
): Reply => ({
  body: { data: { track: { trackingNumber, lastEvent, events: { edges: events.map((node) => ({ node })) } } } },
});

let app: INestApplication;
let base: string;
let db: Connection;
let admin: { userId: number; cookie: string };
let customer: { userId: number; cookie: string };
let otherCustomer: { userId: number; cookie: string };

async function createAccount(role: 'ADMIN' | 'CUSTOMER') {
  const [user] = await db.execute<ResultSetHeader>(
    `INSERT INTO users (provider, subject, role, last_login_at) VALUES ('test', ?, ?, UTC_TIMESTAMP(3))`,
    [`TRK-${role}-${runId}-${randomBytes(4).toString('hex')}`, role],
  );
  const token = randomBytes(32).toString('base64url');
  await db.execute(`INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, UTC_TIMESTAMP(3) + INTERVAL 1 HOUR)`, [sha256(token), user.insertId]);
  return { userId: user.insertId, cookie: `co_session=${token}` };
}

async function call(method: string, path: string, options: { cookie?: string; origin?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = {};
  if (options.cookie) headers.cookie = options.cookie;
  if (options.origin) headers.origin = options.origin;
  let body: string | undefined;
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  const response = await fetch(`${base}/api/v1${path}`, { method, headers, body });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) : undefined };
}

const refresh = (orderNo: string, cookie = admin.cookie, origin = APP_ORIGIN) =>
  call('POST', `/admin/orders/${orderNo}/shipment/tracking`, { cookie, origin, body: {} });

/** 발송된 주문 하나를 만듭니다(주문 SQL → 관리자 API로 운송장 등록). */
async function shippedOrder(carrier = 'CJ') {
  const orderNo = `O20261208-${randomBytes(5).toString('hex').toUpperCase()}`;
  await db.execute(
    `INSERT INTO orders (order_no, user_id, idempotency_key, request_hash, status, total_krw) VALUES (?, ?, ?, ?, 'PAID', 15000)`,
    [orderNo, customer.userId, randomUUID(), sha256(orderNo)],
  );
  const shipped = await call('POST', `/admin/orders/${orderNo}/shipment`, {
    cookie: admin.cookie, origin: APP_ORIGIN, body: { carrier, trackingNumber: `6${String(randomBytes(4).readUInt32BE()).padStart(11, '0')}` },
  });
  assert.equal(shipped.status, 201, JSON.stringify(shipped.json));
  return orderNo;
}

const millis = (value: string | null) => value === null ? null : value.replace(/(\.\d{3})\d{3}Z$/, '$1Z');

async function dbState(orderNo: string) {
  const [[row]] = await db.execute<RowDataPacket[]>(
    `SELECT o.status AS orderStatus, s.id, s.tracking_status AS status,
       DATE_FORMAT(s.tracking_event_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS eventAt,
       DATE_FORMAT(s.tracking_checked_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS checkedAt,
       s.tracking_error_code AS errorCode, s.tracking_failed_at IS NOT NULL AS failed
     FROM orders o JOIN shipments s ON s.order_id = o.id WHERE o.order_no = ?`, [orderNo],
  );
  const [[{ events }]] = await db.execute<RowDataPacket[]>('SELECT COUNT(*) AS events FROM shipment_events WHERE shipment_id = ?', [row.id]);
  return {
    orderStatus: row.orderStatus as string, status: row.status as string | null, eventAt: millis(row.eventAt),
    checkedAt: millis(row.checkedAt), errorCode: row.errorCode as string | null, failed: Number(row.failed) === 1, events: Number(events),
  };
}

const T1 = '2026-12-07T09:00:00+09:00'; // = 00:00Z
const T2 = '2026-12-07T03:00:00Z';
const T3 = '2026-12-07T15:30:00+09:00'; // = 06:30Z

before(async () => {
  mockServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString());
      mock.requests.push({ authorization: req.headers.authorization, query: parsed.query, variables: parsed.variables });
      const reply = mock.replies.shift() ?? { status: 500, body: {} };
      const track = (reply.body as { data?: { track?: { trackingNumber?: unknown } } } | undefined)?.data?.track;
      if (track?.trackingNumber === ECHO_TRACKING_NUMBER) track.trackingNumber = parsed.variables.trackingNumber;
      setTimeout(() => {
        if (res.destroyed) return;
        res.writeHead(reply.status ?? 200, { 'content-type': 'application/json' });
        res.end(reply.raw ?? JSON.stringify(reply.body));
      }, reply.delayMs ?? 0);
    });
  });
  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  process.env.DELIVERY_TRACKER_API_URL = `http://127.0.0.1:${(mockServer.address() as AddressInfo).port}/graphql`;

  const { createApp } = await import('../src/app');
  app = await createApp();
  app.useLogger(['error']);
  await app.listen(0, '127.0.0.1');
  base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  db = await createConnection({
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.DB_USER,
    password: process.env.DB_PASSWORD, database: process.env.DB_NAME, allowPublicKeyRetrieval: true,
  });
  admin = await createAccount('ADMIN');
  customer = await createAccount('CUSTOMER');
  otherCustomer = await createAccount('CUSTOMER');
});

beforeEach(() => {
  mock.replies = [];
  mock.requests = [];
});

after(async () => {
  await db?.end();
  await app?.close();
  mockServer?.closeAllConnections();
  await new Promise((resolve) => mockServer?.close(resolve));
});

describe('외부 배송조회 수동 갱신', () => {
  test('010 마이그레이션이 적용되어 있다', async () => {
    const [rows] = await db.execute<RowDataPacket[]>(`SELECT version FROM schema_migrations WHERE version = '010-delivery-tracking'`);
    assert.equal(rows.length, 1);
  });

  test('정상 조회: 상태·이벤트 시각·이력이 저장되고 고객 상세에 마지막 상태와 조회 시각이 보인다', async () => {
    const orderNo = await shippedOrder();
    mock.replies.push(trackReply([event(T1, 'AT_PICKUP', '집화처리'), event(T2, 'IN_TRANSIT', '간선상차')]));
    const response = await refresh(orderNo);
    assert.equal(response.status, 200, JSON.stringify(response.json));
    assert.equal(response.json.shipment.tracking.status, 'IN_TRANSIT');

    // 요청 형식: API 키 헤더, CJ대한통운 ID, 개인정보 필드 미요청
    assert.equal(mock.requests.length, 1);
    assert.equal(mock.requests[0].authorization, 'TRACKQL-API-KEY mock-client-id:mock-client-secret');
    assert.equal(mock.requests[0].variables.carrierId, 'kr.cjlogistics');
    assert.doesNotMatch(mock.requests[0].query, /sender|recipient|contact/);

    const state = await dbState(orderNo);
    assert.deepEqual({ ...state, checkedAt: undefined }, {
      orderStatus: 'SHIPPED', status: 'IN_TRANSIT', eventAt: '2026-12-07T03:00:00.000Z', checkedAt: undefined, errorCode: null, failed: false, events: 2,
    });
    assert.ok(state.checkedAt);

    const detail = await call('GET', `/orders/${orderNo}`, { cookie: customer.cookie });
    assert.equal(detail.status, 200);
    assert.deepEqual(detail.json.order.shipment.tracking, { status: 'IN_TRANSIT', eventAt: '2026-12-07T03:00:00.000Z', checkedAt: state.checkedAt });
    assert.equal(detail.json.order.status, 'SHIPPED', 'order status is not changed in this batch');
  });

  test('중복 응답: 같은 응답을 다시 받으면 이력 수는 그대로이고 조회 시각만 새로 기록된다', async () => {
    const orderNo = await shippedOrder();
    const reply = trackReply([event(T1, 'AT_PICKUP', '집화처리'), event(T2, 'IN_TRANSIT', '간선상차')]);
    mock.replies.push(reply);
    assert.equal((await refresh(orderNo)).status, 200);
    const first = await dbState(orderNo);
    await new Promise((resolve) => setTimeout(resolve, 20));
    mock.replies.push(reply);
    assert.equal((await refresh(orderNo)).status, 200);
    const second = await dbState(orderNo);
    assert.equal(second.events, 2);
    assert.equal(second.status, 'IN_TRANSIT');
    assert.equal(second.eventAt, first.eventAt);
    assert.ok(second.checkedAt! > first.checkedAt!, 'checked time moves forward');
  });

  test('역순 응답: 배송 완료 뒤 오래된 응답이 와도 DELIVERED를 되돌리지 않는다(오프셋이 다른 시각 비교 포함)', async () => {
    const orderNo = await shippedOrder();
    mock.replies.push(trackReply([event(T1, 'AT_PICKUP', '집화처리'), event(T2, 'IN_TRANSIT', '간선상차'), event(T3, 'DELIVERED', '배달완료')]));
    assert.equal((await refresh(orderNo)).status, 200);
    mock.replies.push(trackReply([event(T1, 'AT_PICKUP', '집화처리'), event(T2, 'IN_TRANSIT', '간선상차')]));
    assert.equal((await refresh(orderNo)).status, 200);
    const state = await dbState(orderNo);
    assert.equal(state.status, 'DELIVERED');
    assert.equal(state.eventAt, '2026-12-07T06:30:00.000Z');
    assert.equal(state.events, 3);
    // 배송 완료 뒤에는 더 늦은 시각의 다른 상태도 반영하지 않습니다.
    mock.replies.push(trackReply([event('2026-12-08T00:00:00Z', 'EXCEPTION', '반송')]));
    assert.equal((await refresh(orderNo)).status, 200);
    assert.equal((await dbState(orderNo)).status, 'DELIVERED');
  });

  test('역순 응답: 배송 완료 전에도 이벤트 시각이 더 이른 응답으로는 상태를 되돌리지 않는다', async () => {
    const orderNo = await shippedOrder();
    mock.replies.push(trackReply([event(T2, 'IN_TRANSIT', '간선상차')]));
    assert.equal((await refresh(orderNo)).status, 200);
    // T1(+09:00) = 00:00Z는 T2(03:00Z)보다 이릅니다. 문자열로 비교하면 반대로 판단됩니다.
    mock.replies.push(trackReply([event(T1, 'AT_PICKUP', '집화처리')]));
    assert.equal((await refresh(orderNo)).status, 200);
    const state = await dbState(orderNo);
    assert.equal(state.status, 'IN_TRANSIT');
    assert.equal(state.eventAt, '2026-12-07T03:00:00.000Z');
  });

  test('장애: 500·200+errors·NOT_FOUND·잘못된 JSON·시간 초과는 502이고 마지막 성공 상태와 조회 시각을 보존한다', async () => {
    const orderNo = await shippedOrder();
    mock.replies.push(trackReply([event(T2, 'IN_TRANSIT', '간선상차')]));
    assert.equal((await refresh(orderNo)).status, 200);
    const success = await dbState(orderNo);

    const faults: [Reply, string][] = [
      [{ status: 500, body: {} }, 'HTTP_500'],
      [{ status: 200, body: { errors: [{ message: 'x', extensions: { code: 'INTERNAL' } }], data: null } }, 'INTERNAL'],
      [{ status: 200, body: { errors: [{ message: 'x', extensions: { code: 'NOT_FOUND' } }], data: { track: null } } }, 'NOT_FOUND'],
      [{ status: 200, raw: '{not json' }, 'INVALID_RESPONSE'],
      [{ status: 200, body: { data: { track: null } } }, 'INVALID_RESPONSE'],
      [{ delayMs: 1500, body: trackReply([event(T3, 'DELIVERED', '배달완료')]).body }, 'TIMEOUT'],
    ];
    for (const [reply, code] of faults) {
      mock.replies.push(reply);
      const response = await refresh(orderNo);
      assert.equal(response.status, 502, code);
      assert.equal(response.json.code, 'TRACKING_LOOKUP_FAILED');
      assert.equal(response.json.reason, code);
      const state = await dbState(orderNo);
      assert.deepEqual(
        { status: state.status, eventAt: state.eventAt, checkedAt: state.checkedAt, events: state.events },
        { status: success.status, eventAt: success.eventAt, checkedAt: success.checkedAt, events: success.events }, code,
      );
      assert.equal(state.errorCode, code);
      assert.equal(state.failed, true);
      const detail = await call('GET', `/orders/${orderNo}`, { cookie: customer.cookie });
      assert.equal(detail.json.order.shipment.tracking.status, 'IN_TRANSIT', code);
    }
    const listed = await call('GET', `/admin/orders?status=SHIPPED&orderNo=${orderNo}`, { cookie: admin.cookie });
    assert.equal(listed.json.items[0].trackingError.code, 'TIMEOUT');

    // 다음 성공 조회는 실패 기록을 지웁니다.
    mock.replies.push(trackReply([event(T3, 'DELIVERED', '배달완료')]));
    assert.equal((await refresh(orderNo)).status, 200);
    const recovered = await dbState(orderNo);
    assert.deepEqual({ status: recovered.status, errorCode: recovered.errorCode, failed: recovered.failed }, { status: 'DELIVERED', errorCode: null, failed: false });
    assert.equal((await call('GET', `/admin/orders?status=SHIPPED&orderNo=${orderNo}`, { cookie: admin.cookie })).json.items[0].trackingError, null);
  });

  test('응답 운송장 번호 검증: 번호가 다르거나 없으면(track: {}) 502이고 마지막 성공 상태·조회 시각·이력을 보존한다', async () => {
    const orderNo = await shippedOrder();
    mock.replies.push(trackReply([event(T1, 'AT_PICKUP', '집화처리'), event(T2, 'IN_TRANSIT', '간선상차')]));
    assert.equal((await refresh(orderNo)).status, 200);
    const success = await dbState(orderNo);

    const faults: [Reply, string][] = [
      // 다른 운송장의 배송 완료 응답이 섞여 들어온 경우
      [trackReply([event(T3, 'DELIVERED', '배달완료')], undefined, '699999999999'), 'TRACKING_NUMBER_MISMATCH'],
      [{ status: 200, body: { data: { track: {} } } }, 'TRACKING_NUMBER_MISSING'],
    ];
    for (const [reply, code] of faults) {
      mock.replies.push(reply);
      const response = await refresh(orderNo);
      assert.equal(response.status, 502, `${code} ${JSON.stringify(response.json)}`);
      assert.equal(response.json.code, 'TRACKING_LOOKUP_FAILED');
      assert.equal(response.json.reason, code);
      const state = await dbState(orderNo);
      assert.deepEqual(
        { status: state.status, eventAt: state.eventAt, checkedAt: state.checkedAt, events: state.events },
        { status: success.status, eventAt: success.eventAt, checkedAt: success.checkedAt, events: success.events }, code,
      );
      assert.deepEqual({ errorCode: state.errorCode, failed: state.failed }, { errorCode: code, failed: true });
      const detail = await call('GET', `/orders/${orderNo}`, { cookie: customer.cookie });
      assert.deepEqual(detail.json.order.shipment.tracking, { status: success.status, eventAt: success.eventAt, checkedAt: success.checkedAt }, code);
    }
  });

  test('응답 운송장 번호가 일치하고 lastEvent가 null이면 정상 응답(200)으로 처리한다', async () => {
    const orderNo = await shippedOrder();
    mock.replies.push(trackReply([], null));
    const response = await refresh(orderNo);
    assert.equal(response.status, 200, JSON.stringify(response.json));
    const state = await dbState(orderNo);
    assert.deepEqual({ status: state.status, eventAt: state.eventAt, errorCode: state.errorCode, failed: state.failed, events: state.events },
      { status: 'UNKNOWN', eventAt: null, errorCode: null, failed: false, events: 0 });
    assert.ok(state.checkedAt);
  });

  test('권한: 비로그인 401, 고객 403, 다른 Origin 403이고 외부 조회를 하지 않는다. 다른 고객은 주문 상세 404', async () => {
    const orderNo = await shippedOrder();
    assert.equal((await call('POST', `/admin/orders/${orderNo}/shipment/tracking`, { body: {} })).status, 401);
    assert.equal((await refresh(orderNo, customer.cookie)).status, 403);
    assert.equal((await refresh(orderNo, admin.cookie, 'https://evil.example')).status, 403);
    assert.equal(mock.requests.length, 0);
    assert.equal((await dbState(orderNo)).checkedAt, null);
    assert.equal((await call('GET', `/orders/${orderNo}`, { cookie: otherCustomer.cookie })).status, 404);
  });

  test('미지원 택배사 409, 발송 전 주문·없는 주문 404, 키 미설정 503이고 외부 조회를 하지 않는다', async () => {
    const hanjin = await shippedOrder('HANJIN');
    const unsupported = await refresh(hanjin);
    assert.equal(unsupported.status, 409);
    assert.equal(unsupported.json.code, 'TRACKING_CARRIER_UNSUPPORTED');
    assert.equal((await dbState(hanjin)).errorCode, null);

    const paid = `O20261208-${randomBytes(5).toString('hex').toUpperCase()}`;
    await db.execute(
      `INSERT INTO orders (order_no, user_id, idempotency_key, request_hash, status, total_krw) VALUES (?, ?, ?, ?, 'PAID', 15000)`,
      [paid, customer.userId, randomUUID(), sha256(paid)],
    );
    assert.equal((await refresh(paid)).status, 404);
    assert.equal((await refresh('O20261208-0000000000')).status, 404);
    assert.equal((await call('POST', `/admin/orders/${paid}/shipment/tracking`, { cookie: admin.cookie, origin: APP_ORIGIN, body: { force: true } })).status, 400);

    const { DeliveryTrackerClient } = await import('../src/delivery-tracker');
    const tracker = app.get(DeliveryTrackerClient);
    Object.defineProperty(tracker, 'configured', { get: () => false, configurable: true });
    try {
      const orderNo = await shippedOrder();
      const response = await refresh(orderNo);
      assert.equal(response.status, 503);
      assert.equal(response.json.code, 'TRACKING_UNAVAILABLE');
    } finally {
      delete (tracker as unknown as Record<string, unknown>).configured;
    }
    assert.equal(mock.requests.length, 0);
  });
});
