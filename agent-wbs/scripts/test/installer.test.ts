// 설치기(install.sh·bin/agent-wbs·uninstall.sh) 시험. 설계 docs/ops/install-and-tls-design.md 8장 T-16·T-17·T-19, 3.2(시작 정리), 5.9(갱신 거부).
// sudo 없이 돈다: 임시 prefix + 가짜 systemctl·docker(fixtures/fake-bin) + 시험 모드(AWBS_TEST_*: 주인 이름만 바꾸고 권한 검사는 그대로).
// 실제 docker·systemd가 필요한 부분(T-2·T-11·T-12·T-18)은 deploy/install/test/real-docker.sh 가 따로 증명한다.
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { execFile, execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile, chmod, lstat, readlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const fixtures = fileURLToPath(new URL('./fixtures/', import.meta.url));
const me = userInfo().username;
const myGroup = execFileSync('id', ['-gn']).toString().trim();
const myGid = execFileSync('id', ['-g']).toString().trim();

let root = '';
let repo = '';
let certs = '';
let oldSecrets = '';

interface Run { code: number; out: string }

function sh(cmd: string, args: string[], env: Record<string, string>, input?: string): Promise<Run> {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { env, maxBuffer: 16 * 1024 * 1024, timeout: 120_000 }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
      resolve({ code, out: `${stdout}${stderr}` });
    });
    if (input !== undefined) { child.stdin?.end(input); }
  });
}

function baseEnv(state: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: `${join(fixtures, 'fake-bin')}:/usr/local/bin:/usr/bin:/bin`,
    HOME: join(root, 'home'),
    LANG: 'C.UTF-8',
    FAKE_STATE: state,
    AWBS_TEST_OWNER: me,
    AWBS_TEST_SECRET_GROUP: myGroup,
    AWBS_TEST_SYSTEMD_DIR: join(state, 'systemd'),
    ...extra,
  };
}

async function newState(name: string): Promise<string> {
  const state = join(root, 'state', name);
  await mkdir(join(state, 'systemd'), { recursive: true });
  return state;
}

function install(state: string, prefix: string, args: string[] = [], extra: Record<string, string> = {}): Promise<Run> {
  return sh('bash', [join(repo, 'install.sh'), '--only=server', `--prefix=${prefix}`, `--tls-from=${certs}`, `--import-secrets=${oldSecrets}`, ...args], baseEnv(state, extra));
}

function awbs(state: string, prefix: string, args: string[], extra: Record<string, string> = {}, input?: string): Promise<Run> {
  return sh(join(prefix, 'agent-wbs/bin/agent-wbs'), args, baseEnv(state, extra), input);
}

const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).toString().trim();
const commit = (msg: string) => { git('add', '-A'); git('commit', '-qm', msg); return git('rev-parse', '--short', 'HEAD'); };
const mode = async (p: string) => ((await stat(p)).mode & 0o777).toString(8);
const calls = async (state: string) => (existsSync(join(state, 'calls')) ? await readFile(join(state, 'calls'), 'utf8') : '');

function makeCerts(out: string, env: Record<string, string> = {}): void {
  execFileSync('bash', [join(fixtures, 'make-test-certs.sh')], { env: { ...process.env, OUT: out, ...env } });
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'awbs-W2-inst-'));
  await mkdir(join(root, 'home'), { recursive: true });
  // 시험용 저장소: 지금 작업 트리의 설치기·deploy·계약·문서만 복사해 커밋한다(작업 트리가 더러워도 시험할 수 있게).
  repo = join(root, 'repo');
  await mkdir(join(repo, 'agent-wbs'), { recursive: true });
  await mkdir(join(repo, 'docs'), { recursive: true });
  await cp(join(repoRoot, 'install.sh'), join(repo, 'install.sh'));
  await cp(join(repoRoot, 'agent-wbs/deploy'), join(repo, 'agent-wbs/deploy'), { recursive: true });
  await cp(join(repoRoot, 'agent-wbs/contracts'), join(repo, 'agent-wbs/contracts'), { recursive: true });
  await cp(join(repoRoot, 'docs/ops'), join(repo, 'docs/ops'), { recursive: true });
  git('init', '-q');
  commit('base');
  certs = join(root, 'certs');
  makeCerts(certs);
  // 옛 운영 비밀 폴더 흉내(실제 ~/.agentwbs/prod 는 절대 쓰지 않는다)
  oldSecrets = join(root, 'old-prod');
  await mkdir(join(oldSecrets, 'secrets'), { recursive: true });
  const hex = (n: number) => execFileSync('od', ['-An', `-N${n}`, '-tx1', '/dev/urandom']).toString().replace(/\s/g, '');
  await writeFile(join(oldSecrets, 'secrets/db-password'), `${hex(24)}\n`, { mode: 0o600 });
  await writeFile(join(oldSecrets, 'secrets/db-app-password'), `${hex(24)}\n`, { mode: 0o600 });
  await writeFile(join(oldSecrets, 'secrets/secret-key'), `${hex(32)}\n`, { mode: 0o600 });
}, 60_000);

afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }); });

