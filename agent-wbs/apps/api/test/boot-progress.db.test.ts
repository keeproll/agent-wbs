import { TEST_PIN, buildApp } from './pin-fixture.ts';
import { createPool, recreateTestDatabase, runMigrations, seedSystem } from '@awbs/db';
import { OPERATIONS } from '@awbs/shared/api';
import { createRequire } from 'node:module';
import { afterAll, beforeAll, describe, expect, inject, test } from 'vitest';
import { issueRunnerToken } from '../src/platform/credentials.ts';
import { installProjectRunner } from '../src/project/runner-routes.ts';
import { installRunner } from '../src/runner/routes.ts';

/*
 * 초기 분석 진행 표시(GET /api/project bootstrap.progress, 2026-11-30 owner 요청).
 * 운영 재분석 멈춤(유료 호출 19/19 도달 → 「다시 시도」 job이 queued로 계속 대기, 화면 변화 없음)을 재현해
 * 서버가 실행 중 · 한도 대기 · Runner 끊김 · 실패를 값으로 알려 주는지 본다. Runner job 임대는 project.db.test처럼 DB에서 직접 잡는다.
 */
const origin = 'http://127.0.0.1:3100';
const dbUrl = new URL(inject('testDatabaseUrl'));
dbUrl.pathname += '_bootprogress';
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
    github: { problem: string; missing: string[] } | null; leaseUntil: string | null } | null;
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

