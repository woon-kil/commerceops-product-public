#!/usr/bin/env node
/**
 * 로컬 Compose 개발 DB에서 카카오로 로그인한 계정 한 개의 역할을 관리자로 지정하거나 회수합니다.
 *
 *   node scripts/admin-role.mjs <userId> <ADMIN|CUSTOMER>          미리보기(DB를 바꾸지 않음)
 *   node scripts/admin-role.mjs <userId> <ADMIN|CUSTOMER> --apply  그 한 계정에만 적용
 *
 * userId는 로그인한 브라우저에서 http://localhost:3001/api/v1/me 가 돌려주는 내부 번호입니다.
 * DB 접속은 `docker exec`로 컨테이너 안의 mysql을 쓰며, 비밀번호는 컨테이너 환경 변수에서만 읽습니다.
 * Docker 엔드포인트는 CLI가 고른 값(DOCKER_HOST > DOCKER_CONTEXT > 활성 컨텍스트)이 표준 로컬 소켓이고 지원 엔진일 때만
 * 그 값으로 고정해 씁니다. 대상 컨테이너는 Compose 라벨(프로젝트 commerceops-product·서비스·작업 디렉터리·설정 파일)이
 * 이 체크아웃과 일치하는 실행 중 컨테이너가 정확히 하나일 때만 그 ID로 미리보기·적용합니다.
 * 원격이거나 확인할 수 없거나 다른 체크아웃의 컨테이너가 있으면 DB에 접근하기 전에 exit 3으로 멈춥니다.
 * 카카오 회원번호(subject)는 조회하지도 출력하지도 않습니다.
 * COMMERCEOPS_DB_SERVICE는 테스트용으로 test-db(격리 tmpfs MySQL)만 추가로 허용합니다.
 */
import { spawnSync } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { hostname, userInfo } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ROLES = ['ADMIN', 'CUSTOMER'];
const SERVICES = ['db', 'test-db'];
const COMPOSE_FILE = resolve(ROOT, 'compose.yaml');
const COMPOSE_PROJECT = 'commerceops-product';
// 지원하는 표준 로컬 소켓. 엔드포인트 경로와 그 실제 경로가 모두 이 목록에 있어야 합니다.
// 홈 디렉터리는 HOME 환경 변수가 아니라 OS 계정 정보에서 읽습니다(HOME만 바꿔 임의 경로를 표준 경로로 만들 수 없게).
const LOCAL_SOCKETS = {
  darwin: [resolve(userInfo().homedir, '.docker/run/docker.sock'), '/var/run/docker.sock'], // Docker Desktop
  linux: ['/var/run/docker.sock', '/run/docker.sock'], // 이 호스트의 Docker Engine
}[process.platform] ?? [];
const USAGE = '사용법: node scripts/admin-role.mjs <userId> <ADMIN|CUSTOMER> [--apply]';

function fail(message, code = 1) {
  console.error(message);
  process.exit(code);
}

function parseArgs(argv) {
  const apply = argv.includes('--apply');
  const rest = argv.filter((arg) => arg !== '--apply');
  if (rest.length !== 2) fail(USAGE, 2);
  const [rawId, rawRole] = rest;
  if (!/^[1-9][0-9]{0,18}$/.test(rawId)) fail(`userId는 1 이상의 정수여야 합니다. ${USAGE}`, 2);
  const role = rawRole.toUpperCase();
  if (!ROLES.includes(role)) fail(`역할은 ADMIN 또는 CUSTOMER여야 합니다. ${USAGE}`, 2);
  return { userId: rawId, role, apply };
}

const refuse = (message) => fail(`대상 확인 실패: ${message} DB에 접근하지 않았습니다.`, 3);

/**
 * CLI가 실제로 쓸 엔드포인트를 읽고(엔진에 접속하지 않음) 로컬 엔진인지 확인합니다.
 * 통과하면 이후 모든 docker 호출이 같은 엔드포인트만 쓰도록 DOCKER_HOST로 고정한 환경을 돌려줍니다.
 */
