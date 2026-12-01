import { TEST_PIN, buildApp } from './pin-fixture.ts';
import { createPool, recreateTestDatabase, runMigrations, seedSystem } from '@awbs/db';
import { OPERATIONS } from '@awbs/shared/api';
import { createRequire } from 'node:module';
import { afterAll, beforeAll, describe, expect, inject, test } from 'vitest';
import { issueRunnerToken } from '../src/platform/credentials.ts';
import { installProjectRunner } from '../src/project/runner-routes.ts';
import { installRunner } from '../src/runner/routes.ts';

/*
 * 구독 사용량 소진 대기(owner 2026-12-01: 「한도 없음」이어도 구독 사용량을 다 쓰면 갱신까지 기다리고 같은 단계부터 이어 한다).
 * 서버 쪽: 0% 보고 → 분석 job 배정 보류 · 진행 표시 「사용량 소진 — 갱신 대기」 → 갱신 시각 + 5초(모르면 60분) 뒤 배정.
 * Runner가 USAGE_EXHAUSTED로 끝낸 분석은 실패가 아니라 같은 단계부터 이어 할 job으로 다시 들어간다. 셋업은 boot-progress.db.test와 같다.
 */
const origin = 'http://127.0.0.1:3100';
const dbUrl = new URL(inject('testDatabaseUrl'));
dbUrl.pathname += '_usagewait';
const ownerPool = createPool(dbUrl.href, { max: 4, onError: () => undefined });
const appUrl = new URL(dbUrl);
appUrl.searchParams.set('options', '-c role=awbs_app');
const pool = createPool(appUrl.href, { max: 8, onError: () => undefined });
const app = buildApp(pool, false, { origin, lan: false });
installProjectRunner(app, pool);
installRunner(app, pool);

const shared = createRequire(new URL('../../../packages/shared/package.json', import.meta.url));
const { Ajv } = shared('ajv') as { Ajv: new (options: object) => { validate: (schema: unknown, data: unknown) => boolean; errorsText: () => string } };
const ajv = new Ajv({ strict: false });

const SHA1 = 'a'.repeat(40);
const REPO = 'https://github.com/acme/web';
const STRUCTURE = { uiux: true, uiuxFiles: 12, docs: ['prototype/docs/guide.md'], src: false, contracts: false, agentwbs: false };
const CODE = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/;
let cookie = '';
let csrf = '';
let bearer = '';

interface Progress {
  at: string; state: string; runnerJob: { state: string; since: string } | null; step: { key: string; startedAt: string | null } | null;
  calls: { count: number; current: { n: number; agent: string; at: string } | null };
  wait: { reason: string; paidUsed: number | null; paidLimit: number | null; lastHeartbeatAt: string | null; retryAt: string | null; busyJobs: number;
    github: { problem: string; missing: string[] } | null; leaseUntil: string | null; usage: { agent: string; resetAt: string | null; recheckAt: string | null }[] } | null;
  failure: { kind: string; at: string; current: boolean } | null; paid: { used: number | null; limit: number | null; reached: boolean; unlimited: boolean } | null;
}
interface Boot { bootstrap: { status: string; runNo: number; progress: Progress; logs: { text: string }[]; steps: { key: string; status: string }[] } }

