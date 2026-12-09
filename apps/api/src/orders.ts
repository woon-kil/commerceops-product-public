import { createHash, randomBytes } from 'node:crypto';
import {
  BadRequestException, Body, ConflictException, Controller, Get, HttpException, Injectable, Logger, NotFoundException, Param, Post, Query,
  Req, Res, ServiceUnavailableException, UseGuards,
} from '@nestjs/common';
import { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { plainObject, rejectUnknownKeys } from './admin';
import { HttpRequest } from './auth';
import { CART_VERSION_PATTERN, CART_VERSION_SQL, CustomerGuard } from './cart';
import { Database, errorCode } from './database';
import { Shipment, SHIPMENT_COLUMNS, ShipmentRow, toShipment } from './shipments';
import { normalizeShipping, ShippingAddress, ShippingFeeConfig, shippingHash } from './shipping';

/**
 * 고객 주문과 재고 예약. 로그인 고객은 POST /orders로 주문하고 GET /orders/:orderNo로 본인 주문만 조회합니다.
 * 주문은 배송지와 금액 구성(상품 소계 + 서버 설정의 고정 배송비 = 최종 합계)을 함께 저장합니다.
 * 상품 보유 수량은 products.stock, 예약 합계는 products.reserved이며 DB CHECK로 reserved ≤ stock을 보장합니다.
 */

export const MAX_ORDER_QUANTITY = 99;
export const MAX_ORDER_LINES = 50;
export const RESERVATION_MINUTES = 30;
// 관리자 상품 등록과 같은 형식(대문자·숫자·하이픈)입니다. 소문자 SKU가 대소문자 무시 비교로 다른 행과 맞물리는 것을 막습니다.
const SKU_PATTERN = /^(?=.{1,40}$)[A-Z0-9]+(?:-[A-Z0-9]+)*$/;
const KEY_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// newOrderNo와 같은 형식입니다. 형식이 다른 값은 DB를 조회하지 않고 없는 주문으로 처리합니다.
const ORDER_NO_PATTERN = /^O\d{8}-[0-9A-F]{10}$/;

export interface OrderLine {
  sku: string;
  quantity: number;
  cartVersion?: string;
}

/** 품목을 검사하고 SKU 순으로 정렬합니다. 같은 SKU가 두 번 오면 거절해 요청 내용의 정규형을 하나로 만듭니다. */
export function normalizeLines(items: unknown): OrderLine[] {
  if (!Array.isArray(items) || items.length === 0 || items.length > MAX_ORDER_LINES) {
    throw new BadRequestException(`주문 품목은 1~${MAX_ORDER_LINES}개여야 합니다.`);
  }
  const lines = items.map((item: unknown) => {
    const { sku, quantity, cartVersion } = (typeof item === 'object' && item !== null ? item : {}) as Record<string, unknown>;
    if (typeof sku !== 'string' || !SKU_PATTERN.test(sku)) throw new BadRequestException('SKU 형식이 올바르지 않습니다.');
    if (typeof quantity !== 'number' || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > MAX_ORDER_QUANTITY) {
      throw new BadRequestException(`수량은 1~${MAX_ORDER_QUANTITY} 정수여야 합니다.`);
    }
    if (cartVersion !== undefined && (typeof cartVersion !== 'string' || !CART_VERSION_PATTERN.test(cartVersion))) {
      throw new BadRequestException('장바구니 항목의 버전이 올바르지 않습니다.');
    }
    return { sku, quantity, cartVersion };
  });
  lines.sort((a, b) => (a.sku < b.sku ? -1 : a.sku > b.sku ? 1 : 0));
  if (lines.some((line, index) => index > 0 && line.sku === lines[index - 1].sku)) {
    throw new BadRequestException('같은 상품을 한 주문에 두 번 넣을 수 없습니다.');
  }
  return lines;
}

/**
 * orders.total_krw(BIGINT UNSIGNED)를 문자열로 받아 정수로 바꿉니다. 드라이버의 BIGINT 변환 설정에 기대지 않고,
 * JS 정수로 정확히 표현할 수 없는 값은 잘라 내지 않고 오류로 처리합니다. 현재 입력 범위의 최댓값은 495억 원입니다.
 */
export function parseKrw(value: unknown): number {
  const amount = typeof value === 'string' && /^\d{1,16}$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(amount)) throw new Error('Order total is not an exact KRW integer');
  return amount;
}

const requestHash = (lines: OrderLine[]) => createHash('sha256').update(JSON.stringify(lines.map(({ sku, quantity }) => ({ sku, quantity })))).digest();