function localDockerTarget() {
  const inspected = spawnSync('docker', ['context', 'inspect', '--format', '{{.Name}}\t{{.Endpoints.docker.Host}}'], { encoding: 'utf8' });
  if (inspected.error || inspected.status !== 0) refuse('Docker 컨텍스트를 확인하지 못했습니다.');
  const [context, endpoint] = inspected.stdout.trim().split('\t');
  const socket = /^unix:\/\/(\/.+)$/.exec(endpoint ?? '')?.[1];
  if (!socket) refuse(`로컬 소켓이 아닌 Docker 엔드포인트입니다(컨텍스트 ${context}, ${endpoint}).`);
  let real = '';
  try { real = statSync(socket).isSocket() ? realpathSync(socket) : ''; } catch { /* 없는 경로 */ }
  if (!real) refuse(`Docker 소켓이 이 컴퓨터에 없습니다(${endpoint}).`);
  // 엔진에 접속하기 전에 경로를 확인합니다. 임의 경로로 전달된 소켓은 엔진 응답과 관계없이 거절합니다.
  if (!LOCAL_SOCKETS.includes(resolve(socket)) || !LOCAL_SOCKETS.map(realOrSelf).includes(real)) {
    refuse(`지원하는 표준 로컬 소켓이 아닙니다(${endpoint}). 지원: ${LOCAL_SOCKETS.join(', ') || '없음'}.`);
  }

  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('COMPOSE_') && key !== 'DOCKER_CONTEXT'));
  env.DOCKER_HOST = endpoint;
  const info = spawnSync('docker', ['info', '--format', '{{.Name}}\t{{.OperatingSystem}}'], { encoding: 'utf8', env });
  if (info.error || info.status !== 0) refuse(`Docker 엔진에 연결하지 못했습니다(${endpoint}).`);
  const [engineName, os] = info.stdout.trim().split('\t');
  // 지원 엔진: macOS의 Docker Desktop, 또는 이 컴퓨터 자신이 실행하는 Linux Docker Engine(엔진 이름 = 호스트 이름).
  const supported = process.platform === 'darwin'
    ? os === 'Docker Desktop'
    : process.platform === 'linux' && os !== 'Docker Desktop' && engineName === hostname();
  if (!supported) refuse(`지원하는 로컬 엔진이 아닙니다(엔진 ${engineName}, ${os}).`);
  return { env, label: `${context} (${endpoint}, ${os})` };
}

function realOrSelf(path) {
  try { return realpathSync(path); } catch { return path; }
}

/**
 * 프로젝트·서비스 라벨이 같은 실행 중 컨테이너를 모두 찾아 출처(작업 디렉터리·설정 파일)가 이 체크아웃인지 확인합니다.
 * 다른 체크아웃에서 띄운 컨테이너가 하나라도 있거나 일치하는 컨테이너가 정확히 하나가 아니면 거절합니다.
 */
function verifiedContainer(service) {
  const listed = spawnSync('docker', ['ps', '--no-trunc',
    '--filter', `label=com.docker.compose.project=${COMPOSE_PROJECT}`, '--filter', `label=com.docker.compose.service=${service}`,
    '--format', '{{.ID}}\t{{.Label "com.docker.compose.project.working_dir"}}\t{{.Label "com.docker.compose.project.config_files"}}\t{{.Label "com.docker.compose.oneoff"}}'],
  { encoding: 'utf8', env: target.env });
  if (listed.error || listed.status !== 0) refuse('실행 중인 컨테이너 목록을 읽지 못했습니다.');
  const containers = listed.stdout.split('\n').filter(Boolean).map((line) => line.split('\t'));
  const here = realOrSelf(ROOT);
  const ours = ([, workingDir, configFiles, oneoff]) =>
    realOrSelf(workingDir) === here && !configFiles.includes(',') && realOrSelf(configFiles) === realOrSelf(COMPOSE_FILE) && oneoff === 'False';
  const foreign = containers.filter((container) => !ours(container));
  if (foreign.length) {
    refuse(`프로젝트 ${COMPOSE_PROJECT}·서비스 ${service} 이름의 다른 출처 컨테이너가 실행 중입니다(${foreign.map(([id, dir]) => `${id.slice(0, 12)} ${dir || '작업 디렉터리 없음'}`).join(', ')}). 이 체크아웃의 컨테이너인지 확인할 수 없습니다.`);
  }
  if (containers.length !== 1) {
    refuse(`이 체크아웃의 ${service} 컨테이너가 ${containers.length ? `${containers.length}개입니다` : '실행 중이 아닙니다'}. \`docker compose ps ${service}\`로 확인해 주세요.`);
  }
  return containers[0][0];
}