describe('T-17 설치·두 번 실행·업그레이드·되돌리기·제거', () => {
  test('처음 설치 → 같은 커밋으로 다시 설치하면 바뀐 것 0', async () => {
    const state = await newState('t17');
    const prefix = join(root, 'p17');
    const first = await install(state, prefix);
    expect(first.out).toContain('완료: 바뀐 것');
    expect(first.code, first.out).toBe(0);
    const P = join(prefix, 'agent-wbs');
    // 레이아웃·권한(설계 2.2)
    expect(await mode(P)).toBe('755');
    expect(await mode(join(P, 'etc'))).toBe('755');
    expect(await mode(join(P, 'etc/agent-wbs.env'))).toBe('644');
    expect(await mode(join(P, 'etc/secrets'))).toBe('750');
    expect(await mode(join(P, 'etc/tls'))).toBe('750');
    expect(await mode(join(P, 'var'))).toBe('700');
    for (const f of ['db-password', 'db-app-password', 'secret-key']) {
      expect(await mode(join(P, 'etc/secrets', f))).toBe('640');
      // 옛 비밀을 「복사」만 했다: 내용 같음, 옛 파일 그대로
      expect(await readFile(join(P, 'etc/secrets', f))).toEqual(await readFile(join(oldSecrets, 'secrets', f)));
      expect(existsSync(join(oldSecrets, 'secrets', f))).toBe(true);
    }
    for (const f of ['web.key', 'api.key', 'db.key']) expect(await mode(join(P, 'etc/tls', f))).toBe('640');
    for (const f of ['ca.crt', 'web.crt', 'api.crt', 'db.crt']) expect(await mode(join(P, 'etc/tls', f))).toBe('644');
    expect(existsSync(join(P, 'etc/tls/ca-offline'))).toBe(false);
    expect(await readFile(join(P, 'share/ca.crt'))).toEqual(await readFile(join(certs, 'ca.crt')));
    const env = await readFile(join(P, 'etc/agent-wbs.env'), 'utf8');
    const head = git('rev-parse', '--short', 'HEAD');
    expect(env).toContain(`AWBS_IMAGE_TAG=${head}`);
    expect(env).toContain(`AWBS_PROD_HOME=${P}/etc`);
    expect(env).toContain(`AWBS_SECRET_GID=${myGid}`);
    expect(env).toContain('AWBS_WEB_PORT=8443');
    expect(await readlink(join(P, 'current'))).toBe(`releases/${head}`);
    expect(existsSync(join(P, 'current/contracts.sha256'))).toBe(true);
    expect(existsSync(join(P, 'current/deploy/compose.prod.yaml'))).toBe(true);
    // 서비스 파일: Docker Desktop 판(docker.service 의존 없음), wait-docker 180, ExecStopPost 정리
    const unit = await readFile(join(state, 'systemd/agent-wbs.service'), 'utf8');
    expect(unit).toContain(`ExecStartPre=${prefix}/agent-wbs/bin/agent-wbs wait-docker 180`);
    expect(unit).toContain(`ExecStopPost=${prefix}/agent-wbs/bin/agent-wbs after-start`);
    expect(unit).toContain('RuntimeDirectory=agent-wbs');
    expect(unit).not.toContain('docker.service');
    expect(await readFile(join(state, 'systemd/agent-wbs-certcheck.timer'), 'utf8')).toContain('OnCalendar=daily');
    const c = await calls(state);
    expect(c).toContain('systemctl enable agent-wbs.service');
    expect(c).toContain('systemctl enable --now agent-wbs-certcheck.timer');
    expect(c).not.toMatch(/systemctl (start|restart) agent-wbs\.service/);
    expect(c).toMatch(/docker build .*-t awbs-app:/);
    expect(c).not.toMatch(/docker volume (rm|prune)|system prune/);
    // 설치 기록(비밀값 없음)
    const logs = await readdir(join(P, 'var/install-log'));
    expect(logs.length).toBe(1);

    const second = await install(state, prefix);
    expect(second.code, second.out).toBe(0);
    expect(second.out).toContain('완료: 바뀐 것 0 개');
    expect(second.out).not.toContain('바꿈:');
    // 두 번째는 다시 빌드하지 않는다
    expect((await calls(state)).match(/docker build .*awbs-app/g)?.length).toBe(1);
  });

  test('계약이 바뀐 판은 --contract-change-checked 없이 멈추고, 붙이면 진행 → use로 되돌리기 → 제거', async () => {
    const state = await newState('t17u');
    const prefix = join(root, 'p17u');
    const P = join(prefix, 'agent-wbs');
    expect((await install(state, prefix)).code).toBe(0);
    const v1 = git('rev-parse', '--short', 'HEAD');

    // 문서만 바뀐 판: 계약 그대로 → 진행(서버가 꺼져 있어 자동 백업 불가 → --skip-backup 없으면 멈춤)
    await writeFile(join(repo, 'docs/ops/w2-note.md'), '시험\n');
    const v2 = commit('docs only');
    const noBackup = await install(state, prefix);
    expect(noBackup.code).toBe(3);
    expect(noBackup.out).toContain('자동 백업');
    expect(await readlink(join(P, 'current'))).toBe(`releases/${v1}`);
    const up2 = await install(state, prefix, ['--skip-backup']);
    expect(up2.code, up2.out).toBe(0);
    expect(up2.out).toContain('서버 계약 그대로');
    expect(await readlink(join(P, 'current'))).toBe(`releases/${v2}`);
    expect(await readFile(join(P, 'etc/agent-wbs.env'), 'utf8')).toContain(`AWBS_IMAGE_TAG=${v2}`);

    // 계약 파일이 바뀐 판
    const api = join(repo, 'agent-wbs/contracts/openapi.json');
    const spec = JSON.parse(await readFile(api, 'utf8')) as { info: Record<string, unknown> };
    spec.info['x-w2-test'] = 'contract change';
    await writeFile(api, JSON.stringify(spec, null, 2));
    const v3 = commit('contract change');
    const stopped = await install(state, prefix, ['--skip-backup']);
    expect(stopped.code).toBe(3);
    expect(stopped.out).toContain('서버 계약이 바뀌었습니다');
    expect(stopped.out).toContain('--contract-change-checked');
    expect(await readlink(join(P, 'current'))).toBe(`releases/${v2}`);
    expect(existsSync(join(P, 'releases', v3))).toBe(false);
    const go = await install(state, prefix, ['--skip-backup', '--contract-change-checked']);
    expect(go.code, go.out).toBe(0);
    expect(await readlink(join(P, 'current'))).toBe(`releases/${v3}`);

    // 되돌리기: 서비스가 꺼져 있으면 reload하지 않는다. 켜져 있으면 reload.
    const back = await awbs(state, prefix, ['use', v2]);
    expect(back.code, back.out).toBe(0);
    expect(await readlink(join(P, 'current'))).toBe(`releases/${v2}`);
    expect(await readFile(join(P, 'etc/agent-wbs.env'), 'utf8')).toContain(`AWBS_IMAGE_TAG=${v2}`);
    expect(await calls(state)).not.toContain('systemctl reload agent-wbs.service');
    await mkdir(join(state, 'active'), { recursive: true });
    await writeFile(join(state, 'active/agent-wbs.service'), '');
    const back2 = await awbs(state, prefix, ['use', v1]);
    expect(back2.code, back2.out).toBe(0);
    expect(await calls(state)).toContain('systemctl reload agent-wbs.service');
    expect((await awbs(state, prefix, ['use', 'nosuch'])).code).not.toBe(0);
    await rm(join(state, 'active/agent-wbs.service'));

    // 제거: 프로그램만 내리고 etc/·var/는 남긴다. docker 볼륨 명령은 없다.
    const un = await sh(join(P, 'bin/uninstall.sh'), [], baseEnv(state));
    expect(un.code, un.out).toBe(0);
    for (const gone of ['bin', 'releases', 'current', 'share']) expect(existsSync(join(P, gone))).toBe(false);
    for (const kept of ['etc/agent-wbs.env', 'etc/secrets/secret-key', 'etc/tls/web.key', 'var/backups', 'var/install-log']) expect(existsSync(join(P, kept))).toBe(true);
    expect(existsSync(join(state, 'systemd/agent-wbs.service'))).toBe(false);
    expect(await calls(state)).not.toMatch(/docker volume|prune/);
    expect(un.out).toContain('남김');

    // 다시 설치하면 남은 etc/를 그대로 쓴다(비밀을 새로 만들지 않음)
    const before = await readFile(join(P, 'etc/secrets/secret-key'));
    const again = await install(state, prefix, ['--skip-backup']);
    expect(again.code, again.out).toBe(0);
    expect(await readFile(join(P, 'etc/secrets/secret-key'))).toEqual(before);

    // --purge: 폴더 이름이 틀리면 아무것도 지우지 않는다. 맞으면 etc/var까지. 볼륨은 지우는 명령만 보여 준다.
    const wrong = await sh(join(P, 'bin/uninstall.sh'), ['--purge'], baseEnv(state), 'no\n');
    expect(wrong.code).toBe(1);
    expect(existsSync(join(P, 'bin/agent-wbs'))).toBe(true);
    const purge = await sh(join(P, 'bin/uninstall.sh'), ['--purge'], baseEnv(state), `${P}\n`);
    expect(purge.code, purge.out).toBe(0);
    expect(existsSync(P)).toBe(false);
    expect(purge.out).toContain('docker volume rm awbs-prod-pgdata awbs-prod-data');
    expect(await calls(state)).not.toMatch(/docker volume|prune/);
  }, 120_000);

  test('--dry-run과 --prepare는 서비스 파일을 설치하지 않는다', async () => {
    const state = await newState('prep');
    const prefix = join(root, 'pprep');
    const dry = await install(state, prefix, ['--dry-run']);
    expect(dry.code, dry.out).toBe(0);
    expect(dry.out).toContain('dry-run');
    expect(existsSync(prefix)).toBe(false);
    const prep = await install(state, prefix, ['--prepare']);
    expect(prep.code, prep.out).toBe(0);
    expect(prep.out).toContain('systemd-analyze verify 통과');
    expect(await readdir(join(state, 'systemd'))).toEqual([]);
    expect(await calls(state)).not.toContain('systemctl enable');
    const act = await install(state, prefix, ['--activate']);
    expect(act.code, act.out).toBe(0);
    expect(existsSync(join(state, 'systemd/agent-wbs.service'))).toBe(true);
    expect(await calls(state)).toContain('systemctl enable agent-wbs.service');
  });
});

