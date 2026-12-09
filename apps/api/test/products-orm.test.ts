/**
 * TypeORM 읽기 풀의 연결 설정·초기화·종료와 관리자 조회의 503 동작. DB 없이 실행합니다.
 */
import { strict as assert } from 'node:assert';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test, type TestContext } from 'node:test';
import { Logger, ServiceUnavailableException } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import { AdminProductsService } from '../src/admin';
import { Database, DB_POOL_SIZE, mysqlConnectionOptions } from '../src/database';
import { ORM_POOL_SIZE, ormDataSource, ProductsOrm } from '../src/products-orm';

const env = { DB_HOST: 'db.example.internal', DB_PORT: '3307', DB_USER: 'app', DB_PASSWORD: 'test-only', DB_NAME: 'commerceops' };

function withEnv(t: TestContext, values: Record<string, string | undefined>) {
  const saved = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
}

/** TypeORM MysqlDriver가 mysql2.createPool에 넘길 옵션입니다(연결하지 않음). */
function driverPoolOptions() {
  const dataSource = ormDataSource();
  const driver = dataSource.driver as unknown as { createConnectionOptions(options: unknown, credentials: unknown): Record<string, unknown> };
  return { dataSource, pool: driver.createConnectionOptions(dataSource.options, dataSource.options) };
}

describe('TypeORM 읽기 풀 연결 설정', () => {
  test('CA 파일이 있으면 인증서·호스트 이름 검증 TLS이고 공개 키 조회는 꺼지며, 대기열·시간 제한은 mysql2 풀과 같다', (t) => {
    const ca = join(mkdtempSync(join(tmpdir(), 'orm-ca-')), 'ca.pem');
    writeFileSync(ca, '-----BEGIN CERTIFICATE-----\nTEST-ONLY\n-----END CERTIFICATE-----\n');
    withEnv(t, { ...env, DB_SSL_CA_FILE: ca, DB_ALLOW_PUBLIC_KEY_RETRIEVAL: '1' });
    const { dataSource, pool } = driverPoolOptions();
    assert.deepEqual(pool.ssl, { ca: '-----BEGIN CERTIFICATE-----\nTEST-ONLY\n-----END CERTIFICATE-----\n', rejectUnauthorized: true, verifyIdentity: true });
    assert.equal(pool.allowPublicKeyRetrieval, false);
    for (const key of ['host', 'port', 'user', 'password', 'database', 'queueLimit', 'connectTimeout'] as const) {
      assert.deepEqual(pool[key], mysqlConnectionOptions()[key], key);
    }
    assert.equal(pool.connectionLimit, ORM_POOL_SIZE);
    assert.equal(dataSource.options.synchronize, false);
    assert.equal(dataSource.options.migrationsRun, false);
    assert.deepEqual(dataSource.options.migrations, []);
    assert.equal(dataSource.options.dropSchema, false);
  });

  test('CA 파일이 없으면 기존 로컬 설정(공개 키 조회 옵션)을 그대로 따른다', (t) => {
    withEnv(t, { ...env, DB_SSL_CA_FILE: undefined, DB_ALLOW_PUBLIC_KEY_RETRIEVAL: '1' });
    const { pool } = driverPoolOptions();
    assert.equal(pool.ssl, undefined);
    assert.equal(pool.allowPublicKeyRetrieval, true);
    assert.equal(pool.connectionLimit, ORM_POOL_SIZE);
    assert.equal(DB_POOL_SIZE + ORM_POOL_SIZE, 7, 'api 프로세스당 최대 연결 수');
  });
});

/** initialize 호출을 세고, 지정한 횟수만큼 실패하는 가짜 DataSource입니다. */
function fakeDataSource(failures: number) {
  const calls = { initialize: 0, destroy: 0 };
  const repository = { find: async () => [], count: async () => 0, findOne: async () => null };
  const source = {
    isInitialized: false,
    async initialize() {
      calls.initialize += 1;
      await new Promise((resolve) => setImmediate(resolve));
      if (calls.initialize <= failures) throw Object.assign(new Error('connect refused'), { code: 'ECONNREFUSED' });
      source.isInitialized = true;
      return source;
    },
    async destroy() { calls.destroy += 1; source.isInitialized = false; },
    getRepository: () => repository,
  };
  return { source: source as unknown as DataSource, calls };
}

describe('TypeORM 읽기 풀 초기화·종료', () => {
  test('DB 연결 실패는 목록·상세 모두 503과 오류 코드 로그이고, 다음 요청에서 다시 연결한다', async (t) => {
    const { source, calls } = fakeDataSource(2);
    const logged = t.mock.method(Logger.prototype, 'error', () => undefined);
    const service = new AdminProductsService({} as Database, new ProductsOrm(source));
    await assert.rejects(service.list({ page: 1 }), (error) =>
      error instanceof ServiceUnavailableException && error.message === '상품 데이터베이스에 연결할 수 없습니다.');
    await assert.rejects(service.get('MUG-001'), ServiceUnavailableException);
    assert.deepEqual(logged.mock.calls.map((call) => call.arguments[0]),
      ['Admin product query failed: ECONNREFUSED', 'Admin product query failed: ECONNREFUSED']);
    assert.deepEqual(await service.list({ page: 1 }), { items: [], page: 1, pageSize: 50, total: 0 });
    assert.equal(calls.initialize, 3);
  });

  test('동시에 들어온 첫 요청은 같은 연결 시도를 기다리고, 종료 때 한 번만 닫는다', async () => {
    const { source, calls } = fakeDataSource(0);
    const orm = new ProductsOrm(source);
    await Promise.all([orm.products(), orm.products(), orm.products()]);
    assert.equal(calls.initialize, 1);
    await orm.onApplicationShutdown();
    assert.equal(calls.destroy, 1);
  });

  test('연결한 적이 없으면 종료 때 닫을 것이 없다', async () => {
    const { source, calls } = fakeDataSource(0);
    await new ProductsOrm(source).onApplicationShutdown();
    assert.deepEqual(calls, { initialize: 0, destroy: 0 });
  });
});
