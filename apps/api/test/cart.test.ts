/**
 * 고객 장바구니 통합 테스트.
 * 격리 DB(compose test 프로필의 tmpfs MySQL)에서 실제 HTTP 요청으로 인증·Origin·입력 거절, 재고 초과, 수량 설정의 멱등성,
 * 고객 간 분리, 장바구니 조작이 재고를 바꾸지 않는지를 확인합니다. 이 실행 전용 CRT- 접두어 상품·계정만 씁니다.
 */
import { strict as assert } from 'node:assert';
import { createHash, randomBytes } from 'node:crypto';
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

type Account = { userId: number; cookie: string };

async function createAccount(role: 'ADMIN' | 'CUSTOMER' = 'CUSTOMER', ttl = 'INTERVAL 1 HOUR'): Promise<Account> {
  const [user] = await db.execute<ResultSetHeader>(
    `INSERT INTO users (provider, subject, role, last_login_at) VALUES ('test', ?, ?, UTC_TIMESTAMP(3))`,
    [`CRT-${role}-${runId}-${randomBytes(4).toString('hex')}`, role],
  );
  const token = randomBytes(32).toString('base64url');
  await db.execute(
    `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, UTC_TIMESTAMP(3) + ${ttl})`,
    [sha256(token), user.insertId],
  );
  return { userId: user.insertId, cookie: `co_session=${token}` };
}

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

const getCart = (who: Account) => call('GET', '/cart', { cookie: who.cookie });
const put = (who: Account, sku: string, body: unknown, options: Call = {}) =>
  call('PUT', `/cart/items/${sku}`, { cookie: who.cookie, origin: APP_ORIGIN, body, ...options });
const remove = (who: Account, sku: string, options: Call = {}) =>
  call('DELETE', `/cart/items/${sku}`, { cookie: who.cookie, origin: APP_ORIGIN, ...options });

/** 상품 하나를 주어진 재고·공개 상태로 직접 만듭니다. */
async function product(stock: number, active = true, priceKrw = 1000) {
  const sku = `CRT-${runId}-${++skuSeq}`;
  await db.execute(
    `INSERT INTO products (sku, name, description, price_krw, stock, active) VALUES (?, ?, '', ?, ?, ?)`,
    [sku, `장바구니 테스트 상품 ${skuSeq}`, priceKrw, stock, active],
  );
  return sku;
}

/** 이 실행의 상품 재고와 재고 이력 전체. 장바구니 조작 전후로 같아야 합니다. */
async function inventory() {
  const [products] = await db.execute<RowDataPacket[]>(
    `SELECT sku, stock FROM products WHERE sku LIKE ? ORDER BY id`, [`CRT-${runId}-%`],
  );
  const [[adjustments]] = await db.execute<RowDataPacket[]>('SELECT COUNT(*) AS n FROM stock_adjustments');
  return { products: products.map((row) => `${row.sku}:${row.stock}`), adjustments: Number(adjustments.n) };
}

/** 계정의 장바구니 행을 DB에서 직접 읽습니다. */
async function cartRows(who: Account) {
  const [rows] = await db.execute<RowDataPacket[]>(
    `SELECT p.sku, ci.quantity FROM carts c JOIN cart_items ci ON ci.cart_id = c.id JOIN products p ON p.id = ci.product_id
     WHERE c.user_id = ? ORDER BY ci.id`, [who.userId],
  );
  return rows.map((row) => `${row.sku}:${row.quantity}`);
}

let customer: Account;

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
  customer = await createAccount();
});

after(async () => {
  // 같은 격리 DB를 다시 쓰는 로컬 반복 실행에서 공개 목록(상한 100개)이 이 테스트 상품으로 차지 않게 비공개로 돌립니다.
  await db?.execute('UPDATE products SET active = FALSE WHERE sku LIKE ?', [`CRT-${runId}-%`]);
  await db?.end();
  await app?.close();
});

