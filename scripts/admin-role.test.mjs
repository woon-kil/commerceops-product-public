/**
 * scripts/admin-role.mjs 검증. 격리 DB(compose test 프로필의 tmpfs MySQL)에서만 실행합니다.
 *
 *   docker compose --profile test up -d --wait test-db
 *   node --test scripts/admin-role.test.mjs
 *
 * 개발 DB(db)는 건드리지 않도록 서비스를 test-db로 고정합니다.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = resolve(ROOT, 'scripts/admin-role.mjs');
const SERVICE = 'test-db';
const runId = randomBytes(4).toString('hex');

/** 이 체크아웃에서 띄운 test-db 컨테이너 ID. 같은 라벨의 가짜 컨테이너를 띄워도 검증 헬퍼는 이 컨테이너만 읽습니다. */
const TEST_DB_ID = (() => {
  const ids = spawnSync('docker', ['ps', '-q', '--no-trunc', '--filter', 'label=com.docker.compose.project=commerceops-product',
    '--filter', `label=com.docker.compose.service=${SERVICE}`, '--filter', `label=com.docker.compose.project.working_dir=${ROOT}`],
  { encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
  assert.equal(ids.length, 1, 'run `docker compose --profile test up -d --wait test-db` first');
  return ids[0];
})();

function sql(statements) {
  const result = spawnSync(
    'docker',
    ['exec', '-i', TEST_DB_ID, 'sh', '-c',
      'MYSQL_PWD="$MYSQL_PASSWORD" exec mysql -N -B -u"$MYSQL_USER" "$MYSQL_DATABASE"'],
    { input: statements, encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.split('\n').filter(Boolean).map((line) => line.split('\t'));
}

function run(...args) {
  return runWith({}, ...args);
}

function runWith(extraEnv, ...args) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, COMMERCEOPS_DB_SERVICE: SERVICE, ...extraEnv },
  });
  return { status: result.status, out: result.stdout + result.stderr };
}

/** 이벤트 루프를 막지 않는 실행. 테스트 프로세스 안의 가짜 Docker API가 응답할 수 있어야 할 때 씁니다. */
function runAsync(extraEnv, ...args) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { env: { ...process.env, COMMERCEOPS_DB_SERVICE: SERVICE, ...extraEnv } });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { out += chunk; });
    child.on('close', (status) => resolveRun({ status, out }));
  });
}

/** 카카오 계정처럼 users 행을 직접 만듭니다. subject는 출력 노출 검사용 표식입니다. */
function account(role = 'CUSTOMER') {
  const subject = `role-test-${runId}-${randomBytes(6).toString('hex')}`;
  const [[id]] = sql(`INSERT INTO users (provider, subject, role, last_login_at) VALUES ('kakao', '${subject}', '${role}', UTC_TIMESTAMP(3));
SELECT LAST_INSERT_ID();`);
  return { id, subject };
}

/** users 전체의 id·역할 지문. 다른 계정이 바뀌지 않았는지 비교합니다. */
const usersSnapshot = () => `,${sql('SELECT id, role FROM users ORDER BY id').map((row) => row.join(':')).join(',')},`;
const roleOf = (id) => sql(`SELECT role FROM users WHERE id = ${id}`)[0]?.[0];

let target;
let bystanders;

before(() => {
  target = account('CUSTOMER');
  bystanders = [account('CUSTOMER'), account('ADMIN')];
});

