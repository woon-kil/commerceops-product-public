/**
 * 주기 만료 스케줄러 단위 테스트. DB 없이 가짜 만료 서비스로 실행 겹침 방지, 실패 후 계속 실행, 종료 정리를 확인합니다.
 */
import { strict as assert } from 'node:assert';
import { describe, test } from 'node:test';
import { expiryIntervalMs, ReservationExpiryScheduler, type ReservationExpiryService } from '../src/reservation-expiry';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const counts = { expired: 0, not_due: 0, not_pending: 0, payment_pending: 0, not_found: 0, failed: 0 };

/** expireDue 호출 수와 동시 실행 최댓값을 기록하는 가짜 서비스. */
function fakeExpiry(run: (call: number) => Promise<void>) {
  const stats = { calls: 0, active: 0, maxActive: 0 };
  const service = {
    async expireDue() {
      stats.calls += 1;
      stats.active += 1;
      stats.maxActive = Math.max(stats.maxActive, stats.active);
      try {
        await run(stats.calls);
        return counts;
      } finally {
        stats.active -= 1;
      }
    },
  } as unknown as ReservationExpiryService;
  return { service, stats };
}

function scheduler(service: ReservationExpiryService, intervalMs: number) {
  const previous = process.env.RESERVATION_EXPIRY_INTERVAL_MS;
  process.env.RESERVATION_EXPIRY_INTERVAL_MS = String(intervalMs);
  try {
    const instance = new ReservationExpiryScheduler(service);
    instance.onApplicationBootstrap();
    return instance;
  } finally {
    if (previous === undefined) delete process.env.RESERVATION_EXPIRY_INTERVAL_MS;
    else process.env.RESERVATION_EXPIRY_INTERVAL_MS = previous;
  }
}

describe('주기 만료 스케줄러', () => {
  test('실행 간격 설정: 기본 60초, 0은 끔, 음수·소수·문자는 시작 오류', () => {
    assert.equal(expiryIntervalMs(undefined), 60_000);
    assert.equal(expiryIntervalMs(''), 60_000);
    assert.equal(expiryIntervalMs('0'), 0);
    assert.equal(expiryIntervalMs('250'), 250);
    for (const bad of ['-1', '1.5', 'abc', '1e3', '9999999999']) assert.throws(() => expiryIntervalMs(bad), /RESERVATION_EXPIRY_INTERVAL_MS/);
  });

  test('실행이 간격보다 오래 걸려도 겹치지 않고, 수동 실행도 진행 중인 실행을 함께 기다린다', async () => {
    const { service, stats } = fakeExpiry(async () => { await sleep(120); });
    const instance = scheduler(service, 20);
    await sleep(30);
    await Promise.all([instance.runOnce(), instance.runOnce()]);
    await sleep(400);
    await instance.onModuleDestroy();
    assert.equal(stats.maxActive, 1);
    assert.ok(stats.calls >= 2, `calls ${stats.calls}`);
  });

  test('한 실행이 실패해도 다음 실행이 예약된다', async () => {
    const { service, stats } = fakeExpiry(async (call) => {
      if (call === 1) throw Object.assign(new Error('db down'), { code: 'ECONNREFUSED' });
    });
    const instance = scheduler(service, 20);
    await sleep(200);
    await instance.onModuleDestroy();
    assert.ok(stats.calls >= 3, `calls ${stats.calls}`);
  });

  test('종료하면 진행 중인 실행이 끝날 때까지 기다리고, 그 뒤에는 더 실행하지 않는다', async () => {
    let finished = false;
    const { service, stats } = fakeExpiry(async () => {
      await sleep(100);
      finished = true;
    });
    const instance = scheduler(service, 10);
    await sleep(30);
    assert.equal(stats.active, 1, 'a run is in progress');
    await instance.onModuleDestroy();
    assert.equal(finished, true, 'shutdown waited for the run in progress');
    const callsAtShutdown = stats.calls;
    await sleep(100);
    assert.equal(stats.calls, callsAtShutdown, 'no runs after shutdown');
  });

  test('간격 0이면 주기 실행을 하지 않는다', async () => {
    const { service, stats } = fakeExpiry(async () => undefined);
    const instance = scheduler(service, 0);
    await sleep(50);
    await instance.onModuleDestroy();
    assert.equal(stats.calls, 0);
  });
});