describe('장바구니 요청 거절', () => {
  test('세션이 없거나 만료되면 조회·설정·삭제 모두 401이고 장바구니를 만들지 않는다', async () => {
    const sku = await product(5);
    const expired = await createAccount('CUSTOMER', 'INTERVAL -1 SECOND');
    for (const cookie of [undefined, expired.cookie, `co_session=${randomBytes(32).toString('base64url')}`]) {
      for (const [method, body] of [['GET', undefined], ['PUT', { quantity: 1 }], ['DELETE', undefined]] as const) {
        const response = await call(method, method === 'GET' ? '/cart' : `/cart/items/${sku}`, { cookie, origin: APP_ORIGIN, body });
        assert.equal(response.status, 401, `${method} ${cookie ? 'bad session' : 'no session'}`);
        assert.equal(response.headers.get('cache-control'), 'no-store');
      }
    }
    assert.deepEqual(await cartRows(expired), []);
  });

  test('다른 Origin의 설정·삭제는 403, JSON이 아닌 설정 본문은 415이고 장바구니는 그대로다', async () => {
    const sku = await product(5);
    assert.equal((await put(customer, sku, { quantity: 1 })).status, 200);
    const before = await cartRows(customer);
    assert.equal((await put(customer, sku, { quantity: 2 }, { origin: 'https://evil.example' })).status, 403);
    assert.equal((await remove(customer, sku, { origin: 'https://evil.example' })).status, 403);
    assert.equal((await put(customer, sku, 'quantity=2', { contentType: 'application/x-www-form-urlencoded' })).status, 415);
    assert.equal((await put(customer, sku, '{"quantity":2}', { contentType: 'text/plain' })).status, 415);
    assert.deepEqual(await cartRows(customer), before);
    await remove(customer, sku);
  });

  test('잘못된 수량과 허용되지 않은 항목은 400이고 다른 고객의 장바구니를 지정할 수 없다', async () => {
    const sku = await product(200);
    const other = await createAccount();
    for (const body of [{}, { quantity: 0 }, { quantity: -1 }, { quantity: 1.5 }, { quantity: '2' }, { quantity: 100 }, { quantity: null },
      [1], 'null', { quantity: 1, userId: other.userId }]) {
      const response = await put(customer, sku, body);
      assert.equal(response.status, 400, `rejects ${JSON.stringify(body)}`);
    }
    assert.deepEqual(await cartRows(customer), []);
    assert.deepEqual(await cartRows(other), []);
  });

  test('비공개·없는 상품은 404, 품절·재고 초과는 409이고 현재 재고를 알려 준다', async () => {
    const hidden = await product(5, false);
    const soldOut = await product(0);
    const three = await product(3);
    const before = await inventory();
    assert.equal((await put(customer, hidden, { quantity: 1 })).status, 404);
    assert.equal((await put(customer, `CRT-${runId}-missing`, { quantity: 1 })).status, 404);
    const empty = await put(customer, soldOut, { quantity: 1 });
    assert.equal(empty.status, 409);
    assert.equal(empty.json.stock, 0);
    const over = await put(customer, three, { quantity: 4 });
    assert.equal(over.status, 409);
    assert.equal(over.json.stock, 3);
    assert.match(over.json.message, /재고가 3개뿐입니다/);
    assert.deepEqual(await cartRows(customer), []);
    assert.equal((await put(customer, three, { quantity: 3 })).status, 200, 'quantity equal to stock is allowed');
    assert.deepEqual(await cartRows(customer), [`${three}:3`]);
    // 담은 수량보다 많이 늘리려 하면 거절하고 기존 수량을 유지합니다.
    assert.equal((await put(customer, three, { quantity: 4 })).status, 409);
    assert.deepEqual(await cartRows(customer), [`${three}:3`]);
    assert.deepEqual(await inventory(), before);
    await remove(customer, three);
  });
});

