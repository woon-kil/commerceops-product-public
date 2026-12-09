/**
 * 미결제 예약 만료와 판매 가능 수량 통합 테스트.
 * 격리 DB(compose test 프로필의 tmpfs MySQL 8.4)에서 OrderService·ReservationExpiryService를 직접 호출하고(이 파일의 앱은 주기 실행을 끔),
 * 카탈로그·장바구니는 실제 HTTP로 확인합니다. 이 실행 전용 EXP- 접두어 상품·계정만 쓰고 관측 수치는 t.diagnostic으로 남깁니다.
 */
import { strict as assert } from 'node:assert';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { after, before, describe, test, type TestContext } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { createConnection, createPool, Connection, Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { Database } from '../src/database';
import { OrderService } from '../src/orders';
import type { ShippingFeeConfig } from '../src/shipping';
import { ReservationExpiryService } from '../src/reservation-expiry';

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
let expiry: ReservationExpiryService;

const connectionOptions = () => ({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  allowPublicKeyRetrieval: true,
});

async function customer() {
  const [user] = await db.execute<ResultSetHeader>(
    `INSERT INTO users (provider, subject, role, last_login_at) VALUES ('test', ?, 'CUSTOMER', UTC_TIMESTAMP(3))`,
    [`EXP-${runId}-${randomBytes(4).toString('hex')}`],
  );
  const token = randomBytes(32).toString('base64url');
  await db.execute(
    `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, UTC_TIMESTAMP(3) + INTERVAL 1 HOUR)`,
    [createHash('sha256').update(token).digest(), user.insertId],
  );
  return { userId: user.insertId, cookie: `co_session=${token}` };
}

async function product(stock: number) {
  const sku = `EXP-${runId}-${++skuSeq}`;
  await db.execute(
    `INSERT INTO products (sku, name, description, price_krw, stock, active) VALUES (?, ?, '', 1000, ?, TRUE)`,
    [sku, `만료 테스트 상품 ${skuSeq}`, stock],
  );
  createdSkus.push(sku);
  return sku;
}

/** 주문을 만들고 주문 ID를 돌려줍니다. */
async function order(userId: number, items: { sku: string; quantity: number }[]) {
  const { order: placed } = await orders.place(userId, randomUUID(), items, TEST_SHIPPING);
  const [[row]] = await db.execute<RowDataPacket[]>('SELECT id FROM orders WHERE order_no = ?', [placed.orderNo]);
  return Number(row.id);
}

/** 예약 만료 시각을 과거로 옮깁니다(만료 시각이 지난 상태를 만드는 테스트 준비). */
const makeDue = (orderId: number) =>
  db.execute('UPDATE inventory_reservations SET expires_at = UTC_TIMESTAMP(3) - INTERVAL 1 SECOND WHERE order_id = ?', [orderId]);

async function state(skus: string[], orderId?: number) {
  const products: Record<string, { stock: number; reserved: number; reservations: number }> = {};
  for (const sku of skus) {
    const [[row]] = await db.execute<RowDataPacket[]>(
      `SELECT p.stock, p.reserved, (SELECT COUNT(*) FROM inventory_reservations r WHERE r.product_id = p.id) AS reservations
       FROM products p WHERE p.sku = ?`, [sku],
    );
    products[sku] = { stock: Number(row.stock), reserved: Number(row.reserved), reservations: Number(row.reservations) };
  }
  let status: string | undefined;
  if (orderId !== undefined) {
    const [[row]] = await db.execute<RowDataPacket[]>('SELECT status FROM orders WHERE id = ?', [orderId]);
    status = row.status;
  }
  return { products, status };
}

async function http(method: string, path: string, cookie?: string, body?: unknown) {
  const headers: Record<string, string> = {};
  if (cookie) Object.assign(headers, { cookie, origin: APP_ORIGIN });
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}/api/v1${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) : undefined };
}

const catalogStock = async (sku: string) => (await http('GET', `/products/${sku}`)).json.stock as number;

before(async () => {
  const { createApp } = await import('../src/app');
  app = await createApp();
  app.useLogger(['error']);
  await app.listen(0, '127.0.0.1');
  base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  db = await createConnection(connectionOptions());
  pool = createPool({ ...connectionOptions(), connectionLimit: 20 });
  orders = new OrderService({ pool } as Database, { feeKrw: 0 } as ShippingFeeConfig);
  expiry = new ReservationExpiryService({ pool } as Database);
});

after(async () => {
  if (createdSkus.length > 0) await db?.query('UPDATE products SET active = FALSE WHERE sku IN (?)', [createdSkus]);
  await pool?.end();
  await db?.end();
  await app?.close();
});

