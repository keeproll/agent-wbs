// W3 Runner 설치기 시험(설계 docs/ops/install-and-tls-design.md 2.3·4.1~4.5·6.1, 8장 T-9·T-10·T-13).
// sudo 없이 돈다: 임시 prefix·임시 HOME + 가짜 systemctl·docker(agent-wbs/scripts/test/fixtures/fake-bin) + 시험 모드(AWBS_TEST_*).
// 실제 사용자 systemd·~/.agentwbs·운영 서버·awbs-runner 사용자 서비스는 쓰지 않는다. 유료 호출 없음.
// runtime은 진짜 node 공식 배포본(nodejs.org, sha256 고정)과 pnpm 12.16.1 묶음을 한 번 받아 임시 캐시에 둔다(이후 오프라인 경로로 설치).
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readFile, rm, stat, writeFile, readlink } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const runnerRoot = fileURLToPath(new URL('../../', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const fakeBin = join(repoRoot, 'agent-wbs/scripts/test/fixtures/fake-bin');
const makeCerts = join(repoRoot, 'agent-wbs/scripts/test/fixtures/make-test-certs.sh');
const me = userInfo().username;
const NODE_DIST = 'node-v26.13.0-linux-x64';
const cache = process.env.AWBS_TEST_NODE_CACHE ?? join(tmpdir(), 'awbs-w3-node-cache');

let root = '';
let repo = '';
let certs = '';
let server: Server;
let port = 0;
const health: string[] = [];

interface Run { code: number; out: string }
function sh(cmd: string, args: string[], env: Record<string, string>, opts: { cwd?: string; input?: string | undefined } = {}): Promise<Run> {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { env, cwd: opts.cwd, maxBuffer: 32 * 1024 * 1024, timeout: 280_000 }, (error, stdout, stderr) => {
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, out: `${stdout}${stderr}` });
    });
    if (opts.input !== undefined) child.stdin?.end(opts.input);
  });
}
const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).toString().trim();
const commit = (dir: string, msg: string) => { git(dir, 'add', '-A'); git(dir, 'commit', '-qm', msg); return git(dir, 'rev-parse', '--short', 'HEAD'); };
const mode = async (p: string) => ((await stat(p)).mode & 0o777).toString(8);

interface Ctx { name: string; state: string; home: string; prefix: string; P: string }
async function ctx(name: string): Promise<Ctx> {
  const state = join(root, 'state', name);
  const home = join(root, 'home', name);
  await mkdir(join(state, 'systemd'), { recursive: true });
  await mkdir(home, { recursive: true });
  const prefix = join(root, `p-${name}`);
  return { name, state, home, prefix, P: join(prefix, 'agent-runner') };
}
function env(c: Ctx, extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: `${fakeBin}:/usr/local/bin:/usr/bin:/bin`,
    HOME: c.home,
    LANG: 'C.UTF-8',
    FAKE_STATE: c.state,
    AWBS_TEST_OWNER: me,
    AWBS_TEST_SYSTEMD_DIR: join(c.state, 'systemd'),
    AWBS_TEST_RUNNER_HOME: c.home,
    AWBS_TEST_BIN: fakeBin,
    AWBS_SERVER_BIN: join(root, 'fake-server/agent-wbs'),
    RUNNER_TOKEN_FILE: join(c.P, 'etc/secrets/runner-token'),
    AWBS_TEST_AGENT_CHECK: join(root, 'fake-agent-check.sh'),
    ...extra,
  };
}
const offline = [`--node-tarball=${join(cache, `${NODE_DIST}.tar.xz`)}`, `--node-shasums=${join(cache, 'SHASUMS256.txt')}`, `--pnpm-tarball=${join(cache, 'pnpm-12.16.1.tgz')}`];
function install(c: Ctx, args: string[] = [], extra: Record<string, string> = {}, dir = repo): Promise<Run> {
  return sh('bash', [join(dir, 'install.sh'), '--only=runner', `--prefix=${c.prefix}`, `--ca-file=${join(certs, 'ca.crt')}`, `--web-port=${String(port)}`, ...offline, ...args], env(c, extra));
}
function runnerCmd(c: Ctx, args: string[], extra: Record<string, string> = {}, input?: string): Promise<Run> {
  return sh(join(c.P, 'bin/agent-wbs-runner'), args, env(c, extra), { input });
}
/** 서비스 파일과 같은 환경(ExecStartPre)으로 preflight. runner.env 값은 node --env-file처럼 KEY=VALUE로 읽어 넣는다. */
async function preflight(c: Ctx, extra: Record<string, string> = {}): Promise<Run> {
  const RT = join(c.P, 'runtime/current/bin');
  const cred = join(c.state, 'cred');
  await mkdir(cred, { recursive: true });
  if (!existsSync(join(cred, 'runner-token'))) { await writeFile(join(cred, 'runner-token'), `${'t'.repeat(40)}\n`); await chmod(join(cred, 'runner-token'), 0o400); }
  const fromFile = Object.fromEntries(readFileSync(join(c.P, 'etc/runner.env'), 'utf8').split('\n').filter(l => /^[A-Z][A-Z0-9_]*=/.test(l)).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  return sh(join(c.P, 'bin/agent-wbs-runner'), ['preflight'], {
    PATH: `${RT}:${fakeBin}:/usr/local/bin:/usr/bin:/bin`, HOME: c.home, LANG: 'C.UTF-8', FAKE_STATE: c.state,
    XDG_RUNTIME_DIR: `/run/user/${String(process.getuid?.())}`, NODE_ENV: 'production', AWBS_AGENT_USER: 'awbs-agent',
    INVOCATION_ID: '0123456789abcdef', CREDENTIALS_DIRECTORY: cred, ...fromFile, ...extra,
  }, { cwd: join(c.P, 'current') });
}

async function fetchOnce(url: string, out: string): Promise<void> {
  if (existsSync(out)) return;
  execFileSync('curl', ['-fsSL', '--proto', '=https', '-o', `${out}.part`, url]);
  execFileSync('mv', [`${out}.part`, out]);
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'awbs-w3-inst-'));
  await mkdir(cache, { recursive: true });
  await fetchOnce(`https://nodejs.org/dist/v26.13.0/SHASUMS256.txt`, join(cache, 'SHASUMS256.txt'));
  await fetchOnce(`https://nodejs.org/dist/v26.13.0/${NODE_DIST}.tar.xz`, join(cache, `${NODE_DIST}.tar.xz`));
  await fetchOnce('https://registry.npmjs.org/pnpm/-/pnpm-12.16.1.tgz', join(cache, 'pnpm-12.16.1.tgz'));
  // 시험 저장소: 지금 작업 트리의 install.sh·agent-runner(의존성·시험 폴더 제외)만 복사해 커밋한다.
  repo = join(root, 'repo');
  await mkdir(repo, { recursive: true });
  await cp(join(repoRoot, 'install.sh'), join(repo, 'install.sh'));
  await cp(join(repoRoot, '.gitignore'), join(repo, '.gitignore'));
  await cp(runnerRoot, join(repo, 'agent-runner'), { recursive: true, filter: (src) => !/\/(node_modules|test-results|coverage|\.env)(\/|$)/.test(src.slice(runnerRoot.length - 1)) });
  git(repo, 'init', '-q'); commit(repo, 'base');
  certs = join(root, 'certs');
  execFileSync('bash', [makeCerts], { env: { ...process.env, OUT: certs } });
  // 가짜 서버 관리 명령(agent-wbs runner-token / revoke-runner). 폐기 순간의 토큰 파일 내용을 남겨 「새 것 먼저」를 확인한다.
  await mkdir(join(root, 'fake-server'), { recursive: true });
  await writeFile(join(root, 'fake-server/agent-wbs'), [
    '#!/usr/bin/env bash', 's="${FAKE_STATE:?}"', 'echo "server $1" >> "$s/calls"',
    'case "$1" in',
    '  runner-token) [[ -e "$s/issue-fail" ]] && exit 1; [[ -r "$3" ]] || exit 1; cat "$s/token-out" ;;',
    '  revoke-runner) cp "$RUNNER_TOKEN_FILE" "$s/token-at-revoke"; { cat; echo; } >> "$s/revoked"; [[ -e "$s/revoke-fail" ]] && exit 1; exit 0 ;;',
    '  compose) [[ " $* " == *" psql "* ]] || exit 2; q="${*: -1}"; printf "%s\\n" "$q" >> "$s/queries"',
    '    if [[ "$q" == *to_char* ]]; then echo "2026-11-28T00:00:00.000000+00"; elif [[ -e "$s/hb-runner" && "$q" == *"runner_id=\'$(cat "$s/hb-runner")\'"* ]]; then cat "$s/hb-count" 2>/dev/null || echo 0; else echo 0; fi ;;',
    '  *) exit 2 ;;', 'esac', ''].join('\n'));
  await chmod(join(root, 'fake-server/agent-wbs'), 0o755);
  // 가짜 Agent 계정 전체 점검(check-agent-user.sh와 같은 출력 형식). FAKE_AGENT_CHECK=warn|fail 로 결과를 바꾼다. 부른 계정의 HOME도 남긴다.
  await writeFile(join(root, 'fake-agent-check.sh'), [
    '#!/usr/bin/env bash', 'echo "PASS  Agent 계정 awbs-agent 있음"', 'echo "PASS  sudo 허용 목록이 기대와 같음"',
    'case "${FAKE_AGENT_CHECK:-pass}" in',
    '  warn) echo "WARN  docker 그룹 확인은 건너뜀"; echo; echo "결과: FAIL 0개"; exit 0 ;;',
    '  fail) echo "FAIL  Agent 계정에 추가 그룹이 있음: shadow"; echo; echo "결과: FAIL 1개"; exit 1 ;;',
    '  *) echo; echo "결과: FAIL 0개"; exit 0 ;;', 'esac', ''].join('\n'));
  await chmod(join(root, 'fake-agent-check.sh'), 0o755);
  // 가짜 서버의 /health(시험 인증서 web.crt). curl --cacert <시험 CA>로만 붙는다.
  server = createServer({ key: readFileSync(join(certs, 'web.key')), cert: readFileSync(join(certs, 'web.crt')) }, (req, res) => { health.push(req.url ?? ''); res.end('ok'); });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  port = (server.address() as { port: number }).port;
}, 600_000);
afterAll(async () => { server?.close(); if (root) await rm(root, { recursive: true, force: true }); });

