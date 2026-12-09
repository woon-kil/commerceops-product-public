/**
 * 카카오 로그인·세션 통합 테스트.
 * 격리 DB(compose test 프로필의 tmpfs MySQL)에 연결하고, 테스트 프로세스의 fetch만
 * 카카오 호스트에 대해 대체합니다. 실행 앱 코드에는 공급사 대체 경로가 없습니다.
 */
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { createConnection, Connection, RowDataPacket } from 'mysql2/promise';

// 운영 DB 서비스(db)가 아닌 격리 DB에만 연결합니다.
process.env.DB_HOST = process.env.TEST_DB_HOST ?? 'test-db';
process.env.DB_PORT = process.env.TEST_DB_PORT ?? '3306';
process.env.DB_USER ??= 'commerceops';
process.env.DB_NAME ??= 'commerceops';
process.env.DB_ALLOW_PUBLIC_KEY_RETRIEVAL = '1';
// 주기 만료 작업을 끕니다. 자동 만료는 customer-orders.test.ts에서만 실행해 다른 테스트의 예약 상태와 겹치지 않게 합니다.
process.env.RESERVATION_EXPIRY_INTERVAL_MS = '0';
process.env.KAKAO_REST_API_KEY = 'test-rest-api-key';
process.env.KAKAO_CLIENT_SECRET = 'test-client-secret';
process.env.APP_ORIGIN = 'http://localhost:3000';
process.env.API_PUBLIC_ORIGIN = 'http://localhost:3001';
const REDIRECT_URI = 'http://localhost:3001/api/v1/auth/kakao/callback';

// ---- 테스트용 카카오 응답 ----
const realFetch = globalThis.fetch;
const kakaoUsers = new Map<string, number>(); // 인가 코드 → 카카오 회원번호
const issuedAccess = new Map<string, number>(); // 액세스 토큰 → 카카오 회원번호
let tokenCalls = 0;
const runId = Date.now() % 1_000_000_000;
let codeSeq = 0;

function issueCode(kakaoId: number): string {
  const code = `code-${runId}-${++codeSeq}`;
  kakaoUsers.set(code, kakaoId);
  return code;
}

globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  if (url.origin === 'https://kauth.kakao.com' && url.pathname === '/oauth/token') {
    tokenCalls += 1;
    const form = new URLSearchParams(String(init?.body));
    const valid = init?.method === 'POST'
      && form.get('grant_type') === 'authorization_code'
      && form.get('client_id') === 'test-rest-api-key'
      && form.get('client_secret') === 'test-client-secret'
      && form.get('redirect_uri') === REDIRECT_URI
      && kakaoUsers.has(form.get('code') ?? '');
    if (!valid) return Response.json({ error: 'invalid_grant' }, { status: 400 });
    const code = form.get('code')!;
    issuedAccess.set(`access-${code}`, kakaoUsers.get(code)!);
    kakaoUsers.delete(code); // 실제 공급사처럼 인가 코드는 1회만 교환됩니다.
    return Response.json({ token_type: 'bearer', access_token: `access-${code}`, expires_in: 21599 });
  }
  if (url.origin === 'https://kapi.kakao.com' && url.pathname === '/v2/user/me') {
    const auth = new Headers(init?.headers).get('authorization') ?? '';
    const id = issuedAccess.get(auth.replace(/^Bearer /, ''));
    if (id === undefined) return Response.json({ code: -401 }, { status: 401 });
    return Response.json({ id, connected_at: '2026-12-07T00:00:00Z' });
  }
  if (url.hostname.endsWith('kakao.com')) throw new Error(`Unexpected Kakao request: ${url.pathname}`);
  return realFetch(input, init);
};

// ---- 앱 요청 도우미 ----
let app: INestApplication;
let base: string;
let db: Connection;

function setCookies(response: Response): Map<string, string> {
  const cookies = new Map<string, string>();
  for (const header of response.headers.getSetCookie()) {
    const [pair, ...attributes] = header.split(';');
    const separator = pair.indexOf('=');
    cookies.set(pair.slice(0, separator), [pair.slice(separator + 1), ...attributes].join(';'));
  }
  return cookies;
}

