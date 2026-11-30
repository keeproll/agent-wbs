// PR #48 Codex 재리뷰(review-codex-2.md)의 재현 시험을 옮겼다. 인증 헤더가 등록 원격과 같은 주소(origin)에만 가는지,
// 같은 주소면 표기(대문자 호스트·포트 앞의 0)가 달라도 인증이 붙는지, 리다이렉트·LFS 이동으로 다른 서버에 새지 않는지 본다.
// 인증 값은 모두 시험용 가짜 값이고, 수신 여부(참·거짓)만 검사한다.
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as httpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { authHeaderKey, GitRepository, setGitAudit } from '../../src/git/repository.ts';

const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
const git = (cwd: string, ...args: string[]) => execFileSync(realGit, ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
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
  const transfer: { batchRedirect?: string; objectRedirect?: string; downloadHref?: string; gitRedirect?: string } = {}; const denied: string[] = []; const lfsRequests: string[] = []; const payload = Buffer.from('abc'); const oid = createHash('sha256').update(payload).digest('hex');
  const server = httpsServer({ key: await readFile(join(root, 'key')), cert: await readFile(join(root, 'cert')) }, (req, res) => {
    const url = new URL(req.url ?? '', 'https://localhost');
    if (req.headers.authorization !== AUTH) {
      denied.push(`${req.method ?? ''} ${url.pathname}`);
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="GitHub"' }); res.end(); req.resume(); return;
    }
    if (url.pathname.startsWith('/redirect.git') && transfer.gitRedirect) {
      res.writeHead(307, { location: transfer.gitRedirect + url.pathname + url.search }); res.end(); req.resume(); return;
    }
    if (url.pathname.endsWith('/info/lfs/objects/batch')) {
      lfsRequests.push('batch');
      if (transfer.batchRedirect) { res.writeHead(307, { location: transfer.batchRedirect }); res.end(); req.resume(); return; }
      res.writeHead(200, { 'content-type': 'application/vnd.git-lfs+json' });
      res.end(JSON.stringify({ transfer: 'basic', objects: [{ oid, size: payload.length, actions: { download: { href: transfer.downloadHref ?? `https://${req.headers.host}/object/${oid}` } } }] }));
      req.resume(); return;
    }
    if (url.pathname === `/object/${oid}`) {
      lfsRequests.push('object'); if (transfer.objectRedirect) { res.writeHead(302, { location: transfer.objectRedirect }); res.end(); req.resume(); return; } res.writeHead(200); res.end(payload); req.resume(); return;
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
  return { root, source, remote, transfer, url: record.source, branch, next, denied, oid, lfsRequests,
    open: (authorization?: () => Promise<string>) => GitRepository.open(join(root, 'runner'), 'p', authorization ? { authorization } : {}),
    close: async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); execFileSync('chmod', ['-R', 'u+rwX', root]); await rm(root, { recursive: true, force: true }); } };
}



async function externalServer(r: Awaited<ReturnType<typeof privateRemote>>) {
  const seen: { auth: boolean; path: string }[] = [];
  const server = httpsServer({ key: await readFile(join(r.root, 'key')), cert: await readFile(join(r.root, 'cert')) }, (req, res) => {
    seen.push({ auth: req.headers.authorization === AUTH, path: req.url ?? '' });
    if ((req.url ?? '').includes('batch')) {
      res.writeHead(200, { 'content-type': 'application/vnd.git-lfs+json' });
      res.end(JSON.stringify({ transfer: 'basic', objects: [{ oid: r.oid, size: 3, actions: { download: { href: `https://${req.headers.host}/download` } } }] }));
    } else { res.writeHead(200); res.end('abc'); }
    req.resume();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address(); if (!addr || typeof addr === 'string') throw new Error('port');
  return { seen, url: `https://127.0.0.1:${addr.port}`, hostnameUrl: `https://localhost:${addr.port}`,
    close: async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); } };
}

async function cloneInput(r: Awaited<ReturnType<typeof privateRemote>>, lfsUrl?: string, cloneUrl = r.url) {
  await mkdir(join(r.source, 'prototype'));
  await writeFile(join(r.source, 'prototype/big.bin'), ['version https://git-lfs.github.com/spec/v1', `oid sha256:${r.oid}`, 'size 3', ''].join('\n'));
  if (lfsUrl) await writeFile(join(r.source, '.lfsconfig'), ['[lfs]', `url = ${lfsUrl}`, ''].join('\n'));
  git(r.source, 'add', '-A'); git(r.source, 'commit', '-m', 'review-lfs');
  const commit = git(r.source, 'rev-parse', 'HEAD');
  git(r.source, 'push', '-q', r.remote, `${commit}:refs/heads/main`);
  const repo = await GitRepository.clone(join(r.root, 'runner-review'), 'p', cloneUrl, { authorization: async () => AUTH });
  const input = await repo.checkoutInput('in', commit);
  expect(await readFile(join(input, 'prototype/big.bin'), 'utf8')).toBe('abc');
  expect(r.denied).toEqual([]);
}

test.each(['different-port', 'different-host', 'different-host-uppercase'] as const)('다른 LFS 서버(%s)는 .lfsconfig로 가리켜도 인증을 받지 않는다', async mode => {
  const r = await privateRemote(), ext = await externalServer(r);
  try {
    const endpoint = mode === 'different-port' ? ext.url : mode === 'different-host' ? ext.hostnameUrl : ext.hostnameUrl.replace('localhost', 'LOCALHOST');
    await cloneInput(r, endpoint + '/elsewhere/lfs');
    expect(ext.seen.length).toBeGreaterThan(0);
    expect(ext.seen.some(x => x.auth), `credential reached external ${mode}`).toBe(false);
  } finally { await ext.close(); await r.close(); }
}, 30000);

test('등록 원격과 같은 주소(origin)의 다른 경로 LFS는 인증을 받는다(의도한 범위)', async () => {
  const r = await privateRemote();
  try {
    await cloneInput(r, new URL('/other/repository/info/lfs', r.url).href);
    expect(r.lfsRequests).toEqual(['batch', 'object']);
  } finally { await r.close(); }
}, 30000);

test('등록 주소의 호스트를 대문자로 적어도 같은 서버의 LFS 받기에 인증이 붙는다(재리뷰 P2)', async () => {
  const r = await privateRemote();
  try {
    await cloneInput(r, undefined, r.url.replace('127.0.0.1', 'LOCALHOST'));
    expect(r.lfsRequests).toEqual(['batch', 'object']);
  } finally { await r.close(); }
}, 30000);

test('소문자 호스트로 등록한 원격의 LFS 받기는 인증이 붙는다', async () => {
  const r = await privateRemote();
  try { await cloneInput(r, undefined, r.url.replace('127.0.0.1', 'localhost')); }
  finally { await r.close(); }
}, 30000);

test('.lfsconfig가 같은 서버를 대문자 호스트로 적어도 인증이 붙는다(재리뷰 P2)', async () => {
  const r = await privateRemote();
  try {
    await cloneInput(r, new URL('/other/repository/info/lfs', r.url).href.replace('127.0.0.1', 'LOCALHOST'), r.url.replace('127.0.0.1', 'localhost'));
  } finally { await r.close(); }
}, 30000);

test.each(['batch-port', 'batch-host', 'download-port', 'download-host', 'download-direct-port', 'download-direct-host'] as const)('LFS 이동·내려받기 주소(%s)가 다른 서버면 인증을 넘기지 않는다', async mode => {
  const r = await privateRemote(), ext = await externalServer(r);
  try {
    if (mode === 'batch-port') r.transfer.batchRedirect = ext.url + '/lfs/objects/batch';
    if (mode === 'batch-host') r.transfer.batchRedirect = ext.hostnameUrl + '/lfs/objects/batch';
    if (mode === 'download-port') r.transfer.objectRedirect = ext.url + '/download';
    if (mode === 'download-host') r.transfer.objectRedirect = ext.hostnameUrl + '/download';
    if (mode === 'download-direct-port') r.transfer.downloadHref = ext.url + '/download';
    if (mode === 'download-direct-host') r.transfer.downloadHref = ext.hostnameUrl + '/download';
    await cloneInput(r);
    expect(ext.seen.length).toBeGreaterThan(0);
    expect(ext.seen.some(x => x.auth), `credential reached external ${mode}`).toBe(false);
  } finally { await ext.close(); await r.close(); }
}, 30000);

test('인증 범위 이름은 대소문자·기본 포트·포트 앞의 0을 정규화하고 다른 호스트·포트와 구분한다', () => {
  expect(authHeaderKey('https://GITHUB.COM:443/o/r')).toBe(authHeaderKey('https://github.com/o/r'));
  expect(authHeaderKey('https://github.com:00443/elsewhere')).toBe(authHeaderKey('https://github.com/o/r'));
  expect(authHeaderKey('https://github.com:8443/o/r')).not.toBe(authHeaderKey('https://github.com/o/r'));
  expect(authHeaderKey('https://github.com.evil.example/o/r')).not.toBe(authHeaderKey('https://github.com/o/r'));
  expect(authHeaderKey('https://evil.github.com/o/r')).not.toBe(authHeaderKey('https://github.com/o/r'));
});

test('.lfsconfig가 같은 서버를 포트 앞에 0을 붙여 적어도 인증이 붙는다(재리뷰 P2)', async () => {
  const r = await privateRemote();
  try {
    const address = new URL(r.url);
    await cloneInput(r, `https://${address.hostname}:0${address.port}/other/repository/info/lfs`);
  } finally { await r.close(); }
}, 30000);

test.each(['port', 'host'] as const)('git clone이 다른 %s로 리다이렉트되면 그 서버에 인증을 보내지 않는다(재리뷰 P1)', async mode => {
  const r = await privateRemote(), ext = await externalServer(r);
  try {
    r.transfer.gitRedirect = mode === 'port' ? ext.url : ext.hostnameUrl;
    await expect(GitRepository.clone(join(r.root, 'runner-redirect'), 'p', new URL('/redirect.git', r.url).href, { authorization: async () => AUTH })).rejects.toThrow();
    expect(ext.seen.some(x => x.auth), `credential reached clone redirect ${mode}`).toBe(false);
  } finally { await ext.close(); await r.close(); }
}, 30000);
