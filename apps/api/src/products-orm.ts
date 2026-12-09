import { Inject, Injectable, OnApplicationShutdown, Optional } from '@nestjs/common';
import * as mysql2 from 'mysql2';
import { Column, DataSource, Entity, PrimaryColumn } from 'typeorm';
import { mysqlConnectionOptions } from './database';

/** TypeORM 읽기 풀의 연결 수입니다. 관리자 목록이 목록·건수 쿼리 2개를 동시에 실행하므로 2입니다. */
export const ORM_POOL_SIZE = 2;

/**
 * 기존 products 테이블(db/init/001-products.sql)의 읽기 전용 매핑입니다. 스키마는 SQL 파일이 원본이고,
 * 모든 컬럼이 insert·update: false라 이 엔티티로는 쓰지 않습니다. 쓰기는 기존 mysql2 경로가 맡습니다.
 */
@Entity({ name: 'products' })
export class ProductRecord {
  @PrimaryColumn({ type: 'int', unsigned: true, insert: false, update: false })
  id!: number;

  @Column({ type: 'varchar', length: 40, insert: false, update: false })
  sku!: string;

  @Column({ type: 'varchar', length: 120, insert: false, update: false })
  name!: string;

  @Column({ type: 'varchar', length: 300, insert: false, update: false })
  description!: string;

  @Column({ name: 'price_krw', type: 'int', unsigned: true, insert: false, update: false })
  priceKrw!: number;

  @Column({ type: 'int', unsigned: true, insert: false, update: false })
  stock!: number;

  @Column({ type: 'boolean', insert: false, update: false })
  active!: boolean;
}

/** 접속 설정은 mysql2 풀과 같은 mysqlConnectionOptions를 extra로 넘겨 TLS 검증·대기열·시간 제한을 그대로 씁니다. */
export function ormDataSource() {
  const connection = mysqlConnectionOptions();
  return new DataSource({
    type: 'mysql',
    driver: mysql2,
    database: connection.database,
    entities: [ProductRecord],
    synchronize: false,
    migrationsRun: false,
    migrations: [],
    dropSchema: false,
    logging: false,
    poolSize: ORM_POOL_SIZE,
    extra: { ...connection, connectionLimit: ORM_POOL_SIZE },
  });
}

export const ORM_DATA_SOURCE = 'ORM_DATA_SOURCE';

/**
 * 관리자 상품 조회용 TypeORM DataSource입니다. 기존 mysql2 풀처럼 DB가 없어도 api는 기동하고, 첫 조회 때 연결합니다.
 * 연결에 실패하면 그 요청은 실패(호출 측이 503)하고 다음 요청에서 다시 연결합니다. 동시에 들어온 첫 요청은 같은 연결 시도를 기다립니다.
 */
@Injectable()
export class ProductsOrm implements OnApplicationShutdown {
  private readonly dataSource: DataSource;
  private connecting?: Promise<DataSource>;

  /** 테스트는 ORM_DATA_SOURCE로 DataSource를 바꿔 넣을 수 있습니다. 앱에는 이 provider가 없어 환경 변수로 만듭니다. */
  constructor(@Optional() @Inject(ORM_DATA_SOURCE) dataSource?: DataSource) {
    this.dataSource = dataSource ?? ormDataSource();
  }

  async products() {
    return (await this.connect()).getRepository(ProductRecord);
  }

  private connect(): Promise<DataSource> {
    if (this.dataSource.isInitialized) return Promise.resolve(this.dataSource);
    this.connecting ??= this.dataSource.initialize().catch((error: unknown) => {
      this.connecting = undefined;
      throw error;
    });
    return this.connecting;
  }

  async onApplicationShutdown() {
    await this.connecting?.catch(() => undefined);
    if (this.dataSource.isInitialized) await this.dataSource.destroy();
  }
}