describe('T-16 설치기 안전장치', () => {
  test('비밀 하나가 빠진 가져오기는 멈추고 새 비밀을 만들지 않는다', async () => {
    const state = await newState('t16');
    const partial = join(root, 'old-partial');
    await mkdir(join(partial, 'secrets'), { recursive: true });
    await cp(join(oldSecrets, 'secrets/db-password'), join(partial, 'secrets/db-password'));
    await cp(join(oldSecrets, 'secrets/secret-key'), join(partial, 'secrets/secret-key'));
    const prefix = join(root, 'p16');
    const r = await sh('bash', [join(repo, 'install.sh'), '--only=server', `--prefix=${prefix}`, `--tls-from=${certs}`, `--import-secrets=${partial}`], baseEnv(state));
    expect(r.code).toBe(3);
    expect(r.out).toContain('가져올 비밀이 없습니다');
    expect(r.out).toContain('아무것도 바꾸지 않았습니다');
    expect(existsSync(prefix)).toBe(false);
    expect(await readdir(join(partial, 'secrets'))).toHaveLength(2);
    // 형식이 틀린 비밀(값은 출력하지 않음)
    await writeFile(join(partial, 'secrets/db-app-password'), 'short\n');
    const bad = await sh('bash', [join(repo, 'install.sh'), '--only=server', `--prefix=${prefix}`, `--tls-from=${certs}`, `--import-secrets=${partial}`], baseEnv(state));
    expect(bad.code).toBe(3);
    expect(bad.out).toContain('형식이 맞지 않습니다');
    expect(bad.out).not.toContain('short');
    expect(existsSync(prefix)).toBe(false);
  });

  test('로그인 PIN 파일: 숫자 6자리만 받고, 값을 출력하지 않고, 이미 있으면 바꾸지 않는다', async () => {
    const state = await newState('pin');
    const prefix = join(root, 'ppin');
    const badPin = join(root, 'pin-bad');
    await writeFile(badPin, '12ab56\n', { mode: 0o600 });
    const bad = await install(state, prefix, [`--login-pin-file=${badPin}`]);
    expect(bad.code).toBe(3);
    expect(bad.out).toContain('숫자 6자리가 아니거나');
    expect(bad.out).not.toContain('12ab56');
    expect(existsSync(prefix)).toBe(false);
    const pin = join(root, 'pin-good');
    await writeFile(pin, '480215\n', { mode: 0o600 });
    const good = await install(state, prefix, [`--login-pin-file=${pin}`]);
    expect(good.code, good.out).toBe(0);
    expect(good.out).not.toContain('480215');
    const P = join(prefix, 'agent-wbs');
    expect(await readFile(join(P, 'etc/secrets/login-pin'), 'utf8')).toBe('480215\n');
    expect(await mode(join(P, 'etc/secrets/login-pin'))).toBe('600');
    expect((await stat(join(P, 'etc/secrets/login-pin'))).uid).toBe(userInfo().uid);
    await writeFile(pin, '999999\n');
    const again = await install(state, prefix, [`--login-pin-file=${pin}`]);
    expect(again.code, again.out).toBe(0);
    expect(again.out).toContain('완료: 바뀐 것 0 개');
    expect(await readFile(join(P, 'etc/secrets/login-pin'), 'utf8')).toBe('480215\n');
  });

  test('로그인 PIN: 쉬운 번호는 서버와 같은 규칙으로 거부(값 출력 없음), compose가 login_pin을 쓰면 PIN 없이 설치 거부', async () => {
    const state = await newState('pinweak');
    for (const [i, weak] of ['111111', '123456', '909090', '345345', '654321', '901234'].entries()) {
      const f = join(root, `pin-weak-${String(i)}`);
      await writeFile(f, `${weak}\n`, { mode: 0o600 });
      const prefix = join(root, `ppinweak-${String(i)}`);
      const r = await install(state, prefix, [`--login-pin-file=${f}`]);
      expect(r.code, weak).toBe(3);
      expect(r.out).toContain('쉬운 번호');
      expect(r.out).not.toContain(weak);
      expect(existsSync(prefix)).toBe(false);
    }
    // login_pin을 쓰는 compose 판(PIN 작업 병합 뒤 모습)을 별도 시험 저장소로 흉내 낸다
    const repo2 = join(root, 'repo-pin');
    await cp(repo, repo2, { recursive: true });
    const composeFile = join(repo2, 'agent-wbs/deploy/compose.prod.yaml');
    await writeFile(composeFile, `${await readFile(composeFile, 'utf8')}\n# login_pin 시험 표식\n`);
    execFileSync('git', ['-C', repo2, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'pin compose']);
    const prefix = join(root, 'ppinneed');
    const run2 = (extra: string[]) => sh('bash', [join(repo2, 'install.sh'), '--only=server', `--prefix=${prefix}`, `--tls-from=${certs}`, '--new-secrets', ...extra], baseEnv(state));
    const no = await run2([]);
    expect(no.code).toBe(3);
    expect(no.out).toContain('--ask-login-pin');
    const good = join(root, 'pin-need-good');
    await writeFile(good, '480215\n', { mode: 0o600 });
    const yes = await run2([`--login-pin-file=${good}`]);
    expect(yes.code, yes.out).toBe(0);
    expect((await awbs(state, prefix, ['preflight'])).code).toBe(0);
    await chmod(join(prefix, 'agent-wbs/etc/secrets/login-pin'), 0o640);
    const bad = await awbs(state, prefix, ['preflight']);
    expect(bad.code).toBe(3);
    expect(bad.out).toContain('login-pin');
    expect((await awbs(state, prefix, ['login-link'])).code).toBe(2);
  }, 60_000);

  test('Windows 드라이브(/mnt/c/…) prefix는 거부한다', async () => {
    const state = await newState('drvfs');
    const r = await install(state, '/mnt/c/awbs-W2-never');
    expect(r.code).toBe(3);
    expect(r.out).toContain('Windows 드라이브');
    expect(existsSync('/mnt/c/awbs-W2-never')).toBe(false);
  });

  test('인증서 폴더가 틀리면(키 짝 불일치·다른 CA) 멈춘다', async () => {
    const state = await newState('badtls');
    const bad = join(root, 'certs-badkey');
    makeCerts(bad, { BAD_KEY: 'api' });
    const prefix = join(root, 'pbadtls');
    const r = await sh('bash', [join(repo, 'install.sh'), '--only=server', `--prefix=${prefix}`, `--tls-from=${bad}`, '--new-secrets'], baseEnv(state));
    expect(r.code).toBe(3);
    expect(r.out).toContain('키 짝 불일치: api');
    expect(existsSync(prefix)).toBe(false);
  });

  test('시험 모드는 실제 홈의 인증서·운영 비밀 기본 경로를 쓰지 않는다', async () => {
    const state = await newState('nodefault');
    const r = await sh('bash', [join(repo, 'install.sh'), '--only=server', `--prefix=${join(root, 'pnd')}`], baseEnv(state));
    expect(r.code).toBe(2);
    expect(r.out).toContain('--tls-from');
  });

  test('커밋하지 않은 변경이 있으면 멈춘다', async () => {
    const state = await newState('dirty');
    await writeFile(join(repo, 'dirty.txt'), 'x');
    const r = await install(state, join(root, 'pdirty'));
    await rm(join(repo, 'dirty.txt'));
    expect(r.code).toBe(3);
    expect(r.out).toContain('커밋하지 않은 변경');
  });
});

