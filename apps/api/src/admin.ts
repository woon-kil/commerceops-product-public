import {
  BadRequestException, Body, CanActivate, ConflictException, Controller, ExecutionContext, ForbiddenException, Get,
  HttpCode, Injectable, Logger, NotFoundException, Param, Patch, Post, Query, ServiceUnavailableException, UseGuards,
} from '@nestjs/common';
import { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { Like } from 'typeorm';
import { AuthService, HttpRequest, requireAppOrigin, requireJsonBody } from './auth';
import { Database, errorCode } from './database';
import { ProductsOrm } from './products-orm';

const SKU_PATTERN = /^[A-Z0-9]+(?:-[A-Z0-9]+)*$/;
const SKU_MAX_LENGTH = 40;
const NAME_MAX_LENGTH = 120;
const DESCRIPTION_MAX_LENGTH = 300;
const MAX_PRICE_KRW = 10_000_000;
const ADMIN_PAGE_SIZE = 50;
const MAX_PAGE = 100_000;
const SKU_SEARCH_PATTERN = /^[A-Z0-9-]+$/;

/** AdminGuard를 통과한 요청. 담당자 기록에는 클라이언트 입력이 아니라 이 값을 씁니다. */
export type AdminRequest = HttpRequest & { adminUserId: number };

/**
 * 모든 관리자 요청에서 세션과 현재 DB 역할을 다시 확인합니다. 역할을 회수하면 기존 세션도 바로 거절됩니다.
 * 쓰기 요청은 로그아웃과 같은 Origin 대조에 더해 JSON 본문만 받습니다. 브라우저가 사전 요청 없이 보낼 수 있는
 * 폼·텍스트 본문을 막기 위해서입니다. Origin이 없는 요청은 웹 서버의 내부 호출이므로 허용합니다.
 */
@Injectable()
export class AdminGuard implements CanActivate {
  private readonly logger = new Logger(AdminGuard.name);

  constructor(private readonly auth: AuthService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<HttpRequest & { method: string }>();
    const user = await this.auth.requireUser(request, this.logger);
    if (user.role !== 'ADMIN') throw new ForbiddenException('관리자 권한이 필요합니다.');
    Object.assign(request, { adminUserId: Number(user.id) } satisfies Pick<AdminRequest, 'adminUserId'>);

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      requireAppOrigin(request);
      requireJsonBody(request);
    }
    return true;
  }
}

// ---- 입력 검증 ----
interface NewProduct {
  sku: string;
  name: string;
  description: string;
  priceKrw: number;
}
type ProductChanges = Partial<Pick<NewProduct, 'name' | 'description' | 'priceKrw'>> & { active?: boolean };

export function plainObject(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new BadRequestException('요청 본문은 JSON 객체여야 합니다.');
  }
  return body as Record<string, unknown>;
}

export function rejectUnknownKeys(body: Record<string, unknown>, allowed: readonly string[]) {
  const unknown = Object.keys(body).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) throw new BadRequestException(`변경할 수 없는 항목입니다: ${unknown.join(', ')}`);
}

/** MySQL utf8mb4 VARCHAR 길이와 맞추기 위해 코드 포인트 수로 셉니다. */
export function text(value: unknown, label: string, min: number, max: number): string {
  if (typeof value !== 'string') throw new BadRequestException(`${label}은(는) 문자열이어야 합니다.`);
  const trimmed = value.trim();
  const length = [...trimmed].length;
  if (length < min || length > max) {
    throw new BadRequestException(min > 0 ? `${label}은(는) ${min}~${max}자여야 합니다.` : `${label}은(는) ${max}자 이하여야 합니다.`);
  }
  return trimmed;
}

function price(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > MAX_PRICE_KRW) {
    throw new BadRequestException(`가격은 1~${MAX_PRICE_KRW.toLocaleString('ko-KR')}원의 정수여야 합니다.`);
  }
  return value;
}

