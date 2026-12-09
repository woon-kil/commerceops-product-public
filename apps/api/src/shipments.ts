import {
  BadRequestException, Body, ConflictException, Controller, Get, HttpCode, HttpException, Injectable, Logger, NotFoundException, Param,
  Post, Query, Req, ServiceUnavailableException, UseGuards,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { AdminGuard, AdminRequest, plainObject, rejectUnknownKeys, text } from './admin';
import { Database, errorCode } from './database';
import { DeliveryTrackerClient, TRACKER_CARRIER_IDS, TrackEvent } from './delivery-tracker';
import { parseKrw } from './orders';
import {
  enqueueShipmentNotification, NOTIFICATION_COLUMNS, ShipmentNotificationService, smsText, toNotification,
} from './shipment-notifications';

/**
 * 관리자 발송 처리. 결제 완료(PAID) 주문에 택배사와 운송장 번호를 등록하면 주문이 SHIPPED가 됩니다.
 * 외부 배송조회는 관리자가 수동으로 갱신합니다(refreshTracking). 처음 등록할 때 발송 알림(SMS) 대기 항목을 함께 넣습니다.
 */

/** 허용 택배사 코드와 화면 표시 이름. */
export const CARRIERS = {
  CJ: 'CJ대한통운',
  HANJIN: '한진택배',
  LOTTE: '롯데택배',
  EPOST: '우체국택배',
  LOGEN: '로젠택배',
} as const;
export type CarrierCode = keyof typeof CARRIERS;

// 하이픈·공백을 뺀 뒤 숫자 9~14자리만 받습니다. DB CHECK와 같은 범위입니다.
const TRACKING_PATTERN = /^\d{9,14}$/;
const ORDER_NO_PATTERN = /^O\d{8}-[0-9A-F]{10}$/;
const LIST_LIMIT = 50;
const LIST_STATUSES = ['PAID', 'SHIPPED'] as const;

interface ShipmentInput {
  carrier: CarrierCode;
  trackingNumber: string;
}

export function parseShipment(body: unknown): ShipmentInput {
  const input = plainObject(body);
  rejectUnknownKeys(input, ['carrier', 'trackingNumber']);
  const carrier = input.carrier;
  if (typeof carrier !== 'string' || !Object.hasOwn(CARRIERS, carrier)) {
    throw new BadRequestException(`택배사는 ${Object.keys(CARRIERS).join(', ')} 중 하나여야 합니다.`);
  }
  const trackingNumber = text(input.trackingNumber, '운송장 번호', 1, 40).replace(/[-\s]/g, '');
  if (!TRACKING_PATTERN.test(trackingNumber)) {
    throw new BadRequestException('운송장 번호는 숫자 9~14자리여야 합니다. 하이픈과 공백은 빼고 저장합니다.');
  }
  return { carrier: carrier as CarrierCode, trackingNumber };
}

/** 상태는 PAID(기본) 또는 SHIPPED, 주문번호는 정확히 일치하는 값만 받습니다. */
function parseListQuery(status: unknown, orderNo: unknown) {
  const selected = status === undefined ? 'PAID' : status;
  if (typeof selected !== 'string' || !(LIST_STATUSES as readonly string[]).includes(selected)) {
    throw new BadRequestException(`상태는 ${LIST_STATUSES.join(', ')} 중 하나여야 합니다.`);
  }
  if (orderNo === undefined || orderNo === '') return { status: selected };
  const search = typeof orderNo === 'string' ? orderNo.trim().toUpperCase() : '';
  if (!ORDER_NO_PATTERN.test(search)) throw new BadRequestException('주문번호 형식이 올바르지 않습니다. 예: O20261208-0123456789');
  return { status: selected, orderNo: search };
}

export interface ShipmentRow extends RowDataPacket {
  carrier: CarrierCode;
  trackingNumber: string;
  shippedAt: string;
  trackingStatus: string | null;
  trackingEventAt: string | null;
  trackingCheckedAt: string | null;
}

export const SHIPMENT_COLUMNS = `s.carrier, s.tracking_number AS trackingNumber,
  DATE_FORMAT(s.created_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS shippedAt,
  s.tracking_status AS trackingStatus,
  DATE_FORMAT(s.tracking_event_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS trackingEventAt,
  DATE_FORMAT(s.tracking_checked_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS trackingCheckedAt`;

/** DATE_FORMAT의 %f는 마이크로초 6자리입니다. DATETIME(3)이므로 밀리초 3자리로 줄입니다. */
const isoMillis = (value: string) => value.replace(/(\.\d{3})\d{3}Z$/, '$1Z');

export interface Shipment {
  carrier: CarrierCode;
  carrierName: string;
  trackingNumber: string;
  shippedAt: string;
  /** 마지막으로 성공한 외부 배송조회 결과. 아직 조회하지 않았으면 null입니다. */
  tracking: { status: string; eventAt: string | null; checkedAt: string } | null;
}

export const toShipment = (row: ShipmentRow): Shipment => ({
  carrier: row.carrier,
  carrierName: CARRIERS[row.carrier] ?? row.carrier,
  trackingNumber: row.trackingNumber,
  shippedAt: isoMillis(row.shippedAt),
  tracking: row.trackingStatus === null || row.trackingCheckedAt === null ? null : {
    status: row.trackingStatus,
    eventAt: row.trackingEventAt === null ? null : isoMillis(row.trackingEventAt),
    checkedAt: isoMillis(row.trackingCheckedAt),
  },
});

/** Date → DATETIME(3) UTC 문자열. 드라이버의 로컬 시간대 변환을 거치지 않습니다. */
const sqlUtc = (time: Date | null) => time === null ? null : time.toISOString().replace('T', ' ').replace('Z', '');

/** 같은 이벤트를 한 번만 저장하기 위한 키: UTC 시각 + 상태 코드 + 설명. 표시용 이름(name)은 넣지 않습니다. */
function eventHash(event: TrackEvent): Buffer {
  return createHash('sha256').update(JSON.stringify([event.time?.toISOString() ?? null, event.status, event.description])).digest();
}

/** 주문 ID로 배송 행을 읽습니다. 없으면 null입니다. */
export async function findShipment(connection: PoolConnection, orderId: number): Promise<Shipment | null> {
  const [rows] = await connection.execute<ShipmentRow[]>(`SELECT ${SHIPMENT_COLUMNS} FROM shipments s WHERE s.order_id = ?`, [orderId]);
  return rows[0] ? toShipment(rows[0]) : null;
}

const alreadyShipped = () => new ConflictException({
  statusCode: 409, error: 'Conflict', code: 'ALREADY_SHIPPED',
  message: '이미 발송 처리된 주문입니다. 먼저 등록된 운송장은 바꾸지 않았습니다.',
});

@Injectable()
export class ShipmentService {
  private readonly logger = new Logger(ShipmentService.name);

  constructor(
    private readonly db: Database, private readonly tracker: DeliveryTrackerClient, private readonly notifications: ShipmentNotificationService,
  ) {}

  /** 최근 주문 순으로 최대 50건. 발송된 주문은 운송장을 함께 돌려줍니다. */
  async list({ status, orderNo }: { status: string; orderNo?: string }) {
    const where = orderNo === undefined ? 'o.status = ?' : 'o.status = ? AND o.order_no = ?';
    const params = orderNo === undefined ? [status] : [status, orderNo];
    try {
      const [rows] = await this.db.pool.execute<RowDataPacket[]>(
        `SELECT o.order_no AS orderNo, o.status, CAST(o.total_krw AS CHAR) AS totalKrw,
           DATE_FORMAT(o.created_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS createdAt,
           (SELECT COALESCE(SUM(i.quantity), 0) FROM order_items i WHERE i.order_id = o.id) AS itemCount,
           s.id AS shipmentId, ${SHIPMENT_COLUMNS}, s.tracking_error_code AS trackingErrorCode,
           DATE_FORMAT(s.tracking_failed_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS trackingFailedAt, ${NOTIFICATION_COLUMNS}
         FROM orders o LEFT JOIN shipments s ON s.order_id = o.id LEFT JOIN shipment_notifications n ON n.order_id = o.id
         WHERE ${where} ORDER BY o.id DESC LIMIT ${LIST_LIMIT}`,
        params,
      );
      return {
        status,
        items: rows.map((row) => ({
          orderNo: row.orderNo as string,
          status: row.status as string,
          totalKrw: parseKrw(row.totalKrw),
          itemCount: Number(row.itemCount),
          createdAt: (row.createdAt as string).replace(/(\.\d{3})\d{3}Z$/, '$1Z'),
          shipment: row.shipmentId === null ? null : toShipment(row as ShipmentRow),
          // 마지막 조회 실패. 관리자 화면에만 보여 줍니다. 다음 성공 조회에서 지워집니다.
          trackingError: row.trackingErrorCode === null ? null
            : { code: row.trackingErrorCode as string, failedAt: isoMillis(row.trackingFailedAt as string) },
          // 발송 알림(SMS) 상태와 실패 사유 코드. 관리자 화면에만 보여 줍니다.
          notification: toNotification(row),
        })),
      };
    } catch (error: unknown) {
      this.logger.error(`Admin order list failed: ${errorCode(error)}`);
      throw new ServiceUnavailableException('주문 목록을 불러오지 못했습니다.');
    }
  }

  /**
   * 한 트랜잭션: 주문 행 FOR UPDATE 잠금 → PAID 확인 → 배송 행 INSERT → 주문 SHIPPED 갱신 → 발송 알림 대기 항목 INSERT → COMMIT.
   * 결제 확정·예약 만료와 같이 주문 행부터 잠가, 같은 주문의 동시 등록은 하나씩 처리되고 두 번째부터는 SHIPPED를 보고 409입니다.
   * 어느 단계든 실패하면 모두 되돌립니다. COMMIT을 보낸 뒤 오류는 반영 여부를 알 수 없으므로 outcome 'unknown'입니다.
   * SMS는 커밋이 확인된 뒤에만 시작하고 기다리지 않습니다. 커밋 결과를 모르면 즉시 보내지 않고 스케줄러에 맡깁니다.
   * 알림이 실패해도 주문 상태와 운송장은 바뀌지 않습니다.
   */
  async ship(orderNo: string, input: ShipmentInput, adminUserId: number) {
    if (!ORDER_NO_PATTERN.test(orderNo)) throw new NotFoundException('주문을 찾을 수 없습니다.');
    let connection: PoolConnection | undefined;
    let commitSent = false;
    try {
      connection = await this.db.pool.getConnection();
      await connection.beginTransaction();
      const [orders] = await connection.execute<RowDataPacket[]>(
        'SELECT id, status FROM orders WHERE order_no = ? FOR UPDATE', [orderNo],
      );
      const order = orders[0];
      if (!order) throw new NotFoundException('주문을 찾을 수 없습니다.');
      if (order.status === 'SHIPPED' || order.status === 'DELIVERED') throw alreadyShipped();
      if (order.status !== 'PAID') {
        throw new ConflictException({
          statusCode: 409, error: 'Conflict', code: 'ORDER_NOT_SHIPPABLE', orderStatus: order.status,
          message: '결제 완료 주문만 발송 처리할 수 있습니다.',
        });
      }
      await connection.execute(
        'INSERT INTO shipments (order_id, carrier, tracking_number, shipped_by) VALUES (?, ?, ?, ?)',
        [order.id, input.carrier, input.trackingNumber, adminUserId],
      );
      await connection.execute(
        `UPDATE orders SET status = 'SHIPPED', updated_at = UTC_TIMESTAMP(3) WHERE id = ? AND status = 'PAID'`, [order.id],
      );
      const shipment = (await findShipment(connection, Number(order.id)))!;
      const [[{ shipmentId }]] = await connection.execute<RowDataPacket[]>('SELECT id AS shipmentId FROM shipments WHERE order_id = ?', [order.id]);
      const notificationId = await enqueueShipmentNotification(
        connection, Number(order.id), Number(shipmentId), smsText(orderNo, CARRIERS[input.carrier], input.trackingNumber),
      );
      commitSent = true;
      await connection.commit();
      this.notifications.dispatch(notificationId);
      return { orderNo, status: 'SHIPPED', shipment };
    } catch (error: unknown) {
      await connection?.rollback().catch(() => undefined);
      if (error instanceof HttpException) throw error;
      // 주문 행 잠금으로 직렬화되므로 나오지 않아야 하지만, 배송 행이 이미 있으면 덮어쓰지 않고 같은 409로 답합니다.
      if (errorCode(error) === 'ER_DUP_ENTRY') throw alreadyShipped();
      this.logger.error(`Shipment registration failed${commitSent ? ' after COMMIT was sent' : ''}: ${errorCode(error)}`);
      throw new ServiceUnavailableException({
        statusCode: 503, error: 'Service Unavailable',
        outcome: commitSent ? 'unknown' : 'not_shipped',
        message: commitSent
          ? '발송 처리 결과를 확인하지 못했습니다. 주문을 다시 조회해 발송 상태를 확인해 주세요.'
          : '발송 처리하지 못했습니다. 주문 상태와 운송장은 바뀌지 않았습니다.',
      });
    } finally {
      connection?.release();
    }
  }

  /**
   * 등록된 운송장의 배송 상태를 외부 배송조회로 갱신합니다. 외부 호출은 트랜잭션 밖에서 하고, 반영만 배송 행을 잠근 트랜잭션에서 합니다.
   * - 이벤트 이력은 (배송, 이벤트 해시) UNIQUE라 같은 응답을 다시 받아도 늘지 않습니다.
   * - 상태는 저장된 이벤트 시각보다 같거나 늦은 lastEvent로만 바꾸고, DELIVERED는 되돌리지 않습니다(늦게 도착한 오래된 응답 대비).
   * - 외부 조회가 실패하면 실패 사유와 시각만 기록하고 마지막 성공 상태·조회 시각은 그대로 둡니다.
   * 주문 상태(orders.status)는 바꾸지 않습니다(후속 범위).
   */
  async refreshTracking(orderNo: string) {
    if (!ORDER_NO_PATTERN.test(orderNo)) throw new NotFoundException('주문을 찾을 수 없습니다.');
    let target: RowDataPacket | undefined;
    try {
      const [rows] = await this.db.pool.execute<RowDataPacket[]>(
        `SELECT s.id, s.carrier, s.tracking_number AS trackingNumber FROM orders o JOIN shipments s ON s.order_id = o.id WHERE o.order_no = ?`, [orderNo],
      );
      target = rows[0];
    } catch (error: unknown) {
      this.logger.error(`Tracking target query failed: ${errorCode(error)}`);
      throw new ServiceUnavailableException('배송 상태를 갱신하지 못했습니다.');
    }
    if (!target) throw new NotFoundException('발송 처리된 주문을 찾을 수 없습니다.');
    const carrierId = TRACKER_CARRIER_IDS[target.carrier as string];
    if (!carrierId) {
      throw new ConflictException({
        statusCode: 409, error: 'Conflict', code: 'TRACKING_CARRIER_UNSUPPORTED',
        message: `${CARRIERS[target.carrier as CarrierCode] ?? target.carrier} 배송조회는 아직 지원하지 않습니다. 현재 CJ대한통운만 조회할 수 있습니다.`,
      });
    }
    if (!this.tracker.configured) {
      throw new ServiceUnavailableException({
        statusCode: 503, error: 'Service Unavailable', code: 'TRACKING_UNAVAILABLE', message: '배송조회가 설정되지 않았습니다.',
      });
    }

    const result = await this.tracker.track(carrierId, target.trackingNumber as string);
    const shipmentId = Number(target.id);
    let connection: PoolConnection | undefined;
    try {
      connection = await this.db.pool.getConnection();
      await connection.beginTransaction();
      const [[current]] = await connection.execute<RowDataPacket[]>(
        `SELECT tracking_status AS status, DATE_FORMAT(tracking_event_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS eventAt
         FROM shipments WHERE id = ? FOR UPDATE`, [shipmentId],
      );
      if (result.kind === 'failed') {
        await connection.execute(
          'UPDATE shipments SET tracking_error_code = ?, tracking_failed_at = UTC_TIMESTAMP(3) WHERE id = ?', [result.code, shipmentId],
        );
      } else {
        for (const event of result.events) {
          await connection.execute(
            'INSERT IGNORE INTO shipment_events (shipment_id, event_hash, status_code, event_at, description) VALUES (?, ?, ?, ?, ?)',
            [shipmentId, eventHash(event), event.status, sqlUtc(event.time), event.description],
          );
        }
        const last = result.lastEvent;
        const storedAt = current.eventAt === null ? null : new Date(current.eventAt as string);
        const advance = last !== null && last.time !== null && current.status !== 'DELIVERED'
          && (storedAt === null || last.time.getTime() >= storedAt.getTime());
        if (advance) {
          await connection.execute(
            `UPDATE shipments SET tracking_status = ?, tracking_event_at = ?, tracking_checked_at = UTC_TIMESTAMP(3),
               tracking_error_code = NULL, tracking_failed_at = NULL WHERE id = ?`,
            [last.status, sqlUtc(last.time), shipmentId],
          );
        } else {
          // 상태는 그대로 두고 조회 성공 시각만 남깁니다. 아직 상태가 없으면 시각 없는 lastEvent라도 상태로 씁니다.
          await connection.execute(
            `UPDATE shipments SET tracking_status = COALESCE(tracking_status, ?), tracking_checked_at = UTC_TIMESTAMP(3),
               tracking_error_code = NULL, tracking_failed_at = NULL WHERE id = ?`,
            [last?.status ?? 'UNKNOWN', shipmentId],
          );
        }
      }
      await connection.commit();
    } catch (error: unknown) {
      await connection?.rollback().catch(() => undefined);
      this.logger.error(`Tracking update failed: ${errorCode(error)}`);
      throw new ServiceUnavailableException('배송 상태를 저장하지 못했습니다. 잠시 후 다시 시도해 주세요.');
    } finally {
      connection?.release();
    }
    if (result.kind === 'failed') {
      this.logger.warn(`Tracking lookup failed: ${result.code}`);
      throw new HttpException({
        statusCode: 502, error: 'Bad Gateway', code: 'TRACKING_LOOKUP_FAILED', reason: result.code,
        message: '배송조회에 실패했습니다. 마지막으로 확인한 배송 상태는 그대로 유지됩니다.',
      }, 502);
    }
    return { orderNo, shipment: await this.currentShipment(shipmentId) };
  }

  private async currentShipment(shipmentId: number): Promise<Shipment> {
    const [rows] = await this.db.pool.execute<ShipmentRow[]>(`SELECT ${SHIPMENT_COLUMNS} FROM shipments s WHERE s.id = ?`, [shipmentId]);
    return toShipment(rows[0]);
  }
}

@Controller('admin/orders')
@UseGuards(AdminGuard)
export class AdminOrdersController {
  constructor(private readonly shipments: ShipmentService, private readonly notifications: ShipmentNotificationService) {}

  @Get()
  list(@Query('status') status: unknown, @Query('orderNo') orderNo: unknown) {
    return this.shipments.list(parseListQuery(status, orderNo));
  }

  /** 본문 {carrier, trackingNumber}. 처음 등록하면 201, 이미 발송된 주문은 409 ALREADY_SHIPPED입니다. */
  @Post(':orderNo/shipment')
  @HttpCode(201)
  ship(@Param('orderNo') orderNo: string, @Body() body: unknown, @Req() request: AdminRequest) {
    return this.shipments.ship(orderNo, parseShipment(body), request.adminUserId);
  }

  /** 본문 {}. 외부 배송조회로 배송 상태를 갱신합니다. 조회 실패는 502 TRACKING_LOOKUP_FAILED이며 마지막 성공 상태는 유지됩니다. */
  @Post(':orderNo/shipment/tracking')
  @HttpCode(200)
  refreshTracking(@Param('orderNo') orderNo: string, @Body() body: unknown) {
    rejectUnknownKeys(plainObject(body), []);
    return this.shipments.refreshTracking(orderNo);
  }

  /** 본문 {}. 미접수가 확정된(FAILED) 발송 알림만 다시 보냅니다. 그 밖의 상태는 409 NOTIFICATION_NOT_RETRYABLE입니다. */
  @Post(':orderNo/shipment/notification/retry')
  @HttpCode(200)
  retryNotification(@Param('orderNo') orderNo: string, @Body() body: unknown) {
    rejectUnknownKeys(plainObject(body), []);
    if (!ORDER_NO_PATTERN.test(orderNo)) throw new NotFoundException('발송 알림을 찾을 수 없습니다.');
    return this.notifications.retry(orderNo);
  }
}