describe('T-10 runtime: 공식 배포본 sha256·pnpm 고정·서비스 PATH', () => {
  test('sha256 불일치(SHASUMS256.txt 조작)·고정값 불일치·pnpm 무결성 불일치는 설치 전에 거부하고 아무것도 만들지 않는다', async () => {
    const c = await ctx('t10bad');
    const bad = join(root, 'bad-shasums.txt');
    await writeFile(bad, readFileSync(join(cache, 'SHASUMS256.txt'), 'utf8').replace(/^[0-9a-f]{64}(?=\s+node-v26\.13\.0-linux-x64\.tar\.xz$)/m, '0'.repeat(64)));
    const r1 = await install(c, [`--node-shasums=${bad}`]);
    expect(r1.code, r1.out).toBe(3);
    expect(r1.out).toContain('sha256이 맞지 않습니다(SHASUMS256.txt 다름');
    const r2 = await install(c, [], { AWBS_TEST_NODE_SHA256: 'f'.repeat(64) });
    expect(r2.code, r2.out).toBe(3);
    expect(r2.out).toContain('고정값 다름');
    const fakeTgz = join(root, 'pnpm-fake.tgz'); await writeFile(fakeTgz, 'not pnpm');
    const r3 = await install(c, [`--pnpm-tarball=${fakeTgz}`]);
    expect(r3.code, r3.out).toBe(3);
    expect(r3.out).toContain('무결성(sha512)이 pnpm@12.16.1 고정값과 다릅니다');
    expect(existsSync(c.prefix)).toBe(false);
  }, 120_000);
});

describe('리뷰 6: 설치 때 Agent 계정 전체 점검(check-agent-user.sh)', () => {
  test('FAIL이 있으면 아무것도 만들지 않고 멈춘다, WARN은 보여 주기만 한다, 시험 모드에서 가짜 점검 없이는 시작하지 않는다', async () => {
    const c = await ctx('agentcheck');
    const bad = await sh('bash', [join(repo, 'install.sh'), '--only=runner', `--prefix=${c.prefix}`, `--ca-file=${join(certs, 'ca.crt')}`, ...offline, '--dry-run'],
      env(c, { FAKE_AGENT_CHECK: 'fail' }));
    expect(bad.code, bad.out).toBe(3);
    expect(bad.out).toContain('FAIL  Agent 계정에 추가 그룹이 있음: shadow');
    expect(bad.out).toContain('Agent 전용 계정 전체 점검 실패(FAIL 1');
    expect(existsSync(c.prefix)).toBe(false);
    const warn = await sh('bash', [join(repo, 'install.sh'), '--only=runner', `--prefix=${c.prefix}`, `--ca-file=${join(certs, 'ca.crt')}`, ...offline, '--dry-run'],
      env(c, { FAKE_AGENT_CHECK: 'warn' }));
    expect(warn.code, warn.out).toBe(0);
    expect(warn.out).toContain('WARN  docker 그룹 확인은 건너뜀');
    expect(warn.out).toContain('Agent 전용 계정 전체 점검: PASS 2, WARN 1(표시만), FAIL 0');
    const e = env(c); delete (e as Record<string, string | undefined>).AWBS_TEST_AGENT_CHECK;
    const none = await sh('bash', [join(repo, 'install.sh'), '--only=runner', `--prefix=${c.prefix}`, `--ca-file=${join(certs, 'ca.crt')}`, ...offline, '--dry-run'], e);
    expect(none.code).not.toBe(0);
    expect(none.out).toContain('AWBS_TEST_AGENT_CHECK');
  }, 120_000);
});

