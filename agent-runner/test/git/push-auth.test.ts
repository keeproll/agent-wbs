// 2026-11-30 운영(TASK-0001 ATT-0001-1): 개발 시도는 성공했지만 Task 브랜치 push가 GitHub 인증 없이 나가
// 「git push 실패(종료 코드 128): 원격 저장소 인증 실패」로 멈췄다(시험 저장소는 private).
// 원인: pushCommit은 호출부가 인증을 따로 넘겨야만 붙였고, 두 호출부(Task 검사·통합 큐)는 넘기지 않았다.
// 이 시험은 인증 헤더가 없으면 401을 주는 로컬 HTTPS 원격(실제 git http-backend)으로 원격 명령 전부를 확인한다.
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer as httpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { authHeaderKey, GitRepository, remoteCommand, setGitAudit, type PushGate } from '../../src/git/repository.ts';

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
  const denied: string[] = []; const lfsRequests: string[] = []; const payload = Buffer.from('abc'); const oid = createHash('sha256').update(payload).digest('hex');
  const server = httpsServer({ key: await readFile(join(root, 'key')), cert: await readFile(join(root, 'cert')) }, (req, res) => {
    const url = new URL(req.url ?? '', 'https://localhost');
    if (req.headers.authorization !== AUTH) {
      denied.push(`${req.method ?? ''} ${url.pathname}`);
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="GitHub"' }); res.end(); req.resume(); return;
    }
    if (url.pathname.endsWith('/info/lfs/objects/batch')) {
      lfsRequests.push('batch');
      res.writeHead(200, { 'content-type': 'application/vnd.git-lfs+json' });
      res.end(JSON.stringify({ transfer: 'basic', objects: [{ oid, size: payload.length, actions: { download: { href: `https://${req.headers.host}/object/${oid}` } } }] }));
      req.resume(); return;
    }
    if (url.pathname === `/object/${oid}`) {
      lfsRequests.push('object'); res.writeHead(200); res.end(payload); req.resume(); return;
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
  return { root, source, remote, url: record.source, branch, next, denied, oid, lfsRequests,
    open: (authorization?: () => Promise<string>) => GitRepository.open(join(root, 'runner'), 'p', authorization ? { authorization } : {}),
    close: async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); execFileSync('chmod', ['-R', 'u+rwX', root]); await rm(root, { recursive: true, force: true }); } };
}


async function assertNoCredential(directory: string): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await assertNoCredential(path);
    else if (entry.isFile()) {
      const data = await readFile(path);
      // 값이 아니라 참·거짓만 검사한다(새면 값을 출력하지 않도록).
      expect(data.includes(Buffer.from(FAKE)), `raw credential persisted at ${path}`).toBe(false);
      expect(data.includes(Buffer.from(AUTH)), `encoded credential persisted at ${path}`).toBe(false);
    }
  }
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

test('실제 LFS 목록·파일 받기는 인증을 쓰고, 인증을 파일·작업 폴더 설정에 남기지 않는다(Codex 리뷰)', async () => {
  const r = await privateRemote();
  try {
    await mkdir(join(r.source, 'prototype'));
    await writeFile(join(r.source, 'prototype/big.bin'), `version https://git-lfs.github.com/spec/v1\noid sha256:${r.oid}\nsize 3\n`);
    git(r.source, 'add', '-A'); git(r.source, 'commit', '-m', 'lfs');
    const commit = git(r.source, 'rev-parse', 'HEAD');
    const repo = await r.open(async () => AUTH);
    git(repo.path, 'fetch', '-q', r.source, r.branch);
    const input = await repo.checkoutInput('review-lfs', commit);
    expect(await readFile(join(input, 'prototype/big.bin'), 'utf8')).toBe('abc');
    expect(r.lfsRequests).toEqual(['batch', 'object']);
    expect(r.denied).toEqual([]);
    const worktree = await repo.createWorktree('review-work', 'agent/review', commit);
    const config = git(worktree, 'config', '--local', '--list');
    expect(config.includes('extraheader')).toBe(false);
    expect(config.includes('remote.')).toBe(false);
    await assertNoCredential(join(r.root, 'runner'));
  } finally { await r.close(); }
}, 30_000);

