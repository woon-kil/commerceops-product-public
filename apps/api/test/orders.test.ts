/**
 * 주문·재고 예약 POC 통합 테스트.
 * 격리 DB(compose test 프로필의 tmpfs MySQL 8.4)에서 OrderService를 직접 호출합니다(HTTP 주문 API는 customer-orders.test.ts).
 * 동시 요청이 실제로 겹치도록 서비스에는 연결 20개짜리 전용 풀을 줍니다. 관리자 재고 조정은 기존 HTTP API로 보냅니다.
 * 이 실행 전용 ORD- 접두어 상품·계정만 쓰고, 관측 수치는 t.diagnostic으로 남깁니다.
 */
import { strict as assert } from 'node:assert';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { after, before, describe, test, type TestContext } from 'node:test';
import { HttpException, type INestApplication } from '@nestjs/common';
import { createConnection, createPool, Connection, Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { Database } from '../src/database';
import { MAX_ORDER_LINES, MAX_ORDER_QUANTITY, OrderService, parseKrw, type OrderLine } from '../src/orders';
import type { ShippingFeeConfig } from '../src/shipping';

/** 테스트 전용 가짜 배송지입니다. 실제 주소·전화번호가 아닙니다. */
const TEST_SHIPPING = { recipientName: '테스트 수령인', phone: '010-0000-0000', postalCode: '00000', address1: '테스트시 테스트로 1', address2: '' };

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
const createdSkus: string[] = [];

let app: INestApplication;
let base: string;
let db: Connection;
let pool: Pool;
let orders: OrderService;
let adminCookie: string;

const connectionOptions = () => ({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  allowPublicKeyRetrieval: true,
});

async function createUser(role: 'ADMIN' | 'CUSTOMER' = 'CUSTOMER') {
  const [user] = await db.execute<ResultSetHeader>(
    `INSERT INTO users (provider, subject, role, last_login_at) VALUES ('test', ?, ?, UTC_TIMESTAMP(3))`,
    [`ORD-${role}-${runId}-${randomBytes(4).toString('hex')}`, role],
  );
  return user.insertId;
}

const customers = (count: number) => Promise.all(Array.from({ length: count }, () => createUser()));

/** 공개 상품 하나를 주어진 재고로 직접 만듭니다. 나중에 만든 상품일수록 ID가 큽니다. */
async function product(stock: number, priceKrw = 1000) {
  const sku = `ORD-${runId}-${++skuSeq}`;
  await db.execute(
    `INSERT INTO products (sku, name, description, price_krw, stock, active) VALUES (?, ?, '', ?, ?, TRUE)`,
    [sku, `주문 테스트 상품 ${skuSeq}`, priceKrw, stock],
  );
  createdSkus.push(sku);
  return sku;
}

type Outcome = { status: number; code?: string; orderNo?: string; detail?: unknown };

/** 서비스 결과를 HTTP 상태처럼 정리합니다. 새 주문 201, 재전송 200, 그 외는 예외의 상태와 code입니다. */
async function place(userId: number, key: string, items: OrderLine[], service = orders): Promise<Outcome> {
  try {
    const { order, replayed } = await service.place(userId, key, items, TEST_SHIPPING);
    return { status: replayed ? 200 : 201, orderNo: order.orderNo, detail: order };
  } catch (error: unknown) {
    if (!(error instanceof HttpException)) throw error;
    const body = error.getResponse() as { code?: string; items?: unknown };
    return { status: error.getStatus(), code: body.code, detail: body.items };
  }
}

const tally = (outcomes: Outcome[]) => outcomes.reduce<Record<string, number>>((counts, { status, code }) => {
  const label = code ? `${status} ${code}` : String(status);
  counts[label] = (counts[label] ?? 0) + 1;
  return counts;
}, {});

async function adjust(sku: string, delta: number) {
  const response = await fetch(`${base}/api/v1/admin/products/${sku}/stock-adjustments`, {
    method: 'POST',
    headers: { cookie: adminCookie, origin: APP_ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ requestId: randomUUID(), delta, reason: `주문 POC 경합 ${runId}` }),
  });
  await response.text();
  return response.status;
}

