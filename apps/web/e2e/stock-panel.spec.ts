/**
 * 관리자 재고 조정 화면 e2e. 실제 web·api·MySQL에서 실행하고, 실패는 브라우저→Next Server Action 요청을 가로채 만듭니다.
 * 저장 요청은 본문에 requestId가 있는 Server Action POST, 조회 요청은 그 밖의 Server Action POST입니다.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { expect, test, type Page, type Request, type Route } from '@playwright/test';
import { createConnection, type Connection, type ResultSetHeader, type RowDataPacket } from 'mysql2/promise';

const runId = Date.now() % 1_000_000_000;
const SHOTS = process.env.E2E_SCREENSHOT_DIR ?? 'test-results/screens';
let db: Connection;
let seq = 0;

test.beforeAll(async () => {
  mkdirSync(SHOTS, { recursive: true });
  db = await createConnection({
    host: process.env.DB_HOST ?? 'db', port: Number(process.env.DB_PORT ?? '3306'),
    user: process.env.DB_USER ?? 'commerceops', password: process.env.DB_PASSWORD, database: process.env.DB_NAME ?? 'commerceops',
    allowPublicKeyRetrieval: true,
  });
});
test.afterAll(async () => { await db?.end(); });

async function adminSession(page: Page, role: 'ADMIN' | 'CUSTOMER' = 'ADMIN') {
  const [user] = await db.execute<ResultSetHeader>(
    `INSERT INTO users (provider, subject, role, last_login_at) VALUES ('test', ?, ?, UTC_TIMESTAMP(3))`,
    [`E2E-${runId}-${randomBytes(4).toString('hex')}`, role],
  );
  const token = randomBytes(32).toString('base64url');
  await db.execute(`INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, UTC_TIMESTAMP(3) + INTERVAL 1 HOUR)`,
    [createHash('sha256').update(token).digest(), user.insertId]);
  await page.context().addCookies([{ name: 'co_session', value: token, url: test.info().project.use.baseURL! }]);
  return user.insertId;
}

async function product(stock: number) {
  const sku = `E2E-${runId}-${++seq}`;
  await db.execute(`INSERT INTO products (sku, name, description, price_krw, stock, active) VALUES (?, 'E2E 재고 상품', '', 1000, ?, FALSE)`, [sku, stock]);
  return sku;
}

async function dbState(sku: string) {
  const [[row]] = await db.execute<RowDataPacket[]>('SELECT id, stock FROM products WHERE sku = ?', [sku]);
  const [[count]] = await db.execute<RowDataPacket[]>('SELECT COUNT(*) AS n FROM stock_adjustments WHERE product_id = ?', [row.id]);
  return { stock: Number(row.stock), history: Number(count.n) };
}

const isAction = (request: Request) => request.method() === 'POST' && request.headers()['next-action'] !== undefined;
const isSave = (request: Request) => isAction(request) && (request.postData() ?? '').includes('requestId');
const isLoad = (request: Request) => isAction(request) && !(request.postData() ?? '').includes('requestId');

/** 저장 Server Action POST 수를 셉니다. */
function countSaves(page: Page) {
  const saves: string[] = [];
  page.on('request', (request) => { if (isSave(request)) saves.push(request.postData() ?? ''); });
  return saves;
}

async function open(page: Page, sku: string) {
  await page.goto(`/admin/products/${sku}`);
  await expect(page.getByTestId('current-stock')).toBeVisible();
}

async function fill(page: Page, delta: string, reason: string) {
  await page.getByLabel('증감 수량').fill(delta);
  await page.getByLabel('조정 사유').fill(reason);
}

/** Next의 경로 안내(role=alert)·헤더(role=status)와 섞이지 않게 재고 영역 안에서만 찾습니다. */
const panel = (page: Page) => page.locator('.stock-ui');

const shot = (page: Page, name: string) => page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });

