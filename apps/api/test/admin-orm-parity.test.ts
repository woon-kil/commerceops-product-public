/**
 * 관리자 상품 목록·상세 GET의 TypeORM 전환 대조 테스트.
 * 격리 DB(compose test 프로필)에서 전환 전 SQL(아래 reference*, src/admin.ts의 이전 구현을 그대로 옮김)의 결과와
 * 실제 HTTP 응답(상태, 본문, cache-control)이 같은지 봅니다. 다른 테스트 파일도 같은 DB를 쓰므로 건수는 하드코딩하지 않습니다.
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
process.env.RESERVATION_EXPIRY_INTERVAL_MS = '0';
process.env.APP_ORIGIN = 'http://localhost:3000';

const PAGE_SIZE = 50;
const runId = Date.now() % 1_000_000_000;
const prefix = `ORM-${runId}`;

let app: INestApplication;
let base: string;
let db: Connection;
let adminCookie: string;
let customerCookie: string;

async function account(role: 'ADMIN' | 'CUSTOMER') {
  const [user] = await db.execute<ResultSetHeader>(
    `INSERT INTO users (provider, subject, role, last_login_at) VALUES ('test', ?, ?, UTC_TIMESTAMP(3))`,
    [`${prefix}-${role}-${randomBytes(4).toString('hex')}`, role],
  );
  const token = randomBytes(32).toString('base64url');
  await db.execute(`INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, UTC_TIMESTAMP(3) + INTERVAL 1 HOUR)`,
    [createHash('sha256').update(token).digest(), user.insertId]);
  return `co_session=${token}`;
}

async function get(path: string, cookie?: string) {
  const response = await fetch(`${base}/api/v1${path}`, { headers: cookie ? { cookie } : {}, redirect: 'manual' });
  return { status: response.status, cacheControl: response.headers.get('cache-control'), body: await response.json() };
}

// ---- 전환 전 SQL (src/admin.ts의 이전 list·get) ----
const adminColumns = 'sku, name, description, price_krw AS priceKrw, stock, active';
const toProduct = ({ sku, name, description, priceKrw, stock, active }: RowDataPacket) => ({
  sku, name, description, priceKrw, stock, active: Boolean(active),
});

async function referenceList(page: number, sku?: string) {
  const where = sku === undefined ? '' : `WHERE sku LIKE CONCAT('%', ?, '%')`;
  const params = sku === undefined ? [] : [sku];
  const offset = (page - 1) * PAGE_SIZE;
  const [rows] = await db.execute<RowDataPacket[]>(
    `SELECT ${adminColumns} FROM products ${where} ORDER BY id DESC LIMIT ${PAGE_SIZE} OFFSET ${offset}`, params,
  );
  const [[count]] = await db.execute<RowDataPacket[]>(`SELECT COUNT(*) AS total FROM products ${where}`, params);
  return { items: rows.map(toProduct), page, pageSize: PAGE_SIZE, total: Number(count.total) };
}

async function referenceDetail(sku: string) {
  const [rows] = await db.execute<RowDataPacket[]>(`SELECT ${adminColumns} FROM products WHERE sku = ?`, [sku]);
  return rows[0] ? toProduct(rows[0]) : undefined;
}

before(async () => {
  const { createApp } = await import('../src/app');
  app = await createApp();
  app.useLogger(['error']);
  await app.listen(0, '127.0.0.1');
  base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  db = await createConnection({
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.DB_USER,
    password: process.env.DB_PASSWORD, database: process.env.DB_NAME, allowPublicKeyRetrieval: true,
  });
  adminCookie = await account('ADMIN');
  customerCookie = await account('CUSTOMER');
  // 학습용 테스트 데이터: 이 실행 전용 접두어로 53건(한 페이지 50건 + 3건). 공개·비공개, 재고, 빈 설명, 이모지를 섞습니다.
  await db.query('INSERT INTO products (sku, name, description, price_krw, stock, active) VALUES ?', [
    Array.from({ length: 53 }, (_, i) => [
      `${prefix}-${String(i + 1).padStart(3, '0')}`, `대조 상품 ${i + 1}${i % 7 === 0 ? ' 😀' : ''}`,
      i % 5 === 0 ? '' : `설명 ${i + 1}`, 1000 + i, i % 4 === 0 ? 0 : i * 3, i % 2 === 0,
    ]),
  ]);
});

after(async () => {
  await db?.end();
  await app?.close();
});

describe('관리자 상품 목록·상세: TypeORM 응답이 전환 전 SQL 결과와 같다', () => {
  test('전체 목록의 모든 페이지와 범위 밖 페이지', async () => {
    const first = await referenceList(1);
    const lastPage = Math.ceil(first.total / PAGE_SIZE);
    assert.ok(first.total > PAGE_SIZE, `isolated DB holds ${first.total} products`);
    for (let page = 1; page <= lastPage + 1; page += 1) {
      const response = await get(`/admin/products?page=${page}`, adminCookie);
      assert.equal(response.status, 200);
      assert.equal(response.cacheControl, 'no-store');
      assert.deepEqual(response.body, await referenceList(page), `page ${page}`);
    }
    // page를 생략하면 1쪽입니다.
    assert.deepEqual((await get('/admin/products', adminCookie)).body, first);
  });

  test('SKU 부분 검색: 51건 이상의 페이지 경계, 소문자 검색, 범위 밖, 결과 없음', async () => {
    const page1 = await get(`/admin/products?sku=${prefix}`, adminCookie);
    assert.deepEqual(page1.body, await referenceList(1, prefix));
    assert.equal(page1.body.total, 53);
    assert.equal(page1.body.items.length, 50);
    assert.equal(page1.body.items[0].sku, `${prefix}-053`, 'ID 내림차순');
    const page2 = await get(`/admin/products?sku=${prefix.toLowerCase()}&page=2`, adminCookie);
    assert.deepEqual(page2.body, await referenceList(2, prefix));
    assert.deepEqual(page2.body.items.map((item: { sku: string }) => item.sku), [`${prefix}-003`, `${prefix}-002`, `${prefix}-001`]);
    const beyond = await get(`/admin/products?sku=${prefix}&page=3`, adminCookie);
    assert.deepEqual(beyond.body, { items: [], page: 3, pageSize: PAGE_SIZE, total: 53 });
    assert.deepEqual(beyond.body, await referenceList(3, prefix));
    // 중간 일치(-05 → 050~053)와 결과 없음
    assert.deepEqual((await get(`/admin/products?sku=${prefix}-05`, adminCookie)).body, await referenceList(1, `${prefix}-05`));
    const none = await get(`/admin/products?sku=${prefix}-999`, adminCookie);
    assert.deepEqual(none.body, { items: [], page: 1, pageSize: PAGE_SIZE, total: 0 });
    assert.deepEqual(none.body, await referenceList(1, `${prefix}-999`));
  });

  test('상세: 있는 SKU는 같은 필드·자료형, 없는 SKU는 404', async () => {
    for (const n of ['001', '002', '008', '053']) {
      const sku = `${prefix}-${n}`;
      const response = await get(`/admin/products/${sku}`, adminCookie);
      assert.equal(response.status, 200);
      assert.equal(response.cacheControl, 'no-store');
      const body = response.body as Record<string, unknown>;
      assert.deepEqual(Object.keys(body), ['sku', 'name', 'description', 'priceKrw', 'stock', 'active']);
      assert.deepEqual(Object.values(body).map((value) => typeof value), ['string', 'string', 'string', 'number', 'number', 'boolean']);
      assert.deepEqual(body, await referenceDetail(sku));
    }
    const missing = await get(`/admin/products/${prefix}-404`, adminCookie);
    assert.equal(await referenceDetail(`${prefix}-404`), undefined);
    assert.deepEqual([missing.status, missing.body], [404, { message: '상품을 찾을 수 없습니다.', error: 'Not Found', statusCode: 404 }]);
  });

  test('비관리자는 401·403이고 응답 본문은 그대로다', async () => {
    for (const path of ['/admin/products', `/admin/products?sku=${prefix}`, `/admin/products/${prefix}-001`]) {
      const anonymous = await get(path);
      assert.equal(anonymous.status, 401, path);
      assert.equal(anonymous.cacheControl, 'no-store');
      const customer = await get(path, customerCookie);
      assert.deepEqual([customer.status, customer.body],
        [403, { message: '관리자 권한이 필요합니다.', error: 'Forbidden', statusCode: 403 }], path);
      assert.equal(customer.cacheControl, 'no-store');
    }
  });
});
