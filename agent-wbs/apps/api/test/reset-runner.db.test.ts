// 2026-11-29 운영 회귀 시험: 「등록 취소(초기화)」 뒤 Runner가 새 epoch로 넘어가지 못했다.
// 원인: 정리(reset-cleanup)가 private 저장소를 GitHub 인증 없이 fetch해 매번 failed → 서버는 failed, Runner는 5초마다 같은 실패를 반복하고
// 다른 보고는 옛 epoch로 409 EPOCH_MISMATCH를 반복했다.
// 이 시험은 실제 API 서버·DB·RunnerApp·가짜 GitHub·인증이 필요한 실제 HTTPS git 원격(git http-backend)·가짜 CLI로 초기화를 끝까지 돈다.
// 유료 CLI는 부르지 않는다(유료 호출 한도 0, CLI는 probe 가짜).
import { createPool, recreateTestDatabase, runMigrations, seedSystem } from '@awbs/db';
import { createCipheriv, randomBytes } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as httpsServer, type Server } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, inject, test, vi } from 'vitest';
import { buildApp, TEST_PIN } from './pin-fixture.ts';
import { installRunner } from '../src/runner/routes.ts';
import { installProjectRunner } from '../src/project/runner-routes.ts';
import { registerRunnerMessageRoutes } from '../src/messages/routes.ts';
import { issueRunnerToken } from '../src/platform/credentials.ts';
import { RunnerApp } from '../../../../agent-runner/src/app.ts';
import { createApiClient } from '../../../../agent-runner/src/api/client.ts';
import { Secret } from '../../../../agent-runner/src/security/secret.ts';
import { State } from '../../../../agent-runner/src/state/state.ts';
import { GitRepository } from '../../../../agent-runner/src/git/repository.ts';
import { repositoryIdFor } from '../../../../agent-runner/src/git/identity.ts';
import { startFakeGitHub } from '../../../../agent-runner/test/fakes/github/server.ts';
import { GitHubModel } from '../../../../agent-runner/test/fakes/github/model.ts';
import { probe, testHostSources } from '../../../../agent-runner/test/jobs/queued-harness.ts';

