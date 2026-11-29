import { createPool, recreateTestDatabase, runMigrations, seedSystem } from '@awbs/db';
import { DEFAULT_MODEL_SETTINGS } from '@awbs/shared';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, inject, test } from 'vitest';
import { buildApp, TEST_PIN } from './pin-fixture.ts';
import { installRunner } from '../src/runner/routes.ts';
import { registerRunnerMessageRoutes } from '../src/messages/routes.ts';
import { issueRunnerToken } from '../src/platform/credentials.ts';
import type { getModels } from '../src/policy/service.ts';
import { RunnerApp } from '../../../../agent-runner/src/app.ts';
import { createApiClient } from '../../../../agent-runner/src/api/client.ts';
import { Secret } from '../../../../agent-runner/src/security/secret.ts';
import { State } from '../../../../agent-runner/src/state/state.ts';
import { probe, testHostSources } from '../../../../agent-runner/test/jobs/queued-harness.ts';

const db = new URL(inject('testDatabaseUrl')); db.pathname += '_models_reset';
const owner = createPool(db.href, { max: 2, onError: () => undefined });
const appDb = new URL(db); appDb.searchParams.set('options', '-c role=awbs_app');
const pool = createPool(appDb.href, { max: 4, onError: () => undefined });
const app = buildApp(pool); installRunner(app, pool); registerRunnerMessageRoutes(app);
type Models = Awaited<ReturnType<typeof getModels>>;
let root = '', state: State, runner: RunnerApp, cookie = '', csrf = '';
let catalog = ['gpt-6.2-sol', 'gpt-6.2-astra'];
const lead = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) => app.inject({ method, url,
  headers: { cookie, origin: 'http://127.0.0.1:3100', 'x-csrf-token': csrf }, ...(payload && { payload }) });
const models = async () => (await lead('GET', '/api/settings/models')).json<Models>();
const saved = async () => ({
  rows: (await owner.query('select agent,model_id,allowed,is_new,rank from agent_models order by agent,model_id')).rows,
  settings: (await owner.query('select model_settings from app_settings')).rows[0]?.model_settings,
});
const project = () => owner.query("insert into projects(name,repo_url,repo_owner,repo_name,lead_instruction,phase) values('모델 보존','https://github.com/o/r','o','r','','active')");

beforeAll(async () => {
  await recreateTestDatabase(db.href); await runMigrations(owner); await seedSystem(owner);
  root = await mkdtemp(join(tmpdir(), 'models-reset-')); state = await State.open(root);
  await state.update(draft => { draft.epoch = 1; });
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  const bearer = await issueRunnerToken(pool, state.snapshot.runnerId, 'fake-key');
  runner = new RunnerApp({ home: root, state, api: createApiClient({ baseUrl: url, token: new Secret(bearer) }),
    version: 'fake', env: {}, warn: () => undefined, hostSources: testHostSources(), cliUpdates: false, agentCallLimit: 0,
    run: probe,
    cliRun: async (file, args) => args.includes('--bundled') ? { code: 0, stderr: '', stdout: JSON.stringify({ models: catalog.map(slug => ({ slug, visibility: 'list', supported_reasoning_levels: [{ effort: 'high' }] })) }) } : probe(file, args),
    cliRegistry: { latest: async () => '1.0.0', install: async () => undefined, probe: async () => undefined },
  });
  const login = await app.inject({ method: 'POST', url: '/api/auth/session', headers: { origin: 'http://127.0.0.1:3100' }, payload: { method: 'pin', pin: TEST_PIN } });
  cookie = String(login.headers['set-cookie']).split(';')[0] ?? '';
  csrf = (await app.inject({ url: '/api/session', headers: { cookie } })).json<{ csrfToken: string }>().csrfToken;
  await runner.reportHost(); await runner.runner.start(); await runner.runner.poll(); await runner.reportModels();
});
afterAll(async () => {
  await runner?.runner.stop('manual'); await app.close(); await state?.close(); await pool.end(); await owner.end();
  if (root) await rm(root, { recursive: true, force: true });
});

test('available 키가 없는 옛 보고도 조회 응답은 available=true다', async () => {
  await owner.query("update agent_models set report=report-'available' where model_id='gpt-6.2-sol'");
  expect((await owner.query("select report ? 'available' as present from agent_models where model_id='gpt-6.2-sol'")).rows).toEqual([{ present: false }]);
  expect((await models()).models.find(m => m.id === 'gpt-6.2-sol')).toMatchObject({ available: true });
});

test('실제 API·DB·RunnerApp: 허용·순서 저장 → 설정 유지 초기화 → 정리 완료 → 새 세션 → 모델 재보고에도 보존', async () => {
  const current = await models();
  expect(current.models).toHaveLength(6);
  expect(current.models.every(m => !m.allowed && m.isNew)).toBe(true);
  const rankOrder = { Claude: [...current.rankOrder.Claude].reverse(), Codex: [...current.rankOrder.Codex].reverse() };
  const put = await lead('PUT', '/api/settings/models', { updatedAt: current.updatedAt, rankOrder,
    models: current.models.map(m => ({ agent: m.agent, id: m.id, allowed: m.id !== 'claude-haiku-5-5' })) });
  expect(put.statusCode, put.body).toBe(200);
  const before = await saved();
  await runner.runner.stop('manual');
  await project();
  const reset = await lead('POST', '/api/project/reset', { epoch: 1, confirmName: '모델 보존', keepSettings: true });
  expect(reset.statusCode, reset.body).toBe(200);
  expect(await saved()).toEqual(before); // reset_project 직후, 정리 전
  await runner.runner.poll();
  expect((await owner.query('select runner_cleanup_status from reset_log')).rows).toEqual([{ runner_cleanup_status: 'done' }]);
  expect(await saved()).toEqual(before); // complete_cleanup 직후
  await runner.runner.start();
  await runner.runner.poll();
  expect(runner.runner.ready).toBe(true);
  expect(state.snapshot).toMatchObject({ epoch: 2, pendingEpoch: null });
  expect((await owner.query('select count(*)::int n from runner_sessions')).rows[0]?.n).toBe(2);
  expect(await saved()).toEqual(before); // 새 epoch 세션 시작 후
  const timestamps = (await owner.query('select updated_at from agent_models order by agent,model_id')).rows;
  await runner.reportModels();
  expect(await saved()).toEqual(before); // 모델 보고 후
  expect((await owner.query('select updated_at from agent_models order by agent,model_id')).rows).not.toEqual(timestamps);
  expect((await models()).rankOrder).toEqual(rankOrder);
  expect(await runner.paidCalls.used()).toBe(0);
});