/** 상품별 재고·예약 합계와 이 상품들에 연결된 주문·품목·예약 행 수를 DB에서 직접 읽습니다. */
async function snapshot(skus: string[], userIds: number[] = []) {
  const products: Record<string, { stock: number; reserved: number; reservations: number; reservedRows: number; items: number }> = {};
  for (const sku of skus) {
    const [[row]] = await db.execute<RowDataPacket[]>(
      `SELECT p.stock, p.reserved,
              (SELECT COUNT(*) FROM inventory_reservations r WHERE r.product_id = p.id) AS reservations,
              (SELECT COALESCE(SUM(r.quantity), 0) FROM inventory_reservations r WHERE r.product_id = p.id) AS reservedRows,
              (SELECT COUNT(*) FROM order_items i WHERE i.product_id = p.id) AS items
       FROM products p WHERE p.sku = ?`, [sku],
    );
    products[sku] = {
      stock: Number(row.stock), reserved: Number(row.reserved), reservations: Number(row.reservations),
      reservedRows: Number(row.reservedRows), items: Number(row.items),
    };
  }
  let orderCount = 0;
  if (userIds.length > 0) {
    const [[row]] = await db.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM orders WHERE user_id IN (?)', [userIds]);
    orderCount = Number(row.n);
  }
  return { products, orders: orderCount };
}

before(async () => {
  const { createApp } = await import('../src/app');
  app = await createApp();
  app.useLogger(['error']);
  await app.listen(0, '127.0.0.1');
  base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  db = await createConnection(connectionOptions());
  pool = createPool({ ...connectionOptions(), connectionLimit: 20 });
  orders = new OrderService({ pool } as Database, { feeKrw: 0 } as ShippingFeeConfig);
  const adminId = await createUser('ADMIN');
  const token = randomBytes(32).toString('base64url');
  await db.execute(
    `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, UTC_TIMESTAMP(3) + INTERVAL 1 HOUR)`,
    [createHash('sha256').update(token).digest(), adminId],
  );
  adminCookie = `co_session=${token}`;
});

after(async () => {
  // 공개 상품 목록 상한(100)을 다른 테스트와 나눠 쓰므로 이 실행의 상품은 비공개로 돌립니다.
  if (createdSkus.length > 0) {
    await db?.query('UPDATE products SET active = FALSE WHERE sku IN (?)', [createdSkus]);
  }
  await pool?.end();
  await db?.end();
  await app?.close();
});

describe('기준 1: 재고 1개에 동시 주문', () => {
  test('고객 10명이 동시에 주문하면 주문·예약은 한 건이고 나머지 9건은 재고 충돌이다', async (t: TestContext) => {
    const sku = await product(1);
    const users = await customers(10);
    const outcomes = await Promise.all(users.map((userId) => place(userId, randomUUID(), [{ sku, quantity: 1 }])));
    const state = await snapshot([sku], users);
    t.diagnostic(`outcomes ${JSON.stringify(tally(outcomes))} state ${JSON.stringify(state)}`);
    assert.deepEqual(tally(outcomes), { '201': 1, '409 STOCK_CONFLICT': 9 });
    assert.deepEqual(state, { products: { [sku]: { stock: 1, reserved: 1, reservations: 1, reservedRows: 1, items: 1 } }, orders: 1 });
  });
});