const db = new URL(inject('testDatabaseUrl')); db.pathname += '_reset_runner';
const owner = createPool(db.href, { max: 4, onError: () => undefined });
const appDb = new URL(db); appDb.searchParams.set('options', '-c role=awbs_app');
const pool = createPool(appDb.href, { max: 12, onError: () => undefined });
const GITHUB_TOKEN = 'fake-github';
const AUTH = `Basic ${Buffer.from(`x-access-token:${GITHUB_TOKEN}`).toString('base64')}`;
const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
const git = (cwd: string, ...args: string[]) => execFileSync(realGit, ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgSign=false', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();

let root = '', state: State | undefined, server: ReturnType<typeof buildApp> | undefined, github: Awaited<ReturnType<typeof startFakeGitHub>> | undefined;
let remoteServer: Server | undefined, running: Promise<void> | undefined;
const stop = new AbortController();

beforeAll(async () => {
  await recreateTestDatabase(db.href); await runMigrations(owner); await seedSystem(owner);
  root = await mkdtemp(join(process.env.AWBS_TEST_TMP ?? tmpdir(), 'reset-runner-'));
}, 60_000);
afterAll(async () => {
  stop.abort(); await running?.catch(() => undefined);
  await server?.close(); await github?.close(); await state?.close();
  remoteServer?.closeAllConnections(); await new Promise<void>((resolve) => { if (remoteServer) remoteServer.close(() => resolve()); else resolve(); });
  await pool.end(); await owner.end(); vi.unstubAllEnvs();
  if (root) await rm(root, { recursive: true, force: true });
});

/** 인증 헤더가 없으면 401을 주는 실제 git smart HTTP 원격(private GitHub 저장소 흉내). `failFetches`만큼 다음 fetch를 401(토큰 거절)로 거절한다. */
async function privateRemote(dir: string) {
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-keyout', join(dir, 'key'), '-out', join(dir, 'cert'), '-days', '1', '-nodes', '-subj', '/CN=localhost'], { stdio: 'ignore' });
  const log = { authorized: 0, unauthorized: 0, failed: 0 };
  const control = { failFetches: 0 };
  const s = httpsServer({ key: await readFile(join(dir, 'key')), cert: await readFile(join(dir, 'cert')) }, (req, res) => {
    const url = new URL(req.url ?? '', 'https://localhost');
    if (req.headers.authorization !== AUTH) {
      log.unauthorized++;
      res.writeHead(401, { 'www-authenticate': 'Basic realm="GitHub"' }).end();
      return;
    }
    log.authorized++;
    if (control.failFetches > 0 && url.pathname.endsWith('/info/refs') && url.searchParams.get('service') === 'git-upload-pack') { control.failFetches--; log.failed++; res.writeHead(401, { 'www-authenticate': 'Basic realm="GitHub"' }).end(); return; }
    const child = spawn(realGit, ['http-backend'], { env: { ...process.env, GIT_PROJECT_ROOT: dir, GIT_HTTP_EXPORT_ALL: '1', PATH_INFO: url.pathname,
      QUERY_STRING: url.search.slice(1), REQUEST_METHOD: req.method ?? 'GET', CONTENT_TYPE: req.headers['content-type'] ?? '', REMOTE_USER: 'x-access-token' }, stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks: Buffer[] = []; child.stderr.resume(); child.stdout.on('data', (b: Buffer) => chunks.push(b));
    child.on('close', () => {
      const data = Buffer.concat(chunks), split = data.indexOf('\r\n\r\n');
      if (split < 0) { res.writeHead(500).end(); return; }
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
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
  const address = s.address(); if (!address || typeof address === 'string') throw new Error('port');
  return { server: s, url: `https://127.0.0.1:${String(address.port)}/remote.git`, log, control };
}

test('초기화 → Runner가 epoch 변경을 알고 인증된 fetch로 정리 → 실패는 이유를 보이고 재시도 → 정리 완료 보고 → 새 epoch로 계속', { timeout: 240_000 }, async () => {
  server = buildApp(pool, false, { origin: 'http://127.0.0.1:3100', lan: false }); installRunner(server, pool); installProjectRunner(server, pool); registerRunnerMessageRoutes(server);
  const apiUrl = await server.listen({ port: 0, host: '127.0.0.1' });
  const origin = 'http://127.0.0.1:3100';
  const login = await server.inject({ method: 'POST', url: '/api/auth/session', headers: { origin }, payload: { method: 'pin', pin: TEST_PIN } });
  const cookie = String(login.headers['set-cookie']).split(';')[0] ?? '';
  const csrf = (await server.inject({ url: '/api/session', headers: { cookie } })).json<{ csrfToken: string }>().csrfToken;
  const lead = (method: 'GET' | 'POST', url: string, payload?: object) => server?.inject({ method, url, headers: { cookie, origin, 'x-csrf-token': csrf }, ...(payload && { payload }) });

  // private 원격 저장소(기준 커밋 = 원격 main → 되돌림 push 불필요).
  const remoteDir = join(root, 'remote'); await mkdir(remoteDir);
  const source = join(root, 'source'); await mkdir(source); git(source, 'init', '-b', 'main');
  for (const path of ['src', 'contracts', '.agentwbs', 'prototype']) { await mkdir(join(source, path)); await writeFile(join(source, path, 'a'), path); }
  git(source, 'add', '-A'); git(source, 'commit', '-m', 'base'); const base = git(source, 'rev-parse', 'HEAD');
  git(source, 'clone', '--bare', source, join(remoteDir, 'remote.git'));
  const remote = await privateRemote(remoteDir); remoteServer = remote.server;
  // 시험용 자체 서명 인증서: 래퍼에서만 TLS 검증을 끈다. 제품 소스와 시스템 git 설정은 바꾸지 않는다.
  const bin = join(root, 'bin'); await mkdir(bin);
  await writeFile(join(bin, 'git'), `#!/bin/sh\nexec '${realGit}' -c http.sslVerify=false "$@"\n`); await chmod(join(bin, 'git'), 0o700);
  vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);

  // Runner 로컬 저장소: 운영과 같이 인증해 clone한 private 저장소.
  const home = join(root, 'runner'); await mkdir(home); state = await State.open(home);
  await GitRepository.clone(home, repositoryIdFor(remote.url), remote.url, { authorization: async () => AUTH });
  const before = { ...remote.log };
  expect(before.authorized).toBeGreaterThan(0);

  await owner.query("insert into projects(name,repo_url,repo_owner,repo_name,base_commit,lead_instruction,phase) values('초기화 시나리오',$1,'o','r',$2,'','active')", [remote.url, base]);
  github = await startFakeGitHub(GITHUB_TOKEN);
  new GitHubModel({ owner: 'o', repo: 'r', private: true, oauthScopes: 'repo' }).install(github);
  const secret = '1'.repeat(64); vi.stubEnv('AWBS_SECRET_KEY', secret);
  const nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm', Buffer.from(secret, 'hex'), nonce);
  const encrypted = Buffer.concat([cipher.update(GITHUB_TOKEN), cipher.final(), cipher.getAuthTag()]);
  await owner.query("insert into secrets(key,ciphertext,nonce,key_version,last4) values('github-token',$1,$2,1,'fake')", [encrypted.toString('base64'), nonce.toString('base64')]);
  await owner.query("insert into github_settings(mode,status,secret_key) values('token','unchecked','github-token') on conflict(singleton) do update set mode='token',status='unchecked',secret_key='github-token'");
  const bearer = await issueRunnerToken(pool, state.snapshot.runnerId, 'fake-public-key');
  const warnings: string[] = [], logs: string[] = [];
  const runner = new RunnerApp({ home, state, api: createApiClient({ baseUrl: apiUrl, token: new Secret(bearer) }), version: 'fake', env: { ...process.env },
    warn: (m) => warnings.push(m), info: (m) => logs.push(m), hostSources: testHostSources(), run: probe, cliRun: probe, cliUpdates: false,
    agentCallLimit: 0, github: { repo: { owner: 'o', repo: 'r' }, mode: 'token', baseUrl: github.url }, inputSource: async () => undefined, inputPrCheck: false,
    cliRegistry: { latest: async () => '1.0.0', install: async () => undefined, probe: async () => undefined },
    execution: { prepare: async () => { throw new Error('시도는 끔'); }, isolation: { name: 'fake', flags: () => [], wrap: (launch) => launch } } });
  running = runner.run(stop.signal); void running.catch(() => undefined);
  await expect.poll(() => runner.runner.ready && runner.reporter.caps !== null, { timeout: 20_000 }).toBe(true);
  // GitHub 연결 확인이 끝나 토큰 공급원이 봉인 자격 증명을 받은 뒤에 초기화한다(운영과 같은 순서).
  await expect.poll(async () => (await owner.query('select status from github_settings where singleton')).rows[0]?.status, { timeout: 15_000 }).toBe('ok');
  // host 보고 전 첫 정책 조회는 CLAIM_REJECTED(시작 경합)로 조회 반복을 60초 쉬게 한다. 정상 5초 주기가 된 뒤 초기화한다.
  await expect.poll(() => runner.runner.policy !== undefined, { timeout: 90_000 }).toBe(true);
  const status = async () => (await owner.query('select r.epoch,r.runner_cleanup_status s,r.finished_at is not null finished,(select cleanup_status from system_state) sys from reset_log r order by epoch desc limit 1')).rows[0];
  const resets = async () => (await lead('GET', '/api/system/resets'))?.json<{ items: { epoch: number; runnerCleanupStatus: string; cleanupFailure: string | null; cleanupFailureKinds: string[]; cleanupAttempts: number }[] }>().items[0];

  // 1) 첫 정리 fetch를 원격이 한 번 인증 거절(401)한다 → failed + 이유 표시 → Runner가 간격을 두고 스스로 다시 시도 → 완료.
  remote.control.failFetches = 1;
  const reset = await lead('POST', '/api/project/reset', { epoch: 1, confirmName: '초기화 시나리오', keepSettings: true });
  expect(reset?.statusCode, reset?.body).toBe(200);
  await expect.poll(status, { timeout: 20_000 }).toMatchObject({ epoch: 2, s: 'failed', finished: false, sys: 'failed' });
  const failed = await resets();
  expect(failed).toMatchObject({ epoch: 2, runnerCleanupStatus: 'failed', cleanupAttempts: 1 });
  // 화면용은 구조화된 갈래뿐이다. 원문(개발자용)에는 git 단계와 인증 실패 분류가 남는다.
  expect(failed?.cleanupFailureKinds).toEqual(['github_auth']);
  expect(failed?.cleanupFailure).toMatch(/^git:auth: git fetch 실패\(종료 코드 \d+\): 원격 저장소 인증 실패/);
  expect(warnings.some((w) => w.includes('초기화 정리 실패') && w.includes('git fetch 실패'))).toBe(true);
  expect(runner.runner.ready).toBe(false);
  // 재시도는 10초 뒤다. 그 사이 같은 실패를 반복하지 않는다.
  await expect.poll(status, { timeout: 30_000, interval: 500 }).toMatchObject({ epoch: 2, s: 'done', finished: true, sys: 'none' });
  expect((await resets())).toMatchObject({ runnerCleanupStatus: 'done', cleanupFailure: null, cleanupFailureKinds: [], cleanupAttempts: 2 });
  await expect.poll(() => runner.runner.ready, { timeout: 15_000 }).toBe(true);
  expect(state.snapshot).toMatchObject({ epoch: 2, pendingEpoch: null });
  // 새 epoch 세션이 시작돼 화면 헤더가 「연결됨」이 된다.
  await expect.poll(async () => (await lead('GET', '/api/runner-state'))?.json<{ connection: { online: boolean } }>().connection.online, { timeout: 15_000 }).toBe(true);

  // 2) 같은 Runner로 한 번 더 초기화: 실패 없이 바로 끝난다.
  const second = await lead('POST', '/api/project/reset', { epoch: 2, confirmName: '초기화 시나리오', keepSettings: true });
  expect(second?.statusCode).toBe(404); // 첫 초기화로 프로젝트가 지워졌다. 다시 등록한 프로젝트를 초기화한다.
  await owner.query("insert into projects(name,repo_url,repo_owner,repo_name,base_commit,lead_instruction,phase) values('초기화 시나리오',$1,'o','r',$2,'','active')", [remote.url, base]);
  expect((await lead('POST', '/api/project/reset', { epoch: 2, confirmName: '초기화 시나리오', keepSettings: true }))?.statusCode).toBe(200);
  await expect.poll(status, { timeout: 30_000 }).toMatchObject({ epoch: 3, s: 'done', finished: true, sys: 'none' });
  await expect.poll(() => runner.runner.ready && state?.snapshot.epoch === 3, { timeout: 15_000 }).toBe(true);

  // 모든 git 요청이 인증 헤더를 실었다(이전: 정리 fetch가 인증 없이 401).
  expect(remote.log.unauthorized).toBe(0);
  expect(remote.log.failed).toBe(1);
  // 옛 epoch 보고의 409 경고를 반복하지 않는다(이전: 1~5초마다 계속).
  expect(warnings.filter((w) => w.includes('EPOCH_MISMATCH')).length).toBeLessThanOrEqual(3);
  expect(await runner.paidCalls.used()).toBe(0);
});