describe('장바구니 수량 설정과 조회', () => {
  test('같은 수량을 다시 설정하면 누적되지 않고, 동시에 보내도 한 행이다', async () => {
    const sku = await product(10, true, 12000);
    const first = await put(customer, sku, { quantity: 2 });
    assert.equal(first.status, 200, JSON.stringify(first.json));
    assert.equal(first.headers.get('cache-control'), 'no-store');
    assert.match(first.json.items[0].version, /^[1-9][0-9]*:[0-9]{20}$/);
    assert.deepEqual(first.json.items, [{
      sku, name: `장바구니 테스트 상품 ${skuSeq}`, priceKrw: 12000, quantity: 2, stock: 10, lineTotalKrw: 24000, status: 'ok', version: first.json.items[0].version,
    }]);
    assert.deepEqual((await put(customer, sku, { quantity: 2 })).json, first.json);
    await Promise.all([put(customer, sku, { quantity: 2 }), put(customer, sku, { quantity: 2 }), put(customer, sku, { quantity: 2 })]);
    assert.deepEqual(await cartRows(customer), [`${sku}:2`]);
    assert.equal((await put(customer, sku, { quantity: 1 })).json.items[0].quantity, 1, 'set, not add');
    assert.deepEqual(await cartRows(customer), [`${sku}:1`]);
    assert.equal((await remove(customer, sku)).status, 204);
  });

  test('새 고객의 첫 담기가 동시에 와도 장바구니는 하나다', async () => {
    const fresh = await createAccount();
    const [a, b] = [await product(5), await product(5)];
    const results = await Promise.all([put(fresh, a, { quantity: 1 }), put(fresh, b, { quantity: 2 })]);
    assert.deepEqual(results.map((r) => r.status), [200, 200]);
    const [[carts]] = await db.execute<RowDataPacket[]>('SELECT COUNT(*) AS n FROM carts WHERE user_id = ?', [fresh.userId]);
    assert.equal(Number(carts.n), 1);
    assert.deepEqual((await cartRows(fresh)).sort(), [`${a}:1`, `${b}:2`].sort());
  });

  test('합계는 주문 가능한 항목만 세고, 판매 중지·재고 부족 항목은 상태로 알린다', async () => {
    const who = await createAccount();
    const ok = await product(5, true, 1000);
    const later = await product(5, true, 2000);
    const shrinks = await product(5, true, 3000);
    assert.equal((await getCart(who)).json.items.length, 0, 'empty cart before anything is added');
    const [[carts]] = await db.execute<RowDataPacket[]>('SELECT COUNT(*) AS n FROM carts WHERE user_id = ?', [who.userId]);
    assert.equal(Number(carts.n), 0, 'GET does not create a cart');
    await put(who, ok, { quantity: 2 });
    await put(who, later, { quantity: 1 });
    await put(who, shrinks, { quantity: 4 });
    let cart = (await getCart(who)).json;
    assert.deepEqual([cart.totalQuantity, cart.totalKrw, cart.hasProblems], [7, 2000 + 2000 + 12000, false]);

    await db.execute('UPDATE products SET active = FALSE WHERE sku = ?', [later]);
    await db.execute('UPDATE products SET stock = 3 WHERE sku = ?', [shrinks]);
    cart = (await getCart(who)).json;
    assert.deepEqual(cart.items.map((item: { sku: string; status: string }) => `${item.sku}:${item.status}`),
      [`${ok}:ok`, `${later}:unavailable`, `${shrinks}:insufficient_stock`]);
    assert.deepEqual([cart.totalQuantity, cart.totalKrw, cart.hasProblems], [2, 2000, true]);
    // 판매 중지 항목은 수량을 바꿀 수 없고 삭제는 됩니다.
    assert.equal((await put(who, later, { quantity: 1 })).status, 404);
    assert.equal((await remove(who, later)).status, 204);
    assert.equal((await put(who, shrinks, { quantity: 3 })).json.hasProblems, false);
  });

  test('삭제는 그 항목만 지우고, 없는 항목을 지워도 204다', async () => {
    const who = await createAccount();
    const [a, b] = [await product(5), await product(5)];
    await put(who, a, { quantity: 1 });
    await put(who, b, { quantity: 1 });
    assert.equal((await remove(who, a)).status, 204);
    assert.deepEqual(await cartRows(who), [`${b}:1`]);
    assert.equal((await remove(who, a)).status, 204);
    assert.equal((await remove(who, `CRT-${runId}-missing`)).status, 204);
    assert.deepEqual(await cartRows(who), [`${b}:1`]);
  });
});

describe('고객 간 분리와 재고 불변', () => {
  test('같은 상품을 담아도 고객마다 따로 보이고, 한 고객의 변경·삭제가 다른 고객에게 영향이 없다', async () => {
    const alice = await createAccount();
    const bob = await createAccount();
    const admin = await createAccount('ADMIN');
    const shared = await product(10);
    const onlyAlice = await product(10);
    await put(alice, shared, { quantity: 2 });
    await put(alice, onlyAlice, { quantity: 1 });
    await put(bob, shared, { quantity: 5 });

    const skus = (cart: { items: { sku: string; quantity: number }[] }) => cart.items.map((item) => `${item.sku}:${item.quantity}`);
    assert.deepEqual(skus((await getCart(alice)).json), [`${shared}:2`, `${onlyAlice}:1`]);
    assert.deepEqual(skus((await getCart(bob)).json), [`${shared}:5`]);
    assert.deepEqual(skus((await getCart(admin)).json), [], 'an admin session sees only its own cart');

    assert.equal((await remove(bob, onlyAlice)).status, 204);
    assert.equal((await remove(bob, shared)).status, 204);
    await put(bob, shared, { quantity: 1 });
    assert.deepEqual(await cartRows(alice), [`${shared}:2`, `${onlyAlice}:1`]);
    assert.deepEqual(await cartRows(bob), [`${shared}:1`]);
  });

  test('담기·수량 변경·삭제·재고 초과 거절 전후로 상품 재고와 재고 이력이 그대로다', async () => {
    const who = await createAccount();
    const sku = await product(4);
    const before = await inventory();
    const publicBefore = (await call('GET', `/products/${sku}`)).json.stock;
    await put(who, sku, { quantity: 4 });
    await put(who, sku, { quantity: 2 });
    assert.equal((await put(who, sku, { quantity: 5 })).status, 409);
    await remove(who, sku);
    await put(who, sku, { quantity: 1 });
    assert.deepEqual(await inventory(), before);
    assert.equal((await call('GET', `/products/${sku}`)).json.stock, publicBefore);
    assert.equal(publicBefore, 4);
  });
});
