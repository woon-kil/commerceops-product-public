import { createHmac, randomUUID } from 'node:crypto';
import {
  Body, ConflictException, Controller, Get, HttpException, Injectable, Logger, NotFoundException, OnApplicationBootstrap, OnModuleDestroy,
  Param, Post, Req, Res, ServiceUnavailableException, UseGuards, BadRequestException,
} from '@nestjs/common';
import { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { plainObject, rejectUnknownKeys } from './admin';
import { HttpRequest } from './auth';
import { CustomerGuard } from './cart';
import { Database, errorCode } from './database';
import { Order, OrderService, parseKrw } from './orders';
import { expiryIntervalMs } from './reservation-expiry';
import { TossClient, TossKeyType, TossPayment, TossResult } from './toss';

/**
 * Toss 결제 승인과 복구(POC).
 * 승인 순서
 * 1. 주문 행을 잠그고 요청 금액을 DB의 최종 합계(total_krw)와 비교합니다. 다르면 Toss를 호출하지 않고 409입니다.
 * 2. 결제 행을 CONFIRMING으로 저장(승인 멱등키 confirm_key 포함)하고 커밋한 뒤 트랜잭션 밖에서 Toss 승인을 호출합니다.
 * 3. 승인되면 한 트랜잭션에서 예약을 재고 차감으로 바꾸고(stock·reserved 감소, 예약 행 삭제) 주문 PAID, 결제 DONE으로 바꿉니다.
 *    결제 행이 이미 DONE이면 아무것도 바꾸지 않으므로 같은 승인이 여러 번 와도 확정과 차감은 한 번입니다.
 * 4. 결과를 모르면(응답 유실·시간 초과·5xx) 결제를 UNKNOWN으로 둡니다. 같은 승인 재요청은 저장한 confirm_key를 그대로 쓰고,
 *    주기 작업은 Toss 조회로 승인 여부를 확인해 확정하거나 실패로 정리합니다.
 * 5. 거절 응답으로 FAILED를 기록하는 것은 그 시도의 첫 승인 요청뿐입니다. 재요청의 거절(인증 오류 등)은 재요청이 실패했다는 뜻일 뿐
 *    첫 요청의 결과를 알려 주지 않으므로 UNKNOWN으로 두고 조회로 확정합니다.
 * 예약 만료 작업은 CONFIRMING·UNKNOWN 결제가 있는 주문의 예약을 풀지 않습니다. 둘 다 주문 행을 먼저 잠가 직렬화됩니다.
 */

/** CONFIRMING인데 이 시간이 지나도록 결과를 기록하지 못한 결제(프로세스 중단 등)는 조회 대상으로 봅니다. */
const STALE_CONFIRMING_SECONDS = 30;
const PAYMENT_KEY_PATTERN = /^[\x21-\x7e]{1,200}$/;

type PaymentStatus = 'CONFIRMING' | 'UNKNOWN' | 'DONE' | 'FAILED';

/** 결제 시도 하나. confirm_key가 시도마다 다르므로 (결제 키, confirm_key)로 시도를 구분합니다. */
interface Attempt {
  id: number;
  confirmKey: string;
  paymentKey: string;
  orderNo: string;
  amount: number;
}

/**
 * Toss 응답이 이 시도의 승인인지 봅니다. 주문번호·결제 키·금액이 모두 같고 status가 DONE이면 undefined,
 * 아니면 결과 미확인 사유 코드입니다. 금액이 같아도 식별자가 다르면 확정하지 않습니다.
 */
function matchCode(source: 'CONFIRM' | 'LOOKUP', attempt: Attempt, payment: TossPayment): string | undefined {
  if (payment.orderId !== attempt.orderNo) return `${source}_ORDER_MISMATCH`;
  if (payment.paymentKey !== attempt.paymentKey) return `${source}_KEY_MISMATCH`;
  if (payment.totalAmount !== attempt.amount) return `${source}_AMOUNT_MISMATCH`;
  if (payment.status !== 'DONE') return `${source}_${payment.status}`.slice(0, 64);
  return undefined;
}

interface PaymentRow extends RowDataPacket {
  id: number;
  orderId: number;
  orderNo: string;
  paymentKey: string;
  confirmKey: string;
  amountKrw: string;
  status: PaymentStatus;
}

export type ConfirmOutcome =
  | { kind: 'done'; replayed: boolean }
  | { kind: 'unknown' }
  | { kind: 'rejected'; code: string };

export type ReconcileOutcome = 'done' | 'failed' | 'pending' | 'skipped';

/** 브라우저 결제창을 여는 데 필요한 값. 주문번호와 금액은 서버에 저장된 값이고, 시크릿 키는 담지 않습니다. */
export interface PaymentCheckout {
  clientKey: string;
  keyType: TossKeyType;
  orderId: string;
  amount: number;
  orderName: string;
  customerKey: string;
}

const paymentsUnavailable = () => new ServiceUnavailableException({
  statusCode: 503, error: 'Service Unavailable', code: 'PAYMENTS_UNAVAILABLE', message: '결제 기능이 설정되지 않았습니다.',
});

@Injectable()
export class PaymentService {
  private readonly logger = new Logger(PaymentService.name);
  /** 직전 reconcileDue에서 마지막으로 시도한 결제 ID. 다음 실행은 이 ID 뒤부터 고릅니다(프로세스 메모리, 재시작 시 0). */
  private reconcileCursor = 0;

  constructor(private readonly db: Database, private readonly toss: TossClient) {}

  /** 고객 본인 주문의 결제를 승인합니다. 결과에 따라 done(200), unknown(202), rejected(409)입니다. */
  async confirm(userId: number, orderNo: string, paymentKey: string, amount: number): Promise<ConfirmOutcome> {
    if (!this.toss.configured) throw paymentsUnavailable();
    const attempt = await this.begin(userId, orderNo, paymentKey, amount);
    if (attempt.kind === 'done') return { kind: 'done', replayed: true };
    const expected = { ...attempt.payment, paymentKey, orderNo };
    return this.apply(expected, await this.toss.confirm(paymentKey, orderNo, expected.amount, expected.confirmKey), attempt.retry);
  }

  /**
   * 본인의 결제 대기 주문에서만 결제창 값을 돌려줍니다. 다른 고객·없는 주문은 404, 결제할 수 없는 상태·확인 중인 결제는 409입니다.
   * customerKey는 고객 번호를 그대로 쓰지 않고 시크릿 키로 만든 HMAC입니다(Toss: 추측할 수 없는 2~50자, 문서 기준 22자 이상).
   */
  async checkout(userId: number, orderNo: string, order: Order): Promise<PaymentCheckout> {
    const key = this.toss.checkoutKey();
    if (!key) throw paymentsUnavailable();
    if (order.status !== 'PENDING_PAYMENT') {
      throw new ConflictException({ statusCode: 409, error: 'Conflict', code: 'ORDER_NOT_PAYABLE', message: '결제할 수 없는 주문 상태입니다.' });
    }
    const [rows] = await this.db.pool.execute<RowDataPacket[]>(
      `SELECT p.status FROM payments p JOIN orders o ON o.id = p.order_id WHERE o.order_no = ? AND o.user_id = ?`, [orderNo, userId],
    );
    const status = rows[0]?.status as PaymentStatus | undefined;
    if (status === 'CONFIRMING' || status === 'UNKNOWN' || status === 'DONE') {
      throw new ConflictException({
        statusCode: 409, error: 'Conflict', code: status === 'DONE' ? 'ALREADY_PAID' : 'PAYMENT_IN_PROGRESS',
        message: status === 'DONE' ? '이미 결제가 완료된 주문입니다.' : '이 주문의 결제를 확인하고 있습니다. 주문 상태를 확인해 주세요.',
      });
    }
    const first = order.items[0]?.name ?? '주문 상품';
    const orderName = (order.items.length > 1 ? `${first} 외 ${order.items.length - 1}건` : first).slice(0, 100);
    const customerKey = `co_${createHmac('sha256', this.toss.secretKey).update(`customer:${userId}`).digest('hex').slice(0, 40)}`;
    return { ...key, orderId: order.orderNo, amount: order.totalKrw, orderName, customerKey };
  }

  /**
   * 주문 행 잠금 아래에서 금액·상태를 확인하고 승인할 결제 행을 정합니다.
   * 같은 paymentKey로 다시 오면 저장한 confirm_key를 다시 씁니다. 거절(FAILED)된 결제 뒤의 새 시도만 새 confirm_key를 받습니다.
   */
  private async begin(userId: number, orderNo: string, paymentKey: string, amount: number) {
    let connection: PoolConnection | undefined;
    try {
      connection = await this.db.pool.getConnection();
      await connection.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      await connection.beginTransaction();
      const [orders] = await connection.execute<RowDataPacket[]>(
        'SELECT id, status, CAST(total_krw AS CHAR) AS totalKrw FROM orders WHERE order_no = ? AND user_id = ? FOR UPDATE', [orderNo, userId],
      );
      const order = orders[0];
      if (!order) throw new NotFoundException('주문을 찾을 수 없습니다.');
      const totalKrw = parseKrw(order.totalKrw);
      if (amount !== totalKrw) {
        throw new ConflictException({
          statusCode: 409, error: 'Conflict', code: 'AMOUNT_MISMATCH', expectedKrw: totalKrw,
          message: '결제 금액이 주문 금액과 다릅니다. 결제를 승인하지 않았습니다.',
        });
      }
      const [payments] = await connection.execute<PaymentRow[]>(
        `SELECT id, payment_key AS paymentKey, confirm_key AS confirmKey, status FROM payments WHERE order_id = ? FOR UPDATE`, [order.id],
      );
      const previous = payments[0];
      if (previous && previous.status !== 'FAILED') {
        if (previous.paymentKey !== paymentKey) {
          throw new ConflictException({
            statusCode: 409, error: 'Conflict', code: previous.status === 'DONE' ? 'ALREADY_PAID' : 'PAYMENT_IN_PROGRESS',
            message: previous.status === 'DONE' ? '이미 결제가 완료된 주문입니다.' : '이 주문의 결제를 확인하고 있습니다. 주문 상태를 확인해 주세요.',
          });
        }
        await connection.rollback();
        if (previous.status === 'DONE') return { kind: 'done' as const };
        // 이미 승인 요청을 보낸 시도의 재요청입니다(retry). 이 요청의 거절은 첫 요청의 결과가 아닙니다.
        return { kind: 'confirm' as const, retry: true, payment: { id: Number(previous.id), confirmKey: previous.confirmKey, amount: totalKrw } };
      }
      if (order.status !== 'PENDING_PAYMENT') {
        throw new ConflictException({ statusCode: 409, error: 'Conflict', code: 'ORDER_NOT_PAYABLE', message: '결제할 수 없는 주문 상태입니다.' });
      }
      const confirmKey = randomUUID();
      let id: number;
      if (previous) {
        await connection.execute(
          `UPDATE payments SET payment_key = ?, confirm_key = ?, amount_krw = ?, status = 'CONFIRMING', failure_code = NULL,
             updated_at = UTC_TIMESTAMP(3) WHERE id = ?`,
          [paymentKey, confirmKey, totalKrw, previous.id],
        );
        id = Number(previous.id);
      } else {
        const [inserted] = await connection.execute<ResultSetHeader>(
          `INSERT INTO payments (order_id, payment_key, confirm_key, amount_krw, status) VALUES (?, ?, ?, ?, 'CONFIRMING')`,
          [order.id, paymentKey, confirmKey, totalKrw],
        );
        id = inserted.insertId;
      }
      await connection.commit();
      return { kind: 'confirm' as const, retry: false, payment: { id, confirmKey, amount: totalKrw } };
    } catch (error: unknown) {
      await connection?.rollback().catch(() => undefined);
      if (error instanceof HttpException) throw error;
      // 다른 주문에 이미 쓰인 paymentKey(UNIQUE)도 여기서 거절합니다.
      if (errorCode(error) === 'ER_DUP_ENTRY') {
        throw new ConflictException({ statusCode: 409, error: 'Conflict', code: 'PAYMENT_KEY_IN_USE', message: '이미 다른 주문에 사용된 결제입니다.' });
      }
      this.logger.error(`Payment start failed: ${errorCode(error)}`);
      throw new ServiceUnavailableException({
        statusCode: 503, error: 'Service Unavailable', code: errorCode(error), outcome: 'not_confirmed',
        message: '결제를 승인하지 못했습니다. 결제 승인을 요청하지 않았습니다.',
      });
    } finally {
      connection?.release();
    }
  }

  /**
   * 승인 응답을 결제·주문에 반영합니다. 기록 중 DB 오류가 나면 결과 미확인으로 돌려주고, 주기 조회가 확정합니다.
   * 재요청(retry)이 거절되면 첫 요청이 이미 승인됐을 수 있으므로 FAILED로 바꾸지 않고 UNKNOWN(RETRY_<코드>)으로 둡니다.
   */
  private async apply(payment: Attempt, result: TossResult, retry: boolean): Promise<ConfirmOutcome> {
    try {
      if (result.kind === 'ok') {
        const code = matchCode('CONFIRM', payment, result.payment);
        if (code === undefined) {
          return (await this.finalize(payment)) === 'done' ? { kind: 'done', replayed: false } : { kind: 'unknown' };
        }
        await this.mark(payment.id, payment.confirmKey, 'UNKNOWN', code);
        return { kind: 'unknown' };
      }
      if (result.kind === 'rejected' && retry) {
        await this.mark(payment.id, payment.confirmKey, 'UNKNOWN', `RETRY_${result.code}`);
        return { kind: 'unknown' };
      }
      if (result.kind === 'rejected') {
        await this.mark(payment.id, payment.confirmKey, 'FAILED', result.code);
        return { kind: 'rejected', code: result.code };
      }
      await this.mark(payment.id, payment.confirmKey, 'UNKNOWN', result.code);
      return { kind: 'unknown' };
    } catch (error: unknown) {
      this.logger.error(`Payment result could not be recorded: ${errorCode(error)}`);
      return { kind: 'unknown' };
    }
  }

  /** 결과를 기록합니다. 같은 시도(confirm_key)가 아직 확정 전일 때만 바꾸므로 DONE이나 새 시도를 덮어쓰지 않습니다. */
  private async mark(id: number, confirmKey: string, status: 'UNKNOWN' | 'FAILED', code: string) {
    await this.db.pool.execute(
      `UPDATE payments SET status = ?, failure_code = ?, updated_at = UTC_TIMESTAMP(3)
       WHERE id = ? AND confirm_key = ? AND status IN ('CONFIRMING', 'UNKNOWN')`,
      [status, code.slice(0, 64), id, confirmKey],
    );
    if (status === 'UNKNOWN') this.logger.warn(`Payment result unknown: ${code}`);
  }

  /**
   * 승인된 결제를 확정합니다. 주문 → 결제 → 상품(ID 오름차순) 순서로 잠가 예약 만료와 같은 순서를 씁니다.
   * 이미 DONE이면 아무것도 바꾸지 않습니다. 주문이 결제 대기가 아니면(정상 흐름에서는 생기지 않음) 확정하지 않고 UNKNOWN으로 남겨 운영 확인 대상으로 둡니다.
   */
  async finalize(attempt: Attempt): Promise<'done' | 'superseded' | 'order_not_pending'> {
    const paymentId = attempt.id;
    const connection = await this.db.pool.getConnection();
    try {
      await connection.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      await connection.beginTransaction();
      // JOIN ... FOR UPDATE는 결제 행을 먼저 잠글 수 있어 begin(주문 → 결제)과 교착합니다. 주문 ID를 잠금 없이 읽고 주문부터 잠급니다.
      const [owners] = await connection.execute<RowDataPacket[]>('SELECT order_id AS orderId FROM payments WHERE id = ?', [paymentId]);
      const [orders] = await connection.execute<RowDataPacket[]>(
        'SELECT id, status FROM orders WHERE id = ? FOR UPDATE', [owners[0].orderId],
      );
      const [payments] = await connection.execute<RowDataPacket[]>(
        'SELECT payment_key AS paymentKey, confirm_key AS confirmKey, status FROM payments WHERE id = ? FOR UPDATE', [paymentId],
      );
      const current = payments[0];
      // 잠근 뒤 현재 시도와 대조합니다. 다른 시도(이전 시도의 늦은 응답)면 아무것도 바꾸지 않습니다.
      // 같은 시도가 이미 DONE이면 그 확정이 확인된 것이므로 done입니다.
      if (current.paymentKey !== attempt.paymentKey || current.confirmKey !== attempt.confirmKey) {
        await connection.rollback();
        this.logger.error('Approval arrived for a payment attempt that is no longer current');
        return 'superseded';
      }
      if (current.status === 'DONE') {
        await connection.rollback();
        return 'done';
      }
      if (current.status !== 'CONFIRMING' && current.status !== 'UNKNOWN') {
        await connection.rollback();
        this.logger.error('Approval arrived for a payment attempt already marked failed');
        return 'superseded';
      }
      if (orders[0].status !== 'PENDING_PAYMENT') {
        await connection.execute(
          `UPDATE payments SET status = 'UNKNOWN', failure_code = 'ORDER_NOT_PENDING', updated_at = UTC_TIMESTAMP(3) WHERE id = ?`, [paymentId],
        );
        await connection.commit();
        this.logger.error('Approved payment found for an order that is not pending payment');
        return 'order_not_pending';
      }
      const orderId = Number(orders[0].id);
      const [reservations] = await connection.execute<RowDataPacket[]>(
        'SELECT product_id AS productId, quantity FROM inventory_reservations WHERE order_id = ? ORDER BY product_id', [orderId],
      );
      for (const { productId, quantity } of reservations) {
        await connection.execute('SELECT id FROM products WHERE id = ? FOR UPDATE', [productId]);
        await connection.execute('UPDATE products SET stock = stock - ?, reserved = reserved - ? WHERE id = ?', [quantity, quantity, productId]);
      }
      await connection.execute('DELETE FROM inventory_reservations WHERE order_id = ?', [orderId]);
      await connection.execute(`UPDATE orders SET status = 'PAID', updated_at = UTC_TIMESTAMP(3) WHERE id = ?`, [orderId]);
      await connection.execute(
        `UPDATE payments SET status = 'DONE', failure_code = NULL, approved_at = UTC_TIMESTAMP(3), updated_at = UTC_TIMESTAMP(3) WHERE id = ?`,
        [paymentId],
      );
      await connection.commit();
      return 'done';
    } catch (error: unknown) {
      await connection.rollback().catch(() => undefined);
      throw error;
    } finally {
      connection.release();
    }
  }

  /**
   * 결과를 모르는 결제 하나를 Toss 조회로 확정합니다.
   * DONE이고 주문번호·결제 키·금액이 같으면 확정, ABORTED·EXPIRED면 실패로 정리합니다.
   * 아직 승인 전(IN_PROGRESS 등)이거나 조회가 실패하면(인증 오류·결제 없음 포함) 그대로 두고 다음 실행에서 다시 봅니다.
   */
  async reconcile(paymentId: number): Promise<ReconcileOutcome> {
    const [rows] = await this.db.pool.execute<PaymentRow[]>(
      `SELECT p.id, p.payment_key AS paymentKey, p.confirm_key AS confirmKey, CAST(p.amount_krw AS CHAR) AS amountKrw, p.status, o.order_no AS orderNo
       FROM payments p JOIN orders o ON o.id = p.order_id WHERE p.id = ?`, [paymentId],
    );
    const payment = rows[0];
    if (!payment || (payment.status !== 'UNKNOWN' && payment.status !== 'CONFIRMING')) return 'skipped';
    const attempt: Attempt = {
      id: Number(payment.id), confirmKey: payment.confirmKey, paymentKey: payment.paymentKey, orderNo: payment.orderNo, amount: parseKrw(payment.amountKrw),
    };
    const result = await this.toss.lookup(payment.paymentKey);
    if (result.kind === 'ok') {
      // 식별자(주문번호·결제 키)와 금액이 이 시도와 모두 같을 때만 응답의 상태를 믿습니다.
      const identity = matchCode('LOOKUP', attempt, { ...result.payment, status: 'DONE' });
      if (identity !== undefined) {
        await this.mark(attempt.id, attempt.confirmKey, 'UNKNOWN', identity);
        return 'pending';
      }
      const { status } = result.payment;
      if (status === 'DONE') return (await this.finalize(attempt)) === 'done' ? 'done' : 'pending';
      if (status === 'ABORTED' || status === 'EXPIRED') {
        await this.mark(attempt.id, attempt.confirmKey, 'FAILED', `TOSS_${status}`);
        return 'failed';
      }
      await this.mark(attempt.id, attempt.confirmKey, 'UNKNOWN', `LOOKUP_${status}`);
      return 'pending';
    }
    // 조회 미발견(NOT_FOUND_PAYMENT)을 포함한 조회 실패는 최종 실패로 보지 않습니다. 공식 오류 코드 표는 이 코드의
    // 최종성·재시도 여부를 정하지 않으므로(https://docs.tosspayments.com/reference/error-codes) 예약을 유지하고 다시 조회합니다.
    await this.mark(attempt.id, attempt.confirmKey, 'UNKNOWN', `LOOKUP_${result.code}`);
    return 'pending';
  }

  /**
   * 결과를 모르는 결제를 최대 limit건 조회해 확정합니다. 한 건의 실패는 그 건만 남기고 계속합니다.
   * 대상은 예약 만료(ReservationExpiryService.expireDue)와 같은 순환 방식으로, 직전 실행에서 마지막으로 시도한 결제 ID 다음부터
   * ID 순으로 고르고 남은 대상이 limit보다 적으면 처음으로 돌아가 채웁니다. reconcile이 예외로 끝나 결제 행(updated_at)이
   * 바뀌지 않는 건이 앞쪽 limit건을 차지해도 뒤 결제가 다음 실행에서 조회되고, 실패한 건은 순환이 돌아올 때 다시 시도됩니다.
   */
  async reconcileDue(limit = 50): Promise<Record<ReconcileOutcome | 'error', number>> {
    const after = this.reconcileCursor;
    const ids = await this.dueIds('id > ?', after, limit);
    if (after > 0 && ids.length < limit) ids.push(...await this.dueIds('id <= ?', after, limit - ids.length));
    this.reconcileCursor = ids.at(-1) ?? 0;
    const counts: Record<ReconcileOutcome | 'error', number> = { done: 0, failed: 0, pending: 0, skipped: 0, error: 0 };
    for (const id of ids) {
      try {
        counts[await this.reconcile(id)] += 1;
      } catch (error: unknown) {
        this.logger.error(`Payment reconcile failed: ${errorCode(error)}`);
        counts.error += 1;
      }
    }
    return counts;
  }

  private async dueIds(range: 'id > ?' | 'id <= ?', cursor: number, limit: number): Promise<number[]> {
    const [rows] = await this.db.pool.query<RowDataPacket[]>(
      `SELECT id FROM payments
       WHERE (status = 'UNKNOWN' OR (status = 'CONFIRMING' AND updated_at < UTC_TIMESTAMP(3) - INTERVAL ${STALE_CONFIRMING_SECONDS} SECOND))
         AND ${range}
       ORDER BY id LIMIT ?`, [cursor, limit],
    );
    return rows.map((row) => Number(row.id));
  }
}

/**
 * 결과를 모르는 결제를 주기적으로 조회합니다. 간격은 PAYMENT_RECONCILE_INTERVAL_MS(기본 60초, 0이면 끔)이고,
 * 이전 실행이 끝난 뒤 다음 실행을 예약해 한 프로세스에서 겹치지 않습니다. Toss 키가 없으면 실행하지 않습니다.
 */
@Injectable()
export class PaymentReconcileScheduler implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(PaymentReconcileScheduler.name);
  private readonly intervalMs = expiryIntervalMs(process.env.PAYMENT_RECONCILE_INTERVAL_MS);
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private stopped = false;

  constructor(private readonly payments: PaymentService, private readonly toss: TossClient) {}

  onApplicationBootstrap() {
    if (this.intervalMs > 0 && this.toss.configured) this.schedule();
  }

  async onModuleDestroy() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.running;
  }

  private schedule() {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.running = this.payments.reconcileDue()
        .then((counts) => {
          if (counts.done + counts.failed + counts.error > 0) this.logger.log(`Payment reconcile: ${JSON.stringify(counts)}`);
        })
        .catch((error: unknown) => this.logger.error(`Payment reconcile batch failed: ${errorCode(error)}`))
        .finally(() => {
          this.running = undefined;
          this.schedule();
        });
    }, this.intervalMs);
  }
}