function lead(method: 'GET' | 'POST', url: string, payload?: unknown) {
  return app.inject({ method, url, headers: { cookie, origin, 'x-csrf-token': csrf }, ...(payload === undefined ? {} : { payload: payload as object }) });
}
async function epoch() { return (await ownerPool.query<{ epoch: number }>('select epoch from system_state where id=1')).rows[0]?.epoch ?? 0; }
async function runner(url: string, payload: unknown) {
  return app.inject({ method: 'POST', url, headers: { authorization: `Bearer ${bearer}`, 'x-project-epoch': String(await epoch()), 'idempotency-key': crypto.randomUUID() }, payload: payload as object });
}
async function lease(kind: string): Promise<{ id: string; fence: number }> {
  const row = (await ownerPool.query<{ id: string; fence: number; project_id: string }>(
    `update runner_jobs set state='leased',lease_owner='runner:test-runner',lease_until=now()+interval '60 seconds',fence=fence+1,
       generation=case when kind in ('bootstrap','input_diff') then (select generation from external_write_authority where singleton) end
     where id=(select id from runner_jobs where kind=$1 and state='queued' order by created_at desc limit 1) returning id,fence,project_id`, [kind])).rows[0];
  if (!row) throw new Error(`${kind} job 없음`);
  // claim과 같이 임대 시각을 이벤트로 남긴다(진행 표시의 경과 기준).
  await ownerPool.query("insert into runner_job_events(project_id,job,kind) values($1,$2,'prepared')", [row.project_id, row.id]);
  return row;
}
async function boot(): Promise<Boot['bootstrap']> {
  const response = await lead('GET', '/api/project');
  expect(response.statusCode, response.body).toBe(200);
  const op = OPERATIONS.find((item) => item.id === 'getProject');
  expect(ajv.validate(op?.responses[200], response.json()), ajv.errorsText()).toBe(true);
  return response.json<Boot>().bootstrap;
}
/** Runner 생존 보고. ago초 전에 마지막 보고를 했다. */
async function heartbeat(ago: number) {
  // runner_sessions는 지울 수 없다(물리 삭제 가드). 열린 세션 하나의 마지막 보고 시각만 옮긴다.
  const moved = await ownerPool.query('update runner_sessions set last_heartbeat_at=now()-make_interval(secs=>$1) where ended_at is null', [ago]);
  if (!moved.rowCount) await ownerPool.query("insert into runner_sessions(runner_id,started_at,last_heartbeat_at) values('test-runner',now()-interval '2 hours',now()-make_interval(secs=>$1))", [ago]);
}
/** Runner 준비 점검 paid_calls(agent-runner paidCallDetail 모양) */
async function paidCalls(used: number, limit: number | 'unlimited', calls: string[] = []) {
  if (limit === 'unlimited') {
    await ownerPool.query(`insert into runner_readiness(key,status,detail,fix,at) values('paid_calls','ok',$1,'',now())
      on conflict(key) do update set status=excluded.status,detail=excluded.detail,at=excluded.at`, [[`AI 실행 예산 있음 · 한도 없음 · ${String(used)}회 사용 · 최대 high · 하위 Agent 꺼짐(안전 경계 미검증, 유효 상한 0)`, ...calls, '하위 Agent 안내'].join('\n')]);
    return;
  }
  const head = used >= limit ? `유료 호출 한도 도달: AI 실행 꺼짐 · ${String(used)}/${String(limit)}회 사용 · 남은 0회` : `AI 실행 예산 있음 · ${String(used)}/${String(limit)}회 사용 · 남은 ${String(limit - used)}회`;
  await ownerPool.query(`insert into runner_readiness(key,status,detail,fix,at) values('paid_calls',$1,$2,'',now())
    on conflict(key) do update set status=excluded.status,detail=excluded.detail,at=excluded.at`, [used >= limit ? 'warn' : 'ok', [head, ...calls, '하위 Agent 안내'].join('\n')]);
}

beforeAll(async () => {
  await recreateTestDatabase(dbUrl.href);
  await runMigrations(ownerPool);
  await seedSystem(ownerPool);
  bearer = await issueRunnerToken(pool, 'test-runner', 'fake-public-key');
  const login = await app.inject({ method: 'POST', url: '/api/auth/session', headers: { origin }, payload: { method: 'pin', pin: TEST_PIN } });
  expect(login.statusCode, login.body).toBe(204);
  cookie = String(login.headers['set-cookie']).split(';')[0] ?? '';
  csrf = (await app.inject({ url: '/api/session', headers: { cookie } })).json<{ csrfToken: string }>().csrfToken;
  await ownerPool.query("insert into runner_hosts(host_id,boot_id,cpu,cores,mem_gb,swap_gb,disk_gb,os,samples,seen_at) values('host-1','boot-1','cpu',8,32,0,500,'linux',1,now())");
  await ownerPool.query("insert into external_write_authority(singleton,host_id,generation,state) values(true,'host-1',1,'granted')");
  await ownerPool.query("insert into github_settings(mode,status,scopes) values('gh','ok',$1) on conflict(singleton) do nothing", [{ contents: 'verified', pulls: 'verified', statuses: 'verified', metadata: 'verified' }]);
  // 저장소 확인 → 등록(초기 분석 job queued)
  const created = await lead('POST', '/api/project/repo-checks', { url: REPO });
  const { id } = created.json<{ id: string }>();
  const check = await lease('repo_check');
  expect((await runner(`/api/runner/repo-checks/${id}/result`, { fence: check.fence, access: true, private: true, commit: SHA1, structure: STRUCTURE })).statusCode).toBe(204);
  await ownerPool.query("update runner_jobs set state='done' where id=$1", [check.id]);
  const registered = await lead('POST', '/api/project', { name: '웹 제품', url: REPO, targetDate: '2027-02-27', instruction: '계약 먼저', constraints: [], repoCheckId: id });
  expect(registered.statusCode, registered.body).toBe(201);
}, 60_000);
afterAll(async () => { await app.close(); await pool.end(); await ownerPool.end(); });


