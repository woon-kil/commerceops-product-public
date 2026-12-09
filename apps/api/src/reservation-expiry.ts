import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { RowDataPacket } from 'mysql2/promise';
import { Database, errorCode } from './database';

/** payment_pending: 결제 승인 중이거나 결과를 모르는 결제(payments CONFIRMING·UNKNOWN)가 있어 예약을 유지합니다. */
export type ExpiryResult = 'expired' | 'not_due' | 'not_pending' | 'payment_pending' | 'not_found';

/**
 * 미결제 주문의 재고 예약 만료. API 프로세스에서는 ReservationExpiryScheduler가 주기적으로 expireDue를 호출합니다.
 * 만료 시각은 주문 생성 때 예약 행에 저장한 expires_at이며, DB 시각(UTC_TIMESTAMP)과 비교합니다.
 * 예약 행은 해제 시 삭제합니다. 주문 품목(order_items)과 EXPIRED 상태가 기록으로 남습니다.
 */
@Injectable()
export class ReservationExpiryService {
  private readonly logger = new Logger(ReservationExpiryService.name);
  /** 직전 실행에서 마지막으로 시도한 주문 ID. 다음 실행은 이 ID 뒤부터 고릅니다(프로세스 메모리, 재시작 시 0). */
  private cursor = 0;

  constructor(private readonly db: Database) {}

  /**
   * 주문 하나를 만료합니다. 한 트랜잭션에서 다음 순서로 처리합니다.
   * 1. 주문 행을 잠급니다. 결제 확정 등 같은 주문의 다른 상태 변경과 이 지점에서 직렬화됩니다.
   * 2. PENDING_PAYMENT가 아니거나 만료 시각 전이면 아무것도 바꾸지 않습니다. 이미 EXPIRED면 not_pending이므로
   *    (결제 승인 중이거나 결과를 모르는 결제가 있으면 payment_pending으로 두고 예약을 풀지 않습니다. 승인도 주문 행을 먼저 잠급니다.)
   *    동시·반복 처리에서도 reserved는 한 번만 줄어듭니다.
   * 3. 예약된 상품을 ID 오름차순으로 잠그고 reserved를 줄인 뒤 예약 행을 지우고 주문을 EXPIRED로 바꿉니다.
   *    총재고 stock은 바꾸지 않습니다. 어느 단계든 실패하면 모두 되돌립니다.
   */
  async expireOrder(orderId: number): Promise<ExpiryResult> {
    const connection = await this.db.pool.getConnection();
    try {
      await connection.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      await connection.beginTransaction();
      const [orders] = await connection.execute<RowDataPacket[]>(
        `SELECT o.status,
                (SELECT MAX(r.expires_at) <= UTC_TIMESTAMP(3) FROM inventory_reservations r WHERE r.order_id = o.id) AS due,
                EXISTS (SELECT 1 FROM payments p WHERE p.order_id = o.id AND p.status IN ('CONFIRMING', 'UNKNOWN')) AS paying
         FROM orders o WHERE o.id = ? FOR UPDATE`,
        [orderId],
      );
      const order = orders[0];
      const result: ExpiryResult | undefined = !order ? 'not_found'
        : order.status !== 'PENDING_PAYMENT' ? 'not_pending'
          : Number(order.due) !== 1 ? 'not_due'
            : Number(order.paying) === 1 ? 'payment_pending' : undefined;
      if (result) {
        await connection.rollback();
        return result;
      }

      const [reservations] = await connection.execute<RowDataPacket[]>(
        'SELECT product_id AS productId, quantity FROM inventory_reservations WHERE order_id = ? ORDER BY product_id', [orderId],
      );
      for (const { productId, quantity } of reservations) {
        await connection.execute('SELECT id FROM products WHERE id = ? FOR UPDATE', [productId]);
        await connection.execute('UPDATE products SET reserved = reserved - ? WHERE id = ?', [quantity, productId]);
      }
      await connection.execute('DELETE FROM inventory_reservations WHERE order_id = ?', [orderId]);
      await connection.execute(
        `UPDATE orders SET status = 'EXPIRED', updated_at = UTC_TIMESTAMP(3) WHERE id = ?`, [orderId],
      );
      await connection.commit();
      return 'expired';
    } catch (error: unknown) {
      await connection.rollback().catch(() => undefined);
      this.logger.error(`Reservation expiry failed: ${errorCode(error)}`);
      throw error;
    } finally {
      connection.release();
    }
  }

