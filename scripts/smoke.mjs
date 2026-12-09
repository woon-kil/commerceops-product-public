import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

const api = process.env.API_URL ?? 'http://127.0.0.1:3001';
const web = process.env.WEB_URL ?? 'http://127.0.0.1:3000';

async function get(origin, path) {
  const deadline = Date.now() + 30000;
  while (true) {
    try {
      const response = await fetch(new URL(path, origin), { signal: AbortSignal.timeout(5000) });
      if (response.ok) return response;
      throw new Error(`HTTP ${response.status}`);
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await delay(500);
    }
  }
}

const { items } = await (await get(api, '/api/v1/products')).json();
assert.deepEqual(items.map(({ sku, name, priceKrw, stock }) => [sku, name, priceKrw, stock]), [
  ['MUG-001', '데일리 머그', 12000, 5],
  ['BAG-001', '라이트 캔버스백', 24000, 8],
  ['NOTE-001', '라인 노트', 7500, 0],
]);
const html = await (await get(web, '/')).text();
assert.ok(!html.includes('상품을 불러오지 못했습니다'), 'Storefront could not load the catalog. See web service logs.');
for (const expected of ['상품 목록', '데일리 머그', '라이트 캔버스백', '라인 노트', '품절']) {
  assert.ok(html.includes(expected), `Missing: ${expected}`);
}
assert.ok(!html.includes('비공개 상품'));
assert.ok(html.includes('href="/products/MUG-001"'), 'Missing catalogue detail link');

const detail = await (await get(api, '/api/v1/products/MUG-001')).json();
assert.deepEqual(detail, items[0], 'Product list and detail should agree');
const mugPage = await (await get(web, '/products/MUG-001')).text();
for (const expected of [detail.name, detail.description, '12,000', '구매 가능', '상품 목록으로']) {
  assert.ok(mugPage.includes(expected), `Missing detail content: ${expected}`);
}

const soldOutPage = await (await get(web, '/products/NOTE-001')).text();
for (const expected of ['라인 노트', '7,500', '품절']) {
  assert.ok(soldOutPage.includes(expected), `Missing sold-out detail content: ${expected}`);
}
assert.ok(!soldOutPage.includes('구매 가능'), 'Sold-out item should not show as available');

for (const sku of ['HIDDEN-001', 'MISSING-001']) {
  const options = { signal: AbortSignal.timeout(5000) };
  const response = await fetch(new URL(`/api/v1/products/${sku}`, api), options);
  assert.equal(response.status, 404, `Expected API 404 for ${sku}`);
  assert.ok(!(await response.text()).includes('비공개 상품'));
  const page = await fetch(new URL(`/products/${sku}`, web), options);
  assert.equal(page.status, 404, `Expected web 404 for ${sku}`);
  const missingPage = await page.text();
  assert.ok(missingPage.includes('상품을 찾을 수 없습니다.'));
  assert.ok(!missingPage.includes('비공개 상품'));
}

// 비로그인 방문자: 목록·상세에 로그인 진입점이 있고, 세션 없이 /me는 401입니다.
for (const page of [html, mugPage]) {
  assert.ok(page.includes('카카오 로그인'), 'Missing Kakao login link');
  assert.ok(page.includes('/api/v1/auth/kakao/start'), 'Missing Kakao login start URL');
}
const anonymous = await fetch(new URL('/api/v1/me', api), { signal: AbortSignal.timeout(5000) });
assert.equal(anonymous.status, 401, 'Expected /me 401 without a session');
assert.equal(anonymous.headers.get('cache-control'), 'no-store', '/me must not be cached');
const start = await fetch(new URL('/api/v1/auth/kakao/start', api), {
  redirect: 'manual',
  signal: AbortSignal.timeout(5000),
});
assert.equal(start.status, 302, 'Kakao login start should redirect');
assert.equal(start.headers.get('cache-control'), 'no-store', 'Kakao login start must not be cached');
const adminList = await fetch(new URL('/api/v1/admin/products', api), { signal: AbortSignal.timeout(5000) });
assert.equal(adminList.status, 401, 'Admin product API requires a session');
assert.equal(adminList.headers.get('cache-control'), 'no-store', 'Admin responses must not be cached');
const anonymousCart = await fetch(new URL('/api/v1/cart', api), { signal: AbortSignal.timeout(5000) });
assert.equal(anonymousCart.status, 401, 'Cart API requires a session');
assert.equal(anonymousCart.headers.get('cache-control'), 'no-store', 'Cart responses must not be cached');
const cartPage = await (await get(web, '/cart')).text();
assert.ok(cartPage.includes('장바구니는 로그인한 고객만 사용할 수 있습니다.'), 'Anonymous /cart should ask for login');
assert.ok(mugPage.includes('하면 장바구니에 담을 수 있습니다.'), 'Anonymous product detail should offer login to add to cart');
const productList = await get(api, '/api/v1/products');
assert.notEqual(productList.headers.get('cache-control'), 'no-store', 'Public product API keeps its cache policy');
const startLocation = start.headers.get('location') ?? '';
assert.ok(
  startLocation.startsWith('https://kauth.kakao.com/oauth/authorize?') || startLocation.endsWith('/?login=unavailable'),
  'Kakao login start should go to Kakao or to the unavailable notice',
);

console.log('PASS: list and detail render MySQL products; hidden and unknown SKUs return 404; anonymous visitors see Kakao login.');