type CustomerRequest = HttpRequest & { customerUserId: number };

/** 본문은 {paymentKey, amount}만 받습니다. amount는 Toss 결제창에 표시한 금액이며 서버가 주문 합계와 비교합니다. */
function parseConfirmBody(body: unknown) {
  const input = plainObject(body);
  rejectUnknownKeys(input, ['paymentKey', 'amount']);
  const { paymentKey, amount } = input;
  if (typeof paymentKey !== 'string' || !PAYMENT_KEY_PATTERN.test(paymentKey)) throw new BadRequestException('paymentKey 형식이 올바르지 않습니다.');
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount < 0) throw new BadRequestException('결제 금액은 0 이상의 정수여야 합니다.');
  return { paymentKey, amount };
}

@Controller('orders')
@UseGuards(CustomerGuard)
export class PaymentsController {
  constructor(private readonly payments: PaymentService, private readonly orders: OrderService) {}

  /** 결제창을 열 값. 주문 조회와 같은 본인 확인(다른 고객·없는 주문 404)을 거칩니다. */
  @Get(':orderNo/payments/checkout')
  async checkout(@Param('orderNo') orderNo: string, @Req() request: CustomerRequest): Promise<{ checkout: PaymentCheckout }> {
    const order = await this.orders.findForCustomer(request.customerUserId, orderNo);
    return { checkout: await this.payments.checkout(request.customerUserId, orderNo, order) };
  }

