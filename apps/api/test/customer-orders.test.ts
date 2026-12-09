/**
 * 고객 주문 API 통합 테스트.
 * 격리 DB(compose test 프로필의 tmpfs MySQL 8.4)에서 실제 HTTP 요청으로 주문 생성·조회, 고객 간 분리, 재전송, 재고 충돌을 확인합니다.
 * 이 파일의 앱만 주기 만료 작업을 짧은 간격(기본 한도 100건)으로 켜고, 만료 시각이 지난 주문이 자동으로 풀려 판매 가능 수량이
 * 돌아오는지, 계속 실패하는 주문이 한도를 채워도 뒤 주문이 처리되는지 봅니다.
 * 이 실행 전용 COR- 접두어 상품·계정만 쓰고 관측 수치는 t.diagnostic으로 남깁니다.
 */
import { strict as assert } from 'node:assert';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { after, before, describe, test, type TestContext } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { createConnection, Connection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';

process.env.DB_HOST = process.env.TEST_DB_HOST ?? 'test-db';
process.env.DB_PORT = process.env.TEST_DB_PORT ?? '3306';
process.env.DB_USER ??= 'commerceops';
process.env.DB_NAME ??= 'commerceops';
process.env.DB_ALLOW_PUBLIC_KEY_RETRIEVAL = '1';
process.env.APP_ORIGIN = 'http://localhost:3000';
const EXPIRY_INTERVAL_MS = 200;
process.env.RESERVATION_EXPIRY_INTERVAL_MS = String(EXPIRY_INTERVAL_MS);

const APP_ORIGIN = 'http://localhost:3000';
const runId = Date.now() % 1_000_000_000;
let skuSeq = 0;
const createdSkus: string[] = [];

let app: INestApplication;
let base: string;
let db: Connection;

type Account = { userId: number; cookie: string };

async function customer(ttl = 'INTERVAL 1 HOUR'): Promise<Account> {
  const [user] = await db.execute<ResultSetHeader>(
    `INSERT INTO users (provider, subject, role, last_login_at) VALUES ('test', ?, 'CUSTOMER', UTC_TIMESTAMP(3))`,
    [`COR-${runId}-${randomBytes(4).toString('hex')}`],
  );
  const token = randomBytes(32).toString('base64url');
  await db.execute(
    `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, UTC_TIMESTAMP(3) + ${ttl})`,
    [createHash('sha256').update(token).digest(), user.insertId],
  );
  return { userId: user.insertId, cookie: `co_session=${token}` };
}

async function product(stock: number, priceKrw = 1000, active = true) {
  const sku = `COR-${runId}-${++skuSeq}`;
  await db.execute(
    `INSERT INTO products (sku, name, description, price_krw, stock, active) VALUES (?, ?, '', ?, ?, ?)`,
    [sku, `주문 API 테스트 상품 ${skuSeq}`, priceKrw, stock, active],
  );
  createdSkus.push(sku);
  return sku;
}

interface Call {
  cookie?: string;
  origin?: string;
  key?: string;
  contentType?: string;
  body?: unknown;
}

async function call(method: string, path: string, options: Call = {}) {
  const headers: Record<string, string> = {};
  if (options.cookie) headers.cookie = options.cookie;
  if (options.origin) headers.origin = options.origin;
  if (options.key !== undefined) headers['idempotency-key'] = options.key;
  let body: string | undefined;
  if (options.body !== undefined) {
    headers['content-type'] = options.contentType ?? 'application/json';
    body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
  }
  const response = await fetch(`${base}/api/v1${path}`, { method, headers, body, redirect: 'manual' });
  const text = await response.text();
  return { status: response.status, cacheControl: response.headers.get('cache-control'), json: text ? JSON.parse(text) : undefined };
}

/** 테스트 전용 가짜 배송지입니다. 실제 주소·전화번호가 아닙니다. */
const TEST_SHIPPING = { recipientName: '테스트 수령인', phone: '010-0000-0000', postalCode: '00000', address1: '테스트시 테스트로 1', address2: '101동' };
const placeOrder = (who: Account, key: string, items: unknown, options: Call = {}, shipping: unknown = TEST_SHIPPING) =>
  call('POST', '/orders', { cookie: who.cookie, origin: APP_ORIGIN, key, body: { items, shipping }, ...options });
const getOrder = (who: Account | undefined, orderNo: string) => call('GET', `/orders/${orderNo}`, { cookie: who?.cookie });
const catalogStock = async (sku: string) => (await call('GET', `/products/${sku}`)).json.stock as number;

async function stockRow(sku: string) {
  const [[row]] = await db.execute<RowDataPacket[]>(
    `SELECT p.stock, p.reserved, (SELECT COUNT(*) FROM inventory_reservations r WHERE r.product_id = p.id) AS reservations
     FROM products p WHERE p.sku = ?`, [sku],
  );
  return { stock: Number(row.stock), reserved: Number(row.reserved), reservations: Number(row.reservations) };
}

async function orderCount(userId: number) {
  const [[row]] = await db.execute<RowDataPacket[]>('SELECT COUNT(*) AS n FROM orders WHERE user_id = ?', [userId]);
  return Number(row.n);
}

/** 조건이 맞을 때까지 짧게 반복 확인합니다. 제한 시간을 넘기면 마지막 값과 함께 실패합니다. */
async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = 5000): Promise<{ value: T; ms: number }> {
  const started = Date.now();
  for (;;) {
    const value = await read();
    if (done(value)) return { value, ms: Date.now() - started };
    if (Date.now() - started > timeoutMs) assert.fail(`timed out after ${timeoutMs}ms: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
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
});

after(async () => {
  if (createdSkus.length > 0) await db?.query('UPDATE products SET active = FALSE WHERE sku IN (?)', [createdSkus]);
  await db?.end();
  await app?.close();
});

describe('주문 요청 거절', () => {
  test('세션이 없거나 만료되면 생성·조회 모두 401이고 주문을 만들지 않는다', async () => {
    const sku = await product(5);
    const expired = await customer('INTERVAL -1 SECOND');
    for (const cookie of [undefined, expired.cookie, `co_session=${randomBytes(32).toString('base64url')}`]) {
      const created = await call('POST', '/orders', { cookie, origin: APP_ORIGIN, key: randomUUID(), body: { items: [{ sku, quantity: 1 }] } });
      const read = await call('GET', '/orders/O20261208-0123456789', { cookie });
      assert.deepEqual([created.status, created.cacheControl, read.status, read.cacheControl], [401, 'no-store', 401, 'no-store']);
    }
    assert.equal(await orderCount(expired.userId), 0);
    assert.deepEqual(await stockRow(sku), { stock: 5, reserved: 0, reservations: 0 });
  });

  test('다른 Origin 403, JSON이 아닌 본문 415, 요청 키 누락·형식 오류와 가격·고객 등 허용되지 않은 항목은 400이다', async () => {
    const sku = await product(5);
    const buyer = await customer();
    const other = await customer();
    const line = { sku, quantity: 1 };
    assert.equal((await placeOrder(buyer, randomUUID(), [line], { origin: 'https://evil.example' })).status, 403);
    assert.equal((await placeOrder(buyer, randomUUID(), [line], { body: 'items=1', contentType: 'application/x-www-form-urlencoded' })).status, 415);
    assert.equal((await placeOrder(buyer, randomUUID(), [line], { body: JSON.stringify({ items: [line] }), contentType: 'text/plain' })).status, 415);
    const rejected = [
      await call('POST', '/orders', { cookie: buyer.cookie, origin: APP_ORIGIN, body: { items: [line] } }),
      await placeOrder(buyer, 'not-a-uuid', [line]),
      await placeOrder(buyer, randomUUID().toUpperCase(), [line]),
      await placeOrder(buyer, randomUUID(), [{ ...line, priceKrw: 1 }]),
      await placeOrder(buyer, randomUUID(), [line], { body: { items: [line], userId: other.userId } }),
      await placeOrder(buyer, randomUUID(), [line], { body: { items: [line], totalKrw: 1 } }),
      await placeOrder(buyer, randomUUID(), []),
      await placeOrder(buyer, randomUUID(), [{ sku, quantity: 0 }]),
      await placeOrder(buyer, randomUUID(), [line, line]),
      await placeOrder(buyer, randomUUID(), ['x']),
      await placeOrder(buyer, randomUUID(), [line], { body: [line] }),
    ];
    assert.deepEqual(rejected.map((response) => response.status), rejected.map(() => 400));
    assert.ok(rejected.every((response) => response.cacheControl === 'no-store'));
    assert.deepEqual([await orderCount(buyer.userId), await orderCount(other.userId)], [0, 0]);
    assert.deepEqual(await stockRow(sku), { stock: 5, reserved: 0, reservations: 0 });
  });

  test('비공개·없는 상품은 404이고 예약하지 않는다', async () => {
    const hidden = await product(5, 1000, false);
    const buyer = await customer();
    assert.equal((await placeOrder(buyer, randomUUID(), [{ sku: hidden, quantity: 1 }])).status, 404);
    assert.equal((await placeOrder(buyer, randomUUID(), [{ sku: `COR-${runId}-MISSING`, quantity: 1 }])).status, 404);
    assert.equal(await orderCount(buyer.userId), 0);
    assert.deepEqual(await stockRow(hidden), { stock: 5, reserved: 0, reservations: 0 });
  });
});

describe('주문 생성과 조회', () => {
  test('새 주문은 201, 가격은 서버의 상품 단가로 계산하고 본인은 조회할 수 있다', async (t: TestContext) => {
    const mug = await product(10, 12000);
    const cup = await product(10, 3500);
    const buyer = await customer();
    const created = await placeOrder(buyer, randomUUID(), [{ sku: mug, quantity: 2 }, { sku: cup, quantity: 3 }]);
    t.diagnostic(`created ${created.status} ${JSON.stringify(created.json)}`);
    assert.equal(created.status, 201);
    assert.equal(created.cacheControl, 'no-store');
    assert.equal(created.json.replayed, false);
    const { order } = created.json;
    assert.match(order.orderNo, /^O\d{8}-[0-9A-F]{10}$/);
    assert.equal(order.status, 'PENDING_PAYMENT');
    assert.equal(order.totalKrw, 2 * 12000 + 3 * 3500);
    assert.deepEqual(order.items.map((item: { sku: string; unitPriceKrw: number; quantity: number }) => [item.sku, item.unitPriceKrw, item.quantity]),
      [[mug, 12000, 2], [cup, 3500, 3]].sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
    assert.deepEqual([await stockRow(mug), await stockRow(cup)], [
      { stock: 10, reserved: 2, reservations: 1 }, { stock: 10, reserved: 3, reservations: 1 },
    ]);

    const read = await getOrder(buyer, order.orderNo);
    assert.equal(read.status, 200);
    assert.equal(read.cacheControl, 'no-store');
    assert.deepEqual(read.json, { order });
  });

  test('다른 고객의 주문, 없는 주문, 형식이 틀린 주문번호는 모두 404이고 응답으로 구분되지 않는다', async () => {
    const sku = await product(5);
    const owner = await customer();
    const stranger = await customer();
    const { orderNo } = (await placeOrder(owner, randomUUID(), [{ sku, quantity: 1 }])).json.order;
    const responses = [
      await getOrder(stranger, orderNo),
      await getOrder(stranger, 'O20261208-0123456789'),
      await getOrder(stranger, orderNo.toLowerCase()),
      await getOrder(stranger, 'not-an-order'),
    ];
    assert.deepEqual(responses.map((response) => response.status), [404, 404, 404, 404]);
    assert.ok(responses.every((response) => response.cacheControl === 'no-store'));
    assert.deepEqual(responses[0].json, responses[1].json, 'stranger cannot tell an existing order from a missing one');
    assert.equal((await getOrder(owner, orderNo)).status, 200);
  });

  test('같은 키·같은 내용 재전송은 200으로 기존 주문을 돌려주고, 재고를 다 쓴 뒤에도 재고 충돌이 아니다', async (t: TestContext) => {
    const sku = await product(1, 5000);
    const buyer = await customer();
    const key = randomUUID();
    const first = await placeOrder(buyer, key, [{ sku, quantity: 1 }]);
    const again = await placeOrder(buyer, key, [{ sku, quantity: 1 }]);
    t.diagnostic(`first ${first.status} again ${again.status} replayed ${again.json.replayed} state ${JSON.stringify(await stockRow(sku))}`);
    assert.equal(first.status, 201);
    assert.equal(again.status, 200);
    assert.equal(again.cacheControl, 'no-store');
    assert.deepEqual(again.json, { order: first.json.order, replayed: true });
    assert.equal(await orderCount(buyer.userId), 1);
    assert.deepEqual(await stockRow(sku), { stock: 1, reserved: 1, reservations: 1 });
  });

  test('같은 키의 다른 내용과 재고 부족은 code가 다른 409이고 아무것도 바꾸지 않는다', async (t: TestContext) => {
    const sku = await product(2);
    const buyer = await customer();
    const rival = await customer();
    const key = randomUUID();
    assert.equal((await placeOrder(buyer, key, [{ sku, quantity: 1 }])).status, 201);
    const reused = await placeOrder(buyer, key, [{ sku, quantity: 2 }]);
    const short = await placeOrder(rival, randomUUID(), [{ sku, quantity: 2 }]);
    t.diagnostic(`reused ${reused.status} ${reused.json.code} short ${short.status} ${JSON.stringify(short.json)}`);
    assert.deepEqual([reused.status, reused.json.code, reused.cacheControl], [409, 'IDEMPOTENCY_KEY_REUSED', 'no-store']);
    assert.deepEqual([short.status, short.json.code, short.cacheControl], [409, 'STOCK_CONFLICT', 'no-store']);
    assert.deepEqual(short.json.items, [{ sku, requested: 2, available: 1 }]);
    assert.deepEqual([await orderCount(buyer.userId), await orderCount(rival.userId)], [1, 0]);
    assert.deepEqual(await stockRow(sku), { stock: 2, reserved: 1, reservations: 1 });
    // 요청 키는 고객별입니다. 다른 고객은 같은 키를 써도 자기 주문으로 처리됩니다.
    const sameKeyOtherCustomer = await placeOrder(rival, key, [{ sku, quantity: 1 }]);
    assert.equal(sameKeyOtherCustomer.status, 201);
    assert.deepEqual(await stockRow(sku), { stock: 2, reserved: 2, reservations: 2 });
  });
});

describe('자동 만료', () => {
  test('만료 시각이 지난 미결제 주문은 주기 작업이 풀고, 판매 가능 수량이 돌아온다', async (t: TestContext) => {
    const sku = await product(3);
    const buyer = await customer();
    const shopper = await customer();
    const created = await placeOrder(buyer, randomUUID(), [{ sku, quantity: 3 }]);
    assert.equal(created.status, 201);
    const { orderNo } = created.json.order;
    assert.equal(await catalogStock(sku), 0);
    const blocked = await call('PUT', `/cart/items/${sku}`, { cookie: shopper.cookie, origin: APP_ORIGIN, body: { quantity: 1 } });
    assert.equal(blocked.status, 409);

    // 만료 시각 전에는 주기 작업이 몇 번 돌아도 그대로입니다.
    await new Promise((resolve) => setTimeout(resolve, EXPIRY_INTERVAL_MS * 3));
    assert.equal((await getOrder(buyer, orderNo)).json.order.status, 'PENDING_PAYMENT');
    assert.deepEqual(await stockRow(sku), { stock: 3, reserved: 3, reservations: 1 });

    await db.execute(
      `UPDATE inventory_reservations r JOIN orders o ON o.id = r.order_id
       SET r.expires_at = UTC_TIMESTAMP(3) - INTERVAL 1 SECOND WHERE o.order_no = ?`, [orderNo],
    );
    const { value: status, ms } = await waitFor(async () => (await getOrder(buyer, orderNo)).json.order.status, (value) => value === 'EXPIRED');
    const released = await stockRow(sku);
    const catalog = await catalogStock(sku);
    const cart = await call('PUT', `/cart/items/${sku}`, { cookie: shopper.cookie, origin: APP_ORIGIN, body: { quantity: 3 } });
    t.diagnostic(`status ${status} after ${ms}ms state ${JSON.stringify(released)} catalog ${catalog} cart put3 ${cart.status}`);
    assert.deepEqual(released, { stock: 3, reserved: 0, reservations: 0 });
    assert.equal(catalog, 3);
    assert.equal(cart.status, 200);
    // 풀린 수량으로 다른 고객이 다시 주문할 수 있습니다.
    assert.equal((await placeOrder(shopper, randomUUID(), [{ sku, quantity: 3 }])).status, 201);
  });

  test('계속 실패하는 주문 100건이 한도를 채워도 뒤의 정상 주문은 자동 만료되고, 원인을 없애면 실패 주문도 다시 처리된다', async (t: TestContext) => {
    const poisonSku = await product(100);
    const healthySku = await product(1);
    const poisonBuyer = await customer();
    const healthyBuyer = await customer();
    // 실패 주문 100건을 먼저 만들어 정상 주문보다 작은 ID(먼저 고르는 쪽)를 갖게 합니다.
    const poisoned: string[] = [];
    for (let i = 0; i < 100; i += 1) {
      const created = await placeOrder(poisonBuyer, randomUUID(), [{ sku: poisonSku, quantity: 1 }]);
      assert.equal(created.status, 201);
      poisoned.push(created.json.order.orderNo);
    }
    const healthy = (await placeOrder(healthyBuyer, randomUUID(), [{ sku: healthySku, quantity: 1 }])).json.order.orderNo;
    assert.equal(await catalogStock(healthySku), 0);

    const trigger = `cor_poison_${runId}`;
    const root = await createConnection({
      host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: 'root', password: process.env.DB_ROOT_PASSWORD,
      database: process.env.DB_NAME, allowPublicKeyRetrieval: true,
    });
    const statuses = async (userId: number) => {
      const [rows] = await db.execute<RowDataPacket[]>('SELECT status, COUNT(*) AS n FROM orders WHERE user_id = ? GROUP BY status', [userId]);
      return Object.fromEntries(rows.map((row) => [row.status, Number(row.n)]));
    };
    try {
      // 트리거 생성 권한이 필요해 root로 연결합니다. 이 고객의 주문만 예약 해제(DELETE)에서 실패합니다.
      await root.query(`CREATE TRIGGER ${trigger} BEFORE DELETE ON inventory_reservations FOR EACH ROW
        BEGIN IF (SELECT user_id FROM orders WHERE id = OLD.order_id) = ${poisonBuyer.userId}
        THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'injected persistent failure'; END IF; END`);
      await db.execute(
        `UPDATE inventory_reservations r JOIN orders o ON o.id = r.order_id
         SET r.expires_at = UTC_TIMESTAMP(3) - INTERVAL 1 SECOND WHERE o.user_id IN (?, ?)`, [poisonBuyer.userId, healthyBuyer.userId],
      );
      // 정상 주문(101번째)이 주기 작업만으로 만료되고 판매 가능 수량이 돌아옵니다. 실패 주문은 실패 상태를 유지합니다.
      const { ms } = await waitFor(async () => (await getOrder(healthyBuyer, healthy)).json.order.status, (value) => value === 'EXPIRED');
      const whileFailing = { poisoned: await statuses(poisonBuyer.userId), stock: await stockRow(poisonSku), catalog: await catalogStock(healthySku) };
      t.diagnostic(`healthy EXPIRED after ${ms}ms while failing ${JSON.stringify(whileFailing)}`);
      assert.deepEqual(whileFailing.poisoned, { PENDING_PAYMENT: 100 });
      assert.deepEqual(whileFailing.stock, { stock: 100, reserved: 100, reservations: 100 });
      assert.equal(whileFailing.catalog, 1);
      assert.deepEqual(await stockRow(healthySku), { stock: 1, reserved: 0, reservations: 0 });

      // 원인을 없애면 다음 실행들에서 앞서 실패한 주문도 모두 풀립니다.
      await root.query(`DROP TRIGGER ${trigger}`);
      const retried = await waitFor(() => statuses(poisonBuyer.userId), (value) => value.EXPIRED === 100);
      t.diagnostic(`poisoned all EXPIRED after ${retried.ms}ms state ${JSON.stringify(await stockRow(poisonSku))}`);
      assert.deepEqual(await stockRow(poisonSku), { stock: 100, reserved: 0, reservations: 0 });
      assert.equal(await catalogStock(poisonSku), 100);
      assert.equal((await getOrder(poisonBuyer, poisoned[0])).json.order.status, 'EXPIRED');
    } finally {
      await root.query(`DROP TRIGGER IF EXISTS ${trigger}`);
      await root.end();
    }
  });
});

describe('배송지와 배송비', () => {
  /** SHIPPING_FEE_KRW=3000으로 띄운 두 번째 앱. 같은 DB를 쓰며, 설정이 다른 서버에서 만든 주문의 금액이 유지되는지 봅니다. */
  let paidApp: INestApplication;
  let paidBase: string;

  before(async () => {
    const previous = process.env.SHIPPING_FEE_KRW;
    process.env.SHIPPING_FEE_KRW = '3000';
    try {
      const { createApp } = await import('../src/app');
      paidApp = await createApp();
      paidApp.useLogger(['error']);
      await paidApp.listen(0, '127.0.0.1');
      paidBase = (await paidApp.getUrl()).replace('[::1]', '127.0.0.1');
    } finally {
      if (previous === undefined) delete process.env.SHIPPING_FEE_KRW;
      else process.env.SHIPPING_FEE_KRW = previous;
    }
  });
  after(async () => { await paidApp?.close(); });

  async function placePaid(who: Account, key: string, items: unknown, shipping: unknown = TEST_SHIPPING) {
    const response = await fetch(`${paidBase}/api/v1/orders`, {
      method: 'POST',
      headers: { cookie: who.cookie, origin: APP_ORIGIN, 'idempotency-key': key, 'content-type': 'application/json' },
      body: JSON.stringify({ items, shipping }),
    });
    return { status: response.status, json: await response.json() };
  }

  test('배송비 설정: 비우면 0원, 0~1,000,000 정수만 허용하고 나머지는 시작 오류', async () => {
    const { shippingFeeKrw } = await import('../src/shipping');
    assert.deepEqual([shippingFeeKrw(undefined), shippingFeeKrw(''), shippingFeeKrw('0'), shippingFeeKrw('3000'), shippingFeeKrw('1000000')], [0, 0, 0, 3000, 1_000_000]);
    for (const bad of ['-1', '1.5', 'abc', '1e3', '1000001']) assert.throws(() => shippingFeeKrw(bad), /SHIPPING_FEE_KRW/);
  });

  test('배송지가 없거나 형식이 틀리면 400이고, 오류 메시지에 입력값이 없으며 주문을 만들지 않는다', async () => {
    const sku = await product(5);
    const buyer = await customer();
    const line = { sku, quantity: 1 };
    assert.equal((await placeOrder(buyer, randomUUID(), [line], { body: { items: [line] } })).status, 400, 'shipping omitted');
    const bad = [
      null,
      { ...TEST_SHIPPING, phone: '12345' },
      { ...TEST_SHIPPING, postalCode: '1234' },
      { ...TEST_SHIPPING, recipientName: '   ' },
      { ...TEST_SHIPPING, address1: 'x'.repeat(201) },
      { ...TEST_SHIPPING, address2: '줄\n바꿈' },
      { ...TEST_SHIPPING, memo: '문 앞' },
      'not-an-object',
    ];
    for (const shipping of bad) {
      const response = await placeOrder(buyer, randomUUID(), [line], {}, shipping);
      assert.equal(response.status, 400, JSON.stringify(response.json));
      assert.ok(!JSON.stringify(response.json).includes('12345') && !JSON.stringify(response.json).includes('xxxx'), 'input values are not echoed');
    }
    assert.equal(await orderCount(buyer.userId), 0);
    assert.deepEqual(await stockRow(sku), { stock: 5, reserved: 0, reservations: 0 });
  });

  test('배송비 0원 설정: 합계 = 상품 소계, 배송지는 정규화해 저장하고 본인 상세에서 같은 값을 본다', async (t: TestContext) => {
    const sku = await product(5, 12000);
    const buyer = await customer();
    const created = await placeOrder(buyer, randomUUID(), [{ sku, quantity: 2 }], {},
      { recipientName: '  테스트   수령인 ', phone: '010 0000 0000', postalCode: '00000', address1: '테스트시  테스트로 1', address2: ' 101동 ' });
    assert.equal(created.status, 201);
    const { order } = created.json;
    t.diagnostic(`fee 0: subtotal ${order.subtotalKrw} fee ${order.shippingFeeKrw} total ${order.totalKrw}`);
    assert.deepEqual([order.subtotalKrw, order.shippingFeeKrw, order.totalKrw], [24000, 0, 24000]);
    assert.deepEqual(order.shipping, { recipientName: '테스트 수령인', phone: '01000000000', postalCode: '00000', address1: '테스트시 테스트로 1', address2: '101동' });
    assert.deepEqual((await getOrder(buyer, order.orderNo)).json.order, order);
  });

  test('유료 배송비 설정: 합계 = 소계 + 배송비이고, 설정이 다른 서버로 같은 키를 다시 보내도 저장된 배송지·금액이 유지된다', async (t: TestContext) => {
    const sku = await product(5, 3500);
    const buyer = await customer();
    const key = randomUUID();
    const created = await placePaid(buyer, key, [{ sku, quantity: 3 }]);
    assert.equal(created.status, 201);
    t.diagnostic(`fee 3000: subtotal ${created.json.order.subtotalKrw} fee ${created.json.order.shippingFeeKrw} total ${created.json.order.totalKrw}`);
    assert.deepEqual([created.json.order.subtotalKrw, created.json.order.shippingFeeKrw, created.json.order.totalKrw], [10500, 3000, 13500]);
    const replayed = await placeOrder(buyer, key, [{ sku, quantity: 3 }], {}, { ...TEST_SHIPPING, phone: '01000000000', address1: ' 테스트시 테스트로 1 ' });
    t.diagnostic(`replay on the 0-fee server: ${replayed.status} total ${replayed.json.order?.totalKrw}`);
    assert.equal(replayed.status, 200);
    assert.deepEqual(replayed.json.order, created.json.order);
    assert.equal(await orderCount(buyer.userId), 1);
    assert.deepEqual(await stockRow(sku), { stock: 5, reserved: 3, reservations: 1 });
  });

  test('같은 키로 배송지만 바꾸면 SHIPPING_ADDRESS_CHANGED 409와 기존 주문번호이고, 주문·예약을 더 만들지 않는다', async (t: TestContext) => {
    const sku = await product(5);
    const buyer = await customer();
    const key = randomUUID();
    const created = await placeOrder(buyer, key, [{ sku, quantity: 1 }]);
    assert.equal(created.status, 201);
    const changed = await placeOrder(buyer, key, [{ sku, quantity: 1 }], {}, { ...TEST_SHIPPING, address2: '202동' });
    const reused = await placeOrder(buyer, key, [{ sku, quantity: 2 }], {}, { ...TEST_SHIPPING, address2: '202동' });
    t.diagnostic(`changed address ${changed.status} ${changed.json.code}; changed lines ${reused.status} ${reused.json.code}`);
    assert.deepEqual([changed.status, changed.json.code, changed.json.orderNo], [409, 'SHIPPING_ADDRESS_CHANGED', created.json.order.orderNo]);
    assert.ok(!JSON.stringify(changed.json).includes('202동'), 'the new address is not echoed');
    assert.deepEqual([reused.status, reused.json.code], [409, 'IDEMPOTENCY_KEY_REUSED']);
    assert.equal(await orderCount(buyer.userId), 1);
    assert.deepEqual(await stockRow(sku), { stock: 5, reserved: 1, reservations: 1 });
    assert.equal((await getOrder(buyer, created.json.order.orderNo)).json.order.shipping.address2, '101동');
  });

  test('이전 버전 API의 주문 INSERT가 007 뒤에도 성공하고, 새 버전은 배송지 없음·배송비 0원·소계 = 합계로 조회한다', async () => {
    const sku = await product(5, 2000);
    const buyer = await customer();
    const key = randomUUID();
    const [[productRow]] = await db.execute<RowDataPacket[]>('SELECT id FROM products WHERE sku = ?', [sku]);
    // 이전 main(e8374a6)의 OrderService.place와 같은 열 목록입니다.
    const [inserted] = await db.execute<ResultSetHeader>(
      `INSERT INTO orders (order_no, user_id, idempotency_key, request_hash, total_krw) VALUES (?, ?, ?, ?, 4000)`,
      [`O20261201-${randomBytes(5).toString('hex').toUpperCase()}`, buyer.userId, key,
        createHash('sha256').update(JSON.stringify([{ sku, quantity: 2 }])).digest()],
    );
    await db.execute(`INSERT INTO order_items (order_id, product_id, sku, name, unit_price_krw, quantity) VALUES (?, ?, ?, '이전 주문 상품', 2000, 2)`,
      [inserted.insertId, productRow.id, sku]);
    const [[legacy]] = await db.execute<RowDataPacket[]>('SELECT order_no FROM orders WHERE id = ?', [inserted.insertId]);
    const read = await getOrder(buyer, legacy.order_no);
    assert.deepEqual([read.status, read.json.order.totalKrw, read.json.order.subtotalKrw, read.json.order.shippingFeeKrw, read.json.order.shipping],
      [200, 4000, 4000, 0, null]);
    const replayed = await placeOrder(buyer, key, [{ sku, quantity: 2 }]);
    assert.deepEqual([replayed.status, replayed.json.order.orderNo, replayed.json.order.totalKrw], [200, legacy.order_no, 4000]);
    assert.equal(await orderCount(buyer.userId), 1);
    // 소계가 없는 주문에 배송비를 붙이거나, 합계가 소계 + 배송비와 다르면 DB가 거절합니다.
    await assert.rejects(db.execute('UPDATE orders SET shipping_fee_krw = 3000 WHERE id = ?', [inserted.insertId]), /orders_amount_parts/);
    await assert.rejects(db.execute('UPDATE orders SET subtotal_krw = 3000 WHERE id = ?', [inserted.insertId]), /orders_amount_parts/);
  });
});

describe('내 주문 목록과 주문 후 장바구니 정리', () => {
  const getCart = (who: Account) => call('GET', '/cart', { cookie: who.cookie });
  const putCart = (who: Account, sku: string, quantity: number) =>
    call('PUT', `/cart/items/${sku}`, { cookie: who.cookie, origin: APP_ORIGIN, body: { quantity } });
  const list = (who?: Account, query = '') => call('GET', `/orders${query}`, { cookie: who?.cookie });

  test('본인 주문만 최신순으로 페이지를 나누고 배송지와 내부 식별자를 제외한다', async () => {
    const buyer = await customer();
    const other = await customer();
    const sku = await product(30);
    const numbers: string[] = [];
    assert.deepEqual((await list(buyer)).json, { page: 1, hasNext: false, orders: [] });
    for (let i = 0; i < 21; i++) {
      const result = await placeOrder(buyer, randomUUID(), [{ sku, quantity: 1 }]);
      assert.equal(result.status, 201);
      numbers.push(result.json.order.orderNo);
    }
    const otherOrder = await placeOrder(other, randomUUID(), [{ sku, quantity: 1 }]);
    assert.equal(otherOrder.status, 201);
    const first = await list(buyer);
    assert.deepEqual([first.status, first.cacheControl, first.json.page, first.json.hasNext], [200, 'no-store', 1, true]);
    assert.deepEqual(first.json.orders.map((order: { orderNo: string }) => order.orderNo), numbers.slice(1).reverse());
    assert.deepEqual(Object.keys(first.json.orders[0]).sort(), ['createdAt', 'orderNo', 'status', 'totalKrw']);
    assert.equal(Number.isFinite(Date.parse(first.json.orders[0].createdAt)), true);
    const second = await list(buyer, '?page=2');
    assert.deepEqual([second.json.page, second.json.hasNext, second.json.orders[0].orderNo], [2, false, numbers[0]]);
    assert.deepEqual((await list(other)).json.orders.map((order: { orderNo: string }) => order.orderNo), [otherOrder.json.order.orderNo]);
    assert.deepEqual([(await list()).status, (await list(buyer, '?page=0')).status, (await list(buyer, '?page=1&page=2')).status], [401, 400, 400]);
  });

  test('주문한 행만 정리하고 같은 키를 다시 보내도 다시 담은 행과 타인의 장바구니는 보존한다', async () => {
    const buyer = await customer();
    const other = await customer();
    const ordered = await product(10);
    const remaining = await product(10);
    const put = await putCart(buyer, ordered, 2);
    const { version: cartVersion } = put.json.items[0];
    assert.equal(put.status, 200);
    await putCart(buyer, remaining, 1);
    await putCart(other, ordered, 2);

    const key = randomUUID();
    const lines = [{ sku: ordered, quantity: 2, cartVersion }];
    const created = await placeOrder(buyer, key, lines);
    assert.equal(created.status, 201);
    assert.deepEqual((await getCart(buyer)).json.items.map((item: { sku: string }) => item.sku), [remaining]);

    const readded = await putCart(buyer, ordered, 2);
    const freshVersion = readded.json.items.find((item: { sku: string }) => item.sku === ordered).version;
    assert.notEqual(freshVersion, cartVersion);
    const replay = await placeOrder(buyer, key, [{ ...lines[0], cartVersion: freshVersion }]);
    assert.deepEqual([replay.status, replay.json.order.orderNo], [200, created.json.order.orderNo]);
    assert.equal((await getCart(buyer)).json.items.length, 2);
    assert.equal((await getCart(other)).json.items.length, 1);
    assert.deepEqual(await stockRow(ordered), { stock: 10, reserved: 2, reservations: 1 });
  });

  test('수량을 바꿨다 되돌린 행과 저장이 실패한 주문의 장바구니를 보존한다', async () => {
    const buyer = await customer();
    const sku = await product(10);
    const original = await putCart(buyer, sku, 2);
    await putCart(buyer, sku, 3);
    const changed = await putCart(buyer, sku, 2);
    const originalVersion = original.json.items[0].version;
    const changedVersion = changed.json.items[0].version;
    assert.notEqual(originalVersion, changedVersion);
    const saved = await placeOrder(buyer, randomUUID(), [{ sku, quantity: 2, cartVersion: originalVersion }]);
    assert.equal(saved.status, 201);
    assert.equal((await getCart(buyer)).json.items[0].version, changedVersion);

    await db.execute('UPDATE products SET stock = 2 WHERE sku = ?', [sku]);
    const failed = await placeOrder(buyer, randomUUID(), [{ sku, quantity: 2, cartVersion: changedVersion }]);
    assert.equal(failed.status, 409);
    assert.equal((await getCart(buyer)).json.items[0].version, changedVersion);
    assert.equal(await orderCount(buyer.userId), 1);
  });
});
