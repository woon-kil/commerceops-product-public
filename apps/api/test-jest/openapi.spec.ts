/**
 * 커밋된 명세가 컨트롤러 데코레이터에서 지금 생성되는 명세와 같은지 확인합니다.
 * 데코레이터를 바꾼 뒤에는 `npm run openapi -w @commerceops/api`로 명세 파일을 다시 만듭니다.
 * DB에는 연결하지 않습니다(풀은 첫 쿼리 때 연결하며, 문서 생성은 쿼리를 하지 않습니다).
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { SPEC_FILE, violations } from './openapi-check';

process.env.DB_HOST ??= 'unused';
process.env.DB_USER ??= 'unused';
process.env.DB_PASSWORD ??= 'unused';
process.env.DB_NAME ??= 'unused';

let app: INestApplication;

afterAll(async () => {
  await app?.close();
});

test('커밋된 OpenAPI 명세가 컨트롤러 데코레이터에서 생성한 명세와 같다', async () => {
  const { createApp } = await import('../src/app');
  const { stockAdjustmentsOpenApi } = await import('../src/openapi');
  app = await createApp();
  app.useLogger(false);
  const generated = `${JSON.stringify(stockAdjustmentsOpenApi(app), null, 2)}\n`;
  if (process.env.UPDATE_OPENAPI === '1') {
    mkdirSync(dirname(SPEC_FILE), { recursive: true });
    writeFileSync(SPEC_FILE, generated);
  }
  expect(readFileSync(SPEC_FILE, 'utf8')).toBe(generated);
  const spec = JSON.parse(generated);
  expect(Object.keys(spec.paths)).toEqual(['/api/v1/admin/products/{sku}/stock-adjustments']);
  const operations = spec.paths['/api/v1/admin/products/{sku}/stock-adjustments'];
  expect(Object.keys(operations).sort()).toEqual(['get', 'post']);
  // 각 operation이 참조하는 보안 스킴이 components에 정의돼 있어야 합니다.
  for (const operation of Object.values<any>(operations)) {
    expect(operation.security).toEqual([{ co_session: [] }]);
  }
  // 503의 두 형태가 oneOf에서 각각 정확히 한 스키마에만 맞아야 합니다(COMMIT 응답 유실 형태는 Jest에서 재현하지 않으므로 여기서 확인).
  const unavailable = operations.post.responses['503'].content['application/json'].schema;
  expect(violations(spec, unavailable, { statusCode: 503, error: 'Service Unavailable', message: '미반영' })).toEqual([]);
  expect(violations(spec, unavailable, { statusCode: 503, error: 'Service Unavailable', outcome: 'unknown', message: '불명' })).toEqual([]);
  expect(spec.components.securitySchemes).toEqual({ co_session: { type: 'apiKey', in: 'cookie', name: 'co_session' } });
});
