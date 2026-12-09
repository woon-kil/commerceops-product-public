import {
  Controller, Get, Injectable, Logger, NotFoundException, Param, ServiceUnavailableException,
} from '@nestjs/common';
import { RowDataPacket } from 'mysql2/promise';
import { Database, errorCode } from './database';

interface ProductRow extends RowDataPacket {
  sku: string;
  name: string;
  description: string;
  priceKrw: number;
  stock: number;
}

// 공개 stock은 판매 가능 수량(총재고 − 미결제 주문 예약)입니다. DB CHECK로 reserved ≤ stock이라 음수가 되지 않습니다.
const productColumns = 'sku, name, description, price_krw AS priceKrw, CAST(stock AS SIGNED) - CAST(reserved AS SIGNED) AS stock';

@Injectable()
export class CatalogService {
  private readonly logger = new Logger(CatalogService.name);

  constructor(private readonly db: Database) {}

  async products() {
    const items = await this.queryProducts(
      `SELECT ${productColumns} FROM products WHERE active = 1 ORDER BY id LIMIT 100`,
    );
    return { items };
  }

  async product(sku: string) {
    const [product] = await this.queryProducts(
      `SELECT ${productColumns} FROM products WHERE active = 1 AND sku = ?`,
      [sku],
    );
    return product;
  }

  private async queryProducts(sql: string, values: string[] = []) {
    try {
      const [rows] = await this.db.pool.execute<ProductRow[]>({ sql, timeout: 2500 }, values);
      return rows;
    } catch (error: unknown) {
      this.logger.error(`Catalog query failed: ${errorCode(error)}`);
      throw new ServiceUnavailableException('상품 데이터베이스에 연결할 수 없습니다.');
    }
  }
}

@Controller('products')
export class CatalogController {
  constructor(private readonly catalog: CatalogService) {}

  @Get()
  list() {
    return this.catalog.products();
  }

  @Get(':sku')
  async detail(@Param('sku') sku: string) {
    const product = await this.catalog.product(sku);
    if (!product) throw new NotFoundException('상품을 찾을 수 없습니다.');
    return product;
  }
}
