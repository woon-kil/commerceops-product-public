-- 발송 알림(SMS) 대기열. 010-delivery-tracking.sql 다음에 적용합니다. 새 테이블만 추가하므로 기존 주문·배송 값은 바꾸지 않습니다.
-- 운송장을 처음 등록하는 트랜잭션에서 주문당 한 행(order_id UNIQUE)을 PENDING으로 넣고, SMS 호출은 커밋 뒤에 합니다.
-- 이미 발송된(SHIPPED) 기존 주문에는 행을 채우지 않습니다. 채우면 키를 설정하는 순간 과거 발송 건에 SMS가 한꺼번에 나갑니다.
-- 수신번호는 이 테이블에 복사하지 않고 발송할 때 orders.recipient_phone에서 읽습니다.
--   status: PENDING(발송 대기) → SENDING(처리 중) → ACCEPTED(공급사 접수)
--           FAILED(미접수 확정, 관리자가 재처리 가능) / UNKNOWN(접수 여부 확인 대기, 재처리 불가)
--   provider_group_id·messages_added: SOLAPI 그룹 ID와 그 그룹에 메시지 추가가 확인됐는지.
--     메시지가 추가된 그룹은 다시 추가하지 않고 같은 그룹만 다시 발송합니다(공급사는 PENDING 그룹만 발송합니다).
--   error_code: 마지막 실패 사유 코드(공급사 오류 코드 또는 TIMEOUT 등). 공급사 오류 문구는 저장하지 않습니다.
--   message_text: 등록할 때 만든 SMS 본문(주문번호·택배사·운송장 번호만, 90바이트 이내).
--   result_code: 접수 뒤 조회한 메시지 상태 코드(4000 수신 완료, 그 밖 3xxx 등). 읽기 전용이며 재발송을 일으키지 않습니다.
CREATE TABLE IF NOT EXISTS shipment_notifications (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  order_id BIGINT UNSIGNED NOT NULL,
  shipment_id BIGINT UNSIGNED NOT NULL,
  message_text VARCHAR(90) NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'PENDING',
  attempts INT UNSIGNED NOT NULL DEFAULT 0,
  provider_group_id VARCHAR(40) NULL,
  messages_added TINYINT(1) NOT NULL DEFAULT 0,
  provider_message_id VARCHAR(40) NULL,
  error_code VARCHAR(64) NULL,
  result_code VARCHAR(16) NULL,
  last_attempt_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  updated_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  UNIQUE KEY shipment_notifications_order (order_id),
  KEY shipment_notifications_status (status, id),
  CONSTRAINT shipment_notifications_order_fk FOREIGN KEY (order_id) REFERENCES orders (id),
  CONSTRAINT shipment_notifications_shipment_fk FOREIGN KEY (shipment_id) REFERENCES shipments (id),
  CONSTRAINT shipment_notifications_status_check CHECK (status IN ('PENDING', 'SENDING', 'ACCEPTED', 'FAILED', 'UNKNOWN'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT IGNORE INTO schema_migrations (version) VALUES ('011-shipment-notifications');