  /**
   * 만료 시각이 지난 미결제 주문을 최대 limit건 처리합니다. 주문마다 별도 트랜잭션입니다.
   * 대상은 직전 실행에서 마지막으로 시도한 주문 ID 다음부터 ID 순으로 고르고, 그 뒤에 남은 대상이 limit보다 적으면
   * 처음(가장 작은 ID)으로 돌아가 나머지를 채웁니다. 계속 실패하는 주문이 앞쪽 limit건을 차지해도 뒤 주문이 다음 실행에서
   * 처리되고, 실패한 주문은 순환이 돌아올 때 다시 시도됩니다. 만료 대상 N건은 최대 ⌈N/limit⌉번의 실행 안에 모두 한 번씩 시도됩니다.
   * 한 주문의 실패는 그 주문만 되돌리고 failed로 센 뒤 다음 주문을 계속 처리합니다.
   */
  async expireDue(limit = 100): Promise<Record<ExpiryResult | 'failed', number>> {
    const after = this.cursor;
    const ids = await this.dueIds('o.id > ?', after, limit);
    if (after > 0 && ids.length < limit) ids.push(...await this.dueIds('o.id <= ?', after, limit - ids.length));
    this.cursor = ids.at(-1) ?? 0;
    const counts: Record<ExpiryResult | 'failed', number> = { expired: 0, not_due: 0, not_pending: 0, payment_pending: 0, not_found: 0, failed: 0 };
    for (const id of ids) {
      try {
        counts[await this.expireOrder(id)] += 1;
      } catch {
        // expireOrder가 롤백하고 오류 코드를 기록했습니다.
        counts.failed += 1;
      }
    }
    return counts;
  }

  private async dueIds(range: 'o.id > ?' | 'o.id <= ?', cursor: number, limit: number): Promise<number[]> {
    const [rows] = await this.db.pool.query<RowDataPacket[]>(
      `SELECT o.id FROM orders o JOIN inventory_reservations r ON r.order_id = o.id
       WHERE o.status = 'PENDING_PAYMENT' AND ${range}
       GROUP BY o.id HAVING MAX(r.expires_at) <= UTC_TIMESTAMP(3)
       ORDER BY o.id LIMIT ?`,
      [cursor, limit],
    );
    return rows.map((row) => Number(row.id));
  }
}

/** 0이면 주기 실행을 끕니다. 잘못된 값이면 앱 시작을 멈춥니다. */
export function expiryIntervalMs(value = process.env.RESERVATION_EXPIRY_INTERVAL_MS): number {
  if (value === undefined || value === '') return 60_000;
  const ms = /^\d{1,9}$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(ms)) throw new Error('RESERVATION_EXPIRY_INTERVAL_MS must be a non-negative integer');
  return ms;
}

/**
 * API 프로세스 안에서 만료 작업을 주기적으로 실행합니다.
 * 다음 실행은 이전 실행이 끝난 뒤에 예약하므로 한 프로세스 안에서 실행이 겹치지 않습니다. 실행 하나가 실패해도 다음 실행은 예약됩니다.
 * 여러 프로세스가 동시에 돌아도 expireOrder가 주문 행 잠금과 상태 확인으로 한 번만 만료합니다.
 * 종료 시에는 DB 풀을 닫기 전(onModuleDestroy) 타이머를 지우고 진행 중인 실행이 끝나기를 기다립니다.
 */
@Injectable()
export class ReservationExpiryScheduler implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(ReservationExpiryScheduler.name);
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private stopped = false;

  private readonly intervalMs = expiryIntervalMs();

  constructor(private readonly expiry: ReservationExpiryService) {}

  onApplicationBootstrap() {
    if (this.intervalMs > 0) this.schedule();
  }

  async onModuleDestroy() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    await this.running;
  }

  /** 실행 중이면 새로 시작하지 않고 진행 중인 실행을 기다립니다. */
  runOnce(): Promise<void> {
    this.running ??= this.expiry.expireDue()
      .then((counts) => {
        if (counts.expired > 0 || counts.failed > 0) this.logger.log(`Reservation expiry: ${JSON.stringify(counts)}`);
      })
      .catch((error: unknown) => this.logger.error(`Reservation expiry batch failed: ${errorCode(error)}`))
      .finally(() => { this.running = undefined; });
    return this.running;
  }

  private schedule() {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      void this.runOnce().then(() => this.schedule());
    }, this.intervalMs);
  }
}
