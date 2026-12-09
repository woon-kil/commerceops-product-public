/**
 * 관리자 발송 처리(운송장 등록) 통합 테스트.
 * 격리 DB(compose test 프로필의 tmpfs MySQL 8.4)와 실제 HTTP API를 씁니다. 결제 흐름은 범위가 아니므로
 * PAID·PENDING_PAYMENT·EXPIRED 주문은 SQL로 직접 만듭니다. 운송장 번호는 모두 가짜 값입니다.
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
process.env.APP_ORIGIN = 'http://localhost:3000';
// 주기 작업을 끕니다. 이 테스트의 주문 상태는 SQL로만 정합니다.
process.env.RESERVATION_EXPIRY_INTERVAL_MS = '0';
process.env.PAYMENT_RECONCILE_INTERVAL_MS = '0';

const APP_ORIGIN = 'http://localhost:3000';
const runId = Date.now() % 1_000_000_000;

let app: INestApplication;
let base: string;
let db: Connection;

const sha256 = (value: string) => createHash('sha256').update(value).digest();

async function createAccount(role: 'ADMIN' | 'CUSTOMER') {
  const [user] = await db.execute<ResultSetHeader>(
    `INSERT INTO users (provider, subject, role, last_login_at) VALUES ('test', ?, ?, UTC_TIMESTAMP(3))`,
    [`SHP-${role}-${runId}-${randomBytes(4).toString('hex')}`, role],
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
let otherCustomer: { userId: number; cookie: string };

async function call(method: string, path: string, options: { cookie?: string; origin?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = {};
  if (options.cookie) headers.cookie = options.cookie;
  if (options.origin) headers.origin = options.origin;
  let body: string | undefined;
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  const response = await fetch(`${base}/api/v1${path}`, { method, headers, body, redirect: 'manual' });
  const text = await response.text();
  return { status: response.status, headers: response.headers, json: text ? JSON.parse(text) : undefined };
}

const ship = (orderNo: string, body: unknown, cookie = admin.cookie) =>
  call('POST', `/admin/orders/${orderNo}/shipment`, { cookie, origin: APP_ORIGIN, body });

/** 고객의 주문 하나를 주어진 상태로 직접 만듭니다. 주문번호는 API와 같은 형식입니다. */
async function order(status: 'PAID' | 'PENDING_PAYMENT' | 'EXPIRED', userId = customer.userId) {
  const orderNo = `O20261208-${randomBytes(5).toString('hex').toUpperCase()}`;
  await db.execute(
    `INSERT INTO orders (order_no, user_id, idempotency_key, request_hash, status, total_krw) VALUES (?, ?, ?, ?, ?, 15000)`,
    [orderNo, userId, randomUUID(), sha256(orderNo), status],
  );
  return orderNo;
}

/** 주문 상태와 배송 행을 DB에서 직접 읽습니다. */
async function dbState(orderNo: string) {
  const [[row]] = await db.execute<RowDataPacket[]>('SELECT id, status FROM orders WHERE order_no = ?', [orderNo]);
  const [shipments] = await db.execute<RowDataPacket[]>(
    'SELECT carrier, tracking_number AS trackingNumber, shipped_by AS shippedBy FROM shipments WHERE order_id = ?', [row.id],
  );
  return { status: row.status as string, shipments: shipments.map((item) => ({ ...item, shippedBy: Number(item.shippedBy) })) };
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
  otherCustomer = await createAccount('CUSTOMER');
});

after(async () => {
  await db?.end();
  await app?.close();
});