describe('관리자 역할 지정·회수 명령', () => {
  test('미리보기는 대상 userId와 현재·예정 역할을 보여 주고 DB를 바꾸지 않는다', () => {
    const snapshot = usersSnapshot();
    const preview = run(target.id, 'ADMIN');
    assert.equal(preview.status, 0, preview.out);
    assert.match(preview.out, new RegExp(`userId ${target.id} \\(kakao\\) · 현재 역할 CUSTOMER → 예정 역할 ADMIN`));
    assert.match(preview.out, /미리보기입니다. DB를 바꾸지 않았습니다/);
    assert.doesNotMatch(preview.out, new RegExp(target.subject));
    assert.equal(usersSnapshot(), snapshot);
  });

  test('없는 계정과 잘못된 인자는 거절하고 DB를 바꾸지 않는다', () => {
    const snapshot = usersSnapshot();
    const [[maxId]] = sql('SELECT COALESCE(MAX(id), 0) + 1000 FROM users');
    const missing = run(maxId, 'ADMIN', '--apply');
    assert.equal(missing.status, 1);
    assert.match(missing.out, /계정이 없습니다/);
    for (const args of [['0', 'ADMIN'], ['abc', 'ADMIN'], [target.id, 'ROOT', '--apply'], [target.id], [`${target.id} OR 1=1`, 'ADMIN', '--apply']]) {
      assert.equal(run(...args).status, 2, `rejects ${args.join(' ')}`);
    }
    assert.equal(runWith({ COMMERCEOPS_DB_SERVICE: 'api' }, target.id, 'ADMIN', '--apply').status, 2, 'only local Compose DB services are allowed');
    assert.equal(usersSnapshot(), snapshot);
  });

  test('지정은 그 한 계정에만 적용되고, 반복해도 추가 변경이 없다', () => {
    const others = bystanders.map((user) => `${user.id}:${roleOf(user.id)}`);
    const snapshot = usersSnapshot();
    const applied = run(target.id, 'ADMIN', '--apply');
    assert.equal(applied.status, 0, applied.out);
    assert.match(applied.out, /적용했습니다: userId \d+ 역할 CUSTOMER → ADMIN \(1개 계정\)/);
    assert.doesNotMatch(applied.out, new RegExp(target.subject));
    assert.equal(roleOf(target.id), 'ADMIN');
    assert.deepEqual(bystanders.map((user) => `${user.id}:${roleOf(user.id)}`), others);
    assert.equal(usersSnapshot(), snapshot.replace(`,${target.id}:CUSTOMER,`, `,${target.id}:ADMIN,`), 'exactly one row changed');

    const afterFirst = usersSnapshot();
    const again = run(target.id, 'ADMIN', '--apply');
    assert.equal(again.status, 0, again.out);
    assert.match(again.out, /이미 같은 역할입니다. 변경하지 않았습니다/);
    assert.equal(usersSnapshot(), afterFirst);
  });

  test('회수도 그 한 계정에만 적용되고, 반복해도 추가 변경이 없다', () => {
    const snapshot = usersSnapshot();
    const revoked = run(target.id, 'customer', '--apply');
    assert.equal(revoked.status, 0, revoked.out);
    assert.match(revoked.out, /역할 ADMIN → CUSTOMER \(1개 계정\)/);
    assert.equal(usersSnapshot(), snapshot.replace(`,${target.id}:ADMIN,`, `,${target.id}:CUSTOMER,`));

    const afterFirst = usersSnapshot();
    assert.match(run(target.id, 'CUSTOMER', '--apply').out, /이미 같은 역할입니다/);
    assert.equal(usersSnapshot(), afterFirst);
  });
});