test('정상 저장: 재고와 이력이 다시 조회되고, 데스크톱·390px 화면이 넘치지 않는다', async ({ page }) => {
  await adminSession(page);
  const sku = await product(5);
  await open(page, sku);
  await shot(page, '01-initial-desktop');
  await fill(page, '-2', '  파손 2개 ');
  await page.getByRole('button', { name: '재고 반영' }).click();
  await expect(panel(page).getByRole('status')).toContainText('재고를 반영했습니다: 5개 → 3개 (-2, 파손 2개)');
  await expect(page.getByTestId('current-stock')).toHaveText('3개');
  await expect(page.getByRole('table', { name: '최근 재고 조정 이력' })).toContainText('파손 2개');
  await expect(page.getByLabel('증감 수량')).toHaveValue('');
  expect(await dbState(sku)).toEqual({ stock: 3, history: 1 });
  await shot(page, '02-saved-desktop');
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await shot(page, '03-saved-390');
});

test('잘못된 입력: 클라이언트에서 거절하고 저장 요청을 보내지 않는다', async ({ page }) => {
  await adminSession(page);
  const sku = await product(5);
  const saves = countSaves(page);
  await open(page, sku);
  for (const [delta, reason, message] of [
    ['0', '사유', '증감 수량은 0이 아닌'],
    ['1.5', '사유', '증감 수량은 0이 아닌'],
    ['1000001', '사유', '증감 수량은 0이 아닌'],
    ['1', '   ', '조정 사유는 앞뒤 공백을 뺀 1~200자'],
    ['1', '😀'.repeat(201), '조정 사유는 앞뒤 공백을 뺀 1~200자'],
  ]) {
    await fill(page, delta, reason);
    await page.getByRole('button', { name: '재고 반영' }).click();
    await expect(page.getByText(message)).toBeVisible();
  }
  await shot(page, '04-invalid-desktop');
  // 이모지 200자는 브라우저 입력에서 잘리지 않고(maxLength 없음) 통과해 저장된다.
  await fill(page, '1', '😀'.repeat(200));
  await page.getByRole('button', { name: '재고 반영' }).click();
  await expect(panel(page).getByRole('status')).toContainText('5개 → 6개');
  expect(saves).toHaveLength(1);
  expect(await dbState(sku)).toEqual({ stock: 6, history: 1 });
});

test('권한 거부: 화면을 연 뒤 관리자 역할을 회수하면 저장이 403으로 거절되고 DB는 그대로다', async ({ page }) => {
  const userId = await adminSession(page);
  const sku = await product(5);
  await open(page, sku);
  await db.execute(`UPDATE users SET role = 'CUSTOMER' WHERE id = ?`, [userId]);
  await fill(page, '-1', '권한 회수 뒤');
  await page.getByRole('button', { name: '재고 반영' }).click();
  await expect(panel(page).getByRole('alert').first()).toContainText('관리자 권한이 필요합니다.');
  await expect(page.getByLabel('증감 수량')).toHaveValue('-1');
  expect(await dbState(sku)).toEqual({ stock: 5, history: 0 });
  await shot(page, '05-forbidden-desktop');
});

test('중복 클릭: 빠르게 두 번 눌러도 저장 요청은 한 번이고 한 번만 반영된다', async ({ page }) => {
  await adminSession(page);
  const sku = await product(5);
  const saves = countSaves(page);
  await open(page, sku);
  await fill(page, '-1', '중복 클릭');
  await page.getByRole('button', { name: '재고 반영' }).dblclick();
  await expect(panel(page).getByRole('status')).toContainText('5개 → 4개');
  expect(saves).toHaveLength(1);
  expect(await dbState(sku)).toEqual({ stock: 4, history: 1 });
});

