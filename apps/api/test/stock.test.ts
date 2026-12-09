/**
 * 관리자 재고 조정 통합 테스트.
 * 격리 DB(compose test 프로필의 tmpfs MySQL)에서 실제 HTTP 요청으로 재고·이력의 원자성, 동시 요청, 재전송, 롤백,
 * 권한 거절을 확인합니다. 테스트 파일은 순서대로 실행되지만(--test-concurrency=1) 같은 DB를 쓰므로 이 실행 전용 STK- 접두어 상품만 씁니다.
 */
import { strict as assert } from 'node:assert';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { createConnection, Connection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';

process.env.DB_HOST = process.env.TEST_DB_HOST ?? 'test-db';
process.env.DB_PORT = process.env.TEST_DB_PORT ?? '3306';
process.env.DB_USER ??= 'commerceops';
process.env.DB_NAME ??= 'commerceops';
process.env.DB_ALLOW_PUBLIC_KEY_RETRIEVAL = '1';
// 주기 만료 작업을 끕니다. 자동 만료는 customer-orders.test.ts에서만 실행해 다른 테스트의 예약 상태와 겹치지 않게 합니다.
process.env.RESERVATION_EXPIRY_INTERVAL_MS = '0';
process.env.APP_ORIGIN = 'http://localhost:3000';

const APP_ORIGIN = 'http://localhost:3000';
const runId = Date.now() % 1_000_000_000;
let skuSeq = 0;

let app: INestApplication;
let base: string;
let db: Connection;

const sha256 = (value: string) => createHash('sha256').update(value).digest();

async function createAccount(role: 'ADMIN' | 'CUSTOMER') {
  const [user] = await db.execute<ResultSetHeader>(
    `INSERT INTO users (provider, subject, role, last_login_at) VALUES ('test', ?, ?, UTC_TIMESTAMP(3))`,
    [`STK-${role}-${runId}-${randomBytes(4).toString('hex')}`, role],
  );
  const token = randomBytes(32).toString('base64url');
  await db.execute(
    `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, UTC_TIMESTAMP(3) + INTERVAL 1 HOUR)`,
    [sha256(token), user.insertId],
  );
  return { userId: user.insertId, cookie: `co_session=${token}` };
}

let admin: { userId: number; cookie: string };
let customer: { userId: number; cookie: string };

interface Call {
  cookie?: string;
  origin?: string;
  contentType?: string;
  body?: unknown;
}

async function call(method: string, path: string, options: Call = {}) {
  const headers: Record<string, string> = {};
  if (options.cookie) headers.cookie = options.cookie;
  if (options.origin) headers.origin = options.origin;
  let body: string | undefined;
  if (options.body !== undefined) {
    headers['content-type'] = options.contentType ?? 'application/json';
    body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
  }
  const response = await fetch(`${base}/api/v1${path}`, { method, headers, body, redirect: 'manual' });
  const text = await response.text();
  return { status: response.status, headers: response.headers, json: text ? JSON.parse(text) : undefined };
}

const adjust = (sku: string, body: unknown, options: Call = {}) =>
  call('POST', `/admin/products/${sku}/stock-adjustments`, { cookie: admin.cookie, origin: APP_ORIGIN, body, ...options });

/** 공개 상품 하나를 주어진 재고로 직접 만듭니다. */
async function product(stock: number) {
  const sku = `STK-${runId}-${++skuSeq}`;
  await db.execute(
    `INSERT INTO products (sku, name, description, price_krw, stock, active) VALUES (?, '재고 테스트 상품', '', 1000, ?, TRUE)`,
    [sku, stock],
  );
  return sku;
}

/** 상품 재고와 이력을 DB에서 직접 읽습니다. */
async function dbState(sku: string) {
  const [[row]] = await db.execute<RowDataPacket[]>('SELECT id, stock FROM products WHERE sku = ?', [sku]);
  const [history] = await db.execute<RowDataPacket[]>(
    `SELECT request_id, delta, stock_before, stock_after, reason, admin_user_id FROM stock_adjustments
     WHERE product_id = ? ORDER BY id`, [row.id],
  );
  return { stock: Number(row.stock), history: history.map((item) => ({ ...item })) };
}

before(async () => {
  const { createApp } = await import('../src/app');
  app = await createApp();
  app.useLogger(['error']);
  await app.listen(0, '127.0.0.1');
  base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  db = await createConnection({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    allowPublicKeyRetrieval: true,
  });
  admin = await createAccount('ADMIN');
  customer = await createAccount('CUSTOMER');
});

after(async () => {
  await db?.end();
  await app?.close();
});

describe('재고 조정 반영과 이력', () => {
  test('재고 5개에서 -2 조정하면 관리자·공개 API 모두 3개이고 이력에 전후·사유·담당자가 남는다', async () => {
    const sku = await product(5);
    const requestId = randomUUID();
    const response = await adjust(sku, { requestId, delta: -2, reason: '파손 2개 폐기' });
    assert.equal(response.status, 201, JSON.stringify(response.json));
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.json.replayed, false);
    assert.deepEqual(
      { ...response.json.adjustment, id: undefined, createdAt: undefined },
      { id: undefined, sku, delta: -2, stockBefore: 5, stockAfter: 3, reason: '파손 2개 폐기', adminUserId: admin.userId, createdAt: undefined },
    );
    assert.match(response.json.adjustment.createdAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.ok(Math.abs(Date.parse(response.json.adjustment.createdAt) - Date.now()) < 60_000, 'server time in UTC');

    assert.equal((await call('GET', `/admin/products/${sku}`, { cookie: admin.cookie })).json.stock, 3);
    assert.equal((await call('GET', `/products/${sku}`)).json.stock, 3);

    const history = await call('GET', `/admin/products/${sku}/stock-adjustments`, { cookie: admin.cookie });
    assert.equal(history.status, 200);
    assert.equal(history.headers.get('cache-control'), 'no-store');
    assert.equal(history.json.stock, 3);
    assert.deepEqual(history.json.items, [response.json.adjustment]);

    assert.deepEqual(await dbState(sku), {
      stock: 3,
      history: [{ request_id: requestId, delta: -2, stock_before: 5, stock_after: 3, reason: '파손 2개 폐기', admin_user_id: admin.userId }],
    });

    // 입고도 같은 방식으로 쌓이고, 이력은 최근 순입니다.
    const restock = await adjust(sku, { requestId: randomUUID(), delta: 10, reason: '  입고  ' });
    assert.equal(restock.status, 201);
    assert.equal(restock.json.adjustment.stockAfter, 14); // 필수 검사 차단 검증용 임시 실패
    assert.equal(restock.json.adjustment.reason, '입고');
    const latest = await call('GET', `/admin/products/${sku}/stock-adjustments`, { cookie: admin.cookie });
    assert.deepEqual(latest.json.items.map((item: { delta: number }) => item.delta), [10, -2]);
  });

  test('재고보다 많이 빼면 409이고 재고·이력은 그대로다', async () => {
    const sku = await product(1);
    const response = await adjust(sku, { requestId: randomUUID(), delta: -2, reason: '초과 차감' });
    assert.equal(response.status, 409);
    assert.deepEqual(await dbState(sku), { stock: 1, history: [] });
  });

  test('없는 상품은 조정·이력 모두 404이다', async () => {
    assert.equal((await adjust('STK-MISSING', { requestId: randomUUID(), delta: 1, reason: '없음' })).status, 404);
    assert.equal((await call('GET', '/admin/products/STK-MISSING/stock-adjustments', { cookie: admin.cookie })).status, 404);
  });
});

describe('동시 요청과 재전송', () => {
  test('재고 1개에 서로 다른 -1 요청 두 건을 동시에 보내면 한 건만 반영된다', async () => {
    const sku = await product(1);
    const responses = await Promise.all([
      adjust(sku, { requestId: randomUUID(), delta: -1, reason: '동시 출고 A' }),
      adjust(sku, { requestId: randomUUID(), delta: -1, reason: '동시 출고 B' }),
    ]);
    assert.deepEqual(responses.map((r) => r.status).sort(), [201, 409]);
    const state = await dbState(sku);
    assert.equal(state.stock, 0);
    assert.equal(state.history.length, 1);
    assert.equal(state.history[0].stock_before, 1);
    assert.equal(state.history[0].stock_after, 0);
  });

  test('재고 3개에 서로 다른 -1 요청 열 건을 동시에 보내면 세 건만 반영되고 음수가 되지 않는다', async () => {
    const sku = await product(3);
    const responses = await Promise.all(Array.from({ length: 10 }, (_, i) =>
      adjust(sku, { requestId: randomUUID(), delta: -1, reason: `동시 출고 ${i}` })));
    assert.equal(responses.filter((r) => r.status === 201).length, 3);
    assert.equal(responses.filter((r) => r.status === 409).length, 7);
    const state = await dbState(sku);
    assert.equal(state.stock, 0);
    assert.deepEqual(state.history.map((h) => [h.stock_before, h.stock_after]), [[3, 2], [2, 1], [1, 0]]);
  });

  test('같은 요청을 재전송하면 한 번만 반영되고 같은 결과를 200으로 돌려준다', async () => {
    const sku = await product(5);
    const body = { requestId: randomUUID(), delta: -1, reason: '재전송 확인' };
    const first = await adjust(sku, body);
    assert.equal(first.status, 201);
    const again = await adjust(sku, { ...body, requestId: body.requestId.toUpperCase() });
    assert.equal(again.status, 200);
    assert.equal(again.json.replayed, true);
    assert.deepEqual(again.json.adjustment, first.json.adjustment);

    // 동시에 같은 요청이 여러 번 와도 한 번만 반영됩니다.
    const concurrentBody = { requestId: randomUUID(), delta: -1, reason: '동시 재전송' };
    const concurrent = await Promise.all(Array.from({ length: 4 }, () => adjust(sku, concurrentBody)));
    assert.deepEqual(concurrent.map((r) => r.status).sort(), [200, 200, 200, 201]);
    assert.equal(new Set(concurrent.map((r) => r.json.adjustment.id)).size, 1);

    const state = await dbState(sku);
    assert.equal(state.stock, 3);
    assert.equal(state.history.length, 2);
  });

  test('같은 요청 식별자로 다른 내용을 보내면 409이고 재고·이력은 그대로다', async () => {
    const sku = await product(5);
    const other = await product(5);
    const requestId = randomUUID();
    assert.equal((await adjust(sku, { requestId, delta: -1, reason: '원래 요청' })).status, 201);
    const before = await dbState(sku);
    for (const body of [
      { requestId, delta: -2, reason: '원래 요청' },
      { requestId, delta: -1, reason: '다른 사유' },
    ]) {
      assert.equal((await adjust(sku, body)).status, 409, JSON.stringify(body));
    }
    assert.equal((await adjust(other, { requestId, delta: -1, reason: '원래 요청' })).status, 409, 'other product');
    // 같은 내용이라도 다른 관리자가 보내면 다른 요청입니다.
    const otherAdmin = await createAccount('ADMIN');
    assert.equal((await adjust(sku, { requestId, delta: -1, reason: '원래 요청' }, { cookie: otherAdmin.cookie })).status, 409);
    assert.deepEqual(await dbState(sku), before);
    assert.deepEqual(await dbState(other), { stock: 5, history: [] });
  });
});

describe('이력 저장 실패 시 롤백', () => {
  test('이력 INSERT가 실패하면 503이고 재고도 바뀌지 않으며, 같은 요청을 다시 보내면 정상 반영된다', async () => {
    const sku = await product(5);
    const failReason = `실패 주입 ${runId}`;
    const trigger = `stk_fail_${runId}`;
    // 트리거 생성 권한이 필요해 root로 연결합니다. 이 실행 전용 사유에만 반응하고 테스트 끝에 지웁니다.
    const root = await createConnection({
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT),
      user: 'root',
      password: process.env.DB_ROOT_PASSWORD,
      database: process.env.DB_NAME,
      allowPublicKeyRetrieval: true,
    });
    try {
      await root.query(
        `CREATE TRIGGER ${trigger} BEFORE INSERT ON stock_adjustments FOR EACH ROW
         BEGIN IF NEW.reason = ${root.escape(failReason)} THEN
           SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'injected history failure'; END IF; END`,
      );
      const body = { requestId: randomUUID(), delta: -2, reason: failReason };
      const failed = await adjust(sku, body);
      assert.equal(failed.status, 503);
      // COMMIT 전 실패이므로 미반영 확정으로 안내하고 결과 미확인 표시는 없습니다.
      assert.equal(failed.json.outcome, undefined);
      assert.match(failed.json.message, /바뀌지 않았습니다/);
      assert.deepEqual(await dbState(sku), { stock: 5, history: [] }, 'stock rolled back with the failed history insert');
      assert.equal((await call('GET', `/products/${sku}`)).json.stock, 5);

      await root.query(`DROP TRIGGER ${trigger}`);
      const retried = await adjust(sku, body);
      assert.equal(retried.status, 201, 'nothing was stored for the failed request id');
      const state = await dbState(sku);
      assert.equal(state.stock, 3);
      assert.equal(state.history.length, 1);
    } finally {
      await root.query(`DROP TRIGGER IF EXISTS ${trigger}`);
      await root.end();
    }
  });
});