describe('서비스 시작·멈춤 래퍼(설계 3.2)', () => {
  let state = '';
  let prefix = '';
  beforeAll(async () => {
    state = await newState('wrap');
    prefix = join(root, 'pwrap');
    const r = await install(state, prefix, ['--new-secrets']);
    expect(r.code, r.out).toBe(0);
  });
  const rt = async (marker: boolean) => {
    const dir = await mkdtemp(join(root, 'rt-'));
    if (marker) await writeFile(join(dir, 'up-attempted'), '');
    return dir;
  };

  test('after-start: 표식이 있고 결과가 success가 아닐 때만 down', async () => {
    const cases: [boolean, string, boolean][] = [[true, 'timeout', true], [true, 'exit-code', true], [true, 'signal', true], [true, 'success', false], [false, 'exit-code', false]];
    for (const [marker, result, expectDown] of cases) {
      await rm(join(state, 'calls'), { force: true });
      const r = await awbs(state, prefix, ['after-start'], { RUNTIME_DIRECTORY: await rt(marker), SERVICE_RESULT: result });
      expect(r.code, `${marker} ${result} ${r.out}`).toBe(0);
      expect((await calls(state)).includes('down --timeout 30'), `${marker} ${result}`).toBe(expectDown);
    }
  });

  test('after-start: docker가 응답하지 않으면 0이 아닌 코드와 「남았을 수 있음」', async () => {
    const r = await awbs(state, prefix, ['after-start'], { RUNTIME_DIRECTORY: await rt(true), SERVICE_RESULT: 'timeout', FAKE_DOCKER_DOWN: '1' });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('남았을 수 있음');
  });

  test('start는 up 직전에 표식을 남기고, stop은 docker가 없거나 down이 실패하면 실패로 끝난다', async () => {
    const dir = await rt(false);
    const r = await awbs(state, prefix, ['start'], { RUNTIME_DIRECTORY: dir, FAKE_COMPOSE_FAIL: 'up' });
    expect(r.code).not.toBe(0);
    expect(existsSync(join(dir, 'up-attempted'))).toBe(true);
    expect((await awbs(state, prefix, ['stop'], { FAKE_DOCKER_DOWN: '1' })).code).not.toBe(0);
    expect((await awbs(state, prefix, ['stop'], { FAKE_COMPOSE_FAIL: 'down' })).code).not.toBe(0);
    expect((await awbs(state, prefix, ['stop'])).code).toBe(0);
  });

  test('wait-docker: 응답하면 바로 통과, 끝까지 없으면 실패', async () => {
    expect((await awbs(state, prefix, ['wait-docker', '5'])).code).toBe(0);
    const t0 = Date.now();
    const r = await awbs(state, prefix, ['wait-docker', '3'], { FAKE_DOCKER_DOWN: '1' });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('3초 안에 응답하지 않습니다');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(2_000);
  });

  test('preflight: 이미지 없음·권한 틀림·만료 인증서는 시작 거부', async () => {
    const P = join(prefix, 'agent-wbs');
    const tag = (await readFile(join(P, 'etc/agent-wbs.env'), 'utf8')).match(/AWBS_IMAGE_TAG=(.*)/)?.[1] ?? '';
    const ok = await awbs(state, prefix, ['preflight']);
    expect(ok.code, ok.out).toBe(0);
    const images = await readFile(join(state, 'images'), 'utf8');
    await writeFile(join(state, 'images'), images.split('\n').filter((l) => !l.startsWith(`awbs-web:${tag} `)).join('\n'));
    const noImg = await awbs(state, prefix, ['preflight']);
    expect(noImg.code).toBe(3);
    expect(noImg.out).toContain(`이미지 없음: awbs-web:${tag}`);
    await writeFile(join(state, 'images'), images);
    await chmod(join(P, 'etc/tls/api.key'), 0o644);
    const perm = await awbs(state, prefix, ['preflight']);
    expect(perm.code).toBe(3);
    expect(perm.out).toContain('주인·권한이 다름');
    await chmod(join(P, 'etc/tls/api.key'), 0o640);
  });
});