/** 인증 응답은 성공·실패 모두 브라우저와 중간 캐시에 저장되면 안 됩니다. */
function assertNoStore(response: Response) {
  assert.equal(response.headers.get('cache-control'), 'no-store', `${response.status} response must not be cached`);
}

async function startLogin() {
  const response = await realFetch(`${base}/api/v1/auth/kakao/start`, { redirect: 'manual' });
  assert.equal(response.status, 302);
  assertNoStore(response);
  const location = new URL(response.headers.get('location')!);
  const browserValue = setCookies(response).get('co_login')?.split(';')[0];
  assert.ok(browserValue, 'start should set the browser-bound login cookie');
  return { location, state: location.searchParams.get('state')!, browserValue };
}

async function callback(params: Record<string, string>, cookie?: string) {
  const url = new URL(`${base}/api/v1/auth/kakao/callback`);
  url.search = new URLSearchParams(params).toString();
  const response = await realFetch(url, {
    redirect: 'manual',
    headers: cookie ? { cookie } : {},
  });
  assert.equal(response.status, 302);
  assertNoStore(response);
  const session = setCookies(response).get('co_session')?.split(';')[0];
  return { location: response.headers.get('location'), session: session || undefined };
}

async function me(session?: string) {
  const response = await realFetch(`${base}/api/v1/me`, { headers: session ? { cookie: `co_session=${session}` } : {} });
  assertNoStore(response);
  return response;
}

async function sessionCount(kakaoId: number): Promise<number> {
  const [rows] = await db.execute<RowDataPacket[]>(
    `SELECT COUNT(*) AS n FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE u.provider = 'kakao' AND u.subject = ?`,
    [String(kakaoId)],
  );
  return Number(rows[0].n);
}

let kakaoIdSeq = 0;
const newKakaoId = () => runId * 1000 + ++kakaoIdSeq;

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
  await db?.end();
  await app?.close();
});

describe('카카오 로그인 시작', () => {
  test('카카오 인가 URL과 브라우저에 묶인 HttpOnly 쿠키를 발급하고 state는 해시로만 저장한다', async () => {
    const response = await realFetch(`${base}/api/v1/auth/kakao/start`, { redirect: 'manual' });
    const location = new URL(response.headers.get('location')!);
    assert.equal(`${location.origin}${location.pathname}`, 'https://kauth.kakao.com/oauth/authorize');
    assert.equal(location.searchParams.get('client_id'), 'test-rest-api-key');
    assert.equal(location.searchParams.get('redirect_uri'), REDIRECT_URI);
    assert.equal(location.searchParams.get('response_type'), 'code');
    const state = location.searchParams.get('state')!;
    assert.match(state, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(location.searchParams.get('client_secret'), null, 'secret must never reach the browser');

    const cookie = setCookies(response).get('co_login')!;
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Lax/);
    assert.match(cookie, /Path=\/api\/v1\/auth\/kakao/);
    assert.match(cookie, /Max-Age=600/);

    const [rows] = await db.execute<RowDataPacket[]>(
      'SELECT COUNT(*) AS n FROM login_states WHERE state_hash = ?',
      [createHash('sha256').update(state).digest()],
    );
    assert.equal(Number(rows[0].n), 1);
  });

  test('카카오 키가 없으면 로그인만 비활성 안내로 돌려보낸다', async () => {
    const saved = process.env.KAKAO_REST_API_KEY;
    delete process.env.KAKAO_REST_API_KEY;
    try {
      const response = await realFetch(`${base}/api/v1/auth/kakao/start`, { redirect: 'manual' });
      assert.equal(response.status, 302);
      assert.equal(response.headers.get('location'), 'http://localhost:3000/?login=unavailable');
      assertNoStore(response);
      assert.equal(response.headers.getSetCookie().length, 0);
    } finally {
      process.env.KAKAO_REST_API_KEY = saved;
    }
  });
});

