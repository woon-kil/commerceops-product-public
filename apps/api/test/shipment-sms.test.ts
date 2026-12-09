/**
 * 발송 알림(SMS) 통합 테스트. 격리 DB(compose test 프로필의 tmpfs MySQL)와 테스트 프로세스 안의 모의 SOLAPI 서버를 씁니다.
 * 실제 SOLAPI는 호출하지 않습니다. 키·시크릿·발신번호·수신번호는 모두 가짜 값입니다.
 * 모의 서버는 그룹 상태(PENDING → SENDING, PENDING 그룹만 발송)와 그룹별 메시지를 기억하고 HMAC 서명을 다시 계산해 검사합니다.
 */
import { strict as assert } from 'node:assert';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import * as http from 'node:http';
import { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, test } from 'node:test';
import type { INestApplication, LoggerService } from '@nestjs/common';
import { createConnection, Connection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';

process.env.DB_HOST = process.env.TEST_DB_HOST ?? 'test-db';
process.env.DB_PORT = process.env.TEST_DB_PORT ?? '3306';
process.env.DB_USER ??= 'commerceops';
process.env.DB_NAME ??= 'commerceops';
process.env.DB_ALLOW_PUBLIC_KEY_RETRIEVAL = '1';
process.env.APP_ORIGIN = 'http://localhost:3000';
process.env.RESERVATION_EXPIRY_INTERVAL_MS = '0';
process.env.PAYMENT_RECONCILE_INTERVAL_MS = '0';
process.env.SHIPMENT_SMS_INTERVAL_MS = '0';
process.env.SOLAPI_TIMEOUT_MS = '300';

const API_KEY = 'MOCKSOLAPIKEY0001';
const API_SECRET = 'mock-solapi-secret-value-0001';
const SENDER = '0299990000';
const PHONE = '01099990000';
const APP_ORIGIN = 'http://localhost:3000';
const runId = Date.now() % 1_000_000_000;
const sha256 = (value: string) => createHash('sha256').update(value).digest();

function useSolapiKeys(on: boolean) {
  process.env.SOLAPI_API_KEY = on ? API_KEY : '';
  process.env.SOLAPI_API_SECRET = on ? API_SECRET : '';
  process.env.SOLAPI_SENDER_NUMBER = on ? SENDER : '';
}

// ---- 모의 SOLAPI ----
type Message = { to: string; from: string; text: string; type: string };
type Group = { status: string; messages: Message[] };
/** status: 처리하지 않고 이 응답을 돌려줍니다. lose: 정상 처리한 뒤 응답만 늦게 보냅니다(클라이언트 시간 초과). reject: 메시지 추가 거절 코드. */
type Fault = { status: number; body: unknown } | { lose: true } | { reject: string };
const sol = {
  groups: new Map<string, Group>(),
  faults: { create: [] as Fault[], add: [] as Fault[], send: [] as Fault[], get: [] as Fault[] },
  salts: new Set<string>(),
  authRejected: 0,
  requests: [] as { method: string; path: string }[],
};
let solServer: http.Server;
let groupSeq = 0;

const groupBody = (groupId: string, group: Group) => ({
  groupId, status: group.status, count: { total: group.messages.length, registeredFailed: 0, registeredSuccess: group.messages.length },
});

function verifyAuth(header: string | undefined): boolean {
  const match = /^HMAC-SHA256 apiKey=([^,]+), date=([^,]+), salt=([^,]+), signature=([0-9a-f]{64})$/.exec(header ?? '');
  if (!match) return false;
  const [, apiKey, date, salt, signature] = match;
  const skew = Math.abs(Date.now() - new Date(date).getTime());
  const expected = createHmac('sha256', API_SECRET).update(date + salt).digest('hex');
  if (apiKey !== API_KEY || !(skew < 15 * 60_000) || salt.length < 12 || salt.length > 64 || sol.salts.has(salt) || signature !== expected) return false;
  sol.salts.add(salt);
  return true;
}

function handle(method: string, path: string, body: Record<string, unknown>): [number, unknown] {
  const take = (key: keyof typeof sol.faults) => sol.faults[key].shift();
  let m: RegExpExecArray | null;
  if (method === 'POST' && path === '/messages/v4/groups') {
    const fault = take('create');
    if (fault && 'status' in fault) return [fault.status, fault.body];
    const groupId = `G4V${String(++groupSeq).padStart(29, '0')}`;
    sol.groups.set(groupId, { status: 'PENDING', messages: [] });
    return [200, groupBody(groupId, sol.groups.get(groupId)!)];
  }
  if ((m = /^\/messages\/v4\/groups\/([^/]+)\/messages$/.exec(path)) && method === 'PUT') {
    const group = sol.groups.get(m[1]);
    const fault = take('add');
    if (fault && 'status' in fault) return [fault.status, fault.body];
    if (!group) return [404, { errorCode: 'NotFound', errorMessage: 'x' }];
    if (group.status !== 'PENDING') return [400, { errorCode: 'InvalidGroupStatus', errorMessage: 'x' }];
    const message = (body.messages as Message[])[0];
    if (fault && 'reject' in fault) {
      return [200, { errorCount: 1, resultList: [{ to: message.to, messageId: `M4V${randomBytes(14).toString('hex')}`.slice(0, 32), statusCode: fault.reject, statusMessage: 'x' }] }];
    }
    group.messages.push(message);
    return [200, { errorCount: 0, resultList: [{ to: message.to, messageId: `M4V${randomBytes(14).toString('hex')}`.slice(0, 32), statusCode: '2000', statusMessage: '정상 접수' }] }];
  }
  if ((m = /^\/messages\/v4\/groups\/([^/]+)\/send$/.exec(path)) && method === 'POST') {
    const group = sol.groups.get(m[1]);
    const fault = take('send');
    if (fault && 'status' in fault) return [fault.status, fault.body];
    if (!group) return [404, { errorCode: 'NotFound', errorMessage: 'x' }];
    if (group.status !== 'PENDING') return [400, { errorCode: 'AlreadySent', errorMessage: 'x' }];
    group.status = 'SENDING';
    return [200, groupBody(m[1], group)];
  }
  if ((m = /^\/messages\/v4\/groups\/([^/]+)$/.exec(path)) && method === 'GET') {
    const group = sol.groups.get(m[1]);
    const fault = take('get');
    if (fault && 'status' in fault) return [fault.status, fault.body];
    return group ? [200, groupBody(m[1], group)] : [404, { errorCode: 'NotFound', errorMessage: 'x' }];
  }
  if ((m = /^\/messages\/v4\/groups\/([^/]+)\/messages\?limit=1$/.exec(path)) && method === 'GET') {
    const group = sol.groups.get(m[1]);
    if (!group) return [404, { errorCode: 'NotFound', errorMessage: 'x' }];
    return [200, { startKey: null, limit: 1, messageList: { M4VMOCK: { groupId: m[1], statusCode: group.status === 'PENDING' ? null : '4000' } } }];
  }
  return [404, { errorCode: 'NotFound', errorMessage: 'x' }];
}

/** 이 주문 본문을 담은 메시지 중 실제로 발송된(그룹이 PENDING이 아닌) 수와 메시지가 추가된 그룹 수. */
function delivered(orderNo: string) {
  let sent = 0;
  let added = 0;
  for (const group of sol.groups.values()) {
    const count = group.messages.filter((message) => message.text.includes(orderNo)).length;
    added += count;
    if (group.status !== 'PENDING') sent += count;
  }
  return { sent, added };
}

// ---- 앱 ----
class CaptureLogger implements LoggerService {
  lines: string[] = [];
  private push = (...args: unknown[]) => { this.lines.push(args.map(String).join(' ')); };
  log = this.push; error = this.push; warn = this.push; debug = this.push; verbose = this.push;
}
const logs = new CaptureLogger();

async function startApp() {
  const { createApp } = await import('../src/app');
  const instance = await createApp();
  instance.useLogger(logs);
  await instance.listen(0, '127.0.0.1');
  return instance;
}

let app: INestApplication;
let db: Connection;
let admin: { userId: number; cookie: string };
let customer: { userId: number; cookie: string };

const service = async (target: INestApplication) => {
  const { ShipmentNotificationService } = await import('../src/shipment-notifications');
  return target.get(ShipmentNotificationService);
};

async function createAccount(role: 'ADMIN' | 'CUSTOMER') {
  const [user] = await db.execute<ResultSetHeader>(
    `INSERT INTO users (provider, subject, role, last_login_at) VALUES ('test', ?, ?, UTC_TIMESTAMP(3))`,
    [`SMS-${role}-${runId}-${randomBytes(4).toString('hex')}`, role],
  );
  const token = randomBytes(32).toString('base64url');
  await db.execute(`INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, UTC_TIMESTAMP(3) + INTERVAL 1 HOUR)`, [sha256(token), user.insertId]);
  return { userId: user.insertId, cookie: `co_session=${token}` };
}

async function call(target: INestApplication, method: string, path: string, options: { cookie?: string; origin?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = {};
  if (options.cookie) headers.cookie = options.cookie;
  if (options.origin) headers.origin = options.origin;
  let body: string | undefined;
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  const base = (await target.getUrl()).replace('[::1]', '127.0.0.1');
  const response = await fetch(`${base}/api/v1${path}`, { method, headers, body });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) : undefined };
}

