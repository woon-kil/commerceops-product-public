// 재고 조정 입력 검증·결과 분류 회귀 테스트. 실행: npm test -w @commerceops/web
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { classifyAdjustResult, settleSave, stockFormSchema, UNCONFIRMED_MESSAGE } from '../app/admin/products/stock-schema.ts';

const spec = JSON.parse(readFileSync(new URL('../../../docs/openapi/stock-adjustments.openapi.json', import.meta.url), 'utf8'));
const reasonPattern = new RegExp(spec.components.schemas.StockAdjustmentRequest.properties.reason.pattern);
const parse = (delta, reason) => stockFormSchema.safeParse({ delta, reason });

test('증감 수량: 0이 아닌 ±1,000,000 이내 정수만 받는다', () => {
  for (const ok of ['1', '-1', '+5', ' 7 ', '1000000', '-1000000']) assert.equal(parse(ok, '사유').success, true, ok);
  for (const bad of ['', '0', '-0', '+0', '1000001', '-1000001', '1.5', '1e3', 'abc', '9007199254740993']) {
    assert.equal(parse(bad, '사유').success, false, bad);
  }
  assert.equal(parse(' -3 ', '사유').data.delta, -3);
});

test('조정 사유: 경계값에서 Zod 판정이 OpenAPI reason 패턴·서버 결과와 같다', () => {
  const cases = [
    ['공백만', '   ', false],
    ['공백·줄바꿈만', '\t\n ', false],
    ['일반 문자 200자', 'a'.repeat(200), true],
    ['일반 문자 201자', 'a'.repeat(201), false],
    ['이모지 200자', '😀'.repeat(200), true],
    ['이모지 201자', '😀'.repeat(201), false],
    ['혼합 200자 + 앞뒤 공백', ` \t${'a가😀'.repeat(66)}ab \n`, true],
    ['혼합 201자 + 앞뒤 공백', ` \t${'a가😀'.repeat(67)} \n`, false],
  ];
  for (const [name, reason, valid] of cases) {
    assert.equal(parse('1', reason).success, valid, `Zod: ${name}`);
    assert.equal(reasonPattern.test(reason), valid, `OpenAPI: ${name}`);
  }
  assert.equal(parse('1', '  입고 3개 ').data.reason, '입고 3개', '서버처럼 앞뒤 공백을 지운 값을 보낸다');
});

test('저장 결과 분류: outcome unknown·응답 없음은 미확인, 확정 실패는 거절, 성공은 새 요청 식별자와 함께 반영', () => {
  const adjustment = { id: 1, delta: -2, stockBefore: 5, stockAfter: 3, reason: '파손', adminUserId: 1, createdAt: '2026-12-09T00:00:00.000Z' };
  assert.deepEqual(classifyAdjustResult({ ok: true, data: { adjustment, replayed: true } }, 'next-id', ''),
    { kind: 'applied', adjustment, replayed: true, nextRequestId: 'next-id' });
  // adminRequest는 API의 503 outcome 'unknown'과 시간 초과·연결 실패를 모두 unconfirmed: true로 돌려줍니다.
  for (const failure of [
    { ok: false, status: 503, message: '재고 반영 결과를 확인하지 못했습니다.', unconfirmed: true },
    { ok: false, status: 503, message: '관리자 API에 연결할 수 없습니다.', unconfirmed: true },
  ]) {
    assert.deepEqual(classifyAdjustResult(failure, 'unused', '무시'), { kind: 'unconfirmed', message: UNCONFIRMED_MESSAGE });
  }
  assert.doesNotMatch(UNCONFIRMED_MESSAGE, /바뀌지 않았/);
  for (const status of [400, 401, 403, 404, 409, 415, 503]) {
    assert.deepEqual(classifyAdjustResult({ ok: false, status, message: 'API 메시지' }, 'unused', '안내'), { kind: 'rejected', status, message: '안내' });
  }
});

test('미확인 재시도: 403·409·outcome 없는 503으로 거절돼도 처음 요청은 미확인·잠금으로 남고, 200·201로만 풀린다', () => {
  const sent = { requestId: 'req-1', delta: -2, reason: '파손 2개' };
  const unconfirmed = { kind: 'unconfirmed', message: UNCONFIRMED_MESSAGE };
  for (const status of [403, 409, 503]) {
    const next = settleSave(sent, true, { kind: 'rejected', status, message: `거절 ${status}.` });
    assert.deepEqual(next.pendingRetry, sent, `${status}: 보낸 요청 ID·수량·사유 보존`);
    assert.deepEqual(next.notice, unconfirmed, `${status}: 처음 요청은 미확인 유지`);
    assert.match(next.retryError, new RegExp(`거절 ${status}\\.`), `${status}: 재시도 실패 사유는 따로 안내`);
  }
  // 재시도도 응답을 받지 못하면 여전히 미확인입니다.
  assert.deepEqual(settleSave(sent, true, unconfirmed), { pendingRetry: sent, notice: unconfirmed, retryError: null });
  const adjustment = { id: 1, delta: -2, stockBefore: 5, stockAfter: 3, reason: '파손 2개', adminUserId: 1, createdAt: '2026-12-09T00:00:00.000Z' };
  for (const replayed of [true, false]) {
    assert.deepEqual(settleSave(sent, true, { kind: 'applied', adjustment, replayed, nextRequestId: 'req-2' }),
      { pendingRetry: null, notice: { kind: 'applied', adjustment, replayed }, retryError: null });
  }
  // 처음 제출이 바로 거절되면 반영되지 않았음이 확정이므로 입력을 고칠 수 있게 풉니다.
  assert.deepEqual(settleSave(sent, false, { kind: 'rejected', status: 409, message: '재고가 부족합니다.' }),
    { pendingRetry: null, notice: { kind: 'rejected', message: '재고가 부족합니다.' }, retryError: null });
  assert.deepEqual(settleSave(sent, false, unconfirmed), { pendingRetry: sent, notice: unconfirmed, retryError: null });
});
