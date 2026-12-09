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

@Injectable()
export class Database implements OnApplicationShutdown {
  readonly pool: Pool = Database.createPool();

  private static createPool(): Pool {
    const caFile = process.env.DB_SSL_CA_FILE;
    return createPool({
      host: requireEnv('DB_HOST'),
      port: Number(process.env.DB_PORT ?? '3306'),
      user: requireEnv('DB_USER'),
      password: requireEnv('DB_PASSWORD'),
      database: requireEnv('DB_NAME'),
      ssl: caFile ? { ca: readFileSync(caFile, 'utf8'), rejectUnauthorized: true, verifyIdentity: true } : undefined,
      allowPublicKeyRetrieval: !caFile && process.env.DB_ALLOW_PUBLIC_KEY_RETRIEVAL === '1',
      connectionLimit: 5,
      queueLimit: 20,
      connectTimeout: 2000,
    });
  }

  async onApplicationShutdown() {
    await this.pool.end();
  }
}
