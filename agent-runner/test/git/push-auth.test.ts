// 2026-11-30 운영(TASK-0001 ATT-0001-1): 개발 시도는 성공했지만 Task 브랜치 push가 GitHub 인증 없이 나가
// 「git push 실패(종료 코드 128): 원격 저장소 인증 실패」로 멈췄다(시험 저장소는 private).
// 원인: pushCommit은 호출부가 인증을 따로 넘겨야만 붙였고, 두 호출부(Task 검사·통합 큐)는 넘기지 않았다.
// 이 시험은 인증 헤더가 없으면 401을 주는 로컬 HTTPS 원격(실제 git http-backend)으로 원격 명령 전부를 확인한다.
import { execFileSync, spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as httpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { GitRepository, remoteCommand, setGitAudit, type PushGate } from '../../src/git/repository.ts';

const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
const git = (cwd: string, ...args: string[]) => execFileSync(realGit, ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
const gate: PushGate = Object.assign(async () => undefined, { signal: undefined });
/** 시험용 가짜 자격(실제 토큰 아님). 이 값이 명령 인자에 나오면 안 된다. */
const FAKE = 'fake-test-token-not-real';
const AUTH = `Basic ${Buffer.from(`x-access-token:${FAKE}`).toString('base64')}`;

afterEach(() => { vi.unstubAllEnvs(); setGitAudit(undefined); });

/** 인증 헤더가 정확히 AUTH일 때만 git http-backend로 넘기는 HTTPS 원격. 아니면 401(GitHub private 저장소와 같은 반응). */
async function privateRemote() {
  const root = await mkdtemp(join(process.env.AWBS_TEST_TMP ?? tmpdir(), 'push-auth-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-keyout', join(root, 'key'), '-out', join(root, 'cert'), '-days', '1', '-nodes', '-subj', '/CN=localhost'], { stdio: 'ignore' });
  const source = join(root, 'source'), remote = join(root, 'remote.git');
  await mkdir(source); git(source, 'init', '-b', 'main');
  await writeFile(join(source, 'a'), 'old'); git(source, 'add', '-A'); git(source, 'commit', '-m', 'old');
  git(source, 'clone', '--bare', source, remote); git(remote, 'config', 'http.receivepack', 'true');
  const seed = await GitRepository.clone(join(root, 'runner'), 'p', remote);
  const branch = 'agent/task-0001';
  git(source, 'checkout', '-b', branch);
  await writeFile(join(source, 'a'), 'new'); git(source, 'add', '-A'); git(source, 'commit', '-m', 'new');
  const next = git(source, 'rev-parse', 'HEAD');
  git(seed.path, 'fetch', source, branch);
  const denied: string[] = [];
  const server = httpsServer({ key: await readFile(join(root, 'key')), cert: await readFile(join(root, 'cert')) }, (req, res) => {
    const url = new URL(req.url ?? '', 'https://localhost');
    if (req.headers.authorization !== AUTH) {
      denied.push(`${req.method ?? ''} ${url.pathname}`);
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="GitHub"' }); res.end(); req.resume(); return;
    }
    const child = spawn(realGit, ['http-backend'], { env: { ...process.env, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: '1', PATH_INFO: url.pathname,
      QUERY_STRING: url.search.slice(1), REQUEST_METHOD: req.method ?? 'GET', CONTENT_TYPE: req.headers['content-type'] ?? '', REMOTE_USER: 'test' }, stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks: Buffer[] = []; child.stderr.resume(); child.stdout.on('data', (b: Buffer) => chunks.push(b));
    child.on('close', () => {
      const data = Buffer.concat(chunks), split = data.indexOf('\r\n\r\n');
      if (split < 0) { res.writeHead(500); res.end(); return; }
      let status = 200; const headers: Record<string, string> = {};
      for (const line of data.subarray(0, split).toString().split('\r\n')) {
        const n = line.indexOf(':'); if (n < 0) continue;
        const key = line.slice(0, n), value = line.slice(n + 1).trim();
        if (key.toLowerCase() === 'status') status = Number(value.split(' ')[0]); else headers[key] = value;
      }
      res.writeHead(status, headers); res.end(data.subarray(split + 4));
    });
    req.pipe(child.stdin); child.stdin.on('error', () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('port');
  const registration = join(root, 'runner/state/git/p.json');
  const record = JSON.parse(await readFile(registration, 'utf8')) as { source: string };
  record.source = `https://127.0.0.1:${String(address.port)}/remote.git`; await writeFile(registration, JSON.stringify(record));
  // 자체 서명 인증서: 시험 래퍼에서만 TLS 검증을 끈다. 제품 소스·시스템 git 설정은 바꾸지 않는다.
  const bin = join(root, 'bin'); await mkdir(bin);
  // LFS 받기에 인증이 붙었는지는 값이 아니라 「있음」만 기록한다(가짜 값이라도 출력하지 않는 습관).
  await writeFile(join(bin, 'git'), `#!/bin/sh\ncase " $* " in *" lfs fetch "*) echo "lfs-auth=\${GIT_CONFIG_VALUE_0:+yes}" >> '${join(root, 'lfs.log')}';; esac\nexec '${realGit}' -c http.sslVerify=false "$@"\n`);
  await chmod(join(bin, 'git'), 0o700);
  vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
  return { root, source, remote, branch, next, denied,
    open: (authorization?: () => Promise<string>) => GitRepository.open(join(root, 'runner'), 'p', authorization ? { authorization } : {}),
    close: async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); await rm(root, { recursive: true, force: true }); } };
}

test('Task 브랜치 push는 저장소에 설정된 GitHub 인증을 붙여 private 원격에 성공한다(인자에는 자격이 없다)', async () => {
  const r = await privateRemote();
  try {
    const args: string[] = [];
    setGitAudit((_cwd, list) => { args.push(list.join(' ')); });
    const repo = await r.open(async () => AUTH);
    expect(await repo.pushCommit(r.next, r.branch, gate)).toBe('pushed');
    expect(git(r.remote, 'rev-parse', `refs/heads/${r.branch}`)).toBe(r.next);
    expect(r.denied).toEqual([]);
    expect(args.join('\n')).not.toContain(FAKE);
    expect(args.join('\n')).not.toContain(AUTH);
  } finally { await r.close(); }
}, 30_000);

test('중단된 push 재대조(ls-remote)도 같은 인증을 쓴다', async () => {
  const r = await privateRemote();
  try {
    // 중단 기록을 남겨 두면 push 전에 원격 head를 ls-remote로 다시 읽는다.
    await writeFile(join(r.root, 'runner/state/git/p.push-interrupted'), JSON.stringify({ [r.branch]: { commit: r.next, outcome: 'GitPushUnknownError', id: 'x' } }));
    git(r.source, 'push', '-q', r.remote, r.branch);
    const repo = await r.open(async () => AUTH);
    expect(await repo.pushCommit(r.next, r.branch, gate)).toBe('already');
    expect(r.denied).toEqual([]);
  } finally { await r.close(); }
}, 30_000);

test('인증이 설정되지 않은 저장소의 push는 원격이 거절하고 「원격 저장소 인증 실패」로 분류된다', async () => {
  const r = await privateRemote();
  try {
    const repo = await r.open();
    await expect(repo.pushCommit(r.next, r.branch, gate)).rejects.toMatchObject({ kind: 'auth' });
    expect(r.denied.length).toBeGreaterThan(0);
  } finally { await r.close(); }
}, 30_000);

test('fetch·fetchBranch도 같은 인증으로 private 원격을 읽는다', async () => {
  const r = await privateRemote();
  try {
    git(r.source, 'push', '-q', r.remote, r.branch);
    const repo = await r.open(async () => AUTH);
    await repo.fetch();
    expect(await repo.fetchBranch(r.branch)).toBe(r.next);
    expect(r.denied).toEqual([]);
  } finally { await r.close(); }
}, 30_000);

test('입력 사본의 Git LFS 받기도 같은 인증을 붙인다', async () => {
  const r = await privateRemote();
  try {
    await mkdir(join(r.source, 'prototype'));
    await writeFile(join(r.source, 'prototype/big.bin'), `version https://git-lfs.github.com/spec/v1\noid sha256:${'a'.repeat(64)}\nsize 3\n`);
    git(r.source, 'add', '-A'); git(r.source, 'commit', '-m', 'lfs');
    const commit = git(r.source, 'rev-parse', 'HEAD');
    const repo = await r.open(async () => AUTH);
    git(repo.path, 'fetch', '-q', r.source, r.branch);
    // 시험 원격에는 LFS 서버가 없어 받기 자체는 실패한다. 확인할 것은 인증이 붙었는지다.
    await expect(repo.checkoutInput('in-1', commit)).rejects.toThrow();
    expect((await readFile(join(r.root, 'lfs.log'), 'utf8')).trim()).toBe('lfs-auth=yes');
  } finally { await r.close(); }
}, 30_000);

test('원격 명령 판별: 앞의 -c 쌍을 건너뛰고 fetch·ls-remote·push·clone·lfs fetch만 원격으로 본다', () => {
  expect(remoteCommand(['push', '--no-verify', '--', 'https://github.com/o/r', 'a:b'])).toBe(true);
  expect(remoteCommand(['ls-remote', '--heads'])).toBe(true);
  expect(remoteCommand(['-c', 'remote.origin.url=https://github.com/o/r', 'lfs', 'fetch', 'origin', 'x'])).toBe(true);
  expect(remoteCommand(['-c', 'init.templateDir=', 'clone', '--bare'])).toBe(true);
  expect(remoteCommand(['fetch', '--prune'])).toBe(true);
  expect(remoteCommand(['lfs', 'version'])).toBe(false);
  expect(remoteCommand(['rev-parse', 'HEAD'])).toBe(false);
  expect(remoteCommand(['-c', 'x=push', 'show'])).toBe(false);
});
