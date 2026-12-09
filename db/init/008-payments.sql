-- Toss 결제 승인 POC. 007-order-shipping.sql 다음에 적용합니다. 새 테이블만 추가하므로 이전 버전 API에는 영향이 없습니다.
-- 주문 하나에 결제 행은 최대 하나입니다. 승인 호출 전에 CONFIRMING으로 저장하고, 결과를 모르면 UNKNOWN으로 남겨
-- Toss 조회로 확정합니다. CONFIRMING·UNKNOWN 결제가 있는 주문은 예약 만료 작업이 예약을 풀지 않습니다.
-- 확정(DONE) 때 같은 트랜잭션에서 예약을 재고 차감으로 바꾸고 주문을 PAID로 바꿉니다.
CREATE TABLE IF NOT EXISTS payments (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  order_id BIGINT UNSIGNED NOT NULL,
  -- Toss가 결제 인증 때 발급한 키. 결제 식별자이므로 로그와 응답에 넣지 않습니다.
  payment_key VARCHAR(200) NOT NULL,
  -- Toss 승인 API의 Idempotency-Key. 같은 승인을 다시 보낼 때 이 값을 그대로 씁니다. 거절 뒤 새 결제로 다시 시도하면 새 값입니다.
  confirm_key CHAR(36) NOT NULL,
  amount_krw BIGINT UNSIGNED NOT NULL,
  status ENUM('CONFIRMING', 'UNKNOWN', 'DONE', 'FAILED') NOT NULL,
  -- 거절·미확인 사유(Toss 오류 코드 또는 내부 분류). 메시지 원문은 저장하지 않습니다.
  failure_code VARCHAR(64) NULL,
  approved_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  updated_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  UNIQUE KEY payments_order_id (order_id),
  UNIQUE KEY payments_payment_key (payment_key),
  UNIQUE KEY payments_confirm_key (confirm_key),
  KEY payments_status_updated (status, updated_at),
  CONSTRAINT payments_order_fk FOREIGN KEY (order_id) REFERENCES orders (id),
  CONSTRAINT payments_done_approved CHECK ((status = 'DONE') = (approved_at IS NOT NULL))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT IGNORE INTO schema_migrations (version) VALUES ('008-payments');