describe('T-19 만료 경고 · 갱신 거부(T-11 일부) · CA 교체 거부(T-12 일부)', () => {
  const setup = async (name: string, certEnv: Record<string, string> = {}) => {
    const state = await newState(name);
    const prefix = join(root, `p-${name}`);
    const dir = join(root, `certs-${name}`);
    makeCerts(dir, certEnv);
    const r = await sh('bash', [join(repo, 'install.sh'), '--only=server', `--prefix=${prefix}`, `--tls-from=${dir}`, '--new-secrets'], baseEnv(state));
    expect(r.code, r.out).toBe(0);
    return { state, prefix, dir };
  };

  test('leaf보다 CA가 먼저 끝나면 CA 만료일 기준으로 경고', async () => {
    const { state, prefix } = await setup('t19', { CA_DAYS: '20', LEAF_DAYS: '397' });
    const r = await awbs(state, prefix, ['certcheck']);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/가장 먼저 끝나는 것: ca\.crt .*\((19|20)일 남음\)/);
    expect(r.out).toContain('경고: CA가');
    // 서버 인증서가 먼저 끝나는 경우
    const leaf = await setup('t19leaf', { CA_DAYS: '3650', LEAF_DAYS: '10' });
    const r2 = await awbs(leaf.state, leaf.prefix, ['certcheck']);
    expect(r2.code).toBe(1);
    expect(r2.out).toContain('경고: 서버 인증서가');
    // 정상
    const good = await setup('t19ok');
    const r3 = await awbs(good.state, good.prefix, ['certcheck']);
    expect(r3.code, r3.out).toBe(0);
    expect(r3.out).toContain('정상');
  });

  test('renew-cert: 잘못된 키·다른 CA·CA 남은 기간 300일 미만은 교체 전에 거부, 옛 파일 그대로', async () => {
    const { state, prefix, dir } = await setup('renew');
    const P = join(prefix, 'agent-wbs');
    const before = await readFile(join(P, 'etc/tls/web.crt'));
    const badKey = join(root, 'renew-badkey');
    makeCerts(badKey, { CA_DIR: dir, BAD_KEY: 'web' });
    const r1 = await awbs(state, prefix, ['renew-cert', badKey]);
    expect(r1.code).not.toBe(0);
    expect(r1.out).toContain('키 짝 불일치: web');
    const otherCa = join(root, 'renew-otherca');
    makeCerts(otherCa);
    const r2 = await awbs(state, prefix, ['renew-cert', otherCa]);
    expect(r2.code).not.toBe(0);
    expect(r2.out).toContain('replace-ca');
    await rm(join(otherCa, 'ca.crt'));
    const r2b = await awbs(state, prefix, ['renew-cert', otherCa]);
    expect(r2b.code).not.toBe(0);
    expect(r2b.out).toContain('CA 검증 실패');
    expect(await readFile(join(P, 'etc/tls/web.crt'))).toEqual(before);
    expect(existsSync(join(P, 'var/tls-old'))).toBe(false);

    // 짧은 CA로 설치된 곳의 갱신은 CA 교체를 안내하고 멈춘다
    const short = await setup('renewshort', { CA_DAYS: '200', LEAF_DAYS: '397' });
    const fresh = join(root, 'renewshort-new');
    makeCerts(fresh, { CA_DIR: short.dir });
    const r3 = await awbs(short.state, short.prefix, ['renew-cert', fresh]);
    expect(r3.code).not.toBe(0);
    expect(r3.out).toContain('CA 교체');

    // 올바른 갱신(서비스 꺼짐): 교체·보관, 권한 그대로
    const good = join(root, 'renew-good');
    makeCerts(good, { CA_DIR: dir });
    const r4 = await awbs(state, prefix, ['renew-cert', good]);
    expect(r4.code, r4.out).toBe(0);
    expect(await readFile(join(P, 'etc/tls/web.crt'))).toEqual(await readFile(join(good, 'web.crt')));
    expect(await mode(join(P, 'etc/tls/web.key'))).toBe('640');
    const old = await readdir(join(P, 'var/tls-old'));
    expect(old).toHaveLength(1);
    expect(await readFile(join(P, 'var/tls-old', old[0] ?? '', 'web.crt'))).toEqual(before);
    expect(existsSync(join(P, 'var/tls-old', old[0] ?? '', 'ca-offline'))).toBe(false);
  });

  test('replace-ca: 지문이 틀리거나 옛 CA로 만든 인증서면 거부', async () => {
    const { state, prefix, dir } = await setup('replace');
    const P = join(prefix, 'agent-wbs');
    const thumb = (f: string) => execFileSync('openssl', ['x509', '-in', f, '-noout', '-fingerprint', '-sha1']).toString().split('=')[1]?.replace(/[:\s]/g, '') ?? '';
    const next = join(root, 'replace-next');
    makeCerts(next);
    const oldT = thumb(join(dir, 'ca.crt'));
    const newT = thumb(join(next, 'ca.crt'));
    const before = await readFile(join(P, 'share/ca.crt'));
    expect((await awbs(state, prefix, ['replace-ca', next, '--new-thumbprint', newT, '--old-thumbprint', newT])).out).toContain('--old-thumbprint');
    expect((await awbs(state, prefix, ['replace-ca', next, '--new-thumbprint', oldT, '--old-thumbprint', oldT])).out).toContain('--new-thumbprint');
    // 새 CA 폴더에 옛 CA로 서명한 leaf가 섞임
    const mixed = join(root, 'replace-mixed');
    await cp(next, mixed, { recursive: true });
    for (const f of ['web.crt', 'web.key']) await cp(join(dir, f), join(mixed, f));
    const r = await awbs(state, prefix, ['replace-ca', mixed, '--new-thumbprint', newT, '--old-thumbprint', oldT]);
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('CA 검증 실패: web.crt');
    expect(await readFile(join(P, 'share/ca.crt'))).toEqual(before);
    // 올바른 교체(서비스 꺼짐): etc/tls/ca.crt·share/ca.crt가 함께 바뀐다
    const ok = await awbs(state, prefix, ['replace-ca', next, '--new-thumbprint', newT.toLowerCase(), '--old-thumbprint', oldT]);
    expect(ok.code, ok.out).toBe(0);
    expect(await readFile(join(P, 'share/ca.crt'))).toEqual(await readFile(join(next, 'ca.crt')));
    expect(await readFile(join(P, 'etc/tls/ca.crt'))).toEqual(await readFile(join(next, 'ca.crt')));
    expect((await lstat(join(P, 'share/ca.crt'))).mode & 0o777).toBe(0o644);
  });
});

