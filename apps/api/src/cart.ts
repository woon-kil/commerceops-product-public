import {
  BadRequestException, Body, CanActivate, ConflictException, Controller, Delete, ExecutionContext, Get, HttpCode,
  HttpException, Injectable, Logger, NotFoundException, Param, Put, Req, ServiceUnavailableException, UseGuards,
} from '@nestjs/common';
import { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { plainObject, rejectUnknownKeys } from './admin';
import { AuthService, HttpRequest, requireAppOrigin, requireJsonBody } from './auth';
import { Database, errorCode } from './database';
import { ShippingFeeConfig } from './shipping';

/** cart_items.quantity CHECK 상한과 같습니다. */
export const MAX_CART_QUANTITY = 99;

/** CustomerGuard를 통과한 요청. 장바구니 주인은 요청 본문이 아니라 서버 세션으로만 정합니다. */
type CustomerRequest = HttpRequest & { customerUserId: number };

/**
 * 로그인한 사용자만 통과시킵니다(역할 무관). 쓰기 요청은 관리자 API와 같은 Origin 대조를 하고,
 * 본문이 있는 PUT·POST는 JSON만 받습니다. DELETE는 본문이 없고 다른 출처에서 보내려면 사전 요청이 필요하므로 Origin만 봅니다.
 */
@Injectable()
export class CustomerGuard implements CanActivate {
  private readonly logger = new Logger(CustomerGuard.name);

  constructor(private readonly auth: AuthService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<HttpRequest & { method: string }>();
    const user = await this.auth.requireUser(request, this.logger);
    Object.assign(request, { customerUserId: Number(user.id) } satisfies Pick<CustomerRequest, 'customerUserId'>);
    if (request.method !== 'GET' && request.method !== 'HEAD') requireAppOrigin(request);
    if (request.method === 'PUT' || request.method === 'POST') requireJsonBody(request);
    return true;
  }
}

function parseQuantity(body: unknown): number {
  const input = plainObject(body);
  rejectUnknownKeys(input, ['quantity']);
  const quantity = input.quantity;
  if (typeof quantity !== 'number' || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > MAX_CART_QUANTITY) {
    throw new BadRequestException(`수량은 1~${MAX_CART_QUANTITY} 정수여야 합니다.`);
  }
  return quantity;
}

// ID distinguishes a removed and re-added item. The timestamp changes only on a quantity change.
export const CART_VERSION_SQL = "CONCAT(ci.id, ':', DATE_FORMAT(ci.updated_at, '%Y%m%d%H%i%s%f'))";
export const CART_VERSION_PATTERN = /^[1-9][0-9]{0,19}:[0-9]{20}$/;

interface CartRow extends RowDataPacket {
  sku: string;
  name: string;
  priceKrw: number;
  stock: number;
  active: number;
  quantity: number;
  version: string;
}

/**
 * 항목 상태: ok, unavailable(판매 중지), insufficient_stock(판매 가능 수량보다 많이 담음).
 * stock은 카탈로그와 같은 판매 가능 수량(총재고 − 미결제 주문 예약)입니다.
 * 합계는 ok 항목만 셉니다. 장바구니는 재고를 예약하지 않으므로 담은 뒤 재고가 줄면 여기서 알립니다.
 */
function toCart(rows: CartRow[]) {
  const items = rows.map((row) => {
    const status = !row.active ? 'unavailable' : row.stock < row.quantity ? 'insufficient_stock' : 'ok';
    return {
      sku: row.sku,
      name: row.name,
      priceKrw: row.priceKrw,
      quantity: row.quantity,
      version: row.version,
      stock: row.stock,
      lineTotalKrw: row.priceKrw * row.quantity,
      status,
    };
  });
  const orderable = items.filter((item) => item.status === 'ok');
  return {
    items,
    totalQuantity: orderable.reduce((sum, item) => sum + item.quantity, 0),
    totalKrw: orderable.reduce((sum, item) => sum + item.lineTotalKrw, 0),
    hasProblems: orderable.length !== items.length,
  };
}

@Injectable()
export class CartService {
  private readonly logger = new Logger(CartService.name);

  constructor(private readonly db: Database, private readonly shippingFee: ShippingFeeConfig) {}

  /** 조회는 장바구니 행을 만들지 않습니다. 없으면 빈 장바구니입니다. */
  async cart(userId: number) {
    return this.guard('Cart query', async () => {
      const [rows] = await this.db.pool.execute<CartRow[]>(
        `SELECT p.sku, p.name, p.price_krw AS priceKrw, CAST(p.stock AS SIGNED) - CAST(p.reserved AS SIGNED) AS stock, p.active, ci.quantity, ${CART_VERSION_SQL} AS version
         FROM carts c JOIN cart_items ci ON ci.cart_id = c.id JOIN products p ON p.id = ci.product_id
         WHERE c.user_id = ? ORDER BY ci.id`,
        [userId],
      );
      // 주문 확인 화면의 예상 합계용입니다. 실제 배송비는 주문할 때 서버가 다시 정해 주문에 저장합니다.
      return { ...toCart(rows), shippingFeeKrw: this.shippingFee.feeKrw };
    });
  }

  /**
   * 수량을 그 값으로 설정합니다(더하지 않음). 같은 요청을 다시 보내도 결과가 같습니다.
   * 상품 재고는 읽기만 하고 잠그거나 바꾸지 않습니다.
   */
  async setQuantity(userId: number, sku: string, quantity: number) {
    await this.guard('Cart update', async () => {
      const [products] = await this.db.pool.execute<RowDataPacket[]>(
        'SELECT id, CAST(stock AS SIGNED) - CAST(reserved AS SIGNED) AS stock FROM products WHERE sku = ? AND active = 1', [sku],
      );
      const product = products[0];
      if (!product) throw new NotFoundException('상품을 찾을 수 없습니다.');
      const stock = Number(product.stock);
      if (stock === 0) throw new ConflictException({ statusCode: 409, error: 'Conflict', stock, message: '품절된 상품입니다.' });
      if (quantity > stock) {
        throw new ConflictException({ statusCode: 409, error: 'Conflict', stock, message: `재고가 ${stock}개뿐입니다. ${stock}개 이하로 담아 주세요.` });
      }
      const [cart] = await this.db.pool.execute<ResultSetHeader>(
        `INSERT INTO carts (user_id) VALUES (?)
         ON DUPLICATE KEY UPDATE updated_at = UTC_TIMESTAMP(3), id = LAST_INSERT_ID(id)`,
        [userId],
      );
      await this.db.pool.execute(
        `INSERT INTO cart_items (cart_id, product_id, quantity) VALUES (?, ?, ?) AS new
         ON DUPLICATE KEY UPDATE
           updated_at = IF(cart_items.quantity = new.quantity, cart_items.updated_at,
             GREATEST(UTC_TIMESTAMP(3), cart_items.updated_at + INTERVAL 1000 MICROSECOND)),
           quantity = new.quantity`,
        [cart.insertId, product.id, quantity],
      );
    });
    return this.cart(userId);
  }

  /** 담겨 있지 않아도 성공입니다(결과가 같음). */
  async remove(userId: number, sku: string) {
    await this.guard('Cart delete', () => this.db.pool.execute(
      `DELETE ci FROM cart_items ci JOIN carts c ON c.id = ci.cart_id JOIN products p ON p.id = ci.product_id
       WHERE c.user_id = ? AND p.sku = ?`,
      [userId, sku],
    ));
  }

  private async guard<T>(label: string, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error: unknown) {
      if (error instanceof HttpException) throw error;
      this.logger.error(`${label} failed: ${errorCode(error)}`);
      throw new ServiceUnavailableException('장바구니를 처리할 수 없습니다. 잠시 후 다시 시도해 주세요.');
    }
  }
}

@Controller('cart')
@UseGuards(CustomerGuard)
export class CartController {
  constructor(private readonly carts: CartService) {}

  @Get()
  get(@Req() request: CustomerRequest) {
    return this.carts.cart(request.customerUserId);
  }

  @Put('items/:sku')
  put(@Param('sku') sku: string, @Body() body: unknown, @Req() request: CustomerRequest) {
    return this.carts.setQuantity(request.customerUserId, sku, parseQuantity(body));
  }

  @Delete('items/:sku')
  @HttpCode(204)
  async remove(@Param('sku') sku: string, @Req() request: CustomerRequest) {
    await this.carts.remove(request.customerUserId, sku);
  }
}