function parseNewProduct(body: unknown): NewProduct {
  const input = plainObject(body);
  rejectUnknownKeys(input, ['sku', 'name', 'description', 'priceKrw']);
  const sku = input.sku;
  if (typeof sku !== 'string' || sku.length > SKU_MAX_LENGTH || !SKU_PATTERN.test(sku)) {
    throw new BadRequestException(`SKU는 영문 대문자·숫자·하이픈으로 ${SKU_MAX_LENGTH}자 이하여야 합니다.`);
  }
  return {
    sku,
    name: text(input.name, '상품명', 1, NAME_MAX_LENGTH),
    description: text(input.description ?? '', '설명', 0, DESCRIPTION_MAX_LENGTH),
    priceKrw: price(input.priceKrw),
  };
}

function parseChanges(body: unknown): ProductChanges {
  const input = plainObject(body);
  rejectUnknownKeys(input, ['name', 'description', 'priceKrw', 'active']);
  const changes: ProductChanges = {};
  if ('name' in input) changes.name = text(input.name, '상품명', 1, NAME_MAX_LENGTH);
  if ('description' in input) changes.description = text(input.description, '설명', 0, DESCRIPTION_MAX_LENGTH);
  if ('priceKrw' in input) changes.priceKrw = price(input.priceKrw);
  if ('active' in input) {
    if (typeof input.active !== 'boolean') throw new BadRequestException('공개 상태는 true 또는 false여야 합니다.');
    changes.active = input.active;
  }
  if (Object.keys(changes).length === 0) throw new BadRequestException('수정할 항목이 없습니다.');
  return changes;
}

interface ListQuery {
  page: number;
  sku?: string;
}

/** 페이지는 1 이상의 정수, SKU 검색어는 SKU에 쓸 수 있는 문자만 받습니다. LIKE 와일드카드가 끼어들 수 없습니다. */
function parseListQuery(page: unknown, sku: unknown): ListQuery {
  let pageNumber = 1;
  if (page !== undefined) {
    if (typeof page !== 'string' || !/^[1-9]\d*$/.test(page) || Number(page) > MAX_PAGE) {
      throw new BadRequestException(`페이지는 1~${MAX_PAGE} 사이의 정수여야 합니다.`);
    }
    pageNumber = Number(page);
  }
  if (sku === undefined) return { page: pageNumber };
  const search = typeof sku === 'string' ? sku.trim().toUpperCase() : '';
  if (search.length === 0 || search.length > SKU_MAX_LENGTH || !SKU_SEARCH_PATTERN.test(search)) {
    throw new BadRequestException(`SKU 검색어는 영문·숫자·하이픈으로 1~${SKU_MAX_LENGTH}자여야 합니다.`);
  }
  return { page: pageNumber, sku: search };
}

// ---- 저장소 ----
interface AdminProductRow extends RowDataPacket {
  sku: string;
  name: string;
  description: string;
  priceKrw: number;
  stock: number;
  active: number;
}

const adminColumns = 'sku, name, description, price_krw AS priceKrw, stock, active';
type ProductFields = Pick<AdminProductRow, 'sku' | 'name' | 'description' | 'priceKrw' | 'stock'> & { active: number | boolean };
const toProduct = ({ sku, name, description, priceKrw, stock, active }: ProductFields) => ({
  sku, name, description, priceKrw, stock, active: Boolean(active),
});
const ormColumns = { sku: true, name: true, description: true, priceKrw: true, stock: true, active: true } as const;

@Injectable()
export class AdminProductsService {
  private readonly logger = new Logger(AdminProductsService.name);

  constructor(private readonly db: Database, private readonly orm: ProductsOrm) {}

  /**
   * 최근 등록 순으로 한 페이지씩 돌려줍니다. 페이지 범위를 넘으면 빈 목록입니다. 조회는 TypeORM 읽기 풀을 씁니다.
   * SKU 검색어는 parseListQuery가 영문·숫자·하이픈만 받으므로 LIKE 와일드카드가 끼어들 수 없고, 값은 바인딩됩니다.
   */
  async list({ page, sku }: ListQuery) {
    const where = sku === undefined ? {} : { sku: Like(`%${sku}%`) };
    const [rows, total] = await this.run(async () => {
      const products = await this.orm.products();
      return Promise.all([
        products.find({ select: ormColumns, where, order: { id: 'DESC' }, take: ADMIN_PAGE_SIZE, skip: (page - 1) * ADMIN_PAGE_SIZE }),
        products.count({ where }),
      ]);
    });
    return { items: rows.map(toProduct), page, pageSize: ADMIN_PAGE_SIZE, total };
  }