describe('기준 2: 부분 저장 없음', () => {
  test('여러 상품 중 마지막(ID가 가장 큰) 상품의 재고가 부족하면 주문·품목·예약이 하나도 남지 않는다', async (t: TestContext) => {
    const skus = [await product(5), await product(5), await product(1)];
    const [userId] = await customers(1);
    const before = await snapshot(skus, [userId]);
    const outcome = await place(userId, randomUUID(), skus.map((sku) => ({ sku, quantity: 2 })));
    const state = await snapshot(skus, [userId]);
    t.diagnostic(`outcome ${JSON.stringify(outcome)} state ${JSON.stringify(state)}`);
    assert.equal(outcome.status, 409);
    assert.equal(outcome.code, 'STOCK_CONFLICT');
    assert.deepEqual(outcome.detail, [{ sku: skus[2], requested: 2, available: 1 }]);
    assert.deepEqual(state, before);
    assert.equal(state.orders, 0);
  });

  for (const stage of ['두 번째 상품의 예약 INSERT', '두 번째 상품의 reserved UPDATE'] as const) {
    test(`${stage}가 실패하면 503(미저장)이고 아무것도 남지 않으며, 같은 요청 키로 다시 보내면 주문된다`, async (t: TestContext) => {
      const skus = [await product(5), await product(5)];
      const [userId] = await customers(1);
      const [[second]] = await db.execute<RowDataPacket[]>('SELECT id FROM products WHERE sku = ?', [skus[1]]);
      const trigger = `ord_fail_${runId}_${skuSeq}`;
      // 트리거 생성 권한이 필요해 root로 연결합니다. 이 실행의 두 번째 상품에만 반응하고 테스트 끝에 지웁니다.
      const root = await createConnection({ ...connectionOptions(), user: 'root', password: process.env.DB_ROOT_PASSWORD });
      try {
        await root.query(stage === '두 번째 상품의 예약 INSERT'
          ? `CREATE TRIGGER ${trigger} BEFORE INSERT ON inventory_reservations FOR EACH ROW
             BEGIN IF NEW.product_id = ${Number(second.id)} THEN
               SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'injected reservation failure'; END IF; END`
          : `CREATE TRIGGER ${trigger} BEFORE UPDATE ON products FOR EACH ROW
             BEGIN IF NEW.id = ${Number(second.id)} AND NEW.reserved <> OLD.reserved THEN
               SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'injected reserve update failure'; END IF; END`);
        const before = await snapshot(skus, [userId]);
        const key = randomUUID();
        const items = skus.map((sku) => ({ sku, quantity: 2 }));
        let failed: unknown;
        await orders.place(userId, key, items, TEST_SHIPPING).catch((error: unknown) => { failed = error; });
        assert.ok(failed instanceof HttpException);
        assert.equal(failed.getStatus(), 503);
        assert.equal((failed.getResponse() as { outcome: string }).outcome, 'not_placed');
        const state = await snapshot(skus, [userId]);
        t.diagnostic(`after failure ${JSON.stringify(state)}`);
        assert.deepEqual(state, before, 'first product reservation and order rows were rolled back too');

        await root.query(`DROP TRIGGER ${trigger}`);
        const retried = await place(userId, key, items);
        assert.equal(retried.status, 201, 'the failed request did not consume the key');
        const placed = await snapshot(skus, [userId]);
        t.diagnostic(`after retry ${JSON.stringify(placed)}`);
        for (const sku of skus) assert.deepEqual(placed.products[sku], { stock: 5, reserved: 2, reservations: 1, reservedRows: 2, items: 1 });
        assert.equal(placed.orders, 1);
      } finally {
        await root.query(`DROP TRIGGER IF EXISTS ${trigger}`);
        await root.end();
      }
    });
  }
});