describe('콜백 거절 경로', () => {
  test('state가 다른 브라우저 쿠키와 함께 오면 거절하고 인가 코드를 교환하지 않는다', async () => {
    const login = await startLogin();
    const other = await startLogin();
    const calls = tokenCalls;
    const result = await callback({ code: issueCode(newKakaoId()), state: login.state }, `co_login=${other.browserValue}`);
    assert.equal(result.location, 'http://localhost:3000/?login=failed');
    assert.equal(result.session, undefined);
    assert.equal(tokenCalls, calls);
  });

  test('만료된 state는 거절한다', async () => {
    const login = await startLogin();
    await db.execute(
      'UPDATE login_states SET expires_at = UTC_TIMESTAMP(3) - INTERVAL 1 SECOND WHERE state_hash = ?',
      [createHash('sha256').update(login.state).digest()],
    );
    const calls = tokenCalls;
    const result = await callback({ code: issueCode(newKakaoId()), state: login.state }, `co_login=${login.browserValue}`);
    assert.equal(result.location, 'http://localhost:3000/?login=failed');
    assert.equal(result.session, undefined);
    assert.equal(tokenCalls, calls);
  });

  test('발급하지 않은 state, state 누락, 로그인 쿠키 누락을 거절한다', async () => {
    const login = await startLogin();
    const cookie = `co_login=${login.browserValue}`;
    const code = issueCode(newKakaoId());
    const calls = tokenCalls;
    for (const [params, sentCookie] of [
      [{ code, state: 'A'.repeat(43) }, cookie],
      [{ code }, cookie],
      [{ code, state: login.state }, undefined],
    ] as const) {
      const result = await callback(params, sentCookie);
      assert.equal(result.location, 'http://localhost:3000/?login=failed');
      assert.equal(result.session, undefined);
    }
    assert.equal(tokenCalls, calls);
  });

  test('사용자가 동의를 취소한 콜백(error=access_denied)은 실패 안내로 보낸다', async () => {
    const login = await startLogin();
    const calls = tokenCalls;
    const result = await callback(
      { error: 'access_denied', error_description: 'User denied access', state: login.state },
      `co_login=${login.browserValue}`,
    );
    assert.equal(result.location, 'http://localhost:3000/?login=failed');
    assert.equal(result.session, undefined);
    assert.equal(tokenCalls, calls);
  });

  test('카카오 회원번호가 안전한 정수 범위를 넘으면 세션을 발급하지 않는다', async () => {
    const login = await startLogin();
    const result = await callback(
      { code: issueCode(2 ** 60), state: login.state },
      `co_login=${login.browserValue}`,
    );
    assert.equal(result.location, 'http://localhost:3000/?login=failed');
    assert.equal(result.session, undefined);
  });
});

