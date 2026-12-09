/**
 * 관리자 상품 관리 통합 테스트.
 * 격리 DB(compose test 프로필의 tmpfs MySQL)에 관리자·고객 테스트 계정과 세션을 직접 만들고,
 * 실제 HTTP 요청으로 권한·CSRF·입력 검증·고객 화면 반영을 확인합니다.
 * 이 파일은 다른 테스트 파일과 같은 DB를 쓰므로 시드 상품은 건드리지 않고 ADM- 접두어 SKU만 씁니다.
 */
import { strict as assert } from 'node:assert';
import { createHash, randomBytes } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { createConnection, Connection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';

// 운영 DB 서비스(db)가 아닌 격리 DB에만 연결합니다.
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
const newSku = () => `ADM-${runId}-${++skuSeq}`;

let app: INestApplication;
let base: string;
let db: Connection;

// ---- 테스트 계정 ----
const sha256 = (value: string) => createHash('sha256').update(value).digest();

async function createAccount(role: 'ADMIN' | 'CUSTOMER') {
  const [user] = await db.execute<ResultSetHeader>(
    `INSERT INTO users (provider, subject, role, last_login_at) VALUES ('test', ?, ?, UTC_TIMESTAMP(3))`,
    [`${role}-${runId}-${randomBytes(4).toString('hex')}`, role],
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

// ---- 요청 도우미 ----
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

const adminCall = (method: string, path: string, options: Call = {}) =>
  call(method, path, { cookie: admin.cookie, origin: APP_ORIGIN, ...options });

/** 거절 전후 비교용 상품 테이블 전체 스냅샷. */
async function productSnapshot() {
  const [rows] = await db.execute<RowDataPacket[]>(
    'SELECT sku, name, description, price_krw, stock, active FROM products ORDER BY id',
  );
  return rows.map((row) => ({ ...row }));
}

async function createProduct(sku = newSku()) {
  const response = await adminCall('POST', '/admin/products', {
    body: { sku, name: '테스트 머그', description: '관리자 테스트 상품입니다.', priceKrw: 15000 },
  });
  assert.equal(response.status, 201, JSON.stringify(response.json));
  return sku;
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

describe('관리자 권한', () => {
  test('비로그인 요청은 조회·등록·수정 모두 401이고 상품 데이터는 그대로다', async () => {
    const sku = await createProduct();
    const snapshot = await productSnapshot();
    for (const [method, path, body] of [
      ['GET', '/admin/products', undefined],
      ['GET', `/admin/products/${sku}`, undefined],
      ['POST', '/admin/products', { sku: newSku(), name: '침입', description: '', priceKrw: 1000 }],
      ['PATCH', `/admin/products/${sku}`, { active: true }],
    ] as const) {
      const response = await call(method, path, { origin: APP_ORIGIN, body });
      assert.equal(response.status, 401, `${method} ${path}`);
      assert.equal(response.headers.get('cache-control'), 'no-store');
    }
    assert.deepEqual(await productSnapshot(), snapshot);
  });

  test('일반 고객 세션은 조회·등록·수정 모두 403이고 잘못된 본문도 400보다 403이 먼저다', async () => {
    const sku = await createProduct();
    const snapshot = await productSnapshot();
    for (const [method, path, body] of [
      ['GET', '/admin/products', undefined],
      ['GET', `/admin/products/${sku}`, undefined],
      ['POST', '/admin/products', { sku: newSku(), name: '침입', description: '', priceKrw: 1000 }],
      ['PATCH', `/admin/products/${sku}`, { active: true, priceKrw: 1 }],
      ['POST', '/admin/products', { sku: 'bad sku', name: '', priceKrw: -1 }],
      ['PATCH', `/admin/products/${sku}`, { role: 'ADMIN' }],
    ] as const) {
      const response = await call(method, path, { cookie: customer.cookie, origin: APP_ORIGIN, body });
      assert.equal(response.status, 403, `${method} ${path} ${JSON.stringify(body)}`);
    }
    assert.deepEqual(await productSnapshot(), snapshot);
    const [users] = await db.execute<RowDataPacket[]>('SELECT role FROM users WHERE id = ?', [customer.userId]);
    assert.equal(users[0].role, 'CUSTOMER');
  });

  test('만료된 관리자 세션은 401이다', async () => {
    const expired = await createAccount('ADMIN');
    await db.execute('UPDATE sessions SET expires_at = UTC_TIMESTAMP(3) - INTERVAL 1 SECOND WHERE user_id = ?', [
      expired.userId,
    ]);
    assert.equal((await call('GET', '/admin/products', { cookie: expired.cookie })).status, 401);
  });

  test('관리자 역할을 회수하면 기존 세션의 조회·쓰기 요청도 즉시 403이다', async () => {
    const revoked = await createAccount('ADMIN');
    const sku = await createProduct();
    const asRevoked = (method: string, path: string, body?: unknown) =>
      call(method, path, { cookie: revoked.cookie, origin: APP_ORIGIN, body });
    assert.equal((await asRevoked('GET', '/admin/products')).status, 200);

    await db.execute(`UPDATE users SET role = 'CUSTOMER' WHERE id = ?`, [revoked.userId]);
    const snapshot = await productSnapshot();
    assert.equal((await asRevoked('GET', '/admin/products')).status, 403);
    assert.equal((await asRevoked('PATCH', `/admin/products/${sku}`, { active: true })).status, 403);
    assert.equal(
      (await asRevoked('POST', '/admin/products', { sku: newSku(), name: '회수 후', description: '', priceKrw: 1 })).status,
      403,
    );
    assert.deepEqual(await productSnapshot(), snapshot);
  });
});

describe('관리자 쓰기 요청의 출처 검사', () => {
  test('다른 출처의 등록·수정은 403이고 데이터는 그대로다', async () => {
    const sku = await createProduct();
    const snapshot = await productSnapshot();
    const attacker = 'https://attacker.example';
    const created = await adminCall('POST', '/admin/products', {
      origin: attacker,
      body: { sku: newSku(), name: '위조', description: '', priceKrw: 1000 },
    });
    assert.equal(created.status, 403);
    const patched = await adminCall('PATCH', `/admin/products/${sku}`, { origin: attacker, body: { active: true } });
    assert.equal(patched.status, 403);
    assert.deepEqual(await productSnapshot(), snapshot);
  });

  test('JSON이 아닌 본문(사전 요청 없이 보낼 수 있는 폼 요청)은 415이고 데이터는 그대로다', async () => {
    const sku = await createProduct();
    const snapshot = await productSnapshot();
    const form = 'application/x-www-form-urlencoded';
    const created = await adminCall('POST', '/admin/products', {
      contentType: form,
      body: `sku=${newSku()}&name=form&description=&priceKrw=1000`,
    });
    assert.equal(created.status, 415);
    const patched = await adminCall('PATCH', `/admin/products/${sku}`, { contentType: 'text/plain', body: '{"active":true}' });
    assert.equal(patched.status, 415);
    assert.deepEqual(await productSnapshot(), snapshot);
  });
});

describe('입력 검증', () => {
  test('중복 SKU는 409이고 기존 상품은 그대로다 (대소문자만 다른 SKU는 400)', async () => {
    const sku = await createProduct();
    const snapshot = await productSnapshot();
    const duplicate = await adminCall('POST', '/admin/products', {
      body: { sku, name: '다른 이름', description: '', priceKrw: 1 },
    });
    assert.equal(duplicate.status, 409);
    const seedDuplicate = await adminCall('POST', '/admin/products', {
      body: { sku: 'MUG-001', name: '시드 중복', description: '', priceKrw: 1 },
    });
    assert.equal(seedDuplicate.status, 409);
    const lower = await adminCall('POST', '/admin/products', {
      body: { sku: sku.toLowerCase(), name: '소문자', description: '', priceKrw: 1 },
    });
    assert.equal(lower.status, 400);
    assert.deepEqual(await productSnapshot(), snapshot);
  });

  test('잘못된 등록 값은 400이고 상품이 생기지 않는다', async () => {
    const snapshot = await productSnapshot();
    const valid = { sku: newSku(), name: '정상 이름', description: '설명', priceKrw: 1000 };
    const cases: unknown[] = [
      { ...valid, name: '' },
      { ...valid, name: '   ' },
      { ...valid, name: '가'.repeat(121) },
      { ...valid, description: '가'.repeat(301) },
      { ...valid, priceKrw: -1 },
      { ...valid, priceKrw: 0 },
      { ...valid, priceKrw: 1000.5 },
      { ...valid, priceKrw: 10_000_001 },
      { ...valid, priceKrw: '1000' },
      { ...valid, priceKrw: null },
      { ...valid, sku: '' },
      { ...valid, sku: 'HAS SPACE' },
      { ...valid, sku: 'A'.repeat(41) },
      { sku: valid.sku, name: valid.name, description: valid.description },
      { ...valid, active: true },
      { ...valid, stock: 10 },
      { ...valid, role: 'ADMIN' },
      [valid],
      'not-an-object',
    ];
    for (const body of cases) {
      const response = await adminCall('POST', '/admin/products', { body });
      assert.equal(response.status, 400, JSON.stringify(body).slice(0, 80));
    }
    const broken = await adminCall('POST', '/admin/products', { body: '{"sku":' });
    assert.equal(broken.status, 400);
    assert.deepEqual(await productSnapshot(), snapshot);
  });

  test('잘못된 수정 값과 SKU·재고 변경 시도는 400이고 상품은 그대로다', async () => {
    const sku = await createProduct();
    const snapshot = await productSnapshot();
    for (const body of [
      {},
      { name: '' },
      { priceKrw: -100 },
      { priceKrw: 99.9 },
      { priceKrw: 10_000_001 },
      { active: 'true' },
      { sku: newSku() },
      { stock: 99 },
      { role: 'ADMIN' },
    ]) {
      const response = await adminCall('PATCH', `/admin/products/${sku}`, { body });
      assert.equal(response.status, 400, JSON.stringify(body));
    }
    assert.deepEqual(await productSnapshot(), snapshot);
  });

  test('없는 상품의 조회·수정은 404다', async () => {
    assert.equal((await adminCall('GET', '/admin/products/ADM-MISSING')).status, 404);
    assert.equal((await adminCall('PATCH', '/admin/products/ADM-MISSING', { body: { active: true } })).status, 404);
  });
});

describe('관리자 목록 페이지 이동·SKU 검색', () => {
  type Page = { items: { sku: string }[]; page: number; pageSize: number; total: number };

  test('201건을 넘어도 페이지 이동으로 전체 상품에, SKU 검색으로 가장 오래된 상품에 도달한다', async () => {
    // 학습용 테스트 데이터: 이 실행 전용 접두어로 205건을 넣어 상품 수를 201건 이상으로 만듭니다.
    const prefix = `ADM-${runId}-BULK`;
    const bulk = Array.from({ length: 205 }, (_, i) => `${prefix}-${String(i + 1).padStart(3, '0')}`);
    await db.query(
      'INSERT INTO products (sku, name, description, price_krw, stock, active) VALUES ?',
      [bulk.map((sku) => [sku, `대량 상품 ${sku}`, '', 1000, 0, false])],
    );
    const [[{ total }]] = await db.execute<RowDataPacket[]>('SELECT COUNT(*) AS total FROM products');
    assert.ok(total > 200, `isolated DB holds ${total} products`);

    const first = await adminCall('GET', '/admin/products');
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('cache-control'), 'no-store');
    assert.equal(first.json.page, 1);
    assert.equal(first.json.total, total);
    assert.ok(first.json.items.length <= first.json.pageSize);
    assert.equal(first.json.items[0].sku, bulk.at(-1), 'newest product comes first');

    // 페이지를 끝까지 넘기면 DB의 모든 상품을 중복 없이 한 번씩 봅니다.
    const seen: string[] = [];
    for (let page = 1; ; page += 1) {
      const response = await adminCall('GET', `/admin/products?page=${page}`);
      assert.equal(response.status, 200);
      const body = response.json as Page;
      if (body.items.length === 0) break;
      seen.push(...body.items.map((item) => item.sku));
    }
    const [all] = await db.execute<RowDataPacket[]>('SELECT sku FROM products');
    assert.equal(seen.length, all.length);
    assert.deepEqual(new Set(seen), new Set(all.map((row) => row.sku)));

    // 검색은 대소문자를 가리지 않는 SKU 부분 일치입니다. 가장 오래된 시드 상품도 찾습니다.
    const oldest = await adminCall('GET', `/admin/products?sku=${prefix.toLowerCase()}-001`);
    assert.equal(oldest.status, 200);
    assert.deepEqual(oldest.json.items.map((item: { sku: string }) => item.sku), [bulk[0]]);
    assert.equal(oldest.json.total, 1);
    const seeded = await adminCall('GET', '/admin/products?sku=MUG-001');
    assert.deepEqual(seeded.json.items.map((item: { sku: string }) => item.sku), ['MUG-001']);
    const partial = await adminCall('GET', `/admin/products?sku=${prefix}&page=5`);
    assert.equal(partial.json.total, 205);
    assert.equal(partial.json.items.length, 205 - 4 * partial.json.pageSize);
    assert.deepEqual((await adminCall('GET', '/admin/products?sku=NO-SUCH-SKU-XYZ')).json.items, []);
  });

  test('잘못된 페이지·검색어는 400이다', async () => {
    for (const query of ['page=0', 'page=-1', 'page=1.5', 'page=abc', 'page=100001', 'sku=MUG%25', 'sku=MUG_001', 'sku=%20', `sku=${'A'.repeat(41)}`]) {
      const response = await adminCall('GET', `/admin/products?${query}`);
      assert.equal(response.status, 400, query);
    }
  });

  test('비로그인·고객은 검색·페이지 요청도 401·403이다', async () => {
    assert.equal((await call('GET', '/admin/products?sku=MUG&page=2')).status, 401);
    assert.equal((await call('GET', '/admin/products?sku=MUG&page=2', { cookie: customer.cookie })).status, 403);
  });
});

describe('관리자 상품 관리 흐름', () => {
  test('목록 → 등록(비공개) → 수정 → 공개 → 비공개가 고객 목록·상세에 반영된다', async () => {
    const listed = await adminCall('GET', '/admin/products');
    assert.equal(listed.status, 200);
    assert.equal(listed.headers.get('cache-control'), 'no-store');
    // 목록은 최근 등록 순 페이지라 시드 상품은 SKU 검색으로 확인합니다.
    const searchSkus = async (sku: string) =>
      (await adminCall('GET', `/admin/products?sku=${sku}`)).json.items.map((item: { sku: string }) => item.sku);
    assert.ok((await searchSkus('HIDDEN-001')).includes('HIDDEN-001'), 'admin list includes private products');
    assert.ok((await searchSkus('MUG-001')).includes('MUG-001'));

    const sku = newSku();
    const created = await adminCall('POST', '/admin/products', {
      body: { sku, name: '  여행용 텀블러  ', description: '보온 보냉 텀블러입니다.', priceKrw: 18000 },
    });
    assert.equal(created.status, 201);
    assert.deepEqual(created.json, {
      sku, name: '여행용 텀블러', description: '보온 보냉 텀블러입니다.', priceKrw: 18000, stock: 0, active: false,
    });
    const customerList = async () =>
      (await call('GET', '/products')).json.items.map((item: { sku: string }) => item.sku);
    assert.ok(!(await customerList()).includes(sku), 'new product starts private');
    assert.equal((await call('GET', `/products/${sku}`)).status, 404);

    const edited = await adminCall('PATCH', `/admin/products/${sku}`, {
      body: { name: '여행용 텀블러 500mL', description: '', priceKrw: 21000 },
    });
    assert.equal(edited.status, 200);
    assert.deepEqual(edited.json, {
      sku, name: '여행용 텀블러 500mL', description: '', priceKrw: 21000, stock: 0, active: false,
    });

    // 재고는 관리자 수정으로 바뀌지 않습니다.
    await db.execute('UPDATE products SET stock = 7 WHERE sku = ?', [sku]);
    const published = await adminCall('PATCH', `/admin/products/${sku}`, { body: { active: true } });
    assert.equal(published.status, 200);
    assert.equal(published.json.active, true);
    assert.equal(published.json.stock, 7);
    assert.ok((await customerList()).includes(sku), 'published product appears in customer list');
    const detail = await call('GET', `/products/${sku}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.json.priceKrw, 21000);

    const same = await adminCall('PATCH', `/admin/products/${sku}`, { body: { active: true } });
    assert.equal(same.status, 200, 'unchanged values still succeed');

    const hidden = await adminCall('PATCH', `/admin/products/${sku}`, { body: { active: false } });
    assert.equal(hidden.status, 200);
    assert.equal(hidden.json.active, false);
    assert.ok(!(await customerList()).includes(sku), 'private product leaves customer list');
    assert.equal((await call('GET', `/products/${sku}`)).status, 404);

    const fetched = await adminCall('GET', `/admin/products/${sku}`);
    assert.equal(fetched.status, 200);
    assert.deepEqual(fetched.json, {
      sku, name: '여행용 텀블러 500mL', description: '', priceKrw: 21000, stock: 7, active: false,
    });
  });
});
