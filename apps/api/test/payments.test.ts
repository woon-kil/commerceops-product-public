/**
 * Toss 결제 승인·복구 통합 테스트(POC).
 * 격리 DB(compose test 프로필의 tmpfs MySQL 8.4)와 실제 HTTP API에, Toss 승인·조회 API를 흉내 내는 모의 서버를 붙입니다.
 * 모의 서버는 공식 문서의 계약만 따릅니다: 같은 Idempotency-Key의 승인은 첫 응답을 그대로 돌려주고, 승인된 결제를 다시 승인하면
 * ALREADY_PROCESSED_PAYMENT, 조회는 status를 돌려줍니다. 응답 유실·지연·거절은 다음 요청 하나에 주입합니다.
 * 실제 Toss 샌드박스는 호출하지 않습니다. 테스트 키·paymentKey·배송지는 모두 가짜 값입니다.
 */
import { strict as assert } from 'node:assert';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, test, type TestContext } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { createConnection, Connection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { PaymentService } from '../src/payments';
import { TossClient } from '../src/toss';
import { ReservationExpiryService } from '../src/reservation-expiry';

process.env.DB_HOST = process.env.TEST_DB_HOST ?? 'test-db';
process.env.DB_PORT = process.env.TEST_DB_PORT ?? '3306';
process.env.DB_USER ??= 'commerceops';
process.env.DB_NAME ??= 'commerceops';
process.env.DB_ALLOW_PUBLIC_KEY_RETRIEVAL = '1';
process.env.APP_ORIGIN = 'http://localhost:3000';
// 주기 작업을 끄고 만료·조회는 테스트가 직접 호출합니다.
process.env.RESERVATION_EXPIRY_INTERVAL_MS = '0';
process.env.PAYMENT_RECONCILE_INTERVAL_MS = '0';
process.env.SHIPPING_FEE_KRW = '3000';
const MOCK_SECRET = 'test_sk_mock_not_a_real_key';
process.env.TOSS_SECRET_KEY = MOCK_SECRET;
const MOCK_CLIENT_KEY = 'test_ck_mock_not_a_real_key';
process.env.TOSS_CLIENT_KEY = MOCK_CLIENT_KEY;
process.env.TOSS_TIMEOUT_MS = '2000';

const APP_ORIGIN = 'http://localhost:3000';
const runId = Date.now() % 1_000_000_000;
let skuSeq = 0;
const createdSkus: string[] = [];
/** 테스트 전용 가짜 배송지입니다. */
const TEST_SHIPPING = { recipientName: '테스트 수령인', phone: '010-0000-0000', postalCode: '00000', address1: '테스트시 테스트로 1', address2: '' };

let app: INestApplication;
let base: string;
let db: Connection;
let payments: PaymentService;
let expiry: ReservationExpiryService;

// ---- 모의 Toss ----
type MockPayment = { paymentKey: string; orderId: string; amount: number; status: string };
type Fault = { kind: 'respondAs'; override: Partial<MockPayment> } | { kind: 'lookupStatus'; status: string } | { kind: 'drop' } | { kind: 'delay'; ms: number } | { kind: 'reject'; code: string; status: number } | { kind: 'error500' } | { kind: 'unauthorized' };
const mock = {
  payments: new Map<string, MockPayment>(),
  idempotent: new Map<string, { status: number; body: unknown }>(),
  confirms: [] as { orderId: string; idempotencyKey: string; processed: boolean }[],
  lookups: 0,
  faults: [] as Fault[],
  authFailures: 0,
  /** 이 결제 키의 조회는 Toss 서버 오류 응답(500)을 돌려줍니다. 순서와 무관하게 키로 지정합니다. */
  lookupErrorKeys: new Set<string>(),
};
let mockServer: http.Server;

/** 결제창 인증이 끝난 상태(IN_PROGRESS)의 결제를 만듭니다. 실제로는 브라우저 SDK가 하는 단계입니다. */
function authorize(orderId: string, amount: number) {
  const paymentKey = `tpk_mock_${randomBytes(8).toString('hex')}`;
  mock.payments.set(paymentKey, { paymentKey, orderId, amount, status: 'IN_PROGRESS' });
  return paymentKey;
}

const paymentJson = (p: MockPayment) => ({ paymentKey: p.paymentKey, orderId: p.orderId, status: p.status, totalAmount: p.amount, approvedAt: p.status === 'DONE' ? new Date().toISOString() : null });

function processConfirm(body: { paymentKey: string; orderId: string; amount: number }): { status: number; body: unknown } {
  const payment = mock.payments.get(body.paymentKey);
  if (!payment) return { status: 404, body: { code: 'NOT_FOUND_PAYMENT', message: '존재하지 않는 결제 정보 입니다.' } };
  if (payment.status === 'DONE') return { status: 400, body: { code: 'ALREADY_PROCESSED_PAYMENT', message: '이미 처리된 결제 입니다.' } };
  if (payment.status !== 'IN_PROGRESS') return { status: 404, body: { code: 'NOT_FOUND_PAYMENT_SESSION', message: '결제 시간이 만료되었습니다.' } };
  if (payment.orderId !== body.orderId || payment.amount !== body.amount) return { status: 400, body: { code: 'INVALID_REQUEST', message: '잘못된 요청입니다.' } };
  payment.status = 'DONE';
  return { status: 200, body: paymentJson(payment) };
}

async function startMock() {
  mockServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', async () => {
      const send = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (req.headers.authorization !== `Basic ${Buffer.from(`${MOCK_SECRET}:`).toString('base64')}`) {
        mock.authFailures += 1;
        send(401, { code: 'UNAUTHORIZED_KEY' });
        return;
      }
      const fault = mock.faults.shift();
      if (fault?.kind === 'delay') await new Promise((resolve) => setTimeout(resolve, fault.ms));
      if (fault?.kind === 'unauthorized') {
        // 시크릿 키 교체·만료 같은 우리 쪽 인증 오류를 흉내 냅니다. 요청을 처리하지 않고 401입니다.
        if (req.method === 'POST') mock.confirms.push({ orderId: JSON.parse(Buffer.concat(chunks).toString()).orderId, idempotencyKey: String(req.headers['idempotency-key'] ?? ''), processed: false });
        send(401, { code: 'UNAUTHORIZED_KEY', message: '인증되지 않은 시크릿 키 혹은 클라이언트 키 입니다.' });
        return;
      }
      if (req.method === 'GET' && req.url?.startsWith('/v1/payments/')) {
        mock.lookups += 1;
        const payment = mock.payments.get(decodeURIComponent(req.url.slice('/v1/payments/'.length)));
        if (fault?.kind === 'drop') { req.socket.destroy(); return; }
        if (payment && mock.lookupErrorKeys.has(payment.paymentKey)) { send(500, { code: 'FAILED_INTERNAL_SYSTEM_PROCESSING' }); return; }
        if (payment && fault?.kind === 'respondAs') { send(200, { ...paymentJson(payment), ...fault.override, totalAmount: fault.override.amount ?? payment.amount, status: 'DONE' }); return; }
        if (payment && fault?.kind === 'lookupStatus') { send(200, { ...paymentJson(payment), status: fault.status }); return; }
        if (!payment) send(404, { code: 'NOT_FOUND_PAYMENT' });
        else send(200, paymentJson(payment));
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/payments/confirm') {
        const body = JSON.parse(Buffer.concat(chunks).toString());
        const key = String(req.headers['idempotency-key'] ?? '');
        if (fault?.kind === 'error500') {
          mock.confirms.push({ orderId: body.orderId, idempotencyKey: key, processed: false });
          send(500, { code: 'FAILED_INTERNAL_SYSTEM_PROCESSING' });
          return;
        }
        if (fault?.kind === 'respondAs') {
          // 승인 처리 없이, 금액은 같고 식별자만 다른 DONE 응답을 돌려줍니다.
          mock.confirms.push({ orderId: body.orderId, idempotencyKey: key, processed: false });
          send(200, { paymentKey: body.paymentKey, orderId: body.orderId, totalAmount: body.amount, ...fault.override, status: 'DONE' });
          return;
        }
        if (fault?.kind === 'reject') {
          mock.confirms.push({ orderId: body.orderId, idempotencyKey: key, processed: false });
          const payment = mock.payments.get(body.paymentKey);
          if (payment) payment.status = 'ABORTED';
          send(fault.status, { code: fault.code });
          return;
        }
        // 같은 멱등키는 처리하지 않고 첫 응답을 그대로 돌려줍니다.
        let result = key ? mock.idempotent.get(key) : undefined;
        mock.confirms.push({ orderId: body.orderId, idempotencyKey: key, processed: !result });
        if (!result) {
          result = processConfirm(body);
          if (key) mock.idempotent.set(key, result);
        }
        if (fault?.kind === 'drop') { req.socket.destroy(); return; }
        send(result.status, result.body);
        return;
      }
      send(404, { code: 'NOT_FOUND' });
    });
  });
  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  process.env.TOSS_API_BASE = `http://127.0.0.1:${(mockServer.address() as AddressInfo).port}`;
}