describe('설치·두 번 실행·preflight·제거', () => {
  let c: Ctx;
  let first: Run;
  beforeAll(async () => {
    c = await ctx('main');
    // 옛 .env(비밀 포함): 비밀 아닌 줄만 옮겨져야 한다
    await mkdir(join(repo, 'agent-runner'), { recursive: true });
    const old = join(root, 'old.env');
    await writeFile(old, 'AWBS_URL=http://127.0.0.1:5173\nAWBS_RUNNER_TOKEN=SECRET-OLD-TOKEN-VALUE-0123456789abcdef\nLOG_LEVEL=debug\nAWBS_CALL_LIMIT=0\nAWBS_AGENT_USER=awbs-agent\nAWBS_HOME=\n', { mode: 0o600 });
    first = await install(c, [`--runner-env-from=${old}`, '--no-enroll']);
  }, 300_000);

  test('처음 설치: 레이아웃·권한(2.3), runtime 안에서 node·npm·npx·pnpm, 서비스 파일 설치·enable(시작 안 함)', async () => {
    expect(first.code, first.out).toBe(0);
    const { P, state } = c;
    expect(await readlink(join(P, 'runtime/current'))).toBe(NODE_DIST);
    for (const f of ['node', 'npm', 'npx', 'pnpm']) expect(existsSync(join(P, 'runtime/current/bin', f)), f).toBe(true);
    expect(first.out).toMatch(/node v26\.13\.0, npm [0-9.]+, npx [0-9.]+, pnpm 12\.16\.1 — 모두 .*runtime\/current\/bin 안/);
    expect(first.out).toContain('Runner 설정 엄격 판정 통과');
    expect(await mode(join(P, 'etc/secrets'))).toBe('700');
    expect(await mode(join(P, 'etc/runner.env'))).toBe('644');
    expect(await mode(join(P, 'bin/agent-wbs-runner'))).toBe('755');
    const rel = await readlink(join(P, 'current'));
    expect(rel).toMatch(/^releases\/[0-9a-f]{7,}$/);
    expect(existsSync(join(P, rel, 'node_modules/pino'))).toBe(true);
    expect(existsSync(join(P, rel, 'node_modules/vitest'))).toBe(false); // 운영 의존성만
    const unit = await readFile(join(state, 'systemd/agent-wbs-runner.service'), 'utf8');
    expect(unit).toContain(`User=${me}`);
    expect(unit).toContain('UnsetEnvironment=NODE_EXTRA_CA_CERTS NODE_TLS_REJECT_UNAUTHORIZED NODE_OPTIONS AWBS_RUNNER_TOKEN');
    expect(unit).toContain(`LoadCredential=runner-token:${P}/etc/secrets/runner-token`);
    expect(unit).toContain(`ExecStartPre=${P}/bin/agent-wbs-runner preflight`);
    expect(unit).toContain(`ExecStart=${P}/runtime/current/bin/node src/main.ts`);
    expect(unit.split('\n').filter(l => l.startsWith('Exec')).join('\n')).not.toContain('--development');
    const calls = await readFile(join(state, 'calls'), 'utf8');
    expect(calls).toContain('systemctl enable agent-wbs-runner.service');
    expect(calls).not.toMatch(/systemctl (start|restart) agent-wbs-runner/);
    expect(first.out).toContain('systemd-analyze verify 통과');
  });

  test('옛 .env에서 비밀이 아닌 줄만 옮기고, 토큰 값은 어디에도 출력·저장하지 않는다', async () => {
    const runnerEnv = await readFile(join(c.P, 'etc/runner.env'), 'utf8');
    expect(runnerEnv).toContain(`AWBS_URL=https://127.0.0.1:${String(port)}`);
    expect(runnerEnv).toContain(`AWBS_CA_FILE=${c.P}/etc/ca.crt`);
    expect(runnerEnv).toContain('LOG_LEVEL=debug');
    expect(runnerEnv).toContain(`AWBS_HOME=${c.home}/.agentwbs`);
    expect(runnerEnv).not.toContain('AWBS_RUNNER_TOKEN');
    expect(runnerEnv).not.toContain('5173');
    // 유료 호출 한도 설명(0·정수·unlimited). 옮긴 값 0은 그대로다.
    expect(runnerEnv).toContain('# 유료 AI 호출 한도 AWBS_CALL_LIMIT: 줄이 없거나 0이면 AI 실행 꺼짐, 0 이상 정수면 그 누적 횟수까지, unlimited(소문자 그대로)면 한도 없음.');
    expect(runnerEnv).toMatch(/^AWBS_CALL_LIMIT=0$/m);
    expect(first.out).not.toContain('SECRET-OLD-TOKEN');
    expect(first.out).toMatch(/옮기지 않은 키: AWBS_URL AWBS_RUNNER_TOKEN AWBS_AGENT_USER/);
  });

  test('같은 커밋으로 다시 설치하면 바뀐 것 0, dry-run도 0', async () => {
    const again = await install(c, ['--no-enroll']);
    expect(again.code, again.out).toBe(0);
    expect(again.out).toContain('완료: 바뀐 것 0 개');
    const dry = await install(c, ['--dry-run']);
    expect(dry.code, dry.out).toBe(0);
    expect(dry.out).toContain('dry-run: 여기서 멈춥니다(바뀐 것 0)');
    const v = await runnerCmd(c, ['verify']);
    expect(v.code, v.out).toBe(0);
  }, 200_000);

  test('releases 내용이 바뀌면 verify와 다시 설치가 멈춘다(지우지 않음)', async () => {
    const rel = join(c.P, await readlink(join(c.P, 'current')));
    const f = join(rel, 'src/main.ts');
    const orig = await readFile(f, 'utf8');
    await writeFile(f, `${orig}\n// tampered\n`);
    try {
      expect((await runnerCmd(c, ['verify'])).code).not.toBe(0);
      const r = await install(c, ['--no-enroll']);
      expect(r.code, r.out).not.toBe(0);
      expect(r.out).toContain('이미 있는데 내용이 다릅니다');
    } finally { await writeFile(f, orig); }
  }, 200_000);

  test('T-9 preflight: 정상은 통과, 환경의 NODE_EXTRA_CA_CERTS·NODE_TLS_REJECT_UNAUTHORIZED, runner.env의 금지 줄, 옛 사용자 서비스 active는 거부', async () => {
    const good = await preflight(c);
    expect(good.code, good.out).toBe(0);
    expect(good.out).toContain('preflight 통과');
    // 유료 호출 한도: unlimited(한도 없음)·30 초과 정수는 엄격 판정을 통과하고, 대소문자가 다른 글은 거부한다.
    for (const limit of ['unlimited', '200']) {
      const r = await preflight(c, { AWBS_CALL_LIMIT: limit });
      expect(r.code, `${limit}: ${r.out}`).toBe(0);
    }
    const badLimit = await preflight(c, { AWBS_CALL_LIMIT: 'Unlimited' });
    expect(badLimit.code, badLimit.out).toBe(3);
    expect(badLimit.out).toContain('AWBS_CALL_LIMIT는 0 이상 정수 또는 unlimited(한도 없음)여야 합니다.');
    for (const [k, v] of [['NODE_EXTRA_CA_CERTS', '/tmp/extra.pem'], ['NODE_TLS_REJECT_UNAUTHORIZED', '0'], ['NODE_OPTIONS', '--use-openssl-ca']]) {
      const r = await preflight(c, { [k as string]: v as string });
      expect(r.code, `${k}: ${r.out}`).toBe(3);
      expect(r.out).toContain(`환경에 ${k as string} 가 있습니다`);
      expect(r.out).not.toContain(v as string);
    }
    const envFile = join(c.P, 'etc/runner.env');
    const orig = await readFile(envFile, 'utf8');
    try {
      await writeFile(envFile, `${orig}NODE_EXTRA_CA_CERTS=/tmp/extra.pem\n`);
      const r = await preflight(c);
      expect(r.code, r.out).toBe(3);
      expect(r.out).toContain('둘 수 없는 줄: NODE_EXTRA_CA_CERTS');
      // 설치기도 같은 줄이 있으면 점검에서 멈춘다(아무것도 바꾸지 않음)
      const inst = await install(c, ['--no-enroll']);
      expect(inst.code, inst.out).toBe(3);
      expect(inst.out).toContain('etc/runner.env 에 둘 수 없는 줄이 있습니다');
    } finally { await writeFile(envFile, orig); }
    await mkdir(join(c.state, 'active'), { recursive: true });
    await writeFile(join(c.state, 'active/awbs-runner.service'), '');
    try {
      const r = await preflight(c);
      expect(r.code, r.out).toBe(3);
      expect(r.out).toContain('옛 사용자 서비스 awbs-runner.service 가 켜져 있습니다');
    } finally { await rm(join(c.state, 'active/awbs-runner.service')); }
  }, 120_000);

  test('T-10 preflight: PATH에서 runtime 밖의 node·pnpm이 먼저 찾아지면 거부, 토큰 파일이 없으면 Runner 엄격 판정이 거부', async () => {
    const shadow = join(c.state, 'shadow'); await mkdir(shadow, { recursive: true });
    await writeFile(join(shadow, 'pnpm'), '#!/bin/sh\necho 12.16.1\n'); await chmod(join(shadow, 'pnpm'), 0o755);
    const RT = join(c.P, 'runtime/current/bin');
    const r = await preflight(c, { PATH: `${shadow}:${RT}:${fakeBin}:/usr/bin:/bin` });
    expect(r.code, r.out).toBe(3);
    expect(r.out).toContain('pnpm 가 runtime');
    const noCred = await preflight(c, { CREDENTIALS_DIRECTORY: join(c.state, 'no-cred') });
    expect(noCred.code, noCred.out).toBe(3);
    expect(noCred.out).toContain('Runner 설정 점검 실패');
  }, 60_000);

  test('제거: 서비스 파일·bin·releases·runtime을 지우고 etc/·var/는 남긴다', async () => {
    const c2 = await ctx('rm');
    await cp(c.prefix, c2.prefix, { recursive: true, verbatimSymlinks: true });
    await writeFile(join(c2.state, 'systemd/agent-wbs-runner.service'), '[Unit]\n');
    const r = await sh(join(c2.P, 'bin/uninstall.sh'), [], env(c2));
    expect(r.code, r.out).toBe(0);
    expect(existsSync(join(c2.state, 'systemd/agent-wbs-runner.service'))).toBe(false);
    for (const d of ['bin', 'releases', 'runtime', 'current']) expect(existsSync(join(c2.P, d)), d).toBe(false);
    for (const d of ['etc/runner.env', 'etc/ca.crt', 'etc/secrets', 'var']) expect(existsSync(join(c2.P, d)), d).toBe(true);
    // --purge: 폴더 이름을 그대로 입력해야 etc/·var/까지 지운다
    const c3 = await ctx('purge');
    await cp(c.prefix, c3.prefix, { recursive: true, verbatimSymlinks: true });
    const no = await sh(join(c3.P, 'bin/uninstall.sh'), ['--purge'], env(c3), { input: 'wrong\n' });
    expect(no.code).toBe(1);
    expect(existsSync(join(c3.P, 'etc/runner.env'))).toBe(true);
    const yes = await sh(join(c3.P, 'bin/uninstall.sh'), ['--purge'], env(c3), { input: `${c3.P}\n` });
    expect(yes.code, yes.out).toBe(0);
    expect(existsSync(c3.P)).toBe(false);
  }, 60_000);
});

