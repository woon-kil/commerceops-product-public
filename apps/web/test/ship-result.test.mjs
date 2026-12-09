// 발송 처리 결과 미확인 안내 회귀 테스트. 실행: npm test -w @commerceops/web
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { unconfirmedShipNotice, shippedLookupHref, UNCONFIRMED_SHIP_MESSAGE } from '../app/admin/orders/ship-result.ts';

const orderNo = 'O20261208-5DB72D4DAE';

test('결과 미확인(503 unknown·시간 초과)이면 발송 완료 목록 확인을 먼저 안내한다', () => {
  const notice = unconfirmedShipNotice({ status: 503, message: '발송 처리 결과를 확인하지 못했습니다.', unconfirmed: true }, orderNo);
  assert.deepEqual(notice, { error: UNCONFIRMED_SHIP_MESSAGE, checkHref: `/admin/orders?status=SHIPPED&orderNo=${orderNo}` });
  assert.doesNotMatch(notice.error, /바뀌지 않았|연결할 수 없/);
});

test('결과가 확정된 실패는 미확인 안내를 쓰지 않는다', () => {
  assert.equal(unconfirmedShipNotice({ status: 503, message: '발송 처리하지 못했습니다. 주문 상태와 운송장은 바뀌지 않았습니다.' }, orderNo), undefined);
  assert.equal(unconfirmedShipNotice({ status: 409, message: '이미 발송 처리된 주문입니다.' }, orderNo), undefined);
  assert.equal(unconfirmedShipNotice({ status: 400, message: '운송장 번호는 숫자 9~14자리여야 합니다.' }, orderNo), undefined);
});

test('조회 주소는 주문번호를 인코딩한다', () => {
  assert.equal(shippedLookupHref('A&B'), '/admin/orders?status=SHIPPED&orderNo=A%26B');
});