  /** 확정 200, 결과 미확인 202(같은 요청을 다시 보내거나 주문 조회로 확인), 금액 불일치·거절·상태 충돌 409, 타인·없는 주문 404입니다. */
  @Post(':orderNo/payments/confirm')
  async confirm(
    @Param('orderNo') orderNo: string, @Body() body: unknown, @Req() request: CustomerRequest,
    @Res({ passthrough: true }) response: { status(code: number): unknown },
  ): Promise<{ order?: Order; replayed?: boolean; outcome?: string; message?: string }> {
    const { paymentKey, amount } = parseConfirmBody(body);
    const outcome = await this.payments.confirm(request.customerUserId, orderNo, paymentKey, amount);
    if (outcome.kind === 'rejected') {
      throw new ConflictException({ statusCode: 409, error: 'Conflict', code: 'PAYMENT_REJECTED', reason: outcome.code, message: '결제가 승인되지 않았습니다.' });
    }
    if (outcome.kind === 'unknown') {
      response.status(202);
      return { outcome: 'unknown', message: '결제 결과를 확인하고 있습니다. 같은 결제로 다시 승인을 요청하거나 주문 상태를 확인해 주세요.' };
    }
    response.status(200);
    return { order: await this.orders.findForCustomer(request.customerUserId, orderNo), replayed: outcome.replayed };
  }
}