// ---------- Codex 리뷰(W2-review-codex.md) 지적별 실패 주입 ----------
describe('리뷰 P1-1 설치판 restore·rehearsal은 백업 이미지 검증을 우회하지 않는다', () => {
  test('restore: 설치 설정의 꼬리표를 넘기지 않아 이미지 ID가 다른 백업은 거부(코드 6), --image-tag만 직접 지정', async () => {
    const state = await newState('rv-restore');
    const prefix = join(root, 'p-rv-restore');
    expect((await install(state, prefix, ['--new-secrets'])).code).toBe(0);
    const tag = git('rev-parse', '--short', 'HEAD');
    const backup = join(root, 'rv-backup');
    await mkdir(backup, { recursive: true });
    const other = `sha256:${'0'.repeat(64)}`;
    await writeFile(join(backup, 'manifest.txt'), `database=awbs\nxid_epoch=0\nimage_tag=${tag}\nimage_id=${other}\nweb_image_id=${other}\ngit_commit=x\n`);
    const r = await awbs(state, prefix, ['restore', backup]);
    expect(r.code, r.out).toBe(6);
    expect(r.out).toContain('이미지 ID가 백업 때와 다릅니다');
    expect(r.out).not.toContain('직접 정함');
    expect(await calls(state)).not.toMatch(/docker compose .* up/);
    // 이미지 ID가 아예 없는 옛 manifest도 거부
    await writeFile(join(backup, 'manifest.txt'), `database=awbs\nxid_epoch=0\nimage_tag=${tag}\n`);
    expect((await awbs(state, prefix, ['restore', backup])).code).toBe(6);
    // 사람이 명시하면 그때만 「직접 정함」
    const explicit = await awbs(state, prefix, ['restore', '--image-tag', tag, backup]);
    expect(explicit.out).toContain('이미지 직접 지정');
  }, 60_000);

  test('rehearsal http: --compose·--image-tag 없으면 거부, 주면 그 옛 꼬리표·compose를 쓴다(설치 설정 꼬리표 아님)', async () => {
    const state = await newState('rv-rh');
    const prefix = join(root, 'p-rv-rh');
    expect((await install(state, prefix, ['--new-secrets'])).code).toBe(0);
    const runner = { REHEARSAL_RUNNER_DIR: join(repoRoot, 'agent-runner'), REHEARSAL_NODE: process.execPath };
    await rm(join(state, 'calls'), { force: true });
    const noArgs = await awbs(state, prefix, ['rehearsal', 'http'], runner);
    expect(noArgs.code).toBe(2);
    const oldCompose = join(root, 'old-compose.yaml');
    await writeFile(oldCompose, execFileSync('git', ['-C', repoRoot, 'show', '7633d24:agent-wbs/deploy/compose.prod.yaml']));
    const r = await awbs(state, prefix, ['rehearsal', 'http', '--compose', oldCompose, '--image-tag', '827b06c'], { ...runner, REHEARSAL_HOME: join(root, 'rv-rh-home') });
    // 가짜 docker에는 827b06c 이미지가 없으므로 이미지 확인에서 멈춘다 → 쓴 꼬리표가 옛 꼬리표임을 보여 준다
    expect(r.code).toBe(3);
    expect(r.out).toContain('awbs-app:827b06c');
    expect(await calls(state)).not.toMatch(/docker compose/);
  }, 60_000);

  test('P2-4 설치판 rehearsal: Runner 코드가 없으면 DB 작업 전에 멈춘다', async () => {
    const state = await newState('rv-rh-runner');
    const prefix = join(root, 'p-rv-rh-runner');
    expect((await install(state, prefix, ['--new-secrets'])).code).toBe(0);
    await rm(join(state, 'calls'), { force: true });
    const r = await awbs(state, prefix, ['rehearsal', 'tls']);
    expect(r.code).toBe(2);
    expect(r.out).toContain('리허설에 쓸 Runner 코드가 없습니다');
    expect(r.out).toContain(join(prefix, 'agent-runner/current'));
    expect(await calls(state)).not.toMatch(/docker (compose|run|volume)/);
  }, 60_000);
});

