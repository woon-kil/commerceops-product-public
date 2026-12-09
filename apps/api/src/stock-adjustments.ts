import {
  BadRequestException, ConflictException, Controller, Get, Injectable, Logger, NotFoundException, Param, Post, Req, Res,
  ServiceUnavailableException, UseGuards, Body, HttpException,
} from '@nestjs/common';
import {
  ApiBody, ApiConflictResponse, ApiCookieAuth, ApiForbiddenResponse, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiParam,
  ApiResponse, ApiServiceUnavailableResponse, ApiTags, ApiUnauthorizedResponse, getSchemaPath,
} from '@nestjs/swagger';
import { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { AdminGuard, AdminRequest, plainObject, rejectUnknownKeys, text } from './admin';
import { Database, errorCode } from './database';

const MAX_DELTA = 1_000_000;
const MAX_STOCK = 4_294_967_295; // products.stock INT UNSIGNED
const REASON_MAX_LENGTH = 200;
const HISTORY_LIMIT = 20;
const REQUEST_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface AdjustmentInput {
  requestId: string;
  delta: number;
  reason: string;
}

function parseAdjustment(body: unknown): AdjustmentInput {
  const input = plainObject(body);
  rejectUnknownKeys(input, ['requestId', 'delta', 'reason']);
  const requestId = typeof input.requestId === 'string' ? input.requestId.toLowerCase() : '';
  if (!REQUEST_ID_PATTERN.test(requestId)) throw new BadRequestException('요청 식별자는 UUID 형식이어야 합니다.');
  const delta = input.delta;
  if (typeof delta !== 'number' || !Number.isSafeInteger(delta) || delta === 0 || Math.abs(delta) > MAX_DELTA) {
    throw new BadRequestException(`증감 수량은 0이 아닌 -${MAX_DELTA.toLocaleString('ko-KR')}~${MAX_DELTA.toLocaleString('ko-KR')} 정수여야 합니다.`);
  }
  return { requestId, delta, reason: text(input.reason, '조정 사유', 1, REASON_MAX_LENGTH) };
}

interface AdjustmentRow extends RowDataPacket {
  id: number;
  requestId: string;
  productId: number;
  sku: string;
  delta: number;
  stockBefore: number;
  stockAfter: number;
  reason: string;
  adminUserId: number;
  createdAt: string;
}

const adjustmentSelect = `
  SELECT a.id, a.request_id AS requestId, a.product_id AS productId, p.sku, a.delta,
         a.stock_before AS stockBefore, a.stock_after AS stockAfter, a.reason, a.admin_user_id AS adminUserId,
         DATE_FORMAT(a.created_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS createdAt
  FROM stock_adjustments a JOIN products p ON p.id = a.product_id`;

const toAdjustment = (row: AdjustmentRow) => ({
  id: Number(row.id),
  sku: row.sku,
  delta: row.delta,
  stockBefore: row.stockBefore,
  stockAfter: row.stockAfter,
  reason: row.reason,
  adminUserId: Number(row.adminUserId),
  // DATE_FORMAT의 %f는 마이크로초 6자리입니다. DATETIME(3)이므로 밀리초 3자리로 줄입니다.
  createdAt: row.createdAt.replace(/(\.\d{3})\d{3}Z$/, '$1Z'),
});

type Adjustment = ReturnType<typeof toAdjustment>;

@Injectable()
export class StockAdjustmentsService {
  private readonly logger = new Logger(StockAdjustmentsService.name);

  constructor(private readonly db: Database) {}

  /**
   * 상품 행을 잠근 뒤 같은 트랜잭션에서 재고를 바꾸고 이력을 남깁니다. 어느 단계든 실패하면 둘 다 되돌립니다.
   * 같은 요청 식별자가 이미 있으면 내용이 같을 때 기존 결과를 돌려주고(replayed), 다르면 409입니다.
   * COMMIT을 보낸 뒤의 오류는 반영 여부를 알 수 없으므로 미반영으로 단정하지 않고 outcome 'unknown'으로 알립니다.
   */
  async adjust(sku: string, input: AdjustmentInput, adminUserId: number): Promise<{ adjustment: Adjustment; replayed: boolean }> {
    let connection: PoolConnection | undefined;
    let commitSent = false;
    try {
      connection = await this.db.pool.getConnection();
      await connection.beginTransaction();
      const [products] = await connection.execute<RowDataPacket[]>(
        'SELECT id, stock, reserved FROM products WHERE sku = ? FOR UPDATE', [sku],
      );
      const product = products[0];
      if (!product) throw new NotFoundException('상품을 찾을 수 없습니다.');

      const previous = await this.findByRequestId(connection, input.requestId);
      if (previous) {
        await connection.rollback();
        return { adjustment: this.sameRequest(previous, Number(product.id), input, adminUserId), replayed: true };
      }

      const before = Number(product.stock);
      const after = before + input.delta;
      if (after < 0) throw new ConflictException(`재고가 부족합니다. 현재 ${before}개에서 ${-input.delta}개를 뺄 수 없습니다.`);
      // 주문 예약과 같은 상품 행 잠금 아래에서 비교하므로, 동시에 예약이 늘어도 보유 수량이 예약 합계보다 작아지지 않습니다.
      const reserved = Number(product.reserved);
      if (after < reserved) {
        throw new ConflictException(`주문 예약 ${reserved}개가 있어 재고를 ${reserved}개 미만으로 줄일 수 없습니다. 현재 ${before}개입니다.`);
      }
      if (after > MAX_STOCK) throw new ConflictException('재고 수량 범위를 넘습니다.');

      await connection.execute<ResultSetHeader>('UPDATE products SET stock = ? WHERE id = ?', [after, product.id]);
      const [inserted] = await connection.execute<ResultSetHeader>(
        `INSERT INTO stock_adjustments (request_id, product_id, delta, stock_before, stock_after, reason, admin_user_id)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [input.requestId, product.id, input.delta, before, after, input.reason, adminUserId],
      );
      const [rows] = await connection.execute<AdjustmentRow[]>(`${adjustmentSelect} WHERE a.id = ?`, [inserted.insertId]);
      commitSent = true;
      await connection.commit();
      return { adjustment: toAdjustment(rows[0]), replayed: false };
    } catch (error: unknown) {
      await connection?.rollback().catch(() => undefined);
      // 다른 상품에 같은 요청 식별자가 동시에 저장된 경우입니다. 커밋된 쪽과 비교해 판정합니다.
      if (errorCode(error) === 'ER_DUP_ENTRY') return this.resolveDuplicate(sku, input, adminUserId);
      if (error instanceof HttpException) throw error;
      this.logger.error(`Stock adjustment failed${commitSent ? ' after COMMIT was sent' : ''}: ${errorCode(error)}`);
      if (commitSent) {
        // COMMIT 응답을 받지 못했습니다. 커밋됐을 수 있으므로 같은 요청 식별자·같은 내용의 재전송으로 결과를 확인하게 합니다.
        throw new ServiceUnavailableException({
          statusCode: 503,
          error: 'Service Unavailable',
          outcome: 'unknown',
          message: '재고 반영 결과를 확인하지 못했습니다. 반영되었을 수 있습니다. 같은 요청을 같은 내용으로 다시 보내면 한 번만 반영됩니다.',
        });
      }
      // COMMIT을 보내기 전 실패는 트랜잭션이 커밋되지 않으므로 미반영이 확정입니다.
      throw new ServiceUnavailableException('재고를 조정하지 못했습니다. 재고와 이력은 바뀌지 않았습니다.');
    } finally {
      connection?.release();
    }
  }

  async history(sku: string) {
    try {
      const [products] = await this.db.pool.execute<RowDataPacket[]>('SELECT id, stock FROM products WHERE sku = ?', [sku]);
      if (!products[0]) throw new NotFoundException('상품을 찾을 수 없습니다.');
      const [rows] = await this.db.pool.execute<AdjustmentRow[]>(
        `${adjustmentSelect} WHERE a.product_id = ? ORDER BY a.id DESC LIMIT ${HISTORY_LIMIT}`, [products[0].id],
      );
      return { sku, stock: Number(products[0].stock), items: rows.map(toAdjustment) };
    } catch (error: unknown) {
      if (error instanceof HttpException) throw error;
      this.logger.error(`Stock history query failed: ${errorCode(error)}`);
      throw new ServiceUnavailableException('재고 이력을 불러오지 못했습니다.');
    }
  }

  private async findByRequestId(connection: PoolConnection, requestId: string) {
    const [rows] = await connection.execute<AdjustmentRow[]>(`${adjustmentSelect} WHERE a.request_id = ?`, [requestId]);
    return rows[0];
  }

  private sameRequest(previous: AdjustmentRow, productId: number, input: AdjustmentInput, adminUserId: number): Adjustment {
    const same = Number(previous.productId) === productId && previous.delta === input.delta
      && previous.reason === input.reason && Number(previous.adminUserId) === adminUserId;
    if (!same) throw new ConflictException('이미 다른 내용으로 처리된 요청 식별자입니다. 화면을 새로 고친 뒤 다시 시도해 주세요.');
    return toAdjustment(previous);
  }

  private async resolveDuplicate(sku: string, input: AdjustmentInput, adminUserId: number) {
    const connection = await this.db.pool.getConnection();
    try {
      const previous = await this.findByRequestId(connection, input.requestId);
      const [products] = await connection.execute<RowDataPacket[]>('SELECT id FROM products WHERE sku = ?', [sku]);
      if (!previous || !products[0]) throw new ConflictException('요청이 다른 요청과 충돌했습니다. 다시 시도해 주세요.');
      return { adjustment: this.sameRequest(previous, Number(products[0].id), input, adminUserId), replayed: true };
    } finally {
      connection.release();
    }
  }
}

// ---- OpenAPI 문서 ----
// 문서 메타데이터만 둡니다. 입력 검증은 parseAdjustment가 하고, 아래 스키마는 그 규칙을 옮겨 적은 것입니다.
// 응답 형태는 test-jest/stock-adjustments.spec.ts가 실제 응답과 대조합니다.
const errorSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['statusCode', 'message', 'error'],
  properties: {
    statusCode: { type: 'integer' },
    message: { type: 'string' },
    error: { type: 'string' },
  },
};

// parseAdjustment의 text(): trim() 뒤 코드 포인트 1~REASON_MAX_LENGTH자. JS의 \s는 trim()이 지우는 공백·줄바꿈과 같은 집합입니다.
// 코드 포인트는 [...value]처럼 셉니다: 서로게이트 쌍은 한 글자, 짝 없는 서로게이트도 한 글자.
// 세 분기는 서로 겹치지 않아 한 문자열을 읽는 방법이 하나뿐입니다. 쌍을 두 글자로도 읽을 수 있으면
// 거절할 때 분할 방법을 모두 되짚어 시간이 폭증합니다(이모지 201자에서 10초 넘게 걸린 이전 패턴).
const PAIR = '[\\uD800-\\uDBFF][\\uDC00-\\uDFFF]';
const LONE_HIGH = '[\\uD800-\\uDBFF](?![\\uDC00-\\uDFFF])';
const CODE_POINT = `(?:${PAIR}|${LONE_HIGH}|[^\\uD800-\\uDBFF])`;
const NON_SPACE = `(?:${PAIR}|${LONE_HIGH}|[^\\s\\uD800-\\uDBFF])`;
const REASON_PATTERN = `^\\s*${NON_SPACE}(?:${CODE_POINT}{0,${REASON_MAX_LENGTH - 2}}${NON_SPACE})?\\s*$`;

export const stockAdjustmentSchemas = {
  StockAdjustmentRequest: {
    type: 'object',
    additionalProperties: false,
    required: ['requestId', 'delta', 'reason'],
    properties: {
      requestId: {
        type: 'string', format: 'uuid',
        description: '클라이언트가 만든 요청 식별자(UUID). 서버는 소문자로 바꿔 저장하고, 같은 값의 재전송은 한 번만 반영합니다.',
      },
      delta: {
        type: 'integer', minimum: -MAX_DELTA, maximum: MAX_DELTA, not: { enum: [0] },
        description: `증감 수량. 0이 아닌 정수이며 절댓값은 ${MAX_DELTA} 이하입니다.`,
      },
      reason: {
        type: 'string', pattern: REASON_PATTERN,
        description: `조정 사유. 서버는 앞뒤 공백을 지운 뒤 유니코드 코드 포인트 기준 1~${REASON_MAX_LENGTH}자인지 검사하고, 지운 값을 저장합니다. `
          + `원문 길이에는 제한이 없으므로 minLength·maxLength 대신 같은 규칙의 pattern으로 적습니다. 공백만 있으면 400입니다.`,
      },
    },
  },
  StockAdjustment: {
    type: 'object',
    additionalProperties: false,
    required: ['id', 'sku', 'delta', 'stockBefore', 'stockAfter', 'reason', 'adminUserId', 'createdAt'],
    properties: {
      id: { type: 'integer' },
      sku: { type: 'string' },
      delta: { type: 'integer' },
      stockBefore: { type: 'integer', minimum: 0 },
      stockAfter: { type: 'integer', minimum: 0 },
      reason: { type: 'string' },
      adminUserId: { type: 'integer', description: '조정한 관리자. 요청 본문이 아니라 로그인 세션에서 정합니다.' },
      createdAt: { type: 'string', format: 'date-time', description: 'UTC, 밀리초 3자리' },
    },
  },
  StockAdjustmentResult: {
    type: 'object',
    additionalProperties: false,
    required: ['adjustment', 'replayed'],
    properties: {
      adjustment: { $ref: '#/components/schemas/StockAdjustment' },
      replayed: { type: 'boolean', description: '같은 요청의 재전송이면 true' },
    },
  },
  StockAdjustmentHistory: {
    type: 'object',
    additionalProperties: false,
    required: ['sku', 'stock', 'items'],
    properties: {
      sku: { type: 'string' },
      stock: { type: 'integer', minimum: 0, description: '현재 보유 재고' },
      items: {
        type: 'array', maxItems: HISTORY_LIMIT, items: { $ref: '#/components/schemas/StockAdjustment' },
        description: `최근 조정 순 최대 ${HISTORY_LIMIT}건`,
      },
    },
  },
  Error: errorSchema,
  CommitUnknownError: {
    type: 'object',
    required: ['statusCode', 'error', 'outcome', 'message'],
    properties: {
      statusCode: { type: 'integer', enum: [503] },
      error: { type: 'string' },
      outcome: { type: 'string', enum: ['unknown'] },
      message: { type: 'string' },
    },
  },
} as const;

const ref = (name: keyof typeof stockAdjustmentSchemas) => ({ $ref: getSchemaPath(name) });
const skuParam = ApiParam({ name: 'sku', type: 'string', description: '상품 SKU' });

@ApiTags('관리자 재고 조정')
@ApiCookieAuth('co_session')
@ApiUnauthorizedResponse({ description: '로그인하지 않았거나 세션이 만료됨', schema: ref('Error') })
@ApiNotFoundResponse({ description: '상품이 없음', schema: ref('Error') })
@Controller('admin/products/:sku/stock-adjustments')
@UseGuards(AdminGuard)
export class StockAdjustmentsController {
  constructor(private readonly adjustments: StockAdjustmentsService) {}

  /** 처음 반영하면 201, 같은 요청의 재전송이면 기존 결과와 함께 200입니다. */
  @ApiOperation({
    operationId: 'createStockAdjustment',
    summary: '재고 조정',
    description: '상품 행을 잠근 뒤 한 트랜잭션에서 재고를 바꾸고 이력을 남깁니다. '
      + '미반영 확정: 4xx 응답과 outcome이 없는 503은 재고와 이력이 바뀌지 않았습니다. '
      + '결과 미확인: outcome: unknown인 503은 COMMIT 응답을 받지 못한 경우로, 반영되었을 수 있습니다. '
      + '같은 requestId와 같은 내용으로 다시 보내 확인합니다. 서버가 이미 처리된 요청을 찾으면 그 결과를 200(replayed: true)으로 돌려주고, '
      + '처리된 요청이 없어 재시도가 새로 성공하면 201입니다. 재시도도 4xx나 503으로 실패할 수 있으며, 그 응답은 위와 같은 기준으로 판단합니다. '
      + '같은 requestId는 몇 번 보내도 한 번만 반영됩니다. '
      + '브라우저 요청은 Origin이 화면 주소와 같아야 하고, 본문은 application/json이어야 합니다.',
  })
  @skuParam
  @ApiBody({ schema: ref('StockAdjustmentRequest') })
  @ApiResponse({ status: 201, description: '새로 반영함(replayed: false)', schema: ref('StockAdjustmentResult') })
  @ApiOkResponse({ description: '같은 요청 식별자·같은 내용의 재전송. 기존 결과를 돌려주고 다시 반영하지 않음(replayed: true)', schema: ref('StockAdjustmentResult') })
  @ApiResponse({ status: 400, description: '본문이 JSON 객체가 아니거나, 값이 규칙에 맞지 않거나, 알 수 없는 항목이 있음', schema: ref('Error') })
  @ApiForbiddenResponse({ description: '관리자가 아니거나, Origin이 화면 주소와 다름', schema: ref('Error') })
  @ApiConflictResponse({
    description: '재고 부족, 주문 예약 수량 미만으로 감소, 재고 범위 초과, 또는 같은 요청 식별자에 다른 내용', schema: ref('Error'),
  })
  @ApiResponse({ status: 415, description: '본문이 application/json이 아님', schema: ref('Error') })
  @ApiServiceUnavailableResponse({
    description: 'outcome 없음(Error): COMMIT 전에 실패해 미반영이 확정됨. 재고와 이력은 바뀌지 않음. '
      + 'outcome: unknown(CommitUnknownError): COMMIT 응답을 받지 못해 반영 여부를 모름. 같은 requestId와 같은 내용으로 다시 보내 확인함. '
      + '이미 처리된 요청을 찾으면 200(replayed: true), 처리된 요청이 없어 재시도가 새로 성공하면 201. '
      + '재시도도 실패할 수 있으며(4xx 또는 503), 그때는 그 응답의 기준으로 다시 판단함. 같은 requestId는 한 번만 반영됨',
    schema: { oneOf: [ref('Error'), ref('CommitUnknownError')] },
  })
  @Post()
  async create(
    @Param('sku') sku: string,
    @Body() body: unknown,
    @Req() request: AdminRequest,
    @Res({ passthrough: true }) response: { status(code: number): unknown },
  ) {
    const { adjustment, replayed } = await this.adjustments.adjust(sku, parseAdjustment(body), request.adminUserId);
    response.status(replayed ? 200 : 201);
    return { adjustment, replayed };
  }

  @ApiOperation({ operationId: 'listStockAdjustments', summary: '재고 조정 이력', description: '현재 재고와 최근 조정 이력을 돌려줍니다.' })
  @skuParam
  @ApiOkResponse({ description: '현재 재고와 최근 이력', schema: ref('StockAdjustmentHistory') })
  @ApiForbiddenResponse({ description: '관리자가 아님', schema: ref('Error') })
  @ApiServiceUnavailableResponse({ description: '이력을 조회하지 못함', schema: ref('Error') })
  @Get()
  list(@Param('sku') sku: string) {
    return this.adjustments.history(sku);
  }
}