describe('COMMIT 응답 유실', () => {
  test('COMMIT 직후 응답이 끊기면 미반영으로 단정하지 않고, 같은 요청 재전송은 기존 결과를 돌려주며 한 번만 반영된다', async () => {
    const sku = await product(5);
    const { Database } = await import('../src/database');
    const pool = app.get(Database).pool;
    const getConnection = pool.getConnection;
    let injected = 0;
    // 다음 조정 트랜잭션의 COMMIT을 실제로 실행한 뒤, 확인 응답을 받지 못한 것처럼 드라이버 오류를 던집니다(한 번만).
    pool.getConnection = async function (this: typeof pool) {
      const connection = await getConnection.call(this);
      const commit = connection.commit;
      connection.commit = async function (this: typeof connection) {
        connection.commit = commit;
        await commit.call(this);
        injected += 1;
        throw Object.assign(new Error('injected lost COMMIT acknowledgement'), { code: 'PROTOCOL_CONNECTION_LOST', fatal: true });
      };
      return connection;
    } as typeof pool.getConnection;
    const body = { requestId: randomUUID(), delta: -2, reason: `응답 유실 ${runId}` };
    let first;
    try {
      first = await adjust(sku, body);
    } finally {
      pool.getConnection = getConnection;
    }
    assert.equal(injected, 1, 'the COMMIT ran and its acknowledgement was dropped');
    assert.equal(first.status, 503);
    assert.equal(first.json.outcome, 'unknown');
    assert.doesNotMatch(first.json.message, /바뀌지 않았/);

    // 재전송 전: 실제로는 커밋되어 있습니다.
    const committed = await dbState(sku);
    assert.equal(committed.stock, 3);
    assert.equal(committed.history.length, 1);
    assert.equal(committed.history[0].request_id, body.requestId);
    assert.equal((await call('GET', `/products/${sku}`)).json.stock, 3);

    const retried = await adjust(sku, body);
    assert.equal(retried.status, 200, 'the retry returns the committed result');
    assert.equal(retried.json.replayed, true);
    assert.equal(retried.json.adjustment.stockBefore, 5);
    assert.equal(retried.json.adjustment.stockAfter, 3);
    const [[row]] = await db.execute<RowDataPacket[]>('SELECT id FROM stock_adjustments WHERE request_id = ?', [body.requestId]);
    assert.equal(retried.json.adjustment.id, Number(row.id));

    // 재전송 후: 추가 반영이 없습니다.
    assert.deepEqual(await dbState(sku), committed);
  });
});