describe('리뷰 P1-2 인증서 묶음 교체는 쓰기·바꾸기 실패에도 섞이지 않는다', () => {
  const tlsDigest = async (P: string) => {
    const out: string[] = [];
    for (const f of ['ca.crt', 'web.crt', 'web.key', 'api.crt', 'api.key', 'db.crt', 'db.key']) out.push(execFileSync('sha256sum', [join(P, 'etc/tls', f)]).toString().split(' ')[0] ?? '');
    out.push(execFileSync('sha256sum', [join(P, 'share/ca.crt')]).toString().split(' ')[0] ?? '');
    return out.join(' ');
  };

  test('renew-cert: web.key 쓰기 실패·폴더 넣기 실패 → 교체 전 그대로, preflight 통과, 다시 하면 성공', async () => {
    const state = await newState('rv-renew');
    const prefix = join(root, 'p-rv-renew');
    expect((await install(state, prefix, ['--new-secrets'])).code).toBe(0);
    const P = join(prefix, 'agent-wbs');
    const before = await tlsDigest(P);
    const fresh = join(root, 'rv-renew-new');
    makeCerts(fresh, { CA_DIR: certs });
    const w = await awbs(state, prefix, ['renew-cert', fresh], { FAKE_FAIL_INSTALL_MATCH: 'web.key' });
    expect(w.code, w.out).not.toBe(0);
    expect(w.out).toContain('교체 전 상태 그대로');
    expect(await tlsDigest(P)).toBe(before);
    expect((await awbs(state, prefix, ['preflight'])).code).toBe(0);
    await rm(join(state, 'count-mv'), { force: true });
    const m = await awbs(state, prefix, ['renew-cert', fresh], { FAKE_FAIL_MV_MATCH: '/etc/tls' });
    expect(m.code).not.toBe(0);
    expect(await tlsDigest(P)).toBe(before);
    expect((await awbs(state, prefix, ['preflight'])).code).toBe(0);
    expect((await readdir(join(P, 'etc'))).filter((n) => n.startsWith('.tls.'))).toEqual([]);
    const ok = await awbs(state, prefix, ['renew-cert', fresh]);
    expect(ok.code, ok.out).toBe(0);
    expect(await readFile(join(P, 'etc/tls/web.key'))).toEqual(await readFile(join(fresh, 'web.key')));
    expect((await awbs(state, prefix, ['preflight'])).code).toBe(0);
  }, 60_000);

  test('replace-ca: share/ca.crt·Runner CA 바꾸기 실패 → etc/tls·share·Runner CA 모두 옛 CA로 되돌림', async () => {
    const state = await newState('rv-replace');
    const prefix = join(root, 'p-rv-replace');
    expect((await install(state, prefix, ['--new-secrets'])).code).toBe(0);
    const P = join(prefix, 'agent-wbs');
    await mkdir(join(prefix, 'agent-runner/etc'), { recursive: true });
    await cp(join(certs, 'ca.crt'), join(prefix, 'agent-runner/etc/ca.crt'));
    const before = await tlsDigest(P);
    const runnerBefore = await readFile(join(prefix, 'agent-runner/etc/ca.crt'));
    const next = join(root, 'rv-replace-next');
    makeCerts(next);
    const thumb = (f: string) => execFileSync('openssl', ['x509', '-in', f, '-noout', '-fingerprint', '-sha1']).toString().split('=')[1]?.replace(/[:\s]/g, '') ?? '';
    const args = ['replace-ca', next, '--new-thumbprint', thumb(join(next, 'ca.crt')), '--old-thumbprint', thumb(join(certs, 'ca.crt'))];
    for (const match of ['share/ca.crt', 'agent-runner/etc/ca.crt']) {
      await rm(join(state, 'count-mv'), { force: true });
      const r = await awbs(state, prefix, args, { FAKE_FAIL_MV_MATCH: match });
      expect(r.code, `${match} ${r.out}`).not.toBe(0);
      expect(r.out).toContain('교체 전 상태 그대로');
      expect(await tlsDigest(P)).toBe(before);
      expect(await readFile(join(prefix, 'agent-runner/etc/ca.crt'))).toEqual(runnerBefore);
      expect((await awbs(state, prefix, ['preflight'])).code).toBe(0);
    }
    const w = await awbs(state, prefix, args, { FAKE_FAIL_INSTALL_MATCH: 'agent-runner/etc/ca.crt.new' });
    expect(w.code).not.toBe(0);
    expect(await tlsDigest(P)).toBe(before);
    const ok = await awbs(state, prefix, args);
    expect(ok.code, ok.out).toBe(0);
    for (const f of [join(P, 'etc/tls/ca.crt'), join(P, 'share/ca.crt'), join(prefix, 'agent-runner/etc/ca.crt')]) {
      expect(await readFile(f)).toEqual(await readFile(join(next, 'ca.crt')));
    }
  }, 60_000);
});