test('목록 갱신: 빠진 모델도 허용·순서를 보존하고 신규는 미허용, 재등장은 기존 허용을 그대로 쓴다', async () => {
  const before = await models();
  const rows = new Map(before.models.map(m => [m.id, m]));
  catalog = ['gpt-6.2-sol'];
  await runner.reportModels();
  let current = await models();
  expect(current.models.find(m => m.id === 'gpt-6.2-astra')).toEqual({ ...rows.get('gpt-6.2-astra'), available: false });
  expect(current.rankOrder).toEqual(before.rankOrder);
  expect(current.models.filter(m => m.agent === 'Claude').every(m => m.available)).toBe(true);
  await expect(runner.reporter.reportModels({ agent: 'Codex', models: [] })).rejects.toThrow('VALIDATION_FAILED');
  expect(await models()).toEqual(current);
  // 옛 행의 report가 null이어도 새 보고를 잃지 않는다.
  await owner.query("update agent_models set report=null where model_id='gpt-6.2-sol'");
  catalog = ['gpt-7-sol', 'gpt-6.2-sol'];
  await runner.reportModels();
  current = await models();
  expect(current.models.find(m => m.id === 'gpt-7-sol')).toMatchObject({ allowed: false, isNew: true, available: true });
  expect(current.models.find(m => m.id === 'gpt-6.2-sol')).toMatchObject({ allowed: true, isNew: false, available: true, efforts: [{ key: 'high', level: 3 }] });
  expect(current.rankOrder.Codex.filter(id => id !== 'gpt-7-sol')).toEqual(before.rankOrder.Codex);
  catalog = ['gpt-6.2-astra', 'gpt-6.2-sol']; // 보고 순서도 팀장의 순서를 바꾸지 않는다.
  await runner.reportModels();
  current = await models();
  expect(current.models.find(m => m.id === 'gpt-6.2-astra')).toMatchObject({ allowed: true, isNew: false, available: true });
  expect(current.models.find(m => m.id === 'gpt-7-sol')).toMatchObject({ allowed: false, isNew: true, available: false });
  for (const old of before.models) expect(current.models.find(m => m.id === old.id)).toMatchObject({ allowed: old.allowed, isNew: old.isNew });
  expect(await runner.paidCalls.used()).toBe(0);
  catalog = ['gpt-6.2-sol', 'gpt-6.2-astra'];
});

test('새 모델 보고와 순서 저장이 경합해도 마지막으로 저장한 사용자 순서를 보존한다', async () => {
  const before = await models();
  const settings = (await saved()).settings;
  const rankOrder = { Claude: [...before.rankOrder.Claude].reverse(), Codex: [...before.rankOrder.Codex].reverse() };
  const transaction = await owner.connect();
  await transaction.query('begin');
  await transaction.query('select 1 from app_settings where singleton for update');
  catalog = ['gpt-8-sol', 'gpt-6.2-sol', 'gpt-6.2-astra'];
  const reporting = runner.reportModels();
  try {
    await expect.poll(async () => (await owner.query("select count(*)::int n from pg_stat_activity where datname=current_database() and wait_event_type='Lock'")).rows[0]?.n).toBe(1);
    await transaction.query('update app_settings set model_settings=$1', [{ ...settings, rankOrder }]);
    await transaction.query('commit');
  } catch (error) { await transaction.query('rollback'); throw error; }
  finally { transaction.release(); await reporting; }
  const current = await models();
  expect(current.rankOrder.Claude).toEqual(rankOrder.Claude);
  expect(current.rankOrder.Codex.filter(id => id !== 'gpt-8-sol')).toEqual(rankOrder.Codex);
  for (const old of before.models) expect(current.models.find(m => m.id === old.id)).toMatchObject({ allowed: old.allowed, isNew: old.isNew });
  catalog = ['gpt-6.2-sol', 'gpt-6.2-astra'];
});

test('설정 삭제 초기화는 모델 허용·순서를 기본으로 되돌리고 재보고 모델은 미허용이다', async () => {
  await project();
  const reset = await lead('POST', '/api/project/reset', { epoch: 2, confirmName: '모델 보존', keepSettings: false });
  expect(reset.statusCode, reset.body).toBe(200);
  expect((await owner.query('select count(*)::int n from agent_models')).rows[0]?.n).toBe(0);
  await runner.runner.poll();
  await expect(runner.runner.poll()).rejects.toThrow('CLAIM_REJECTED'); // 설정 삭제로 host도 없어졌다.
  await runner.reportHost(); await runner.runner.poll();
  await runner.reportModels();
  const current = await models();
  expect(current.rankOrder).toEqual(DEFAULT_MODEL_SETTINGS.rankOrder);
  expect(current.models.every(m => !m.allowed && m.isNew)).toBe(true);
  expect(await runner.paidCalls.used()).toBe(0);
});