// ---- 준비 도우미 ----
const connectionOptions = () => ({
  host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.DB_USER,
  password: process.env.DB_PASSWORD, database: process.env.DB_NAME, allowPublicKeyRetrieval: true,
});

type Account = { userId: number; cookie: string };
async function customer(): Promise<Account> {
  const [user] = await db.execute<ResultSetHeader>(
    `INSERT INTO users (provider, subject, role, last_login_at) VALUES ('test', ?, 'CUSTOMER', UTC_TIMESTAMP(3))`,
    [`PAY-${runId}-${randomBytes(4).toString('hex')}`],
  );
  const token = randomBytes(32).toString('base64url');
  await db.execute(
    `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, UTC_TIMESTAMP(3) + INTERVAL 1 HOUR)`,
    [createHash('sha256').update(token).digest(), user.insertId],
  );
  return { userId: user.insertId, cookie: `co_session=${token}` };
}

async function product(stock: number, priceKrw: number) {
  const sku = `PAY-${runId}-${++skuSeq}`;
  await db.execute(`INSERT INTO products (sku, name, description, price_krw, stock, active) VALUES (?, ?, '', ?, ?, TRUE)`,
    [sku, `결제 테스트 상품 ${skuSeq}`, priceKrw, stock]);
  createdSkus.push(sku);
  return sku;
}