describe('기준 3: 요청 키 재전송', () => {
  test('같은 키·같은 내용은 기존 주문(품목 순서 무관), 다른 내용은 409이고 예약은 늘지 않는다. 키는 고객별이다', async (t: TestContext) => {
    const skus = [await product(5, 1200), await product(5, 3000)];
    const [userId, otherUserId] = await customers(2);
    const key = randomUUID();
    const first = await place(userId, key, [{ sku: skus[0], quantity: 1 }, { sku: skus[1], quantity: 2 }]);
    assert.equal(first.status, 201);
    assert.equal((first.detail as { totalKrw: number }).totalKrw, 1200 + 3000 * 2);
    const replay = await place(userId, key, [{ sku: skus[1], quantity: 2 }, { sku: skus[0], quantity: 1 }]);
    assert.deepEqual(replay, { ...first, status: 200 });
    const different = await place(userId, key, [{ sku: skus[0], quantity: 1 }, { sku: skus[1], quantity: 3 }]);
    assert.deepEqual([different.status, different.code], [409, 'IDEMPOTENCY_KEY_REUSED']);
    const fewer = await place(userId, key, [{ sku: skus[0], quantity: 1 }]);
    assert.deepEqual([fewer.status, fewer.code], [409, 'IDEMPOTENCY_KEY_REUSED']);
    const state = await snapshot(skus, [userId]);
    t.diagnostic(`state ${JSON.stringify(state)}`);
    assert.equal(state.orders, 1);
    assert.deepEqual([state.products[skus[0]].reserved, state.products[skus[1]].reserved], [1, 2]);
    assert.deepEqual([state.products[skus[0]].reservations, state.products[skus[1]].reservations], [1, 1]);

    const other = await place(otherUserId, key, [{ sku: skus[0], quantity: 1 }]);
    assert.equal(other.status, 201, 'another customer may use the same key value');
    assert.notEqual(other.orderNo, first.orderNo);
  });

  test('재고 1개에 같은 키·같은 내용 5건을 동시에 보내면 주문 1건과 재전송 4건이고 재고 충돌은 없다', async (t: TestContext) => {
    const sku = await product(1);
    const [userId] = await customers(1);
    const key = randomUUID();
    const outcomes = await Promise.all(Array.from({ length: 5 }, () => place(userId, key, [{ sku, quantity: 1 }])));
    const state = await snapshot([sku], [userId]);
    t.diagnostic(`outcomes ${JSON.stringify(tally(outcomes))} state ${JSON.stringify(state)}`);
    assert.deepEqual(tally(outcomes), { '200': 4, '201': 1 });
    assert.equal(new Set(outcomes.map((outcome) => outcome.orderNo)).size, 1);
    assert.deepEqual(state, { products: { [sku]: { stock: 1, reserved: 1, reservations: 1, reservedRows: 1, items: 1 } }, orders: 1 });
  });

  test('같은 키에 다른 수량 5건을 동시에 보내면 한 건만 주문되고 나머지는 409이며 예약은 그 한 건뿐이다', async (t: TestContext) => {
    const sku = await product(5);
    const [userId] = await customers(1);
    const key = randomUUID();
    const outcomes = await Promise.all([1, 2, 3, 4, 5].map((quantity) => place(userId, key, [{ sku, quantity }])));
    const state = await snapshot([sku], [userId]);
    t.diagnostic(`outcomes ${JSON.stringify(tally(outcomes))} state ${JSON.stringify(state)}`);
    assert.deepEqual(tally(outcomes), { '201': 1, '409 IDEMPOTENCY_KEY_REUSED': 4 });
    const winner = (outcomes.find((outcome) => outcome.status === 201)!.detail as { items: { quantity: number }[] }).items[0].quantity;
    assert.deepEqual(state, { products: { [sku]: { stock: 5, reserved: winner, reservations: 1, reservedRows: winner, items: 1 } }, orders: 1 });
  });
  test('같은 키로 겹치지 않는 상품을 동시에 보내면(공유 잠금 없음) 주문 INSERT 충돌로 판정해 한 건만 주문된다', async (t: TestContext) => {
    const pairs = 10;
    const results: Record<string, number>[] = [];
    for (let pair = 0; pair < pairs; pair += 1) {
      const skus = [await product(5), await product(5)];
      const [userId] = await customers(1);
      const key = randomUUID();
      const outcomes = await Promise.all(skus.map((sku) => place(userId, key, [{ sku, quantity: 1 }])));
      const state = await snapshot(skus, [userId]);
      results.push(tally(outcomes));
      assert.deepEqual(tally(outcomes), { '201': 1, '409 IDEMPOTENCY_KEY_REUSED': 1 });
      const winner = skus[outcomes.findIndex((outcome) => outcome.status === 201)];
      const loser = skus.find((sku) => sku !== winner)!;
      assert.deepEqual(state.products[winner], { stock: 5, reserved: 1, reservations: 1, reservedRows: 1, items: 1 });
      assert.deepEqual(state.products[loser], { stock: 5, reserved: 0, reservations: 0, reservedRows: 0, items: 0 });
      assert.equal(state.orders, 1);
    }
    t.diagnostic(`pairs ${pairs} outcomes ${JSON.stringify(results)}`);
  });
});