describe('리뷰 P1-3 업그레이드 적용 실패 뒤 재실행은 적용을 다시 한다', () => {
  test('reload 실패 → 다시 실행하면 reload·health를 다시 하고, 끝나야 「바뀐 것 0」', async () => {
    const state = await newState('rv-upgrade');
    const prefix = join(root, 'p-rv-upgrade');
    const P = join(prefix, 'agent-wbs');
    expect((await install(state, prefix, ['--new-secrets'])).code).toBe(0);
    await mkdir(join(state, 'active'), { recursive: true });
    await writeFile(join(state, 'active/agent-wbs.service'), '');
    await writeFile(join(repo, 'docs/ops/rv-upgrade.md'), 'x\n');
    const v2 = commit('rv upgrade');
    const reloads = async () => ((await calls(state)).match(/systemctl reload agent-wbs\.service/g) ?? []).length;
    const first = await install(state, prefix, ['--skip-backup'], { FAKE_SYSTEMCTL_FAIL: 'reload:1' });
    expect(first.code).not.toBe(0);
    expect(first.out).toContain('reload 실패');
    expect(await readlink(join(P, 'current'))).toBe(`releases/${v2}`);
    expect(existsSync(join(P, 'var/apply-pending'))).toBe(true);
    expect(await reloads()).toBe(1);
    // 다시 실행: reload는 되지만 health(https) 접속이 없어 실패 → 여전히 대기
    const second = await install(state, prefix, ['--skip-backup']);
    expect(second.code).not.toBe(0);
    expect(second.out).toContain('적용');
    expect(second.out).toContain('health 확인 실패');
    expect(second.out).not.toContain('완료: 바뀐 것 0 개');
    expect(await reloads()).toBe(2);
    expect(existsSync(join(P, 'var/apply-pending'))).toBe(true);
    // health가 되는 상태(가짜 curl)로 다시: 적용 완료, 표식 지움
    const okBin = join(root, 'curl-ok-bin');
    await mkdir(okBin, { recursive: true });
    await writeFile(join(okBin, 'curl'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const okEnv = { PATH: `${okBin}:${join(fixtures, 'fake-bin')}:/usr/local/bin:/usr/bin:/bin` };
    const third = await install(state, prefix, ['--skip-backup'], okEnv);
    expect(third.code, third.out).toBe(0);
    expect(third.out).toContain('새 판 적용');
    expect(await reloads()).toBe(3);
    expect(existsSync(join(P, 'var/apply-pending'))).toBe(false);
    const fourth = await install(state, prefix, ['--skip-backup'], okEnv);
    expect(fourth.out).toContain('완료: 바뀐 것 0 개');
    expect(await reloads()).toBe(3);
    await rm(join(state, 'active/agent-wbs.service'));
  }, 60_000);

  test('daemon-reload 실패 뒤 다시 실행하면 daemon-reload를 다시 부른다', async () => {
    const state = await newState('rv-daemon');
    const prefix = join(root, 'p-rv-daemon');
    const first = await install(state, prefix, ['--new-secrets'], { FAKE_SYSTEMCTL_FAIL: 'daemon-reload:1' });
    expect(first.code).not.toBe(0);
    const n1 = ((await calls(state)).match(/systemctl daemon-reload/g) ?? []).length;
    const second = await install(state, prefix, ['--new-secrets']);
    expect(second.code, second.out).toBe(0);
    expect(((await calls(state)).match(/systemctl daemon-reload/g) ?? []).length).toBe(n1 + 1);
    expect(await calls(state)).toContain('systemctl enable agent-wbs.service');
  }, 60_000);
});

describe('리뷰 P2-5 처음 설치 중 비밀·인증서 쓰기 실패 → 아무것도 남기지 않고 같은 명령으로 재개', () => {
  test('비밀 두 번째 파일·인증서 키 쓰기 실패 뒤 다시 실행하면 성공(가져온 비밀은 원본과 같음)', async () => {
    const state = await newState('rv-partial');
    const prefix = join(root, 'p-rv-partial');
    const P = join(prefix, 'agent-wbs');
    const a = await install(state, prefix, [], { FAKE_FAIL_INSTALL_MATCH: '/db-app-password' });
    expect(a.code).not.toBe(0);
    expect(a.out).toContain('같은 명령으로 다시 실행하세요');
    expect(existsSync(join(P, 'etc/secrets'))).toBe(false);
    expect((await readdir(join(P, 'etc'))).filter((n) => n.startsWith('.'))).toEqual([]);
    const b = await install(state, prefix, [], { FAKE_FAIL_INSTALL_MATCH: '/api.key' });
    expect(b.code).not.toBe(0);
    expect(existsSync(join(P, 'etc/secrets/secret-key'))).toBe(true);
    expect(existsSync(join(P, 'etc/tls'))).toBe(false);
    const c = await install(state, prefix);
    expect(c.code, c.out).toBe(0);
    for (const f of ['db-password', 'db-app-password', 'secret-key']) {
      expect(await readFile(join(P, 'etc/secrets', f))).toEqual(await readFile(join(oldSecrets, 'secrets', f)));
    }
    expect(await mode(join(P, 'etc/secrets'))).toBe('750');
    expect(await mode(join(P, 'etc/tls'))).toBe('750');
    expect((await install(state, prefix)).out).toContain('완료: 바뀐 것 0 개');
  }, 60_000);
});

describe('별도 관찰: 리허설 API 본문 대조(json-same.mjs)', () => {
  const same = (a: string, b: string) => sh(process.execPath, [join(repoRoot, 'agent-wbs/deploy/json-same.mjs'), a, b], { PATH: '/usr/bin:/bin' });
  test('같으면 0, 다르면 1, JSON이 아니면 2(서로 다른 HTML 둘도 「같음」이 아님)', async () => {
    const d = await mkdtemp(join(root, 'json-'));
    const f = (n: string, body: string) => { const p = join(d, n); return writeFile(p, body).then(() => p); };
    const a = await f('a_api_project.json', '{"x":1,"y":[1,2]}');
    const b = await f('b_api_project.json', '{"y":[1,2],"x":1}');
    const c = await f('c_api_project.json', '{"x":2,"y":[1,2]}');
    const h1 = await f('h1.json', '<html>502 one</html>');
    const h2 = await f('h2.json', '<html>502 two</html>');
    expect((await same(a, a)).code).toBe(0);
    expect((await same(a, c)).code).toBe(1);
    expect((await same(h1, h2)).code).toBe(2);
    expect((await same(a, h1)).code).toBe(2);
    // /api/schedule은 at·plannedPct만 빼고 비교
    const s1 = await f('s1_api_schedule.json', '{"at":"1","rows":[{"plannedPct":1,"id":"a"}]}');
    const s2 = await f('s2_api_schedule.json', '{"at":"2","rows":[{"plannedPct":9,"id":"a"}]}');
    expect((await same(s1, s2)).code).toBe(0);
    expect(b).toBeTruthy();
  }, 60_000);
});