async function call(method: string, path: string, who: Account, body?: unknown, key?: string) {
  const headers: Record<string, string> = { cookie: who.cookie, origin: APP_ORIGIN };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (key) headers['idempotency-key'] = key;
  const response = await fetch(`${base}/api/v1${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) : undefined };
}

/** 상품 하나를 quantity개 주문합니다(배송비 3,000원 포함). */
async function order(who: Account, sku: string, quantity = 1) {
  const placed = await call('POST', '/orders', who, { items: [{ sku, quantity }], shipping: TEST_SHIPPING }, randomUUID());
  assert.equal(placed.status, 201);
  const orderNo = placed.json.order.orderNo as string;
  const [[row]] = await db.execute<RowDataPacket[]>('SELECT id FROM orders WHERE order_no = ?', [orderNo]);
  return { orderNo, orderId: Number(row.id), totalKrw: placed.json.order.totalKrw as number };
}

const confirm = (who: Account, orderNo: string, paymentKey: string, amount: number) =>
  call('POST', `/orders/${orderNo}/payments/confirm`, who, { paymentKey, amount });

async function snapshot(sku: string, orderId: number) {
  const [[p]] = await db.execute<RowDataPacket[]>(
    `SELECT p.stock, p.reserved, (SELECT COUNT(*) FROM inventory_reservations r WHERE r.order_id = ?) AS reservations FROM products p WHERE p.sku = ?`,
    [orderId, sku],
  );
  const [[o]] = await db.execute<RowDataPacket[]>('SELECT status FROM orders WHERE id = ?', [orderId]);
  const [pay] = await db.execute<RowDataPacket[]>('SELECT status, failure_code AS code, confirm_key AS confirmKey FROM payments WHERE order_id = ?', [orderId]);
  return {
    stock: Number(p.stock), reserved: Number(p.reserved), reservations: Number(p.reservations), order: o.status as string,
    payments: pay.length, payment: pay[0]?.status as string | undefined, code: pay[0]?.code as string | null | undefined,
    confirmKey: pay[0]?.confirmKey as string | undefined,
  };
}

const confirmsFor = (orderNo: string) => mock.confirms.filter((c) => c.orderId === orderNo);
const makeDue = (orderId: number) =>
  db.execute('UPDATE inventory_reservations SET expires_at = UTC_TIMESTAMP(3) - INTERVAL 1 SECOND WHERE order_id = ?', [orderId]);

before(async () => {
  await startMock();
  const { createApp } = await import('../src/app');
  app = await createApp();
  app.useLogger(['error']);
  await app.listen(0, '127.0.0.1');
  base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  db = await createConnection(connectionOptions());
  payments = app.get(PaymentService);
  expiry = app.get(ReservationExpiryService);
});

after(async () => {
  if (createdSkus.length > 0) await db?.query('UPDATE products SET active = FALSE WHERE sku IN (?)', [createdSkus]);
  await db?.end();
  await app?.close();
  mockServer?.close();
});

describe('Toss 결제 승인과 복구(모의 Toss)', () => {
  test('금액 불일치는 Toss를 호출하지 않고 409, 최종 합계(상품 12,000 + 배송비 3,000 = 15,000)로 승인하면 PAID·재고 1회 차감', async (t: TestContext) => {
    const sku = await product(5, 12000);
    const buyer = await customer();
    const { orderNo, orderId, totalKrw } = await order(buyer, sku);
    assert.equal(totalKrw, 15000);
    const paymentKey = authorize(orderNo, 15000);

    const mismatches = [];
    for (const amount of [12000, 14999, 15001]) mismatches.push(await confirm(buyer, orderNo, paymentKey, amount));
    assert.deepEqual(mismatches.map((r) => [r.status, r.json.code, r.json.expectedKrw]), [[409, 'AMOUNT_MISMATCH', 15000], [409, 'AMOUNT_MISMATCH', 15000], [409, 'AMOUNT_MISMATCH', 15000]]);
    assert.equal(confirmsFor(orderNo).length, 0, 'Toss 승인 호출 없음');
    assert.deepEqual(await snapshot(sku, orderId), { stock: 5, reserved: 1, reservations: 1, order: 'PENDING_PAYMENT', payments: 0, payment: undefined, code: undefined, confirmKey: undefined });

    const paid = await confirm(buyer, orderNo, paymentKey, 15000);
    assert.deepEqual([paid.status, paid.json.order.status, paid.json.order.totalKrw, paid.json.replayed], [200, 'PAID', 15000, false]);
    const after = await snapshot(sku, orderId);
    assert.deepEqual([after.stock, after.reserved, after.reservations, after.order, after.payment], [4, 0, 0, 'PAID', 'DONE']);
    t.diagnostic(`mismatch 3건 → Toss 호출 ${0}건, 승인 후 ${JSON.stringify(after)}`);
  });

  test('같은 승인 재전송(순차 3번 + 동시 8번)은 저장한 멱등키 하나만 쓰고 확정·차감은 한 번이다', async (t: TestContext) => {
    const sku = await product(5, 12000);
    const buyer = await customer();
    const first = await order(buyer, sku);
    const key1 = authorize(first.orderNo, first.totalKrw);
    const responses = [];
    for (let i = 0; i < 3; i += 1) responses.push(await confirm(buyer, first.orderNo, key1, first.totalKrw));
    assert.deepEqual(responses.map((r) => [r.status, r.json.replayed]), [[200, false], [200, true], [200, true]]);
    assert.equal(confirmsFor(first.orderNo).length, 1, '확정 뒤 재전송은 Toss를 다시 부르지 않음');

    const second = await order(buyer, sku, 2);
    const key2 = authorize(second.orderNo, second.totalKrw);
    mock.faults.push({ kind: 'delay', ms: 300 });
    const burst = await Promise.all(Array.from({ length: 8 }, () => confirm(buyer, second.orderNo, key2, second.totalKrw)));
    const statuses = burst.map((r) => r.status).sort();
    const calls = confirmsFor(second.orderNo);
    const state = await snapshot(sku, second.orderId);
    t.diagnostic(`동시 8번 응답 ${JSON.stringify(statuses)}, Toss 승인 호출 ${calls.length}건, 멱등키 ${new Set(calls.map((c) => c.idempotencyKey)).size}종, 실제 처리 ${calls.filter((c) => c.processed).length}건`);
    assert.ok(statuses.every((s) => s === 200 || s === 202), JSON.stringify(statuses));
    assert.equal(new Set(calls.map((c) => c.idempotencyKey)).size, 1, '모든 승인 호출이 저장한 멱등키 하나를 씀');
    assert.equal(calls[0].idempotencyKey, state.confirmKey);
    assert.equal(calls.filter((c) => c.processed).length, 1);
    // 주문 2건: 1개 + 2개가 각각 한 번씩만 차감됩니다.
    assert.deepEqual([state.stock, state.reserved, state.reservations, state.order, state.payment, state.payments], [2, 0, 0, 'PAID', 'DONE', 1]);
  });

  test('승인 응답 유실: 202·UNKNOWN, 만료 시각이 지나도 예약 유지, Toss 조회로 PAID 복구(승인 호출 1번)', async (t: TestContext) => {
    const sku = await product(5, 12000);
    const buyer = await customer();
    const { orderNo, orderId, totalKrw } = await order(buyer, sku);
    const paymentKey = authorize(orderNo, totalKrw);
    mock.faults.push({ kind: 'drop' });
    const lost = await confirm(buyer, orderNo, paymentKey, totalKrw);
    assert.deepEqual([lost.status, lost.json.outcome], [202, 'unknown']);
    const unknown = await snapshot(sku, orderId);
    assert.deepEqual([unknown.order, unknown.payment, unknown.code, unknown.reserved, unknown.reservations], ['PENDING_PAYMENT', 'UNKNOWN', 'NETWORK_ERROR', 1, 1]);
    assert.equal(mock.payments.get(paymentKey)?.status, 'DONE', 'Toss 쪽은 승인됨');

    await makeDue(orderId);
    assert.equal(await expiry.expireOrder(orderId), 'payment_pending');
    const due = await expiry.expireDue();
    const held = await snapshot(sku, orderId);
    assert.deepEqual([held.order, held.reserved, held.reservations], ['PENDING_PAYMENT', 1, 1]);

    const lookupsBefore = mock.lookups;
    const counts = await payments.reconcileDue();
    const recovered = await snapshot(sku, orderId);
    assert.ok(counts.done >= 1, JSON.stringify(counts));
    assert.deepEqual([recovered.stock, recovered.reserved, recovered.reservations, recovered.order, recovered.payment], [4, 0, 0, 'PAID', 'DONE']);
    assert.equal(confirmsFor(orderNo).length, 1);
    const again = await confirm(buyer, orderNo, paymentKey, totalKrw);
    assert.deepEqual([again.status, again.json.order.status, again.json.replayed], [200, 'PAID', true]);
    t.diagnostic(`유실 후 만료 일괄 ${JSON.stringify(due)}, 조회 ${mock.lookups - lookupsBefore}건 ${JSON.stringify(counts)}, 복구 후 ${JSON.stringify(recovered)}`);
  });

  test('승인 응답 유실 뒤 고객이 같은 승인을 다시 보내면 저장한 멱등키로 다시 호출해 200(Toss 실제 처리 1번)', async (t: TestContext) => {
    const sku = await product(5, 12000);
    const buyer = await customer();
    const { orderNo, orderId, totalKrw } = await order(buyer, sku);
    const paymentKey = authorize(orderNo, totalKrw);
    mock.faults.push({ kind: 'drop' });
    assert.equal((await confirm(buyer, orderNo, paymentKey, totalKrw)).status, 202);
    const retried = await confirm(buyer, orderNo, paymentKey, totalKrw);
    assert.deepEqual([retried.status, retried.json.order.status], [200, 'PAID']);
    const calls = confirmsFor(orderNo);
    assert.equal(calls.length, 2);
    assert.equal(new Set(calls.map((c) => c.idempotencyKey)).size, 1);
    assert.equal(calls.filter((c) => c.processed).length, 1);
    const state = await snapshot(sku, orderId);
    assert.deepEqual([state.stock, state.reserved, state.order, state.payment], [4, 0, 'PAID', 'DONE']);
    t.diagnostic(`승인 호출 ${calls.length}건, 멱등키 1종, 처리 1건, ${JSON.stringify(state)}`);
  });

  test('결과 미확인인데 Toss가 승인하지 않은 경우: 조회 IN_PROGRESS면 유지, EXPIRED면 FAILED로 정리한 뒤 만료가 예약을 푼다', async (t: TestContext) => {
    const sku = await product(5, 12000);
    const buyer = await customer();
    const { orderNo, orderId, totalKrw } = await order(buyer, sku);
    const paymentKey = authorize(orderNo, totalKrw);
    mock.faults.push({ kind: 'error500' });
    assert.equal((await confirm(buyer, orderNo, paymentKey, totalKrw)).status, 202);
    const [paymentRow] = await db.execute<RowDataPacket[]>('SELECT id FROM payments WHERE order_id = ?', [orderId]);
    const paymentId = Number(paymentRow[0].id);
    assert.equal(await payments.reconcile(paymentId), 'pending');
    await makeDue(orderId);
    assert.equal(await expiry.expireOrder(orderId), 'payment_pending');

    mock.faults.push({ kind: 'drop' });
    assert.equal(await payments.reconcile(paymentId), 'pending', '조회 응답도 유실되면 그대로 둠');
    mock.payments.get(paymentKey)!.status = 'EXPIRED';
    assert.equal(await payments.reconcile(paymentId), 'failed');
    assert.equal(await expiry.expireOrder(orderId), 'expired');
    const state = await snapshot(sku, orderId);
    assert.deepEqual([state.stock, state.reserved, state.reservations, state.order, state.payment, state.code], [5, 0, 0, 'EXPIRED', 'FAILED', 'TOSS_EXPIRED']);
    const late = await confirm(buyer, orderNo, paymentKey, totalKrw);
    assert.deepEqual([late.status, late.json.code], [409, 'ORDER_NOT_PAYABLE']);
    t.diagnostic(JSON.stringify(state));
  });

  test('카드 거절은 409·FAILED로 예약을 유지하고, 새 결제로 다시 승인하면 새 멱등키로 PAID', async (t: TestContext) => {
    const sku = await product(5, 12000);
    const buyer = await customer();
    const { orderNo, orderId, totalKrw } = await order(buyer, sku);
    const rejectedKey = authorize(orderNo, totalKrw);
    mock.faults.push({ kind: 'reject', code: 'REJECT_CARD_PAYMENT', status: 403 });
    const rejected = await confirm(buyer, orderNo, rejectedKey, totalKrw);
    assert.deepEqual([rejected.status, rejected.json.code, rejected.json.reason], [409, 'PAYMENT_REJECTED', 'REJECT_CARD_PAYMENT']);
    const failed = await snapshot(sku, orderId);
    assert.deepEqual([failed.order, failed.payment, failed.reserved], ['PENDING_PAYMENT', 'FAILED', 1]);

    const retryKey = authorize(orderNo, totalKrw);
    const paid = await confirm(buyer, orderNo, retryKey, totalKrw);
    assert.equal(paid.status, 200);
    const state = await snapshot(sku, orderId);
    assert.notEqual(state.confirmKey, failed.confirmKey);
    assert.deepEqual([state.stock, state.reserved, state.order, state.payment, state.payments], [4, 0, 'PAID', 'DONE', 1]);
    t.diagnostic(JSON.stringify(state));
  });

  test('다른 고객의 주문은 결제 승인도 404이고 Toss를 호출하지 않는다', async () => {
    const sku = await product(5, 12000);
    const owner = await customer();
    const other = await customer();
    const { orderNo, orderId, totalKrw } = await order(owner, sku);
    const response = await confirm(other, orderNo, authorize(orderNo, totalKrw), totalKrw);
    assert.equal(response.status, 404);
    assert.equal(confirmsFor(orderNo).length, 0);
    assert.equal((await snapshot(sku, orderId)).payments, 0);
  });
});

describe('승인과 예약 만료 경합(격리 DB)', () => {
  test('승인 호출 중(CONFIRMING)에 만료가 실행되면 예약을 풀지 않고, 승인 후 PAID', async () => {
    const sku = await product(5, 12000);
    const buyer = await customer();
    const { orderNo, orderId, totalKrw } = await order(buyer, sku);
    await makeDue(orderId);
    mock.faults.push({ kind: 'delay', ms: 500 });
    const pending = confirm(buyer, orderNo, authorize(orderNo, totalKrw), totalKrw);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(await expiry.expireOrder(orderId), 'payment_pending');
    assert.equal((await pending).status, 200);
    const state = await snapshot(sku, orderId);
    assert.deepEqual([state.stock, state.reserved, state.order, state.payment], [4, 0, 'PAID', 'DONE']);
  });

  test('만료가 먼저 끝나면 승인은 Toss를 호출하지 않고 409 ORDER_NOT_PAYABLE', async () => {
    const sku = await product(5, 12000);
    const buyer = await customer();
    const { orderNo, orderId, totalKrw } = await order(buyer, sku);
    await makeDue(orderId);
    assert.equal(await expiry.expireOrder(orderId), 'expired');
    const late = await confirm(buyer, orderNo, authorize(orderNo, totalKrw), totalKrw);
    assert.deepEqual([late.status, late.json.code], [409, 'ORDER_NOT_PAYABLE']);
    assert.equal(confirmsFor(orderNo).length, 0);
    const state = await snapshot(sku, orderId);
    assert.deepEqual([state.stock, state.reserved, state.order, state.payments], [5, 0, 'EXPIRED', 0]);
  });

  test('만료 시각이 지난 주문 12건에 승인과 만료를 동시에 실행: PAID면 차감 1번·Toss 승인, EXPIRED면 Toss 미호출·재고 원복', async (t: TestContext) => {
    const buyer = await customer();
    const sku = await product(20, 12000);
    const results: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      const { orderNo, orderId, totalKrw } = await order(buyer, sku);
      await makeDue(orderId);
      const paymentKey = authorize(orderNo, totalKrw);
      const before = await snapshot(sku, orderId);
      const [response, expired] = await Promise.all([
        confirm(buyer, orderNo, paymentKey, totalKrw),
        new Promise((resolve) => setTimeout(resolve, i % 3)).then(() => expiry.expireOrder(orderId)),
      ]);
      const state = await snapshot(sku, orderId);
      const calls = confirmsFor(orderNo);
      if (state.order === 'PAID') {
        assert.equal(response.status, 200);
        assert.ok(expired === 'payment_pending' || expired === 'not_pending', `승인 중·승인 뒤의 만료는 예약을 풀지 않음: ${String(expired)}`);
        assert.deepEqual([state.stock, state.reserved - before.reserved, state.payment, calls.filter((c) => c.processed).length], [before.stock - 1, -1, 'DONE', 1]);
      } else {
        assert.equal(state.order, 'EXPIRED');
        assert.deepEqual([response.status, response.json.code, expired], [409, 'ORDER_NOT_PAYABLE', 'expired']);
        assert.deepEqual([state.stock, state.reserved - before.reserved, state.payments, calls.length], [before.stock, -1, 0, 0]);
        assert.equal(mock.payments.get(paymentKey)?.status, 'IN_PROGRESS', 'Toss 승인 없음');
      }
      results.push(`${state.order}/${String(expired)}`);
    }
    const tally = results.reduce<Record<string, number>>((acc, r) => ({ ...acc, [r]: (acc[r] ?? 0) + 1 }), {});
    t.diagnostic(`경합 12건 결과 ${JSON.stringify(tally)}`);
    const [[row]] = await db.execute<RowDataPacket[]>('SELECT stock, reserved FROM products WHERE sku = ?', [sku]);
    const paid = results.filter((r) => r.startsWith('PAID')).length;
    assert.deepEqual([Number(row.stock), Number(row.reserved)], [20 - paid, 0]);
  });

  test('모든 승인 호출이 올바른 시크릿 키 Basic 인증을 썼다', () => {
    assert.equal(mock.authFailures, 0);
  });
});

describe('승인·조회 응답과 결제 시도의 일치 검사', () => {
  test('금액은 같고 주문번호·결제 키가 다른 승인·조회 응답은 확정하지 않고 예약을 유지한다', async (t: TestContext) => {
    const sku = await product(5, 12000);
    const buyer = await customer();
    const { orderNo, orderId, totalKrw } = await order(buyer, sku);
    const paymentKey = authorize(orderNo, totalKrw);
    mock.faults.push({ kind: 'respondAs', override: { orderId: 'O20991231-0000000000' } });
    const wrongOrder = await confirm(buyer, orderNo, paymentKey, totalKrw);
    const s1 = await snapshot(sku, orderId);
    const [[row]] = await db.execute<RowDataPacket[]>('SELECT id FROM payments WHERE order_id = ?', [orderId]);
    mock.faults.push({ kind: 'respondAs', override: { paymentKey: 'tpk_mock_someone_else' } });
    const lookupWrongKey = await payments.reconcile(Number(row.id));
    const s2 = await snapshot(sku, orderId);
    t.diagnostic(`승인 응답(다른 주문번호) ${wrongOrder.status} ${JSON.stringify(s1)} / 조회 응답(다른 결제 키) ${lookupWrongKey} ${JSON.stringify(s2)}`);
    assert.equal(wrongOrder.status, 202);
    assert.deepEqual([s1.stock, s1.reserved, s1.reservations, s1.order, s1.payment, s1.code], [5, 1, 1, 'PENDING_PAYMENT', 'UNKNOWN', 'CONFIRM_ORDER_MISMATCH']);
    assert.equal(lookupWrongKey, 'pending');
    assert.deepEqual([s2.stock, s2.reserved, s2.order, s2.payment, s2.code], [5, 1, 'PENDING_PAYMENT', 'UNKNOWN', 'LOOKUP_KEY_MISMATCH']);
    // 같은 시도를 다시 보내면 저장한 멱등키로 정상 승인되어 1회만 차감됩니다.
    const retried = await confirm(buyer, orderNo, paymentKey, totalKrw);
    const s3 = await snapshot(sku, orderId);
    assert.deepEqual([retried.status, s3.stock, s3.reserved, s3.order, s3.payment], [200, 4, 0, 'PAID', 'DONE']);
  });

  test('이전 시도의 늦은 승인 응답은 새 시도의 상태·재고를 바꾸지 못하고, 새 시도의 확정만 완료로 반환된다', async (t: TestContext) => {
    const sku = await product(5, 12000);
    const buyer = await customer();
    const { orderNo, orderId, totalKrw } = await order(buyer, sku);
    const keyA = authorize(orderNo, totalKrw);
    const keyB = authorize(orderNo, totalKrw);
    mock.faults.push({ kind: 'delay', ms: 600 });
    const lateA = confirm(buyer, orderNo, keyA, totalKrw);
    await new Promise((resolve) => setTimeout(resolve, 150));
    const [[row]] = await db.execute<RowDataPacket[]>('SELECT id, confirm_key AS confirmKey FROM payments WHERE order_id = ?', [orderId]);
    mock.faults.push({ kind: 'lookupStatus', status: 'ABORTED' });
    assert.equal(await payments.reconcile(Number(row.id)), 'failed', '시도 A를 실패로 정리');
    mock.faults.push({ kind: 'delay', ms: 1200 });
    const attemptB = confirm(buyer, orderNo, keyB, totalKrw);
    const a = await lateA;
    const mid = await snapshot(sku, orderId);
    const b = await attemptB;
    const end = await snapshot(sku, orderId);
    t.diagnostic(`늦은 A 응답 ${a.status} → ${JSON.stringify(mid)} / B ${b.status} → ${JSON.stringify(end)}`);
    assert.equal(a.status, 202, '이전 시도의 승인은 완료로 반환하지 않음');
    assert.notEqual(mid.confirmKey, row.confirmKey);
    assert.deepEqual([mid.stock, mid.reserved, mid.reservations, mid.order, mid.payment], [5, 1, 1, 'PENDING_PAYMENT', 'CONFIRMING']);
    assert.deepEqual([b.status, end.stock, end.reserved, end.order, end.payment, end.payments], [200, 4, 0, 'PAID', 'DONE', 1]);
  });

  test('조회 미발견(NOT_FOUND_PAYMENT)은 최종 실패로 보지 않고 예약을 유지한다', async () => {
    const sku = await product(5, 12000);
    const buyer = await customer();
    const { orderNo, orderId, totalKrw } = await order(buyer, sku);
    const paymentKey = authorize(orderNo, totalKrw);
    mock.faults.push({ kind: 'error500' });
    assert.equal((await confirm(buyer, orderNo, paymentKey, totalKrw)).status, 202);
    mock.payments.delete(paymentKey);
    const [[row]] = await db.execute<RowDataPacket[]>('SELECT id FROM payments WHERE order_id = ?', [orderId]);
    assert.equal(await payments.reconcile(Number(row.id)), 'pending');
    await makeDue(orderId);
    assert.equal(await expiry.expireOrder(orderId), 'payment_pending');
    const state = await snapshot(sku, orderId);
    assert.deepEqual([state.stock, state.reserved, state.order, state.payment, state.code], [5, 1, 'PENDING_PAYMENT', 'UNKNOWN', 'LOOKUP_NOT_FOUND_PAYMENT']);
  });
});

describe('승인 재요청의 실패와 첫 승인 결과의 구분', () => {
  test('첫 승인 DONE·응답 유실 → 같은 키 재요청 401 → 만료 실행에도 예약 유지 → 인증 복구 후 조회 DONE → PAID, 차감 1회', async (t: TestContext) => {
    const sku = await product(5, 12000);
    const buyer = await customer();
    const { orderNo, orderId, totalKrw } = await order(buyer, sku);
    const paymentKey = authorize(orderNo, totalKrw);
    mock.faults.push({ kind: 'drop' });
    const lost = await confirm(buyer, orderNo, paymentKey, totalKrw);
    assert.equal(lost.status, 202);
    assert.equal(mock.payments.get(paymentKey)?.status, 'DONE', 'Toss 쪽 첫 승인은 완료');

    mock.faults.push({ kind: 'unauthorized' });
    const retried = await confirm(buyer, orderNo, paymentKey, totalKrw);
    const s1 = await snapshot(sku, orderId);
    assert.deepEqual([retried.status, retried.json.outcome], [202, 'unknown'], '재요청의 401은 결제 거절(409)이 아님');
    assert.deepEqual([s1.stock, s1.reserved, s1.reservations, s1.order, s1.payment, s1.code], [5, 1, 1, 'PENDING_PAYMENT', 'UNKNOWN', 'RETRY_UNAUTHORIZED_KEY']);

    await makeDue(orderId);
    assert.equal(await expiry.expireOrder(orderId), 'payment_pending');
    const due = await expiry.expireDue();
    mock.faults.push({ kind: 'unauthorized' });
    const [[row]] = await db.execute<RowDataPacket[]>('SELECT id FROM payments WHERE order_id = ?', [orderId]);
    assert.equal(await payments.reconcile(Number(row.id)), 'pending', '인증 오류가 계속되는 동안의 조회도 실패로 보지 않음');
    const s2 = await snapshot(sku, orderId);
    assert.deepEqual([s2.stock, s2.reserved, s2.reservations, s2.order, s2.payment, s2.code], [5, 1, 1, 'PENDING_PAYMENT', 'UNKNOWN', 'LOOKUP_UNAUTHORIZED_KEY']);

    assert.equal(await payments.reconcile(Number(row.id)), 'done', '인증 복구 후 조회 DONE');
    const s3 = await snapshot(sku, orderId);
    assert.deepEqual([s3.stock, s3.reserved, s3.reservations, s3.order, s3.payment], [4, 0, 0, 'PAID', 'DONE']);
    const calls = confirmsFor(orderNo);
    assert.deepEqual([calls.length, new Set(calls.map((c) => c.idempotencyKey)).size, calls.filter((c) => c.processed).length], [2, 1, 1]);
    const again = await confirm(buyer, orderNo, paymentKey, totalKrw);
    assert.deepEqual([again.status, again.json.replayed], [200, true]);
    const s4 = await snapshot(sku, orderId);
    assert.deepEqual([s4.stock, s4.reserved], [4, 0], '재전송 뒤에도 차감 1회');
    t.diagnostic(`재요청 ${retried.status} ${JSON.stringify(s1)} / 만료 일괄 ${JSON.stringify(due)} / 401 조회 뒤 ${JSON.stringify(s2)} / 복구 뒤 ${JSON.stringify(s3)} / 승인 호출 ${calls.length}건·처리 ${calls.filter((c) => c.processed).length}건`);
  });

  test('첫 요청 결과를 모르는 채 재요청이 거절되면 조회로 승인 실패(ABORTED)를 확인한 뒤에만 FAILED, 그 뒤 새 결제는 PAID', async (t: TestContext) => {
    const sku = await product(5, 12000);
    const buyer = await customer();
    const { orderNo, orderId, totalKrw } = await order(buyer, sku);
    const paymentKey = authorize(orderNo, totalKrw);
    mock.faults.push({ kind: 'error500' });
    assert.equal((await confirm(buyer, orderNo, paymentKey, totalKrw)).status, 202);
    mock.faults.push({ kind: 'reject', code: 'REJECT_CARD_PAYMENT', status: 403 });
    const retried = await confirm(buyer, orderNo, paymentKey, totalKrw);
    const s1 = await snapshot(sku, orderId);
    assert.deepEqual([retried.status, s1.payment, s1.code, s1.reserved], [202, 'UNKNOWN', 'RETRY_REJECT_CARD_PAYMENT', 1]);
    const [[row]] = await db.execute<RowDataPacket[]>('SELECT id FROM payments WHERE order_id = ?', [orderId]);
    assert.equal(await payments.reconcile(Number(row.id)), 'failed');
    const s2 = await snapshot(sku, orderId);
    assert.deepEqual([s2.payment, s2.code, s2.order, s2.reserved], ['FAILED', 'TOSS_ABORTED', 'PENDING_PAYMENT', 1]);
    const paid = await confirm(buyer, orderNo, authorize(orderNo, totalKrw), totalKrw);
    const s3 = await snapshot(sku, orderId);
    assert.deepEqual([paid.status, s3.stock, s3.reserved, s3.order, s3.payment], [200, 4, 0, 'PAID', 'DONE']);
    t.diagnostic(`재요청 거절 ${retried.status} ${JSON.stringify(s1)} → 조회 ${JSON.stringify(s2)} → 새 결제 ${paid.status}`);
  });
});

describe('결제창 값(checkout): 본인의 결제 대기 주문만, 서버 저장값으로', () => {
  const checkout = (who: Account, orderNo: string) => call('GET', `/orders/${orderNo}/payments/checkout`, who);
  const withClientKey = async (value: string, run: () => Promise<void>) => {
    process.env.TOSS_CLIENT_KEY = value;
    try { await run(); } finally { process.env.TOSS_CLIENT_KEY = MOCK_CLIENT_KEY; }
  };

  test('본인 결제 대기 주문: 서버 주문번호·최종 합계·테스트 클라이언트 키, 시크릿 키는 응답에 없음', async (t: TestContext) => {
    const sku = await product(5, 12000);
    const buyer = await customer();
    const other = await customer();
    const { orderNo, totalKrw } = await order(buyer, sku, 2);
    const response = await checkout(buyer, orderNo);
    assert.equal(response.status, 200);
    const value = response.json.checkout;
    assert.deepEqual([value.keyType, value.clientKey, value.orderId, value.amount], ['payment', MOCK_CLIENT_KEY, orderNo, totalKrw]);
    assert.equal(totalKrw, 27000, '상품 24,000 + 배송비 3,000');
    assert.match(value.orderId, /^[A-Za-z0-9_=-]{6,64}$/, 'Toss orderId 형식');
    assert.match(value.customerKey, /^[A-Za-z0-9_=.@-]{22,50}$/, 'Toss customerKey 형식');
    assert.ok(value.orderName.length > 0 && value.orderName.length <= 100);
    assert.ok(!JSON.stringify(response.json).includes(MOCK_SECRET), '시크릿 키를 돌려주지 않음');
    assert.equal((await checkout(buyer, orderNo)).json.checkout.customerKey, value.customerKey, '같은 고객은 같은 customerKey');
    const otherOrder = await order(other, sku);
    assert.notEqual((await checkout(other, otherOrder.orderNo)).json.checkout.customerKey, value.customerKey);
    t.diagnostic(JSON.stringify({ ...value, customerKey: `${value.customerKey.slice(0, 6)}…(${value.customerKey.length}자)` }));
  });

  test('다른 고객·없는 주문 404, 로그인 없음 401', async () => {
    const sku = await product(5, 12000);
    const owner = await customer();
    const other = await customer();
    const { orderNo } = await order(owner, sku);
    assert.equal((await checkout(other, orderNo)).status, 404);
    assert.equal((await checkout(owner, 'O20991231-FFFFFFFFFF')).status, 404);
    const anonymous = await fetch(`${base}/api/v1/orders/${orderNo}/payments/checkout`);
    assert.equal(anonymous.status, 401);
  });

  test('결제 완료·확인 중·예약 만료 주문은 409로 결제창을 열지 않는다', async () => {
    const sku = await product(10, 12000);
    const buyer = await customer();
    const paid = await order(buyer, sku);
    assert.equal((await confirm(buyer, paid.orderNo, authorize(paid.orderNo, paid.totalKrw), paid.totalKrw)).status, 200);
    const pending = await order(buyer, sku);
    mock.faults.push({ kind: 'drop' });
    assert.equal((await confirm(buyer, pending.orderNo, authorize(pending.orderNo, pending.totalKrw), pending.totalKrw)).status, 202);
    const expired = await order(buyer, sku);
    await makeDue(expired.orderId);
    assert.equal(await expiry.expireOrder(expired.orderId), 'expired');
    const codes = [];
    for (const target of [paid, pending, expired]) {
      const r = await checkout(buyer, target.orderNo);
      codes.push([r.status, r.json.code]);
    }
    assert.deepEqual(codes, [[409, 'ORDER_NOT_PAYABLE'], [409, 'PAYMENT_IN_PROGRESS'], [409, 'ORDER_NOT_PAYABLE']]);
  });

  test('클라이언트 키가 없거나 라이브 키이거나 시크릿 키와 유형이 다르면 503, 라이브 시크릿 키로는 승인·조회를 끈다', async (t: TestContext) => {
    const sku = await product(5, 12000);
    const buyer = await customer();
    const { orderNo } = await order(buyer, sku);
    const results: Record<string, number> = {};
    for (const key of ['', 'live_ck_mock_not_a_real_key', 'test_gck_mock_not_a_real_key']) {
      await withClientKey(key, async () => {
        const r = await checkout(buyer, orderNo);
        assert.deepEqual([r.status, r.json.code], [503, 'PAYMENTS_UNAVAILABLE'], key);
        results[key.slice(0, 9) || '(없음)'] = r.status;
      });
    }
    const saved = process.env.TOSS_SECRET_KEY;
    try {
      process.env.TOSS_SECRET_KEY = 'live_sk_mock_not_a_real_key';
      process.env.TOSS_CLIENT_KEY = 'live_ck_mock_not_a_real_key';
      const live = new TossClient();
      process.env.TOSS_SECRET_KEY = 'test_gsk_mock_not_a_real_key';
      process.env.TOSS_CLIENT_KEY = 'test_gck_mock_not_a_real_key';
      const widget = new TossClient();
      assert.deepEqual([live.configured, live.checkoutKey()], [false, undefined]);
      assert.deepEqual([widget.configured, widget.checkoutKey()?.keyType], [true, 'widget']);
    } finally {
      process.env.TOSS_SECRET_KEY = saved;
      process.env.TOSS_CLIENT_KEY = MOCK_CLIENT_KEY;
    }
    assert.equal((await checkout(buyer, orderNo)).status, 200, '키를 되돌리면 다시 열림');
    t.diagnostic(`클라이언트 키별 결제창 값 응답 ${JSON.stringify(results)}`);
  });
});


describe('결제 결과 조회 배치: 앞선 미확인 결제가 계속 실패해도 뒤 결제가 처리된다', () => {
  /** 결과 미확인(UNKNOWN) 결제 n건을 만듭니다. Toss 쪽은 모두 승인(DONE)되었고 승인 응답만 유실된 상태입니다. */
  async function unknownPayments(n: number) {
    const sku = await product(n, 12000);
    const buyer = await customer();
    const rows: { orderNo: string; orderId: number; paymentId: number; paymentKey: string }[] = [];
    for (let i = 0; i < n; i += 1) {
      const { orderNo, orderId, totalKrw } = await order(buyer, sku);
      const paymentKey = authorize(orderNo, totalKrw);
      mock.faults.push({ kind: 'drop' });
      assert.equal((await confirm(buyer, orderNo, paymentKey, totalKrw)).status, 202);
      const [[row]] = await db.execute<RowDataPacket[]>('SELECT id FROM payments WHERE order_id = ?', [orderId]);
      rows.push({ orderNo, orderId, paymentId: Number(row.id), paymentKey });
    }
    // 앞 n-1건을 가장 오래된 미확인 결제로 만듭니다(updated_at 1일 전). 마지막 1건(target)이 그 뒤입니다.
    const ahead = rows.slice(0, -1);
    await db.query('UPDATE payments SET updated_at = UTC_TIMESTAMP(3) - INTERVAL 1 DAY WHERE id IN (?)', [ahead.map((r) => r.paymentId)]);
    return { sku, ahead, target: rows[rows.length - 1] };
  }
  const paymentState = async (ids: number[]) => {
    const [rows] = await db.query<RowDataPacket[]>(
      'SELECT id, status, failure_code AS code, CAST(updated_at AS CHAR) AS updatedAt FROM payments WHERE id IN (?) ORDER BY id', [ids],
    );
    return rows.map((r) => ({ id: Number(r.id), status: r.status as string, code: r.code as string | null, updatedAt: r.updatedAt as string }));
  };
  const productState = async (sku: string) => {
    const [[p]] = await db.execute<RowDataPacket[]>('SELECT stock, reserved FROM products WHERE sku = ?', [sku]);
    return [Number(p.stock), Number(p.reserved)];
  };
  /** target이 PAID가 될 때까지 reconcileDue(기본 50건)를 최대 maxRuns번 실행하고 몇 번째에 도달했는지 돌려줍니다. */
  async function runUntilPaid(orderId: number, maxRuns: number) {
    const runs = [];
    for (let i = 1; i <= maxRuns; i += 1) {
      runs.push(await payments.reconcileDue());
      const [[o]] = await db.execute<RowDataPacket[]>('SELECT status FROM orders WHERE id = ?', [orderId]);
      if (o.status === 'PAID') return { reachedAt: i, runs };
    }
    return { reachedAt: undefined, runs };
  }

  test('앞선 50건의 reconcile()이 예외로 끝나 updated_at이 그대로여도 뒤 1건이 다음 실행에서 PAID, 원인 제거 후 앞선 건도 PAID·차감 1회', async (t: TestContext) => {
    const { sku, ahead, target } = await unknownPayments(51);
    const poisoned = new Set(ahead.map((r) => r.paymentId));
    const original = payments.reconcile.bind(payments);
    // 조회·기록 전에 예외로 끝나는 실패(예: DB 연결 오류)를 흉내 냅니다. 결제 행은 전혀 바뀌지 않습니다.
    t.mock.method(payments, 'reconcile', async (id: number) => {
      if (poisoned.has(id)) throw Object.assign(new Error('injected reconcile failure'), { code: 'INJECTED_FAILURE' });
      return original(id);
    });
    const before = await paymentState([...poisoned]);

    // 실행마다 대상은 최대 50건이고, 남은 미확인 결제는 앞선 50건 + target + 앞선 테스트가 남긴 몇 건입니다.
    const first = await runUntilPaid(target.orderId, 3);
    t.diagnostic(`예외 주입: target PAID 도달 실행=${first.reachedAt ?? '미도달'}, 실행별 ${JSON.stringify(first.runs)}`);
    assert.ok(first.reachedAt !== undefined && first.reachedAt <= 2, `target이 2번째 실행 안에 PAID여야 함: ${JSON.stringify(first.runs)}`);
    assert.deepEqual(await paymentState([...poisoned]), before, '예외로 끝난 앞선 결제는 상태·updated_at이 바뀌지 않음');
    assert.equal(first.runs.reduce((sum, c) => sum + c.error, 0) >= 50, true, '앞선 50건은 매번 error로 집계');

    // 결과 미확인 중에는 만료 시각이 지나도 예약을 유지합니다.
    await db.query('UPDATE inventory_reservations SET expires_at = UTC_TIMESTAMP(3) - INTERVAL 1 SECOND WHERE order_id IN (?)', [ahead.map((r) => r.orderId)]);
    for (const r of ahead.slice(0, 3)) assert.equal(await expiry.expireOrder(r.orderId), 'payment_pending');
    await expiry.expireDue();
    assert.deepEqual(await productState(sku), [51 - 1, 50], 'target만 차감, 앞선 50건 예약 유지');

    // 실패 원인을 없애면 앞선 결제도 다시 조회되어 PAID가 됩니다.
    poisoned.clear();
    const recovered = [];
    for (let i = 0; i < 3 && (await paymentState(ahead.map((r) => r.paymentId))).some((p) => p.status !== 'DONE'); i += 1) recovered.push(await payments.reconcileDue());
    const final = await paymentState(ahead.map((r) => r.paymentId));
    t.diagnostic(`원인 제거 후 실행별 ${JSON.stringify(recovered)}`);
    assert.ok(final.every((p) => p.status === 'DONE'), JSON.stringify(final.filter((p) => p.status !== 'DONE')));
    assert.deepEqual(await productState(sku), [0, 0], '51건 모두 한 번씩만 차감');
    await payments.reconcileDue();
    assert.deepEqual(await productState(sku), [0, 0], '다시 실행해도 추가 차감 없음');
    for (const r of [...ahead, target]) assert.equal(confirmsFor(r.orderNo).length, 1);
  });

  test('비교: 앞선 50건이 Toss 오류 응답(조회 500)을 받으면 updated_at이 갱신되어 뒤 1건이 다음 실행에서 PAID', async (t: TestContext) => {
    const { sku, ahead, target } = await unknownPayments(51);
    for (const r of ahead) mock.lookupErrorKeys.add(r.paymentKey);
    const before = await paymentState(ahead.map((r) => r.paymentId));
    const first = await runUntilPaid(target.orderId, 3);
    const after = await paymentState(ahead.map((r) => r.paymentId));
    t.diagnostic(`조회 500: target PAID 도달 실행=${first.reachedAt ?? '미도달'}, 실행별 ${JSON.stringify(first.runs)}`);
    assert.ok(first.reachedAt !== undefined && first.reachedAt <= 2, JSON.stringify(first.runs));
    assert.ok(after.every((p, i) => p.status === 'UNKNOWN' && p.code === 'LOOKUP_FAILED_INTERNAL_SYSTEM_PROCESSING' && p.updatedAt > before[i].updatedAt),
      '오류 응답은 UNKNOWN으로 기록하고 updated_at을 갱신');
    assert.deepEqual(await productState(sku), [50, 50]);
    mock.lookupErrorKeys.clear();
    for (let i = 0; i < 3 && (await paymentState(ahead.map((r) => r.paymentId))).some((p) => p.status !== 'DONE'); i += 1) await payments.reconcileDue();
    assert.deepEqual(await productState(sku), [0, 0]);
  });
});