describe('초기 분석 진행 표시(bootstrap.progress)', () => {
  test('대기: Runner 생존 보고가 없으면 「Runner 끊김」, 마지막 보고 시각을 준다', async () => {
    let p = (await boot()).progress;
    expect(p).toMatchObject({ state: 'waiting', runnerJob: { state: 'queued' }, wait: { reason: 'runner_offline', lastHeartbeatAt: null }, failure: null });
    await heartbeat(3600);
    p = (await boot()).progress;
    expect(p.wait?.reason).toBe('runner_offline');
    expect(p.wait?.lastHeartbeatAt).not.toBeNull();
  });

  test('대기: 연결돼 있어도 유료 호출 한도 도달이면 「한도 대기」(n/n회)', async () => {
    await heartbeat(5);
    await paidCalls(19, 19);
    const p = (await boot()).progress;
    expect(p).toMatchObject({ state: 'waiting', wait: { reason: 'paid_limit', paidUsed: 19, paidLimit: 19 }, paid: { used: 19, limit: 19, reached: true } });
  });

  test('대기: 한도가 남으면 자원 보류 · 다른 작업 · Runner 시작 대기 순으로 이유를 고른다', async () => {
    await paidCalls(3, 30);
    expect((await boot()).progress.wait?.reason).toBe('pending');
    await ownerPool.query("insert into runner_readiness(key,status,detail,fix,at) values('resources','warn','메모리 여유 1.00GiB / 예비 4GiB','',now())");
    expect((await boot()).progress.wait?.reason).toBe('resources');
    await ownerPool.query("update runner_readiness set status='ok' where key='resources'");
    await ownerPool.query("update runner_jobs set resource_retry_at=now()+interval '5 minutes' where kind='bootstrap'");
    const held = (await boot()).progress;
    expect(held.wait).toMatchObject({ reason: 'resources' });
    expect(held.wait?.retryAt).not.toBeNull();
    await ownerPool.query("update runner_jobs set resource_retry_at=null where kind='bootstrap'");
    await ownerPool.query(`insert into runner_jobs(epoch,kind,payload,dedup_key,state,lease_owner,lease_until)
      values((select epoch from system_state where id=1),'repo_check','{}','other:busy','leased','runner:test-runner',now()+interval '1 minute')`);
    expect((await boot()).progress.wait).toMatchObject({ reason: 'busy', busyJobs: 1 });
    await ownerPool.query("update runner_jobs set state='done' where dedup_key='other:busy'");
  });

  // Codex 리뷰 P2-1: 실제 배정(claim)은 GitHub 연결 실패 · 권한 누락 · 토큰 만료에도 job을 주지 않는다(githubWriteBlocked).
  // 진행 표시도 같은 판정으로 「Runner 시작 대기」가 아니라 GitHub 원인을 알려야 한다.
  const SCOPES_OK = { contents: 'verified', pulls: 'verified', statuses: 'verified', metadata: 'verified' };
  test.each([
    ['failed', { status: 'failed', scopes: SCOPES_OK, expires: null }, { problem: 'failed', missing: [] }],
    ['missing_scope', { status: 'ok', scopes: { ...SCOPES_OK, contents: 'missing', pulls: 'missing' }, expires: null }, { problem: 'missing_scope', missing: ['contents', 'pulls'] }],
    ['expired', { status: 'ok', scopes: SCOPES_OK, expires: -60 }, { problem: 'expired', missing: [] }],
  ] as const)('대기: GitHub %s면 claim이 job을 주지 않고, 진행 표시도 GitHub 원인을 준다', async (_name, g, expected) => {
    await heartbeat(5);
    await paidCalls(3, 30);
    await ownerPool.query('update github_settings set status=$1,scopes=$2,expires_at=$3 where singleton',
      [g.status, g.scopes, g.expires === null ? null : new Date(Date.now() + g.expires * 1000)]);
    try {
      const claimed = await runner('/api/runner/jobs/claim', { kinds: ['bootstrap'], capacity: 4 });
      expect(claimed.statusCode, claimed.body).toBe(204);
      expect((await boot()).progress.wait).toMatchObject({ reason: 'github', github: expected });
    } finally {
      await ownerPool.query("update github_settings set status='ok',scopes=$1,expires_at=null where singleton", [SCOPES_OK]);
    }
  });

  test('대기: 서버 외부 쓰기 허가가 없으면 GitHub 대기(authority)', async () => {
    await ownerPool.query("update external_write_authority set state='blocked' where singleton");
    try {
      expect((await boot()).progress.wait).toMatchObject({ reason: 'github', github: { problem: 'authority', missing: [] } });
    } finally { await ownerPool.query("update external_write_authority set state='granted',reconciled_at=now() where singleton"); }
    expect((await boot()).progress.wait).toMatchObject({ reason: 'pending', github: null });
  });

  test('실행 중: 진행 단계·시작 시각·이번 분석의 몇 번째 유료 호출인지', async () => {
    const job = await lease('bootstrap');
    for (const key of ['check', 'unzip', 'repo']) {
      expect((await runner(`/api/runner/bootstrap/${job.id}/progress`, { fence: job.fence, stepKey: key, status: 'done', at: new Date().toISOString() })).statusCode).toBe(204);
    }
    expect((await runner(`/api/runner/bootstrap/${job.id}/progress`, { fence: job.fence, stepKey: 'codex', status: 'run', at: new Date().toISOString() })).statusCode).toBe(204);
    // 다른 분석의 호출(#3)은 세지 않는다. 이번 job의 #4는 끝났고 #5가 실행 중이다.
    await paidCalls(5, 30, [
      '#3 2026-11-30T08:00:00.000Z job=00000000-0000-4000-8000-000000000000 Codex gpt-5 high 결과=succeeded 종료=0',
      `#4 2026-11-30T08:01:00.000Z job=${job.id} Codex gpt-5 high 결과=succeeded 종료=0`,
      `#5 2026-11-30T08:02:00.000Z job=${job.id} Claude claude-opus high 결과=unknown`,
    ]);
    const p = (await boot()).progress;
    expect(p).toMatchObject({ state: 'running', wait: null, runnerJob: { state: 'leased' }, step: { key: 'codex' },
      calls: { count: 2, current: { n: 2, agent: 'Claude', at: '2026-11-30T08:02:00.000Z' } } });
    expect(p.step?.startedAt).not.toBeNull();
    expect(Date.parse(p.at)).toBeGreaterThanOrEqual(Date.parse(p.runnerJob?.since ?? ''));
    expect(p.paid).toEqual({ used: 5, limit: 30, reached: false, unlimited: false });
    // 한도 없음(2026-12-01 owner 결정): 장부가 M8 한도 30을 넘어도 대기가 아니고 실행 중이며, 전체 사용 수를 보낸다.
    await paidCalls(48, 'unlimited', [
      `#47 2026-11-30T08:01:00.000Z job=${job.id} Codex gpt-5 high 결과=succeeded 종료=0`,
      `#48 2026-11-30T08:02:00.000Z job=${job.id} Claude claude-opus high 결과=unknown`,
    ]);
    const open = (await boot()).progress;
    expect(open).toMatchObject({ state: 'running', wait: null, calls: { count: 2, current: { n: 2, agent: 'Claude' } } });
    expect(open.paid).toEqual({ used: 48, limit: null, reached: false, unlimited: true });
  });

  test('실행 중이라도 생존 보고가 끊기면 「Runner 끊김」 대기로 바꾼다', async () => {
    await heartbeat(3600);
    expect((await boot()).progress).toMatchObject({ state: 'waiting', wait: { reason: 'runner_offline' } });
    await heartbeat(5);
    expect((await boot()).progress.state).toBe('running');
  });

  // Codex 리뷰 P2-2: 생존 보고가 살아 있어도 임대(lease)가 끝나면 서버는 그 job의 보고를 409 LEASE_LOST로 거부한다.
  // 그런 job을 「실행 중」으로 보이면 안 된다. 시계 흔들림을 생각해 만료 뒤 5초까지는 실행 중으로 둔다.
  test('실행 중이라도 임대가 끝났으면(5초 여유 뒤) 「응답 없음 — 상태 확인 중」 대기로 바꾼다', async () => {
    const job = (await ownerPool.query<{ id: string; fence: number }>("select id,fence from runner_jobs where kind='bootstrap' and state='leased'")).rows[0];
    if (!job) throw new Error('임대 job 없음');
    try {
      await ownerPool.query("update runner_jobs set lease_until=clock_timestamp()-interval '2 seconds' where id=$1", [job.id]);
      expect((await boot()).progress.state).toBe('running');
      await ownerPool.query("update runner_jobs set lease_until=clock_timestamp()-interval '1 minute' where id=$1", [job.id]);
      const rejected = await runner(`/api/runner/bootstrap/${job.id}/progress`, { fence: job.fence, stepKey: 'codex', status: 'run', at: new Date().toISOString() });
      expect(rejected.statusCode).toBe(409);
      const p = (await boot()).progress;
      expect(p).toMatchObject({ state: 'waiting', step: { key: 'codex' }, calls: { current: null }, wait: { reason: 'lease_expired' } });
      expect(Date.parse(p.wait?.leaseUntil ?? '')).toBeLessThan(Date.parse(p.at));
    } finally {
      await ownerPool.query("update runner_jobs set lease_until=clock_timestamp()+interval '60 seconds' where id=$1", [job.id]);
    }
    expect((await boot()).progress.state).toBe('running');
  });

  test('실패: 단계 실패 이벤트(finished + code)를 종류로 알리고, Runner 보고 줄에 코드값이 없다', async () => {
    const job = (await ownerPool.query<{ id: string; fence: number }>("select id,fence from runner_jobs where kind='bootstrap' and state='leased'")).rows[0];
    if (!job) throw new Error('임대 job 없음');
    await paidCalls(19, 19, [
      `#4 2026-11-30T08:01:00.000Z job=${job.id} Codex gpt-5 high 결과=succeeded 종료=0`,
      `#5 2026-11-30T08:02:00.000Z job=${job.id} Claude claude-opus high 결과=succeeded 종료=0`,
    ]);
    // 코드 리뷰 시험 빈틈: 임대(leased) 상태에서 끝내면 서버는 prestart_failed로 적는다. 실제 실행처럼 시작(start)을 거쳐 finished 경로를 지난다.
    const started = await runner(`/api/runner/jobs/${job.id}/start`, { fence: job.fence, hostId: 'host-1', bootId: 'boot-1', installedSubagents: [] });
    expect(started.statusCode, started.body).toBe(200);
    expect((await boot()).progress).toMatchObject({ state: 'running', runnerJob: { state: 'started' } });
    const finished = await runner(`/api/runner/jobs/${job.id}/finish`, { fence: job.fence, status: 'failed',
      error: { code: 'PLANNING_STEP_FAILED', message: 'Codex 독립 분석 실패: AGENT_CALL_LIMIT: owner가 허용한 유료 호출을 모두 썼습니다.' } });
    expect(finished.statusCode, finished.body).toBe(204);
    const events = (await ownerPool.query<{ kind: string; code: string | null }>(
      "select kind,code from runner_job_events where job=$1 and kind in ('finished','prestart_failed')", [job.id])).rows;
    expect(events).toEqual([{ kind: 'finished', code: 'PLANNING_STEP_FAILED' }]);
    const b = await boot();
    expect(b.status).toBe('failed');
    expect(b.progress).toMatchObject({ state: 'failed', failure: { kind: 'paid_limit', current: true }, paid: { reached: true } });
    for (const log of b.logs) expect(log.text).not.toMatch(CODE);
    expect(b.logs.at(-1)?.text).toBe('분석 중단 — owner가 허용한 유료 AI 호출을 모두 써서 Runner가 AI 실행을 멈췄습니다.');
  });

  test('다시 시도 뒤 한도 대기: 직전 실행의 실패(current=false)와 한도 이유를 함께 준다(운영 781af430 재현)', async () => {
    const retry = await lead('POST', '/api/project/bootstrap/retry', { revision: null, runNo: 1 });
    expect(retry.statusCode, retry.body).toBe(202);
    const p = (await boot()).progress;
    expect(p).toMatchObject({ state: 'waiting', runnerJob: { state: 'queued' }, wait: { reason: 'paid_limit', paidUsed: 19, paidLimit: 19 },
      failure: { kind: 'paid_limit', current: false }, calls: { count: 2, current: null } });
  });

  test('예전 판이 남긴 「분석 중단 — 코드: 원문」 줄도 읽을 때 문장으로 바꾼다', async () => {
    await ownerPool.query(`insert into planning_job_logs(project_id,job,at,text)
      select project_id,id,clock_timestamp(),'분석 중단 — PLANNING_STEP_FAILED: 교차 검토 · 이견 조정 실패: 「cross」 결과의 형식이 틀려 저장하지 않습니다: 모양이 다릅니다'
      from planning_jobs where kind='bootstrap'`);
    const b = await boot();
    expect(b.logs.at(-1)?.text).toBe('분석 중단 — Agent가 돌려준 결과의 형식이 맞지 않아 저장하지 않았습니다.');
  });
});
