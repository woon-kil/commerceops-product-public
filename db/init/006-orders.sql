-- 주문·재고 예약 POC. 주문 저장과 재고 예약을 한 트랜잭션에서 처리하기 위한 테이블입니다.
-- 설계(docs/02-architecture.md)의 별도 inventory 테이블 대신, POC에서는 기존 재고 원본인 products.stock을 보유 수량으로 쓰고
-- 같은 행에 예약 합계 reserved를 둡니다. 재고를 바꾸는 경로(관리자 재고 조정)와 예약이 같은 상품 행 잠금으로 직렬화되고,
-- CHECK로 reserved ≤ stock을 DB에서도 보장합니다. 기존 볼륨에도 반복 적용할 수 있고 기존 행의 값은 바꾸지 않습니다(reserved 0).
-- 003-auth.sql(users)을 먼저 적용해야 합니다. 예약 만료·해제와 결제 확정 시 차감 전환은 아직 없습니다.
SET @has_reserved := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'products' AND COLUMN_NAME = 'reserved');
SET @add_reserved := IF(@has_reserved = 0,
  'ALTER TABLE products ADD COLUMN reserved INT UNSIGNED NOT NULL DEFAULT 0, ADD CONSTRAINT products_reserved_within_stock CHECK (reserved <= stock)',
  'DO 0');
PREPARE add_reserved FROM @add_reserved;
EXECUTE add_reserved;
DEALLOCATE PREPARE add_reserved;

CREATE TABLE IF NOT EXISTS orders (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  order_no CHAR(20) NOT NULL,
  user_id BIGINT UNSIGNED NOT NULL,
  -- 고객이 보낸 요청 키. 같은 고객의 같은 키는 주문 하나만 만듭니다.
  idempotency_key CHAR(36) NOT NULL,
  -- 정규화한 요청 내용(SKU 순 품목·수량)의 SHA-256. 같은 키에 다른 내용이 오면 거절합니다.
  request_hash BINARY(32) NOT NULL,
  status ENUM('PENDING_PAYMENT', 'PAID', 'SHIPPED', 'DELIVERED', 'EXPIRED', 'CANCELED') NOT NULL DEFAULT 'PENDING_PAYMENT',
  -- 단가 상한 1,000만 원 × 99개 × 50종 = 495억 원까지 담도록 BIGINT입니다(INT UNSIGNED 상한은 약 42.9억 원).
  total_krw BIGINT UNSIGNED NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  updated_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  UNIQUE KEY orders_order_no (order_no),
  UNIQUE KEY orders_user_idempotency_key (user_id, idempotency_key),
  KEY orders_user_created (user_id, created_at, id),
  KEY orders_status_created (status, created_at),
  CONSTRAINT orders_user_fk FOREIGN KEY (user_id) REFERENCES users (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 이 파일의 이전 판(total_krw INT UNSIGNED)을 이미 적용한 볼륨도 재적용하면 BIGINT로 맞춥니다. 값은 그대로 옮겨집니다.
SET @old_total := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'total_krw' AND DATA_TYPE <> 'bigint');
SET @widen_total := IF(@old_total = 1, 'ALTER TABLE orders MODIFY total_krw BIGINT UNSIGNED NOT NULL', 'DO 0');
PREPARE widen_total FROM @widen_total;
EXECUTE widen_total;
DEALLOCATE PREPARE widen_total;

-- 구매 당시 상품 정보의 스냅샷입니다.
CREATE TABLE IF NOT EXISTS order_items (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  order_id BIGINT UNSIGNED NOT NULL,
  product_id INT UNSIGNED NOT NULL,
  sku VARCHAR(40) NOT NULL,
  name VARCHAR(120) NOT NULL,
  unit_price_krw INT UNSIGNED NOT NULL,
  quantity INT UNSIGNED NOT NULL,
  UNIQUE KEY order_items_order_product (order_id, product_id),
  KEY order_items_product_id (product_id),
  CONSTRAINT order_items_order_fk FOREIGN KEY (order_id) REFERENCES orders (id),
  CONSTRAINT order_items_product_fk FOREIGN KEY (product_id) REFERENCES products (id),
  CONSTRAINT order_items_quantity_range CHECK (quantity BETWEEN 1 AND 99)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 주문별·상품별 예약. 합계는 products.reserved와 같습니다.
CREATE TABLE IF NOT EXISTS inventory_reservations (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  order_id BIGINT UNSIGNED NOT NULL,
  product_id INT UNSIGNED NOT NULL,
  quantity INT UNSIGNED NOT NULL,
  expires_at DATETIME(3) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  UNIQUE KEY inventory_reservations_order_product (order_id, product_id),
  KEY inventory_reservations_product_id (product_id),
  KEY inventory_reservations_expires_at (expires_at),
  CONSTRAINT inventory_reservations_order_fk FOREIGN KEY (order_id) REFERENCES orders (id),
  CONSTRAINT inventory_reservations_product_fk FOREIGN KEY (product_id) REFERENCES products (id),
  CONSTRAINT inventory_reservations_quantity_positive CHECK (quantity >= 1)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS schema_migrations (
  version VARCHAR(64) PRIMARY KEY,
  applied_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
INSERT IGNORE INTO schema_migrations (version) VALUES ('006-orders');