/** 배송지(가짜 수신번호)가 있는 결제 완료 주문. */
async function paidOrder() {
  const orderNo = `O20261208-${randomBytes(5).toString('hex').toUpperCase()}`;
  await db.execute(
    `INSERT INTO orders (order_no, user_id, idempotency_key, request_hash, status, total_krw, subtotal_krw, shipping_fee_krw, shipping_hash, recipient_name, recipient_phone, postal_code, address1, address2)
     VALUES (?, ?, ?, ?, 'PAID', 15000, 12000, 3000, ?, '테스트', ?, '00000', '테스트 주소', '-')`,
    [orderNo, customer.userId, randomUUID(), sha256(orderNo), sha256(`ship-${orderNo}`), PHONE],
  );
  return orderNo;
}

const ship = (target: INestApplication, orderNo: string, trackingNumber = `6${String(randomBytes(4).readUInt32BE()).padStart(11, '0')}`) =>
  call(target, 'POST', `/admin/orders/${orderNo}/shipment`, { cookie: admin.cookie, origin: APP_ORIGIN, body: { carrier: 'CJ', trackingNumber } });
const retry = (target: INestApplication, orderNo: string, cookie = admin.cookie, origin = APP_ORIGIN) =>
  call(target, 'POST', `/admin/orders/${orderNo}/shipment/notification/retry`, { cookie, origin, body: {} });

