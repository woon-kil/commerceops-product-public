# CommerceOps

소형 온라인 상점의 구매와 운영을 한 흐름으로 잇는 풀스택 커머스 시스템입니다. 운영 중인 상점은 아닙니다. MySQL 8.4, NestJS REST API, Next.js App Router를 Docker Compose로 실행합니다.

결제·재고처럼 실패하면 돈이나 재고가 틀어지는 경로를 테스트로 먼저 고정했습니다. 대표 사례 두 가지는 [재현 사례](#재현-사례)에 명령, 관측 결과, 테스트 파일을 함께 적었습니다.

## 구현된 기능

| 영역 | 고객 화면·API | 외부 서비스 |
| --- | --- | --- |
| 상품 | 목록·상세, 품절 표시, 비공개 상품 제외 | 없음 |
| 로그인 | 카카오 로그인, 7일 서버 세션(DB에는 토큰 해시만 저장) | 카카오 로그인 키 |
| 장바구니 | 담기·수량 변경·삭제, 재고 부족·판매 중지 안내 | 없음 |
| 주문 | 주문서(배송지 입력, 카카오 우편번호 검색), 재고 예약, 30분 뒤 미결제 예약 자동 해제, 주문 목록·상세 | 우편번호 검색은 키 없이 카카오 스크립트를 불러옴 |
| 결제 | Toss 테스트 결제 승인, 결과를 모르는 결제의 주기 조회·복구 | Toss **테스트** 키(`test_`만 허용) |
| 관리자 | 상품 등록·수정, 재고 조정 패널(사유 입력, 응답 유실 시 같은 요청 재시도)과 이력, 결제 완료 주문의 운송장 등록 | 없음 |
| 배송·알림 | 운송장 배송 상태 수동 조회(CJ대한통운), 발송 알림 SMS | Delivery Tracker 키, SOLAPI 키 |

외부 서비스 키가 비어 있으면 해당 기능만 꺼집니다. 로그인은 「설정되지 않았습니다」 안내를, 결제 API는 503을, 배송 조회는 503 `TRACKING_UNAVAILABLE`을 돌려줍니다. SMS는 보내지 않고 대기 항목만 남깁니다. 나머지 화면은 그대로 동작합니다.

## 빠른 실행

Docker Engine 또는 Docker Desktop, Docker Compose v2가 필요합니다.

```bash
cp .env.example .env
docker build -t commerceops-public-local .
docker compose up -d --wait --wait-timeout 180
```

- 화면은 http://localhost:3000 에서 열립니다. 데일리 머그, 라이트 캔버스백, 품절된 라인 노트가 보입니다.
- API는 http://localhost:3001/api/v1/products 입니다. 같은 3개 상품이 JSON으로 나오고 비공개 상품은 빠집니다.
- 응답 검사는 `docker run --rm --network commerceops-public_default -e API_URL=http://api:3001 -e WEB_URL=http://web:3000 commerceops-public-local node scripts/smoke.mjs`로 합니다. 성공하면 `PASS:`로 시작하는 한 줄이 나옵니다.
- 빈 DB 볼륨으로 처음 기동하면 `db/init`의 SQL 001~011이 순서대로 적용됩니다. 데모 상품 4개(공개 3, 비공개 1)도 함께 들어갑니다.
- 종료는 `docker compose down`입니다. DB 볼륨은 남습니다. DB까지 지우려면 `docker compose down -v`를 씁니다.
- 포트가 겹치면 `.env`의 `WEB_PORT`·`API_PORT`를 바꿉니다. 이때 위 smoke 명령은 컨테이너 안 주소를 쓰므로 바꿀 필요가 없습니다.

`.env.example`의 DB 비밀번호는 로컬 데모 값입니다. 다른 곳에 띄울 때는 바꿉니다. `.env`는 Git에서 제외됩니다.

> **이름:** `compose.yaml`의 프로젝트 이름은 `commerceops-public`입니다. 그래서 네트워크는 `commerceops-public_default`, 앱 이미지는 `commerceops-public-local`입니다. 같은 기기에 원본 프로젝트(`commerceops-product`)가 떠 있어도 컨테이너·볼륨·이미지 이름이 겹치지 않습니다. 단, 호스트 포트는 겹치므로 `.env`의 `WEB_PORT`·`API_PORT`를 다른 값(예: 23500·23501)으로 바꿉니다. `docker compose down -v`는 이 프로젝트(`commerceops-public`)의 DB 볼륨만 지웁니다.

## 외부 서비스 키 없이 확인할 수 있는 범위

| 확인 항목 | 키 없이 | 방법 |
| --- | --- | --- |
| 상품 목록·상세, 비공개·미존재 404 | 가능 | 브라우저 또는 smoke |
| 장바구니·주문서·주문 화면 | 불가(로그인 필요) | 카카오 키를 넣거나 아래 테스트로 확인 |
| 주문·재고 예약, 동시 주문 | 가능 | 격리 DB 통합 테스트 |
| 결제 승인·응답 유실 복구·중복 승인 방지 | 가능 | 모의 Toss 서버를 띄우는 통합 테스트 |
| 관리자 상품·재고·운송장, 배송 조회, SMS | 가능 | 통합 테스트(카카오·Delivery Tracker·SOLAPI는 테스트 안의 모의 서버로 대체) |
| 실제 Toss 결제창, 실제 카카오 로그인 | 불가 | 각 서비스의 테스트 키 필요 |

## 테스트 실행

통합 테스트는 `test` 프로필의 격리 MySQL(`test-db`)을 씁니다. 데이터는 메모리(tmpfs)에만 있어 앱 DB 볼륨을 건드리지 않습니다. 외부 서비스는 호출하지 않습니다.

```bash
docker compose --profile test up -d --wait --wait-timeout 180 test-db
docker run --rm --network commerceops-public_default --env-file .env -e SCARF_ANALYTICS=false \
  -v "$PWD":/work -v commerceops-public-node-modules:/work/node_modules -w /work node:24.22.3-bookworm-slim \
  sh -c 'npm ci --no-audit --no-fund && npm run typecheck && npm test -w @commerceops/api && npm run test:jest -w @commerceops/api && npm test -w @commerceops/web'
docker compose --profile test stop test-db && docker compose --profile test rm -f test-db
```

| 명령 | 내용 |
| --- | --- |
| `npm test -w @commerceops/api` | node:test 통합 테스트. 관리자 상품 목록·상세를 TypeORM 조회와 기존 SQL 조회로 같은 데이터에 실행해 결과를 비교하는 테스트(`apps/api/test/admin-orm-parity.test.ts`) 포함 |
| `npm run test:jest -w @commerceops/api` | Jest. 재고 조정 API의 실제 응답을 OpenAPI 명세(`docs/openapi/stock-adjustments.openapi.json`)의 스키마로 검사하고, 커밋된 명세가 컨트롤러 데코레이터에서 생성한 명세와 같은지 확인 |
| `npm test -w @commerceops/web` | 화면 로직 단위 테스트(결제 복귀 주소, 운송장 결과, 재고 조정 폼 상태) |

이번 공개 후보를 검증할 때 api 164개, Jest 8개, web 17개가 모두 통과했습니다.

재고 조정 API의 데코레이터를 바꾼 뒤에는 위와 같은 컨테이너에서 `npm run openapi -w @commerceops/api`로 명세 파일을 다시 만듭니다. 이 명령은 DB에 연결하지 않습니다.

### 관리자 재고 화면 e2e(Playwright)

실제 web·api·MySQL에 붙어 브라우저로 재고 조정 패널을 검사합니다. 저장 응답 유실·권한 거절·저장 중 입력 같은 실패는 브라우저의 Server Action 요청을 가로채 만듭니다. 「빠른 실행」의 앱 스택이 떠 있고 위 명령으로 `node_modules`를 설치한 뒤에 실행합니다.

```bash
docker run --rm --network commerceops-public_default --env-file .env -e WEB_URL=http://web:3000 -e DB_HOST=db \
  -v "$PWD":/work -v commerceops-public-node-modules:/work/node_modules -w /work/apps/web \
  mcr.microsoft.com/playwright:v1.65.2-noble npx playwright test
```

- 이 테스트는 앱 DB(`db`)에 `E2E-`로 시작하는 비공개 상품과 테스트 사용자·세션을 추가합니다. 데모 상품은 바꾸지 않습니다. 지우려면 `docker compose down -v`로 DB 볼륨을 새로 만듭니다.
- 화면 캡처는 `apps/web/test-results/screens`에 저장됩니다(Git 제외). CI는 이 폴더를 `stock-panel-screens` artifact로 올립니다.
- 이번 공개 후보를 검증할 때 9개가 모두 통과했습니다.

관리자 역할 명령 테스트는 test-db를 쓰므로, 위 첫 명령으로 test-db를 띄운 뒤 정리하기 전에 호스트의 Node 24로 `node --test scripts/admin-role.test.mjs`를 실행합니다. 이 테스트는 Compose 프로젝트 `commerceops-public`·서비스 `test-db`·작업 디렉터리가 이 체크아웃인 컨테이너만 대상으로 삼고, 앱 DB(`db`)에는 접근하지 않습니다. GitHub Actions(`.github/workflows/catalog.yml`)에서도 같은 순서로 실행합니다.

## 재현 사례

두 사례는 위 「테스트 실행」의 test-db를 띄운 상태에서 테스트 하나만 골라 실행합니다. 관측 결과는 이 공개 후보로 검증할 때 나온 출력입니다. 상품 SKU와 키 값은 실행마다 달라집니다.

### 1. 재고 1개에 동시 주문 10건

**상황:** 마지막 1개 남은 상품에 고객 10명이 동시에 주문합니다. 재고가 음수가 되거나 예약이 2건 이상 생기면 안 됩니다.

**구현:** 주문 하나를 한 트랜잭션에서 처리합니다(`apps/api/src/orders.ts`). 상품 행을 ID 순서로 잠그고, `products.reserved`를 늘린 뒤 `inventory_reservations`에 예약을 남깁니다. DB에는 `reserved ≤ stock` 검사 제약이 있습니다(`db/init/006-orders.sql`). 가용 수량이 모자라면 409 `STOCK_CONFLICT`로 끝나고 아무것도 저장하지 않습니다.

**재현:**

```bash
docker run --rm --network commerceops-public_default --env-file .env -e SCARF_ANALYTICS=false \
  -v "$PWD":/work -v commerceops-public-node-modules:/work/node_modules -w /work node:24.22.3-bookworm-slim \
  sh -c 'npm ci --no-audit --no-fund && cd apps/api && npx tsc -p tsconfig.test.json && node --test --test-name-pattern="고객 10명이 동시에 주문" build-test/test/orders.test.js'
```

**관측 결과:**

```text
✔ 고객 10명이 동시에 주문하면 주문·예약은 한 건이고 나머지 9건은 재고 충돌이다 (19.896083ms)
ℹ outcomes {"201":1,"409 STOCK_CONFLICT":9} state {"products":{"ORD-776342079-1":{"stock":1,"reserved":1,"reservations":1,"reservedRows":1,"items":1}},"orders":1}
```

10건 중 1건은 201로 주문되고 9건은 409 `STOCK_CONFLICT`였습니다. 재고 1, 예약 합계 1, 예약 행 1, 주문 1건입니다. 요청이 실제로 겹치도록 테스트는 연결 20개짜리 전용 풀을 씁니다.

**같은 파일의 관련 테스트(`apps/api/test/orders.test.ts`):**
- 같은 멱등키·같은 내용 5건 동시 전송: 주문 1건과 재전송 4건
- 같은 멱등키에 다른 수량 5건: 1건만 주문되고 나머지는 409
- 재고 10에 주문 8건과 관리자 -1 조정 8건 동시 실행: 정확히 10건만 성공
- 두 상품을 반대 순서로 담은 주문 20쌍 동시 실행: 교착 없이 모두 주문

### 2. 결제 승인 응답 유실 복구

**상황:** 서버가 Toss에 승인을 요청했고 Toss는 승인(DONE)했는데, 응답이 네트워크에서 사라졌습니다. 서버는 결과를 모릅니다. 이때 결제를 실패로 처리해 예약을 풀면, 돈은 나갔는데 재고는 다른 사람에게 팔립니다.

**구현:** `apps/api/src/payments.ts`, `apps/api/src/toss.ts`, `apps/api/src/reservation-expiry.ts`
- 승인 요청 전에 결제 행과 멱등키(`confirm_key`)를 먼저 저장합니다.
- 응답을 받지 못하면 결제를 `UNKNOWN`으로 두고 고객에게 202(결과 확인 중)를 돌려줍니다.
- 예약 만료 작업은 `UNKNOWN` 결제가 있는 주문의 예약을 풀지 않습니다.
- `PAYMENT_RECONCILE_INTERVAL_MS`(기본 60초)마다 Toss 결제 조회 API로 결과를 확인해 확정합니다.
- 고객이 같은 승인을 다시 보내면 저장한 멱등키로 다시 호출하므로, Toss에서 실제 승인은 한 번만 처리됩니다.

**재현:** 테스트가 Toss 승인·조회 API를 흉내 내는 모의 서버를 같은 프로세스에 띄우고, 다음 승인 요청 하나의 응답을 버립니다. 실제 Toss는 호출하지 않으며 키는 모두 가짜 값입니다.

```bash
docker run --rm --network commerceops-public_default --env-file .env -e SCARF_ANALYTICS=false \
  -v "$PWD":/work -v commerceops-public-node-modules:/work/node_modules -w /work node:24.22.3-bookworm-slim \
  sh -c 'npm ci --no-audit --no-fund && cd apps/api && npx tsc -p tsconfig.test.json && node --test --test-name-pattern="승인 응답 유실" build-test/test/payments.test.js'
```

**관측 결과:**

```text
✔ 승인 응답 유실: 202·UNKNOWN, 만료 시각이 지나도 예약 유지, Toss 조회로 PAID 복구(승인 호출 1번) (49.197ms)
ℹ 유실 후 만료 일괄 {"expired":0,"not_due":0,"not_pending":0,"payment_pending":1,"not_found":0,"failed":0}, 조회 1건 {"done":1,"failed":0,"pending":0,"skipped":0,"error":0}, 복구 후 {"stock":4,"reserved":0,"reservations":0,"order":"PAID","payments":1,"payment":"DONE","code":null,"confirmKey":"<실행마다 다른 UUID>"}
✔ 승인 응답 유실 뒤 고객이 같은 승인을 다시 보내면 저장한 멱등키로 다시 호출해 200(Toss 실제 처리 1번) (12.981833ms)
```

순서대로 보면 이렇습니다.
1. 승인 응답이 유실되자 API는 202를 돌려줬고, 결제는 `UNKNOWN`, 주문은 결제 대기로 남았습니다.
2. 만료 시각을 지나게 한 뒤 만료 작업을 돌려도 예약은 풀리지 않았습니다(`payment_pending` 1).
3. 결제 조회 1번으로 결제가 `DONE`, 주문이 `PAID`가 되었습니다. 재고는 5에서 4로 한 번만 줄었고 예약은 0이 되었습니다.
4. Toss 승인 호출은 1번이었습니다. 같은 승인을 다시 보내면 200과 `replayed: true`를 받습니다.

**같은 파일의 관련 테스트(`apps/api/test/payments.test.ts`):**
- 같은 승인 재전송(순차 3번 + 동시 8번): 멱등키 하나, 확정·차감 1번
- 결과 미확인인데 Toss가 승인하지 않은 경우: 조회가 `IN_PROGRESS`면 유지하고, `EXPIRED`면 실패로 정리한 뒤 만료 작업이 예약을 풂
- 조회 결과가 「결제 없음」(`NOT_FOUND_PAYMENT`)이어도 최종 실패로 보지 않고 예약을 유지
- 만료 시각이 지난 주문 12건에 승인과 만료를 동시에 실행: PAID면 차감 1번, EXPIRED면 Toss 미호출·재고 원복
- 첫 승인 DONE·응답 유실 뒤 같은 키 재요청이 401이어도 거절로 보지 않고, 인증 복구 후 조회로 PAID
- 앞쪽 미확인 결제 조회가 계속 예외로 끝나도 뒤쪽 결제가 밀리지 않음

## Toss 확인 범위: 샌드박스와 모의 환경

| 항목 | Toss 샌드박스(실제 테스트 API) | 모의 Toss(통합 테스트) |
| --- | --- | --- |
| 결제창 열기와 테스트 결제 1건(1,000원, 간편결제) | 확인 | 해당 없음 |
| 서버 승인 → 주문 PAID, 재고 1번 차감 | 확인 | 확인 |
| 서버 밖에서 Toss 결제 조회로 상태·주문번호·금액 대조 | 확인 | 해당 없음 |
| 같은 결제 완료 복귀 요청 2번 재전송 시 중복 승인 없음 | 확인 | 확인(승인 재전송 순차 3번 + 동시 8번) |
| 결제창을 닫은 취소: 주문은 결제 대기, 예약 유지, 승인 호출 없음 | 확인(PC 결제창의 SDK 취소 경로) | 해당 없음 |
| 승인 응답 유실 → 조회로 복구 | 미확인 | 확인 |
| 금액 불일치·결제 거절·Toss 500·인증 오류 | 미확인 | 확인 |
| 카드 결제, 주문서형 결제 UI, 모바일 리다이렉트 취소 | 미확인 | 결제창 화면은 미확인. 키 유형 검사(통합 테스트)와 결제 복귀 주소 분류(`apps/web/test/payment-return.test.mjs`)만 확인 |

샌드박스 확인은 2026-12-08에 했습니다. 테스트 키로 결제했고 실제 출금은 없었습니다. 카드 결제는 카드사 보안 프로그램 설치 요구로 중단하고 간편결제로 진행했습니다.

**주의:** 샌드박스 확인은 이 공개판보다 앞선 코드에서 했습니다. 그 뒤 결제 조회 일괄 작업의 수정(앞쪽 실패가 뒤쪽 결제를 막던 문제)이 들어갔고, 이 수정은 모의 Toss 테스트로만 확인했습니다.

직접 샌드박스로 확인하려면 [Toss 개발자센터](https://developers.tosspayments.com)의 테스트 키를 `.env`의 `TOSS_SECRET_KEY`·`TOSS_CLIENT_KEY`에 같은 유형의 짝으로 넣습니다(API 개별 연동 `test_sk_`+`test_ck_` 또는 결제 UI `test_gsk_`+`test_gck_`). 그다음 `docker compose up -d --wait`로 다시 기동합니다. `live_` 키를 넣으면 결제 기능이 꺼집니다. 결제 화면은 로그인 뒤 주문을 만들어야 보이므로 카카오 키도 필요합니다.

## 카카오 로그인 설정(선택)

1. [카카오 개발자 콘솔](https://developers.kakao.com/console/app)에서 카카오 로그인을 켭니다. 리다이렉트 URI `http://localhost:3001/api/v1/auth/kakao/callback`을 등록합니다. `API_PORT`를 바꿨다면 포트도 맞춥니다.
2. REST API 키와 클라이언트 시크릿을 `.env`의 `KAKAO_REST_API_KEY`, `KAKAO_CLIENT_SECRET`에 넣고 다시 기동합니다.
3. 브라우저 주소는 `http://localhost:3000`을 씁니다. 쿠키는 호스트 이름으로 구분되므로 `127.0.0.1`로 열면 로그인이 이어지지 않습니다.

관리자 화면(`/admin/products`, `/admin/orders`)은 로그인한 계정에 관리자 역할을 줘야 열립니다. `node scripts/admin-role.mjs <userId> ADMIN`으로 미리보기를 하고, `--apply`를 붙여 적용합니다. `userId`는 로그인한 브라우저에서 http://localhost:3001/api/v1/me 로 확인합니다. 이 명령은 로컬 Docker의 `commerceops-public` 프로젝트 `db` 컨테이너에만 접근합니다.

## 이전 버전 DB 볼륨을 쓸 때

`db/init`은 빈 볼륨의 첫 기동에만 적용됩니다. 이전 버전으로 만든 볼륨을 계속 쓰면 빠진 파일을 번호 순서대로 적용합니다. 003 이후 파일은 여러 번 실행해도 결과가 같습니다.

```bash
docker compose exec -T db sh -c 'MYSQL_PWD="$MYSQL_PASSWORD" mysql -u"$MYSQL_USER" "$MYSQL_DATABASE"' < db/init/011-shipment-notifications.sql
```

## 주요 설정

`.env`에서 바꿀 수 있는 값은 `compose.yaml`의 `api` 서비스가 넘겨주는 항목뿐입니다. 포트, DB 비밀번호, 외부 서비스 키, `SHIPPING_FEE_KRW`(주문당 고정 배송비, 비우면 0원)가 여기에 해당합니다. 배송비는 주문할 때 주문에 저장되므로, 설정을 바꿔도 이미 만든 주문 금액은 그대로입니다.

API 프로세스는 다음 주기 값도 읽습니다. Compose로 실행하면 넘겨주지 않으므로 기본값이 쓰입니다.

| 환경 변수 | 기본값 | 설명 |
| --- | --- | --- |
| `RESERVATION_EXPIRY_INTERVAL_MS` | 60000 | 미결제 예약 해제 주기. `0`이면 끔 |
| `PAYMENT_RECONCILE_INTERVAL_MS` | 60000 | 결과 미확인 결제 조회 주기. `0`이면 끔 |
| `SHIPMENT_SMS_INTERVAL_MS` | 60000 | 발송 알림 대기 항목 처리 주기. `0`이면 끔 |

api 프로세스는 DB 풀 두 개를 씁니다. 기존 mysql2 풀(연결 5개)과 관리자 상품 목록·상세 조회용 TypeORM 읽기 풀(연결 2개)입니다. 그래서 프로세스당 최대 연결은 7개입니다. 두 풀은 같은 접속 설정(`apps/api/src/database.ts`의 `mysqlConnectionOptions`, TLS 검증 포함)을 쓰고, TypeORM은 스키마 동기화와 마이그레이션을 실행하지 않습니다. 스키마의 원본은 `db/init/*.sql`입니다.

## 폴더

| 경로 | 내용 |
| --- | --- |
| `apps/api` | NestJS API(`src/`), 통합 테스트(`test/`), Jest 계약 테스트(`test-jest/`) |
| `apps/web` | Next.js 화면(`app/`), 단위 테스트(`test/`), Playwright e2e(`e2e/`) |
| `docs/openapi` | 재고 조정 API의 OpenAPI 명세(데코레이터에서 생성) |
| `db/init` | 스키마와 데모 상품 SQL(001~011) |
| `scripts` | smoke 검사, 로컬 관리자 지정 명령 |
| `.github/workflows/catalog.yml` | 빌드·기동·smoke·typecheck·통합 테스트·Jest·Playwright CI |

## 상품 이미지

모든 상품은 기본 이미지(`apps/web/public/products/placeholder.svg`, 코드로 그린 SVG)를 표시합니다. 원본 프로젝트의 상품 사진은 출처를 확인하지 못해 공개판에 넣지 않았습니다.

## 라이선스

라이선스는 아직 정하지 않았습니다.