for (const applied of [true, false]) {
  test(`결과 미확인(서버 ${applied ? '반영됨' : '미도달'}) 뒤 같은 요청 ID·내용으로만 재시도하고 실제 결과를 표시한다`, async ({ page }) => {
    await adminSession(page);
    const sku = await product(5);
    const saves = countSaves(page);
    await open(page, sku);
    let dropped = false;
    await page.route(`**/admin/products/${sku}`, async (route: Route, request: Request) => {
      if (!dropped && isSave(request)) {
        dropped = true;
        if (applied) await route.fetch(); // 서버는 처리를 끝내고, 브라우저는 응답을 받지 못합니다.
        return route.abort('connectionreset');
      }
      return route.fallback();
    });
    await fill(page, '-2', `미확인 ${applied}`);
    await page.getByRole('button', { name: '재고 반영' }).click();
    await expect(panel(page).getByRole('alert')).toContainText('반영되었을 수 있습니다');
    await expect(page.getByLabel('증감 수량')).toHaveAttribute('readonly', '');
    expect(await dbState(sku)).toEqual(applied ? { stock: 3, history: 1 } : { stock: 5, history: 0 });
    if (applied) await shot(page, '06-unconfirmed-desktop');
    // 입력을 바꾸려 해도 고정돼 있고, 재시도는 처음 보낸 내용으로만 갑니다.
    await page.getByLabel('조정 사유').fill('바꾼 사유', { force: true }).catch(() => undefined);
    await page.getByRole('button', { name: '같은 내용으로 다시 반영' }).click();
    await expect(panel(page).getByRole('status')).toContainText(applied ? '이미 반영된 요청을 확인했습니다: 5개 → 3개' : '재고를 반영했습니다: 5개 → 3개');
    await expect(page.getByTestId('current-stock')).toHaveText('3개');
    expect(saves).toHaveLength(2);
    expect(saves[1]).toBe(saves[0]);
    expect(await dbState(sku)).toEqual({ stock: 3, history: 1 });
    if (applied) {
      await shot(page, '07-retry-replayed-desktop');
      await page.setViewportSize({ width: 390, height: 844 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      await shot(page, '08-retry-replayed-390');
    }
  });
}

test('미확인 뒤 재시도가 403이면 미확인·잠금을 유지하고, 권한을 복구해 같은 ID·내용으로 다시 보내면 한 번만 반영된다', async ({ page }) => {
  const userId = await adminSession(page);
  const sku = await product(5);
  const saves = countSaves(page);
  await open(page, sku);
  let dropped = false;
  await page.route(`**/admin/products/${sku}`, async (route: Route, request: Request) => {
    if (!dropped && isSave(request)) {
      dropped = true;
      await route.fetch(); // 서버는 반영하고, 브라우저는 응답을 받지 못합니다.
      return route.abort('connectionreset');
    }
    return route.fallback();
  });
  await fill(page, '-2', '  응답 유실 뒤 권한 회수 ');
  await page.getByRole('button', { name: '재고 반영' }).click();
  await expect(panel(page).getByRole('alert')).toContainText('반영되었을 수 있습니다');
  expect(await dbState(sku)).toEqual({ stock: 3, history: 1 });

  await db.execute(`UPDATE users SET role = 'CUSTOMER' WHERE id = ?`, [userId]);
  await page.getByRole('button', { name: '같은 내용으로 다시 반영' }).click();
  await expect(page.getByTestId('stock-retry-error')).toContainText('관리자 권한이 필요합니다.');
  await expect(panel(page).getByRole('alert').first()).toContainText('반영되었을 수 있습니다');
  await expect(page.getByLabel('증감 수량')).toHaveAttribute('readonly', '');
  await expect(page.getByLabel('조정 사유')).toHaveAttribute('readonly', '');
  await expect(page.getByLabel('증감 수량')).toHaveValue('-2');
  await expect(page.getByLabel('조정 사유')).toHaveValue('응답 유실 뒤 권한 회수');
  await expect(page.getByRole('button', { name: '같은 내용으로 다시 반영' })).toBeEnabled();
  expect(await dbState(sku)).toEqual({ stock: 3, history: 1 });
  await shot(page, '11-retry-forbidden-desktop');

  await db.execute(`UPDATE users SET role = 'ADMIN' WHERE id = ?`, [userId]);
  await page.getByRole('button', { name: '같은 내용으로 다시 반영' }).click();
  await expect(panel(page).getByRole('status')).toContainText('이미 반영된 요청을 확인했습니다: 5개 → 3개 (-2, 응답 유실 뒤 권한 회수)');
  await expect(page.getByTestId('stock-retry-error')).toHaveCount(0);
  await expect(page.getByTestId('current-stock')).toHaveText('3개');
  await expect(page.getByLabel('증감 수량')).not.toHaveAttribute('readonly', '');
  await expect(page.getByLabel('증감 수량')).toHaveValue('');
  expect(saves).toHaveLength(3);
  expect(saves[1]).toBe(saves[0]);
  expect(saves[2]).toBe(saves[0]);
  expect(await dbState(sku)).toEqual({ stock: 3, history: 1 });
});

test('응답 대기 중에는 수량·사유를 바꿀 수 없고 Enter로도 보내지 않으며, 미확인 뒤 재전송 값은 잠긴 값과 같다', async ({ page }) => {
  await adminSession(page);
  const sku = await product(5);
  const saves = countSaves(page);
  await open(page, sku);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let first = true;
  await page.route(`**/admin/products/${sku}`, async (route: Route, request: Request) => {
    if (first && isSave(request)) {
      first = false;
      await route.fetch(); // 서버는 반영합니다. 브라우저 쪽 응답은 붙잡아 두었다가 끊습니다.
      await held;
      return route.abort('connectionreset');
    }
    return route.fallback();
  });
  const delta = page.getByLabel('증감 수량');
  const reason = page.getByLabel('조정 사유');
  /** 잠긴 입력에 키보드로 고쳐 쓰고 Enter를 눌러 봅니다. */
  async function tryEdit() {
    await reason.focus();
    await page.keyboard.type(' 바꿈');
    await page.keyboard.press('Enter');
    await delta.focus();
    await page.keyboard.press('Backspace');
    await page.keyboard.type('9');
    await page.keyboard.press('Enter');
  }
  await fill(page, '-1', '대기 중 편집 시도');
  await page.getByRole('button', { name: '재고 반영' }).click();
  await expect(page.getByRole('button', { name: '반영 중…' })).toBeDisabled();
  await expect(delta).toHaveAttribute('readonly', '');
  await expect(reason).toHaveAttribute('readonly', '');
  await tryEdit();
  await expect(delta).toHaveValue('-1');
  await expect(reason).toHaveValue('대기 중 편집 시도');
  expect(saves).toHaveLength(1);

  release();
  await expect(panel(page).getByRole('alert')).toContainText('반영되었을 수 있습니다');
  await tryEdit();
  await page.waitForTimeout(500); // Enter가 요청을 만들었다면 이 사이에 잡힙니다.
  await expect(delta).toHaveValue('-1');
  await expect(reason).toHaveValue('대기 중 편집 시도');
  expect(saves).toHaveLength(1);
  expect(await dbState(sku)).toEqual({ stock: 4, history: 1 });

  await page.getByRole('button', { name: '같은 내용으로 다시 반영' }).click();
  await expect(panel(page).getByRole('status')).toContainText('이미 반영된 요청을 확인했습니다: 5개 → 4개 (-1, 대기 중 편집 시도)');
  expect(saves).toHaveLength(2);
  expect(saves[1]).toBe(saves[0]);
  expect(saves[0]).toContain('대기 중 편집 시도');
  expect(saves[0]).not.toContain('바꿈');
  expect(await dbState(sku)).toEqual({ stock: 4, history: 1 });
});

test('저장 후 재조회 실패: 저장 결과와 조회 실패를 따로 표시하고, 다시 불러오면 최신 값이 보인다', async ({ page }) => {
  await adminSession(page);
  const sku = await product(5);
  await open(page, sku);
  let failLoads = true;
  await page.route(`**/admin/products/${sku}`, (route: Route, request: Request) =>
    failLoads && isLoad(request) ? route.abort('connectionreset') : route.fallback());
  await fill(page, '3', '입고 3개');
  await page.getByRole('button', { name: '재고 반영' }).click();
  await expect(panel(page).getByRole('status')).toContainText('재고를 반영했습니다: 5개 → 8개');
  await expect(page.getByTestId('stock-load-error')).toContainText('최신 재고·이력을 불러오지 못했습니다');
  await expect(page.getByTestId('stock-load-error')).toContainText('이전에 불러온 값');
  await expect(page.getByTestId('current-stock')).toHaveText('5개');
  expect(await dbState(sku)).toEqual({ stock: 8, history: 1 });
  await shot(page, '09-refetch-failed-desktop');
  await page.setViewportSize({ width: 390, height: 844 });
  await shot(page, '10-refetch-failed-390');
  failLoads = false;
  await page.getByRole('button', { name: '다시 불러오기' }).click();
  await expect(page.getByTestId('current-stock')).toHaveText('8개');
  await expect(page.getByTestId('stock-load-error')).toHaveCount(0);
});