function newOrderNo() {
  const day = new Date().toISOString().slice(0, 10).replaceAll('-', '');
  return `O${day}-${randomBytes(5).toString('hex').toUpperCase()}`;
}

interface LockedProduct extends RowDataPacket {
  id: number;
  sku: string;
  name: string;
  priceKrw: number;
  stock: number;
  reserved: number;
  active: number;
}

interface OrderRow extends RowDataPacket {
  id: number;
  orderNo: string;
  status: string;
  totalKrw: string;
  subtotalKrw: string;
  shippingFeeKrw: string;
  requestHash: Buffer;
  shippingHash: Buffer | null;
  recipientName: string | null;
  recipientPhone: string | null;
  postalCode: string | null;
  address1: string | null;
  address2: string | null;
}

/**
 * 주문 조회에 쓰는 열. 금액은 BIGINT라 문자열로 받아 parseKrw로 바꿉니다.
 * 이전 버전 API가 만든 주문은 subtotal_krw가 NULL이고 배송비 0원이므로 상품 소계를 최종 합계로 읽습니다.
 */
const ORDER_COLUMNS = `orders.id AS id, order_no AS orderNo, status, CAST(total_krw AS CHAR) AS totalKrw, CAST(COALESCE(subtotal_krw, total_krw) AS CHAR) AS subtotalKrw,
  CAST(shipping_fee_krw AS CHAR) AS shippingFeeKrw, request_hash AS requestHash, shipping_hash AS shippingHash,
  recipient_name AS recipientName, recipient_phone AS recipientPhone, postal_code AS postalCode, address1, address2`;

const ORDER_PAGE_SIZE = 20;
type OrderSummaryRow = RowDataPacket & { orderNo: string; status: string; totalKrw: string; createdAt: string };

export interface Order {
  orderNo: string;
  status: string;
  /** 상품 소계 + 배송비 */
  totalKrw: number;
  subtotalKrw: number;
  shippingFeeKrw: number;
  /** 배송지 기능 이전에 만든 주문은 null */
  shipping: ShippingAddress | null;
  items: { sku: string; name: string; unitPriceKrw: number; quantity: number }[];
  /** 관리자가 운송장을 등록한 주문만 값이 있습니다. */
  shipment: Shipment | null;
}

@Injectable()
export class OrderService {
  private readonly logger = new Logger(OrderService.name);

  constructor(private readonly db: Database, private readonly shippingFee: ShippingFeeConfig) {}