describe('CA 교체(W2 replace-ca → Runner restart): 설치된 Runner는 CA를 시작할 때 한 번 읽는다', () => {
  test('돌고 있는 Runner는 새 CA 파일을 쓰지 않고(새 인증서 서버에 heartbeat 0), 다시 시작하면 새 CA로 heartbeat한다', async () => {
    const P = join(root, 'p-main', 'agent-runner');
    const rel = join(P, await readlink(join(P, 'current')));
    const dir = await mkdtemp(join(root, 'ca-swap-'));
    const ossl = (...a: string[]) => execFileSync('openssl', a, { cwd: dir, stdio: 'pipe' });
    for (const n of ['ca1', 'ca2']) {
      ossl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '2', '-subj', `/CN=awbs-w3-${n}`,
        '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign', '-keyout', `${n}.key`, '-out', `${n}.crt`);
      await writeFile(join(dir, `${n}.ext`), 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1\n');
      ossl('req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-subj', `/CN=awbs-w3-${n}-srv`, '-keyout', `${n}-srv.key`, '-out', `${n}-srv.csr`);
      ossl('x509', '-req', '-in', `${n}-srv.csr`, '-CA', `${n}.crt`, '-CAkey', `${n}.key`, '-CAcreateserial', '-days', '1', '-extfile', `${n}.ext`, '-out', `${n}-srv.crt`);
    }
    const leaf = (n: string) => ({ key: readFileSync(join(dir, `${n}-srv.key`)), cert: readFileSync(join(dir, `${n}-srv.crt`)) });
    let active = 'ca1';
    const beats: string[] = [];
    const srv = createServer(leaf('ca1'), async (req, res) => {
      for await (const chunk of req) void chunk;
      if (req.url === '/api/runner/heartbeat') { beats.push(active); res.writeHead(204, { 'x-current-epoch': '0' }).end(); }
      else if (req.url === '/api/runner/sessions') res.writeHead(204).end();
      else res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(req.url === '/api/runner/commands' ? { currentEpoch: 0, commands: [] }
        : req.url === '/api/runner/policy' ? { heartbeatSeconds: 0.3 } : { messages: [], nextCursor: null }));
    });
    await new Promise<void>(r => srv.listen(0, '127.0.0.1', r));
    const caFile = join(dir, 'runner-ca.crt');
    await writeFile(caFile, readFileSync(join(dir, 'ca1.crt')));
    const cred = join(dir, 'cred'); await mkdir(cred, { mode: 0o700 });
    await writeFile(join(cred, 'runner-token'), `${'k'.repeat(40)}\n`); await chmod(join(cred, 'runner-token'), 0o400);
    const RT = join(P, 'runtime/current/bin');
    const start = (): ChildProcess => spawn(join(RT, 'node'), ['src/main.ts'], { cwd: rel, stdio: 'ignore', env: {
      PATH: `${RT}:/usr/bin:/bin`, HOME: dir, NODE_ENV: 'production', INVOCATION_ID: 'awbs-w3-ca-swap', CREDENTIALS_DIRECTORY: cred,
      AWBS_URL: `https://127.0.0.1:${String((srv.address() as AddressInfo).port)}`, AWBS_CA_FILE: caFile, AWBS_HOME: join(dir, 'home'),
      AWBS_CLI_UPDATE: '0', AWBS_CALL_LIMIT: '0' } });
    const stop = async (p: ChildProcess) => { if (p.exitCode === null) { p.kill('SIGTERM'); await new Promise(r => p.once('exit', r)); } };
    const waitFor = async (f: () => boolean, ms: number) => { const end = Date.now() + ms; while (Date.now() < end) { if (f()) return true; await new Promise(r => setTimeout(r, 100)); } return f(); };
    let runner = start();
    try {
      expect(await waitFor(() => beats.includes('ca1'), 15_000)).toBe(true);
      // replace-ca가 하는 일: Runner CA 파일을 새 CA로 바꾸고, 서버는 새 CA의 인증서를 내민다
      await writeFile(caFile, readFileSync(join(dir, 'ca2.crt')));
      srv.setSecureContext(leaf('ca2')); active = 'ca2'; srv.closeAllConnections();
      await new Promise(r => setTimeout(r, 3_000));
      expect(beats.filter(b => b === 'ca2')).toEqual([]);   // 다시 시작 전: 메모리의 옛 CA로 검증 → 새 인증서 거부
      await stop(runner);
      runner = start();                                        // = systemctl restart agent-wbs-runner.service
      expect(await waitFor(() => beats.includes('ca2'), 15_000)).toBe(true);
    } finally { await stop(runner); srv.close(); }
  }, 60_000);
});