async function usage(agent: 'Codex' | 'Claude', remain: number, resetAt: string | null, reportedAgo = 0) {
  await ownerPool.query('insert into agent_usage(agent,remain_pct,reset_at,created_at) values($1,$2,$3,now()-make_interval(secs=>$4))', [agent, remain, resetAt, reportedAgo]);
  // 보고 시각을 과거로 넣었는지 확인한다(고칠 수 없는 기록이라 기본값으로 바뀌면 시험 전제가 틀린다).
  const row = (await ownerPool.query<{ ago: number }>('select extract(epoch from now()-created_at)::int ago from agent_usage order by record_no desc limit 1')).rows[0];
  expect(Math.abs((row?.ago ?? -1) - reportedAgo)).toBeLessThan(5);
}
const claim = async () => runner('/api/runner/jobs/claim', { kinds: ['bootstrap'], capacity: 4 });

describe('구독 사용량 소진 대기(2026-12-01 owner)', () => {
  // Codex 리뷰 PR #50 P2: 소진 대기는 그 job이 실제로 부르는 Agent 기준이다. 설계 반영은 Claude만 부른다.
  test('Claude만 부르는 설계 반영은 Codex 소진과 관계없이 배정하고, Claude 소진이면 기다린다', async () => {
    await heartbeat(5);
    await paidCalls(3, 'unlimited');
    await usage('Claude', 80, null);
    await usage('Codex', 0, null);
    const project = (await ownerPool.query<{ id: string }>('select id from projects limit 1')).rows[0]?.id;
    const id = crypto.randomUUID();
    await ownerPool.query(`insert into runner_jobs(id,project_id,epoch,kind,payload,dedup_key,generation,state,fence)
      values($1,$2,(select epoch from system_state where id=1),'design_apply',$3,$4,1,'queued',0)`, [id, project, { driftId: crypto.randomUUID(), itemKey: 'test' }, `p2:${id}`]);
    const design = () => runner('/api/runner/jobs/claim', { kinds: ['design_apply'], capacity: 4 });
    // Claude 80%·Codex 0%: Codex 소진은 설계 반영을 막지 않는다. Claude가 소진이면 기다린다.
    const first = await design();
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json<{ job: { id: string } }>().job.id).toBe(id);
    // 첫 job은 실제 경로로 끝내고 보유를 돌려준다(뒤 시험의 무거운 작업 상한을 막지 않게). 새 설계 반영 job으로 Claude 소진을 본다.
    const done = async (job: { id: string; fence: number }) => {
      expect((await runner(`/api/runner/jobs/${job.id}/finish`, { fence: job.fence, status: 'cancelled' })).statusCode).toBe(204);
      const released = await runner(`/api/runner/jobs/${job.id}/release`, { fence: job.fence, hostId: 'host-1', proof: { kind: 'no_process', bootId: 'boot-1' }, at: new Date().toISOString() });
      expect(released.statusCode, released.body).toBe(204);
    };
    await done(first.json<{ job: { id: string; fence: number } }>().job);
    const second = crypto.randomUUID();
    await ownerPool.query(`insert into runner_jobs(id,project_id,epoch,kind,payload,dedup_key,generation,state,fence)
      values($1,$2,(select epoch from system_state where id=1),'design_apply',$3,$4,1,'queued',0)`, [second, project, { driftId: crypto.randomUUID(), itemKey: 'test2' }, `p2:${second}`]);
    await usage('Codex', 80, null);
    await usage('Claude', 0, new Date(Date.now() + 3600_000).toISOString());
    expect((await design()).statusCode).toBe(204);
    await usage('Claude', 80, null);
    const claimed = await design();
    expect(claimed.statusCode, claimed.body).toBe(200);
    expect(claimed.json<{ job: { id: string } }>().job.id).toBe(second);
    await done(claimed.json<{ job: { id: string; fence: number } }>().job);
    // 뒤 시험이 깨끗한 사용량에서 시작하게 둔다.
    await usage('Codex', 80, null);
  });
  test('Claude 0%(갱신 시각 앎): 분석 배정을 막고 진행 표시는 「사용량」 대기, 갱신 시각 + 5초 전까지 계속 막는다', async () => {
    await heartbeat(5);
    await paidCalls(3, 30);
    const reset = new Date(Date.now() + 3 * 3600_000).toISOString();
    await usage('Claude', 0, reset);
    expect((await claim()).statusCode).toBe(204);
    const p = (await boot()).progress;
    expect(p).toMatchObject({ state: 'waiting', wait: { reason: 'usage', usage: [{ agent: 'Claude', recheckAt: null }] } });
    expect(Date.parse(p.wait?.usage[0]?.resetAt ?? '')).toBe(Date.parse(reset));
    // 갱신 시각이 막 지났어도 5초 여유 안이면 아직 기다린다(시계 흔들림).
    await usage('Claude', 0, new Date(Date.now() - 2_000).toISOString());
    expect((await claim()).statusCode).toBe(204);
    // 여유까지 지나면 배정한다. 다시 대기열로 돌려 다음 시험에 쓴다.
    await usage('Claude', 0, new Date(Date.now() - 10_000).toISOString());
    expect((await boot()).progress.wait?.reason).toBe('pending');
    const claimed = await claim();
    expect(claimed.statusCode, claimed.body).toBe(200);
    await ownerPool.query("update runner_jobs set state='queued',lease_owner=null,lease_until=null where kind='bootstrap' and state='leased'");
  });

  test('Codex 0%(갱신 시각 모름, 한도 오류로만 앎): 보고 뒤 60분 동안 막고 다시 확인 시각을 준다. 그 뒤엔 다시 실행해 본다', async () => {
    await usage('Codex', 0, null, 30 * 60);
    expect((await claim()).statusCode).toBe(204);
    const w = (await boot()).progress.wait;
    expect(w).toMatchObject({ reason: 'usage', usage: [{ agent: 'Codex', resetAt: null }] });
    const recheck = Date.parse(w?.usage[0]?.recheckAt ?? '');
    expect(Math.abs(recheck - (Date.now() + 30 * 60_000))).toBeLessThan(60_000);
    await usage('Codex', 0, null, 61 * 60);
    expect((await boot()).progress.wait?.reason).toBe('pending');
    // 0%가 아닌 보고는 갱신 시각이 없어도 막지 않는다(모름은 실행을 막지 않는다).
    await usage('Codex', 35, null);
    expect((await boot()).progress.wait?.reason).toBe('pending');
  });

  test('Runner가 USAGE_EXHAUSTED로 끝내면 실패가 아니다: 하던 단계를 대기로 되돌리고 같은 단계부터 이어 할 job을 넣는다', async () => {
    const job = await lease('bootstrap');
    for (const key of ['check', 'unzip', 'repo', 'codex']) {
      expect((await runner(`/api/runner/bootstrap/${job.id}/progress`, { fence: job.fence, stepKey: key, status: 'done', at: new Date().toISOString() })).statusCode).toBe(204);
    }
    expect((await runner(`/api/runner/bootstrap/${job.id}/progress`, { fence: job.fence, stepKey: 'claude', status: 'run', at: new Date().toISOString() })).statusCode).toBe(204);
    const started = await runner(`/api/runner/jobs/${job.id}/start`, { fence: job.fence, hostId: 'host-1', bootId: 'boot-1', installedSubagents: [] });
    expect(started.statusCode, started.body).toBe(200);
    const reset = new Date(Date.now() + 3600_000).toISOString();
    await usage('Claude', 0, reset);
    const finished = await runner(`/api/runner/jobs/${job.id}/finish`, { fence: job.fence, status: 'failed', error: { code: 'USAGE_EXHAUSTED', message: `사용량 소진 — Claude 갱신 대기(예상 ${reset})` } });
    expect(finished.statusCode, finished.body).toBe(204);
    const b = await boot();
    expect(b.status).not.toBe('failed');
    expect(b.steps.find((s) => s.key === 'claude')?.status).toBe('wait');
    expect(b.steps.find((s) => s.key === 'codex')?.status).toBe('done');
    expect(b.progress).toMatchObject({ state: 'waiting', failure: null, runnerJob: { state: 'queued' }, wait: { reason: 'usage', usage: [{ agent: 'Claude' }] } });
    expect(Date.parse(b.progress.wait?.usage[0]?.resetAt ?? '')).toBe(Date.parse(reset));
    const next = (await ownerPool.query<{ payload: { resumeStep: string | null; runNo: number } }>(
      "select payload from runner_jobs where kind='bootstrap' and state='queued' order by record_no desc limit 1")).rows[0];
    expect(next?.payload).toMatchObject({ resumeStep: 'claude', runNo: 1 });
    expect(b.logs.at(-1)?.text).toBe('사용량 소진 — 갱신 뒤 자동으로 이어 함 — Claude 독립 분석부터');
    for (const log of b.logs) expect(log.text).not.toMatch(CODE);
    // 갱신 전에는 배정하지 않고, 지나면 배정한다.
    expect((await claim()).statusCode).toBe(204);
    await usage('Claude', 80, null);
    expect((await claim()).statusCode).toBe(200);
  });

  test('추정·Planning·분할 job도 USAGE_EXHAUSTED면 같은 내용으로 다시 넣고 처음 job ID(usageResumeOf)를 실어 진행 기록을 이어 쓰게 한다', async () => {
    const project = (await ownerPool.query<{ id: string }>('select id from projects limit 1')).rows[0]?.id;
    const first = (await ownerPool.query<{ id: string }>(`insert into runner_jobs(project_id,epoch,kind,payload,dedup_key,state,lease_owner,lease_until,fence)
      values($1,(select epoch from system_state where id=1),'estimate',$2,'estimate:usage-test','leased','runner:test-runner',now()+interval '60 seconds',1) returning id`,
    [project, { tasks: [], policy: { per: 'each' } }])).rows[0]?.id ?? '';
    const started = await runner(`/api/runner/jobs/${first}/start`, { fence: 1, hostId: 'host-1', bootId: 'boot-1', installedSubagents: [] });
    expect(started.statusCode, started.body).toBe(200);
    await usage('Codex', 0, null);
    const finished = await runner(`/api/runner/jobs/${first}/finish`, { fence: 1, status: 'failed', error: { code: 'USAGE_EXHAUSTED', message: '사용량 소진 — Codex 갱신 시각 모름(60분 뒤 다시 확인)' } });
    expect(finished.statusCode, finished.body).toBe(204);
    const again = (await ownerPool.query<{ id: string; state: string; payload: Record<string, unknown> }>("select id,state,payload from runner_jobs where dedup_key=$1", [`usage:${first}:1`])).rows;
    expect(again).toEqual([{ id: expect.any(String), state: 'queued', payload: { tasks: [], policy: { per: 'each' }, usageResumeOf: first } }]);
    // 갱신 전에는 이 종류도 배정하지 않는다.
    expect((await runner('/api/runner/jobs/claim', { kinds: ['estimate'], capacity: 4 })).statusCode).toBe(204);
    // 두 번째 소진도 처음 job ID를 그대로 잇는다.
    const second = again[0]?.id ?? '';
    await ownerPool.query("update runner_jobs set state='started',lease_owner='runner:test-runner',lease_until=now()+interval '60 seconds',fence=1 where id=$1", [second]);
    expect((await runner(`/api/runner/jobs/${second}/finish`, { fence: 1, status: 'failed', error: { code: 'USAGE_EXHAUSTED', message: '사용량 소진' } })).statusCode).toBe(204);
    expect((await ownerPool.query<{ payload: Record<string, unknown> }>('select payload from runner_jobs where dedup_key=$1', [`usage:${second}:1`])).rows[0]?.payload).toMatchObject({ usageResumeOf: first });
    // 다른 실패 코드는 다시 넣지 않는다(지금처럼 실패).
    const other = (await ownerPool.query<{ id: string }>(`insert into runner_jobs(project_id,epoch,kind,payload,dedup_key,state,lease_owner,lease_until,fence)
      values($1,(select epoch from system_state where id=1),'estimate','{}','estimate:other-fail','started','runner:test-runner',now()+interval '60 seconds',1) returning id`, [project])).rows[0]?.id ?? '';
    expect((await runner(`/api/runner/jobs/${other}/finish`, { fence: 1, status: 'failed', error: { code: 'PLANNING_AGENT_FAILED', message: '형식' } })).statusCode).toBe(204);
    expect((await ownerPool.query("select 1 from runner_jobs where dedup_key like $1", [`usage:${other}%`])).rowCount).toBe(0);
  });

});

