import type { INestApplication } from '@nestjs/common';
import { DocumentBuilder, OpenAPIObject, SwaggerModule } from '@nestjs/swagger';
import { stockAdjustmentSchemas } from './stock-adjustments';

/** 이번 단계에서 문서화한 영역입니다. 나머지 컨트롤러는 아직 데코레이터가 없어 명세에서 뺍니다. */
export const DOCUMENTED_PATH_PREFIX = '/api/v1/admin/products/{sku}/stock-adjustments';

/**
 * 컨트롤러 데코레이터로 관리자 재고 조정 API 명세를 만듭니다. 런타임에 문서 화면(/docs)은 열지 않고,
 * 생성 결과는 docs/openapi/stock-adjustments.openapi.json에 커밋합니다(test-jest/openapi.spec.ts가 일치를 확인).
 */
export function stockAdjustmentsOpenApi(app: INestApplication): OpenAPIObject {
  const config = new DocumentBuilder()
    .setTitle('CommerceOps API — 관리자 재고 조정')
    .setDescription('관리자 세션 쿠키(co_session)로 인증하고, 요청마다 현재 DB 역할이 ADMIN인지 다시 확인합니다.')
    .setVersion('1')
    .addCookieAuth('co_session', { type: 'apiKey' }, 'co_session')
    .build();
  const document = SwaggerModule.createDocument(app, config);
  document.paths = Object.fromEntries(
    Object.entries(document.paths).filter(([path]) => path.startsWith(DOCUMENTED_PATH_PREFIX)),
  );
  document.components = { ...document.components, schemas: structuredClone(stockAdjustmentSchemas) as never };
  return document;
}