describe('관리자 발송 처리', () => {
  test('009 마이그레이션이 적용되어 있다', async () => {
    const [rows] = await db.execute<RowDataPacket[]>(`SELECT version FROM schema_migrations WHERE version = '009-shipments'`);
    assert.equal(rows.length, 1);
  });

  test('PAID 주문에 운송장을 등록하면 SHIPPED가 되고 배송 1건이 고객 상세에 보인다', async () => {
    const orderNo = await order('PAID');
    const listed = await call('GET', `/admin/orders?orderNo=${orderNo}`, { cookie: admin.cookie });
    assert.equal(listed.status, 200);
    assert.equal(listed.headers.get('cache-control'), 'no-store');
    assert.deepEqual(listed.json.items.map((item: { orderNo: string }) => item.orderNo), [orderNo]);

    const response = await ship(orderNo, { carrier: 'CJ', trackingNumber: '1234-5678-9012' });
    assert.equal(response.status, 201, JSON.stringify(response.json));
    assert.equal(response.json.status, 'SHIPPED');
    assert.equal(response.json.shipment.trackingNumber, '123456789012', 'hyphens are removed');
    assert.deepEqual(await dbState(orderNo), {
      status: 'SHIPPED', shipments: [{ carrier: 'CJ', trackingNumber: '123456789012', shippedBy: admin.userId }],
    });

    const detail = await call('GET', `/orders/${orderNo}`, { cookie: customer.cookie });
    assert.equal(detail.status, 200);
    assert.equal(detail.json.order.status, 'SHIPPED');
    assert.equal(detail.json.order.shipment.carrier, 'CJ');
    assert.equal(detail.json.order.shipment.carrierName, 'CJ대한통운');
    assert.equal(detail.json.order.shipment.trackingNumber, '123456789012');
    assert.match(detail.json.order.shipment.shippedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

    const shippedList = await call('GET', `/admin/orders?status=SHIPPED&orderNo=${orderNo}`, { cookie: admin.cookie });
    assert.equal(shippedList.json.items[0].shipment.trackingNumber, '123456789012');
    assert.deepEqual((await call('GET', `/admin/orders?orderNo=${orderNo}`, { cookie: admin.cookie })).json.items, [], 'no longer PAID');
  });

  test('발송 전 고객 주문 상세의 shipment는 null이고, 다른 고객의 주문은 404다', async () => {
    const orderNo = await order('PAID');
    const mine = await call('GET', `/orders/${orderNo}`, { cookie: customer.cookie });
    assert.equal(mine.status, 200);
    assert.equal(mine.json.order.shipment, null);
    assert.equal((await call('GET', `/orders/${orderNo}`, { cookie: otherCustomer.cookie })).status, 404);
  });

  test('고객이 발송 API·목록을 부르면 403이고 아무것도 바뀌지 않는다', async () => {
    const orderNo = await order('PAID');
    assert.equal((await ship(orderNo, { carrier: 'CJ', trackingNumber: '123456789012' }, customer.cookie)).status, 403);
    assert.equal((await call('GET', '/admin/orders', { cookie: customer.cookie })).status, 403);
    assert.equal((await call('POST', `/admin/orders/${orderNo}/shipment`, { body: { carrier: 'CJ', trackingNumber: '123456789012' } })).status, 401);
    assert.deepEqual(await dbState(orderNo), { status: 'PAID', shipments: [] });
  });

  test('다른 Origin의 발송 요청은 거절된다', async () => {
    const orderNo = await order('PAID');
    const response = await call('POST', `/admin/orders/${orderNo}/shipment`, {
      cookie: admin.cookie, origin: 'https://evil.example', body: { carrier: 'CJ', trackingNumber: '123456789012' },
    });
    assert.equal(response.status, 403);
    assert.deepEqual(await dbState(orderNo), { status: 'PAID', shipments: [] });
  });

  test('미결제·만료 주문은 409 ORDER_NOT_SHIPPABLE, 없는 주문은 404', async () => {
    for (const status of ['PENDING_PAYMENT', 'EXPIRED'] as const) {
      const orderNo = await order(status);
      const response = await ship(orderNo, { carrier: 'HANJIN', trackingNumber: '123456789012' });
      assert.equal(response.status, 409, status);
      assert.equal(response.json.code, 'ORDER_NOT_SHIPPABLE');
      assert.deepEqual(await dbState(orderNo), { status, shipments: [] });
    }
    assert.equal((await ship('O20261208-0000000000', { carrier: 'CJ', trackingNumber: '123456789012' })).status, 404);
    assert.equal((await ship('not-an-order', { carrier: 'CJ', trackingNumber: '123456789012' })).status, 404);
  });

  test('입력 오류는 400이고 주문은 그대로다', async () => {
    const orderNo = await order('PAID');
    const invalid: unknown[] = [
      { carrier: 'DHL', trackingNumber: '123456789012' },
      { carrier: 'cj', trackingNumber: '123456789012' },
      { carrier: 'CJ', trackingNumber: '12345678' },
      { carrier: 'CJ', trackingNumber: '123456789012345' },
      { carrier: 'CJ', trackingNumber: '12345ABC9012' },
      { carrier: 'CJ', trackingNumber: 123456789012 },
      { carrier: 'CJ' },
      { carrier: 'CJ', trackingNumber: '123456789012', shippedBy: 1 },
      [],
    ];
    for (const body of invalid) {
      const response = await ship(orderNo, body);
      assert.equal(response.status, 400, JSON.stringify(body));
    }
    assert.equal((await call('GET', '/admin/orders?status=CANCELED', { cookie: admin.cookie })).status, 400);
    assert.equal((await call('GET', '/admin/orders?orderNo=%25', { cookie: admin.cookie })).status, 400);
    assert.deepEqual(await dbState(orderNo), { status: 'PAID', shipments: [] });
  });

  test('같은 주문에 서로 다른 운송장 8건을 동시에 보내면 1건만 성공하고 나머지는 409, 처음 저장된 운송장이 유지된다', async () => {
    const orderNo = await order('PAID');
    const numbers = Array.from({ length: 8 }, (_, index) => `55500000000${index}`);
    const responses = await Promise.all(numbers.map((trackingNumber) => ship(orderNo, { carrier: 'LOTTE', trackingNumber })));
    const succeeded = responses.filter((response) => response.status === 201);
    assert.equal(succeeded.length, 1, JSON.stringify(responses.map((response) => response.status)));
    assert.ok(responses.every((response) => response.status === 201 || (response.status === 409 && response.json.code === 'ALREADY_SHIPPED')));
    const winner = succeeded[0].json.shipment.trackingNumber;
    const state = await dbState(orderNo);
    assert.equal(state.status, 'SHIPPED');
    assert.deepEqual(state.shipments, [{ carrier: 'LOTTE', trackingNumber: winner, shippedBy: admin.userId }]);

    // 재제출도 409이며 먼저 저장된 운송장을 덮어쓰지 않습니다.
    const again = await ship(orderNo, { carrier: 'EPOST', trackingNumber: '999999999999' });
    assert.equal(again.status, 409);
    assert.equal(again.json.code, 'ALREADY_SHIPPED');
    assert.deepEqual((await dbState(orderNo)).shipments, [{ carrier: 'LOTTE', trackingNumber: winner, shippedBy: admin.userId }]);
    assert.equal((await call('GET', `/orders/${orderNo}`, { cookie: customer.cookie })).json.order.shipment.trackingNumber, winner);
  });

  test('주문 갱신이 실패하면 503이고 배송 행 저장도 되돌린다. 원인을 없애고 다시 보내면 성공한다', async () => {
    const orderNo = await order('PAID');
    const trigger = `shp_fail_${runId}`;
    // 트리거 생성 권한이 필요해 root로 연결합니다. 이 주문에만 반응하고 테스트 끝에 지웁니다.
    const root = await createConnection({
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT),
      user: 'root',
      password: process.env.DB_ROOT_PASSWORD,
      database: process.env.DB_NAME,
      allowPublicKeyRetrieval: true,
    });
    try {
      // 배송 행 INSERT 다음 단계인 주문 UPDATE를 실패시켜, 앞서 저장한 배송 행이 함께 되돌려지는지 확인합니다.
      await root.query(
        `CREATE TRIGGER ${trigger} BEFORE UPDATE ON orders FOR EACH ROW
         BEGIN IF OLD.order_no = ${root.escape(orderNo)} AND NEW.status = 'SHIPPED' THEN
           SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'injected order update failure'; END IF; END`,
      );
      const body = { carrier: 'LOGEN', trackingNumber: '777777777777' };
      const failed = await ship(orderNo, body);
      assert.equal(failed.status, 503);
      assert.equal(failed.json.outcome, 'not_shipped');
      assert.match(failed.json.message, /바뀌지 않았습니다/);
      assert.deepEqual(await dbState(orderNo), { status: 'PAID', shipments: [] });
      assert.equal((await call('GET', `/orders/${orderNo}`, { cookie: customer.cookie })).json.order.shipment, null);

      await root.query(`DROP TRIGGER ${trigger}`);
      const retried = await ship(orderNo, body);
      assert.equal(retried.status, 201, JSON.stringify(retried.json));
      assert.deepEqual(await dbState(orderNo), {
        status: 'SHIPPED', shipments: [{ carrier: 'LOGEN', trackingNumber: '777777777777', shippedBy: admin.userId }],
      });
    } finally {
      await root.query(`DROP TRIGGER IF EXISTS ${trigger}`);
      await root.end();
    }
  });

  test('COMMIT 직후 응답이 끊기면 503 unknown이고, 실제로는 발송되어 다시 보내도 409·최초 운송장이 유지된다', async () => {
    const orderNo = await order('PAID');
    const { Database } = await import('../src/database');
    const pool = app.get(Database).pool;
    const getConnection = pool.getConnection;
    let injected = 0;
    // 다음 발송 트랜잭션의 COMMIT을 실제로 실행한 뒤, 확인 응답을 받지 못한 것처럼 드라이버 오류를 던집니다(한 번만).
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
    let first;
    try {
      first = await ship(orderNo, { carrier: 'HANJIN', trackingNumber: '313131313131' });
    } finally {
      pool.getConnection = getConnection;
    }
    assert.equal(injected, 1, 'the COMMIT ran and its acknowledgement was dropped');
    assert.equal(first.status, 503);
    assert.equal(first.json.outcome, 'unknown');
    assert.doesNotMatch(first.json.message, /바뀌지 않았/);
    const committed = { status: 'SHIPPED', shipments: [{ carrier: 'HANJIN', trackingNumber: '313131313131', shippedBy: admin.userId }] };
    assert.deepEqual(await dbState(orderNo), committed);

    // 결과를 모른 채 다른 운송장으로 다시 보내도 덮어쓰지 않습니다.
    const again = await ship(orderNo, { carrier: 'CJ', trackingNumber: '424242424242' });
    assert.equal(again.status, 409);
    assert.equal(again.json.code, 'ALREADY_SHIPPED');
    assert.deepEqual(await dbState(orderNo), committed);
    const shippedList = await call('GET', `/admin/orders?status=SHIPPED&orderNo=${orderNo}`, { cookie: admin.cookie });
    assert.equal(shippedList.json.items[0].shipment.trackingNumber, '313131313131');
  });
});