describe('판매 가능 수량과 만료', () => {
  test('총재고 5 → 예약 3·판매 가능 2 → 만료 후 판매 가능 5. 카탈로그·장바구니가 같은 기준을 쓴다', async (t: TestContext) => {
    const sku = await product(5);
    const buyer = await customer();
    const shopper = await customer();
    assert.equal(await catalogStock(sku), 5);

    const orderId = await order(buyer.userId, [{ sku, quantity: 3 }]);
    const reserved = await state([sku], orderId);
    const listed = (await http('GET', '/products')).json.items.find((item: { sku: string }) => item.sku === sku);
    const over = await http('PUT', `/cart/items/${sku}`, shopper.cookie, { quantity: 3 });
    const fits = await http('PUT', `/cart/items/${sku}`, shopper.cookie, { quantity: 2 });
    t.diagnostic(`reserved ${JSON.stringify(reserved)} detail ${await catalogStock(sku)} list ${listed.stock} cart put3 ${over.status}/${over.json.stock} put2 ${fits.status}`);
    assert.deepEqual(reserved, { products: { [sku]: { stock: 5, reserved: 3, reservations: 1 } }, status: 'PENDING_PAYMENT' });
    assert.equal(await catalogStock(sku), 2);
    assert.equal(listed.stock, 2);
    assert.deepEqual([over.status, over.json.stock], [409, 2]);
    assert.equal(fits.status, 200);

    // 판매 가능 2개를 넘게 담겨 있던 장바구니는 재고 부족 안내를 받습니다.
    await db.execute('UPDATE cart_items ci JOIN carts c ON c.id = ci.cart_id SET ci.quantity = 4 WHERE c.user_id = ?', [shopper.userId]);
    const short = (await http('GET', '/cart', shopper.cookie)).json;
    assert.deepEqual([short.items[0].status, short.items[0].stock, short.totalKrw, short.hasProblems], ['insufficient_stock', 2, 0, true]);

    assert.equal(await expiry.expireOrder(orderId), 'not_due', 'not expired before expires_at');
    await makeDue(orderId);
    assert.equal(await expiry.expireOrder(orderId), 'expired');
    const released = await state([sku], orderId);
    const cartAfter = (await http('GET', '/cart', shopper.cookie)).json;
    t.diagnostic(`after expiry ${JSON.stringify(released)} catalog ${await catalogStock(sku)} cart ${cartAfter.items[0].status}/${cartAfter.items[0].stock}`);
    assert.deepEqual(released, { products: { [sku]: { stock: 5, reserved: 0, reservations: 0 } }, status: 'EXPIRED' });
    assert.equal(await catalogStock(sku), 5);
    assert.deepEqual([cartAfter.items[0].status, cartAfter.items[0].stock, cartAfter.totalKrw], ['ok', 5, 4000]);
    assert.equal((await http('PUT', `/cart/items/${sku}`, shopper.cookie, { quantity: 5 })).status, 200);
  });

  test('만료 전 주문과 결제 완료 주문은 해제되지 않고, 일괄 처리는 만료 시각이 지난 미결제 주문만 해제한다', async (t: TestContext) => {
    const sku = await product(10);
    const { userId } = await customer();
    const fresh = await order(userId, [{ sku, quantity: 2 }]);
    const paid = await order(userId, [{ sku, quantity: 3 }]);
    await db.execute(`UPDATE orders SET status = 'PAID' WHERE id = ?`, [paid]);
    await makeDue(paid);
    const due = await order(userId, [{ sku, quantity: 1 }]);
    await makeDue(due);
    const results = [await expiry.expireOrder(fresh), await expiry.expireOrder(paid)];
    const batch = await expiry.expireDue();
    const after = await state([sku]);
    t.diagnostic(`results ${results} batch ${JSON.stringify(batch)} state ${JSON.stringify(after)}`);
    assert.deepEqual(results, ['not_due', 'not_pending']);
    assert.ok(batch.expired >= 1);
    assert.deepEqual(after.products[sku], { stock: 10, reserved: 5, reservations: 2 });
    for (const [id, status] of [[fresh, 'PENDING_PAYMENT'], [paid, 'PAID'], [due, 'EXPIRED']] as const) {
      assert.equal((await state([], id)).status, status);
    }
  });

  test('같은 주문을 동시에 10번, 이어서 반복 처리해도 reserved는 한 번만 줄고 stock은 그대로다(두 상품, ID 순 잠금)', async (t: TestContext) => {
    const skus = [await product(5), await product(5)];
    const { userId } = await customer();
    const orderId = await order(userId, [{ sku: skus[1], quantity: 2 }, { sku: skus[0], quantity: 1 }]);
    const other = await order(userId, [{ sku: skus[0], quantity: 1 }]);
    await makeDue(orderId);
    // 단건 처리 10건과 일괄 처리 2건을 함께 보냅니다. 만료는 어느 경로로든 정확히 한 번이어야 합니다.
    const [results, batches] = await Promise.all([
      Promise.all(Array.from({ length: 10 }, () => expiry.expireOrder(orderId))),
      Promise.all([expiry.expireDue(), expiry.expireDue()]),
    ]);
    const repeat = await expiry.expireOrder(orderId);
    const after = await state(skus, orderId);
    const tally = results.reduce<Record<string, number>>((counts, result) => ({ ...counts, [result]: (counts[result] ?? 0) + 1 }), {});
    t.diagnostic(`concurrent ${JSON.stringify(tally)} batches ${JSON.stringify(batches)} repeat ${repeat} state ${JSON.stringify(after)}`);
    assert.equal((tally.expired ?? 0) + batches.reduce((sum, batch) => sum + batch.expired, 0), 1, 'expired exactly once');
    assert.equal((tally.expired ?? 0) + (tally.not_pending ?? 0), 10);
    assert.equal(repeat, 'not_pending');
    assert.deepEqual(after, {
      products: { [skus[0]]: { stock: 5, reserved: 1, reservations: 1 }, [skus[1]]: { stock: 5, reserved: 0, reservations: 0 } },
      status: 'EXPIRED',
    });
    assert.equal((await state([], other)).status, 'PENDING_PAYMENT', 'the other order is not due');
  });

  for (const stage of ['예약 행 삭제', '주문 상태 변경'] as const) {
    test(`${stage}가 실패하면 주문 상태·reserved·예약이 함께 원복되고, 다시 처리하면 만료된다`, async (t: TestContext) => {
      const skus = [await product(5), await product(5)];
      const { userId } = await customer();
      const orderId = await order(userId, [{ sku: skus[0], quantity: 2 }, { sku: skus[1], quantity: 3 }]);
      await makeDue(orderId);
      const before = await state(skus, orderId);
      const trigger = `exp_fail_${runId}_${skuSeq}`;
      const root = await createConnection({ ...connectionOptions(), user: 'root', password: process.env.DB_ROOT_PASSWORD });
      try {
        // 트리거 생성 권한이 필요해 root로 연결합니다. 이 주문에만 반응하고 테스트 끝에 지웁니다.
        await root.query(stage === '예약 행 삭제'
          ? `CREATE TRIGGER ${trigger} BEFORE DELETE ON inventory_reservations FOR EACH ROW
             BEGIN IF OLD.order_id = ${orderId} THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'injected release failure'; END IF; END`
          : `CREATE TRIGGER ${trigger} BEFORE UPDATE ON orders FOR EACH ROW
             BEGIN IF NEW.id = ${orderId} AND NEW.status = 'EXPIRED' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'injected status failure'; END IF; END`);
        await assert.rejects(expiry.expireOrder(orderId), /injected/);
        const failed = await state(skus, orderId);
        t.diagnostic(`before ${JSON.stringify(before)} after failure ${JSON.stringify(failed)}`);
        assert.deepEqual(failed, before);
        assert.equal(before.status, 'PENDING_PAYMENT');

        await root.query(`DROP TRIGGER ${trigger}`);
        assert.equal(await expiry.expireOrder(orderId), 'expired');
        const released = await state(skus, orderId);
        assert.deepEqual(released, {
          products: { [skus[0]]: { stock: 5, reserved: 0, reservations: 0 }, [skus[1]]: { stock: 5, reserved: 0, reservations: 0 } },
          status: 'EXPIRED',
        });
      } finally {
        await root.query(`DROP TRIGGER IF EXISTS ${trigger}`);
        await root.end();
      }
    });
  }

  test('일괄 처리 중 한 주문의 만료가 실패해도 그 주문만 되돌리고 다음 주문을 계속 처리한다', async (t: TestContext) => {
    const sku = await product(10);
    const { userId } = await customer();
    const poisoned = await order(userId, [{ sku, quantity: 2 }]);
    const healthy = await order(userId, [{ sku, quantity: 3 }]);
    await makeDue(poisoned);
    await makeDue(healthy);
    const trigger = `exp_batch_${runId}_${skuSeq}`;
    const root = await createConnection({ ...connectionOptions(), user: 'root', password: process.env.DB_ROOT_PASSWORD });
    try {
      // 앞 순서(작은 ID)의 주문에만 실패를 주입합니다. 배치가 멈추면 뒤 주문은 만료되지 않습니다.
      await root.query(`CREATE TRIGGER ${trigger} BEFORE DELETE ON inventory_reservations FOR EACH ROW
        BEGIN IF OLD.order_id = ${poisoned} THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'injected batch failure'; END IF; END`);
      const batch = await expiry.expireDue();
      const during = await state([sku]);
      t.diagnostic(`batch ${JSON.stringify(batch)} state ${JSON.stringify(during)}`);
      assert.equal(batch.failed, 1);
      assert.ok(batch.expired >= 1);
      assert.equal((await state([], poisoned)).status, 'PENDING_PAYMENT');
      assert.equal((await state([], healthy)).status, 'EXPIRED');
      assert.deepEqual(during.products[sku], { stock: 10, reserved: 2, reservations: 1 });

      // 원인이 사라지면 다음 실행에서 남은 주문도 풀립니다.
      await root.query(`DROP TRIGGER ${trigger}`);
      const retry = await expiry.expireDue();
      t.diagnostic(`retry ${JSON.stringify(retry)}`);
      assert.equal(retry.failed, 0);
      assert.equal((await state([], poisoned)).status, 'EXPIRED');
      assert.deepEqual((await state([sku])).products[sku], { stock: 10, reserved: 0, reservations: 0 });
    } finally {
      await root.query(`DROP TRIGGER IF EXISTS ${trigger}`);
      await root.end();
    }
  });
});