  /**
   * 주문 저장과 재고 예약을 한 트랜잭션에서 처리합니다.
   * 1. SKU를 상품 ID로 바꾼 뒤 ID 오름차순으로 한 행씩 잠급니다. 모든 주문이 같은 순서로 잠가 교착을 피합니다.
   * 2. 잠금을 얻은 뒤 같은 고객의 같은 요청 키를 조회합니다. READ COMMITTED라서 먼저 커밋된 같은 키 주문이 보이며,
   *    재고를 다 쓴 상태여도 재전송은 재고 충돌이 아니라 기존 주문을 돌려받습니다.
   *    기존 주문은 저장된 배송지·배송비·합계 그대로 돌려줍니다. 같은 키로 배송지만 바꿔 보내면 SHIPPING_ADDRESS_CHANGED입니다.
   * 3. 가용 수량(stock − reserved)을 확인하고 주문·품목·예약·reserved를 저장합니다. 어느 단계든 실패하면 모두 되돌립니다.
   */
  async place(userId: number, idempotencyKey: string, items: unknown, shippingInput: unknown): Promise<{ order: Order; replayed: boolean }> {
    if (!KEY_PATTERN.test(idempotencyKey)) throw new BadRequestException('요청 키는 소문자 UUID 형식이어야 합니다.');
    const lines = normalizeLines(items);
    const shipping = normalizeShipping(shippingInput);
    const hash = requestHash(lines);
    const addressHash = shippingHash(shipping);
    let connection: PoolConnection | undefined;
    let commitSent = false;
    try {
      connection = await this.db.pool.getConnection();
      await connection.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      await connection.beginTransaction();

      const [found] = await connection.execute<RowDataPacket[]>(
        `SELECT id, sku FROM products WHERE sku IN (${lines.map(() => '?').join(', ')})`, lines.map((line) => line.sku),
      );
      if (found.length !== lines.length) throw new NotFoundException('주문할 수 없는 상품이 있습니다.');
      const ids = found.map((row) => Number(row.id)).sort((a, b) => a - b);
      const locked: LockedProduct[] = [];
      for (const id of ids) {
        const [rows] = await connection.execute<LockedProduct[]>(
          `SELECT id, sku, name, price_krw AS priceKrw, stock, reserved, active FROM products WHERE id = ? FOR UPDATE`, [id],
        );
        locked.push(rows[0]);
      }

      const previous = await this.findOrder(connection, userId, idempotencyKey);
      if (previous) {
        const order = await this.toOrder(connection, this.sameRequest(previous, hash, addressHash));
        await connection.rollback();
        return { order, replayed: true };
      }

      // 장바구니와 같이 비공개 상품은 없는 상품으로 취급합니다. 잠근 뒤에 확인해 공개 상태 변경과도 직렬화됩니다.
      if (locked.some((product) => !product.active)) throw new NotFoundException('주문할 수 없는 상품이 있습니다.');
      const lineBySku = new Map(lines.map((line) => [line.sku, line]));
      const shortages = locked
        .map((product) => {
          const requested = lineBySku.get(product.sku)!.quantity;
          const available = Number(product.stock) - Number(product.reserved);
          return { sku: product.sku, requested, available };
        })
        .filter(({ requested, available }) => requested > available);
      if (shortages.length > 0) {
        throw new ConflictException({
          statusCode: 409, error: 'Conflict', code: 'STOCK_CONFLICT', items: shortages,
          message: '재고가 부족한 상품이 있습니다. 수량을 줄이거나 다시 시도해 주세요.',
        });
      }

      const subtotalKrw = locked.reduce((sum, product) => sum + Number(product.priceKrw) * (lineBySku.get(product.sku)!.quantity), 0);
      const feeKrw = this.shippingFee.feeKrw;
      const [inserted] = await connection.execute<ResultSetHeader>(
        `INSERT INTO orders (order_no, user_id, idempotency_key, request_hash, shipping_hash, total_krw, subtotal_krw, shipping_fee_krw,
           recipient_name, recipient_phone, postal_code, address1, address2)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [newOrderNo(), userId, idempotencyKey, hash, addressHash, subtotalKrw + feeKrw, subtotalKrw, feeKrw,
          shipping.recipientName, shipping.phone, shipping.postalCode, shipping.address1, shipping.address2],
      );
      for (const product of locked) {
        const { quantity, cartVersion } = lineBySku.get(product.sku)!;
        await connection.execute(
          `INSERT INTO order_items (order_id, product_id, sku, name, unit_price_krw, quantity) VALUES (?, ?, ?, ?, ?, ?)`,
          [inserted.insertId, product.id, product.sku, product.name, product.priceKrw, quantity],
        );
        await connection.execute(
          `INSERT INTO inventory_reservations (order_id, product_id, quantity, expires_at)
           VALUES (?, ?, ?, UTC_TIMESTAMP(3) + INTERVAL ${RESERVATION_MINUTES} MINUTE)`,
          [inserted.insertId, product.id, quantity],
        );
        await connection.execute('UPDATE products SET reserved = reserved + ? WHERE id = ?', [quantity, product.id]);
        if (cartVersion) {
          // Delete only the cart row the customer saw. Retries return before this transaction reaches the deletion.
          await connection.execute(
            `DELETE ci FROM carts c JOIN cart_items ci ON ci.cart_id = c.id
             WHERE c.user_id = ? AND ci.product_id = ? AND ci.quantity = ? AND ${CART_VERSION_SQL} = ?`,
            [userId, product.id, quantity, cartVersion],
          );
        }
      }
      const order = await this.toOrder(connection, (await this.findOrder(connection, userId, idempotencyKey))!);
      commitSent = true;
      await connection.commit();
      return { order, replayed: false };
    } catch (error: unknown) {
      await connection?.rollback().catch(() => undefined);
      // 같은 고객의 같은 키가 동시에 저장된 경우입니다. 커밋된 쪽과 내용을 비교해 판정합니다.
      if (errorCode(error) === 'ER_DUP_ENTRY') return this.resolveDuplicate(userId, idempotencyKey, hash, addressHash);
      if (error instanceof HttpException) throw error;
      this.logger.error(`Order placement failed${commitSent ? ' after COMMIT was sent' : ''}: ${errorCode(error)}`);
      throw new ServiceUnavailableException({
        statusCode: 503, error: 'Service Unavailable', code: errorCode(error),
        outcome: commitSent ? 'unknown' : 'not_placed',
        message: commitSent
          ? '주문 결과를 확인하지 못했습니다. 같은 요청 키로 다시 보내면 주문은 한 번만 만들어집니다.'
          : '주문하지 못했습니다. 주문과 재고 예약은 저장되지 않았습니다.',
      });
    } finally {
      connection?.release();
    }
  }

  async listForCustomer(userId: number, page: number) {
    try {
      const [rows] = await this.db.pool.execute<OrderSummaryRow[]>(
        `SELECT order_no AS orderNo, status, CAST(total_krw AS CHAR) AS totalKrw,
                DATE_FORMAT(created_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS createdAt
         FROM orders WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
        [userId, ORDER_PAGE_SIZE + 1, (page - 1) * ORDER_PAGE_SIZE],
      );
      return {
        page,
        hasNext: rows.length > ORDER_PAGE_SIZE,
        orders: rows.slice(0, ORDER_PAGE_SIZE).map(({ orderNo, status, totalKrw, createdAt }) => ({
          orderNo, status, totalKrw: parseKrw(totalKrw), createdAt,
        })),
      };
    } catch (error: unknown) {
      this.logger.error(`Order list failed: ${errorCode(error)}`);
      throw new ServiceUnavailableException('주문 목록을 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.');
    }
  }

  /**
   * 고객 본인의 주문만 돌려줍니다. 다른 고객의 주문과 없는 주문은 구분하지 않고 404입니다.
   * 주문 상태와 배송 행은 한 문장(LEFT JOIN)으로 읽습니다. 문장을 나누면 문장마다 스냅샷이 달라
   * 그 사이에 발송이 커밋될 때 PAID와 운송장이 함께 보일 수 있습니다. 주문 품목은 생성 뒤 바뀌지 않아 따로 읽습니다.
   */
  async findForCustomer(userId: number, orderNo: string): Promise<Order> {
    if (!ORDER_NO_PATTERN.test(orderNo)) throw new NotFoundException('주문을 찾을 수 없습니다.');
    let connection: PoolConnection | undefined;
    try {
      connection = await this.db.pool.getConnection();
      const [rows] = await connection.execute<(OrderRow & ShipmentRow & { shipmentId: number | null })[]>(
        `SELECT ${ORDER_COLUMNS}, s.id AS shipmentId, ${SHIPMENT_COLUMNS}
         FROM orders LEFT JOIN shipments s ON s.order_id = orders.id
         WHERE orders.order_no = ? AND orders.user_id = ?`,
        [orderNo, userId],
      );
      const row = rows[0];
      if (!row) throw new NotFoundException('주문을 찾을 수 없습니다.');
      return { ...await this.toOrder(connection, row), shipment: row.shipmentId === null ? null : toShipment(row) };
    } catch (error: unknown) {
      if (error instanceof HttpException) throw error;
      this.logger.error(`Order query failed: ${errorCode(error)}`);
      throw new ServiceUnavailableException('주문을 조회할 수 없습니다. 잠시 후 다시 시도해 주세요.');
    } finally {
      connection?.release();
    }
  }

  private async findOrder(connection: PoolConnection, userId: number, idempotencyKey: string) {
    const [rows] = await connection.execute<OrderRow[]>(
      `SELECT ${ORDER_COLUMNS} FROM orders WHERE user_id = ? AND idempotency_key = ?`,
      [userId, idempotencyKey],
    );
    return rows[0];
  }

  private async toOrder(connection: PoolConnection, row: OrderRow): Promise<Order> {
    const [items] = await connection.execute<RowDataPacket[]>(
      `SELECT sku, name, unit_price_krw AS unitPriceKrw, quantity FROM order_items WHERE order_id = ? ORDER BY sku`, [row.id],
    );
    return {
      orderNo: row.orderNo,
      status: row.status,
      totalKrw: parseKrw(row.totalKrw),
      subtotalKrw: parseKrw(row.subtotalKrw),
      shippingFeeKrw: parseKrw(row.shippingFeeKrw),
      shipping: row.shippingHash === null ? null : {
        recipientName: row.recipientName ?? '',
        phone: row.recipientPhone ?? '',
        postalCode: row.postalCode ?? '',
        address1: row.address1 ?? '',
        address2: row.address2 ?? '',
      },
      items: items.map(({ sku, name, unitPriceKrw, quantity }) => ({ sku, name, unitPriceKrw, quantity })),
      // 주문 생성·재전송 응답에서는 발송 전이므로 조회하지 않습니다. 고객 주문 조회만 배송 행을 읽습니다.
      shipment: null,
    };
  }

  /**
   * 품목이 다르면 IDEMPOTENCY_KEY_REUSED, 품목은 같고 배송지만 다르면 SHIPPING_ADDRESS_CHANGED입니다.
   * 후자는 같은 고객의 주문이 이미 저장되어 있다는 뜻이므로 그 주문번호를 알려 고객이 저장된 배송지를 확인하게 합니다.
   * 배송지 기능 이전의 주문(shipping_hash 없음)은 품목만 비교합니다.
   */
  private sameRequest(previous: OrderRow, hash: Buffer, addressHash: Buffer) {
    if (!Buffer.from(previous.requestHash).equals(hash)) {
      throw new ConflictException({
        statusCode: 409, error: 'Conflict', code: 'IDEMPOTENCY_KEY_REUSED',
        message: '이미 다른 내용으로 사용한 요청 키입니다. 새 주문은 새 요청 키로 보내 주세요.',
      });
    }
    if (previous.shippingHash !== null && !Buffer.from(previous.shippingHash).equals(addressHash)) {
      throw new ConflictException({
        statusCode: 409, error: 'Conflict', code: 'SHIPPING_ADDRESS_CHANGED', orderNo: previous.orderNo,
        message: '이 주문 요청은 처음 입력한 배송지로 이미 접수되었습니다. 새 배송지는 반영하지 않았습니다.',
      });
    }
    return previous;
  }

  private async resolveDuplicate(userId: number, idempotencyKey: string, hash: Buffer, addressHash: Buffer) {
    const connection = await this.db.pool.getConnection();
    try {
      const previous = await this.findOrder(connection, userId, idempotencyKey);
      if (!previous) throw new ConflictException('주문 요청이 다른 요청과 충돌했습니다. 같은 요청 키로 다시 시도해 주세요.');
      return { order: await this.toOrder(connection, this.sameRequest(previous, hash, addressHash)), replayed: true };
    } finally {
      connection.release();
    }
  }
}

/** CustomerGuard를 통과한 요청. 주문 고객은 본문이 아니라 서버 세션으로만 정합니다. */
type CustomerRequest = HttpRequest & { customerUserId: number };

/**
 * 본문은 {items: [{sku, quantity}], shipping: {recipientName, phone, postalCode, address1, address2}}만 받습니다.
 * 가격·배송비·고객 등 다른 항목은 400이며, 가격과 배송비는 서버가 상품 행과 서버 설정으로 계산합니다.
 */
function parseOrderBody(body: unknown): { items: unknown; shipping: unknown } {
  const input = plainObject(body);
  rejectUnknownKeys(input, ['items', 'shipping']);
  if (Array.isArray(input.items)) {
    for (const item of input.items) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) throw new BadRequestException('주문 품목은 객체여야 합니다.');
      rejectUnknownKeys(item as Record<string, unknown>, ['sku', 'quantity', 'cartVersion']);
    }
  }
  return { items: input.items, shipping: input.shipping };
}

