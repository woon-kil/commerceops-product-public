SET NAMES utf8mb4;

INSERT INTO products (sku, name, description, price_krw, stock, active) VALUES
  ('MUG-001', '데일리 머그', '매일 쓰기 좋은 350mL 세라믹 머그입니다.', 12000, 5, TRUE),
  ('BAG-001', '라이트 캔버스백', '가벼운 외출에 맞는 면 소재 가방입니다.', 24000, 8, TRUE),
  ('NOTE-001', '라인 노트', '책상에 두고 쓰기 좋은 A5 노트입니다.', 7500, 0, TRUE),
  ('HIDDEN-001', '비공개 상품', '판매 준비 중인 상품입니다.', 9000, 3, FALSE);