describe('토큰 등록(4.5): 화면 출력 없음, 이미 있으면 유지, 다시 발급은 새 것 먼저·옛 것 나중', () => {
  let c: Ctx;
  beforeAll(async () => {
    c = await ctx('enroll');
    await cp(join(root, 'p-main'), c.prefix, { recursive: true, verbatimSymlinks: true });
    // 복사한 설치본의 runner.env를 이 시험의 HOME으로 바꾼다(AWBS_HOME)
    const f = join(c.P, 'etc/runner.env');
    await writeFile(f, (await readFile(f, 'utf8')).replace(/^AWBS_HOME=.*$/m, `AWBS_HOME=${c.home}/.agentwbs`));
    await writeFile(join(c.P, 'etc/install.env'), (await readFile(join(c.P, 'etc/install.env'), 'utf8')).replace(/^RUNNER_HOME=.*$/m, `RUNNER_HOME=${c.home}`));
  }, 60_000);
  const tokenOut = (v: string) => writeFile(join(c.state, 'token-out'), `${v}\n`);

  test('서버가 꺼져 있으면 건너뜀(종료 4), 켜져 있으면 발급 결과를 파일에만 저장(0600)', async () => {
    await rm(join(c.P, 'etc/secrets/runner-token'), { force: true });
    const envFile = join(c.P, 'etc/runner.env');
    const orig = await readFile(envFile, 'utf8');
    await writeFile(envFile, orig.replace(/^AWBS_URL=.*$/m, 'AWBS_URL=https://127.0.0.1:9'));
    const down = await runnerCmd(c, ['enroll']);
    await writeFile(envFile, orig);
    expect(down.code, down.out).toBe(4);
    expect(down.out).toContain('서버가 응답하지 않습니다');
    expect(existsSync(join(c.P, 'etc/secrets/runner-token'))).toBe(false);
    const first = 'NEW-TOKEN-ONE-0123456789abcdefghijklmnop';
    await tokenOut(first);
    const r = await runnerCmd(c, ['enroll']);
    expect(r.code, r.out).toBe(0);
    expect(r.out).not.toContain(first);
    expect((await readFile(join(c.P, 'etc/secrets/runner-token'), 'utf8')).trim()).toBe(first);
    expect(await mode(join(c.P, 'etc/secrets/runner-token'))).toBe('600');
    expect(health).toContain('/health');
    const again = await runnerCmd(c, ['enroll']);
    expect(again.code).toBe(0);
    expect(again.out).toContain('이미 있습니다(그대로 둠');
    expect((await readFile(join(c.P, 'etc/secrets/runner-token'), 'utf8')).trim()).toBe(first);
  }, 60_000);

  test('--reissue: 폐기 순간에는 이미 새 토큰이 저장돼 있고, 폐기에는 옛 토큰만 표준 입력으로 간다', async () => {
    const old = (await readFile(join(c.P, 'etc/secrets/runner-token'), 'utf8')).trim();
    const next = 'NEW-TOKEN-TWO-0123456789abcdefghijklmnop';
    await tokenOut(next);
    await rm(join(c.state, 'revoked'), { force: true });
    const r = await runnerCmd(c, ['enroll', '--reissue']);
    expect(r.code, r.out).toBe(0);
    expect(r.out).not.toContain(next); expect(r.out).not.toContain(old);
    expect((await readFile(join(c.state, 'token-at-revoke'), 'utf8')).trim()).toBe(next);
    expect((await readFile(join(c.state, 'revoked'), 'utf8')).trim()).toBe(old);
  }, 60_000);

  const tokenNow = async () => (await readFile(join(c.P, 'etc/secrets/runner-token'), 'utf8')).trim();
  const secret = (n: string) => join(c.P, 'etc/secrets', n);
  const revoked = async () => existsSync(join(c.state, 'revoked')) ? (await readFile(join(c.state, 'revoked'), 'utf8')).split('\n').filter(Boolean) : [];

  test('발급 실패·형식 오류면 옛 토큰 그대로이고 폐기 후보도 남기지 않는다', async () => {
    const before = await tokenNow();
    await writeFile(join(c.state, 'issue-fail'), '');
    const r = await runnerCmd(c, ['enroll', '--reissue']);
    await rm(join(c.state, 'issue-fail'));
    expect(r.code).not.toBe(0);
    expect(await tokenNow()).toBe(before);
    await tokenOut('short');
    const r2 = await runnerCmd(c, ['enroll', '--reissue']);
    expect(r2.code).not.toBe(0);
    expect(r2.out).not.toContain('short');
    expect(await tokenNow()).toBe(before);
    await rm(join(c.state, 'revoked'), { force: true });
    const plain = await runnerCmd(c, ['enroll']); // 다음 실행: 남은 후보(새 토큰 저장 전)는 버리고 현재 토큰은 폐기하지 않는다
    expect(plain.code, plain.out).toBe(0);
    expect(await revoked()).toEqual([]);
    expect(existsSync(secret('revoke-next'))).toBe(false);
    expect(existsSync(secret('revoke-pending'))).toBe(false);
  }, 60_000);

  test('리뷰 2: 폐기 실패 → 종료 5·새 토큰 유지·옛 토큰은 보류 목록(0600) → 옵션 없는 다음 enroll이 그 옛 토큰을 폐기', async () => {
    const a = await tokenNow();
    const b = 'NEW-TOKEN-RETRY-B-0123456789abcdefghijk';
    await tokenOut(b);
    await writeFile(join(c.state, 'revoke-fail'), '');
    await rm(join(c.state, 'revoked'), { force: true });
    const r = await runnerCmd(c, ['enroll', '--reissue']);
    await rm(join(c.state, 'revoke-fail'));
    expect(r.code, r.out).toBe(5);
    expect(r.out).not.toContain(a); expect(r.out).not.toContain(b);
    expect(await tokenNow()).toBe(b);
    expect(await mode(secret('revoke-pending'))).toBe('600');
    expect((await readFile(secret('revoke-pending'), 'utf8')).trim()).toBe(a);
    await rm(join(c.state, 'revoked'), { force: true });
    const retry = await runnerCmd(c, ['enroll']);
    expect(retry.code, retry.out).toBe(0);
    expect(await revoked()).toEqual([a]);
    expect(existsSync(secret('revoke-pending'))).toBe(false);
    expect(await tokenNow()).toBe(b);
  }, 60_000);

  test('리뷰 2: 폐기 실패 뒤 예전 안내처럼 --reissue로 다시 해도 처음 옛 토큰(A)까지 모두 폐기된다', async () => {
    const a = await tokenNow();
    const b = 'NEW-TOKEN-RETRY-C-0123456789abcdefghijk', cTok = 'NEW-TOKEN-RETRY-D-0123456789abcdefghijk';
    await tokenOut(b);
    await writeFile(join(c.state, 'revoke-fail'), '');
    expect((await runnerCmd(c, ['enroll', '--reissue'])).code).toBe(5);
    await rm(join(c.state, 'revoke-fail'));
    await rm(join(c.state, 'revoked'), { force: true });
    await tokenOut(cTok);
    const r = await runnerCmd(c, ['enroll', '--reissue']);
    expect(r.code, r.out).toBe(0);
    expect((await revoked()).sort()).toEqual([a, b].sort());
    expect(await tokenNow()).toBe(cTok);
    expect(existsSync(secret('revoke-pending'))).toBe(false);
  }, 60_000);

  test('저장 직후 끊겨 폐기 후보가 보류로 옮겨지지 않았어도(토큰 파일 ≠ 후보 기록 시점) 다음 실행이 옛 토큰을 폐기한다', async () => {
    const stale = 'STALE-OLD-TOKEN-0123456789abcdefghijklmn';
    await writeFile(secret('revoke-next'), `${stale}\n`, { mode: 0o600 });
    await writeFile(secret('revoke-next.basis'), `${stale}\n`, { mode: 0o600 }); // 그때의 토큰 파일 = stale, 지금은 다름
    await rm(join(c.state, 'revoked'), { force: true });
    const r = await runnerCmd(c, ['enroll']);
    expect(r.code, r.out).toBe(0);
    expect(await revoked()).toEqual([stale]);
    expect(existsSync(secret('revoke-next'))).toBe(false);
  }, 60_000);

  test('리뷰 3: 새 토큰 저장 실패(install 실패 주입)면 옛 토큰 그대로, 멈췄던 Runner 서비스는 다시 켜지고 이유를 알린다', async () => {
    const before = await tokenNow();
    await mkdir(join(c.state, 'active'), { recursive: true });
    await writeFile(join(c.state, 'active/agent-wbs-runner.service'), '');
    await writeFile(join(c.state, 'calls'), '');
    await tokenOut('NEW-TOKEN-SAVEFAIL-0123456789abcdefghij');
    const r = await runnerCmd(c, ['enroll', '--reissue'], { FAKE_FAIL_INSTALL_MATCH: 'runner-token.new' });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('새 토큰 저장 실패');
    expect(r.out).toContain('원래대로 다시 켰습니다');
    expect(r.out).not.toContain('SAVEFAIL');
    expect(await tokenNow()).toBe(before);
    expect(existsSync(join(c.state, 'active/agent-wbs-runner.service'))).toBe(true);
    const calls = (await readFile(join(c.state, 'calls'), 'utf8')).split('\n');
    expect(calls.indexOf('systemctl start agent-wbs-runner.service')).toBeGreaterThan(calls.indexOf('systemctl stop agent-wbs-runner.service'));
    await rm(join(c.state, 'revoked'), { force: true });
    const next = await runnerCmd(c, ['enroll']); // 남은 후보는 저장 전 상태라 버리고, 현재 토큰은 폐기하지 않는다
    expect(next.code, next.out).toBe(0);
    expect(await revoked()).toEqual([]);
    await rm(join(c.state, 'active/agent-wbs-runner.service'));
  }, 60_000);

  test('--revoke-from-env: 옛 .env의 토큰을 폐기 대상으로(값은 출력 안 함)', async () => {
    const oldEnv = join(c.state, 'old.env');
    await writeFile(oldEnv, 'AWBS_URL=http://127.0.0.1:5173\nAWBS_RUNNER_TOKEN="OLD-ENV-TOKEN-0123456789abcdefghijklmn"\n', { mode: 0o600 });
    const replaced = await tokenNow();
    await tokenOut('NEW-TOKEN-FOUR-0123456789abcdefghijklmno');
    await rm(join(c.state, 'revoked'), { force: true });
    const r = await runnerCmd(c, ['enroll', '--reissue', '--revoke-from-env', oldEnv]);
    expect(r.code, r.out).toBe(0);
    expect(r.out).not.toContain('OLD-ENV-TOKEN');
    // 옛 .env 토큰과, 이번에 바뀐 직전 토큰 둘 다 폐기한다
    expect((await revoked()).sort()).toEqual(['OLD-ENV-TOKEN-0123456789abcdefghijklmn', replaced].sort());
  }, 60_000);

  test('리뷰 5 heartbeat-check: 이 Runner ID로만, 이번 서비스 시작 뒤 세션에 이 확인 뒤 heartbeat가 와야 통과', async () => {
    const id = JSON.parse(await readFile(join(c.home, '.agentwbs/state/runner.json'), 'utf8')).runnerId as string;
    const unit = 'agent-wbs-runner.service';
    await mkdir(join(c.state, 'active'), { recursive: true });
    await rm(join(c.state, `active/${unit}`), { force: true });
    expect((await runnerCmd(c, ['heartbeat-check', '--wait=0'])).code).not.toBe(0); // 꺼짐
    await writeFile(join(c.state, `active/${unit}`), '');
    const noStart = await runnerCmd(c, ['heartbeat-check', '--wait=0']);
    expect(noStart.code).not.toBe(0);
    expect(noStart.out).toContain('시작 시각을 읽지 못했습니다');
    const up = Number(readFileSync('/proc/uptime', 'utf8').split(' ')[0]);
    await writeFile(join(c.state, `show-${unit}-ActiveEnterTimestampMonotonic`), `${String(Math.floor((up - 10) * 1e6))}\n`);
    // 다른 Runner의 최근 heartbeat만 있음 → 실패
    await writeFile(join(c.state, 'hb-runner'), '00000000-0000-4000-8000-000000000000');
    await writeFile(join(c.state, 'hb-count'), '1');
    const other = await runnerCmd(c, ['heartbeat-check', '--wait=0']);
    expect(other.code, other.out).not.toBe(0);
    expect(other.out).toContain('이번 시작 뒤 heartbeat가 없습니다');
    // 이 Runner지만 조건(이번 시작 뒤 세션·이 확인 뒤 heartbeat)에 맞는 행이 0 → 실패
    await writeFile(join(c.state, 'hb-runner'), id);
    await writeFile(join(c.state, 'hb-count'), '0');
    expect((await runnerCmd(c, ['heartbeat-check', '--wait=0'])).code).not.toBe(0);
    await writeFile(join(c.state, 'hb-count'), '1');
    await rm(join(c.state, 'queries'), { force: true });
    const ok = await runnerCmd(c, ['heartbeat-check', '--wait=0']);
    expect(ok.code, ok.out).toBe(0);
    expect(ok.out).toContain(`Runner ${id}`);
    const qs = await readFile(join(c.state, 'queries'), 'utf8');
    const count = qs.split('\n').find(q => q.includes('count(*)')) ?? '';
    expect(count).toContain(`runner_id='${id}'`);
    expect(count).toContain('ended_at is null');
    expect(count).toMatch(/created_at >= '[^']+'::timestamptz/);
    expect(count).toMatch(/last_heartbeat_at > '[^']+'::timestamptz/);
    const secs = Number(/make_interval\(secs => (\d+)\)/.exec(qs)?.[1]);
    expect(secs).toBeGreaterThanOrEqual(15); // 켜진 지 10초 + 여유 5초
    expect(secs).toBeLessThanOrEqual(20);
    await rm(join(c.state, `active/${unit}`));
  }, 60_000);

  test('Runner 서비스가 켜져 있으면 멈추고 등록한 뒤 다시 켠다', async () => {
    await mkdir(join(c.state, 'active'), { recursive: true });
    await writeFile(join(c.state, 'active/agent-wbs-runner.service'), '');
    await writeFile(join(c.state, 'calls'), '');
    await tokenOut('NEW-TOKEN-FIVE-0123456789abcdefghijklmno');
    const r = await runnerCmd(c, ['enroll', '--reissue']);
    expect(r.code, r.out).toBe(0);
    const calls = (await readFile(join(c.state, 'calls'), 'utf8')).split('\n');
    const stop = calls.indexOf('systemctl stop agent-wbs-runner.service');
    const issue = calls.indexOf('server runner-token');
    const start = calls.indexOf('systemctl start agent-wbs-runner.service');
    expect(stop).toBeGreaterThanOrEqual(0);
    expect(issue).toBeGreaterThan(stop);
    expect(start).toBeGreaterThan(issue);
  }, 60_000);
});

