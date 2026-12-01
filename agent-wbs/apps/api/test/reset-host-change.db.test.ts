// 재리뷰(Codex 2026-11-29) P1 회귀 시험: 정리 전 host 보고가 PC 변경을 감지해 외부 쓰기 권한을 새 세대·blocked로 바꿨는데도,
// 이미 받은 세대 1 정리 명령이 GitHub PR을 닫고 done으로 저장됐다. 이제 원격 쓰기마다 서버 관문(checkCleanupWrite)이 명령 세대와 지금 권한을 대조한다.
// 실제 API·DB·RunnerApp·가짜 GitHub·인증 필요한 HTTPS git·가짜 CLI. 유료 CLI는 부르지 않는다(한도 0).
// 증거 원본: archive/2026-11-29/epoch/review-codex-2-evidence/reset-host-change-review.db.test.ts.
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
import { grantExternalAfterReconcile } from '../src/runner/service.ts';
import { RunnerApp } from '../../../../agent-runner/src/app.ts';
import { createApiClient } from '../../../../agent-runner/src/api/client.ts';
import { Secret } from '../../../../agent-runner/src/security/secret.ts';
import { State } from '../../../../agent-runner/src/state/state.ts';
import { GitRepository } from '../../../../agent-runner/src/git/repository.ts';
import { repositoryIdFor } from '../../../../agent-runner/src/git/identity.ts';
import { startFakeGitHub } from '../../../../agent-runner/test/fakes/github/server.ts';
import { GitHubModel } from '../../../../agent-runner/test/fakes/github/model.ts';
import { probe, testHostSources } from '../../../../agent-runner/test/jobs/queued-harness.ts';

const db = new URL(inject('testDatabaseUrl')); db.pathname += '_reset_host_change';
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

