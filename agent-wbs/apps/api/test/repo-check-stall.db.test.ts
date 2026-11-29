import { createCipheriv, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, inject, test, vi } from 'vitest';
import { createPool, recreateTestDatabase, runMigrations, seedSystem } from '@awbs/db';
import { memoryPressure } from '@awbs/shared';
import { buildApp } from './pin-fixture.ts';
import { installRunner } from '../src/runner/routes.ts';
import { installProjectRunner } from '../src/project/runner-routes.ts';
import { issueRunnerToken } from '../src/platform/credentials.ts';
import { RunnerApp } from '../../../../agent-runner/src/app.ts';
import { createApiClient } from '../../../../agent-runner/src/api/client.ts';
import { Secret } from '../../../../agent-runner/src/security/secret.ts';
import { State } from '../../../../agent-runner/src/state/state.ts';
import { startFakeGitHub } from '../../../../agent-runner/test/fakes/github/server.ts';
import { GitHubModel } from '../../../../agent-runner/test/fakes/github/model.ts';
import { installPlanningCli, probe, testHostSources } from '../../../../agent-runner/test/jobs/queued-harness.ts';

// 무료 확인은 AI·빌드 슬롯을 쓰지 않는다. 전용 DB·가짜 GitHub·CLI로 실제 완료까지 검사한다.
const db = new URL(inject('testDatabaseUrl')); db.pathname += '_repo_stall';
const owner = createPool(db.href, { max: 3, onError: () => undefined });
const appDb = new URL(db); appDb.searchParams.set('options', '-c role=awbs_app');
const pool = createPool(appDb.href, { max: 8, onError: () => undefined });
const stop = new AbortController();
let root = '', state: State | undefined, runner: RunnerApp | undefined;
let server: ReturnType<typeof buildApp> | undefined, github: Awaited<ReturnType<typeof startFakeGitHub>> | undefined;
let running: Promise<void> | undefined;
const warnings: string[] = [];
const claims: { kinds: string[]; capacity: number; status: number }[] = [];

beforeAll(async () => {
  await recreateTestDatabase(db.href); await runMigrations(owner); await seedSystem(owner);
  root = await mkdtemp(join(tmpdir(), 'repo-check-stall-'));
}, 60_000);
afterAll(async () => {
  stop.abort(); await running?.catch(() => undefined);
  await runner?.runner.stop('manual');
  await server?.close(); await github?.close(); await state?.close();
  await pool.end(); await owner.end(); vi.unstubAllEnvs();
  if (root) await rm(root, { recursive: true, force: true });
});

