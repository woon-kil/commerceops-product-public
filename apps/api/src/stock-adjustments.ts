import {
  BadRequestException, ConflictException, Controller, Get, Injectable, Logger, NotFoundException, Param, Post, Req, Res,
  ServiceUnavailableException, UseGuards, Body, HttpException,
} from '@nestjs/common';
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

@Controller('admin/products/:sku/stock-adjustments')
@UseGuards(AdminGuard)
export class StockAdjustmentsController {
  constructor(private readonly adjustments: StockAdjustmentsService) {}

  /** 처음 반영하면 201, 같은 요청의 재전송이면 기존 결과와 함께 200입니다. */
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

  @Get()
  list(@Param('sku') sku: string) {
    return this.adjustments.history(sku);
  }
}