/** 확인한 컨테이너 안의 mysql에 SQL을 보내고 탭 구분 행을 돌려줍니다. 값은 모두 검증된 정수·열거값만 SQL에 넣습니다. */
function sql(statements) {
  const result = spawnSync(
    'docker',
    ['exec', '-i', containerId, 'sh', '-c',
      'MYSQL_PWD="$MYSQL_PASSWORD" exec mysql -N -B -u"$MYSQL_USER" "$MYSQL_DATABASE"'],
    { input: statements, encoding: 'utf8', env: target.env },
  );
  if (result.error || result.status !== 0) {
    fail(`DB에 연결하지 못했습니다(서비스 ${service}, 컨테이너 ${containerId.slice(0, 12)}).`);
  }
  return result.stdout.split('\n').filter(Boolean).map((line) => line.split('\t'));
}

const service = process.env.COMMERCEOPS_DB_SERVICE ?? 'db';
if (!SERVICES.includes(service)) fail(`지원하는 DB 서비스는 로컬 Compose의 ${SERVICES.join(', ')}뿐입니다.`, 2);
const { userId, role, apply } = parseArgs(process.argv.slice(2));
const target = localDockerTarget();
const containerId = verifiedContainer(service);
console.log(`Docker 엔진: ${target.label} · Compose 프로젝트 ${COMPOSE_PROJECT} (compose.yaml) · 서비스 ${service} · 컨테이너 ${containerId.slice(0, 12)}`);

const [current] = sql(`START TRANSACTION READ ONLY;
SELECT id, provider, role FROM users WHERE id = ${userId};
COMMIT;`);
if (!current) fail(`userId ${userId} 계정이 없습니다. 변경하지 않았습니다.`);
const [, provider, before] = current;
console.log(`대상: userId ${userId} (${provider}) · 현재 역할 ${before} → 예정 역할 ${role}`);

if (before === role) {
  console.log('이미 같은 역할입니다. 변경하지 않았습니다.');
  process.exit(0);
}
if (!apply) {
  console.log('미리보기입니다. DB를 바꾸지 않았습니다. 적용하려면 같은 명령 끝에 --apply를 붙입니다.');
  process.exit(0);
}

// 미리본 역할 그대로일 때만 그 한 행을 바꿉니다. 그 사이 바뀌었으면 0행이 되어 적용하지 않습니다.
const rows = sql(`START TRANSACTION;
UPDATE users SET role = '${role}' WHERE id = ${userId} AND role = '${before}';
SELECT ROW_COUNT();
SELECT role FROM users WHERE id = ${userId};
COMMIT;`);
const changed = Number(rows[0]?.[0]);
const after = rows[1]?.[0];
if (changed !== 1 || after !== role) {
  fail(`적용하지 않았습니다. 미리보기 이후 역할이 바뀌었습니다(현재 ${after ?? '알 수 없음'}). 다시 미리본 뒤 실행해 주세요.`);
}
console.log(`적용했습니다: userId ${userId} 역할 ${before} → ${after} (1개 계정).`);
console.log(role === 'ADMIN'
  ? '같은 브라우저에서 http://localhost:3000/admin/products 를 열 수 있습니다.'
  : '기존 세션도 다음 관리자 요청부터 403으로 거절됩니다.');