async function state(orderNo: string) {
  const [rows] = await db.execute<RowDataPacket[]>(
    `SELECT o.status AS orderStatus, s.carrier, s.tracking_number AS trackingNumber, n.status, n.error_code AS errorCode, n.attempts,
       n.provider_group_id AS groupId, n.messages_added AS added, n.result_code AS resultCode
     FROM orders o JOIN shipments s ON s.order_id = o.id JOIN shipment_notifications n ON n.order_id = o.id WHERE o.order_no = ?`, [orderNo],
  );
  assert.equal(rows.length, 1, 'one notification per order');
  const row = rows[0];
  return {
    orderStatus: row.orderStatus as string, carrier: row.carrier as string, trackingNumber: row.trackingNumber as string,
    status: row.status as string, errorCode: row.errorCode as string | null, attempts: Number(row.attempts),
    groupId: row.groupId as string | null, added: Number(row.added) === 1, resultCode: row.resultCode as string | null,
  };
}

before(async () => {
  solServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const path = req.url ?? '';
      sol.requests.push({ method: req.method ?? '', path });
      const reply = (status: number, payload: unknown, delayMs = 0) => setTimeout(() => {
        if (res.destroyed) return;
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      }, delayMs);
      if (!verifyAuth(req.headers.authorization)) {
        sol.authRejected += 1;
        return reply(403, { errorCode: 'SignatureDoesNotMatch', errorMessage: 'x' });
      }
      const raw = Buffer.concat(chunks).toString();
      const key = req.method === 'POST' && path === '/messages/v4/groups' ? 'create'
        : req.method === 'PUT' ? 'add' : path.endsWith('/send') ? 'send' : 'get';
      // lose: 정상 처리한 뒤 응답만 늦게 보냅니다.
      const lose = sol.faults[key][0] && 'lose' in sol.faults[key][0] ? sol.faults[key].shift() : undefined;
      const [status, payload] = handle(req.method ?? '', path, raw ? JSON.parse(raw) : {});
      reply(status, payload, lose ? 1_000 : 0);
    });
  });
  await new Promise<void>((resolve) => solServer.listen(0, '127.0.0.1', resolve));
  process.env.SOLAPI_API_URL = `http://127.0.0.1:${(solServer.address() as AddressInfo).port}`;
  useSolapiKeys(true);
  app = await startApp();
  db = await createConnection({
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.DB_USER,
    password: process.env.DB_PASSWORD, database: process.env.DB_NAME, allowPublicKeyRetrieval: true,
  });
  admin = await createAccount('ADMIN');
  customer = await createAccount('CUSTOMER');
});

beforeEach(() => {
  sol.faults = { create: [], add: [], send: [], get: [] };
  sol.requests = [];
});

after(async () => {
  await db?.end();
  await app?.close();
  solServer?.closeAllConnections();
  await new Promise((resolve) => solServer?.close(resolve));
  // 로그에 수신번호·발신번호·키·시크릿이 남지 않았는지 마지막에 확인합니다.
  const joined = logs.lines.join('\n');
  assert.ok(logs.lines.some((line) => line.includes('Shipment notification FAILED')), 'logger capture is active');
  for (const secret of [PHONE, SENDER, API_KEY, API_SECRET]) assert.ok(!joined.includes(secret), 'secret or phone number must not be logged');
});

