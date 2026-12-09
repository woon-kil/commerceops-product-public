-- 주문 배송지와 금액 구성(상품 소계·배송비·최종 합계). 006-orders.sql 다음에 적용합니다.
-- 이전 버전 API(배송지 기능 이전)는 이 마이그레이션 뒤에도 주문을 만들 수 있어야 합니다(되돌리기 대비).
-- 그래서 이전 버전이 넣지 않는 열은 모두 NULL 또는 기본값을 허용합니다.
--   subtotal_krw가 NULL인 주문 = 이전 버전이 만든 주문: 배송지 없음, 배송비 0원, 상품 소계 = 최종 합계로 읽습니다.
--   새 버전이 만든 주문은 상품 소계·배송비·배송지를 모두 저장하고, 최종 합계 = 상품 소계 + 배송비입니다.
-- 기존 볼륨에 여러 번 적용해도 결과가 같습니다. 각 단계는 이미 적용됐는지 information_schema로 확인합니다.
SET @has_shipping := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'subtotal_krw');
SET @add_shipping := IF(@has_shipping = 0,
  'ALTER TABLE orders
     ADD COLUMN subtotal_krw BIGINT UNSIGNED NULL AFTER total_krw,
     ADD COLUMN shipping_fee_krw BIGINT UNSIGNED NOT NULL DEFAULT 0 AFTER subtotal_krw,
     ADD COLUMN shipping_hash BINARY(32) NULL AFTER request_hash,
     ADD COLUMN recipient_name VARCHAR(50) NULL,
     ADD COLUMN recipient_phone VARCHAR(11) NULL,
     ADD COLUMN postal_code CHAR(5) NULL,
     ADD COLUMN address1 VARCHAR(200) NULL,
     ADD COLUMN address2 VARCHAR(100) NULL',
  'DO 0');
PREPARE add_shipping FROM @add_shipping;
EXECUTE add_shipping;
DEALLOCATE PREPARE add_shipping;

-- 이 PR의 초기 초안(subtotal_krw NOT NULL + orders_total_parts)을 적용한 DB는 이전 버전의 주문 INSERT가 실패하므로 되돌립니다.
SET @has_old_check := (SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND CONSTRAINT_NAME = 'orders_total_parts');
SET @drop_old_check := IF(@has_old_check = 1,
  'ALTER TABLE orders DROP CHECK orders_total_parts, MODIFY subtotal_krw BIGINT UNSIGNED NULL',
  'DO 0');
PREPARE drop_old_check FROM @drop_old_check;
EXECUTE drop_old_check;
DEALLOCATE PREPARE drop_old_check;

-- 금액: 이전 버전 주문(소계 NULL)은 배송비 0원·배송지 없음, 새 버전 주문은 최종 합계 = 상품 소계 + 배송비.
-- 배송지: 전부 있거나(새 주문) 전부 없습니다(이전 버전 주문).
SET @has_check := (SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND CONSTRAINT_NAME = 'orders_amount_parts');
SET @add_check := IF(@has_check = 0,
  'ALTER TABLE orders
     ADD CONSTRAINT orders_amount_parts CHECK (
       (subtotal_krw IS NULL AND shipping_fee_krw = 0 AND shipping_hash IS NULL)
       OR (subtotal_krw IS NOT NULL AND total_krw = subtotal_krw + shipping_fee_krw))',
  'DO 0');
PREPARE add_check FROM @add_check;
EXECUTE add_check;
DEALLOCATE PREPARE add_check;

SET @has_shipping_check := (SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND CONSTRAINT_NAME = 'orders_shipping_complete');
SET @add_shipping_check := IF(@has_shipping_check = 0,
  'ALTER TABLE orders
     ADD CONSTRAINT orders_shipping_complete CHECK (
       (shipping_hash IS NULL AND recipient_name IS NULL AND recipient_phone IS NULL AND postal_code IS NULL AND address1 IS NULL AND address2 IS NULL)
       OR (shipping_hash IS NOT NULL AND recipient_name IS NOT NULL AND recipient_phone IS NOT NULL AND postal_code IS NOT NULL
           AND address1 IS NOT NULL AND address2 IS NOT NULL))',
  'DO 0');
PREPARE add_shipping_check FROM @add_shipping_check;
EXECUTE add_shipping_check;
DEALLOCATE PREPARE add_shipping_check;

INSERT IGNORE INTO schema_migrations (version) VALUES ('007-order-shipping');