test('LFS 실패·push 기록에도 인증이 남지 않는다(Codex 리뷰)', async () => {
  const r = await privateRemote();
  try {
    const repo = await r.open(async () => AUTH);
    await repo.pushCommit(r.next, r.branch, gate);
    await mkdir(join(r.source, 'prototype'));
    await writeFile(join(r.source, 'prototype/missing.bin'), `version https://git-lfs.github.com/spec/v1\noid sha256:${'b'.repeat(64)}\nsize 3\n`);
    git(r.source, 'add', '-A'); git(r.source, 'commit', '-m', 'missing');
    const commit = git(r.source, 'rev-parse', 'HEAD');
    git(repo.path, 'fetch', '-q', r.source, r.branch);
    await expect(repo.checkoutInput('review-missing', commit)).rejects.toThrow();
    await assertNoCredential(join(r.root, 'runner'));
  } finally { await r.close(); }
}, 30_000);

test('LFS 인증 거절(만료된 자격)은 「인증 실패」로 분류된다(Codex 리뷰 P2-3)', async () => {
  const r = await privateRemote();
  try {
    await mkdir(join(r.source, 'prototype'));
    await writeFile(join(r.source, 'prototype/big.bin'), `version https://git-lfs.github.com/spec/v1\noid sha256:${r.oid}\nsize 3\n`);
    git(r.source, 'add', '-A'); git(r.source, 'commit', '-m', 'lfs');
    const commit = git(r.source, 'rev-parse', 'HEAD');
    const repo = await r.open(async () => 'Basic expired-fake-only');
    git(repo.path, 'fetch', '-q', r.source, r.branch);
    await expect(repo.checkoutInput('review-expired', commit)).rejects.toMatchObject({ kind: 'auth' });
  } finally { await r.close(); }
}, 30_000);

test('저장소 .lfsconfig가 가리키는 다른 LFS 서버에는 GitHub 인증을 보내지 않는다(Codex 리뷰 P1)', async () => {
  const r = await privateRemote();
  let credentialReceived = false, requests = 0;
  const external = httpsServer({ key: await readFile(join(r.root, 'key')), cert: await readFile(join(r.root, 'cert')) }, (req, res) => {
    requests++;
    credentialReceived ||= req.headers.authorization === AUTH;
    if ((req.url ?? '').endsWith('/objects/batch')) {
      res.writeHead(200, { 'content-type': 'application/vnd.git-lfs+json' });
      res.end(JSON.stringify({ transfer: 'basic', objects: [{ oid: r.oid, size: 3, actions: { download: { href: `https://${req.headers.host}/object` } } }] }));
    } else { res.writeHead(200); res.end('abc'); }
    req.resume();
  });
  await new Promise<void>((resolve) => external.listen(0, '127.0.0.1', resolve));
  const addr = external.address(); if (!addr || typeof addr === 'string') throw new Error('port');
  try {
    await mkdir(join(r.source, 'prototype'));
    await writeFile(join(r.source, 'prototype/big.bin'), `version https://git-lfs.github.com/spec/v1\noid sha256:${r.oid}\nsize 3\n`);
    await writeFile(join(r.source, '.lfsconfig'), `[lfs]\nurl = https://127.0.0.1:${String(addr.port)}/external/lfs\n`);
    git(r.source, 'add', '-A'); git(r.source, 'commit', '-m', 'external lfs');
    const commit = git(r.source, 'rev-parse', 'HEAD');
    git(r.source, 'push', '-q', r.remote, `${commit}:refs/heads/main`);
    // 운영과 같이 https 원격에서 clone한다(로컬 경로 원격이면 인증을 아예 붙이지 않아 이 시험이 그냥 통과한다).
    const repo = await GitRepository.clone(join(r.root, 'runner-external'), 'p', r.url, { authorization: async () => AUTH });
    const input = await repo.checkoutInput('review-external-lfs', commit);
    expect(await readFile(join(input, 'prototype/big.bin'), 'utf8')).toBe('abc');
    expect(requests).toBeGreaterThan(0);
    expect(credentialReceived, 'GitHub credential reached a separate LFS server').toBe(false);
    // 같은 원격(GitHub 자리)의 clone은 인증을 받아 성공했다(헤더를 아예 빼서 통과한 것이 아님).
    expect(r.denied).toEqual([]);
  } finally {
    external.closeAllConnections(); await new Promise<void>((resolve) => external.close(() => resolve()));
    await r.close();
  }
}, 30_000);

test('인증 헤더 설정 이름은 등록된 https 원격의 주소(스킴·호스트·포트)로 한정한다', () => {
  expect(authHeaderKey('https://github.com/o/r')).toBe('http.https://github.com/.extraHeader');
  expect(authHeaderKey('https://127.0.0.1:8443/remote.git')).toBe('http.https://127.0.0.1:8443/.extraHeader');
  expect(authHeaderKey('/tmp/local/remote.git')).toBeNull();
  expect(() => authHeaderKey('https://user:pw@github.com/o/r')).toThrow();
});