test('PC 변경으로 외부 쓰기가 차단되면 이미 받은 초기화 명령도 원격 PR을 닫지 않고, 대조·재승인 뒤 같은 명령이 새 세대로 닫는다', { timeout: 150_000 }, async () => {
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
  const repoUrl = 'https://github.com/o/r';
  // 시험용 자체 서명 인증서: 래퍼에서만 TLS 검증을 끈다. 제품 소스와 시스템 git 설정은 바꾸지 않는다.
  // PR #48 뒤 제품은 인증 헤더를 등록 원격의 주소 범위(`http.https://github.com/.extraHeader`)에만 붙인다.
  // 시험은 insteadOf로 github.com을 가짜 서버로 돌리므로, 그 범위도 같은 가짜 서버 주소로 바꿔 준다(제품의 범위 제한은 그대로 검증된다).
  const bin = join(root, 'bin'); await mkdir(bin);
  const fakeScope = `http.${new URL(remote.url).origin}/.extraHeader`;
  await writeFile(join(bin, 'git'), `#!/bin/sh\nif [ "$GIT_CONFIG_KEY_0" = 'http.https://github.com/.extraHeader' ]; then GIT_CONFIG_KEY_0='${fakeScope}'; export GIT_CONFIG_KEY_0; fi\nexec '${realGit}' -c http.sslVerify=false -c 'url.${remote.url}.insteadOf=${repoUrl}' "$@"\n`); await chmod(join(bin, 'git'), 0o700);
  vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);

  // Runner 로컬 저장소: 운영과 같이 인증해 clone한 private 저장소.
  const home = join(root, 'runner'); await mkdir(home); state = await State.open(home);
  await GitRepository.clone(home, repositoryIdFor(repoUrl), repoUrl, { authorization: async () => AUTH });
  const before = { ...remote.log };
  expect(before.authorized).toBeGreaterThan(0);

  await owner.query("insert into projects(name,repo_url,repo_owner,repo_name,base_commit,lead_instruction,phase) values('초기화 시나리오',$1,'o','r',$2,'','active')", [repoUrl, base]);
  github = await startFakeGitHub(GITHUB_TOKEN);
  const model = new GitHubModel({ owner: 'o', repo: 'r', private: true, oauthScopes: 'repo' });
  model.branches.set('agent/review', model.branches.get('main') ?? '');
  model.openPull('agent/review'); model.install(github);
  await owner.query("insert into external_write_authority(host_id,generation,state) values('previous-pc',1,'granted')");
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
  await owner.query("insert into runner_jobs(project_id,kind,payload,state,epoch,dedup_key) select id,'repo_check','{\"pr\":1}'::jsonb,'queued',1,'review-recorded-pr' from projects");
  const reset = await lead('POST', '/api/project/reset', { epoch: 1, confirmName: '초기화 시나리오', keepSettings: false });
  expect(reset?.statusCode).toBe(200);
  expect((await owner.query("select payload->'prs' as prs from runner_commands")).rows).toEqual([{ prs: [1] }]);
  const writes: unknown[] = [];
  github.on('PATCH /repos/o/r/pulls/1', async () => {
    const authority = (await owner.query('select host_id,generation,state from external_write_authority')).rows[0];
    writes.push(authority);
    const pull = model.pulls.get(1); if (pull) pull.state = 'closed';
    return { body: { state: 'closed' } };
  });
  // 재시작 전 Runner가 저장해 둔 상태: 대기 epoch 2. 새 프로세스라 토큰·키 캐시가 비어 있고 서버에는 host 기록도 없다.
  await state.update((draft) => { draft.epoch = 1; });
  await state.observeEpoch(2);
  expect((await owner.query('select count(*)::int n from runner_hosts')).rows[0]?.n).toBe(0);
  running = runner.run(stop.signal); void running.catch(() => undefined);
  await expect.poll(async () => (await owner.query('select state,generation from external_write_authority')).rows[0], { timeout: 20_000 }).toMatchObject({ state: 'blocked', generation: 2 });
  // 이미 받은 세대 1 명령은 관문에서 막혀 실패로 보고된다(완료로 저장되지 않는다).
  const command = async () => (await owner.query("select status,result from runner_commands")).rows[0] as { status: string; result: { items: { name: string; ok: boolean }[] } } | undefined;
  await expect.poll(async () => (await command())?.status, { timeout: 20_000 }).toBe('failed');
  expect((await command())?.result.items).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'external:blocked', ok: false })]));
  const resets = async () => (await lead('GET', '/api/system/resets'))?.json<{ items: { runnerCleanupStatus: string; cleanupFailureKinds: string[] }[] }>().items[0];
  expect(await resets()).toMatchObject({ runnerCleanupStatus: 'failed', cleanupFailureKinds: ['external_write_blocked'] });
  // 원격 쓰기는 하나도 없다. 막힌 동안 서버는 원격 명령을 내주지 않으므로 조금 더 기다려도 그대로다.
  await new Promise((resolve) => setTimeout(resolve, 6_000));
  expect(writes).toEqual([]);
  expect(github.requests.filter((r) => r.method !== 'GET')).toEqual([]);
  expect(model.pulls.get(1)?.state).toBe('open');
  expect((await owner.query('select status from runner_commands')).rows).toEqual([{ status: 'failed' }]);

  // 이전 쓰기 중지 확인·외부 상태 대조를 마쳐 새 세대(2)를 승인하는 실제 서버 함수. 남은 정리 명령도 세대 2로 다시 기록된다.
  const c = await pool.connect();
  try {
    await c.query('begin');
    await grantExternalAfterReconcile(c, 2, { oldHostStopped: true, oldOutboxDrained: true, oldCallsChecked: true, credentialRevoked: false, oldCredentialStatus: null,
      newCredentialRegistered: false, mainChecked: true, prsChecked: true, branchesChecked: true, statusesChecked: true });
    await c.query('commit');
  } catch (error) { await c.query('rollback'); throw error; } finally { c.release(); }
  expect((await owner.query("select payload->'generation' g from runner_commands")).rows).toEqual([{ g: 2 }]);
  // 같은 명령을 다시 받아(실패 재시도 간격 뒤) 관문을 통과하고, 그때 처음 PR을 닫는다. 쓰기 시점의 권한은 세대 2·granted다.
  await expect.poll(async () => (await owner.query('select status from runner_commands')).rows[0]?.status, { timeout: 40_000 }).toBe('done');
  expect(writes).toEqual([expect.objectContaining({ generation: 2, state: 'granted' })]);
  expect(model.pulls.get(1)?.state).toBe('closed');
  expect(await resets()).toMatchObject({ runnerCleanupStatus: 'done', cleanupFailureKinds: [] });
  expect(await runner.paidCalls.used()).toBe(0);
});