describe('고객 주문 상세의 상태·발송 정보 일관성', () => {
  test('주문을 읽은 직후 발송이 커밋되어도 PAID와 운송장이 섞이지 않는다', async () => {
    const orderNo = await order('PAID');
    const { Database } = await import('../src/database');
    const pool = app.get(Database).pool;
    const getConnection = pool.getConnection;
    let injected = 0;
    // 고객 주문 조회에서 주문 행을 읽는 문장이 끝난 직후, 다른 연결로 발송을 커밋합니다(한 번만).
    // 주문과 배송 행을 서로 다른 문장으로 읽으면 두 번째 문장이 새 스냅샷에서 운송장을 보게 됩니다.
    pool.getConnection = async function (this: typeof pool) {
      const connection = await getConnection.call(this);
      const execute = connection.execute;
      connection.execute = async function (this: typeof connection, ...args: unknown[]) {
        const result = await (execute as (...a: unknown[]) => Promise<unknown>).apply(this, args);
        if (injected === 0 && typeof args[0] === 'string' && /order_no = \? AND (\w+\.)?user_id = \?/.test(args[0])) {
          injected += 1;
          await db.beginTransaction();
          const [[row]] = await db.execute<RowDataPacket[]>('SELECT id FROM orders WHERE order_no = ? FOR UPDATE', [orderNo]);
          await db.execute(
            'INSERT INTO shipments (order_id, carrier, tracking_number, shipped_by) VALUES (?, ?, ?, ?)',
            [row.id, 'EPOST', '868686868686', admin.userId],
          );
          await db.execute(`UPDATE orders SET status = 'SHIPPED' WHERE id = ?`, [row.id]);
          await db.commit();
        }
        return result;
      } as typeof connection.execute;
      return connection;
    } as typeof pool.getConnection;
    let during;
    try {
      during = await call('GET', `/orders/${orderNo}`, { cookie: customer.cookie });
    } finally {
      pool.getConnection = getConnection;
    }
    assert.equal(injected, 1, 'the shipment committed between the order read and the response');
    assert.equal(during.status, 200);
    assert.deepEqual(
      { status: during.json.order.status, shipment: during.json.order.shipment },
      { status: 'PAID', shipment: null },
      'one snapshot: the order as it was before the shipment',
    );

    const afterwards = await call('GET', `/orders/${orderNo}`, { cookie: customer.cookie });
    assert.equal(afterwards.json.order.status, 'SHIPPED');
    assert.equal(afterwards.json.order.shipment.trackingNumber, '868686868686');
  });
});