describe('세션 수명', () => {
  test('정상 콜백 → 고객 세션 → /me 200 → 로그아웃 204 → 같은 세션의 /me 401', async () => {
    const kakaoId = newKakaoId();
    const login = await startLogin();
    const result = await callback({ code: issueCode(kakaoId), state: login.state }, `co_login=${login.browserValue}`);
    assert.equal(result.location, 'http://localhost:3000/');
    assert.match(result.session!, /^[A-Za-z0-9_-]{43}$/);

    const profile = await me(result.session);
    assert.equal(profile.status, 200);
    const body = await profile.json();
    assert.equal(body.provider, 'kakao');
    assert.equal(body.role, 'CUSTOMER');
    assert.equal(typeof body.userId, 'number');

    const [users] = await db.execute<RowDataPacket[]>(
      "SELECT role FROM users WHERE provider = 'kakao' AND subject = ?",
      [String(kakaoId)],
    );
    assert.deepEqual(users.map((row) => row.role), ['CUSTOMER']);

    const savedSession = result.session!;
    const logout = await realFetch(`${base}/api/v1/auth/logout`, {
      method: 'POST',
      headers: { cookie: `co_session=${savedSession}`, origin: 'http://localhost:3000' },
    });
    assert.equal(logout.status, 204);
    assertNoStore(logout);
    assert.match(logout.headers.getSetCookie().join('\n'), /co_session=; Path=\/; Max-Age=0/);
    assert.equal((await me(savedSession)).status, 401);
    assert.equal(await sessionCount(kakaoId), 0);
  });

  test('같은 카카오 회원은 다시 로그인해도 같은 고객 계정으로 식별된다', async () => {
    const kakaoId = newKakaoId();
    const ids: number[] = [];
    for (let i = 0; i < 2; i += 1) {
      const login = await startLogin();
      const result = await callback({ code: issueCode(kakaoId), state: login.state }, `co_login=${login.browserValue}`);
      ids.push((await (await me(result.session)).json()).userId);
    }
    assert.equal(ids[0], ids[1]);
  });

  test('만료된 세션은 /me 401', async () => {
    const login = await startLogin();
    const result = await callback({ code: issueCode(newKakaoId()), state: login.state }, `co_login=${login.browserValue}`);
    assert.equal((await me(result.session)).status, 200);
    await db.execute(
      'UPDATE sessions SET expires_at = UTC_TIMESTAMP(3) - INTERVAL 1 SECOND WHERE token_hash = ?',
      [createHash('sha256').update(result.session!).digest()],
    );
    assert.equal((await me(result.session)).status, 401);
  });

  test('세션 쿠키가 없거나 형식이 틀리거나 모르는 값이면 /me는 401', async () => {
    assert.equal((await me()).status, 401);
    assert.equal((await me('not-a-token')).status, 401);
    assert.equal((await me('B'.repeat(43))).status, 401);
  });

  test('다른 출처의 로그아웃 요청은 403이고 세션은 유지된다', async () => {
    const login = await startLogin();
    const result = await callback({ code: issueCode(newKakaoId()), state: login.state }, `co_login=${login.browserValue}`);
    const response = await realFetch(`${base}/api/v1/auth/logout`, {
      method: 'POST',
      headers: { cookie: `co_session=${result.session}`, origin: 'https://attacker.example' },
    });
    assert.equal(response.status, 403);
    assertNoStore(response);
    assert.equal((await me(result.session)).status, 200);
  });
});

describe('state 일회성', () => {
  test('성공한 state를 다시 쓰면 거절하고 세션을 추가 발급하지 않는다', async () => {
    const kakaoId = newKakaoId();
    const login = await startLogin();
    const cookie = `co_login=${login.browserValue}`;
    const first = await callback({ code: issueCode(kakaoId), state: login.state }, cookie);
    assert.ok(first.session);
    const calls = tokenCalls;
    const replay = await callback({ code: issueCode(kakaoId), state: login.state }, cookie);
    assert.equal(replay.location, 'http://localhost:3000/?login=failed');
    assert.equal(replay.session, undefined);
    assert.equal(tokenCalls, calls);
    assert.equal(await sessionCount(kakaoId), 1);
  });

  test('같은 state로 동시에 콜백 2건이 와도 인가 코드 교환과 세션 발급은 1건뿐이다', async () => {
    const kakaoId = newKakaoId();
    const login = await startLogin();
    const cookie = `co_login=${login.browserValue}`;
    const calls = tokenCalls;
    const results = await Promise.all([
      callback({ code: issueCode(kakaoId), state: login.state }, cookie),
      callback({ code: issueCode(kakaoId), state: login.state }, cookie),
    ]);
    assert.equal(results.filter((r) => r.session).length, 1);
    assert.equal(results.filter((r) => r.location === 'http://localhost:3000/?login=failed').length, 1);
    assert.equal(tokenCalls - calls, 1);
    assert.equal(await sessionCount(kakaoId), 1);
  });
});

describe('공개 상품 API 캐시 정책', () => {
  test('상품 목록·상세·없는 상품 응답에는 인증용 no-store를 붙이지 않는다', async () => {
    for (const [path, status] of [
      ['/api/v1/products', 200],
      ['/api/v1/products/MUG-001', 200],
      ['/api/v1/products/MISSING-001', 404],
    ] as const) {
      const response = await realFetch(`${base}${path}`);
      assert.equal(response.status, status, path);
      assert.equal(response.headers.get('cache-control'), null, `${path} keeps its existing cache policy`);
    }
  });
});
