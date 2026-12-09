/**
 * 관리자 재고 조정 API를 Jest로 검증합니다. 서비스를 mock하지 않고 실제 앱과 격리 DB(compose test 프로필의 tmpfs MySQL)를
 * 쓰며, 모든 응답의 상태 코드와 본문이 커밋된 OpenAPI 명세(docs/openapi/stock-adjustments.openapi.json)와 맞는지도 확인합니다.
 * node:test의 stock.test.ts와 같은 DB를 쓰므로 이 실행 전용 JST- 접두어 상품만 씁니다.
 */
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { createConnection, Connection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { documentedMismatch, loadSpec, requestViolations } from './openapi-check';

process.env.DB_HOST = process.env.TEST_DB_HOST ?? 'test-db';
process.env.DB_PORT = process.env.TEST_DB_PORT ?? '3306';
process.env.DB_USER ??= 'commerceops';
process.env.DB_NAME ??= 'commerceops';
process.env.DB_ALLOW_PUBLIC_KEY_RETRIEVAL = '1';
process.env.RESERVATION_EXPIRY_INTERVAL_MS = '0';
process.env.APP_ORIGIN = 'http://localhost:3000';

const APP_ORIGIN = 'http://localhost:3000';
const SPEC_PATH = '/api/v1/admin/products/{sku}/stock-adjustments';
const spec = loadSpec();
const runId = Date.now() % 1_000_000_000;
let skuSeq = 0;

let app: INestApplication;
let base: string;
let db: Connection;
let admin: { userId: number; cookie: string };
let customer: { userId: number; cookie: string };

const sha256 = (value: string) => createHash('sha256').update(value).digest();

async function createAccount(role: 'ADMIN' | 'CUSTOMER') {
  const [user] = await db.execute<ResultSetHeader>(
    `INSERT INTO users (provider, subject, role, last_login_at) VALUES ('test', ?, ?, UTC_TIMESTAMP(3))`,
    [`JST-${role}-${runId}-${randomBytes(4).toString('hex')}`, role],
  );
  const token = randomBytes(32).toString('base64url');
  await db.execute(
    `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, UTC_TIMESTAMP(3) + INTERVAL 1 HOUR)`,
    [sha256(token), user.insertId],
  );
  return { userId: user.insertId, cookie: `co_session=${token}` };
}

async function product(stock: number) {
  const sku = `JST-${runId}-${++skuSeq}`;
  await db.execute(
    `INSERT INTO products (sku, name, description, price_krw, stock, active) VALUES (?, 'Jest 재고 상품', '', 1000, ?, TRUE)`,
    [sku, stock],
  );
  return sku;
}

async function dbState(sku: string) {
  const [[row]] = await db.execute<RowDataPacket[]>('SELECT id, stock FROM products WHERE sku = ?', [sku]);
  const [[count]] = await db.execute<RowDataPacket[]>('SELECT COUNT(*) AS n FROM stock_adjustments WHERE product_id = ?', [row.id]);
  return { stock: Number(row.stock), history: Number(count.n) };
}

interface Call {
  cookie?: string;
  origin?: string;
  contentType?: string;
  body?: unknown;
}

/** 요청을 보내고, 응답이 명세에 적힌 상태 코드·스키마와 맞는지 바로 확인합니다. */
async function call(method: 'get' | 'post', sku: string, options: Call = {}) {
  const headers: Record<string, string> = {};
  if (options.cookie) headers.cookie = options.cookie;
  if (options.origin) headers.origin = options.origin;
  let body: string | undefined;
  if (options.body !== undefined) {
    headers['content-type'] = options.contentType ?? 'application/json';
    body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
  }
  const response = await fetch(`${base}/api/v1/admin/products/${sku}/stock-adjustments`, {
    method: method.toUpperCase(), headers, body, redirect: 'manual',
  });
  const text = await response.text();
  const json = text ? JSON.parse(text) : undefined;
  expect(documentedMismatch(spec, SPEC_PATH, method, response.status, json)).toEqual([]);
  return { status: response.status, json };
}

const adjust = (sku: string, body: unknown, options: Call = {}) =>
  call('post', sku, { cookie: admin.cookie, origin: APP_ORIGIN, body, ...options });

beforeAll(async () => {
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

afterAll(async () => {
  await db?.end();
  await app?.close();
});

describe('정상 조정', () => {
  test('재고 5개에서 -2 조정하면 201과 조정 결과를 돌려주고, 재고·이력이 함께 바뀐다', async () => {
    const sku = await product(5);
    const requestId = randomUUID();
    const created = await adjust(sku, { requestId, delta: -2, reason: '파손 2개' });
    expect(created.status).toBe(201);
    expect(created.json).toEqual({
      adjustment: {
        id: expect.any(Number), sku, delta: -2, stockBefore: 5, stockAfter: 3, reason: '파손 2개',
        adminUserId: admin.userId, createdAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
      },
      replayed: false,
    });
    expect(await dbState(sku)).toEqual({ stock: 3, history: 1 });

    const history = await call('get', sku, { cookie: admin.cookie });
    expect(history.status).toBe(200);
    expect(history.json).toEqual({ sku, stock: 3, items: [created.json.adjustment] });
  });

  test('같은 요청을 재전송하면 200과 기존 결과(replayed: true)를 돌려주고 한 번만 반영된다', async () => {
    const sku = await product(5);
    const body = { requestId: randomUUID(), delta: 4, reason: '입고 4개' };
    const first = await adjust(sku, body);
    const again = await adjust(sku, body);
    expect([first.status, again.status]).toEqual([201, 200]);
    expect(again.json).toEqual({ adjustment: first.json.adjustment, replayed: true });
    expect(await dbState(sku)).toEqual({ stock: 9, history: 1 });
  });
});

describe('잘못된 입력', () => {
  test('규칙에 맞지 않는 값·알 수 없는 항목·배열 본문은 400이고 재고·이력은 그대로다', async () => {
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
      [valid],
    ]) {
      const response = await adjust(sku, body);
      expect({ body, status: response.status }).toEqual({ body, status: 400 });
    }
    expect(await dbState(sku)).toEqual({ stock: 5, history: 0 });
  });

  test('reason 경계값은 명세 판정과 실제 HTTP 결과가 같고, 명세의 pattern은 제한 시간 안에 끝난다', async () => {
    const sku = await product(5);
    const cases: { name: string; reason: string; saved?: string }[] = [
      { name: '공백만', reason: '   ' },
      { name: '공백·줄바꿈만', reason: '\t\n ' },
      { name: '일반 문자 200자', reason: 'a'.repeat(200), saved: 'a'.repeat(200) },
      { name: '일반 문자 201자', reason: 'a'.repeat(201) },
      // 서로게이트 쌍 문자도 서버처럼 코드 포인트 하나로 셉니다(UTF-16 길이 400).
      { name: '이모지 200자', reason: '😀'.repeat(200), saved: '😀'.repeat(200) },
      { name: '이모지 201자', reason: '😀'.repeat(201) },
      { name: '혼합 200자 + 앞뒤 공백', reason: ` \t${'a가😀'.repeat(66)}ab \n`, saved: `${'a가😀'.repeat(66)}ab` },
      { name: '혼합 201자 + 앞뒤 공백', reason: ` \t${'a가😀'.repeat(67)} \n` },
    ];

    // 정규식이 되짚기로 멈추면 테스트 프로세스가 함께 멈추므로, 먼저 별도 프로세스에서 제한 시간을 두고 판정합니다.
    const pattern = spec.components.schemas.StockAdjustmentRequest.properties.reason.pattern as string;
    const child = spawnSync(process.execPath, ['-e', `
      const { pattern, reasons } = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
      const re = new RegExp(pattern);
      process.stdout.write(JSON.stringify(reasons.map((reason) => re.test(reason))));
    `], { input: JSON.stringify({ pattern, reasons: cases.map((c) => c.reason) }), encoding: 'utf8', timeout: 5_000 });
    expect({ error: child.error?.message, signal: child.signal, status: child.status }).toEqual({ error: undefined, signal: null, status: 0 });
    const matched: boolean[] = JSON.parse(child.stdout);

    const results = [];
    for (const [index, { name, reason, saved }] of cases.entries()) {
      const body = { requestId: randomUUID(), delta: 1, reason };
      const response = await adjust(sku, body);
      results.push({
        name,
        specValid: matched[index],
        requestViolations: requestViolations(spec, SPEC_PATH, 'post', body),
        status: response.status,
        saved: response.json.adjustment?.reason,
      });
    }
    expect(results).toEqual(cases.map(({ name, saved }) => ({
      name,
      specValid: saved !== undefined,
      requestViolations: saved !== undefined ? [] : ['$.reason: pattern 불일치'],
      status: saved !== undefined ? 201 : 400,
      saved,
    })));
    expect(await dbState(sku)).toEqual({ stock: 8, history: 3 });
  });

  test('재고보다 많이 빼면 409, 없는 상품은 404이고 재고·이력은 그대로다', async () => {
    const sku = await product(1);
    expect((await adjust(sku, { requestId: randomUUID(), delta: -2, reason: '초과 차감' })).status).toBe(409);
    expect(await dbState(sku)).toEqual({ stock: 1, history: 0 });
    expect((await adjust(`JST-${runId}-NONE`, { requestId: randomUUID(), delta: 1, reason: '없음' })).status).toBe(404);
    expect((await call('get', `JST-${runId}-NONE`, { cookie: admin.cookie })).status).toBe(404);
  });
});

describe('저장 실패', () => {
  test('이력 INSERT가 실패하면 미반영 확정 503(outcome 없음)이고 재고·이력은 그대로다', async () => {
    const sku = await product(5);
    const failReason = `Jest 실패 주입 ${runId}`;
    const trigger = `jst_fail_${runId}`;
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
      const failed = await adjust(sku, { requestId: randomUUID(), delta: -2, reason: failReason });
      expect(failed.status).toBe(503);
      expect(failed.json).not.toHaveProperty('outcome');
      expect(await dbState(sku)).toEqual({ stock: 5, history: 0 });
    } finally {
      await root.query(`DROP TRIGGER IF EXISTS ${trigger}`);
      await root.end();
    }
  });
});

describe('관리자 권한 거부', () => {
  test('비로그인 401, 고객 계정 403, 다른 Origin 403, JSON이 아니면 415이고 재고·이력은 그대로다', async () => {
    const sku = await product(5);
    const body = { requestId: randomUUID(), delta: -1, reason: '거절 확인' };
    expect((await call('post', sku, { origin: APP_ORIGIN, body })).status).toBe(401);
    expect((await call('get', sku)).status).toBe(401);
    expect((await call('post', sku, { cookie: customer.cookie, origin: APP_ORIGIN, body })).status).toBe(403);
    expect((await call('get', sku, { cookie: customer.cookie })).status).toBe(403);
    expect((await adjust(sku, body, { origin: 'https://attacker.example' })).status).toBe(403);
    expect((await adjust(sku, JSON.stringify(body), { contentType: 'text/plain' })).status).toBe(415);
    expect(await dbState(sku)).toEqual({ stock: 5, history: 0 });
  });
});