describe('기준 4: 관리자 재고 감소와 고객 예약', () => {
  test('예약 3개가 있으면 재고 5에서 -3은 409, -2는 반영되고 그 뒤 주문은 재고 충돌이다', async (t: TestContext) => {
    const sku = await product(5);
    const [userId, nextUserId] = await customers(2);
    assert.equal((await place(userId, randomUUID(), [{ sku, quantity: 3 }])).status, 201);
    assert.equal(await adjust(sku, -3), 409);
    assert.equal(await adjust(sku, -2), 201);
    const next = await place(nextUserId, randomUUID(), [{ sku, quantity: 1 }]);
    const state = await snapshot([sku], [userId, nextUserId]);
    t.diagnostic(`next order ${next.status} state ${JSON.stringify(state)}`);
    assert.equal(state.orders, 1);
    assert.deepEqual([next.status, next.code], [409, 'STOCK_CONFLICT']);
    assert.deepEqual(state.products[sku], { stock: 3, reserved: 3, reservations: 1, reservedRows: 3, items: 1 });
  });

  test('재고 10에 주문 8건과 관리자 -1 조정 8건을 동시에 보내도 총재고는 예약 합계 이상이고 반영 합계가 맞는다', async (t: TestContext) => {
    const sku = await product(10);
    const users = await customers(8);
    const [orderOutcomes, adjustStatuses] = await Promise.all([
      Promise.all(users.map((userId) => place(userId, randomUUID(), [{ sku, quantity: 1 }]))),
      Promise.all(users.map(() => adjust(sku, -1))),
    ]);
    const state = await snapshot([sku], users);
    const [[history]] = await db.execute<RowDataPacket[]>(
      'SELECT COUNT(*) AS n FROM stock_adjustments a JOIN products p ON p.id = a.product_id WHERE p.sku = ?', [sku],
    );
    const placed = orderOutcomes.filter((outcome) => outcome.status === 201).length;
    const applied = adjustStatuses.filter((status) => status === 201).length;
    t.diagnostic(`orders ${JSON.stringify(tally(orderOutcomes))} adjustments ${JSON.stringify(tally(adjustStatuses.map((status) => ({ status }))))} `
      + `history ${history.n} state ${JSON.stringify(state)}`);
    assert.ok(orderOutcomes.every((outcome) => outcome.status === 201 || outcome.code === 'STOCK_CONFLICT'));
    assert.ok(adjustStatuses.every((status) => status === 201 || status === 409), 'no 503 from the DB CHECK');
    const { stock, reserved, reservedRows } = state.products[sku];
    assert.ok(stock >= reserved, 'stock never drops below reservations');
    assert.equal(stock, 10 - applied);
    assert.equal(Number(history.n), applied);
    assert.equal(reserved, placed);
    assert.equal(reservedRows, placed);
    assert.equal(state.orders, placed);
    // 주문 한 건과 조정 한 건이 각각 가용 수량 1을 씁니다. 수요 16에 가용 10이므로 정확히 10건만 성공합니다.
    assert.equal(placed + applied, 10);
  });
});

describe('주문 총액 범위', () => {
  // 관리자 등록 단가 상한(admin.ts MAX_PRICE_KRW)과 같습니다.
  const MAX_PRICE_KRW = 10_000_000;

  for (const lineCount of [5, MAX_ORDER_LINES]) {
    test(`단가 1,000만 원 × ${MAX_ORDER_QUANTITY}개 × ${lineCount}종 주문의 총액을 정확히 저장·반환하고, 재전송은 같은 주문·총액에 예약을 늘리지 않는다`, async (t: TestContext) => {
      const skus: string[] = [];
      for (let index = 0; index < lineCount; index += 1) skus.push(await product(MAX_ORDER_QUANTITY, MAX_PRICE_KRW));
      const [userId] = await customers(1);
      const key = randomUUID();
      const items = skus.map((sku) => ({ sku, quantity: MAX_ORDER_QUANTITY }));
      const expected = MAX_PRICE_KRW * MAX_ORDER_QUANTITY * lineCount;

      const first = await place(userId, key, items);
      assert.equal(first.status, 201, JSON.stringify(first));
      assert.equal((first.detail as { totalKrw: number }).totalKrw, expected);
      const [[stored]] = await db.execute<RowDataPacket[]>(
        `SELECT CAST(total_krw AS CHAR) AS total, (SELECT COALESCE(SUM(CAST(i.unit_price_krw AS SIGNED) * i.quantity), 0)
           FROM order_items i WHERE i.order_id = o.id) AS itemSum
         FROM orders o WHERE o.order_no = ?`, [first.orderNo!],
      );
      assert.equal(stored.total, String(expected));
      assert.equal(String(stored.itemSum), String(expected));

      const replay = await place(userId, key, [...items].reverse());
      assert.deepEqual(replay, { ...first, status: 200 });
      const state = await snapshot(skus, [userId]);
      t.diagnostic(`lines ${lineCount} total ${stored.total} replay ${replay.status} same order ${replay.orderNo === first.orderNo} `
        + `orders ${state.orders} reserved per product ${[...new Set(Object.values(state.products).map((p) => p.reserved))]} `
        + `reservations ${Object.values(state.products).reduce((sum, p) => sum + p.reservations, 0)}`);
      assert.equal(state.orders, 1);
      for (const sku of skus) {
        assert.deepEqual(state.products[sku], { stock: MAX_ORDER_QUANTITY, reserved: MAX_ORDER_QUANTITY, reservations: 1, reservedRows: MAX_ORDER_QUANTITY, items: 1 });
      }
    });
  }

  test('총액 문자열은 정확히 표현할 수 있는 정수만 받아들인다', () => {
    assert.equal(parseKrw('49500000000'), 49_500_000_000);
    assert.equal(parseKrw('0'), 0);
    for (const value of ['9007199254740993', '-1', '1.5', '', 49_500_000_000, null]) {
      assert.throws(() => parseKrw(value), /exact KRW integer/, String(value));
    }
  });
});