describe('권한과 쓰기 보호', () => {
  test('비로그인 401, 고객 403, 다른 Origin 403, JSON이 아니면 415이고 DB는 바뀌지 않는다', async () => {
    const sku = await product(5);
    const body = { requestId: randomUUID(), delta: -1, reason: '거절 확인' };
    const path = `/admin/products/${sku}/stock-adjustments`;
    assert.equal((await call('POST', path, { body })).status, 401);
    assert.equal((await call('GET', path)).status, 401);
    assert.equal((await call('POST', path, { cookie: customer.cookie, origin: APP_ORIGIN, body })).status, 403);
    assert.equal((await call('GET', path, { cookie: customer.cookie })).status, 403);
    assert.equal((await adjust(sku, body, { origin: 'https://attacker.example' })).status, 403);
    assert.equal((await adjust(sku, JSON.stringify(body), { contentType: 'text/plain' })).status, 415);
    assert.deepEqual(await dbState(sku), { stock: 5, history: [] });
  });

  test('역할을 회수하면 기존 세션의 조정·이력 조회가 바로 거절되고 DB는 바뀌지 않는다', async () => {
    const sku = await product(5);
    const revoked = await createAccount('ADMIN');
    const path = `/admin/products/${sku}/stock-adjustments`;
    assert.equal((await call('GET', path, { cookie: revoked.cookie })).status, 200);
    await db.execute(`UPDATE users SET role = 'CUSTOMER' WHERE id = ?`, [revoked.userId]);
    assert.equal((await call('GET', path, { cookie: revoked.cookie })).status, 403);
    const rejected = await call('POST', path, {
      cookie: revoked.cookie, origin: APP_ORIGIN, body: { requestId: randomUUID(), delta: -1, reason: '회수 후' },
    });
    assert.equal(rejected.status, 403);
    assert.deepEqual(await dbState(sku), { stock: 5, history: [] });
  });

  test('잘못된 값과 담당자 지정 시도는 400이고 DB는 바뀌지 않는다', async () => {
    const sku = await product(5);
    const valid = { requestId: randomUUID(), delta: -1, reason: '검증' };
    for (const body of [
      { ...valid, delta: 0 },
      { ...valid, delta: 1.5 },
      { ...valid, delta: '-1' },
      { ...valid, delta: 1_000_001 },
      { ...valid, reason: '   ' },
      { ...valid, reason: 'a'.repeat(201) },
      { ...valid, requestId: 'not-a-uuid' },
      { delta: -1, reason: '식별자 없음' },
      { ...valid, adminUserId: 1 },
      { ...valid, stockAfter: 0 },
      [valid],
    ]) {
      assert.equal((await adjust(sku, body)).status, 400, JSON.stringify(body));
    }
    assert.deepEqual(await dbState(sku), { stock: 5, history: [] });
  });
});
