import { ConflictException, Injectable, Logger, NotFoundException, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { Database, errorCode } from './database';
import { expiryIntervalMs } from './reservation-expiry';
import { GroupInfo, SolapiClient } from './solapi';

/**
 * 발송 알림(SMS). 운송장 등록 트랜잭션이 대기 항목(PENDING)을 넣고, 이 서비스가 커밋 뒤에 SOLAPI로 보냅니다.
 * 알림 처리는 shipment_notifications 행만 바꿉니다. 주문 상태와 운송장은 바꾸지 않습니다.
 *
 * 중복 발송을 막는 규칙:
 * - 그룹 ID를 저장한 뒤 메시지를 추가하고, 추가가 확인되면(messages_added) 저장한 뒤 그룹을 발송합니다.
 * - 메시지 추가가 확인되지 않은 그룹은 버리고 다음 시도에서 새 그룹을 만듭니다. 그 그룹은 발송을 요청하지 않으므로 나가지 않습니다.
 * - 메시지가 추가된 그룹은 다시 추가하지 않고 같은 그룹만 다시 발송합니다. 공급사는 PENDING 그룹만 발송합니다.
 * - 발송 요청의 결과를 모르면(시간 초과·연결 오류·오류 응답) UNKNOWN(확인 대기)으로 두고 재처리를 막습니다.
 *   그룹 조회로 PENDING이면 미발송이 확정되어 FAILED(재처리 가능), SENDING·PROCESSING·COMPLETE면 ACCEPTED, 그 밖이면 확인 대기를 유지합니다.
 * - 각 시도는 선점할 때의 시도 번호(attempts)를 조건으로만 행을 고칩니다. 복구로 새 시도가 시작되면 이전 시도는 발송하지 않고 멈춥니다.
 * - 메시지 단위 거절(추가 응답의 상태 코드, 또는 그룹의 registeredFailed = total)만 새 그룹으로 다시 보낼 수 있습니다.
 */

export const NOTIFICATION_STATUSES = ['PENDING', 'SENDING', 'ACCEPTED', 'FAILED', 'UNKNOWN'] as const;
export type NotificationStatus = (typeof NOTIFICATION_STATUSES)[number];

export interface ShipmentNotification {
  status: NotificationStatus;
  errorCode: string | null;
  resultCode: string | null;
  attempts: number;
  updatedAt: string;
}

/** SMS 한 건(90바이트, 한글 2바이트로 셈) 안에 들어가는 본문. 개인정보는 넣지 않습니다. */
export const smsText = (orderNo: string, carrierName: string, trackingNumber: string) =>
  `[CommerceOps] 주문 ${orderNo} 발송: ${carrierName} ${trackingNumber}`;

/** 저장된 행을 대기 항목으로 넣습니다. 운송장 등록 트랜잭션 안에서 부릅니다. 주문당 한 건(order_id UNIQUE)입니다. */
export async function enqueueShipmentNotification(connection: PoolConnection, orderId: number, shipmentId: number, text: string) {
  const [result] = await connection.execute<ResultSetHeader>(
    'INSERT INTO shipment_notifications (order_id, shipment_id, message_text) VALUES (?, ?, ?)', [orderId, shipmentId, text],
  );
  return result.insertId;
}

export const NOTIFICATION_COLUMNS = `n.status AS notificationStatus, n.error_code AS notificationErrorCode, n.result_code AS notificationResultCode,
  n.attempts AS notificationAttempts, DATE_FORMAT(n.updated_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS notificationUpdatedAt`;

export function toNotification(row: RowDataPacket): ShipmentNotification | null {
  if (row.notificationStatus === null || row.notificationStatus === undefined) return null;
  return {
    status: row.notificationStatus as NotificationStatus,
    errorCode: row.notificationErrorCode as string | null,
    resultCode: row.notificationResultCode as string | null,
    attempts: Number(row.notificationAttempts),
    updatedAt: (row.notificationUpdatedAt as string).replace(/(\.\d{3})\d{3}Z$/, '$1Z'),
  };
}

/** SENDING에 이 시간 넘게 머문 행은 처리 중 프로세스가 멈춘 것으로 봅니다. 호출 세 번의 시간 제한 합보다 깁니다. */
const STALE_SENDING_SECONDS = 60;
/** 접수 뒤 결과 코드를 조회하는 기간. 이 기간이 지나면 결과 조회를 멈춥니다. */
const RESULT_LOOKUP_HOURS = 72;
/** 결과가 확정되지 않은 메시지 상태 코드(2000 접수, 3000 이통사 접수). 그 밖의 코드는 확정 결과입니다. */
const NON_FINAL_RESULTS = ['2000', '3000'];
/** 확인 대기 조회 대상. */
const UNKNOWN_DUE = `status = 'UNKNOWN'`;
/** 수신 결과 조회 대상: 접수 뒤 RESULT_LOOKUP_HOURS 안이고 결과가 아직 확정되지 않은 건. */
const RESULT_DUE = `status = 'ACCEPTED' AND provider_group_id IS NOT NULL
  AND (result_code IS NULL OR result_code IN (${NON_FINAL_RESULTS.map((code) => `'${code}'`).join(', ')}))
  AND created_at > UTC_TIMESTAMP(3) - INTERVAL ${RESULT_LOOKUP_HOURS} HOUR`;
/** 발송이 시작된 그룹 상태(SOLAPI 그룹 status). 이 값일 때만 접수로 봅니다. */
const ACCEPTED_GROUP_STATUSES = ['SENDING', 'PROCESSING', 'COMPLETE'];

/** 행을 고치는 쪽: 어느 상태에서 몇 번째 시도로 읽었는지. 조건부 갱신의 WHERE에 씁니다. */
type Owner = { from: 'SENDING' | 'UNKNOWN'; attempt: number };

@Injectable()
export class ShipmentNotificationService implements OnModuleDestroy {
  private readonly logger = new Logger(ShipmentNotificationService.name);
  private readonly inflight = new Set<Promise<void>>();
  private stopped = false;
  /** 직전 processDue에서 마지막으로 조회한 확인 대기 ID. 다음 실행은 이 ID 뒤부터 고릅니다(프로세스 메모리, 재시작 시 0). */
  private unknownCursor = 0;
  /** 직전 processDue에서 마지막으로 결과를 조회한 접수 건 ID. 확인 대기와 같은 방식으로 순환합니다. */
  private resultCursor = 0;

  constructor(private readonly db: Database, private readonly solapi: SolapiClient) {}

  get configured() {
    return this.solapi.configured;
  }

  /** 커밋 뒤 즉시 처리합니다. 응답을 기다리지 않습니다. 키가 없으면 PENDING으로 남겨 스케줄러에 맡깁니다. */
  dispatch(notificationId: number) {
    if (this.stopped || !this.solapi.configured) return;
    const task: Promise<void> = this.process(notificationId)
      .catch((error: unknown) => this.logger.error(`Shipment notification failed: ${errorCode(error)}`))
      .finally(() => this.inflight.delete(task));
    this.inflight.add(task);
  }

  /** 진행 중인 즉시 처리가 모두 끝날 때까지 기다립니다(종료·테스트용). */
  async idle() {
    while (this.inflight.size > 0) await Promise.all([...this.inflight]);
  }

  async onModuleDestroy() {
    this.stopped = true;
    await this.idle();
  }

  /**
   * PENDING 한 건을 선점해 보냅니다. 다른 실행이 먼저 선점했으면 아무것도 하지 않습니다.
   * 선점한 시도 번호(attempts)로 이 시도를 구분합니다. 멈췄다가 복구 뒤에 다시 돌아온 이전 시도는 조건부 갱신이 맞지 않아
   * 여기서 멈추고, 그룹 발송을 요청하지 않으며 새 시도의 상태를 덮어쓰지 않습니다.
   */
  async process(notificationId: number): Promise<void> {
    const pool = this.db.pool;
    // 선점과 시도 번호 확보를 한 문장으로 합니다. LAST_INSERT_ID(expr)는 이 연결의 응답(insertId)으로 갱신된 시도 번호를 돌려줍니다.
    // 선점 뒤에 시도 번호를 따로 읽으면, 그 사이 복구와 새 작업의 선점이 끼어들 때 새 시도의 번호를 자기 것으로 읽습니다.
    // 이 UPDATE는 자동 커밋으로 끝나므로 아래의 외부 API 호출은 열린 트랜잭션 없이 이루어집니다.
    const [claim] = await pool.execute<ResultSetHeader>(
      `UPDATE shipment_notifications SET status = 'SENDING', attempts = LAST_INSERT_ID(attempts + 1), last_attempt_at = UTC_TIMESTAMP(3), updated_at = UTC_TIMESTAMP(3)
       WHERE id = ? AND status = 'PENDING'`, [notificationId],
    );
    if (claim.affectedRows !== 1 || !(claim.insertId > 0)) return;
    const owner: Owner = { from: 'SENDING', attempt: claim.insertId };
    const [[row]] = await pool.execute<RowDataPacket[]>(
      `SELECT n.provider_group_id AS groupId, n.messages_added AS added, n.message_text AS text, o.recipient_phone AS phone
       FROM shipment_notifications n JOIN orders o ON o.id = n.order_id WHERE n.id = ? AND n.status = 'SENDING' AND n.attempts = ?`,
      [notificationId, owner.attempt],
    );
    if (!row) return this.superseded();
    let groupId = row.groupId as string | null;
    if (groupId === null || Number(row.added) !== 1) {
      if (typeof row.phone !== 'string' || row.phone === '') return this.finish(notificationId, 'FAILED', 'NO_RECIPIENT_PHONE', true, owner);
      // 메시지 추가가 확인되지 않은 그룹은 다시 쓰지 않습니다. 같은 그룹에 두 번 추가하면 한 번 발송에 두 통이 나갑니다.
      const created = await this.solapi.createGroup();
      if (created.kind === 'failed') return this.finish(notificationId, 'FAILED', created.code, true, owner);
      groupId = created.groupId;
      if (!await this.update(notificationId, owner,
        'provider_group_id = ?, messages_added = 0, provider_message_id = NULL', [groupId])) return this.superseded();
      const added = await this.solapi.addSms(groupId, row.phone, row.text as string);
      // 거절이든 결과 불명이든 이 그룹은 발송하지 않으므로 미접수가 확정됩니다. 다음 시도는 새 그룹을 만듭니다.
      if (added.kind !== 'ok') return this.finish(notificationId, 'FAILED', added.code, true, owner);
      if (!await this.update(notificationId, owner,
        'messages_added = 1, provider_message_id = ?', [added.messageId], 'provider_group_id = ?', [groupId])) return this.superseded();
    }
    // 발송 요청 직전에 이 시도가 아직 그 그룹의 소유자인지 다시 확인합니다.
    const [[current]] = await pool.execute<RowDataPacket[]>(
      `SELECT id FROM shipment_notifications WHERE id = ? AND status = 'SENDING' AND attempts = ? AND provider_group_id = ? AND messages_added = 1`,
      [notificationId, owner.attempt, groupId],
    );
    if (!current) return this.superseded();
    const sent = await this.solapi.sendGroup(groupId);
    if (sent.kind === 'failed') return this.finish(notificationId, 'UNKNOWN', sent.code, false, owner);
    return this.applyGroup(notificationId, owner, groupId, sent.group, null);
  }

  /** 확인 대기(UNKNOWN) 한 건을 그룹 조회로 판정합니다. 조회가 실패하면 그대로 둡니다. */
  async resolveUnknown(notificationId: number): Promise<void> {
    const [[row]] = await this.db.pool.execute<RowDataPacket[]>(
      `SELECT attempts, provider_group_id AS groupId, error_code AS errorCode FROM shipment_notifications WHERE id = ? AND status = 'UNKNOWN'`, [notificationId],
    );
    if (!row || row.groupId === null) return;
    const lookup = await this.solapi.getGroup(row.groupId as string);
    if (lookup.kind === 'failed') return;
    await this.applyGroup(notificationId, { from: 'UNKNOWN', attempt: Number(row.attempts) }, row.groupId as string, lookup.group, row.errorCode as string | null);
  }

  /**
   * 그룹 응답(발송 응답 또는 조회)으로 결과를 정합니다. 근거는 SOLAPI 그룹 상태 값입니다.
   * - 응답의 그룹 ID가 요청한 그룹과 다르거나 없으면 판정하지 않습니다(확인 대기).
   * - PENDING: 발송되지 않았으므로 FAILED(같은 그룹으로 재처리).
   * - SENDING·PROCESSING·COMPLETE: 접수(ACCEPTED). 단 메시지가 모두 등록 실패면 FAILED(새 그룹으로 재처리).
   * - 그 밖(FAILED·DELETED·SYSTEM-ERROR·SCHEDULED·알 수 없는 값): 접수 여부를 단정할 수 없어 확인 대기입니다.
   *   확인 대기에서 온 경우는 바꾸지 않고, 발송 중에서 온 경우는 UNKNOWN과 상태 코드를 기록합니다.
   */
  private applyGroup(notificationId: number, owner: Owner, groupId: string, group: GroupInfo, previousCode: string | null) {
    const undecided = (code: string) => owner.from === 'UNKNOWN' ? undefined : this.finish(notificationId, 'UNKNOWN', code.slice(0, 64), false, owner);
    if (group.groupId !== groupId) return undecided('GROUP_ID_MISMATCH');
    if (group.status === 'PENDING') return this.finish(notificationId, 'FAILED', previousCode ?? 'GROUP_NOT_SENT', false, owner);
    if (!ACCEPTED_GROUP_STATUSES.includes(group.status)) return undecided(`GROUP_${group.status}`);
    if (group.total > 0 && group.registeredFailed >= group.total) return this.finish(notificationId, 'FAILED', 'REGISTER_FAILED', true, owner);
    return this.finish(notificationId, 'ACCEPTED', null, false, owner);
  }

  /** 이 시도가 아직 소유자일 때만(상태·시도 번호가 같을 때) 행을 고칩니다. 고쳤으면 true입니다. */
  private async update(notificationId: number, owner: Owner, set: string, values: unknown[], extraWhere = '', extraValues: unknown[] = []) {
    const [result] = await this.db.pool.execute<ResultSetHeader>(
      `UPDATE shipment_notifications SET ${set}, updated_at = UTC_TIMESTAMP(3)
       WHERE id = ? AND status = ? AND attempts = ?${extraWhere ? ` AND ${extraWhere}` : ''}`,
      [...values, notificationId, owner.from, owner.attempt, ...extraValues] as (string | number | null)[],
    );
    return result.affectedRows === 1;
  }

  private superseded() {
    this.logger.warn('Shipment notification attempt superseded; stopped without changing the row');
  }

  private async finish(notificationId: number, status: NotificationStatus, code: string | null, discardGroup: boolean, owner: Owner) {
    const discard = discardGroup ? ', provider_group_id = NULL, messages_added = 0, provider_message_id = NULL' : '';
    if (!await this.update(notificationId, owner, `status = ?, error_code = ?${discard}`, [status, code])) return this.superseded();
    if (status !== 'ACCEPTED') this.logger.warn(`Shipment notification ${status}: ${code}`);
  }

  /**
   * 멈춘 SENDING을 복구합니다. 메시지 추가가 확인되지 않았으면 발송될 수 없었으므로 PENDING(새 그룹),
   * 추가가 확인됐으면 발송 요청이 나갔을 수 있으므로 UNKNOWN(그룹 조회로 판정)입니다.
   */
  async recoverStale() {
    await this.db.pool.execute(
      `UPDATE shipment_notifications SET status = 'PENDING', provider_group_id = NULL, messages_added = 0, provider_message_id = NULL,
         error_code = 'INTERRUPTED', updated_at = UTC_TIMESTAMP(3)
       WHERE status = 'SENDING' AND messages_added = 0 AND last_attempt_at < UTC_TIMESTAMP(3) - INTERVAL ${STALE_SENDING_SECONDS} SECOND`,
    );
    await this.db.pool.execute(
      `UPDATE shipment_notifications SET status = 'UNKNOWN', error_code = 'INTERRUPTED', updated_at = UTC_TIMESTAMP(3)
       WHERE status = 'SENDING' AND messages_added = 1 AND last_attempt_at < UTC_TIMESTAMP(3) - INTERVAL ${STALE_SENDING_SECONDS} SECOND`,
    );
  }

  /** 접수된 메시지의 결과 코드를 조회해 기록합니다. 읽기 전용이며 발송을 다시 일으키지 않습니다. */
  async refreshResult(notificationId: number, groupId: string) {
    const lookup = await this.solapi.getMessageStatus(groupId);
    if (lookup.kind === 'failed' || lookup.statusCode === null) return;
    await this.db.pool.execute(
      `UPDATE shipment_notifications SET result_code = ?, updated_at = UTC_TIMESTAMP(3) WHERE id = ? AND status = 'ACCEPTED'`,
      [lookup.statusCode, notificationId],
    );
  }

  /** 스케줄러 한 번: 멈춘 항목 복구 → 대기 항목 발송 → 확인 대기 판정 → 접수 결과 조회. 키가 없으면 아무것도 하지 않습니다. */
  async processDue(limit = 20) {
    const counts = { sent: 0, resolved: 0, results: 0, error: 0 };
    if (!this.solapi.configured) return counts;
    await this.recoverStale();
    const ids = async (sql: string) => (await this.db.pool.execute<RowDataPacket[]>(sql))[0];
    const run = async (key: keyof typeof counts, work: () => Promise<void>) => {
      try {
        await work();
        counts[key] += 1;
      } catch (error: unknown) {
        counts.error += 1;
        this.logger.error(`Shipment notification batch item failed: ${errorCode(error)}`);
      }
    };
    for (const row of await ids(`SELECT id FROM shipment_notifications WHERE status = 'PENDING' ORDER BY id LIMIT ${limit}`)) {
      await run('sent', () => this.process(Number(row.id)));
    }
    // 확인 대기는 ID 순으로 돌아가며 조회합니다. 조회가 계속 실패하는 건이 앞쪽 limit건을 차지해도 뒤 건이 다음 실행에서 조회됩니다.
    const unknown = await this.rotate(UNKNOWN_DUE, this.unknownCursor, limit);
    this.unknownCursor = unknown.at(-1)?.id ?? 0;
    for (const row of unknown) {
      await run('resolved', () => this.resolveUnknown(row.id));
    }
    // 접수 건의 수신 결과 조회도 같은 방식으로 순환합니다. 조회가 계속 실패하는 건이 앞쪽 limit건을 차지해도 뒤 건이 갱신됩니다.
    const results = await this.rotate(RESULT_DUE, this.resultCursor, limit);
    this.resultCursor = results.at(-1)?.id ?? 0;
    for (const row of results) {
      await run('results', () => this.refreshResult(row.id, row.groupId as string));
    }
    return counts;
  }

  /** 조건에 맞는 행을 커서 뒤부터 ID 순으로 고르고, 모자라면 처음부터 커서까지 채웁니다(결제 대사의 reconcileDue와 같은 방식). */
  private async rotate(where: string, cursor: number, limit: number) {
    const pick = async (range: 'id > ?' | 'id <= ?', count: number) => {
      const [rows] = await this.db.pool.query<RowDataPacket[]>(
        `SELECT id, provider_group_id AS groupId FROM shipment_notifications WHERE ${where} AND ${range} ORDER BY id LIMIT ?`, [cursor, count],
      );
      return rows.map((row) => ({ id: Number(row.id), groupId: row.groupId as string | null }));
    };
    const rows = await pick('id > ?', limit);
    if (cursor > 0 && rows.length < limit) rows.push(...await pick('id <= ?', limit - rows.length));
    return rows;
  }

  /** 미접수가 확정된(FAILED) 알림만 다시 대기열에 넣고 즉시 처리를 시작합니다. 결과는 기다리지 않습니다. */
  async retry(orderNo: string) {
    const [[row]] = await this.db.pool.execute<RowDataPacket[]>(
      `SELECT n.id, n.status FROM shipment_notifications n JOIN orders o ON o.id = n.order_id WHERE o.order_no = ?`, [orderNo],
    );
    if (!row) throw new NotFoundException('발송 알림을 찾을 수 없습니다.');
    const [update] = await this.db.pool.execute<ResultSetHeader>(
      `UPDATE shipment_notifications SET status = 'PENDING', updated_at = UTC_TIMESTAMP(3) WHERE id = ? AND status = 'FAILED'`, [row.id],
    );
    if (update.affectedRows !== 1) {
      throw new ConflictException({
        statusCode: 409, error: 'Conflict', code: 'NOTIFICATION_NOT_RETRYABLE', notificationStatus: row.status,
        message: '미접수가 확정된 알림만 다시 보낼 수 있습니다.',
      });
    }
    this.dispatch(Number(row.id));
    return { orderNo, notification: await this.current(Number(row.id)) };
  }

  async current(notificationId: number) {
    const [[row]] = await this.db.pool.execute<RowDataPacket[]>(`SELECT ${NOTIFICATION_COLUMNS} FROM shipment_notifications n WHERE n.id = ?`, [notificationId]);
    return toNotification(row);
  }
}

/**
 * 대기·확인 대기 알림을 주기적으로 처리합니다. 간격은 SHIPMENT_SMS_INTERVAL_MS(기본 60초, 0이면 끔)이고
 * 이전 실행이 끝난 뒤 다음 실행을 예약합니다. SOLAPI 키가 없으면 실행하지 않습니다.
 */
@Injectable()
export class ShipmentNotificationScheduler implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(ShipmentNotificationScheduler.name);
  private readonly intervalMs = expiryIntervalMs(process.env.SHIPMENT_SMS_INTERVAL_MS ?? '60000');
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private stopped = false;

  constructor(private readonly notifications: ShipmentNotificationService) {}

  onApplicationBootstrap() {
    if (this.intervalMs > 0 && this.notifications.configured) this.schedule();
  }

  async onModuleDestroy() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.running;
  }

  private schedule() {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.running = this.notifications.processDue()
        .then((counts) => {
          if (counts.sent + counts.resolved + counts.error > 0) this.logger.log(`Shipment notifications: ${JSON.stringify(counts)}`);
        })
        .catch((error: unknown) => this.logger.error(`Shipment notification batch failed: ${errorCode(error)}`))
        .finally(() => {
          this.running = undefined;
          this.schedule();
        });
    }, this.intervalMs);
  }
}
