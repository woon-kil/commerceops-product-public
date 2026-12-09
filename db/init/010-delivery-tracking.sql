-- 외부 배송조회(Delivery Tracker) 결과. 009-shipments.sql 다음에 적용합니다.
-- shipments에 마지막으로 성공한 조회 결과와 마지막 실패를 두고, 이벤트 이력은 shipment_events에 둡니다.
-- 새 열은 모두 NULL 허용이라 이전 버전 API는 그대로 동작합니다. 기존 볼륨에 여러 번 적용해도 결과가 같습니다.
--   tracking_status: 마지막 성공 조회의 lastEvent 상태 코드(Delivery Tracker TrackEventStatusCode, 모르는 값은 UNKNOWN)
--   tracking_event_at: 그 이벤트의 시각(UTC). 이보다 오래된 이벤트로는 상태를 바꾸지 않고, DELIVERED는 되돌리지 않습니다.
--   tracking_checked_at: 마지막 성공 조회 시각(UTC). 고객 화면의 "조회 시각"입니다.
--   tracking_error_code·tracking_failed_at: 마지막 조회가 실패했을 때의 사유와 시각. 다음 성공 조회에서 지웁니다.
SET @has_tracking := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'shipments' AND COLUMN_NAME = 'tracking_status');
SET @add_tracking := IF(@has_tracking = 0,
  'ALTER TABLE shipments
     ADD COLUMN tracking_status VARCHAR(32) NULL,
     ADD COLUMN tracking_event_at DATETIME(3) NULL,
     ADD COLUMN tracking_checked_at DATETIME(3) NULL,
     ADD COLUMN tracking_error_code VARCHAR(64) NULL,
     ADD COLUMN tracking_failed_at DATETIME(3) NULL',
  'DO 0');
PREPARE add_tracking FROM @add_tracking;
EXECUTE add_tracking;
DEALLOCATE PREPARE add_tracking;

-- 배송 이벤트 이력. 같은 이벤트(UTC 시각 + 상태 코드 + 설명)는 event_hash UNIQUE로 한 번만 저장합니다.
CREATE TABLE IF NOT EXISTS shipment_events (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  shipment_id BIGINT UNSIGNED NOT NULL,
  event_hash BINARY(32) NOT NULL,
  status_code VARCHAR(32) NOT NULL,
  event_at DATETIME(3) NULL,
  description VARCHAR(200) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  UNIQUE KEY shipment_events_dedup (shipment_id, event_hash),
  KEY shipment_events_shipment_time (shipment_id, event_at),
  CONSTRAINT shipment_events_shipment_fk FOREIGN KEY (shipment_id) REFERENCES shipments (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT IGNORE INTO schema_migrations (version) VALUES ('010-delivery-tracking');
