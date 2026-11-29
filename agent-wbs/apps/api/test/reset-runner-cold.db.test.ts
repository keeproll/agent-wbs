// 교차 리뷰 2026-11-29 #1 회귀 시험: 토큰 방식 Runner를 초기화 뒤에 새로 시작하면(토큰 캐시 없음) 정리 fetch에 필요한
// 봉인 자격을 옛 epoch로 요청해 409가 나고, 정리가 끝나야 epoch가 확정되는 순환 대기가 생겼다.
// 실제 API·DB·RunnerApp·가짜 GitHub·인증 필요한 HTTPS git·가짜 CLI. 설정 삭제 초기화라 서버의 host 기록도 없다.
// 유료 CLI는 부르지 않는다(한도 0). 증거 원본: archive/2026-11-29/epoch/review-codex-evidence/reset-runner-cold.db.test.ts.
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

const db = new URL(inject('testDatabaseUrl')); db.pathname += '_reset_runner_cold';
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

/** 인증 헤더가 없으면 401을 주는 실제 git smart HTTP 원격(private GitHub 저장소 흉내). `failFetches`만큼 다음 fetch를 500으로 거절한다. */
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
    if (control.failFetches > 0 && url.pathname.endsWith('/info/refs') && url.searchParams.get('service') === 'git-upload-pack') { control.failFetches--; log.failed++; res.writeHead(500).end(); return; }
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

test('토큰 방식 재시작(캐시·host 기록 없음): 정리 대기 중 서버 현재 epoch로 host·자격을 받고 정리를 한 번에 끝낸다', { timeout: 120_000 }, async () => {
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
  const reset = await lead('POST', '/api/project/reset', { epoch: 1, confirmName: '초기화 시나리오', keepSettings: false });
  expect(reset?.statusCode).toBe(200);
  // 재시작 전 Runner가 저장해 둔 상태: 대기 epoch 2. 새 프로세스라 토큰·키 캐시가 비어 있고 서버에는 host 기록도 없다.
  await state.update((draft) => { draft.epoch = 1; });
  await state.observeEpoch(2);
  expect((await owner.query('select count(*)::int n from runner_hosts')).rows[0]?.n).toBe(0);
  running = runner.run(stop.signal); void running.catch(() => undefined);
  const status = async () => (await owner.query('select r.runner_cleanup_status s,r.finished_at is not null finished,(select cleanup_status from system_state) sys from reset_log r order by epoch desc limit 1')).rows[0];
  await expect.poll(status, { timeout: 30_000 }).toMatchObject({ s: 'done', finished: true, sys: 'none' });
  await expect.poll(() => runner.runner.ready, { timeout: 15_000 }).toBe(true);
  expect(state.snapshot).toMatchObject({ epoch: 2, pendingEpoch: null });
  // 정리 fetch가 인증된 요청으로 원격에 닿았다. 인증 없는 요청은 없다.
  expect(remote.log.authorized).toBeGreaterThan(before.authorized);
  expect(remote.log.unauthorized).toBe(0);
  expect(warnings.filter((w) => w.includes('초기화 정리 실패'))).toEqual([]);
  expect(warnings.filter((w) => w.includes('EPOCH_MISMATCH'))).toEqual([]);
  // 정리 결과는 옛 명령 epoch(1)로, 자격·host는 서버 현재 epoch(2)로 받았다. 명령은 한 번에 끝났다.
  expect((await owner.query("select status,attempts from runner_commands")).rows).toEqual([{ status: 'done', attempts: 1 }]);
  expect(await runner.paidCalls.used()).toBe(0);
});