describe('대상 Docker 엔진과 Compose 프로젝트 고정', () => {
  let scratch;
  let sshMarker;
  let isolatedConfig;
  let remotePath;

  before(() => {
    scratch = mkdtempSync(join(tmpdir(), 'co-admin-role-'));
    // ssh 엔드포인트에 실제로 접속을 시도하면 이 가짜 ssh가 표식을 남깁니다. 원격 서버에는 연결하지 않습니다.
    sshMarker = join(scratch, 'ssh-called');
    const fakeBin = join(scratch, 'bin');
    spawnSync('mkdir', [fakeBin]);
    writeFileSync(join(fakeBin, 'ssh'), `#!/bin/sh\ntouch ${sshMarker}\nexit 255\n`);
    chmodSync(join(fakeBin, 'ssh'), 0o755);
    remotePath = `${fakeBin}:${process.env.PATH}`;
    // 사용자 Docker 설정을 건드리지 않도록 별도 설정 폴더에 원격 컨텍스트를 만듭니다(만들 때 접속하지 않음).
    isolatedConfig = join(scratch, 'docker-config');
    const create = spawnSync('docker', ['context', 'create', 'co-remote-test', '--docker', 'host=ssh://co-test@203.0.113.10'], {
      encoding: 'utf8', env: { ...process.env, DOCKER_CONFIG: isolatedConfig },
    });
    assert.equal(create.status, 0, create.stderr);
  });

  after(() => rmSync(scratch, { recursive: true, force: true }));

  test('기본 경로는 CLI가 고른 로컬 엔드포인트를 표시하고 이 저장소 프로젝트의 DB를 읽는다', () => {
    const [[expected]] = [spawnSync('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], { encoding: 'utf8' }).stdout.trim().split('\n')];
    const preview = run(target.id, 'ADMIN');
    assert.equal(preview.status, 0, preview.out);
    assert.ok(preview.out.includes(`, ${expected},`) || preview.out.includes(`(${expected},`), `shows the endpoint actually used: ${expected}`);
    assert.match(preview.out, new RegExp(`Compose 프로젝트 commerceops-product \\(compose.yaml\\) · 서비스 ${SERVICE}`));
    assert.match(preview.out, new RegExp(`userId ${target.id} \\(kakao\\)`));
  });

  test('COMPOSE_FILE·COMPOSE_PROJECT_NAME을 다른 값으로 지정해도 이 저장소의 compose.yaml과 프로젝트를 쓴다', () => {
    const fixture = join(scratch, 'fixture-compose.yaml');
    writeFileSync(fixture, `name: co-fixture\nservices:\n  ${SERVICE}:\n    image: busybox\n  fixture:\n    image: busybox\n`);
    // 고정하지 않았다면 co-fixture/다른 프로젝트에는 실행 중인 컨테이너가 없어 실패합니다.
    for (const env of [{ COMPOSE_FILE: fixture }, { COMPOSE_PROJECT_NAME: 'co-other-project' }, { COMPOSE_FILE: fixture, COMPOSE_PROJECT_NAME: 'co-other-project' }]) {
      const snapshot = usersSnapshot();
      const preview = runWith(env, target.id, 'ADMIN');
      assert.equal(preview.status, 0, `${JSON.stringify(env)}: ${preview.out}`);
      assert.match(preview.out, /Compose 프로젝트 commerceops-product \(compose.yaml\)/);
      assert.match(preview.out, new RegExp(`userId ${target.id} \\(kakao\\) · 현재 역할 ${roleOf(target.id)}`));
      assert.equal(usersSnapshot(), snapshot);
    }
  });

  test('확인한 엔드포인트로 이후 모든 docker 호출을 고정하고 DOCKER_CONTEXT·COMPOSE_* 설정은 넘기지 않는다', () => {
    // 실제 docker를 그대로 실행하면서 호출마다 받은 환경과 인자를 기록하는 셈입니다.
    const realDocker = spawnSync('sh', ['-c', 'command -v docker'], { encoding: 'utf8' }).stdout.trim();
    const shimBin = join(scratch, 'shim-bin');
    const log = join(scratch, 'docker-calls.log');
    spawnSync('mkdir', ['-p', shimBin]);
    writeFileSync(join(shimBin, 'docker'),
      `#!/bin/sh\nprintf '%s|%s|%s|%s|%s\\n' "$DOCKER_HOST" "$DOCKER_CONTEXT" "$COMPOSE_FILE" "$COMPOSE_PROJECT_NAME" "$*" >> ${log}\nexec ${realDocker} "$@"\n`);
    chmodSync(join(shimBin, 'docker'), 0o755);
    const activeContext = spawnSync('docker', ['context', 'show'], { encoding: 'utf8' }).stdout.trim();
    const fixture = join(scratch, 'fixture-compose.yaml');

    for (const env of [{}, { DOCKER_CONTEXT: activeContext, COMPOSE_FILE: fixture, COMPOSE_PROJECT_NAME: 'co-other-project' }]) {
      rmSync(log, { force: true });
      const preview = runWith({ ...env, PATH: `${shimBin}:${process.env.PATH}` }, target.id, 'ADMIN');
      assert.equal(preview.status, 0, preview.out);
      const calls = readFileSync(log, 'utf8').trim().split('\n').map((line) => line.split('|'));
      const [inspect, ...rest] = calls;
      assert.match(inspect[4], /^context inspect /, 'the endpoint is read first');
      const endpoint = spawnSync('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], { encoding: 'utf8', env: { ...process.env, ...env } }).stdout.trim();
      assert.ok(preview.out.includes(endpoint), `preview shows ${endpoint}`);
      assert.ok(rest.some(([, , , , args]) => args.startsWith('info ')), 'engine checked');
      assert.ok(rest.some(([, , , , args]) => args.startsWith('ps ')), 'containers listed before any SQL');
      assert.ok(rest.some(([, , , , args]) => args.startsWith(`exec -i ${TEST_DB_ID} `)), 'DB read through the verified container ID');
      assert.ok(rest.every(([, , , , args]) => !args.startsWith('compose ') && !(args.startsWith('exec ') && !args.startsWith(`exec -i ${TEST_DB_ID} `))), 'no other container or compose exec');
      assert.match(preview.out, new RegExp(`컨테이너 ${TEST_DB_ID.slice(0, 12)}`));
      for (const [host, context, file, project, args] of rest) {
        assert.equal(host, endpoint, `${args}: same endpoint as checked`);
        assert.deepEqual([context, file, project], ['', '', ''], `${args}: no DOCKER_CONTEXT/COMPOSE_* passed`);
      }
    }

    // 적용도 미리보기와 같은 확인 컨테이너 ID로만 SQL을 보냅니다.
    const fresh = account('CUSTOMER');
    rmSync(log, { force: true });
    const applied = runWith({ PATH: `${shimBin}:${process.env.PATH}` }, fresh.id, 'ADMIN', '--apply');
    assert.equal(applied.status, 0, applied.out);
    const execs = readFileSync(log, 'utf8').trim().split('\n').map((line) => line.split('|')[4]).filter((args) => args.startsWith('exec '));
    assert.equal(execs.length, 2, 'preview read and apply');
    assert.ok(execs.every((args) => args.startsWith(`exec -i ${TEST_DB_ID} `)), execs.join('\n'));
    assert.equal(roleOf(fresh.id), 'ADMIN');
  });

  test('원격이거나 로컬인지 확인할 수 없는 엔드포인트는 DB 접근 전에 거절하고 접속을 시도하지 않는다', () => {
    const cases = [
      ['DOCKER_HOST tcp', { DOCKER_HOST: 'tcp://198.51.100.10:2376' }],
      ['DOCKER_HOST ssh', { DOCKER_HOST: 'ssh://co-test@203.0.113.10' }],
      ['DOCKER_HOST 없는 소켓', { DOCKER_HOST: `unix://${join(scratch, 'missing.sock')}` }],
      ['DOCKER_CONTEXT 원격', { DOCKER_CONFIG: isolatedConfig, DOCKER_CONTEXT: 'co-remote-test' }],
      ['DOCKER_HOST 원격 + DOCKER_CONTEXT 로컬(default)', { DOCKER_HOST: 'ssh://co-test@203.0.113.10', DOCKER_CONTEXT: 'default' }],
    ];
    const activeRemote = join(scratch, 'docker-config-active');
    spawnSync('cp', ['-R', isolatedConfig, activeRemote]);
    assert.equal(spawnSync('docker', ['context', 'use', 'co-remote-test'], { env: { ...process.env, DOCKER_CONFIG: activeRemote } }).status, 0);
    cases.push(['활성 컨텍스트 원격', { DOCKER_CONFIG: activeRemote }]);

    for (const [name, env] of cases) {
      const snapshot = usersSnapshot();
      const started = Date.now();
      const result = runWith({ ...env, PATH: remotePath }, target.id, 'ADMIN', '--apply');
      assert.equal(result.status, 3, `${name}: ${result.out}`);
      assert.match(result.out, /대상 확인 실패: .* DB에 접근하지 않았습니다/, name);
      assert.doesNotMatch(result.out, /대상: userId/, `${name}: no DB read`);
      assert.ok(Date.now() - started < 10000, `${name}: no network wait`);
      assert.equal(existsSync(sshMarker), false, `${name}: ssh was never invoked`);
      assert.equal(usersSnapshot(), snapshot, `${name}: DB unchanged`);
    }
  });

  test('임의 경로의 소켓은 Docker Desktop이라고 응답해도 엔진에 접속하기 전에 거절한다', async () => {
    // 테스트 안의 가짜 Docker API. 다른 컴퓨터의 Docker Desktop을 이 경로로 전달한 경우처럼 응답합니다.
    const socket = join(scratch, 'forwarded.sock');
    let requests = 0;
    const server = createServer((request, response) => {
      requests += 1;
      response.setHeader('Api-Version', '1.47');
      response.setHeader('Content-Type', 'application/json');
      if (request.url?.endsWith('/_ping')) return response.end('OK');
      if (request.url?.endsWith('/info')) return response.end(JSON.stringify({ Name: 'docker-desktop', OperatingSystem: 'Docker Desktop', ServerVersion: '29.0.0' }));
      response.statusCode = 404;
      response.end('{}');
    });
    await new Promise((ready) => server.listen(socket, ready));
    // 실제 로컬 엔진 소켓을 가리키는 임의 경로의 링크도 표준 경로가 아니므로 거절합니다.
    const realSocket = spawnSync('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], { encoding: 'utf8' }).stdout.trim().replace(/^unix:\/\//, '');
    const link = join(scratch, 'link-to-local.sock');
    symlinkSync(realSocket, link);
    // HOME만 바꿔 임의 폴더의 .docker/run/docker.sock을 표준 경로처럼 보이게 해도 거절합니다.
    const fakeHome = join(scratch, 'fake-home');
    mkdirSync(join(fakeHome, '.docker/run'), { recursive: true });
    const homeSocket = join(fakeHome, '.docker/run/docker.sock');
    const homeServer = createServer(server.listeners('request')[0]);
    await new Promise((ready) => homeServer.listen(homeSocket, ready));
    try {
      for (const [path, extraEnv] of [[socket, {}], [link, {}], [homeSocket, { HOME: fakeHome }]]) {
        const snapshot = usersSnapshot();
        const result = await runAsync({ DOCKER_HOST: `unix://${path}`, PATH: remotePath, ...extraEnv }, target.id, 'ADMIN', '--apply');
        assert.equal(result.status, 3, result.out);
        assert.match(result.out, /대상 확인 실패: 지원하는 표준 로컬 소켓이 아닙니다/);
        assert.doesNotMatch(result.out, /대상: userId/);
        assert.equal(usersSnapshot(), snapshot);
      }
      assert.equal(requests, 0, 'the forwarded sockets were never contacted');
    } finally {
      server.close();
      homeServer.close();
    }
  });

  test('표준 소켓이어도 지원 엔진으로 확인되지 않으면 거절한다', () => {
    // docker info 응답만 다른 컴퓨터의 Linux 엔진처럼 바꾸고 나머지 호출은 실제 docker로 넘기는 셈입니다.
    const realDocker = spawnSync('sh', ['-c', 'command -v docker'], { encoding: 'utf8' }).stdout.trim();
    const shimBin = join(scratch, 'info-shim-bin');
    mkdirSync(shimBin, { recursive: true });
    writeFileSync(join(shimBin, 'docker'),
      `#!/bin/sh\nif [ "$1" = info ]; then printf 'co-remote-engine\\tUbuntu 24.04 LTS\\n'; exit 0; fi\nexec ${realDocker} "$@"\n`);
    chmodSync(join(shimBin, 'docker'), 0o755);
    const snapshot = usersSnapshot();
    const result = runWith({ PATH: `${shimBin}:${process.env.PATH}` }, target.id, 'ADMIN', '--apply');
    assert.equal(result.status, 3, result.out);
    assert.match(result.out, /지원하는 로컬 엔진이 아닙니다\(엔진 co-remote-engine, Ubuntu 24.04 LTS\)/);
    assert.equal(usersSnapshot(), snapshot);
  });
});

describe('대상 컨테이너 출처 확인', () => {
  let scratch;

  before(() => { scratch = mkdtempSync(join(tmpdir(), 'co-admin-role-origin-')); });
  after(() => rmSync(scratch, { recursive: true, force: true }));

  test('다른 체크아웃에서 실행한 같은 프로젝트·서비스 이름의 컨테이너만 있으면 SQL 실행 전에 거절한다', () => {
    // 이 명령의 새 클론을 만듭니다. 그 클론 입장에서 실행 중인 test-db는 다른 체크아웃(이 저장소)이 띄운 컨테이너입니다.
    const clone = join(scratch, 'new-clone');
    mkdirSync(join(clone, 'scripts'), { recursive: true });
    copyFileSync(SCRIPT, join(clone, 'scripts/admin-role.mjs'));
    copyFileSync(resolve(ROOT, 'compose.yaml'), join(clone, 'compose.yaml'));
    for (const args of [[target.id, 'ADMIN'], [target.id, 'ADMIN', '--apply']]) {
      const snapshot = usersSnapshot();
      const result = spawnSync(process.execPath, [join(clone, 'scripts/admin-role.mjs'), ...args], {
        encoding: 'utf8', env: { ...process.env, COMMERCEOPS_DB_SERVICE: SERVICE },
      });
      const out = result.stdout + result.stderr;
      assert.equal(result.status, 3, out);
      assert.match(out, new RegExp(`다른 출처 컨테이너가 실행 중입니다\\(${TEST_DB_ID.slice(0, 12)} ${ROOT}\\)`));
      assert.doesNotMatch(out, /대상: userId/, 'no SQL ran');
      assert.equal(usersSnapshot(), snapshot);
    }
  });

  test('이 체크아웃의 컨테이너와 다른 출처의 같은 이름 컨테이너가 함께 실행 중이면 어느 쪽에도 SQL을 보내지 않는다', () => {
    const image = spawnSync('docker', ['inspect', '--format', '{{.Config.Image}}', TEST_DB_ID], { encoding: 'utf8' }).stdout.trim();
    const variants = [
      ['다른 클론 작업 디렉터리', join(scratch, 'old-clone'), join(scratch, 'old-clone/compose.yaml')],
      ['같은 작업 디렉터리·다른 설정 파일', ROOT, `${ROOT}/compose.yaml,${ROOT}/compose.override.yaml`],
    ];
    for (const [name, workingDir, configFiles] of variants) {
      const started = spawnSync('docker', ['run', '-d', '--rm', '--entrypoint', 'sleep',
        '--label', 'com.docker.compose.project=commerceops-product', '--label', `com.docker.compose.service=${SERVICE}`,
        '--label', `com.docker.compose.project.working_dir=${workingDir}`, '--label', `com.docker.compose.project.config_files=${configFiles}`,
        '--label', 'com.docker.compose.oneoff=False', image, '300'], { encoding: 'utf8' });
      assert.equal(started.status, 0, started.stderr);
      const foreign = started.stdout.trim();
      try {
        const snapshot = usersSnapshot();
        const result = run(target.id, 'ADMIN', '--apply');
        assert.equal(result.status, 3, `${name}: ${result.out}`);
        assert.match(result.out, new RegExp(`다른 출처 컨테이너가 실행 중입니다\\(${foreign.slice(0, 12)} `), name);
        assert.doesNotMatch(result.out, /대상: userId/, `${name}: no SQL ran`);
        assert.equal(usersSnapshot(), snapshot, `${name}: DB unchanged`);
        const execs = spawnSync('docker', ['inspect', '--format', '{{len .ExecIDs}}', foreign], { encoding: 'utf8' }).stdout.trim();
        assert.equal(execs, '0', `${name}: nothing executed in the other container`);
      } finally {
        spawnSync('docker', ['rm', '-f', foreign]);
      }
    }
    // 다른 출처 컨테이너가 사라지면 다시 이 체크아웃의 컨테이너로 진행합니다.
    assert.equal(run(target.id, 'ADMIN').status, 0);
  });
});