describe('발송 알림(SMS)', () => {
  test('011 마이그레이션이 적용되어 있다', async () => {
    const [rows] = await db.execute<RowDataPacket[]>(`SELECT version FROM schema_migrations WHERE version = '011-shipment-notifications'`);
    assert.equal(rows.length, 1);
  });

  test('정상 접수: 등록 트랜잭션이 대기 항목을 넣고 커밋 뒤 그룹 생성·추가·발송으로 접수되며, 결과 조회로 4000을 기록한다', async () => {
    const orderNo = await paidOrder();
    const shipped = await ship(app, orderNo, '612345678901');
    assert.equal(shipped.status, 201, JSON.stringify(shipped.json));
    await (await service(app)).idle();

    const after = await state(orderNo);
    assert.deepEqual({ ...after, groupId: undefined }, {
      orderStatus: 'SHIPPED', carrier: 'CJ', trackingNumber: '612345678901', status: 'ACCEPTED', errorCode: null, attempts: 1,
      groupId: undefined, added: true, resultCode: null,
    });
    assert.deepEqual(sol.requests.map((r) => `${r.method} ${r.path.replace(/G4V\d+/, ':id')}`), [
      'POST /messages/v4/groups', 'PUT /messages/v4/groups/:id/messages', 'POST /messages/v4/groups/:id/send',
    ]);
    assert.deepEqual(delivered(orderNo), { sent: 1, added: 1 });
    const message = sol.groups.get(after.groupId!)!.messages[0];
    assert.deepEqual({ to: message.to, from: message.from, type: message.type }, { to: PHONE, from: SENDER, type: 'SMS' });
    assert.equal(message.text, `[CommerceOps] 주문 ${orderNo} 발송: CJ대한통운 612345678901`);
    assert.equal(sol.authRejected, 0, 'every request carried a valid HMAC signature with a fresh salt');

    const listed = await call(app, 'GET', `/admin/orders?status=SHIPPED&orderNo=${orderNo}`, { cookie: admin.cookie });
    assert.equal(listed.json.items[0].notification.status, 'ACCEPTED');

    await (await service(app)).processDue(500);
    assert.equal((await state(orderNo)).resultCode, '4000');
    assert.deepEqual(delivered(orderNo), { sent: 1, added: 1 }, 'result lookup does not send again');
  });

  test('SMS 본문은 가장 긴 택배사·운송장 번호에서도 90바이트(한글 2바이트) 안이다', async () => {
    const { smsText } = await import('../src/shipment-notifications');
    const { CARRIERS } = await import('../src/shipments');
    for (const name of Object.values(CARRIERS)) {
      const text = smsText('O20261208-FFFFFFFFFF', name, '12345678901234');
      const bytes = [...text].reduce((sum, ch) => sum + (ch.charCodeAt(0) < 0x80 ? 1 : 2), 0);
      assert.ok(bytes <= 90, `${name}: ${bytes} bytes`);
    }
  });

  test('중복 등록·재처리: 두 번째 등록은 409이고 알림은 한 건뿐이며, 접수된 알림의 재처리는 409이고 다시 보내지 않는다', async () => {
    const orderNo = await paidOrder();
    assert.equal((await ship(app, orderNo)).status, 201);
    await (await service(app)).idle();
    const second = await ship(app, orderNo);
    assert.equal(second.status, 409);
    assert.equal(second.json.code, 'ALREADY_SHIPPED');
    const again = await retry(app, orderNo);
    assert.equal(again.status, 409);
    assert.deepEqual({ code: again.json.code, status: again.json.notificationStatus }, { code: 'NOTIFICATION_NOT_RETRYABLE', status: 'ACCEPTED' });
    await (await service(app)).processDue(500);
    await (await service(app)).idle();
    const now = await state(orderNo);
    assert.deepEqual({ status: now.status, attempts: now.attempts }, { status: 'ACCEPTED', attempts: 1 });
    assert.deepEqual(delivered(orderNo), { sent: 1, added: 1 });
  });

  test('공급사 거절(1062): 미접수 확정 FAILED이고 주문·운송장은 그대로이며, 재처리하면 새 그룹으로 한 번만 접수된다', async () => {
    const orderNo = await paidOrder();
    sol.faults.add.push({ reject: '1062' });
    assert.equal((await ship(app, orderNo, '698765432109')).status, 201);
    await (await service(app)).idle();
    const rejected = await state(orderNo);
    assert.deepEqual(
      { orderStatus: rejected.orderStatus, trackingNumber: rejected.trackingNumber, status: rejected.status, errorCode: rejected.errorCode, groupId: rejected.groupId },
      { orderStatus: 'SHIPPED', trackingNumber: '698765432109', status: 'FAILED', errorCode: '1062', groupId: null },
    );
    assert.deepEqual(delivered(orderNo), { sent: 0, added: 0 });
    const listed = await call(app, 'GET', `/admin/orders?status=SHIPPED&orderNo=${orderNo}`, { cookie: admin.cookie });
    assert.deepEqual({ status: listed.json.items[0].notification.status, errorCode: listed.json.items[0].notification.errorCode }, { status: 'FAILED', errorCode: '1062' });

    const retried = await retry(app, orderNo);
    assert.equal(retried.status, 200, JSON.stringify(retried.json));
    await (await service(app)).idle();
    const accepted = await state(orderNo);
    assert.deepEqual({ status: accepted.status, attempts: accepted.attempts, orderStatus: accepted.orderStatus }, { status: 'ACCEPTED', attempts: 2, orderStatus: 'SHIPPED' });
    assert.deepEqual(delivered(orderNo), { sent: 1, added: 1 });
    assert.equal(sol.requests.filter((r) => r.method === 'POST' && r.path === '/messages/v4/groups').length, 2, 'rejected group is not reused');
  });

  test('그룹 생성 실패(5xx)는 메시지가 없으므로 미접수 확정이고 재처리할 수 있다', async () => {
    const orderNo = await paidOrder();
    sol.faults.create.push({ status: 500, body: { errorCode: 'InternalError', errorMessage: 'x' } });
    assert.equal((await ship(app, orderNo)).status, 201);
    await (await service(app)).idle();
    assert.deepEqual((({ status, errorCode }) => ({ status, errorCode }))(await state(orderNo)), { status: 'FAILED', errorCode: 'InternalError' });
    assert.equal((await retry(app, orderNo)).status, 200);
    await (await service(app)).idle();
    assert.equal((await state(orderNo)).status, 'ACCEPTED');
    assert.deepEqual(delivered(orderNo), { sent: 1, added: 1 });
  });

  test('응답 유실(공급사는 접수): 발송 응답이 시간 초과면 확인 대기이고 재처리를 막으며, 그룹 조회로 접수가 확인된다', async () => {
    const orderNo = await paidOrder();
    sol.faults.send.push({ lose: true });
    assert.equal((await ship(app, orderNo)).status, 201);
    await (await service(app)).idle();
    assert.deepEqual((({ status, errorCode, added }) => ({ status, errorCode, added }))(await state(orderNo)), { status: 'UNKNOWN', errorCode: 'TIMEOUT', added: true });
    const blocked = await retry(app, orderNo);
    assert.equal(blocked.status, 409);
    assert.equal(blocked.json.notificationStatus, 'UNKNOWN');
    await new Promise((resolve) => setTimeout(resolve, 800)); // 늦은 응답이 도착해도 아무것도 바뀌지 않습니다.

    await (await service(app)).processDue(500);
    const resolved = await state(orderNo);
    assert.deepEqual({ status: resolved.status, errorCode: resolved.errorCode, attempts: resolved.attempts }, { status: 'ACCEPTED', errorCode: null, attempts: 1 });
    assert.deepEqual(delivered(orderNo), { sent: 1, added: 1 });
  });

  test('응답 유실(공급사 미처리): 발송이 5xx면 확인 대기이고, 그룹이 PENDING이면 미접수 확정 후 같은 그룹으로 한 번만 보낸다', async () => {
    const orderNo = await paidOrder();
    sol.faults.send.push({ status: 503, body: { errorCode: 'ServiceUnavailable', errorMessage: 'x' } });
    assert.equal((await ship(app, orderNo)).status, 201);
    await (await service(app)).idle();
    const unknown = await state(orderNo);
    assert.deepEqual({ status: unknown.status, errorCode: unknown.errorCode }, { status: 'UNKNOWN', errorCode: 'ServiceUnavailable' });

    sol.requests = [];
    await (await service(app)).processDue(500);
    const failed = await state(orderNo);
    assert.deepEqual({ status: failed.status, groupId: failed.groupId, added: failed.added }, { status: 'FAILED', groupId: unknown.groupId, added: true });
    assert.equal((await retry(app, orderNo)).status, 200);
    await (await service(app)).idle();
    const accepted = await state(orderNo);
    assert.deepEqual({ status: accepted.status, groupId: accepted.groupId }, { status: 'ACCEPTED', groupId: unknown.groupId });
    assert.deepEqual(delivered(orderNo), { sent: 1, added: 1 }, 'same group is sent once, message is not added again');
    assert.equal(sol.requests.filter((r) => r.method === 'PUT').length, 0);
  });

  test('응답 유실 후 조회도 실패하면 확인 대기를 유지한다', async () => {
    const orderNo = await paidOrder();
    sol.faults.send.push({ lose: true });
    assert.equal((await ship(app, orderNo)).status, 201);
    await (await service(app)).idle();
    sol.faults.get.push(...Array.from({ length: 2000 }, () => ({ status: 500, body: { errorCode: 'InternalError', errorMessage: 'x' } })));
    await (await service(app)).processDue(500);
    sol.faults.get = [];
    assert.equal((await state(orderNo)).status, 'UNKNOWN');
    assert.equal((await retry(app, orderNo)).status, 409);
  });

  test('서버 재시작: 키 없는 서버에서 만든 대기 항목은 외부 호출 없이 남고, 재시작한 서버가 보낸다. 멈춘 SENDING도 복구한다', async () => {
    useSolapiKeys(false);
    const unconfigured = await startApp();
    let orderNo: string;
    try {
      orderNo = await paidOrder();
      assert.equal((await ship(unconfigured, orderNo)).status, 201);
      await (await service(unconfigured)).idle();
      assert.deepEqual(await (await service(unconfigured)).processDue(500), { sent: 0, resolved: 0, results: 0, error: 0 });
    } finally {
      await unconfigured.close();
    }
    assert.equal(sol.requests.length, 0, 'no SOLAPI call without keys');
    assert.deepEqual((({ status, attempts }) => ({ status, attempts }))(await state(orderNo)), { status: 'PENDING', attempts: 0 });

    // 처리 중에 멈춘 두 건: 메시지 추가 전(새 그룹으로 다시), 추가·발송 후(그룹 조회로 판정).
    const beforeAdd = await paidOrder();
    const afterSend = await paidOrder();
    useSolapiKeys(false);
    const another = await startApp();
    try {
      assert.equal((await ship(another, beforeAdd)).status, 201);
      assert.equal((await ship(another, afterSend)).status, 201);
    } finally {
      await another.close();
    }
    const sentGroup = `G4V${String(++groupSeq).padStart(29, '0')}`;
    sol.groups.set(sentGroup, { status: 'SENDING', messages: [{ to: PHONE, from: SENDER, text: `[CommerceOps] 주문 ${afterSend} 발송: CJ대한통운 1`, type: 'SMS' }] });
    await db.execute(
      `UPDATE shipment_notifications n JOIN orders o ON o.id = n.order_id SET n.status = 'SENDING', n.attempts = 1, n.last_attempt_at = UTC_TIMESTAMP(3) - INTERVAL 5 MINUTE,
         n.provider_group_id = 'G4V-ORPHAN', n.messages_added = 0 WHERE o.order_no = ?`, [beforeAdd],
    );
    await db.execute(
      `UPDATE shipment_notifications n JOIN orders o ON o.id = n.order_id SET n.status = 'SENDING', n.attempts = 1, n.last_attempt_at = UTC_TIMESTAMP(3) - INTERVAL 5 MINUTE,
         n.provider_group_id = ?, n.messages_added = 1 WHERE o.order_no = ?`, [sentGroup, afterSend],
    );

    useSolapiKeys(true);
    const restarted = await startApp();
    try {
      await (await service(restarted)).processDue(500);
    } finally {
      await restarted.close();
    }
    assert.deepEqual((({ status, attempts }) => ({ status, attempts }))(await state(orderNo)), { status: 'ACCEPTED', attempts: 1 });
    assert.deepEqual(delivered(orderNo), { sent: 1, added: 1 });
    const recoveredNew = await state(beforeAdd);
    assert.deepEqual({ status: recoveredNew.status, attempts: recoveredNew.attempts }, { status: 'ACCEPTED', attempts: 2 });
    assert.notEqual(recoveredNew.groupId, 'G4V-ORPHAN');
    assert.deepEqual(delivered(beforeAdd), { sent: 1, added: 1 });
    const recoveredSent = await state(afterSend);
    assert.deepEqual({ status: recoveredSent.status, groupId: recoveredSent.groupId, attempts: recoveredSent.attempts }, { status: 'ACCEPTED', groupId: sentGroup, attempts: 1 });
    assert.deepEqual(delivered(afterSend), { sent: 1, added: 1 }, 'interrupted send is confirmed by lookup, not sent again');
  });

  test('늦게 재개된 이전 시도: 메시지 추가 직후 멈춘 시도는 복구된 새 시도 뒤에 발송하지 않고 상태를 덮어쓰지 않는다', async () => {
    const orderNo = await paidOrder();
    const { SolapiClient } = await import('../src/solapi');
    const client = app.get(SolapiClient);
    const realAdd = client.addSms.bind(client);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reached!: () => void;
    const paused = new Promise<void>((resolve) => { reached = resolve; });
    client.addSms = async (...args: Parameters<typeof realAdd>) => {
      const result = await realAdd(...args);
      reached();
      await gate; // 이전 시도: 메시지 추가 응답을 받은 직후 멈춤
      return result;
    };
    try {
      assert.equal((await ship(app, orderNo)).status, 201);
      await paused;
    } finally {
      delete (client as unknown as Record<string, unknown>).addSms;
    }
    // 멈춘 시도를 오래된 SENDING으로 만들고 복구 작업이 새 시도를 시작합니다.
    await db.execute(
      `UPDATE shipment_notifications n JOIN orders o ON o.id = n.order_id SET n.last_attempt_at = UTC_TIMESTAMP(3) - INTERVAL 5 MINUTE WHERE o.order_no = ?`, [orderNo],
    );
    await (await service(app)).processDue(500);
    const renewed = await state(orderNo);
    assert.deepEqual({ status: renewed.status, attempts: renewed.attempts }, { status: 'ACCEPTED', attempts: 2 });

    release();
    await (await service(app)).idle();
    assert.deepEqual(await state(orderNo), renewed, 'the stale attempt does not overwrite the new attempt');
    assert.deepEqual(delivered(orderNo), { sent: 1, added: 2 }, 'the stale attempt never sends its group');
  });

  test('늦게 재개된 이전 시도: 그룹 생성 직후 멈춘 시도는 새 시도가 처리 중(SENDING)이어도 시도 번호가 달라 그룹을 저장·발송하지 않는다', async () => {
    const orderNo = await paidOrder();
    const { SolapiClient } = await import('../src/solapi');
    const client = app.get(SolapiClient);
    const realCreate = client.createGroup.bind(client);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reached!: () => void;
    const paused = new Promise<void>((resolve) => { reached = resolve; });
    client.createGroup = async () => {
      const result = await realCreate();
      reached();
      await gate;
      return result;
    };
    try {
      assert.equal((await ship(app, orderNo)).status, 201);
      await paused;
    } finally {
      delete (client as unknown as Record<string, unknown>).createGroup;
    }
    await db.execute(
      `UPDATE shipment_notifications n JOIN orders o ON o.id = n.order_id SET n.last_attempt_at = UTC_TIMESTAMP(3) - INTERVAL 5 MINUTE WHERE o.order_no = ?`, [orderNo],
    );
    await (await service(app)).recoverStale();
    // 새 시도가 선점만 하고 아직 그룹을 만들기 전인 상태를 만듭니다(status SENDING, attempts 2).
    await db.execute(
      `UPDATE shipment_notifications n JOIN orders o ON o.id = n.order_id SET n.status = 'SENDING', n.attempts = n.attempts + 1, n.last_attempt_at = UTC_TIMESTAMP(3)
       WHERE o.order_no = ? AND n.status = 'PENDING'`, [orderNo],
    );
    const before = await state(orderNo);
    assert.deepEqual({ status: before.status, attempts: before.attempts, groupId: before.groupId }, { status: 'SENDING', attempts: 2, groupId: null });
    release();
    await (await service(app)).idle();
    assert.deepEqual(await state(orderNo), before, 'the stale attempt leaves the new attempt untouched');
    assert.deepEqual(delivered(orderNo), { sent: 0, added: 0 }, 'the stale attempt never sends its group');
  });

  test('선점 경합: 선점 직후 멈춘 작업은 복구와 새 작업의 선점 뒤에 재개돼도 새 시도를 바꾸지 않고, 실제 발송은 한 건이다', async () => {
    const orderNo = await paidOrder();
    const { Database } = await import('../src/database');
    const pool = app.get(Database).pool;
    const realExecute = pool.execute.bind(pool);
    const gates: { reached: Promise<void>; release: () => void }[] = [];
    // 선점 UPDATE가 끝난 직후(같은 작업이 다음 쿼리를 보내기 전)에 작업을 멈춥니다.
    (pool as unknown as { execute: unknown }).execute = async (...args: unknown[]) => {
      const result = await (realExecute as (...a: unknown[]) => Promise<unknown>)(...args);
      if (typeof args[0] === 'string' && args[0].includes("SET status = 'SENDING'")) {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        let reached!: () => void;
        gates.push({ reached: new Promise<void>((resolve) => { reached = resolve; }), release });
        reached();
        await gate;
      }
      return result;
    };
    try {
      assert.equal((await ship(app, orderNo)).status, 201);
      while (gates.length < 1) await new Promise((resolve) => setTimeout(resolve, 5));
      await gates[0].reached;
      // 이전 작업이 멈춘 사이 SENDING이 오래되어 복구되고, 새 작업이 선점합니다(이 작업도 선점 직후 멈춥니다).
      await db.execute(
        `UPDATE shipment_notifications n JOIN orders o ON o.id = n.order_id SET n.last_attempt_at = UTC_TIMESTAMP(3) - INTERVAL 5 MINUTE WHERE o.order_no = ?`, [orderNo],
      );
      const notifications = await service(app);
      await notifications.recoverStale();
      const [[{ id }]] = await db.execute<RowDataPacket[]>('SELECT n.id FROM shipment_notifications n JOIN orders o ON o.id = n.order_id WHERE o.order_no = ?', [orderNo]);
      const second = notifications.process(Number(id));
      while (gates.length < 2) await new Promise((resolve) => setTimeout(resolve, 5));
      await gates[1].reached;
      const claimed = await state(orderNo);
      assert.deepEqual({ status: claimed.status, attempts: claimed.attempts, groupId: claimed.groupId }, { status: 'SENDING', attempts: 2, groupId: null });

      gates[0].release(); // 이전 작업 재개
      await notifications.idle();
      assert.deepEqual(await state(orderNo), claimed, 'the earlier claim does not touch the new attempt');
      assert.deepEqual(delivered(orderNo), { sent: 0, added: 0 }, 'the earlier claim sends nothing');

      gates[1].release(); // 새 작업 재개
      await second;
      const done = await state(orderNo);
      assert.deepEqual({ status: done.status, attempts: done.attempts }, { status: 'ACCEPTED', attempts: 2 });
      assert.deepEqual(delivered(orderNo), { sent: 1, added: 1 }, 'exactly one message is sent for the order');
    } finally {
      (pool as unknown as { execute: unknown }).execute = realExecute;
      for (const gate of gates) gate.release();
    }
  });

  test('그룹 조회 판정: ID가 다르거나 FAILED·DELETED·SYSTEM-ERROR·SCHEDULED·알 수 없는 상태면 확인 대기를 유지하고, COMPLETE면 접수다', async () => {
    const orderNo = await paidOrder();
    sol.faults.send.push({ status: 503, body: { errorCode: 'ServiceUnavailable', errorMessage: 'x' } });
    assert.equal((await ship(app, orderNo)).status, 201);
    await (await service(app)).idle();
    const unknown = await state(orderNo);
    assert.equal(unknown.status, 'UNKNOWN');
    const [[{ id }]] = await db.execute<RowDataPacket[]>('SELECT n.id FROM shipment_notifications n JOIN orders o ON o.id = n.order_id WHERE o.order_no = ?', [orderNo]);
    const count = { total: 1, registeredFailed: 0, registeredSuccess: 1 };
    const cases: [unknown, string][] = [
      [{ groupId: 'G4V-OTHER-GROUP', status: 'SENDING', count }, 'UNKNOWN'],
      [{ groupId: unknown.groupId, status: 'FAILED', count }, 'UNKNOWN'],
      [{ groupId: unknown.groupId, status: 'DELETED', count }, 'UNKNOWN'],
      [{ groupId: unknown.groupId, status: 'SYSTEM-ERROR', count }, 'UNKNOWN'],
      [{ groupId: unknown.groupId, status: 'SCHEDULED', count }, 'UNKNOWN'],
      [{ groupId: unknown.groupId, status: 'SOMETHING-NEW', count }, 'UNKNOWN'],
      [{ status: 'COMPLETE', count }, 'UNKNOWN'],
      [{ groupId: unknown.groupId, status: 'COMPLETE', count }, 'ACCEPTED'],
    ];
    for (const [body, expected] of cases) {
      sol.faults.get.push({ status: 200, body });
      await (await service(app)).resolveUnknown(Number(id));
      const now = await state(orderNo);
      assert.equal(now.status, expected, JSON.stringify(body));
      if (expected === 'UNKNOWN') assert.equal((await retry(app, orderNo)).status, 409, 'retry needs confirmed non-acceptance');
    }
  });

  test('확인 대기 순환: 앞선 확인 대기 20건 이상의 조회가 계속 실패해도 뒤 건의 결과를 확인한다', async () => {
    const stuck: string[] = [];
    for (let i = 0; i < 21; i += 1) {
      const orderNo = await paidOrder();
      sol.faults.send.push({ status: 503, body: { errorCode: 'ServiceUnavailable', errorMessage: 'x' } });
      assert.equal((await ship(app, orderNo)).status, 201);
      await (await service(app)).idle();
      sol.groups.delete((await state(orderNo)).groupId!); // 조회하면 404: 계속 실패합니다.
      stuck.push(orderNo);
    }
    const orderNo = await paidOrder();
    sol.faults.send.push({ lose: true });
    assert.equal((await ship(app, orderNo)).status, 201);
    await (await service(app)).idle();
    assert.equal((await state(orderNo)).status, 'UNKNOWN');
    for (let round = 0; round < 60 && (await state(orderNo)).status === 'UNKNOWN'; round += 1) await (await service(app)).processDue(20);
    assert.equal((await state(orderNo)).status, 'ACCEPTED');
    assert.equal((await state(stuck[0])).status, 'UNKNOWN');
  });

  test('수신 결과 순환: 앞선 접수 건 20건 이상의 결과 조회가 계속 실패해도 뒤 건의 수신 결과를 갱신한다', async () => {
    const stuck: string[] = [];
    for (let i = 0; i < 21; i += 1) {
      const orderNo = await paidOrder();
      assert.equal((await ship(app, orderNo)).status, 201);
      await (await service(app)).idle();
      assert.equal((await state(orderNo)).status, 'ACCEPTED');
      sol.groups.delete((await state(orderNo)).groupId!); // 결과 조회가 404로 계속 실패합니다.
      stuck.push(orderNo);
    }
    const orderNo = await paidOrder();
    assert.equal((await ship(app, orderNo)).status, 201);
    await (await service(app)).idle();
    assert.deepEqual({ status: (await state(orderNo)).status, resultCode: (await state(orderNo)).resultCode }, { status: 'ACCEPTED', resultCode: null });
    for (let round = 0; round < 60 && (await state(orderNo)).resultCode === null; round += 1) await (await service(app)).processDue(20);
    assert.equal((await state(orderNo)).resultCode, '4000');
    assert.equal((await state(stuck[0])).resultCode, null);
  });

  test('권한: 재처리는 비로그인 401, 고객 403, 다른 Origin 403, 본문 키 400, 없는 주문 404', async () => {
    const orderNo = await paidOrder();
    sol.faults.add.push({ reject: '3010' });
    assert.equal((await ship(app, orderNo)).status, 201);
    await (await service(app)).idle();
    assert.equal((await call(app, 'POST', `/admin/orders/${orderNo}/shipment/notification/retry`, { body: {} })).status, 401);
    assert.equal((await retry(app, orderNo, customer.cookie)).status, 403);
    assert.equal((await retry(app, orderNo, admin.cookie, 'https://evil.example')).status, 403);
    assert.equal((await call(app, 'POST', `/admin/orders/${orderNo}/shipment/notification/retry`, { cookie: admin.cookie, origin: APP_ORIGIN, body: { force: true } })).status, 400);
    assert.equal((await retry(app, 'O20261208-0000000000')).status, 404);
    assert.equal((await state(orderNo)).status, 'FAILED');
  });
});