describe('잠금 순서', () => {
  test('두 상품을 반대 순서로 담은 주문 20쌍을 동시에 보내도 교착 없이 모두 주문된다', async (t: TestContext) => {
    const skus = [await product(100), await product(100)];
    const users = await customers(40);
    const outcomes = await Promise.all(users.map((userId, index) => place(userId, randomUUID(), index % 2 === 0
      ? [{ sku: skus[0], quantity: 1 }, { sku: skus[1], quantity: 1 }]
      : [{ sku: skus[1], quantity: 1 }, { sku: skus[0], quantity: 1 }])));
    const state = await snapshot(skus, users);
    t.diagnostic(`outcomes ${JSON.stringify(tally(outcomes))} state ${JSON.stringify(state)}`);
    assert.deepEqual(tally(outcomes), { '201': 40 });
    for (const sku of skus) assert.equal(state.products[sku].reserved, 40);
    assert.equal(state.orders, 40);
  });
});

describe('입력 거절', () => {
  test('잘못된 요청 키·빈 품목·중복 SKU·범위 밖 수량·없는 상품·비공개 상품은 거절되고 아무것도 저장되지 않는다', async () => {
    const sku = await product(5);
    const hidden = await product(5);
    await db.execute('UPDATE products SET active = FALSE WHERE sku = ?', [hidden]);
    const [userId] = await customers(1);
    const cases: [string, unknown, number, string?][] = [
      ['NOT-A-UUID', [{ sku, quantity: 1 }], 400],
      [randomUUID(), [], 400],
      [randomUUID(), [{ sku, quantity: 1 }, { sku, quantity: 2 }], 400],
      [randomUUID(), [{ sku, quantity: 0 }], 400],
      [randomUUID(), [{ sku, quantity: 100 }], 400],
      [randomUUID(), [{ sku, quantity: 1.5 }], 400],
      [randomUUID(), [{ sku: sku.toLowerCase(), quantity: 1 }], 400],
      [randomUUID(), [{ sku: `ORD-${runId}-MISSING`, quantity: 1 }], 404],
      [randomUUID(), [{ sku: hidden, quantity: 1 }], 404],
    ];
    for (const [key, items, status, code] of cases) {
      const outcome = await place(userId, key, items as OrderLine[]);
      assert.deepEqual([outcome.status, outcome.code], [status, code], JSON.stringify(items));
    }
    assert.deepEqual(await snapshot([sku, hidden], [userId]), {
      products: {
        [sku]: { stock: 5, reserved: 0, reservations: 0, reservedRows: 0, items: 0 },
        [hidden]: { stock: 5, reserved: 0, reservations: 0, reservedRows: 0, items: 0 },
      },
      orders: 0,
    });
  });
});