describe('T-13 옛 Runner 복구본(6.1 3-1)과 legacy-rollback(시험용 가짜 docker·systemctl)', () => {
  let c: Ctx;
  let oldRepo = '';
  let oldCommit = '';
  let oldEnv = '';
  beforeAll(async () => {
    c = await ctx('legacy');
    // 옛 저장소(옛 커밋) + 옛 node(공식 배포본을 nvm 버전 폴더처럼 푼 것) + 옛 사용자 서비스 파일
    // 옛 코드는 실제 이행 전 판(main 827b06c, http Runner)의 agent-runner·compose를 그대로 꺼내 쓴다.
    oldRepo = join(root, 'old-repo');
    await mkdir(oldRepo, { recursive: true });
    execFileSync('sh', ['-c', 'git -C "$1" archive 827b06c agent-runner agent-wbs/deploy/compose.prod.yaml .gitignore | tar -x -C "$2"', '_', repoRoot, oldRepo]);
    git(oldRepo, 'init', '-q');
    oldCommit = commit(oldRepo, 'old');
    const oldNode = join(root, 'nvm/versions/node/v26.13.0');
    await mkdir(oldNode, { recursive: true });
    execFileSync('tar', ['-xJf', join(cache, `${NODE_DIST}.tar.xz`), '-C', oldNode, '--strip-components=1']);
    oldEnv = join(oldRepo, 'agent-runner/.env');
    await writeFile(oldEnv, 'AWBS_URL=http://127.0.0.1:5173\nAWBS_RUNNER_TOKEN=OLD-RUNNER-TOKEN-0123456789abcdefghijk\nAWBS_HOME=' + join(c.home, '.agentwbs') + '\n', { mode: 0o600 });
    const unitDir = join(c.home, '.config/systemd/user');
    await mkdir(unitDir, { recursive: true });
    const tpl = await readFile(join(runnerRoot, 'deploy/awbs-runner.service.in'), 'utf8');
    await writeFile(join(unitDir, 'awbs-runner.service'), tpl.replaceAll('@NAME@', 'awbs-runner').replaceAll('@REPO@', oldRepo)
      .replaceAll('@NODE@', join(oldNode, 'bin/node')).replaceAll('@NODE_DIR@', join(oldNode, 'bin')));
    await mkdir(join(c.state, 'enabled'), { recursive: true }); await mkdir(join(c.state, 'active'), { recursive: true });
    await writeFile(join(c.state, 'enabled/awbs-runner.service'), ''); await writeFile(join(c.state, 'active/awbs-runner.service'), '');
    await mkdir(join(c.home, '.agentwbs/prod'), { recursive: true });
    await writeFile(join(c.home, '.agentwbs/prod/deploy.env'), 'AWBS_IMAGE_TAG=oldtag1\n');
  }, 120_000);

  test('--activate는 복구본 없이 전환하지 않는다 → --prepare가 복구본을 만들고 옛 서비스는 그대로 → --activate가 옛 서비스를 끈다', async () => {
    const early = await install(c, ['--activate', '--no-enroll']);
    expect(early.code, early.out).toBe(3);
    expect(early.out).toContain('옛 Runner 복구본이 없거나 지문이 맞지 않습니다');
    const prep = await install(c, ['--prepare']);
    expect(prep.code, prep.out).toBe(0);
    const L = join(c.P, 'var/legacy', oldCommit);
    for (const f of ['agent-runner/src/main.ts', 'agent-runner/node_modules/pino', 'node/bin/node', 'awbs-runner.service', 'awbs-runner.service.orig', 'MANIFEST', 'MANIFEST.sha256', 'server/compose.prod.yaml']) {
      expect(existsSync(join(L, f)), f).toBe(true);
    }
    const unit = await readFile(join(L, 'awbs-runner.service'), 'utf8');
    expect(unit).toContain(`WorkingDirectory=${L}/agent-runner`);
    expect(unit).toContain(`ExecStart=${L}/node/bin/node --env-file=${oldEnv} src/main.ts`);
    expect(await readFile(join(L, 'MANIFEST'), 'utf8')).toContain('old_image_tag=oldtag1');
    expect(existsSync(join(c.state, 'systemd/agent-wbs-runner.service'))).toBe(false); // 준비 단계: 설치 안 함
    expect(existsSync(join(c.state, 'active/awbs-runner.service'))).toBe(true); // 옛 서비스 그대로
    expect(prep.out).not.toContain('OLD-RUNNER-TOKEN');
    await writeFile(join(oldRepo, 'agent-runner/NEWER'), 'x'); commit(oldRepo, 'newer');
    // 이행 중에 원래 저장소를 새 판으로 바꾸면(6.1: 원래 저장소는 옛 커밋 그대로 둬야 함) 그 커밋의 복구본이 없어 전환을 거부한다
    const act = await install(c, ['--activate', '--no-enroll']);
    expect(act.code, act.out).toBe(3);
    git(oldRepo, 'reset', '-q', '--hard', oldCommit);
    const act2 = await install(c, ['--activate', '--no-enroll']);
    expect(act2.code, act2.out).toBe(0);
    expect(act2.out).toContain('복구본 점검 통과');
    expect(existsSync(join(c.state, 'active/awbs-runner.service'))).toBe(false);
    expect(existsSync(join(c.state, 'enabled/awbs-runner.service'))).toBe(false);
    expect(existsSync(join(c.home, '.config/systemd/user/awbs-runner.service'))).toBe(true); // 파일은 지우지 않음
    expect(existsSync(join(c.state, 'systemd/agent-wbs-runner.service'))).toBe(true);
  }, 400_000);

  test('legacy-rollback: 새 Runner 먼저 멈춤 → 새 서버 멈춤 → 옛 compose up → 복구본 유닛 → 새 토큰 먼저 → 시스템 토큰 폐기 → 옛 Runner 시작', async () => {
    await writeFile(join(c.P, 'etc/secrets/runner-token'), 'SYSTEM-TOKEN-0123456789abcdefghijklmnop\n', { mode: 0o600 });
    await writeFile(join(c.state, 'images'), 'awbs-app:oldtag1 x\nawbs-web:oldtag1 x\n');
    await writeFile(join(c.state, 'token-out'), 'ROLLBACK-TOKEN-0123456789abcdefghijklmno\n');
    await writeFile(join(c.state, 'active/agent-wbs-runner.service'), '');
    await writeFile(join(c.state, 'systemd/agent-wbs.service'), '[Unit]\n');
    await writeFile(join(c.state, 'active/agent-wbs.service'), '');
    await writeFile(join(c.state, 'calls'), '');
    await rm(join(c.state, 'revoked'), { force: true });
    const r = await runnerCmd(c, ['legacy-rollback'], { AWBS_TEST_SYSTEMD_DIR: join(c.state, 'systemd') });
    expect(r.code, r.out).toBe(0);
    expect(r.out).not.toMatch(/ROLLBACK-TOKEN|SYSTEM-TOKEN|OLD-RUNNER-TOKEN/);
    const calls = (await readFile(join(c.state, 'calls'), 'utf8')).split('\n');
    const at = (re: RegExp) => calls.findIndex(l => re.test(l));
    const stopRunner = at(/^systemctl stop agent-wbs-runner\.service$/);
    const stopServer = at(/^systemctl stop agent-wbs\.service$/);
    const up = at(/^docker compose .* up -d --wait$/);
    const reload = at(/^systemctl --user daemon-reload$/);
    const issue = at(/auth runner-token/);
    const revoke = at(/auth revoke-runner/);
    const startOld = at(/^systemctl --user start awbs-runner\.service$/);
    expect(stopRunner).toBeGreaterThanOrEqual(0);
    expect([stopServer, up, reload, issue, revoke, startOld]).toEqual([...[stopServer, up, reload, issue, revoke, startOld]].sort((a, b) => a - b));
    expect(stopServer).toBeGreaterThan(stopRunner);
    expect(startOld).toBeGreaterThan(revoke);
    // 두 Runner 동시 실행 0회: 옛 Runner 시작 때 새 Runner는 이미 멈춰 있다
    expect(existsSync(join(c.state, 'active/agent-wbs-runner.service'))).toBe(false);
    expect(existsSync(join(c.state, 'active/agent-wbs.service'))).toBe(false);
    expect((await readFile(join(c.state, 'revoked'), 'utf8')).trim()).toBe('SYSTEM-TOKEN-0123456789abcdefghijklmnop');
    const envNow = await readFile(oldEnv, 'utf8');
    expect(envNow).toContain('AWBS_RUNNER_TOKEN=ROLLBACK-TOKEN-0123456789abcdefghijklmno');
    expect(envNow).toContain('AWBS_URL=http://127.0.0.1:5173');
    expect(await mode(oldEnv)).toBe('600');
    const placed = await readFile(join(c.home, '.config/systemd/user/awbs-runner.service'), 'utf8');
    expect(placed).toContain(`WorkingDirectory=${join(c.P, 'var/legacy', oldCommit)}/agent-runner`);
  }, 120_000);

  test('legacy-rollback은 복구본 지문이 다르거나 옛 이미지가 없으면 아무것도 멈추지 않고 거부한다', async () => {
    await writeFile(join(c.state, 'calls'), '');
    await writeFile(join(c.state, 'images'), '');
    const r = await runnerCmd(c, ['legacy-rollback']);
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('옛 이미지가 없습니다');
    expect(await readFile(join(c.state, 'calls'), 'utf8')).not.toMatch(/systemctl stop/);
    const L = join(c.P, 'var/legacy', oldCommit);
    await writeFile(join(L, 'agent-runner/src/main.ts'), '// tampered\n');
    const r2 = await runnerCmd(c, ['legacy-rollback']);
    expect(r2.code).not.toBe(0);
    expect(r2.out).toContain('복구본 지문이 맞지 않습니다');
  }, 60_000);
});