@Controller('orders')
@UseGuards(CustomerGuard)
export class OrdersController {
  constructor(private readonly orders: OrderService) {}

  /** 요청 키는 Idempotency-Key 헤더(소문자 UUID)입니다. 새 주문 201, 같은 키·같은 내용의 재전송은 기존 주문과 함께 200입니다. */
  @Post()
  async create(@Body() body: unknown, @Req() request: CustomerRequest, @Res({ passthrough: true }) response: { status(code: number): unknown }) {
    const key = request.headers['idempotency-key'];
    const { items, shipping } = parseOrderBody(body);
    const { order, replayed } = await this.orders.place(request.customerUserId, typeof key === 'string' ? key : '', items, shipping);
    response.status(replayed ? 200 : 201);
    return { order, replayed };
  }

  @Get()
  list(@Query('page') input: unknown, @Req() request: CustomerRequest) {
    if (input === undefined) return this.orders.listForCustomer(request.customerUserId, 1);
    if (typeof input !== 'string' || !/^[1-9][0-9]{0,8}$/.test(input)) {
      throw new BadRequestException('페이지 번호는 양의 정수여야 합니다.');
    }
    return this.orders.listForCustomer(request.customerUserId, Number(input));
  }

  @Get(':orderNo')
  async get(@Param('orderNo') orderNo: string, @Req() request: CustomerRequest) {
    return { order: await this.orders.findForCustomer(request.customerUserId, orderNo) };
  }
}