test('유료 한도 0·swap·메모리 부족·슬롯/무거운 작업 포화에서도 두 무료 확인이 완료된다', { timeout: 30_000 }, async () => {
  server = buildApp(pool); installRunner(server, pool); installProjectRunner(server, pool);
  const apiUrl = await server.listen({ port: 0, host: '127.0.0.1' });
  const home = join(root, 'runner'); await mkdir(home); state = await State.open(home);
  await installPlanningCli(home);
  github = await startFakeGitHub('fake-github');
  new GitHubModel({ owner: 'o', repo: 'r', private: true, oauthScopes: 'repo', files: ['prototype/uiux/index.html', 'prototype/docs/design.md'] }).install(github);
  const secret = '1'.repeat(64); vi.stubEnv('AWBS_SECRET_KEY', secret);
  const nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm', Buffer.from(secret, 'hex'), nonce);
  const encrypted = Buffer.concat([cipher.update('fake-github'), cipher.final(), cipher.getAuthTag()]);
  await owner.query("insert into secrets(key,ciphertext,nonce,key_version,last4) values('github-token',$1,$2,1,'fake')", [encrypted.toString('base64'), nonce.toString('base64')]);
  await owner.query("insert into github_settings(mode,status,secret_key) values('token','unchecked','github-token') on conflict(singleton) do update set mode='token',status='unchecked',secret_key='github-token'");
  const bearer = await issueRunnerToken(pool, state.snapshot.runnerId, 'fake-public-key');
  const api = createApiClient({ baseUrl: apiUrl, token: new Secret(bearer), fetch: async (input, init) => {
    const response = await fetch(input, init);
    if (String(input).endsWith('/api/runner/jobs/claim')) claims.push({ ...JSON.parse(String(init?.body)), status: response.status });
    return response;
  } });
  const sources = testHostSources();
  runner = new RunnerApp({ home, state, api, version: 'repro', env: {}, warn: message => warnings.push(message),
    hostSources: { ...sources, readFile: path => path === '/proc/meminfo'
      ? Promise.resolve('MemTotal: 24600000 kB\nMemAvailable: 3145728 kB\nSwapTotal: 1048576 kB\nSwapFree: 1019904 kB\n') : sources.readFile(path) },
    run: probe, cliRun: probe, cliUpdates: false, planningAuto: true, agentCallLimit: 0,
    github: { repo: { owner: 'o', repo: 'r' }, mode: 'token', baseUrl: github.url }, inputSource: async () => undefined,
    cliRegistry: { latest: async () => '1.0.0', install: async () => undefined, probe: async () => undefined },
    execution: { prepare: async () => { throw new Error('유료 실행 금지'); }, isolation: { name: 'fake', flags: () => [], wrap: launch => launch } },
  });
  running = runner.run(stop.signal); void running.catch(() => undefined);
  await expect.poll(async () => (await owner.query('select resources from runner_concurrency_log order by record_no desc limit 1')).rows[0]?.resources?.swapGB, { timeout: 15_000 }).toBeGreaterThan(0);
  for (let i = 0; i < 6; i++) {
    const id = (await owner.query("insert into runner_jobs(epoch,kind,payload,dedup_key,state) values(1,'planning','{}',$1,'started') returning id", [`busy:${i}`])).rows[0].id;
    await owner.query("insert into execution_holds(job,epoch,host_id,boot_id,fence,agent,slots,heavy,slot_state,lock_state) values($1,1,$2,$3,0,'Codex',4,true,'reserved','none')", [id, runner.identity.hostId, runner.identity.bootId]);
  }
  const checkId = (await owner.query("insert into repo_checks(url,status) values('https://github.com/o/r','queued') returning id")).rows[0].id;
  await owner.query("insert into runner_jobs(epoch,kind,payload,dedup_key,state) values(1,'repo_check',$1,$2,'queued'),(1,'github_check',$3,$4,'queued')", [
    { url: 'https://github.com/o/r', repoCheckId: checkId }, randomUUID(), { mode: 'token' }, randomUUID(),
  ]);
  const before = claims.length;
  await expect.poll(async () => (await owner.query("select count(*)::int n from runner_jobs where state='done'")).rows[0].n, { timeout: 10_000 }).toBe(2);
  const completed = (await owner.query("select kind,state,fence,attempts from runner_jobs where kind in ('repo_check','github_check') order by record_no")).rows;
  expect(completed).toEqual([
    { kind: 'repo_check', state: 'done', fence: 1, attempts: 1 },
    { kind: 'github_check', state: 'done', fence: 1, attempts: 1 },
  ]);
  expect(claims.slice(before).filter(c => c.status === 200)).toHaveLength(2);
  expect(claims.every(c => !c.kinds.includes('bootstrap'))).toBe(true);
  expect(memoryPressure(3, 28 / 1024, 4)).toBe(true);
  expect((await owner.query('select status from repo_checks where id=$1', [checkId])).rows[0].status).toBe('done');
  expect(await runner.paidCalls.used()).toBe(0);
  expect((await owner.query('select count(*)::int n from execution_holds')).rows[0].n).toBe(6);
  // 첫 host 보고 전의 정책 조회 경고는 기존 runner-app 통합 시험에서도 허용한다.
  expect(warnings.filter(message => message !== 'getRunnerPolicy: 409 CLAIM_REJECTED')).toEqual([]);
  const output = process.env.AWBS_REPO_CHECK_REPRO_EVIDENCE;
  if (output) await writeFile(output, JSON.stringify({ completed, claims, paidCalls: await runner.paidCalls.used(), warnings }, null, 2));
});
