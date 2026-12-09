// 결제창에서 돌아온 뒤의 판단 규칙 회귀 테스트. 실행: npm test -w @commerceops/web (Node 타입 제거 실행으로 .ts를 직접 불러옵니다)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyConfirmResponse, paymentReturn, paymentNoticeKind, needsOrderLookup } from '../app/payment-return.ts';

const conflict = (code, extra = {}) => classifyConfirmResponse(409, { statusCode: 409, code, ...extra });

test('승인 응답 분류: 200·202·응답 없음·5xx', () => {
  assert.deepEqual(classifyConfirmResponse(200, {}), { kind: 'paid' });
  assert.deepEqual(classifyConfirmResponse(202, { outcome: 'unknown' }), { kind: 'pending' });
  assert.deepEqual(classifyConfirmResponse(undefined, undefined), { kind: 'pending' });
  assert.deepEqual(classifyConfirmResponse(502, undefined), { kind: 'pending' });
  // 승인 요청 전 실패와 결제 미설정은 승인하지 않았음이 확실합니다.
  assert.deepEqual(classifyConfirmResponse(503, { code: 'ER_LOCK_WAIT_TIMEOUT', outcome: 'not_confirmed' }), { kind: 'rejected', code: 'ER_LOCK_WAIT_TIMEOUT' });
  assert.deepEqual(classifyConfirmResponse(503, { code: 'PAYMENTS_UNAVAILABLE' }), { kind: 'rejected', code: 'PAYMENTS_UNAVAILABLE' });
  assert.deepEqual(classifyConfirmResponse(401, {}), { kind: 'login' });
  assert.deepEqual(classifyConfirmResponse(404, {}), { kind: 'not_found' });
});

test('승인 응답 분류: 409는 code로 나누고 거절 사유는 PAYMENT_REJECTED의 reason만 씁니다', () => {
  assert.deepEqual(conflict('PAYMENT_IN_PROGRESS'), { kind: 'pending' });
  assert.deepEqual(conflict('ALREADY_PAID'), { kind: 'already_paid' });
  assert.deepEqual(conflict('ORDER_NOT_PAYABLE'), { kind: 'not_payable' });
  assert.deepEqual(conflict('PAYMENT_REJECTED', { reason: 'REJECT_CARD_PAYMENT' }), { kind: 'rejected', code: 'REJECT_CARD_PAYMENT' });
  assert.deepEqual(conflict('PAYMENT_REJECTED'), { kind: 'rejected', code: 'PAYMENT_REJECTED' });
  assert.deepEqual(conflict('AMOUNT_MISMATCH', { expectedKrw: 15000 }), { kind: 'rejected', code: 'AMOUNT_MISMATCH' });
  assert.deepEqual(conflict('PAYMENT_KEY_IN_USE'), { kind: 'rejected', code: 'PAYMENT_KEY_IN_USE' });
  assert.deepEqual(classifyConfirmResponse(409, undefined), { kind: 'rejected', code: 'HTTP_409' });
});

test('주문 조회가 필요한 결과: 확인 중·이미 결제·결제 불가만', () => {
  assert.equal(needsOrderLookup({ kind: 'pending' }), true);
  assert.equal(needsOrderLookup({ kind: 'already_paid' }), true);
  assert.equal(needsOrderLookup({ kind: 'not_payable' }), true);
  assert.equal(needsOrderLookup({ kind: 'paid' }), false);
  assert.equal(needsOrderLookup({ kind: 'rejected', code: 'X' }), false);
});

test('복귀 주소: 확인 중(202·PAYMENT_IN_PROGRESS)은 주문이 결제 완료일 때만 paid, 아니면 pending', () => {
  assert.deepEqual(paymentReturn({ kind: 'pending' }, 'PAID'), { payment: 'paid' });
  assert.deepEqual(paymentReturn({ kind: 'pending' }, 'PENDING_PAYMENT'), { payment: 'pending' });
  assert.deepEqual(paymentReturn({ kind: 'pending' }, undefined), { payment: 'pending' });
});

test('복귀 주소: ALREADY_PAID는 주문 조회로 결제 완료를 확인하고, 조회 실패면 단정하지 않습니다', () => {
  assert.deepEqual(paymentReturn({ kind: 'already_paid' }, 'PAID'), { payment: 'paid' });
  assert.deepEqual(paymentReturn({ kind: 'already_paid' }, 'SHIPPED'), { payment: 'paid' });
  assert.deepEqual(paymentReturn({ kind: 'already_paid' }, undefined), { payment: 'pending' });
  assert.deepEqual(paymentReturn({ kind: 'already_paid' }, 'PENDING_PAYMENT'), { payment: 'pending' });
});

test('복귀 주소: ORDER_NOT_PAYABLE은 최신 주문 상태로, 조회 실패면 확인 중', () => {
  assert.deepEqual(paymentReturn({ kind: 'not_payable' }, 'EXPIRED'), { payment: 'not_payable' });
  assert.deepEqual(paymentReturn({ kind: 'not_payable' }, 'CANCELED'), { payment: 'not_payable' });
  assert.deepEqual(paymentReturn({ kind: 'not_payable' }, 'PAID'), { payment: 'paid' });
  assert.deepEqual(paymentReturn({ kind: 'not_payable' }, undefined), { payment: 'pending' });
});

test('복귀 주소: 거절·로그인·없는 주문은 조회 없이 그대로', () => {
  assert.deepEqual(paymentReturn({ kind: 'rejected', code: 'REJECT_CARD_PAYMENT' }, undefined), { payment: 'rejected', code: 'REJECT_CARD_PAYMENT' });
  assert.deepEqual(paymentReturn({ kind: 'paid' }, undefined), { payment: 'paid' });
  assert.deepEqual(paymentReturn({ kind: 'login' }, undefined), { payment: 'login' });
  assert.deepEqual(paymentReturn({ kind: 'not_found' }, undefined), { payment: 'not_found' });
});

test('주문 화면 안내: 결제 완료는 주문 상태가 결제 완료일 때만', () => {
  assert.equal(paymentNoticeKind('paid', 'PAID'), 'paid');
  assert.equal(paymentNoticeKind('paid', 'PENDING_PAYMENT'), 'checking');
  assert.equal(paymentNoticeKind('pending', 'PAID'), 'confirmed');
  assert.equal(paymentNoticeKind('pending', 'PENDING_PAYMENT'), 'checking');
  assert.equal(paymentNoticeKind('pending', 'EXPIRED'), 'expired');
});

test('주문 화면 안내: 결제 불가는 최신 상태(예약 만료·주문 취소·결제 완료)로', () => {
  assert.equal(paymentNoticeKind('not_payable', 'EXPIRED'), 'expired');
  assert.equal(paymentNoticeKind('not_payable', 'CANCELED'), 'order_canceled');
  assert.equal(paymentNoticeKind('not_payable', 'DELIVERED'), 'confirmed');
  assert.equal(paymentNoticeKind('not_payable', 'PENDING_PAYMENT'), 'checking');
});

test('주문 화면 안내: 거절·취소 등은 그대로, 모르는 값은 표시하지 않음', () => {
  assert.equal(paymentNoticeKind('rejected', 'PENDING_PAYMENT'), 'rejected');
  assert.equal(paymentNoticeKind('canceled', 'PENDING_PAYMENT'), 'canceled');
  assert.equal(paymentNoticeKind('failed', 'PENDING_PAYMENT'), 'failed');
  assert.equal(paymentNoticeKind(undefined, 'PAID'), 'none');
  assert.equal(paymentNoticeKind('<script>', 'PAID'), 'none');
});