  /** 관리자 상세 GET입니다. TypeORM 읽기 풀을 씁니다. */
  async get(sku: string) {
    const row = await this.run(async () => (await this.orm.products()).findOne({ select: ormColumns, where: { sku } }));
    if (!row) throw new NotFoundException('상품을 찾을 수 없습니다.');
    return toProduct(row);
  }

  /** 등록·수정 직후의 재조회입니다. 쓰기 경로는 범위 밖이라 기존 mysql2 풀에서 읽습니다(ORM 연결 실패가 저장 응답을 바꾸지 않게). */
  private async reload(sku: string) {
    const [rows] = await this.run(() => this.db.pool.execute<AdminProductRow[]>(
      `SELECT ${adminColumns} FROM products WHERE sku = ?`, [sku],
    ));
    if (!rows[0]) throw new NotFoundException('상품을 찾을 수 없습니다.');
    return toProduct(rows[0]);
  }

  /** 새 상품은 비공개·재고 0으로 시작합니다. 중복 SKU는 UNIQUE 제약 위반으로 판정합니다. */
  async create(product: NewProduct) {
    try {
      await this.db.pool.execute<ResultSetHeader>(
        `INSERT INTO products (sku, name, description, price_krw, stock, active) VALUES (?, ?, ?, ?, 0, FALSE)`,
        [product.sku, product.name, product.description, product.priceKrw],
      );
    } catch (error: unknown) {
      if (errorCode(error) === 'ER_DUP_ENTRY') throw new ConflictException('이미 등록된 SKU입니다.');
      this.logger.error(`Admin product create failed: ${errorCode(error)}`);
      throw new ServiceUnavailableException('상품 데이터베이스에 연결할 수 없습니다.');
    }
    return this.reload(product.sku);
  }

  /** SKU와 재고는 바꾸지 않습니다. 같은 값으로 수정해도 성공하도록 존재 여부는 다시 조회해 판정합니다. */
  async update(sku: string, changes: ProductChanges) {
    const columns: Record<keyof ProductChanges, string> = {
      name: 'name', description: 'description', priceKrw: 'price_krw', active: 'active',
    };
    const keys = (Object.keys(changes) as (keyof ProductChanges)[]).filter((key) => changes[key] !== undefined);
    await this.run(() => this.db.pool.execute<ResultSetHeader>(
      `UPDATE products SET ${keys.map((key) => `${columns[key]} = ?`).join(', ')} WHERE sku = ?`,
      [...keys.map((key) => changes[key] as string | number | boolean), sku],
    ));
    return this.reload(sku);
  }

  private async run<T>(query: () => Promise<T>): Promise<T> {
    try {
      return await query();
    } catch (error: unknown) {
      this.logger.error(`Admin product query failed: ${errorCode(error)}`);
      throw new ServiceUnavailableException('상품 데이터베이스에 연결할 수 없습니다.');
    }
  }
}

@Controller('admin/products')
@UseGuards(AdminGuard)
export class AdminProductsController {
  constructor(private readonly products: AdminProductsService) {}

  @Get()
  list(@Query('page') page: unknown, @Query('sku') sku: unknown) {
    return this.products.list(parseListQuery(page, sku));
  }

  @Get(':sku')
  detail(@Param('sku') sku: string) {
    return this.products.get(sku);
  }

  @Post()
  @HttpCode(201)
  create(@Body() body: unknown) {
    return this.products.create(parseNewProduct(body));
  }

  @Patch(':sku')
  update(@Param('sku') sku: string, @Body() body: unknown) {
    return this.products.update(sku, parseChanges(body));
  }
}
