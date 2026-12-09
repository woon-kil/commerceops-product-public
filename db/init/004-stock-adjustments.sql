-- 관리자 재고 조정 이력. 재고 원본은 기존 products.stock이며, 이 파일은 기존 행을 바꾸지 않습니다.
-- 기존 볼륨에도 반복 적용할 수 있도록 테이블이 있으면 건너뜁니다. 003-auth.sql을 먼저 적용해야 합니다(users 참조).
CREATE TABLE IF NOT EXISTS stock_adjustments (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  -- 클라이언트가 보낸 요청 식별자. 같은 요청의 재전송을 한 번만 반영합니다.
  request_id CHAR(36) NOT NULL,
  product_id INT UNSIGNED NOT NULL,
  delta INT NOT NULL,
  stock_before INT UNSIGNED NOT NULL,
  stock_after INT UNSIGNED NOT NULL,
  reason VARCHAR(200) NOT NULL,
  admin_user_id BIGINT UNSIGNED NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  UNIQUE KEY stock_adjustments_request_id (request_id),
  KEY stock_adjustments_product_id (product_id, id),
  CONSTRAINT stock_adjustments_product_fk FOREIGN KEY (product_id) REFERENCES products (id),
  CONSTRAINT stock_adjustments_admin_fk FOREIGN KEY (admin_user_id) REFERENCES users (id),
  CONSTRAINT stock_adjustments_delta_nonzero CHECK (delta <> 0),
  CONSTRAINT stock_adjustments_balance CHECK (CAST(stock_before AS SIGNED) + delta = CAST(stock_after AS SIGNED))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 적용 기록. 같은 버전은 한 번만 남습니다.
CREATE TABLE IF NOT EXISTS schema_migrations (
  version VARCHAR(64) PRIMARY KEY,
  applied_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
INSERT IGNORE INTO schema_migrations (version) VALUES ('004-stock-adjustments');
