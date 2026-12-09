import { readFileSync } from 'node:fs';
import { Injectable, OnApplicationShutdown } from '@nestjs/common';
import { createPool, Pool } from 'mysql2/promise';

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable: ${name}`);
  return value;
}

/** 로그에는 MySQL·네트워크 오류 코드만 남깁니다. */
export function errorCode(error: unknown): string {
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  return typeof code === 'string' && /^[A-Z_0-9]+$/.test(code) ? code : 'UNKNOWN';
}

/** api 프로세스의 mysql2 풀 연결 수입니다. TypeORM 읽기 풀(ORM_POOL_SIZE)과 합쳐 프로세스당 최대 연결 수가 됩니다. */
export const DB_POOL_SIZE = 5;

/**
 * 두 풀(mysql2 Database, TypeORM ProductsOrm)이 함께 쓰는 접속 설정입니다. 연결 수(connectionLimit)는 풀마다 따로 정합니다.
 * DB_SSL_CA_FILE이 있으면 인증서·호스트 이름을 검증하는 TLS로만 접속하고, 공개 키 조회는 끕니다.
 */
export function mysqlConnectionOptions() {
  const caFile = process.env.DB_SSL_CA_FILE;
  return {
    host: requireEnv('DB_HOST'),
    port: Number(process.env.DB_PORT ?? '3306'),
    user: requireEnv('DB_USER'),
    password: requireEnv('DB_PASSWORD'),
    database: requireEnv('DB_NAME'),
    ssl: caFile ? { ca: readFileSync(caFile, 'utf8'), rejectUnauthorized: true, verifyIdentity: true } : undefined,
    allowPublicKeyRetrieval: !caFile && process.env.DB_ALLOW_PUBLIC_KEY_RETRIEVAL === '1',
    queueLimit: 20,
    connectTimeout: 2000,
  };
}

@Injectable()
export class Database implements OnApplicationShutdown {
  readonly pool: Pool = createPool({ ...mysqlConnectionOptions(), connectionLimit: DB_POOL_SIZE });

  async onApplicationShutdown() {
    await this.pool.end();
  }
}
