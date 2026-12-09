-- 관리자 발송 처리(운송장 등록). 008-payments.sql 다음에 적용합니다. 새 테이블만 추가하므로 기존 주문·결제 값은 바꾸지 않습니다.
-- 주문 하나에 배송 행은 최대 하나입니다(order_id UNIQUE). 등록은 주문 행을 먼저 잠그고 PAID인지 확인한 뒤
-- 배송 행 저장과 주문 SHIPPED 갱신을 한 트랜잭션에서 처리합니다. 먼저 저장된 운송장은 덮어쓰지 않습니다.
CREATE TABLE IF NOT EXISTS shipments (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  order_id BIGINT UNSIGNED NOT NULL,
  -- 허용 목록의 택배사 코드(CJ, HANJIN, LOTTE, EPOST, LOGEN). 목록은 API가 검사합니다.
  carrier VARCHAR(20) NOT NULL,
  -- 하이픈·공백을 뺀 숫자만 저장합니다.
  tracking_number VARCHAR(20) NOT NULL,
  -- 등록한 관리자. 클라이언트 입력이 아니라 서버 세션의 사용자입니다.
  shipped_by BIGINT UNSIGNED NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  UNIQUE KEY shipments_order_id (order_id),
  KEY shipments_created (created_at),
  CONSTRAINT shipments_order_fk FOREIGN KEY (order_id) REFERENCES orders (id),
  CONSTRAINT shipments_shipped_by_fk FOREIGN KEY (shipped_by) REFERENCES users (id),
  CONSTRAINT shipments_tracking_digits CHECK (REGEXP_LIKE(tracking_number, '^[0-9]{9,14}$', 'c'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT IGNORE INTO schema_migrations (version) VALUES ('009-shipments');
