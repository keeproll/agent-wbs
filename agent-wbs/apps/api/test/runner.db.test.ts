import { TEST_PIN } from './pin-fixture.ts';
import { OPERATIONS } from '@awbs/shared/api';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, test, vi } from 'vitest';
import { createPool, recreateTestDatabase, runMigrations, seedSystem } from '@awbs/db';
import { buildApp } from './pin-fixture.ts';
import { issueRunnerToken } from '../src/platform/credentials.ts';
import { inEpoch } from '../src/platform/transaction.ts';
import { watchRunner } from '../src/runner/watch.ts';
import { grantExternalAfterReconcile, handover, retryFailedAttempt } from '../src/runner/service.ts';
import { installRunner } from '../src/runner/routes.ts';
import { required, RunnerRepository } from '../src/runner/repository.ts';
import { attemptFor } from './m208-fixture.ts';
import { gradesCommand } from '../src/platform/grades-cli.ts';
import { taskGradesCommand } from '../src/platform/task-grades-cli.ts';
import { startupRejudge } from '../src/policy/startup-rejudge.ts';
import { runnerState } from '../src/runner/state.ts';

// 이 파일은 상한 없는 등급 정책(G§7.3 xhigh·max 상향·재개)을 본다. 최대 Effort 상한(B-5, 기본 high)은 fix-s.db.test.ts가 따로 본다.
const savedEffortCap = process.env.AWBS_AGENT_MAX_EFFORT;
beforeAll(() => { process.env.AWBS_AGENT_MAX_EFFORT = 'max'; });
afterAll(() => { if (savedEffortCap === undefined) delete process.env.AWBS_AGENT_MAX_EFFORT; else process.env.AWBS_AGENT_MAX_EFFORT = savedEffortCap; });

// test:db가 안전성을 확인한 주소에서 이 파일 전용 DB를 만든다. 주소가 없으면 준비 단계에서 실패한다.
describe('runner 실제 PostgreSQL 검증', () => {
  const dbUrl = new URL(inject('testDatabaseUrl'));
  dbUrl.pathname += '_runner';
  const url = dbUrl.href;
  const owner = createPool(url, { onError: () => undefined });
  const appUrl = new URL(url);
  appUrl.searchParams.set('options', '-c role=awbs_app');
  const pool = createPool(appUrl.href, { onError: () => undefined });
  const app = buildApp(pool);
  installRunner(app, pool);
  const origin = 'http://127.0.0.1:3100';
  const sha = 'a'.repeat(40);
  let bearer: string, cookie: string, csrf: string, project: string, wp: string;
  let sequence = 0;
  const headers = () => ({ authorization: `Bearer ${bearer}`, 'x-project-epoch': '1', 'idempotency-key': randomUUID() });
  const lead = () => ({ cookie, origin, 'x-csrf-token': csrf, 'idempotency-key': randomUUID() });
  const post = (path: string, payload: object) => app.inject({ method: 'POST', url: `/api/runner/${path}`, headers: headers(), payload });
  const now = () => new Date().toISOString();
  const freePayload = (kind: string) => kind === 'repo_check' ? { repoCheckId: randomUUID(), url: 'https://github.com/test/runner' } : kind === 'github_check' ? { mode: 'gh' } : { pr: 1 };
  async function task(group: string | null = null) {
    const key = `TASK-${String(++sequence).padStart(4, '0')}`;
    const row = (await owner.query(`insert into tasks(project_id,task_key,wbs_node_id,sort_order,title,work_type,primary_domain,related_domains,priority,assignee_agent,verifier_agent,status,verif_state,conflict_group)
      values($1,$2,$3,1,'실행 시험','Implementation','BE','{}',1,'Codex','Codex','ready','none',$4) returning id`, [project, key, wp, group])).rows[0] as { id: string };
    await owner.query("insert into task_specs(project_id,task,overview,spec,ac,revision) values($1,$2,'{}','{}','[]',1)", [project, row.id]);
    await owner.query("insert into task_grades(project_id,task,role,model_id,effort,reason,locked,effective_from) values($1,$2,'dev','gpt-6.1-sol','high','시험',false,now()),($1,$2,'qa','gpt-6.1-sol','high','시험',false,now())", [project, row.id]);
    return { id: row.id, key };
  }
  async function request(key: string, kind = 'dev') {
    const version = (await owner.query("select to_char(updated_at at time zone 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') as v from tasks where task_key=$1", [key])).rows[0] as { v: string };
    return app.inject({ method: 'POST', url: `/api/tasks/${key}/runs`, headers: lead(), payload: { updatedAt: version.v, kind } });
  }
  async function claim(kinds = ['attempt']) {
    return post('jobs/claim', { kinds, capacity: 20 });
  }
  async function claimed(group: string | null = null) {
    const t = await task(group);
    const requested = await request(t.key);
    expect(requested.statusCode, requested.body).toBe(202);
    const r = await claim();
    expect(r.statusCode, r.body).toBe(200);
    return { t, job: r.json<{ job: { id: string; fence: number } }>().job };
  }
  const start = (job: { id: string; fence: number }, extra = {}) => post(`jobs/${job.id}/start`, { fence: job.fence, hostId: 'host-a', bootId: 'boot-a', headSha: sha, installedSubagents: [], ...extra });
  async function hold(job: string) { return (await owner.query('select * from execution_holds where job=$1', [job])).rows[0]; }
  async function release(job: { id: string; fence: number }, proof: object, slots = false) {
    return post(`jobs/${job.id}/${slots ? 'slots/release' : 'release'}`, { fence: job.fence, hostId: 'host-a', proof, at: now() });
  }
  beforeAll(async () => {
    await recreateTestDatabase(url);
    await runMigrations(owner);
    await seedSystem(owner);
    bearer = await issueRunnerToken(pool, 'runner-test', 'fake');
    const token = TEST_PIN;
    const login = await app.inject({ method: 'POST', url: '/api/auth/session', headers: { origin }, payload: { method: 'pin', pin: token } });
    cookie = String(login.headers['set-cookie']).split(';')[0] ?? '';
    csrf = (await app.inject({ url: '/api/session', headers: { cookie } })).json<{ csrfToken: string }>().csrfToken;
  });
  beforeEach(async () => {
    await owner.query('update app_settings set workflow=null where singleton');
    await owner.query('update concurrency_settings set subagent_budget=\'{"dev":0,"qa":0}\' where singleton');
    await owner.query("insert into github_settings(mode,status,scopes) values('gh','ok',$1) on conflict(singleton) do nothing", [{ contents: 'verified', pulls: 'verified', statuses: 'verified', metadata: 'verified' }]);
    // 초기화 서비스 대신 전용 DB의 시험 자료만 비운다. 불변 기록 트리거도 이 시험 연결에서만 우회한다.
    await owner.query("set session_replication_role=replica");
    await owner.query("truncate projects, runner_jobs, execution_holds, task_attempts, task_specs, task_grades, tasks, wbs_nodes, task_history, runner_job_events, runner_sessions, runner_hosts, runner_concurrency_log, runner_readiness, agent_usage, agent_models, cli_observation_grades, idempotency_keys, external_write_authority cascade");
    await owner.query("set session_replication_role=origin");
    await owner.query("update system_state set cleanup_status='none' where id=1");
    project = ((await owner.query("insert into projects(name,repo_url,repo_owner,repo_name,lead_instruction,phase) values('시험','https://github.com/test/runner','test','runner','','active') returning id")).rows[0] as { id: string }).id;
    await owner.query("insert into input_versions(project_id,v,commit_sha,files,md_list,changes,instruction) values($1,1,$2,'[]','[]','[]','')", [project,sha]);
    const phase = ((await owner.query("insert into wbs_nodes(project_id,node_key,kind,title,sort_order) values($1,'PH-1','phase','단계',1) returning id", [project])).rows[0] as { id: string }).id;
    wp = ((await owner.query("insert into wbs_nodes(project_id,node_key,kind,parent_id,title,sort_order) values($1,'WP-1','work_package',$2,'묶음',1) returning id", [project, phase])).rows[0] as { id: string }).id;
    expect((await post('host', { hostId: 'host-a', bootId: 'boot-a', cpu: 'fake', cores: 20, memGB: 32, swapGB: 0, diskFreeGB: 100, os: 'fake' })).statusCode).toBe(200);
    await post('models', { agent: 'Codex', models: [{ id: 'gpt-6.1-sol', label: '시험', efforts: ['high', 'xhigh', 'max'] }] });
    await owner.query("update agent_models set allowed=true where agent='Codex' and model_id='gpt-6.1-sol'");
    await post('readiness', { at: now(), items: ['codex','git','node','pnpm','pg','repo','disk','subs'].map(key => ({ key, status: 'ok', detail: '' })) });
    await post('usage', { agent: 'Codex', remainPct: 100, resetAt: now() });
  });
  afterAll(async () => { await app.close(); await pool.end(); await owner.end(); });

  test('holds 조회는 현재 principal·epoch의 미해제 보유만 읽으며 fence·lease를 보존한다', async () => {
    const { job } = await claimed();
    const before = await hold(job.id);
    const beforeJob = (await owner.query('select state,fence,lease_until,updated_at from runner_jobs where id=$1', [job.id])).rows;
    const otherToken = await issueRunnerToken(pool, 'runner-other', 'fake');
    const response = await app.inject({ url: '/api/runner/holds', headers: headers() });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().holds).toMatchObject([{ job: job.id, fence: job.fence, host_id: 'host-a', boot_id: 'boot-a', slot_state: 'reserved', lease_owner: expect.stringMatching(/^runner:/), lease_until: expect.any(String) }]);
    expect(await hold(job.id)).toEqual(before);
    expect((await owner.query('select state,fence,lease_until,updated_at from runner_jobs where id=$1', [job.id])).rows).toEqual(beforeJob);
    const other = await app.inject({ url: '/api/runner/holds', headers: { ...headers(), authorization: `Bearer ${otherToken}` } });
    expect(other.statusCode, other.body).toBe(200);
    expect(other.json()).toEqual({ holds: [] });
    await owner.query('set session_replication_role=replica');
    try { await owner.query('update execution_holds set epoch=0 where job=$1', [job.id]); }
    finally { await owner.query('set session_replication_role=origin'); }
    expect((await app.inject({ url: '/api/runner/holds', headers: headers() })).json()).toEqual({ holds: [] });
  });

  test('시작 전 자원 반환은 같은 job·잠금·fence를 유지하고 임대 횟수를 되돌린다', async () => {
    const { job,t } = await claimed('same-group');
    const payload = { fence:job.fence,hostId:'host-a',bootId:'boot-a',reason:'resources' };
    expect((await post(`jobs/${job.id}/return`,{ ...payload,fence:job.fence+1 })).statusCode).toBe(409);
    expect((await post(`jobs/${job.id}/return`,{ ...payload,bootId:'old-boot' })).statusCode).toBe(409);
    const h = headers();
    const send = () => app.inject({ method:'POST',url:`/api/runner/jobs/${job.id}/return`,headers:h,payload });
    expect((await send()).statusCode).toBe(204);
    expect((await send()).headers['idempotency-replayed']).toBe('true');
    expect((await owner.query('select state,fence,attempts,lease_owner,lease_until from runner_jobs where id=$1',[job.id])).rows).toEqual([
      { state:'queued',fence:job.fence,attempts:0,lease_owner:null,lease_until:null },
    ]);
    expect(await hold(job.id)).toMatchObject({ slot_state:'none',lock_state:'held',fence:job.fence,closed_at:null,release_proof:'no_process' });
    expect((await owner.query('select count(*)::int n from task_attempts')).rows).toEqual([{ n:0 }]);
    expect((await start(job)).statusCode).toBe(409);
    expect((await claim()).statusCode).toBe(204);
    await owner.query("update runner_jobs set resource_retry_at=clock_timestamp()-interval '1 second' where id=$1",[job.id]);
    const next = (await claim()).json().job as typeof job;
    expect(next).toMatchObject({ id:job.id,fence:job.fence+1 });
    expect((await send()).headers['idempotency-replayed']).toBe('true');
    expect(await hold(job.id)).toMatchObject({ slot_state:'reserved',fence:next.fence,lock_state:'held',closed_at:null });
    expect((await post(`jobs/${job.id}/return`,payload)).statusCode).toBe(409);
    expect((await start(next)).statusCode).toBe(200);
    expect((await post(`jobs/${job.id}/return`,{ ...payload,fence:next.fence })).statusCode).toBe(409);
    expect((await owner.query('select status from tasks where id=$1',[t.id])).rows).toEqual([{ status:'running' }]);
  });

  test('프로세스를 등록한 예약과 다른 Runner는 자원 반환을 할 수 없다', async () => {
    const { job } = await claimed();
    const payload = { fence:job.fence,hostId:'host-a',bootId:'boot-a',reason:'resources' };
    const other = await issueRunnerToken(pool,'other-return','fake');
    expect((await app.inject({ method:'POST',url:`/api/runner/jobs/${job.id}/return`,headers:{ ...headers(),authorization:`Bearer ${other}` },payload })).statusCode).toBe(409);
    expect((await post(`jobs/${job.id}/process`,{ fence:job.fence,processGroup:123,cgroup:null })).statusCode).toBe(204);
    expect((await post(`jobs/${job.id}/return`,payload)).statusCode).toBe(409);
    expect(await hold(job.id)).toMatchObject({ slot_state:'active',pgid:123 });
  });

  test('시도 job이 아닌 외부 작업에는 자원 반환을 적용하지 않는다', async () => {
    await owner.query("insert into runner_jobs(project_id,epoch,kind,payload,dedup_key,state) values($1,1,'ci_retry',$2,'return-ci','queued')",[project,{ runId:randomUUID(),pr:1,commit:sha }]);
    const job=(await claim(['ci_retry'])).json().job as { id:string;fence:number };
    expect((await post(`jobs/${job.id}/return`,{ fence:job.fence,hostId:'host-a',bootId:'boot-a',reason:'resources' })).statusCode).toBe(409);
    expect(await hold(job.id)).toMatchObject({ closed_at:null,slot_state:'reserved',lock_state:'none' });
  });

  test.each(['host','boot'])('반환 대기 뒤 %s 변경·재시작에도 옛 보유를 보존하고 새 Runner가 claim·인계한다', async change => {
    const { job,t }=await claimed();
    expect((await post(`jobs/${job.id}/return`,{ fence:job.fence,hostId:'host-a',bootId:'boot-a',reason:'resources' })).statusCode).toBe(204);
    const previous=await hold(job.id);
    const hostId=change==='host' ? 'host-new' : 'host-a';
    for (const bootId of ['boot-new','boot-restarted']) expect((await post('host',{ hostId,bootId,cpu:'fake',cores:20,memGB:32,swapGB:0,diskFreeGB:100,os:'fake' })).statusCode).toBe(200);
    const archived=(await owner.query('select * from execution_holds where id=$1',[previous?.id])).rows[0];
    if (change==='host') expect(archived).toMatchObject({ lock_state:'orphaned',closed_at:expect.any(Date) });
    const token=await issueRunnerToken(pool,'restarted-return','fake');
    const nextPost=(path:string,payload:object)=>app.inject({ method:'POST',url:`/api/runner/${path}`,headers:{ ...headers(),authorization:`Bearer ${token}` },payload });
    await owner.query("update runner_jobs set resource_retry_at=clock_timestamp()-interval '1 second' where id=$1",[job.id]);
    const response=await nextPost('jobs/claim',{ kinds:['attempt'],capacity:20 });
    expect(response.statusCode,response.body).toBe(200);
    const next=response.json().job as typeof job;
    expect(next).toMatchObject({ id:job.id,fence:job.fence+1 });
    const current=await inEpoch(pool,1,c=>new RunnerRepository(c).hold(job.id));
    expect(current).toMatchObject({ host_id:hostId,boot_id:'boot-restarted',slot_state:'reserved',closed_at:null });
    if (change==='host') {
      expect(current?.id).not.toBe(previous?.id);
      expect((await owner.query('select * from execution_holds where id=$1',[previous?.id])).rows[0]).toEqual(archived);
      await expect(owner.query('update execution_holds set slots=0 where id=$1',[previous?.id])).rejects.toThrow('closed hold is immutable');
    }
    expect((await start(job)).statusCode).toBe(409);
    expect((await post(`jobs/${job.id}/return`,{ fence:job.fence,hostId:'host-a',bootId:'boot-a',reason:'resources' })).statusCode).toBe(409);
    const started=await nextPost(`jobs/${next.id}/start`,{ fence:next.fence,hostId,bootId:'boot-restarted',headSha:sha,installedSubagents:[] });
    expect(started.statusCode,started.body).toBe(200);
    expect((await nextPost(`jobs/${job.id}/slots/release`,{ fence:next.fence,hostId,proof:{ kind:'no_process',bootId:'boot-restarted' },at:now() })).statusCode).toBe(204);
    const qa=await inEpoch(pool,1,async c=>{
      await c.query("update task_attempts set status='completed',ended_at=now() where id=$1",[started.json().attemptId]);
      await c.query("update tasks set status='qa' where id=$1",[t.id]);
      await c.query("insert into ci_runs(project_id,run_key,stage,pipeline_sha,head_sha,ref,task,attempt,trigger,status,job,fence) values($1,'CI-return',1,$2,$2,'agent/test',$3,$4,'task','pass',$5,$6)",[project,sha,t.id,started.json().attemptId,job.id,next.fence]);
      return handover(c,job.id,'qa',started.json().attemptId);
    });
    const claimedQa=await nextPost('jobs/claim',{ kinds:['attempt'],capacity:20 });
    expect(claimedQa.statusCode,claimedQa.body).toBe(200);
    expect(claimedQa.json().job.id).toBe(qa);
  });

  test('연속 반환은 지수 대기와 3회 상한 뒤 경보·5분 보류를 남기고 시작하면 해소한다', async () => {
    let { job }=await claimed();
    for (let n=1;n<=5;n++) {
      expect((await post(`jobs/${job.id}/return`,{ fence:job.fence,hostId:'host-a',bootId:'boot-a',reason:'resources' })).statusCode).toBe(204);
      expect((await claim()).statusCode).toBe(204);
      const expected=n>3 ? 300 : 2**(n-1);
      const row=(await owner.query('select resource_returns,attempts,extract(epoch from resource_retry_at-clock_timestamp())::float8 seconds from runner_jobs where id=$1',[job.id])).rows[0];
      expect(row).toMatchObject({ resource_returns:Math.min(n,4),attempts:0 });
      expect(row?.seconds).toBeGreaterThan(expected-1);
      expect(row?.seconds).toBeLessThanOrEqual(expected);
      await owner.query("update runner_jobs set resource_retry_at=clock_timestamp()-interval '1 second' where id=$1",[job.id]);
      job=(await claim()).json().job as typeof job;
    }
    expect((await owner.query('select count(*)::int n from alerts where key=$1 and resolved_at is null',[`runner:resources:${job.id}`])).rows).toEqual([{ n:1 }]);
    expect((await start(job)).statusCode).toBe(200);
    expect((await owner.query('select resource_returns,resource_retry_at from runner_jobs where id=$1',[job.id])).rows).toEqual([{ resource_returns:0,resource_retry_at:null }]);
    expect((await owner.query('select count(*)::int n from alerts where key=$1 and resolved_at is null',[`runner:resources:${job.id}`])).rows).toEqual([{ n:0 }]);
  });

  test('정리가 덜 된 queued 보유는 claim 전에 거부하고 뒤의 후보를 계속 찾는다', async () => {
    const { job }=await claimed();
    await owner.query("update runner_jobs set state='queued' where id=$1",[job.id]);
    const other=await task(); expect((await request(other.key)).statusCode).toBe(202);
    const response=await claim();
    expect(response.statusCode,response.body).toBe(200);
    expect(response.json().job.payload.taskKey).toBe(other.key);
    expect((await owner.query('select state,fence,attempts from runner_jobs where id=$1',[job.id])).rows).toEqual([{ state:'queued',fence:job.fence,attempts:1 }]);
  });

  test.each(['return','qa'])('%s 대기 중 팀장이 Agent를 바꾸면 옛 보유를 닫고 새 Agent로 예약·시작한다', async waiting => {
    const { t,job }=await claimed('Agent 변경');
    let waitingId=job.id;
    if (waiting==='return') {
      expect((await post(`jobs/${job.id}/return`,{ fence:job.fence,hostId:'host-a',bootId:'boot-a',reason:'resources' })).statusCode).toBe(204);
    } else {
      const started=await start(job); expect(started.statusCode,started.body).toBe(200);
      await release(job,{ kind:'no_process',bootId:'boot-a' },true);
      waitingId=required(await inEpoch(pool,1,async c=>{
        await c.query("update task_attempts set status='completed',ended_at=now() where id=$1",[started.json().attemptId]);
        await c.query("update tasks set status='qa' where id=$1",[t.id]);
        await c.query("insert into ci_runs(project_id,run_key,stage,pipeline_sha,head_sha,ref,task,attempt,trigger,status,job,fence) values($1,'CI-agent-change',1,$2,$2,'agent/test',$3,$4,'task','pass',$5,$6)",[project,sha,t.id,started.json().attemptId,job.id,job.fence]);
        return handover(c,job.id,'qa',started.json().attemptId);
      }));
    }
    const previous=await hold(waitingId);
    await post('models',{ agent:'Claude',models:[{ id:'claude-opus-5-5',label:'시험',efforts:['high'] }] });
    await owner.query("update agent_models set allowed=true where agent='Claude'");
    await post('readiness',{ at:now(),items:['claude','codex','git','node','pnpm','pg','repo','disk','subs'].map(key=>({ key,status:'ok',detail:'' })) });
    await post('usage',{ agent:'Claude',remainPct:100,resetAt:now() });
    await owner.query("update task_grades set model_id='claude-opus-5-5' where task=$1 and role=$2",[t.id,waiting==='return' ? 'dev' : 'qa']);
    const current=(await app.inject({ url:`/api/tasks/${t.key}`,headers:lead() })).json();
    const patched=await app.inject({ method:'PATCH',url:`/api/tasks/${t.key}`,headers:lead(),payload:{ updatedAt:current.updatedAt,...(waiting==='return' ? { assigneeAgent:'Claude' } : { verifierAgent:'Claude' }) } });
    expect(patched.statusCode,patched.body).toBe(200);
    await owner.query("update runner_jobs set resource_retry_at=clock_timestamp()-interval '1 day' where id=$1",[waitingId]);
    const response=await claim(); expect(response.statusCode,response.body).toBe(200);
    const next=response.json().job as typeof job;
    expect(next).toMatchObject({ id:waitingId,payload:{ agent:'Claude' } });
    const replaced=await inEpoch(pool,1,c=>new RunnerRepository(c).hold(waitingId));
    expect(replaced).toMatchObject({ agent:'Claude',lock_state:'held',slot_state:'reserved',closed_at:null });
    expect(replaced?.id).not.toBe(previous?.id);
    expect((await owner.query('select agent,lock_state,closed_at from execution_holds where id=$1',[previous?.id])).rows[0]).toMatchObject({ agent:'Codex',lock_state:'released',closed_at:expect.any(Date) });
    const started=await start(next); expect(started.statusCode,started.body).toBe(200);
    expect((await owner.query('select agent,model_id from task_attempts where id=$1',[started.json().attemptId])).rows).toEqual([{ agent:'Claude',model_id:'claude-opus-5-5' }]);
  });

  test.each(['cancelled','failed','done'])('자원 보류 job이 %s로 끝나면 같은 경보를 해소한다', async state => {
    const { job }=await claimed();
    await owner.query('update runner_jobs set resource_returns=3 where id=$1',[job.id]);
    expect((await post(`jobs/${job.id}/return`,{ fence:job.fence,hostId:'host-a',bootId:'boot-a',reason:'resources' })).statusCode).toBe(204);
    expect((await owner.query('select count(*)::int n from alerts where key=$1 and resolved_at is null',[`runner:resources:${job.id}`])).rows).toEqual([{ n:1 }]);
    await inEpoch(pool,1,c=>new RunnerRepository(c).state(job.id,state));
    expect((await owner.query('select count(*)::int n from alerts where key=$1 and resolved_at is null',[`runner:resources:${job.id}`])).rows).toEqual([{ n:0 }]);
  });

  test('review: 준비 중 서버 등급이 바뀌면 이전 등급 CLI 실행을 거부해야 한다', async () => {
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { createApiClient } = await import('../../../../agent-runner/src/api/client.ts');
    const { Outbox } = await import('../../../../agent-runner/src/api/outbox.ts');
    const { Secret } = await import('../../../../agent-runner/src/security/secret.ts');
    const { State } = await import('../../../../agent-runner/src/state/state.ts');
    const { Execution } = await import('../../../../agent-runner/src/exec/session.ts');
    const { HeavySemaphore } = await import('../../../../agent-runner/src/resources/heavy.ts');
    const { ResourceReporter } = await import('../../../../agent-runner/src/resources/reporter.ts');
    const { installFakeCli } = await import('../../../../agent-runner/test/fakes/cli.ts');
    const t = await task();
    const home = await mkdtemp(join(process.env.AWBS_TEST_TMP ?? tmpdir(), 'fix1-review-grade-'));
    const state = await State.open(home);
    await state.update(d => { d.epoch = 1; });
    const fake = installFakeCli(join(home, 'fake'), 'codex', { lines: [{ type: 'thread.started', thread_id: 'new-thread' }, { type: 'turn.completed', usage: {} }] });
    const api = createApiClient({ baseUrl: 'http://fake.invalid', token: new Secret(bearer), fetch: async (input, init) => {
      const u = new URL(String(input));
      const r = await app.inject({ method: init?.method as 'GET' | 'POST', url: u.pathname + u.search, headers: Object.fromEntries(new Headers(init?.headers)), ...(init?.body && { payload: String(init.body) }) });
      return new Response(r.statusCode === 204 ? null : r.body, { status: r.statusCode, headers: r.headers as Record<string, string> });
    } });
    const reporter = new ResourceReporter({ api, epoch: () => 1, heavy: new HeavySemaphore(1) });
    await reporter.reportHost({ hostId: 'host-a', bootId: 'boot-a', cpu: 'fake', cores: 20, memGB: 32, swapGB: 0, diskFreeGB: 100, os: 'fake' });
    const exec = new Execution({ canStart: (agent, slots, local) => reporter.canStart(agent, slots, local), home, identity: { hostId: 'host-a', bootId: 'boot-a' }, api, outbox: new Outbox(state, api), epoch: () => 1, ready: () => true, env: { PATH: process.env.PATH }, binaries: { Codex: fake.path, Claude: fake.path }, prepare: async () => {
      await owner.query("update task_grades set effort='max' where task=$1 and role='dev'", [t.id]);
      return { cwd: home, headSha: sha };
    }, budget: () => 0, sessions: [], heavy: new HeavySemaphore(1), isolation: { name: 'fake', flags: () => [], wrap: l => l } });
    try {
      await exec.recover();
      expect((await request(t.key)).statusCode).toBe(202);
      const claimResponse = await claim();
      expect(claimResponse.statusCode).toBe(200);
      const job = claimResponse.json().job;
      const fullJob = (await owner.query('select * from runner_jobs where id=$1', [job.id])).rows[0];
      await expect(exec.run({ ...job, kind: 'attempt', payload: fullJob.payload, leaseUntil: fullJob.lease_until.toISOString() })).rejects.toMatchObject({ error: { code: 'CLAIM_REJECTED' } });
      expect((await owner.query('select effort,status from task_attempts where job=$1', [job.id])).rows).toEqual([{ effort: 'max', status: 'interrupted' }]);
      expect((await hold(job.id)).closed_at).not.toBeNull();
      expect(fake.calls()).toHaveLength(0);
    } finally { await exec.shutdown(); await state.close(); await rm(home, { recursive: true, force: true }); }
  });

  test.each(['before', 'after-process'])('review2: 미보고 메모리 보류를 ① 명령에 적용하고 슬롯을 정리한다(%s)', async stage => {
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { createApiClient } = await import('../../../../agent-runner/src/api/client.ts');
    const { Outbox } = await import('../../../../agent-runner/src/api/outbox.ts');
    const { Secret } = await import('../../../../agent-runner/src/security/secret.ts');
    const { State } = await import('../../../../agent-runner/src/state/state.ts');
    const { Execution } = await import('../../../../agent-runner/src/exec/session.ts');
    const { HeavySemaphore } = await import('../../../../agent-runner/src/resources/heavy.ts');
    const { ResourceReporter } = await import('../../../../agent-runner/src/resources/reporter.ts');
    const { installFakeCli } = await import('../../../../agent-runner/test/fakes/cli.ts');
    const t = await task();
    const home = await mkdtemp(join(process.env.AWBS_TEST_TMP ?? tmpdir(), 'fix2-review-grade-'));
    const state = await State.open(home);
    await state.update(d => { d.epoch = 1; });
    const fake = installFakeCli(join(home, 'fake'), 'codex', { lines: [{ type: 'thread.started', thread_id: 'new-thread' }, { type: 'turn.completed', usage: {} }] });
    let commandPhase = false;
    const api = createApiClient({ baseUrl: 'http://fake.invalid', token: new Secret(bearer), fetch: async (input, init) => {
      const u = new URL(String(input));
      const r = await app.inject({ method: init?.method as 'GET' | 'POST', url: u.pathname + u.search, headers: Object.fromEntries(new Headers(init?.headers)), ...(init?.body && { payload: String(init.body) }) });
      if (commandPhase && stage === 'after-process' && u.pathname.endsWith('/process')) reporter.observe({ cpuPct: 1, memFreeGB: 0, swapUsedGB: 0 });
      return new Response(r.statusCode === 204 ? null : r.body, { status: r.statusCode, headers: r.headers as Record<string, string> });
    } });
    const reporter = new ResourceReporter({ api, epoch: () => 1, heavy: new HeavySemaphore(1) });
    await reporter.reportHost({ hostId: 'host-a', bootId: 'boot-a', cpu: 'fake', cores: 20, memGB: 32, swapGB: 0, diskFreeGB: 100, os: 'fake' });
    const exec = new Execution({ canStart: (agent, slots, local) => reporter.canStart(agent, slots, local), home, identity: { hostId: 'host-a', bootId: 'boot-a' }, api, outbox: new Outbox(state, api), epoch: () => 1, ready: () => true, env: { PATH: process.env.PATH }, binaries: { Codex: fake.path, Claude: fake.path }, prepare: async () => {
      return { cwd: home, headSha: sha };
    }, budget: () => 0, sessions: [], heavy: new HeavySemaphore(1), isolation: { name: 'fake', flags: () => [], wrap: l => l } });
    try {
      await exec.recover();
      expect((await request(t.key)).statusCode).toBe(202);
      const claimResponse = await claim();
      expect(claimResponse.statusCode).toBe(200);
      const job = claimResponse.json().job;
      const fullJob = (await owner.query('select * from runner_jobs where id=$1', [job.id])).rows[0];
      const result = await exec.run({ ...job, kind: 'attempt', payload: fullJob.payload, leaseUntil: fullJob.lease_until.toISOString() });
      expect(result.ok).toBe(true);
      commandPhase = true;
      if (stage === 'before') reporter.observe({ cpuPct: 1, memFreeGB: 0, swapUsedGB: 0 });
      await expect(exec.command({ id: job.id, fence: job.fence, epoch: 1 }, 'Codex', { file: fake.path, args: [], cwd: home, env: {}, stdin: '① 검사' })).rejects.toThrow('memory_pressure');
      expect(reporter.canStart('Codex', 1, [])).toMatchObject({ ok: false, reason: 'memory_pressure' });
      expect(fake.calls()).toHaveLength(1);
      expect((await hold(job.id)).slot_state).toBe('none');
    } finally { await exec.shutdown(); await state.close(); await rm(home, { recursive: true, force: true }); }
  });

  test('review3: process 등록이 거부돼도 서버 슬롯은 종료 증명으로 반환해야 한다', async () => {
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { createApiClient } = await import('../../../../agent-runner/src/api/client.ts');
    const { Outbox } = await import('../../../../agent-runner/src/api/outbox.ts');
    const { Secret } = await import('../../../../agent-runner/src/security/secret.ts');
    const { State } = await import('../../../../agent-runner/src/state/state.ts');
    const { Execution } = await import('../../../../agent-runner/src/exec/session.ts');
    const { HeavySemaphore } = await import('../../../../agent-runner/src/resources/heavy.ts');
    const { ResourceReporter } = await import('../../../../agent-runner/src/resources/reporter.ts');
    const { installFakeCli } = await import('../../../../agent-runner/test/fakes/cli.ts');
    const t = await task();
    const home = await mkdtemp(join(process.env.AWBS_TEST_TMP ?? tmpdir(), 'review3-release-reject-'));
    const state = await State.open(home);
    await state.update(d => { d.epoch = 1; });
    const fake = installFakeCli(join(home, 'fake'), 'codex', { lines: [{ type: 'thread.started', thread_id: 'new-thread' }, { type: 'turn.completed', usage: {} }] });
    let commandPhase = false;
    const failures: unknown[] = [];
    const heavy = new HeavySemaphore(1);
    const api = createApiClient({ baseUrl: 'http://fake.invalid', token: new Secret(bearer), fetch: async (input, init) => {
      const u = new URL(String(input));
      if (commandPhase && u.pathname.endsWith('/process')) await owner.query("update runner_jobs set lease_until=clock_timestamp()-interval '1 second' where id=$1", [u.pathname.split('/').at(-2)]);
      const r = await app.inject({ method: init?.method as 'GET' | 'POST', url: u.pathname + u.search, headers: Object.fromEntries(new Headers(init?.headers)), ...(init?.body && { payload: String(init.body) }) });
      if (commandPhase && r.statusCode >= 400) failures.push({ path: u.pathname, status: r.statusCode, body: r.body, request: String(init?.body) });
      return new Response(r.statusCode === 204 ? null : r.body, { status: r.statusCode, headers: r.headers as Record<string, string> });
    } });
    const reporter = new ResourceReporter({ api, epoch: () => 1, heavy: new HeavySemaphore(1) });
    await reporter.reportHost({ hostId: 'host-a', bootId: 'boot-a', cpu: 'fake', cores: 20, memGB: 32, swapGB: 0, diskFreeGB: 100, os: 'fake' });
    const exec = new Execution({ canStart: (agent, slots, local) => reporter.canStart(agent, slots, local), home, identity: { hostId: 'host-a', bootId: 'boot-a' }, api, outbox: new Outbox(state, api), epoch: () => 1, ready: () => true, env: { PATH: process.env.PATH }, binaries: { Codex: fake.path, Claude: fake.path }, prepare: async () => {
      return { cwd: home, headSha: sha };
    }, budget: () => 0, sessions: [], heavy, isolation: { name: 'fake', flags: () => [], wrap: l => l } });
    try {
      await exec.recover();
      expect((await request(t.key)).statusCode).toBe(202);
      const claimResponse = await claim();
      expect(claimResponse.statusCode).toBe(200);
      const job = claimResponse.json().job;
      const fullJob = (await owner.query('select * from runner_jobs where id=$1', [job.id])).rows[0];
      const result = await exec.run({ ...job, kind: 'attempt', payload: fullJob.payload, leaseUntil: fullJob.lease_until.toISOString() });
      expect(result.ok).toBe(true);
      expect((await hold(job.id)).slot_state).toBe('none');
      commandPhase = true;
      let error: unknown;
      try { await exec.command({ id: job.id, fence: job.fence, epoch: 1 }, 'Codex', { file: fake.path, args: [], cwd: home, env: {}, stdin: '① 검사' }); }
      catch (e) { error = e; }
      const after = await hold(job.id);
      expect(error).toMatchObject({ error: { code: 'LEASE_LOST' } });
      expect(failures).toMatchObject([{ status: 409, body: expect.stringContaining('LEASE_LOST') }]);
      expect(fake.calls()).toHaveLength(1);
      expect(heavy.snapshot().running).toBe(0);
      expect(after.slot_state).toBe('none');
    } finally { await exec.shutdown(); await state.close(); await rm(home, { recursive: true, force: true }); }
  });

  const releaseCases = [
    ...(['reserved', 'running', 'stopping', 'unregistered-stopping'] as const).flatMap(stage =>
      (['reject', 'failure', 'cancel', 'crash'] as const).map(cause => ({ stage, cause }))),
    { stage: 'running', cause: 'lost-response' } as const,
  ];
  test.each(releaseCases)('review3 matrix: $stage × $cause', async ({ stage, cause }) => {
    const unregistered = stage === 'reserved' || stage === 'unregistered-stopping';
    const { mkdtemp, readFile, rm } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { setTimeout: sleep } = await import('node:timers/promises');
    const { createApiClient, ApiTransportError } = await import('../../../../agent-runner/src/api/client.ts');
    const { Outbox } = await import('../../../../agent-runner/src/api/outbox.ts');
    const { Secret } = await import('../../../../agent-runner/src/security/secret.ts');
    const { State } = await import('../../../../agent-runner/src/state/state.ts');
    const { Execution } = await import('../../../../agent-runner/src/exec/session.ts');
    const { HeavySemaphore } = await import('../../../../agent-runner/src/resources/heavy.ts');
    const { ResourceReporter } = await import('../../../../agent-runner/src/resources/reporter.ts');
    const { installFakeCli } = await import('../../../../agent-runner/test/fakes/cli.ts');
    const taskRow = await task();
    const home = await mkdtemp(join(process.env.AWBS_TEST_TMP ?? tmpdir(), 'fix3-matrix-'));
    const state = await State.open(home); await state.update(d => { d.epoch = 1; });
    const fake = installFakeCli(join(home, 'fake'), 'codex');
    const controller = new AbortController(), heavy = new HeavySemaphore(1);
    let phase = false, currentJob = '', watched = false;
    const releases: { state: string; pgid: number | null; kind: string; group?: number; status: number }[] = [];
    const transport = createApiClient({ baseUrl: 'http://fake.invalid', token: new Secret(bearer), fetch: async (input, init) => {
      const u = new URL(String(input));
      const releasing = phase && /\/(slots\/release|release)$/.test(u.pathname);
      if (phase && stage === 'stopping' && !watched && (releasing || cause === 'crash' && u.pathname.endsWith('/holds'))) {
        watched = true;
        await owner.query("update runner_jobs set lease_until=clock_timestamp()-interval '1 second' where id=$1", [currentJob]);
        await watchRunner(pool, 1);
      }
      const before = releasing ? await hold(currentJob) : undefined;
      const r = await app.inject({ method: init?.method as 'GET' | 'POST', url: u.pathname + u.search, headers: Object.fromEntries(new Headers(init?.headers)), ...(init?.body && { payload: String(init.body) }) });
      if (before && before.slot_state !== 'none') {
        const proof = (JSON.parse(String(init?.body)) as { proof: { kind: string; processGroup?: number } }).proof;
        releases.push({ state: before.slot_state, pgid: before.pgid, kind: proof.kind, ...(proof.processGroup !== undefined && { group: proof.processGroup }), status: r.statusCode });
      }
      return new Response(r.statusCode === 204 ? null : r.body, { status: r.statusCode, headers: r.headers as Record<string, string> });
    } });
    const reporter = new ResourceReporter({ api: transport, epoch: () => 1, heavy });
    const api: typeof transport = async (operation, request) => {
      if (phase && operation === 'reportJobProcess' && unregistered) {
        if (stage === 'unregistered-stopping' && !watched) {
          watched = true;
          await owner.query("update runner_jobs set lease_until=clock_timestamp()-interval '1 second' where id=$1", [currentJob]);
          await watchRunner(pool, 1);
          expect(await hold(currentJob)).toMatchObject({ slot_state: 'unconfirmed', pgid: null });
        }
        if (cause === 'failure') throw new Error('REGISTER_IO_FAILED');
        if (cause === 'cancel') { controller.abort(); throw controller.signal.reason; }
        if (!watched) await owner.query("update runner_jobs set lease_until=clock_timestamp()-interval '1 second' where id=$1", [currentJob]);
      }
      const response = await transport(operation, request);
      if (phase && operation === 'reportJobProcess' && !unregistered) {
        if (cause === 'lost-response') {
          expect(response.status).toBe(204);
          expect(await hold(currentJob)).toMatchObject({ slot_state: 'active', pgid: expect.any(Number) });
          controller.abort(); throw new ApiTransportError('reportJobProcess');
        }
        if (cause === 'reject') reporter.observe({ cpuPct: 1, memFreeGB: 0, swapUsedGB: 0 });
        if (cause === 'cancel') controller.abort();
      }
      return response;
    };
    await reporter.reportHost({ hostId: 'host-a', bootId: 'boot-a', cpu: 'fake', cores: 20, memGB: 32, swapGB: 0, diskFreeGB: 100, os: 'fake' });
    const outbox = new Outbox(state, api);
    const exec = new Execution({ canStart: (agent, slots, local) => reporter.canStart(agent, slots, local), home, identity: { hostId: 'host-a', bootId: 'boot-a' }, api, outbox, epoch: () => 1, ready: () => true, env: { PATH: process.env.PATH }, binaries: { Codex: fake.path, Claude: fake.path }, prepare: async () => ({ cwd: home, headSha: sha }), budget: () => 0, sessions: [], heavy, isolation: { name: 'fake', flags: () => [], wrap: l => l } });
    let runner: ReturnType<typeof spawn> | undefined;
    try {
      await exec.recover();
      expect((await request(taskRow.key)).statusCode).toBe(202);
      const claimResponse = await exec.claim(6);
      if (!claimResponse || claimResponse.kind !== 'attempt') throw new Error('작업을 받지 못했습니다.');
      currentJob = claimResponse.id;
      expect((await exec.run(claimResponse)).ok).toBe(true);
      expect((await hold(currentJob)).slot_state).toBe('none');
      phase = true;
      installFakeCli(join(home, 'fake'), 'codex', { exitCode: 17, lines: [] });
      if (cause === 'crash') {
        expect((await post(`jobs/${currentJob}/slots/acquire`, { fence: claimResponse.fence, hostId: 'host-a' })).statusCode).toBe(204);
        runner = spawn(process.execPath, [join(import.meta.dirname, '../../../../agent-runner/test/exec/kill-worker.ts'), home, unregistered ? 'record' : 'exec', JSON.stringify({ identity: { hostId: 'host-a', bootId: 'boot-a' }, job: { id: currentJob, fence: claimResponse.fence, epoch: 1 } })], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
        const exited = once(runner, 'exit');
        const [message] = await once(runner, 'message');
        const record = (message as { record: { pgid: number } }).record;
        if (!unregistered) {
          expect((await post(`jobs/${currentJob}/process`, { fence: claimResponse.fence, processGroup: record.pgid, cgroup: null })).statusCode).toBe(204);
          for (let i = 0; i < 200 && !await readFile(join(home, 'ran'), 'utf8').catch(() => ''); i++) await sleep(10);
          expect(await readFile(join(home, 'ran'), 'utf8')).toBe('ran');
        }
        if (stage === 'stopping' || stage === 'unregistered-stopping') {
          watched = true;
          await owner.query("update runner_jobs set lease_until=clock_timestamp()-interval '1 second' where id=$1", [currentJob]);
          await watchRunner(pool, 1);
        }
        expect((await hold(currentJob)).slot_state).toBe(stage === 'reserved' ? 'reserved' : stage === 'running' ? 'active' : 'unconfirmed');
        if (unregistered) expect((await hold(currentJob)).pgid).toBeNull();
        runner.kill('SIGKILL'); await exited;
        expect(runner.signalCode).toBe('SIGKILL');
        expect(await exec.recover()).toBe(true);
      } else {
        const command = exec.command({ id: currentJob, fence: claimResponse.fence, epoch: 1 }, 'Codex', { file: fake.path, args: [], cwd: home, env: {}, stdin: '' }, controller.signal);
        if (cause === 'failure' && !unregistered) expect((await command).code).toBe(17);
        else if (cause === 'reject' && unregistered) await expect(command).rejects.toMatchObject({ error: { code: 'LEASE_LOST' } });
        else if (cause === 'failure') await expect(command).rejects.toThrow('REGISTER_IO_FAILED');
        else if (cause === 'cancel' || cause === 'lost-response') await expect(command).rejects.toMatchObject({ name: 'AbortError' });
        else await expect(command).rejects.toThrow('memory_pressure');
        expect(fake.calls()).toHaveLength(cause === 'failure' && !unregistered ? 1 : 0);
      }
      const expectedState = cause === 'crash' ? 'unconfirmed' : stage === 'reserved' ? 'reserved' : stage === 'running' ? 'active' : 'unconfirmed';
      expect(releases).toHaveLength(1);
      expect(releases[0]).toMatchObject({ state: expectedState, kind: unregistered ? 'no_process' : 'group_empty', status: 204 });
      if (!unregistered) expect(releases[0]?.group).toBe(releases[0]?.pgid);
      expect((await hold(currentJob)).slot_state).toBe('none');
      expect((await exec.launches.list()).every(r => r.completedAt)).toBe(true);
      expect(heavy.snapshot().running).toBe(0);
    } finally {
      if (runner && runner.exitCode === null && runner.signalCode === null) { const ended = once(runner, 'exit'); runner.kill('SIGKILL'); await ended; }
      for (const record of await exec.launches.list().catch(() => [])) if (!record.completedAt) await exec.launches.reconcile({ job: record.job.id, hostId: record.hostId, bootId: record.bootId, processGroup: record.pgid });
      await exec.shutdown(); await state.close(); await rm(home, { recursive: true, force: true });
    }
  });

  test('review: 아직 서버에 보고하지 않은 예산 초과도 새 세션을 막아야 한다', async () => {
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { setTimeout: sleep } = await import('node:timers/promises');
    const { createApiClient } = await import('../../../../agent-runner/src/api/client.ts');
    const { Outbox } = await import('../../../../agent-runner/src/api/outbox.ts');
    const { Secret } = await import('../../../../agent-runner/src/security/secret.ts');
    const { State } = await import('../../../../agent-runner/src/state/state.ts');
    const { Execution } = await import('../../../../agent-runner/src/exec/session.ts');
    const { HeavySemaphore } = await import('../../../../agent-runner/src/resources/heavy.ts');
    const { ResourceReporter } = await import('../../../../agent-runner/src/resources/reporter.ts');
    const { installFakeCli } = await import('../../../../agent-runner/test/fakes/cli.ts');
    const previousBudget = (await owner.query('select subagent_budget from concurrency_settings')).rows[0]?.subagent_budget as object;
    await owner.query("update concurrency_settings set subagent_budget='{\"dev\":0,\"qa\":0}'");
    const firstTask = await task(), secondTask = await task();
    const home = await mkdtemp(join(process.env.AWBS_TEST_TMP ?? tmpdir(), 'fix1-review-budget-'));
    const state = await State.open(home); await state.update(d => { d.epoch = 1; });
    const fake = installFakeCli(join(home, 'fake'), 'codex', { hang: true, lines: [{ type: 'thread.started', thread_id: 'thread' }, { type: 'item.completed', item: { type: 'collab_tool_call', tool: 'spawn_agent', status: 'completed', receiver_thread_ids: ['a','b','c','d','e','f'], agents_states: Object.fromEntries(['a','b','c','d','e','f'].map(id => [id, { status: 'running' }])) } }] });
    const api = createApiClient({ baseUrl: 'http://fake.invalid', token: new Secret(bearer), fetch: async (input, init) => {
      const u = new URL(String(input));
      const r = await app.inject({ method: init?.method as 'GET' | 'POST', url: u.pathname + u.search, headers: Object.fromEntries(new Headers(init?.headers)), ...(init?.body && { payload: String(init.body) }) });
      return new Response(r.statusCode === 204 ? null : r.body, { status: r.statusCode, headers: r.headers as Record<string, string> });
    } });
    const sessions: import('../../../../agent-runner/src/exec/session.ts').ActiveSession[] = [];
    const reporter = new ResourceReporter({ api, epoch: () => 1, heavy: new HeavySemaphore(1) });
    await reporter.reportHost({ hostId: 'host-a', bootId: 'boot-a', cpu: 'fake', cores: 20, memGB: 32, swapGB: 0, diskFreeGB: 100, os: 'fake' });
    const exec = new Execution({ canStart: (agent, slots, local) => reporter.canStart(agent, slots, local), home, identity: { hostId: 'host-a', bootId: 'boot-a' }, api, outbox: new Outbox(state, api), epoch: () => 1, ready: () => true, env: { PATH: process.env.PATH }, binaries: { Codex: fake.path, Claude: fake.path }, prepare: async () => ({ cwd: home, headSha: sha }), budget: () => 0, sessions, heavy: new HeavySemaphore(1), isolation: { name: 'fake', flags: () => [], wrap: l => l } });
    const running: Promise<unknown>[] = [];
    try {
      await exec.recover();
      expect((await request(firstTask.key)).statusCode).toBe(202);
      expect((await request(secondTask.key)).statusCode).toBe(202);
      const firstJob = await exec.claim(6);
      expect(firstJob?.kind).toBe('attempt');
      running.push(exec.run(firstJob as Parameters<typeof exec.run>[0]));
      for (let i = 0; i < 200 && sessions[0]?.observed !== 6; i++) await sleep(10);
      expect(sessions[0]).toMatchObject({ reserved: 7, observed: 6, state: 'ok' });
      if (!firstJob) throw new Error('첫 job이 없습니다.');
      const storedHold = (await owner.query('select slots from execution_holds where job=$1', [firstJob.id])).rows[0];
      const secondJob = await exec.claim(6);
      if (secondJob?.kind === 'attempt') running.push(exec.run(secondJob));
      for (let i = 0; i < 200 && fake.calls().length < 2; i++) await sleep(10);
      console.log(JSON.stringify({ limit: 6, localHeldBeforeSecondClaim: 7, storedHold, secondJob, actualCliStarts: fake.calls().length }));
      expect(fake.calls()).toHaveLength(1);
    } finally {
      await exec.shutdown(); await Promise.allSettled(running); await state.close();
      await owner.query('update concurrency_settings set subagent_budget=$1::jsonb', [JSON.stringify(previousBudget)]);
      await rm(home, { recursive: true, force: true });
    }
  });

  test('review2: 여유 3자리에서는 3자리 세션을 하나 더 받을 수 있어야 한다', async () => {
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { setTimeout: sleep } = await import('node:timers/promises');
    const { createApiClient } = await import('../../../../agent-runner/src/api/client.ts');
    const { Outbox } = await import('../../../../agent-runner/src/api/outbox.ts');
    const { Secret } = await import('../../../../agent-runner/src/security/secret.ts');
    const { State } = await import('../../../../agent-runner/src/state/state.ts');
    const { Execution } = await import('../../../../agent-runner/src/exec/session.ts');
    const { HeavySemaphore } = await import('../../../../agent-runner/src/resources/heavy.ts');
    const { ResourceReporter } = await import('../../../../agent-runner/src/resources/reporter.ts');
    const { installFakeCli } = await import('../../../../agent-runner/test/fakes/cli.ts');
    const previousBudget = (await owner.query('select subagent_budget from concurrency_settings')).rows[0]?.subagent_budget as object;
    await owner.query("insert into concurrency_settings(singleton,mode,subagent_budget) values(true,'auto','{\"dev\":2,\"qa\":2}') on conflict(singleton) do update set subagent_budget=excluded.subagent_budget");
    const firstTask = await task(), secondTask = await task(), thirdTask = await task();
    const home = await mkdtemp(join(process.env.AWBS_TEST_TMP ?? tmpdir(), 'fix2-review-budget-'));
    const state = await State.open(home); await state.update(d => { d.epoch = 1; });
    const fake = installFakeCli(join(home, 'fake'), 'codex', { hang: true, lines: [{ type: 'thread.started', thread_id: 'thread' }] });
    const claimRequests: unknown[] = [];
    const api = createApiClient({ baseUrl: 'http://fake.invalid', token: new Secret(bearer), fetch: async (input, init) => {
      const u = new URL(String(input));
      if (u.pathname.endsWith('/jobs/claim')) claimRequests.push(JSON.parse(String(init?.body)));
      const r = await app.inject({ method: init?.method as 'GET' | 'POST', url: u.pathname + u.search, headers: Object.fromEntries(new Headers(init?.headers)), ...(init?.body && { payload: String(init.body) }) });
      return new Response(r.statusCode === 204 ? null : r.body, { status: r.statusCode, headers: r.headers as Record<string, string> });
    } });
    const sessions: import('../../../../agent-runner/src/exec/session.ts').ActiveSession[] = [];
    const reporter = new ResourceReporter({ api, epoch: () => 1, heavy: new HeavySemaphore(1) });
    await reporter.reportHost({ hostId: 'host-a', bootId: 'boot-a', cpu: 'fake', cores: 20, memGB: 32, swapGB: 0, diskFreeGB: 100, os: 'fake' });
    const exec = new Execution({ canStart: (agent, slots, local) => reporter.canStart(agent, slots, local), home, identity: { hostId: 'host-a', bootId: 'boot-a' }, api, outbox: new Outbox(state, api), epoch: () => 1, ready: () => true, env: { PATH: process.env.PATH }, binaries: { Codex: fake.path, Claude: fake.path }, prepare: async () => ({ cwd: home, headSha: sha }), budget: () => 2, sessions, heavy: new HeavySemaphore(1), isolation: { name: 'fake', flags: () => [], wrap: l => l } });
    const running: Promise<unknown>[] = [];
    try {
      await exec.recover();
      expect((await request(firstTask.key)).statusCode).toBe(202);
      expect((await request(secondTask.key)).statusCode).toBe(202);
      expect((await request(thirdTask.key)).statusCode).toBe(202);
      const firstJob = await exec.claim(6);
      expect(firstJob?.kind).toBe('attempt');
      running.push(exec.run(firstJob as Parameters<typeof exec.run>[0]));
      for (let i = 0; i < 200 && fake.calls().length < 1; i++) await sleep(10);
      expect(sessions[0]).toMatchObject({ reserved: 3, observed: 0, state: 'ok' });
      if (!firstJob) throw new Error('첫 job이 없습니다.');
      const storedHold = (await owner.query('select slots from execution_holds where job=$1', [firstJob.id])).rows[0];
      expect(storedHold.slots).toBe(3);
      const localAdmission = reporter.canStart('Codex', 3, sessions);
      expect(localAdmission.ok).toBe(true);
      const secondJob = await exec.claim(6);
      expect(secondJob?.kind).toBe('attempt');
      expect(claimRequests).toMatchObject([{ capacity: 6 }, { capacity: 6 }]);
      if (!secondJob || secondJob.kind !== 'attempt') throw new Error('두 번째 job이 없습니다.');
      running.push(exec.run(secondJob));
      for (let i = 0; i < 200 && fake.calls().length !== 2; i++) await sleep(10);
      expect(fake.calls()).toHaveLength(2);
      expect((await owner.query("select sum(slots)::integer as total from execution_holds where slot_state='active'")).rows).toEqual([{ total: 6 }]);
      expect((await post('jobs/claim', { kinds: ['attempt'], capacity: 6 })).statusCode).toBe(204);
      expect(await exec.claim(6)).toBeNull();
    } finally {
      await exec.shutdown(); await Promise.allSettled(running); await state.close();
      await owner.query('update concurrency_settings set subagent_budget=$1::jsonb', [JSON.stringify(previousBudget ?? { dev: 0, qa: 0 })]);
      await rm(home, { recursive: true, force: true });
    }
  });

  test('시작 버튼 없이는 job이 없고, 동시 claim 100회 중 한 번만 예약하며 start를 중복해도 시도는 하나다', async () => {
    const t = await task();
    expect((await claim()).statusCode).toBe(204);
    expect((await request(t.key)).statusCode).toBe(202);
    const responses = await Promise.all(Array.from({ length: 100 }, () => claim()));
    expect(responses.filter(r => r.statusCode === 200)).toHaveLength(1);
    expect(responses.every(r => [200,204].includes(r.statusCode))).toBe(true);
    const job = required(responses.find(r => r.statusCode === 200)).json<{ job: { id: string; fence: number } }>().job;
    expect((await owner.query('select * from task_attempts')).rowCount).toBe(0);
    const starts = await Promise.all([start(job), start(job)]);
    expect(starts.map(r => r.statusCode)).toEqual([200,200]);
    expect(required(starts[0]).json()).toEqual(required(starts[1]).json());
    expect((await hold(job.id)).slot_state).toBe('reserved');
    expect((await owner.query('select * from task_attempts')).rowCount).toBe(1);
  });

  test('start 뒤 process 전 단절도 unconfirmed이며 종료 증거 전 재개를 거부한다', async () => {
    const { t, job } = await claimed();
    await start(job);
    await owner.query("update runner_jobs set lease_until=now()-interval '1 hour' where id=$1", [job.id]);
    await watchRunner(pool, 1);
    expect(await hold(job.id)).toMatchObject({ slot_state: 'unconfirmed', lock_state: 'held' });
    expect((await request(t.key)).statusCode).toBe(409);
    expect((await release(job, { kind: 'no_process', bootId: 'boot-a' })).statusCode).toBe(204);
    expect((await request(t.key)).statusCode).toBe(202);
  });

  test('자손이 살아 있는 단절은 자동 반환하지 않고 pgid 있는 no_process를 거부, group_empty 뒤 재개한다', async () => {
    const { t, job } = await claimed();
    await start(job);
    expect((await post(`jobs/${job.id}/process`, { fence: job.fence, processGroup: 1234, cgroup: null })).statusCode).toBe(204);
    expect((await post(`jobs/${job.id}/process`, { fence: job.fence, processGroup: 1234, cgroup: null })).statusCode).toBe(204);
    expect((await post(`jobs/${job.id}/process`, { fence: job.fence, processGroup: 5678, cgroup: null })).statusCode).toBe(409);
    await owner.query("insert into runner_sessions(runner_id,started_at,last_heartbeat_at) values('runner-test',now()-interval '10 minutes',now()-interval '4 minutes')");
    await watchRunner(pool, 1);
    expect(await hold(job.id)).toMatchObject({ slot_state: 'unconfirmed', lock_state: 'held', pgid: 1234 });
    expect((await release(job, { kind: 'no_process', bootId: 'boot-a' })).json()).toMatchObject({ error: { code: 'INVALID_TRANSITION' } });
    expect((await request(t.key)).statusCode).toBe(409);
    expect((await release(job, { kind: 'group_empty', bootId: 'wrong', processGroup: 1234 })).statusCode).toBe(409);
    expect((await release(job, { kind: 'group_empty', bootId: 'boot-a', processGroup: 1234 })).statusCode).toBe(204);
    expect((await request(t.key)).statusCode).toBe(202);
  });

  test('설치 실패는 시도와 Task를 바꾸지 않고 이력을 남기며 수동 재시도만 허용한다', async () => {
    const { t, job } = await claimed();
    expect((await post(`jobs/${job.id}/finish`, { fence: job.fence, status: 'failed', error: { code: 'SUBAGENT_INSTALL_FAILED', message: '가짜 설치 실패' } })).statusCode).toBe(204);
    expect((await owner.query('select * from task_attempts')).rowCount).toBe(0);
    expect((await owner.query('select status from tasks where id=$1', [t.id])).rows[0]).toEqual({ status: 'ready' });
    expect((await owner.query("select * from runner_job_events where kind='prestart_failed'")).rowCount).toBe(1);
    expect((await owner.query("select ref from task_history where task=$1 and kind='시작 전 실패'", [t.id])).rows).toEqual([
      { ref: { jobId:job.id,error:{ code:'SUBAGENT_INSTALL_FAILED',message:'가짜 설치 실패' } } },
    ]);
    expect((await claim()).statusCode).toBe(204);
    expect((await release(job, { kind: 'no_process', bootId: 'boot-a' })).statusCode).toBe(204);
    expect((await request(t.key)).statusCode).toBe(202);
  });

  test('① 사이 슬롯만 반환해도 같은 충돌 묶음 claim을 막고 QA로 잠금을 원자적으로 인계한다', async () => {
    const { t, job } = await claimed('공통 파일');
    const other = await task('공통 파일');
    const started = await start(job);
    await release(job, { kind: 'no_process', bootId: 'boot-a' }, true);
    const qa = await inEpoch(pool, 1, async c => {
      const attempt = (await c.query('select id from task_attempts where job=$1', [job.id])).rows[0] as { id: string };
      await c.query("update task_attempts set status='completed',ended_at=now() where id=$1", [attempt.id]);
      await c.query("update tasks set status='qa' where id=$1", [t.id]);
      await c.query("insert into ci_runs(project_id,run_key,stage,pipeline_sha,head_sha,ref,task,attempt,trigger,status,job,fence) values($1,'CI-1',1,$2,$2,'agent/test',$3,$4,'task','pass',$5,$6)", [project,sha,t.id,started.json().attemptId,job.id,job.fence]);
      return handover(c, job.id, 'qa', attempt.id);
    });
    expect((await request(other.key)).statusCode).toBe(409);
    const next = await claim();
    expect(next.statusCode, next.body).toBe(200);
    expect(next.json().job.id).toBe(qa);
    expect((await start(next.json().job)).statusCode).toBe(200);
    expect(await hold(job.id)).toMatchObject({ lock_state: 'handed_over', handed_to_job: qa });
  });

  test('새 모델은 미허용이며 run-grade와 claim은 D-29 재판단 전 차단한다', async () => {
    const { t, job } = await claimed();
    await start(job);
    await post('attempts/' + ((await owner.query('select id from task_attempts where job=$1', [job.id])).rows[0] as { id: string }).id + '/interrupt', { fence: job.fence, reason: 'error', at: now() });
    await release(job, { kind: 'no_process', bootId: 'boot-a' });
    await owner.query("update agent_models set allowed=false where model_id='gpt-6.1-sol'");
    const grade = await app.inject({ url: `/api/runner/tasks/${t.key}/run-grade?role=dev`, headers: headers() });
    expect(grade.json()).toMatchObject({ error: { code: 'CLAIM_REJECTED' } });
    expect((await request(t.key)).statusCode).toBe(409);
    const model = await post('models', { agent: 'Codex', models: [{ id: 'gpt-6.2-sol', label: '새 모델', efforts: ['high','max'] }] });
    expect(model.json()).toMatchObject({ newModels: ['gpt-6.2-sol'] });
    await owner.query("update agent_models set allowed=true where model_id='gpt-6.2-sol'");
    await owner.query("update task_grades set model_id='gpt-6.2-sol',reason='허용 해제 후 재판단',effective_from=now() where task=$1", [t.id]);
    expect((await request(t.key)).statusCode).toBe(202);
    const next = await claim();
    const started = await start(next.json().job);
    expect(started.statusCode, started.body).toBe(200);
    const saved = (await owner.query('select grade_adjust from task_attempts where id=$1', [started.json().attemptId])).rows[0];
    expect(saved.grade_adjust).toMatchObject({ kind: 'regrade', from: { model: 'gpt-6.1-sol' }, to: { model: 'gpt-6.2-sol' } });
    // M2 통합: 실제 재개(start)도 D-29 이력(M2-08 recordResumeRegrade와 같은 기록)을 남긴다.
    const interrupted = ((await owner.query("select id from task_attempts where task=$1 and status='interrupted'", [t.id])).rows[0] as { id: string }).id;
    const regrade = (await owner.query("select actor,before,after,ref from task_history where task=$1 and kind='실행 등급'", [t.id])).rows;
    expect(regrade).toEqual([{ actor: '시스템', before: { modelId: 'gpt-6.1-sol', effort: 'high' }, after: { modelId: 'gpt-6.2-sol', effort: 'high' },
      ref: { taskKey: t.key, adjust: 'regrade', reason: 'MODEL_NOT_ALLOWED', attemptId: interrupted } }]);
    expect((await owner.query("select 1 from change_events where topic='task' and ref->>'taskKey'=$1", [t.key])).rowCount).toBeGreaterThan(0);
  });

  // 2026-12-03 reverify-stuck: 허용 해제된 모델 등급의 job이 claim마다 거절 이벤트를 쌓고(운영 2027회 이상) 화면·Runner 로그에 사유가 없었다.
  test('허용 해제 모델 등급의 거절은 사유가 바뀔 때만 기록하고, 팀장 경고·Runner 대기 목록에 사람 문장으로 보이며, 재판단을 한 번만 맡긴다', async () => {
    const t = await task();
    expect((await request(t.key)).statusCode).toBe(202);
    const job = ((await owner.query("select id from runner_jobs where kind='attempt'")).rows[0] as { id: string }).id;
    await owner.query("update agent_models set allowed=false where model_id='gpt-6.1-sol'");
    for (let i = 0; i < 4; i++) expect((await claim()).statusCode).toBe(204);
    const events = (await owner.query("select detail from runner_job_events where job=$1 and code='CLAIM_REJECTED'", [job])).rows;
    expect(events).toEqual([{ detail: { reasons: ['MODEL_NOT_ALLOWED'] } }]);
    const alerts = (await owner.query("select severity,target from alerts where key=$1 and resolved_at is null", [`claim-wait:${job}`])).rows as { severity: string; target: { message: string; taskKey: string; needsLead: boolean } }[];
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ severity: 'warn', target: { taskKey: t.key, needsLead: true } });
    expect(alerts[0]?.target.message).toMatch(/^팀장 확인 필요 — TASK-\d+ 개발 실행을 시작하지 못합니다\. 개발 등급 gpt-6\.1-sol · high: 등급의 모델이 허용 모델 목록에 없습니다\./);
    expect(alerts[0]?.target.message).not.toMatch(/[A-Z]+_[A-Z_]+/);
    // 팀장 화면(GET /api/alerts)에 Task 경고로, Runner 대기 목록에 같은 문장으로 보인다.
    const listed = (await app.inject({ url: '/api/alerts', headers: lead() })).json<{ items: { key: string; taskKey: string | null; text: string }[] }>().items;
    expect(listed.find((a) => a.key === `claim-wait:${job}`)).toMatchObject({ taskKey: t.key, text: alerts[0]?.target.message });
    const waits = await app.inject({ url: '/api/runner/jobs/waits', headers: headers() });
    expect(waits.statusCode, waits.body).toBe(200);
    expect(waits.json()).toEqual({ items: [{ jobId: job, kind: 'dev', taskKey: t.key, needsLead: true, message: alerts[0]?.target.message, since: expect.any(String) }] });
    // 재판단(model_disallowed)은 같은 등급에 한 번만 맡긴다.
    const rejudge = (await owner.query("select payload->'policy'->'rejudge' r from runner_jobs where kind='estimate'")).rows;
    expect(rejudge).toEqual([{ r: { reason: 'model_disallowed', trigger: expect.stringContaining('실행 거절'), targets: [{ taskKey: t.key, roles: ['dev', 'qa'] }] } }]);
    // 다시 허용하면 배정되고 경고가 닫힌다.
    await owner.query("update agent_models set allowed=true where model_id='gpt-6.1-sol'");
    expect((await claim()).statusCode).toBe(200);
    expect((await owner.query('select 1 from alerts where key=$1 and resolved_at is null', [`claim-wait:${job}`])).rowCount).toBe(0);
    expect((await app.inject({ url: '/api/runner/jobs/waits', headers: headers() })).json()).toEqual({ items: [] });
    // 계약에 선언한 400(Codex 리뷰 P2): epoch 헤더가 없거나 형식이 틀리면 VALIDATION_FAILED다.
    for (const epoch of [undefined, 'x']) {
      const bad = await app.inject({ url: '/api/runner/jobs/waits', headers: { authorization: `Bearer ${bearer}`, ...(epoch && { 'x-project-epoch': epoch }) } });
      expect(bad.statusCode, bad.body).toBe(400);
      expect(bad.json()).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
      expect(OPERATIONS.find((op) => op.id === 'getClaimWaits')?.errors).toContain('VALIDATION_FAILED');
    }
  });

  /*
   * owner 결정(2026-12-03): 운영 QA 등급 104건(gpt-6.1-sol)은 재판단(유료) 대신 같은 Agent 허용 모델 gpt-6.2-sol로 Effort 그대로 1회 일괄 대체한다.
   * 운영과 같은 순서로 재현한다: 허용 해제 → (옛 서버가) 승인해 둔 허용 밖 등급과 대기 중 재검증 job → 새 서버 기동 전 대체 명령 → 기동 점검 → 재검증 claim.
   */
  test('허용 해제 모델 1회 일괄 대체: dry-run은 바꾸지 않고, --apply 뒤 기동 점검은 재판단 job 0개, 재검증 claim이 성공한다', async () => {
    await post('models', { agent: 'Codex', models: [{ id: 'gpt-6.1-sol', label: '6.1', efforts: ['high', 'xhigh', 'max'] }, { id: 'gpt-6.2-sol', label: '6.2', efforts: ['medium', 'high', 'xhigh', 'max'] }] });
    await owner.query("update agent_models set allowed=true where model_id in ('gpt-6.1-sol','gpt-6.2-sol')");
    // 재검증 job: 재작업이 끝나 재검증(reverify)으로 인계된 Task(운영 TASK-0001과 같은 모양).
    const { t, job } = await claimed();
    const started = await start(job);
    await release(job, { kind: 'no_process', bootId: 'boot-a' }, true);
    const reverify = await inEpoch(pool, 1, async c => {
      const attempt = (await c.query('select id from task_attempts where job=$1', [job.id])).rows[0] as { id: string };
      await c.query("update task_attempts set status='completed',kind='rework',ended_at=now() where id=$1", [attempt.id]);
      await c.query("update tasks set status='verifying' where id=$1", [t.id]);
      await c.query("insert into ci_runs(project_id,run_key,stage,pipeline_sha,head_sha,ref,task,attempt,trigger,status,job,fence) values($1,'CI-bulk',1,$2,$2,'agent/test',$3,$4,'task','pass',$5,$6)", [project, sha, t.id, started.json().attemptId, job.id, job.fence]);
      return handover(c, job.id, 'reverify', attempt.id);
    });
    // 건드리면 안 되는 등급: 팀장 고정(같은 모델), 다른 모델, 완료 Task.
    const fixed = await task();
    await owner.query("update task_grades set locked=true,locked_by='팀장',effort='xhigh' where task=$1 and role='qa'", [fixed.id]);
    const other = await task();
    await owner.query("update task_grades set model_id='gpt-6.2-sol' where task=$1", [other.id]);
    const done = await task();
    await owner.query("update tasks set status='done' where id=$1", [done.id]);
    await owner.query("update task_grades set effort='medium' where task=$1 and role='dev'", [t.id]);
    await owner.query("update agent_models set allowed=false where model_id='gpt-6.1-sol'");
    const snapshot = async () => (await owner.query('select t.task_key,g.role::text,g.model_id,g.effort,g.locked,g.reason from task_grades g join tasks t on t.id=g.task order by 1,2')).rows;
    const before = await snapshot();
    const args = ['replace-model', '--agent', 'Codex', '--from', 'gpt-6.1-sol', '--to', 'gpt-6.2-sol', '--keep-effort', '--reason', '원래 값은 Planning 판단이 아니라 설계 문서 예시'];
    const run = async (extra: string[] = []) => {
      let out = '';
      const result = await taskGradesCommand(pool, [...args, ...extra], (text) => { out += text; });
      return { out, result };
    };

    // 실행 중(임대) job이 있으면 거부한다.
    const busy = ((await owner.query("insert into runner_jobs(project_id,kind,payload,state,fence,epoch,dedup_key,lease_owner,lease_until) values($1,'repo_check','{}','leased',1,1,'bulk-busy','runner:test',now()+interval '1 minute') returning id", [project])).rows[0] as { id: string }).id;
    await expect(run()).rejects.toThrow('거부: 실행 중(임대·시작·정리 대기)인 job이 1개 있습니다. 모두 끝난 뒤 다시 실행하세요.');
    await owner.query("update runner_jobs set state='cancelled' where id=$1", [busy]);
    // 대체 모델이 허용이 아니거나, 유지할 Effort를 보고하지 않으면 거부한다(아무것도 바꾸지 않음).
    await owner.query("update agent_models set allowed=false where model_id='gpt-6.2-sol'");
    await expect(run()).rejects.toThrow('거부: Codex 모델 gpt-6.2-sol은(는) 허용 모델이 아닙니다.');
    await owner.query("update agent_models set allowed=true where model_id='gpt-6.2-sol'");
    await post('models', { agent: 'Codex', models: [{ id: 'gpt-6.1-sol', label: '6.1', efforts: ['high', 'xhigh', 'max'] }, { id: 'gpt-6.2-sol', label: '6.2', efforts: ['high', 'xhigh', 'max'] }] });
    await expect(run()).rejects.toThrow(`대체하면 실행할 수 없는 등급이 1개 있어 아무것도 바꾸지 않았습니다.\n${t.key} 개발 gpt-6.2-sol · medium: gpt-6.2-sol에서 보고된 Effort가 아닙니다`);
    await post('models', { agent: 'Codex', models: [{ id: 'gpt-6.1-sol', label: '6.1', efforts: ['high', 'xhigh', 'max'] }, { id: 'gpt-6.2-sol', label: '6.2', efforts: ['medium', 'high', 'xhigh', 'max'] }] });
    expect(await snapshot()).toEqual(before);

    // dry-run(기본): 영향 행 수만 보이고 바꾸지 않는다.
    const dry = await run();
    expect(dry.out).toBe([
      '대상: Codex 등급 모델 gpt-6.1-sol → gpt-6.2-sol (Effort 그대로)',
      '바꿀 등급: 3개 — 개발 2개(high 1 · medium 1), 검증 1개(high 1) · Task 2개',
      `건너뜀(팀장 고정): 1개 — ${fixed.key} 검증`,
      '재판단·재추정 job: 만들지 않음(유료 호출 0회)',
      'dry-run: 바꾸지 않았습니다. 적용하려면 같은 명령 끝에 --apply를 붙이세요.',
      ''].join('\n'));
    expect(await snapshot()).toEqual(before);
    expect((await owner.query("select count(*)::int n from task_history where actor='시스템(owner 결정)'")).rows).toEqual([{ n: 0 }]);

    const applied = await run(['--apply']);
    expect(applied.out).toContain('적용했습니다: 등급 3행 변경, Task 이력 3줄 + 설정 이력 1줄(행위자 시스템(owner 결정)).');
    const after = await snapshot();
    const changedKeys = new Set([t.key, fixed.key]);
    for (const row of after) {
      const old = before.find((b) => b.task_key === row.task_key && b.role === row.role);
      const replaced = changedKeys.has(row.task_key) && !(row.task_key === fixed.key && row.role === 'qa');
      expect(row).toEqual(replaced ? { ...old, model_id: 'gpt-6.2-sol',
        reason: `허용 해제 모델 gpt-6.1-sol의 1회 일괄 대체(gpt-6.2-sol, Effort 그대로) — 원래 값은 Planning 판단이 아니라 설계 문서 예시. 원래 근거: ${String(old?.reason)}` } : old);
    }
    const history = (await owner.query("select t.task_key,h.kind,h.text,h.before,h.after,h.ref from task_history h left join tasks t on t.id=h.task where h.actor='시스템(owner 결정)' order by h.kind,t.task_key,h.ref->>'role'")).rows;
    expect(history).toHaveLength(4);
    expect(history[0]).toMatchObject({ task_key: null, kind: '설정', ref: { key: 'models', replace: 'owner_bulk', from: 'gpt-6.1-sol', to: 'gpt-6.2-sol', skippedLocked: 1 } });
    expect(history.find((h) => h.task_key === t.key && h.ref.role === 'qa')).toEqual({ task_key: t.key, kind: '실행 등급',
      text: '검증 등급 — 허용 해제 모델의 1회 일괄 대체 — 원래 값은 Planning 판단이 아니라 설계 문서 예시 — gpt-6.1-sol · high → gpt-6.2-sol · high',
      before: { modelId: 'gpt-6.1-sol', effort: 'high', locked: false }, after: { modelId: 'gpt-6.2-sol', effort: 'high', locked: false },
      ref: { taskKey: t.key, role: 'qa', replace: 'owner_bulk', from: 'gpt-6.1-sol', to: 'gpt-6.2-sol' } });

    // 새 서버 기동: 재판단 job을 만들지 않는다(고정 등급은 기존 가이드 경로 그대로 재판단 대상이다 — 이 시험은 고정을 풀고 본다).
    await owner.query("update task_grades set model_id='gpt-6.2-sol' where task=$1", [fixed.id]);
    expect(await startupRejudge(pool)).toEqual({ jobId: null, targets: 0 });
    expect((await owner.query("select count(*)::int n from runner_jobs where kind='estimate'")).rows).toEqual([{ n: 0 }]);
    // 다시 실행해도 바꿀 등급이 없다.
    expect((await run(['--apply'])).out).toContain('바꿀 등급이 없습니다.');
    // 재검증 job claim이 성공한다.
    const claimedReverify = await claim();
    expect(claimedReverify.statusCode, claimedReverify.body).toBe(200);
    expect(claimedReverify.json().job.id).toBe(reverify);
    expect(claimedReverify.json().job.payload.kind).toBe('reverify');
  });

  // Codex 재리뷰 6: 최대 Effort 상한(high)을 넘는 xhigh 등급도 대체에 성공해, 대체 뒤 실행이 EFFORT_LIMIT로 거절됐다.
  /*
   * 운영 dry-run(e6953c4) 재현: TASK-0004 「PostgreSQL 16 compose 구성」은 관련 영역 DB라 최저선 「DB·Migration 높음 이상」(dbHigh)에 걸린다.
   * 검증 등급 gpt-6.1-sol · medium(이미 최저선 아래였던 Planning 값)을 Effort 그대로 바꾸면 최저선 아래라 전체가 거부됐다.
   * --raise-to-floor: 최저선이 요구하는 등급만 최저선까지 올리고, 나머지는 Effort 그대로 둔다.
   */
  test('일괄 대체 --raise-to-floor: 최저선 아래인 등급만 최저선까지 올리고 dry-run에 한 줄씩 보이며, 옵션이 없으면 전체 거부한다', async () => {
    await post('models', { agent: 'Codex', models: [{ id: 'gpt-6.1-sol', label: '6.1', efforts: ['low', 'medium', 'high', 'xhigh'] }, { id: 'gpt-6.2-sol', label: '6.2', efforts: ['low', 'medium', 'high', 'xhigh'] }] });
    await owner.query("update agent_models set allowed=(model_id='gpt-6.2-sol') where agent='Codex'");
    // 운영 TASK-0004와 같은 모양: 주 영역 DevOps·관련 영역 DB, 개발 Claude claude-sonnet-5-5 · medium, 검증 Codex gpt-6.1-sol · medium.
    const db = await task();
    await owner.query("update tasks set primary_domain='DevOps',related_domains='{DB}',assignee_agent='Claude' where id=$1", [db.id]);
    await owner.query("update task_grades set model_id='claude-sonnet-5-5',effort='medium' where task=$1 and role='dev'", [db.id]);
    await owner.query("update task_grades set effort='medium' where task=$1 and role='qa'", [db.id]);
    // 최저선에 걸리지 않는 보통 Task(BE): 검증 medium은 그대로 바뀐다.
    const plain = await task();
    await owner.query("update tasks set assignee_agent='Claude' where id=$1", [plain.id]);
    await owner.query("update task_grades set model_id='claude-sonnet-5-5',effort='medium' where task=$1 and role='dev'", [plain.id]);
    await owner.query("update task_grades set effort='medium' where task=$1 and role='qa'", [plain.id]);
    await owner.query("update exec_policy set floors='{\"dbHigh\":true,\"verifyGeDev\":true}'::jsonb");
    const snapshot = async () => (await owner.query('select t.task_key,g.role::text,g.model_id,g.effort,g.reason from task_grades g join tasks t on t.id=g.task order by 1,2')).rows;
    const before = await snapshot();
    const args = ['replace-model', '--agent', 'Codex', '--from', 'gpt-6.1-sol', '--to', 'gpt-6.2-sol', '--keep-effort', '--reason', '설계 문서 예시'];
    const run = async (extra: string[] = []) => { let out = ''; await taskGradesCommand(pool, [...args, ...extra], (text) => { out += text; }); return out; };
    // 옵션 없음: 운영과 같은 거부.
    await expect(run()).rejects.toThrow(`대체하면 실행할 수 없는 등급이 1개 있어 아무것도 바꾸지 않았습니다.\n${db.key} 검증 gpt-6.2-sol · medium: 최저선 아래이거나 최저선을 판정할 수 없습니다(--raise-to-floor로 최저선까지 올릴 수 있습니다)`);
    // dry-run: 올릴 등급을 한 줄씩, 바꾸지 않음.
    const dry = await run(['--raise-to-floor']);
    expect(dry).toBe([
      '대상: Codex 등급 모델 gpt-6.1-sol → gpt-6.2-sol (Effort 그대로, 최저선 아래면 최저선까지 올림)',
      '바꿀 등급: 2개 — 검증 2개(medium 2) · Task 2개',
      `최저선 맞춤: ${db.key} 검증 medium → high (DB·Migration 작업 높음 이상)`,
      '건너뜀(팀장 고정): 0개',
      '재판단·재추정 job: 만들지 않음(유료 호출 0회)',
      'dry-run: 바꾸지 않았습니다. 적용하려면 같은 명령 끝에 --apply를 붙이세요.', ''].join('\n'));
    expect(await snapshot()).toEqual(before);
    const applied = await run(['--raise-to-floor', '--apply']);
    expect(applied).toContain('적용했습니다: 등급 2행 변경');
    const after = (await owner.query("select t.task_key,g.model_id,g.effort,g.reason from task_grades g join tasks t on t.id=g.task where g.role='qa' order by 1")).rows;
    expect(after).toEqual([
      { task_key: db.key, model_id: 'gpt-6.2-sol', effort: 'high', reason: '허용 해제 모델 gpt-6.1-sol의 1회 일괄 대체(gpt-6.2-sol, Effort medium → high 최저선 맞춤) — 설계 문서 예시. 원래 근거: 시험' },
      { task_key: plain.key, model_id: 'gpt-6.2-sol', effort: 'medium', reason: '허용 해제 모델 gpt-6.1-sol의 1회 일괄 대체(gpt-6.2-sol, Effort 그대로) — 설계 문서 예시. 원래 근거: 시험' },
    ]);
    const history = (await owner.query("select h.text,h.before,h.after,h.ref from task_history h where h.task=$1 and h.actor='시스템(owner 결정)'", [db.id])).rows;
    expect(history).toEqual([{
      text: '검증 등급 — 허용 해제 모델의 1회 일괄 대체 — 설계 문서 예시 — gpt-6.1-sol · medium → gpt-6.2-sol · high — 최저선 맞춤(DB·Migration 작업 높음 이상)',
      before: { modelId: 'gpt-6.1-sol', effort: 'medium', locked: false }, after: { modelId: 'gpt-6.2-sol', effort: 'high', locked: false },
      ref: { taskKey: db.key, role: 'qa', replace: 'owner_bulk', from: 'gpt-6.1-sol', to: 'gpt-6.2-sol', floor: { from: 'medium', to: 'high', reasons: ['DB_HIGH'] } } }]);
  });

  // Codex 리뷰(floor-review) 3: 새 후보 선택 분기의 시험 — 상한 때문에 올릴 수 없음, 개발·검증 모두 대체 대상.
  test('--raise-to-floor: 최저선 단계가 최대 Effort 상한을 넘으면 올리지 않고 dry-run·--apply 모두 전체 거부한다', async () => {
    await post('models', { agent: 'Codex', models: [{ id: 'gpt-6.1-sol', label: '6.1', efforts: ['low', 'medium', 'high'] }, { id: 'gpt-6.2-sol', label: '6.2', efforts: ['low', 'medium', 'high'] }] });
    await owner.query("update agent_models set allowed=(model_id='gpt-6.2-sol') where agent='Codex'");
    const t = await task();
    await owner.query("update tasks set primary_domain='DB',assignee_agent='Claude' where id=$1", [t.id]);
    await owner.query("update task_grades set model_id='claude-opus-5-5',effort='high',locked=true where task=$1 and role='dev'", [t.id]);
    await owner.query("update task_grades set effort='medium' where task=$1 and role='qa'", [t.id]);
    await owner.query("update exec_policy set floors='{\"dbHigh\":true,\"verifyGeDev\":true}'::jsonb");
    const before = (await owner.query('select role::text,model_id,effort,reason from task_grades where task=$1 order by role', [t.id])).rows;
    const saved = process.env.AWBS_AGENT_MAX_EFFORT;
    process.env.AWBS_AGENT_MAX_EFFORT = 'medium';
    try {
      for (const extra of [[], ['--apply']]) {
        await expect(taskGradesCommand(pool, ['replace-model', '--agent', 'Codex', '--from', 'gpt-6.1-sol', '--to', 'gpt-6.2-sol', '--keep-effort', '--raise-to-floor', '--reason', '시험', ...extra], () => undefined))
          .rejects.toThrow(`${t.key} 검증 gpt-6.2-sol · medium: 최저선(DB·Migration 작업 높음 이상)을 지키는 Effort가 gpt-6.2-sol에 없거나 최대 Effort 상한(medium)을 넘습니다`);
      }
    } finally {
      if (saved === undefined) delete process.env.AWBS_AGENT_MAX_EFFORT; else process.env.AWBS_AGENT_MAX_EFFORT = saved;
    }
    expect((await owner.query('select role::text,model_id,effort,reason from task_grades where task=$1 order by role', [t.id])).rows).toEqual(before);
    expect((await owner.query("select count(*)::int n from task_history where actor='시스템(owner 결정)'")).rows).toEqual([{ n: 0 }]);
  });

  test('--raise-to-floor: 개발·검증이 모두 대체 대상이면 개발을 먼저 올리고 검증은 올린 개발 단계와 비교한다', async () => {
    await post('models', { agent: 'Codex', models: [{ id: 'gpt-6.1-sol', label: '6.1', efforts: ['low', 'medium', 'high', 'xhigh'] }, { id: 'gpt-6.2-sol', label: '6.2', efforts: ['low', 'medium', 'high', 'xhigh'] }] });
    await owner.query("update agent_models set allowed=(model_id='gpt-6.2-sol') where agent='Codex'");
    const t = await task();
    await owner.query("update tasks set primary_domain='DB',assignee_agent='Codex',verifier_agent='Codex' where id=$1", [t.id]);
    await owner.query("update task_grades set model_id='gpt-6.1-sol',effort='medium' where task=$1", [t.id]);
    await owner.query("update exec_policy set floors='{\"dbHigh\":true,\"verifyGeDev\":true}'::jsonb");
    let out = '';
    await taskGradesCommand(pool, ['replace-model', '--agent', 'Codex', '--from', 'gpt-6.1-sol', '--to', 'gpt-6.2-sol', '--keep-effort', '--raise-to-floor', '--reason', '시험', '--apply'], (text) => { out += text; });
    expect(out).toContain(`최저선 맞춤: ${t.key} 개발 medium → high (DB·Migration 작업 높음 이상)\n최저선 맞춤: ${t.key} 검증 medium → high (DB·Migration 작업 높음 이상)\n`);
    expect((await owner.query('select role::text,model_id,effort from task_grades where task=$1 order by role', [t.id])).rows).toEqual([
      { role: 'dev', model_id: 'gpt-6.2-sol', effort: 'high' }, { role: 'qa', model_id: 'gpt-6.2-sol', effort: 'high' }]);
  });

  test('일괄 대체는 최대 Effort 상한을 넘는 등급이 있으면 dry-run·--apply 모두 거부하고 아무것도 바꾸지 않는다', async () => {
    await post('models', { agent: 'Codex', models: [{ id: 'gpt-6.1-sol', label: '6.1', efforts: ['high', 'xhigh', 'max'] }, { id: 'gpt-6.2-sol', label: '6.2', efforts: ['high', 'xhigh', 'max'] }] });
    await owner.query("update agent_models set allowed=(model_id='gpt-6.2-sol') where agent='Codex'");
    const t = await task();
    await owner.query("update task_grades set model_id='gpt-6.2-sol' where task=$1 and role='dev'", [t.id]);
    await owner.query("update task_grades set effort='xhigh' where task=$1 and role='qa'", [t.id]);
    const before = (await owner.query('select role::text,model_id,effort,reason from task_grades where task=$1 order by role', [t.id])).rows;
    const saved = process.env.AWBS_AGENT_MAX_EFFORT;
    process.env.AWBS_AGENT_MAX_EFFORT = 'high';
    try {
      for (const extra of [[], ['--apply']]) {
        await expect(taskGradesCommand(pool, ['replace-model', '--agent', 'Codex', '--from', 'gpt-6.1-sol', '--to', 'gpt-6.2-sol', '--keep-effort', '--reason', '시험', ...extra], () => undefined))
          .rejects.toThrow(`대체하면 실행할 수 없는 등급이 1개 있어 아무것도 바꾸지 않았습니다.\n${t.key} 검증 gpt-6.2-sol · xhigh: 최대 Effort 상한(high)을 넘습니다`);
      }
    } finally {
      if (saved === undefined) delete process.env.AWBS_AGENT_MAX_EFFORT; else process.env.AWBS_AGENT_MAX_EFFORT = saved;
    }
    expect((await owner.query('select role::text,model_id,effort,reason from task_grades where task=$1 order by role', [t.id])).rows).toEqual(before);
    expect((await owner.query("select count(*)::int n from task_history where actor='시스템(owner 결정)'")).rows).toEqual([{ n: 0 }]);
  });

  /*
   * Codex 재리뷰: 대체 명령보다 새 서버 기동이 먼저면 기동 점검이 104건을 곧바로 유료 재판단 job에 맡겼고, 그 job 때문에 대체 명령도 거부됐다.
   * 고친 뒤: 자동 재판단 대상 Task가 많으면(AUTO_REJUDGE_MAX_TASKS 초과) 기동·claim 모두 job을 만들지 않고 팀장 경고로 결정을 받는다.
   */
  describe('대량 자동 재판단 보류', () => {
    async function many(n: number) {
      await post('models', { agent: 'Codex', models: [{ id: 'gpt-6.1-sol', label: '6.1', efforts: ['high', 'xhigh', 'max'] }, { id: 'gpt-6.2-sol', label: '6.2', efforts: ['high', 'xhigh', 'max'] }] });
      await owner.query("update agent_models set allowed=true where model_id in ('gpt-6.1-sol','gpt-6.2-sol')");
      const tasks = [];
      for (let i = 0; i < n; i++) tasks.push(await task());
      // 개발 등급은 허용 모델, 검증 등급만 허용 해제 모델(운영과 같은 모양).
      await owner.query("update task_grades set model_id='gpt-6.2-sol' where role='dev'");
      return tasks;
    }
    const estimates = async () => (await owner.query("select count(*)::int n from runner_jobs where kind='estimate'")).rows[0] as { n: number };
    const hold = async () => (await owner.query("select severity,target from alerts where key='rejudge-hold:model_disallowed' and resolved_at is null")).rows as { severity: string; target: { message: string } }[];

    test('기동이 대체 명령보다 먼저여도 재판단 job을 만들지 않고 경고로 결정을 받으며, claim도 job을 만들지 않고, 대체 명령은 막히지 않는다', async () => {
      const tasks = await many(11);
      const first = tasks[0];
      if (!first) throw new Error('Task 없음');
      // 첫 Task는 개발 등급도 허용 해제 모델이다(그 Task의 개발 job이 거절된다). 등급 12건·Task 11개.
      await owner.query("update task_grades set model_id='gpt-6.1-sol' where task=$1 and role='dev'", [first.id]);
      expect((await request(first.key)).statusCode).toBe(202);
      await owner.query("update agent_models set allowed=false where model_id='gpt-6.1-sol'");
      expect(await startupRejudge(pool)).toEqual({ jobId: null, targets: 0, held: 12 });
      expect(await estimates()).toEqual({ n: 0 });
      const alerts = await hold();
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toMatchObject({ severity: 'warn' });
      expect(alerts[0]?.target.message).toBe('팀장 확인 필요 — 허용 해제된 모델 등급 12건(Task 11개)의 자동 재판단을 보류했습니다. 재판단하면 유료 호출이 약 13~26회 생깁니다. '
        + '관리 명령으로 재판단(task-grades rejudge-disallowed --apply) 또는 같은 Agent 허용 모델로 대체(task-grades replace-model)를 선택하세요.');
      // 다시 기동해도, claim이 와도 job을 만들지 않는다(claim은 Task 하나씩 부르므로 전체 수로 판단해야 한다).
      expect(await startupRejudge(pool)).toEqual({ jobId: null, targets: 0, held: 12 });
      for (let i = 0; i < 2; i++) expect((await claim()).statusCode).toBe(204);
      expect(await estimates()).toEqual({ n: 0 });
      expect(await hold()).toHaveLength(1);
      const job = ((await owner.query("select id from runner_jobs where kind='attempt'")).rows[0] as { id: string }).id;
      const wait = ((await owner.query('select target from alerts where key=$1 and resolved_at is null', [`claim-wait:${job}`])).rows[0] as { target: { message: string } }).target.message;
      expect(wait).toContain('자동 재판단을 보류했습니다(허용 해제된 모델 등급이 많아 팀장 결정이 필요합니다). 경고 목록의 「자동 재판단 보류」를 확인하세요.');
      expect(wait).not.toContain('맡겼습니다');
      // 대체 명령은 막히지 않고, 끝나면 보류 경고가 닫히며 claim이 성공한다.
      let out = '';
      await taskGradesCommand(pool, ['replace-model', '--agent', 'Codex', '--from', 'gpt-6.1-sol', '--to', 'gpt-6.2-sol', '--keep-effort', '--reason', '설계 문서 예시', '--apply'], (text) => { out += text; });
      expect(out).toContain('적용했습니다: 등급 12행 변경');
      expect(await hold()).toHaveLength(0);
      expect(await startupRejudge(pool)).toEqual({ jobId: null, targets: 0 });
      const claimed = await claim();
      expect(claimed.statusCode, claimed.body).toBe(200);
      expect(await estimates()).toEqual({ n: 0 });
    });

    test('팀장이 재판단을 고르면 관리 명령이 보류를 풀고 job 하나에 모두 맡긴다(dry-run은 바꾸지 않음). 상한 이하면 자동으로 맡긴다', async () => {
      await many(11);
      await owner.query("update agent_models set allowed=false where model_id='gpt-6.1-sol'");
      expect(await startupRejudge(pool)).toMatchObject({ held: 11 });
      let dry = '';
      await taskGradesCommand(pool, ['rejudge-disallowed'], (text) => { dry += text; });
      expect(dry).toBe(['허용 해제된 모델 등급 중 재판단을 맡기지 않은 것: 11건(Task 11개)',
        '재판단하면 Planning 재판단 job 1개, 유료 호출 약 13~26회(추정 2회 + Task마다 등급 판단 1회, 형식 수정 시 최대 2배)',
        'dry-run: 맡기지 않았습니다. 맡기려면 같은 명령 끝에 --apply를 붙이세요.', ''].join('\n'));
      expect(await estimates()).toEqual({ n: 0 });
      let applied = '';
      await taskGradesCommand(pool, ['rejudge-disallowed', '--apply'], (text) => { applied += text; });
      expect(applied).toContain('맡겼습니다: Planning 재판단 job 1개(등급 11건).');
      expect(await estimates()).toEqual({ n: 1 });
      expect(await hold()).toHaveLength(0);
      expect(await startupRejudge(pool)).toEqual({ jobId: null, targets: 0 });
    });

    test('자동 재판단 대상 Task가 상한(10개) 이하면 기존처럼 job 하나에 맡긴다', async () => {
      await many(10);
      await owner.query("update agent_models set allowed=false where model_id='gpt-6.1-sol'");
      expect(await startupRejudge(pool)).toEqual({ jobId: expect.any(String), targets: 10 });
      expect(await hold()).toHaveLength(0);
    });
  });

  // Codex 리뷰 P2: 재판단 요청을 만들지 못했는데도 「맡겼습니다」라고 안내했다.
  test('허용 해제 모델의 재판단 요청을 만들지 못하면 경고는 그렇게 말하고, claim은 계속 거절로 끝난다', async () => {
    const t = await task();
    expect((await request(t.key)).statusCode).toBe(202);
    const job = ((await owner.query("select id from runner_jobs where kind='attempt'")).rows[0] as { id: string }).id;
    await owner.query("update agent_models set allowed=false where model_id='gpt-6.1-sol'");
    // 재판단 job(estimate) 생성을 실패시킨다.
    await owner.query(`create or replace function test_fail_estimate() returns trigger language plpgsql as $$ begin raise exception 'estimate 생성 실패(시험)'; end $$`);
    await owner.query("create trigger test_fail_estimate before insert on runner_jobs for each row when (new.kind='estimate') execute function test_fail_estimate()");
    try {
      expect((await claim()).statusCode).toBe(204);
      expect((await claim()).statusCode).toBe(204);
    } finally {
      await owner.query('drop trigger test_fail_estimate on runner_jobs');
      await owner.query('drop function test_fail_estimate()');
    }
    expect((await owner.query("select count(*)::int n from runner_jobs where kind='estimate'")).rows).toEqual([{ n: 0 }]);
    expect((await owner.query("select count(*)::int n from runner_job_events where job=$1 and code='CLAIM_REJECTED'", [job])).rows).toEqual([{ n: 1 }]);
    const message = ((await owner.query('select target from alerts where key=$1 and resolved_at is null', [`claim-wait:${job}`])).rows[0] as { target: { message: string } }).target.message;
    expect(message).toContain('자동 재판단을 요청하지 못했습니다. Task 실행 등급 또는 허용 모델 설정을 확인하세요.');
    expect(message).not.toContain('맡겼습니다');
  });

  test('저절로 풀리는 사유라도 10분 넘게 거절되면 사유와 함께 경고로 보인다', async () => {
    const t = await task();
    expect((await request(t.key)).statusCode).toBe(202);
    const job = ((await owner.query("select id from runner_jobs where kind='attempt'")).rows[0] as { id: string }).id;
    await post('readiness', { at: now(), items: ['codex','git','node','pnpm','pg','repo','disk','subs'].map(key => ({ key, status: key === 'disk' ? 'fail' : 'ok', detail: '' })) });
    expect((await claim()).statusCode).toBe(204);
    expect((await owner.query('select 1 from alerts where key=$1', [`claim-wait:${job}`])).rowCount).toBe(0);
    // 11분 전 거절로 옮긴다(추가 전용 기록 트리거는 이 시험 연결에서만 우회).
    const c = await owner.connect();
    try { await c.query('set session_replication_role=replica'); await c.query("update runner_job_events set created_at=created_at-interval '11 minutes' where job=$1", [job]); }
    finally { await c.query('set session_replication_role=origin'); c.release(); }
    expect((await claim()).statusCode).toBe(204);
    expect((await owner.query("select count(*)::int n from runner_job_events where job=$1 and code='CLAIM_REJECTED'", [job])).rows).toEqual([{ n: 1 }]);
    const alert = (await owner.query('select severity,target from alerts where key=$1 and resolved_at is null', [`claim-wait:${job}`])).rows[0] as { severity: string; target: { message: string; needsLead: boolean } };
    expect(alert).toMatchObject({ severity: 'info', target: { needsLead: false } });
    expect(alert.target.message).toBe(`${t.key} 개발 실행이 10분 넘게 시작하지 못하고 기다립니다. 이유: Runner 준비 점검에서 「worktree 디스크 여유」 항목을 통과하지 못했습니다.`);
    // 사유가 바뀌면 이벤트를 하나 더 남긴다.
    await post('readiness', { at: now(), items: ['codex','git','node','pnpm','pg','repo','disk','subs'].map(key => ({ key, status: key === 'git' ? 'fail' : 'ok', detail: '' })) });
    expect((await claim()).statusCode).toBe(204);
    expect((await owner.query("select count(*)::int n from runner_job_events where job=$1 and code='CLAIM_REJECTED'", [job])).rows).toEqual([{ n: 2 }]);
  });

  // 2026-11-30 운영: 결과 push의 GitHub 인증 실패가 화면에 「중단 사유 — error」로만 보였다. 원인을 저장해 화면이 문장으로 바꾼다.
  test('중단 보고의 원인(cause)을 저장하고 시도 목록에 failureCause로 돌려준다. 원인이 없으면 null이다', async () => {
    const { t, job } = await claimed();
    await start(job);
    const attemptId = ((await owner.query('select id from task_attempts where job=$1', [job.id])).rows[0] as { id: string }).id;
    const interrupted = await post('attempts/' + attemptId + '/interrupt', { fence: job.fence, reason: 'error', cause: 'github_auth', at: now() });
    expect(interrupted.statusCode, interrupted.body).toBe(200);
    expect((await owner.query('select failure from task_attempts where id=$1', [attemptId])).rows[0]).toEqual({ failure: { reason: 'error', cause: 'github_auth' } });
    const list = await app.inject({ url: `/api/tasks/${t.key}/attempts`, headers: lead() });
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json().items.find((a: { id: string }) => a.id === attemptId)).toMatchObject({ status: 'interrupted', failure: 'error', failureCause: 'github_auth' });
    const bad = await post('attempts/' + attemptId + '/interrupt', { fence: job.fence, reason: 'error', cause: 'token=abc', at: now() });
    expect(bad.statusCode).toBe(400);
  });

  test('원인 없이 중단하면 failureCause는 null이다', async () => {
    const { t, job } = await claimed();
    await start(job);
    const attemptId = ((await owner.query('select id from task_attempts where job=$1', [job.id])).rows[0] as { id: string }).id;
    expect((await post('attempts/' + attemptId + '/interrupt', { fence: job.fence, reason: 'reboot', at: now() })).statusCode).toBe(200);
    const list = await app.inject({ url: `/api/tasks/${t.key}/attempts`, headers: lead() });
    expect(list.json().items.find((a: { id: string }) => a.id === attemptId)).toMatchObject({ failure: 'reboot', failureCause: null });
  });

  test('같은 등급으로 재개하면 재판단 이력을 남기지 않는다', async () => {
    const { t, job } = await claimed();
    await start(job);
    await post('attempts/' + ((await owner.query('select id from task_attempts where job=$1', [job.id])).rows[0] as { id: string }).id + '/interrupt', { fence: job.fence, reason: 'error', at: now() });
    await release(job, { kind: 'no_process', bootId: 'boot-a' });
    expect((await request(t.key)).statusCode).toBe(202);
    const started = await start((await claim()).json().job);
    expect(started.statusCode, started.body).toBe(200);
    expect((await owner.query("select 1 from task_history where task=$1 and kind='실행 등급'", [t.id])).rowCount).toBe(0);
  });

  test('연결 감시가 마지막 세션을 닫으면 전달 대기 메시지를 실패로 표시하고, 열린 세션이 남으면 그대로 둔다', async () => {
    const t = await task();
    const draft = await app.inject({ method: 'POST', url: '/api/messages', headers: lead(), payload: { taskKey: t.key, type: '질문', toAgent: 'Codex', body: '확인해 주세요.' } });
    expect(draft.statusCode, draft.body).toBe(201);
    const sent = await app.inject({ method: 'POST', url: `/api/messages/${String(draft.json().id)}/send`, headers: lead(), payload: { updatedAt: draft.json().updatedAt } });
    expect(sent.statusCode, sent.body).toBe(200);
    const delivery = async () => ((await owner.query('select delivery,fail_reason from messages where id=$1', [draft.json().id])).rows[0] as { delivery: string; fail_reason: string | null });
    await owner.query("insert into runner_sessions(runner_id,started_at,last_heartbeat_at) values('runner-old',now()-interval '10 minutes',now()-interval '4 minutes'),('runner-live',now()-interval '10 minutes',now())");
    await watchRunner(pool, 1);
    expect(await delivery()).toMatchObject({ delivery: 'Queued' });
    await owner.query("update runner_sessions set last_heartbeat_at=now()-interval '4 minutes' where runner_id='runner-live'");
    await watchRunner(pool, 1);
    expect(await delivery()).toEqual({ delivery: 'Failed', fail_reason: 'Runner 연결 불가 — heartbeat 응답 없음' });
    expect((await owner.query("select 1 from change_events where topic='message'")).rowCount).toBeGreaterThan(0);
  });

  test.each([0, 1, 2, 4])('자동 재시도는 설정 한도 %i회를 따르고 중복 보고가 한도를 소모하지 않는다', async (limit) => {
    await owner.query('update exec_policy set auto_retry_limit=$1 where singleton', [limit]);
    let current = await claimed();
    for (let i = 0; i <= limit; i++) {
      const started = await start(current.job);
      const attemptId = started.json<{ attemptId: string }>().attemptId;
      await release(current.job, { kind: 'no_process', bootId: 'boot-a' }, true);
      await inEpoch(pool, 1, async c => {
        await c.query("update task_attempts set status='failed',ended_at=now() where id=$1", [attemptId]);
        await c.query("update tasks set status='failed' where id=$1", [current.t.id]);
        await retryFailedAttempt(c, attemptId);
        await retryFailedAttempt(c, attemptId);
      });
      const next = await claim();
      expect(next.statusCode, next.body).toBe(i < limit ? 200 : 204);
      if (i < limit) current = { ...current, job: next.json().job };
    }
    expect((await request(current.t.key)).statusCode).toBe(202);
    await owner.query('update exec_policy set auto_retry_limit=2 where singleton');
  });

  test('renew 성공 뒤 정지·PC 전환은 옛 쓰기와 새 외부 job을 차단하고 대조 완료 뒤에만 허용한다', async () => {
    const row = (await owner.query("insert into runner_jobs(project_id,kind,payload,state,epoch,dedup_key) values($1,'integrate',$2,'queued',1,'외부 효과') returning id", [project,{ pr:1,commit:sha }])).rows[0] as { id: string };
    const response = await claim(['integrate']);
    expect(response.statusCode,response.body).toBe(200);
    const job = response.json().job;
    expect((await post(`jobs/${job.id}/renew`, { fence:job.fence })).statusCode).toBe(200);
    expect((await post(`jobs/${job.id}/start`, { fence:job.fence,hostId:'host-a',bootId:'boot-a',headSha:sha,installedSubagents:[] })).statusCode).toBe(200);
    const changed = await post('host', { hostId:'host-b',bootId:'boot-b',cpu:'fake',cores:12,memGB:16,swapGB:0,diskFreeGB:100,os:'fake' });
    expect(changed.json()).toMatchObject({ hostChanged:true });
    expect(await hold(row.id)).toMatchObject({ slot_state:'unconfirmed' });
    expect((await post(`jobs/${job.id}/renew`, { fence:job.fence })).statusCode).toBe(409);
    expect((await post(`jobs/${job.id}/start`, { fence:job.fence,hostId:'host-a',bootId:'boot-a',headSha:sha,installedSubagents:[] })).statusCode).toBe(409);
    const proof = { oldHostStopped:true,oldOutboxDrained:true,oldCallsChecked:true,credentialRevoked:false,oldCredentialStatus:null,newCredentialRegistered:false,
      mainChecked:true,prsChecked:true,branchesChecked:true,statusesChecked:true };
    await expect(inEpoch(pool,1,c=>grantExternalAfterReconcile(c,2,{ ...proof,statusesChecked:false }))).rejects.toMatchObject({ code:'EXTERNAL_WRITE_BLOCKED' });
    await expect(inEpoch(pool,1,c=>grantExternalAfterReconcile(c,1,proof))).rejects.toMatchObject({ code:'EXTERNAL_WRITE_BLOCKED' });
    expect((await release(job,{ kind:'no_process',bootId:'boot-a' })).statusCode).toBe(204);
    expect((await post(`jobs/${job.id}/reconcile`, { fence:job.fence,evidence:{ outcome:'none',checkedAt:now(),detail:{ main:sha,pr:1 } } })).statusCode).toBe(204);
    expect((await claim(['integrate'])).statusCode).toBe(204);
    await inEpoch(pool,1,c=>grantExternalAfterReconcile(c,2,proof));
    const next = await claim(['integrate']);
    expect(next.statusCode,next.body).toBe(200);
    expect(next.json().job.id).not.toBe(job.id);
  });

  test.each(['repo_check','planning','attempt','integrate','deploy_check','ci_retry'])('%s 종류에 맞는 headSha만 받는다', async kind => {
    let job: { id:string;fence:number };
    if (kind==='attempt') job=(await claimed()).job;
    else {
      await owner.query("insert into runner_jobs(project_id,kind,payload,state,epoch,dedup_key) values($1,$2::job_kind,$3,'queued',1,$2::text)", [project,kind,kind==='repo_check' ? { repoCheckId:randomUUID(),url:'https://github.com/test/runner' } : {}]);
      const c=await claim([kind]);
      expect(c.statusCode,c.body).toBe(200);
      job=c.json().job;
    }
    const required=['attempt','integrate','deploy_check','ci_retry'].includes(kind);
    const base={ fence:job.fence,hostId:'host-a',bootId:'boot-a',installedSubagents:[] };
    expect((await post(`jobs/${job.id}/start`,{ ...base,...(required ? {} : { headSha:sha }) })).statusCode).toBe(400);
    expect((await post(`jobs/${job.id}/start`,{ ...base,...(required ? { headSha:sha } : {}) })).statusCode).toBe(200);
  });

  test('동일 묶음의 동시 claim은 부분 unique와 함께 하나만 허용하고 ① 전 슬롯 재획득은 한 번만 센다', async () => {
    const a=await task('공유 파일'),b=await task('공유 파일');
    expect((await request(a.key)).statusCode).toBe(202);
    expect((await request(b.key)).statusCode).toBe(202);
    const results=await Promise.all([claim(),claim()]);
    expect(results.map(r=>r.statusCode).sort()).toEqual([200,204]);
    const job=required(results.find(r=>r.statusCode===200)).json().job;
    await start(job);
    await release(job,{ kind:'no_process',bootId:'boot-a' },true);
    expect((await claim()).statusCode).toBe(204);
    expect((await post(`jobs/${job.id}/slots/acquire`,{ fence:job.fence,hostId:'host-a' })).statusCode).toBe(204);
    expect((await post(`jobs/${job.id}/slots/acquire`,{ fence:job.fence,hostId:'host-a' })).statusCode).toBe(409);
    expect(await hold(job.id)).toMatchObject({ slot_state:'reserved',lock_state:'held',heavy:true });
  });

  test('D-30: 없는 목표 단계를 건너뛰는 모델은 제외하고 다음 지원 모델로 한 단계만 상향한다', async () => {
    const t=await task();
    const j=(await owner.query("insert into runner_jobs(project_id,kind,payload,state,epoch,dedup_key) values($1,'attempt','{}','done',1,'과거 개발') returning id",[project])).rows[0] as { id:string };
    await owner.query("insert into task_attempts(project_id,task,attempt_key,attempt_no,job,base_sha,head_sha,spec_revision,kind,agent,status,started_at,ended_at,model_id,effort) values($1,$2,'과거-1',1,$3,$4,$4,1,'dev','Codex','completed',now(),now(),'gpt-5.5','xhigh')",[project,t.id,j.id,sha]);
    await owner.query("update tasks set status='rework' where id=$1",[t.id]);
    await owner.query("update app_settings set model_settings=jsonb_set(model_settings,'{rankOrder,Codex}','[\"gpt-5.5\",\"gpt-6.2-sol\",\"gpt-6.2-astra\"]')");
    await post('models',{ agent:'Codex',models:[{ id:'gpt-5.5',label:'4단계',efforts:['xhigh'] },{ id:'gpt-6.2-sol',label:'목표 미지원',efforts:['xhigh'] },{ id:'gpt-6.2-astra',label:'목표 지원',efforts:['max'] }] });
    await owner.query("update agent_models set allowed=(model_id in ('gpt-5.5','gpt-6.2-sol','gpt-6.2-astra'))");
    await owner.query("update task_grades set model_id='gpt-5.5',effort='xhigh' where task=$1 and role='dev'",[t.id]);
    const grade=await app.inject({ url:`/api/runner/tasks/${t.key}/run-grade?role=dev`,headers:headers() });
    expect(grade.json()).toMatchObject({ model:'gpt-6.2-astra',effort:'max',adjust:{ kind:'up' } });
    // claim에서도 같은 판정을 사용하는지 자동 재작업 원인을 갖춘 job으로 확인한다.
    await owner.query("insert into runner_jobs(project_id,kind,payload,state,epoch,dedup_key) values($1,'attempt',$2,'queued',1,'D30 재작업')",[project,{ taskKey:t.key,kind:'rework',agent:'Codex',branch:'agent/test',baseCommit:sha,inputVersion:1,instructions:{},integrationFailed:true }]);
    const c=await claim();
    expect(c.statusCode,c.body).toBe(200);
    const s=await start(c.json().job);
    expect(s.statusCode,s.body).toBe(200);
    expect((await owner.query('select model_id,effort from task_attempts where id=$1',[s.json().attemptId])).rows[0]).toEqual({ model_id:'gpt-6.2-astra',effort:'max' });
  });

  test.each(['verified', 'partial', 'version', 'model', 'options', 'runner-conservative'] as const)('보고 → grades set --current → %s 보유 계산 → 다음 claim', async variant => {
    const { job } = await claimed();
    const started = await start(job), attemptId = started.json().attemptId;
    await owner.query("insert into concurrency_settings(singleton,mode,subagent_budget) values(true,'auto','{\"dev\":2,\"qa\":2}') on conflict(singleton) do update set subagent_budget=excluded.subagent_budget");
    const cli = { agent: 'Codex', version: '0.172.0', model: 'gpt-6.1-sol', options: 'exec --json -c features.multi_agent=false' };
    expect((await post('readiness', { at: now(), items: [], cli: [cli] })).statusCode).toBe(204);
    await gradesCommand(pool, ['set', '--current', 'Codex', '--grade', variant === 'partial' ? 'partial' : 'verified'], () => undefined);
    if (['version', 'model', 'options'].includes(variant)) {
      expect((await post('readiness', { at: now(), items: [], cli: [{ ...cli, [variant]: 'different' }] })).statusCode).toBe(204);
    }
    const report = { at: now(), limit: 4, running: { Claude: 0, Codex: 1 }, subagents: 0, heavyJobs: 0, resources: { cpuPct: 10, memFreeGB: 20, swapGB: 0 }, sessions: [{ attemptId, observed: 0, reserved: variant === 'runner-conservative' ? 3 : 1, state: 'ok' }] };
    expect((await post('concurrency', report)).statusCode).toBe(200);
    expect(await hold(job.id)).toMatchObject({ slots: variant === 'verified' ? 1 : 3 });
    // 새 실행의 사전 예약은 여전히 1+예산이다. 기존 보유가 줄어든 verified만 현재 한도 4 안에 들어온다.
    const next = await task(); expect((await request(next.key)).statusCode).toBe(variant === 'verified' ? 202 : 409);
    const claimedNext = await post('jobs/claim', { kinds: ['attempt'], capacity: 4 });
    expect(claimedNext.statusCode).toBe(variant === 'verified' ? 200 : 204);
  });

  test('조합 보고 실패 반환은 시도·실패 횟수 없이 같은 job을 대기열로 돌리고 이유를 기록한다', async () => {
    const { job } = await claimed();
    expect((await post(`jobs/${job.id}/return`, { fence: job.fence, hostId: 'host-a', bootId: 'boot-a', reason: 'cli_report' })).statusCode).toBe(204);
    expect((await owner.query('select state,attempts from runner_jobs where id=$1', [job.id])).rows).toEqual([{ state: 'queued', attempts: 0 }]);
    expect((await owner.query('select count(*)::int n from task_attempts')).rows).toEqual([{ n: 0 }]);
    expect((await owner.query("select detail->>'reason' reason from runner_job_events where job=$1 and kind='returned'", [job.id])).rows).toEqual([{ reason: 'cli_report' }]);
    await owner.query("update runner_jobs set resource_retry_at=clock_timestamp()-interval '1 second' where id=$1", [job.id]);
    expect((await claim()).json().job).toMatchObject({ id: job.id, fence: job.fence + 1 });
  });

  test('관측 미확인은 보유량을 줄이지 않고 새 시작을 막으며 정책과 상태는 계약 필드를 반환한다', async () => {
    const { job }=await claimed();
    const s=await start(job),attemptId=s.json().attemptId;
    const report={ at:now(),limit:4,running:{ Claude:0,Codex:1 },subagents:3,heavyJobs:0,resources:{ cpuPct:10,memFreeGB:20,swapGB:0 },sessions:[{ attemptId,observed:3,reserved:0,state:'unconfirmed' }] };
    expect((await post('concurrency',report)).statusCode).toBe(200);
    expect((await post('concurrency',{ ...report,at:now(),subagents:0,sessions:[{ attemptId,observed:0,reserved:0,state:'ok' }] })).statusCode).toBe(200);
    expect(await hold(job.id)).toMatchObject({ slots:4,slot_state:'unconfirmed' });
    const next=await task();
    expect((await request(next.key)).statusCode).toBe(409);
    const policy=await app.inject({ url:'/api/runner/policy',headers:headers() });
    expect(policy.json()).toMatchObject({ caps:{ total:25,Claude:19,Codex:19,heavy:6 },heartbeatSeconds:60,subagentBudget:{ dev:0,qa:0 } });
    expect((await app.inject({ url:'/api/runner/policy',headers:{ ...headers(),'if-none-match':required(policy.headers.etag) } })).statusCode).toBe(304);
    const state=await app.inject({ url:'/api/runner-state',headers:{ cookie } });
    expect(state.statusCode,state.body).toBe(200);
    expect(state.json()).toMatchObject({ concurrency:{ used:{ total:4,Codex:4 },subagentsHeld:3 },sessions:[{ attemptId,reserved:3 }],externalWrite:{ state:'granted' } });
  });

  test('프로세스 그룹의 실제 자식이 살아 있으면 연락이 끊겨도 예약을 유지한다', async () => {
    const fake=spawn(process.execPath,['-e',"const {spawn}=require('node:child_process'); const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'}); console.log(child.pid); setInterval(()=>{},1000);"],{ detached:true,stdio:['ignore','pipe','pipe'] });
    const [chunk]=await once(required(fake.stdout),'data') as [Buffer];
    const child=Number(chunk.toString().trim());
    const pgid=required(fake.pid);
    try {
      process.kill(child,0);
      const { job }=await claimed();
      await start(job);
      await post(`jobs/${job.id}/process`,{ fence:job.fence,processGroup:pgid,cgroup:null });
      await owner.query("update runner_jobs set lease_until=now()-interval '1 hour' where id=$1",[job.id]);
      await watchRunner(pool,1);
      process.kill(child,0);
      expect(await hold(job.id)).toMatchObject({ slot_state:'unconfirmed',pgid });
      expect((await release(job,{ kind:'no_process',bootId:'boot-a' })).statusCode).toBe(409);
      process.kill(-pgid,'SIGTERM');
      await once(fake,'exit');
      expect((await release(job,{ kind:'group_empty',bootId:'boot-a',processGroup:pgid })).statusCode).toBe(204);
    } finally { try { process.kill(-pgid,'SIGKILL'); } catch { /* 이미 비어 있는 시험 그룹 */ } }
  });

  test('자동 재작업은 3회까지이며 재작업 안의 실행 실패 재시도는 새 회차로 세지 않는다', async () => {
    let current=await claimed();
    for (let round=0;round<4;round++) {
      const started=await start(current.job);
      expect(started.statusCode,started.body).toBe(200);
      const attemptId=started.json().attemptId;
      await release(current.job,{ kind:'no_process',bootId:'boot-a' },true);
      if(round===3) {
        const status=await post(`attempts/${attemptId}/status`,{ fence:current.job.fence,status:'failed',at:now(),model:'gpt-6.1-sol',effort:'max' });
        expect(status.statusCode,status.body).toBe(204);
        const released=await release(current.job,{ kind:'no_process',bootId:'boot-a' });
        expect(released.statusCode,released.body).toBe(204);
        const retry=await claim();
        expect(retry.statusCode,retry.body).toBe(200);
        expect(retry.json().job.payload.automaticCause).toBe(`QA-${round}`);
        current={ ...current,job:retry.json().job };
        const retryStart=await start(current.job);
        expect(retryStart.statusCode,retryStart.body).toBe(200);
        await release(current.job,{ kind:'no_process',bootId:'boot-a' },true);
      }
      const next=await inEpoch(pool,1,async c=>{
        await c.query("update task_attempts set status='completed',ended_at=now() where job=$1 and status='running'",[current.job.id]);
        await c.query("update tasks set status='rework' where id=$1",[current.t.id]);
        return handover(c,current.job.id,'rework',`QA-${round+1}`,{ integrationFailed:true });
      });
      if(round<3) {
        expect(next).toBeTypeOf('string');
        const c=await claim();
        expect(c.statusCode,c.body).toBe(200);
        current={ ...current,job:c.json().job };
      } else expect(next).toBeNull();
    }
    expect((await claim()).statusCode).toBe(204);
    expect((await owner.query("select * from alerts where key like 'rework-limit:%'")).rowCount).toBe(1);
  });

  test('할당한 하위 Agent 설치와 hash가 일치해야 start하고 설치 목록을 보존한다', async () => {
    await owner.query("update app_settings set workflow=coalesce(workflow,'{}'::jsonb) || '{\"subagentsEnabled\":true}'::jsonb where singleton");
    const { t,job }=await claimed();
    const def=(await owner.query("insert into subagent_defs(def_key,version,agent,role,tools,sandbox,text,hash,allowed) values('시험 도우미',1,'Codex','dev','{}','read-only','시험 지침',$1,true) returning id",['b'.repeat(64)])).rows[0] as { id:string };
    await owner.query("insert into task_subagents(project_id,task,role,subagent_id,basis) values($1,$2,'dev',$3,'시험')",[project,t.id,def.id]);
    expect((await start(job)).statusCode).toBe(422);
    expect((await start(job,{ installedSubagents:[{ id:def.id,version:1,hash:'잘못된 값' }] })).statusCode).toBe(422);
    const s=await start(job,{ installedSubagents:[{ id:def.id,version:1,hash:'b'.repeat(64) }] });
    expect(s.statusCode,s.body).toBe(200);
    expect((await owner.query('select installed,def_hash from attempt_subagents where attempt=$1',[s.json().attemptId])).rows).toEqual([{ installed:true,def_hash:'b'.repeat(64) }]);
  });

  test('하위 Agent 전역 끄기는 조회·start 모두 적용하고 켜졌을 때 허용 해제 정의는 거부한다', async () => {
    const { t, job } = await claimed();
    const def = (await owner.query("insert into subagent_defs(def_key,version,agent,role,tools,sandbox,text,hash,allowed) values('global-switch-helper',1,'Codex','dev','{}','read-only','시험',$1,true) returning id", ['c'.repeat(64)])).rows[0] as { id: string };
    await owner.query("insert into task_subagents(project_id,task,role,subagent_id,basis) values($1,$2,'dev',$3,'시험')", [project, t.id, def.id]);
    const get = () => app.inject({ url: `/api/runner/tasks/${t.key}/subagents?role=dev`, headers: headers() });
    const previous = (await owner.query('select workflow from app_settings where singleton')).rows[0] as { workflow: object };
    try {
      expect((await get()).json()).toEqual({ enabled: false, items: [] });
      await owner.query("update app_settings set workflow='{}'::jsonb where singleton");
      expect((await get()).json()).toEqual({ enabled: false, items: [] });
      await owner.query("update app_settings set workflow=coalesce(workflow, '{}'::jsonb) || '{\"subagentsEnabled\":true}'::jsonb where singleton");
      expect((await get()).json()).toMatchObject({ enabled: true, items: [{ id: def.id }] });
      await owner.query('update subagent_defs set allowed=false where id=$1', [def.id]);
      expect((await get()).statusCode).toBe(409);
      await owner.query("update app_settings set workflow=coalesce(workflow, '{}'::jsonb) || '{\"subagentsEnabled\":false}'::jsonb where singleton");
      expect((await get()).json()).toEqual({ enabled: false, items: [] });
      const started = await start(job);
      expect(started.statusCode, started.body).toBe(200);
      expect((await owner.query('select * from attempt_subagents where attempt=$1', [started.json().attemptId])).rowCount).toBe(0);
    } finally { await owner.query('update app_settings set workflow=$1 where singleton', [previous.workflow]); }
  });

  test('꽉 찬 자원에서도 중단 명령을 claim할 수 있다', async () => {
    const { job }=await claimed();
    const started=await start(job);
    await owner.query("insert into runner_jobs(project_id,kind,payload,state,epoch,dedup_key) values($1,'stop_attempt',$2,'queued',1,'중단')",[project,{ attemptId:started.json().attemptId,reason:'manual' }]);
    const stop=await post('jobs/claim',{ kinds:['stop_attempt'],capacity:0 });
    expect(stop.statusCode,stop.body).toBe(200);
  });

  test.each(['swap', 'memory', 'slots', 'agent', 'heavy', 'capacity'])('%s 제한은 AI·CI를 막지만 무료 조회·보고에는 적용하지 않는다', async resource => {
    const t = await task();
    expect((await request(t.key)).statusCode).toBe(202);
    const kinds = ['bootstrap', 'input_diff', 'planning', 'estimate', 'split', 'design_apply', 'integrate', 'ci_retry', 'deploy_check'];
    for (const kind of kinds) await owner.query("insert into runner_jobs(project_id,epoch,kind,payload,dedup_key,state) values($1,1,$2::job_kind,'{}',$2::text,'queued')", [project, kind]);
    expect((await post('concurrency', { at: now(), limit: 25, running: { Claude: 0, Codex: 0 }, subagents: 0, heavyJobs: 0, sessions: [],
      resources: { cpuPct: 0, memFreeGB: resource === 'memory' ? 3 : 20, swapGB: resource === 'swap' ? 28 / 1024 : 0 } })).statusCode).toBe(200);
    if (['slots', 'agent', 'heavy'].includes(resource)) {
      for (let i = 0; i < (resource === 'heavy' ? 6 : 1); i++) {
        const id = (await owner.query("insert into runner_jobs(project_id,epoch,kind,payload,dedup_key,state) values($1,1,'planning','{}',$2,'started') returning id", [project, `held:${i}`])).rows[0].id;
        await owner.query("insert into execution_holds(project_id,job,epoch,host_id,boot_id,fence,agent,slots,heavy,slot_state,lock_state) values($1,$2,1,'host-a','boot-a',0,'Codex',$3,$4,'reserved','none')", [project, id, resource === 'slots' ? 25 : resource === 'agent' ? 19 : 1, resource === 'heavy']);
      }
    }
    const capacity = resource === 'capacity' ? 0 : 25;
    for (const kind of ['attempt', ...kinds]) {
      const result = await post('jobs/claim', { kinds: [kind], capacity });
      expect(result.statusCode, `${kind}: ${result.body}`).toBe(resource === 'heavy' && kind === 'attempt' ? 200 : 204);
    }
    for (const kind of ['repo_check', 'github_check', 'merge_followup']) {
      await owner.query("insert into runner_jobs(project_id,epoch,kind,payload,dedup_key,state) values($1,1,$2::job_kind,$3,$2::text,'queued')", [project, kind, freePayload(kind)]);
      const result = await post('jobs/claim', { kinds: resource === 'capacity' ? [...kinds, 'attempt', kind] : [kind], capacity });
      expect(result.statusCode, `${kind}: ${result.body}`).toBe(200);
      const job = result.json().job;
      expect(job.kind).toBe(kind);
      expect(await hold(job.id)).toBeUndefined();
      expect((await post(`jobs/${job.id}/renew`, { fence: job.fence + 1 })).statusCode).toBe(409);
      const body = { fence: job.fence, hostId: 'host-a', bootId: 'boot-a', installedSubagents: [] };
      expect((await post(`jobs/${job.id}/start`, { ...body, hostId: 'old-host' })).statusCode).toBe(409);
      expect((await post(`jobs/${job.id}/start`, { ...body, bootId: 'old-boot' })).statusCode).toBe(409);
      expect((await post(`jobs/${job.id}/start`, body)).statusCode).toBe(200);
    }
    expect((await owner.query("select count(*)::int n from runner_jobs where kind=any($1::job_kind[]) and state='queued'", [kinds])).rows[0].n).toBe(kinds.length);
  });

  test('최근 swap 판정 하나로 Runner 보류·감소·WBS 기록·준비 표시·claim을 묶고 벽시각 역행을 무시한다', async () => {
    const { createApiClient } = await import('../../../../agent-runner/src/api/client.ts');
    const { Secret } = await import('../../../../agent-runner/src/security/secret.ts');
    const { ResourceReporter } = await import('../../../../agent-runner/src/resources/reporter.ts');
    const { HeavySemaphore } = await import('../../../../agent-runner/src/resources/heavy.ts');
    let mono = 0, wall = Date.UTC(2026, 10, 29), swap = 28 / 1024, free = 20;
    const requests: { resources: { observation: { bootId: string; streamId: string; sequence: number; elapsedMs: number } } }[] = [];
    const api = createApiClient({ baseUrl: 'http://runner.test', token: new Secret(bearer), fetch: async (input, init) => {
      const url = new URL(String(input)).pathname;
      if (url.endsWith('/concurrency')) requests.push(JSON.parse(String(init?.body)));
      const result = await app.inject({ method: init?.method as 'GET' | 'POST', url, headers: Object.fromEntries(new Headers(init?.headers)), payload: String(init?.body) });
      return new Response(result.statusCode === 204 ? null : result.body, { status: result.statusCode, headers: { 'content-type': 'application/json' } });
    } });
    const make = () => new ResourceReporter({ api, epoch: () => 1, heavy: new HeavySemaphore(0), now: () => wall, monotonic: () => mono });
    const reporter = make(), host = { hostId: 'host-a', bootId: 'boot-a', cpu: 'fake', cores: 20, memGB: 32, swapGB: 4, diskFreeGB: 100, os: 'fake' };
    await reporter.reportHost(host);
    const report = async (expected: boolean, state: string) => {
      await reporter.reportConcurrency([], 0, { cpuPct: 0, memFreeGB: free, swapUsedGB: swap });
      const view = await inEpoch(pool, 1, c => runnerState(new RunnerRepository(c)));
      expect(reporter.holdNew).toBe(expected);
      expect(view.concurrency.pressure).toBe(expected);
      expect(view.readiness?.items.find(i => i.key === 'resources')?.status).toBe(expected ? 'warn' : 'ok');
      expect((await owner.query('select resources from runner_concurrency_log order by record_no desc limit 1')).rows[0].resources.pressure).toEqual({ hold: expected, swap: state });
    };
    const tick = () => { mono += 60_000; wall -= 2300; };
    const t = await task(); expect((await request(t.key)).statusCode).toBe(202);
    await report(true, 'unknown');
    expect(reporter.limit).toBe(4);
    expect((await claim()).statusCode).toBe(204);
    tick(); await report(true, 'unknown');
    tick(); await report(true, 'unknown');
    tick(); await report(false, 'stable');
    expect((await claim()).statusCode).toBe(200);
    const t2 = await task(); expect((await request(t2.key)).statusCode).toBe(202);
    tick(); swap += 2 / 1024; await report(true, 'growing');
    expect(reporter.limit).toBe(3);
    expect((await claim()).statusCode).toBe(204);
    tick(); swap = 20 / 1024; await report(false, 'stable');
    expect((await claim()).statusCode).toBe(200);
    expect((await owner.query("select adjust->>'reason' reason from runner_concurrency_log where adjust is not null order by record_no")).rows).toEqual([
      { reason: '메모리 여유 부족 또는 최근 swap 증가·관측 부족 → 25% 감소' },
      { reason: '메모리 여유 부족 또는 최근 swap 증가·관측 부족 → 25% 감소' },
    ]);
    const saved = required(requests.at(-1));
    expect((await post('concurrency', { ...saved, resources: { ...saved.resources, observation: { ...saved.resources.observation, sequence: 1 } } })).statusCode).toBe(409);
    expect((await post('concurrency', { ...saved, resources: { ...saved.resources, observation: { ...saved.resources.observation, sequence: saved.resources.observation.sequence + 1, elapsedMs: saved.resources.observation.elapsedMs - 1 } } })).statusCode).toBe(409);
    expect((await post('concurrency', { ...saved, resources: { ...saved.resources, memFreeGB: 2 } })).statusCode).toBe(409);
    tick(); free = 3; await report(true, 'stable');
    const restarted = make(); await restarted.reportHost(host);
    tick();
    await restarted.reportConcurrency([], 0, { cpuPct: 0, memFreeGB: 20, swapUsedGB: swap });
    expect(restarted.holdNew).toBe(true);
    await expect(reporter.reportConcurrency([], 0, { cpuPct: 0, memFreeGB: 20, swapUsedGB: swap })).rejects.toMatchObject({ status: 409 });
    expect((await post('concurrency', { ...saved, resources: { ...saved.resources, observation: { bootId: 'old-boot', streamId: randomUUID(), sequence: 1, elapsedMs: 0 } } })).statusCode).toBe(409);
    const current = required(requests.findLast(r => r.resources.observation.streamId !== saved.resources.observation.streamId));
    expect((await post('host', { ...host, bootId: 'boot-new' })).statusCode).toBe(200);
    expect((await post('concurrency', { ...current, resources: { ...current.resources, observation: { ...current.resources.observation, bootId: 'boot-new', sequence: current.resources.observation.sequence + 1, elapsedMs: current.resources.observation.elapsedMs + 60_000 } } })).statusCode).toBe(409);
    await restarted.reportHost({ ...host, bootId: 'boot-new' });
    await restarted.reportConcurrency([], 0, { cpuPct: 0, memFreeGB: 20, swapUsedGB: swap });
    expect(restarted.holdNew).toBe(true);
    tick();
    const missedFirst = await post('concurrency', { ...current, resources: { ...current.resources, observation: { bootId: 'boot-new', streamId: randomUUID(), sequence: 2, elapsedMs: mono } } });
    expect(missedFirst.statusCode, missedFirst.body).toBe(200);
    expect(missedFirst.json().pressure).toEqual({ hold: true, swap: 'unknown' });
    expect((await post('concurrency', { ...current, resources: { ...current.resources, observation: { bootId: 'boot-new', streamId: randomUUID(), sequence: 1, elapsedMs: mono - 1 } } })).statusCode).toBe(409);
  });

  test('무료 확인의 capacity 0도 cleanup·epoch·외부 권한 관문을 유지한다', async () => {
    for (const kind of ['repo_check', 'github_check', 'merge_followup']) {
      await owner.query("insert into runner_jobs(project_id,epoch,kind,payload,dedup_key,state) values($1,1,$2::job_kind,$3,$2::text,'queued')", [project, kind, freePayload(kind)]);
    }
    const payload = { kinds: ['repo_check', 'github_check', 'merge_followup'], capacity: 0 };
    const wrongEpoch = await app.inject({ method: 'POST', url: '/api/runner/jobs/claim', headers: { ...headers(), 'x-project-epoch': '2' }, payload });
    expect(wrongEpoch.statusCode, wrongEpoch.body).toBe(409);
    expect(wrongEpoch.json().error.code).toBe('EPOCH_MISMATCH');
    await owner.query("update system_state set cleanup_status='pending' where id=1");
    expect((await post('jobs/claim', payload)).json().error.code).toBe('CLEANUP_PENDING');
    await owner.query("update system_state set cleanup_status='none' where id=1");
    await owner.query("update external_write_authority set state='blocked' where singleton");
    expect((await post('jobs/claim', { kinds: ['merge_followup'], capacity: 0 })).statusCode).toBe(204);
    expect((await post('jobs/claim', { kinds: ['repo_check', 'github_check'], capacity: 0 })).statusCode).toBe(200);
  });

  test('조회 전용 job만 만료 뒤 새 fence로 임대하고 낡은 갱신을 거부한다', async () => {
    await owner.query("insert into runner_jobs(project_id,kind,payload,state,epoch,dedup_key) values($1,'repo_check',$2,'queued',1,'조회')",[project,{ repoCheckId:randomUUID(),url:'https://github.com/test/runner' }]);
    const first=(await claim(['repo_check'])).json().job;
    await owner.query("update runner_jobs set lease_until=now()-interval '1 hour' where id=$1",[first.id]);
    const next=(await claim(['repo_check'])).json().job;
    expect(next.id).toBe(first.id);
    expect(next.fence).toBe(first.fence+1);
    expect((await post(`jobs/${first.id}/renew`,{ fence:first.fence })).json()).toMatchObject({ error:{ code:'LEASE_LOST' } });
  });

  test('같은 PC의 boot 변경은 자동 해제하지 않고 저장된 새 boot와 맞는 증거만 받는다', async () => {
    const { job }=await claimed();
    await start(job);
    await post(`jobs/${job.id}/process`,{ fence:job.fence,processGroup:321,cgroup:null });
    await post('host',{ hostId:'host-a',bootId:'boot-new',cpu:'fake',cores:20,memGB:32,swapGB:0,diskFreeGB:100,os:'fake' });
    expect(await hold(job.id)).toMatchObject({ slot_state:'unconfirmed',lock_state:'held' });
    expect((await release(job,{ kind:'boot_changed',bootId:'boot-a',processGroup:321,currentBootId:'거짓 부팅' })).statusCode).toBe(409);
    expect((await release(job,{ kind:'boot_changed',bootId:'boot-a',processGroup:321,currentBootId:'boot-new' })).statusCode).toBe(204);
  });

  test('queued bootstrap 재부팅: start 본문을 재생하지 않고 종료 증거 뒤 만료·reconcile을 보존한다', async () => {
    const { mkdtemp, rm, readFile } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { createApiClient, ApiTransportError } = await import('../../../../agent-runner/src/api/client.ts');
    const { Outbox } = await import('../../../../agent-runner/src/api/outbox.ts');
    const { Secret } = await import('../../../../agent-runner/src/security/secret.ts');
    const { State } = await import('../../../../agent-runner/src/state/state.ts');
    const { QueuedJobs } = await import('../../../../agent-runner/src/jobs/queued.ts');
    const { bootstrapJob } = await import('../../../../agent-runner/test/planning/harness.ts');
    const { createPlanningJob } = await import('../src/project/jobs.ts');
    const { BOOT_STEPS } = await import('../src/project/steps.ts');
    const planningJobId = await createPlanningJob(owner, { projectId: project, kind: 'bootstrap', instruction: '재부팅 시험', stepKeys: BOOT_STEPS });
    await owner.query("insert into runner_jobs(project_id,kind,payload,state,epoch,dedup_key) values($1,'bootstrap',$2,'queued',1,'reboot-bootstrap')", [project, { ...bootstrapJob().payload, planningJobId }]);
    const home = await mkdtemp(join(tmpdir(), 'queued-reboot-db-')), state = await State.open(home);
    await state.update(d => { d.epoch = 1; });
    const operations: string[] = [];
    const api = createApiClient({ baseUrl: 'http://fake.invalid', token: new Secret(bearer), fetch: async (input, init) => {
      const u = new URL(String(input)); operations.push(u.pathname);
      const response = await app.inject({ method: init?.method as 'GET' | 'POST', url: u.pathname + u.search, headers: Object.fromEntries(new Headers(init?.headers)), ...(init?.body && { payload: String(init.body) }) });
      return new Response(response.statusCode === 204 ? null : response.body, { status: response.statusCode, headers: response.headers as Record<string, string> });
    } });
    const identity = { hostId: 'host-a', bootId: 'boot-a' };
    let executed = 0;
    const options = { home, api, outbox: new Outbox(state, api), runnerId: state.snapshot.runnerId, identity: () => identity,
      epoch: () => 1, ready: () => true, kinds: async () => ['bootstrap' as const], execute: async (job: { id: string; fence: number }) => {
        executed++;
        await api('acquireJobSlots', { epoch: 1, params: { id: job.id }, idempotencyKey: randomUUID(), body: { fence: job.fence, hostId: identity.hostId } });
        await api('reportJobProcess', { epoch: 1, params: { id: job.id }, idempotencyKey: randomUUID(), body: { fence: job.fence, processGroup: 321, cgroup: null } });
        throw new ApiTransportError('submitTechProposals');
      } };
    try {
      await expect(new QueuedJobs(options).runNext(1)).rejects.toBeInstanceOf(ApiTransportError);
      const saved = JSON.parse(await readFile(join(home, 'state/queued-jobs/job.json'), 'utf8')) as { job: { id: string; fence: number } };
      expect(executed).toBe(1);
      expect((await owner.query('select state from runner_jobs where id=$1', [saved.job.id])).rows[0]?.state).toBe('started');
      const reboot = await post('host', { ...identity, bootId: 'boot-new', cpu: 'fake', cores: 20, memGB: 32, swapGB: 0, diskFreeGB: 100, os: 'fake' });
      expect(reboot.statusCode, reboot.body).toBe(200);
      identity.bootId = 'boot-new';
      const renewed = operations.filter(path => path.endsWith('/renew')).length;
      const restarted = new QueuedJobs(options); await restarted.runNext(1);
      const released = (await owner.query('select slot_state,closed_at,release_proof from execution_holds where job=$1 and pgid=321', [saved.job.id])).rows[0];
      expect(released).toMatchObject({ slot_state: 'none', closed_at: expect.any(Date), release_proof: 'boot_changed' });
      await owner.query("update runner_jobs set lease_until=clock_timestamp()-interval '10 seconds' where id=$1", [saved.job.id]);
      await watchRunner(pool, 1); await restarted.runNext(1);
      expect((await owner.query('select state,fence from runner_jobs where id=$1', [saved.job.id])).rows[0]).toEqual({ state: 'reconcile', fence: saved.job.fence });
      expect(operations.filter(path => path.endsWith('/renew'))).toHaveLength(renewed);
      expect(executed).toBe(1);
    } finally { await state.close(); await rm(home, { recursive: true, force: true }); }
  });

  test('PC 변경 전 대기한 job도 새 세대 브랜치를 쓰며 옛 보유 해제 전 로컬 재개를 허용한다', async () => {
    const { t,job }=await claimed();
    await start(job);
    const waiting=await task();
    expect((await request(waiting.key)).statusCode).toBe(202);
    await post('host',{ hostId:'host-b',bootId:'boot-b',cpu:'fake',cores:12,memGB:16,swapGB:0,diskFreeGB:100,os:'fake' });
    expect(await hold(job.id)).toMatchObject({ slot_state:'unconfirmed',lock_state:'orphaned' });
    expect((await request(t.key)).statusCode).toBe(202);
    const queued=await claim();
    expect(queued.json().job.payload.branch).toBe(`agent/${waiting.key}-h2`);
    expect((await start(queued.json().job,{ hostId:'host-b',bootId:'boot-b' })).statusCode).toBe(200);
    const resumed=await claim();
    expect(resumed.statusCode,resumed.body).toBe(200);
    expect((await start(resumed.json().job,{ hostId:'host-b',bootId:'boot-b' })).statusCode).toBe(200);
    const state=await app.inject({ url:'/api/runner-state',headers:{ cookie } });
    expect(state.json()).toMatchObject({ externalWrite:{ state:'blocked' } });
  });

  test('독립 감시 worker 진입점이 만료된 실행을 중단하고 종료 신호에 DB 연결을 닫는다', { timeout: 15_000 }, async () => {
    const { job }=await claimed();
    await start(job);
    await owner.query("update runner_jobs set lease_until=now()-interval '1 hour' where id=$1",[job.id]);
    const worker=spawn(process.execPath,['--conditions=awbs-source',new URL('../src/runner/worker.ts',import.meta.url).pathname],{ env:{ ...process.env,DATABASE_URL:appUrl.href },stdio:'pipe' });
    let output='';
    worker.stdout.on('data',chunk=>{output+=String(chunk);});
    worker.stderr.on('data',chunk=>{output+=String(chunk);});
    try {
      // 시계가 몇 초 뒤로 가도 만료되게 두고, 20초 주기 전의 시작 직후 점검을 확인한다.
      await vi.waitFor(async()=>{
        expect(worker.exitCode,output).toBeNull();
        expect((await hold(job.id)).slot_state,output).toBe('unconfirmed');
      },{timeout:5_000});
      const ended=once(worker,'exit');
      worker.kill('SIGTERM');
      expect((await ended)[0]).toBe(0);
    } finally { if(worker.exitCode===null) worker.kill('SIGKILL'); }
  });

  test('resetAt 미보고는 DB와 상태 API에서 null로 남고 보고한 시각은 보존한다', async () => {
    expect((await post('usage',{ agent:'Codex',remainPct:0 })).statusCode).toBe(204);
    expect((await owner.query("select reset_at from agent_usage where agent='Codex' order by created_at desc limit 1")).rows).toEqual([{ reset_at:null }]);
    const state=await app.inject({ url:'/api/runner-state',headers:{ cookie } });
    expect(state.statusCode,state.body).toBe(200);
    expect(state.json().usage).toContainEqual(expect.objectContaining({ agent:'Codex',remainPct:0,resetAt:null }));
    const resetAt='2026-12-01T01:02:03.000Z';
    expect((await post('usage',{ agent:'Codex',remainPct:50,resetAt })).statusCode).toBe(204);
    expect((await owner.query("select reset_at from agent_usage where agent='Codex' order by created_at desc limit 1")).rows).toEqual([{ reset_at:new Date(resetAt) }]);
  });

  test('원래 PC 복귀 A→B→A도 매번 새 세대로 차단하고 대조 뒤 해제한다', async () => {
    const proof={ oldHostStopped:true,oldOutboxDrained:true,oldCallsChecked:true,credentialRevoked:false,oldCredentialStatus:null,newCredentialRegistered:false,
      mainChecked:true,prsChecked:true,branchesChecked:true,statusesChecked:true };
    for(const [hostId,bootId,generation] of [['host-b','boot-b',2],['host-a','boot-a2',3]] as const) {
      const changed=await post('host',{ hostId,bootId,cpu:'fake',cores:20,memGB:32,swapGB:0,diskFreeGB:100,os:'fake' });
      expect(changed.statusCode,changed.body).toBe(200);
      expect(changed.json()).toMatchObject({ hostChanged:true });
      expect((await owner.query('select host_id,generation,state from external_write_authority')).rows).toEqual([{ host_id:hostId,generation,state:'blocked' }]);
      const job=(await owner.query("insert into runner_jobs(project_id,kind,payload,state,epoch,dedup_key) values($1,'integrate',$2,'queued',1,$3) returning id",[project,{ pr:generation,commit:sha },`복귀-${generation}`])).rows[0] as { id:string };
      expect((await claim(['integrate'])).statusCode).toBe(204);
      await expect(inEpoch(pool,1,c=>grantExternalAfterReconcile(c,generation,{ ...proof,statusesChecked:false }))).rejects.toMatchObject({ code:'EXTERNAL_WRITE_BLOCKED' });
      await expect(inEpoch(pool,1,c=>grantExternalAfterReconcile(c,generation-1,proof))).rejects.toMatchObject({ code:'EXTERNAL_WRITE_BLOCKED' });
      await inEpoch(pool,1,c=>grantExternalAfterReconcile(c,generation,proof));
      const claimedJob=await claim(['integrate']);
      expect(claimedJob.statusCode,claimedJob.body).toBe(200);
      expect(claimedJob.json().job.id).toBe(job.id);
      expect((await post(`jobs/${job.id}/start`,{ fence:claimedJob.json().job.fence,hostId,bootId,headSha:sha,installedSubagents:[] })).statusCode).toBe(200);
      expect((await post(`jobs/${job.id}/finish`,{ fence:claimedJob.json().job.fence,status:'done' })).statusCode).toBe(204);
      expect((await post(`jobs/${job.id}/release`,{ fence:claimedJob.json().job.fence,hostId,proof:{ kind:'no_process',bootId },at:now() })).statusCode).toBe(204);
    }
  });

  async function queued(t: { key:string }, dedup: string) {
    return (await owner.query("insert into runner_jobs(project_id,kind,payload,state,epoch,dedup_key) values($1,'attempt',$2,'queued',1,$3) returning id",[project,
      { taskKey:t.key,kind:'dev',agent:'Codex',branch:'agent/test',baseCommit:sha,inputVersion:1,instructions:{},leaderRequested:true },dedup])).rows[0] as { id:string };
  }
  async function limit(value: number) {
    expect((await post('concurrency',{ at:now(),limit:value,running:{ Claude:0,Codex:0 },subagents:0,heavyJobs:0,resources:{ cpuPct:1,memFreeGB:20,swapGB:0 },sessions:[] })).statusCode).toBe(200);
  }
  async function waitForDatabaseLock(blocker: number, event: string) {
    await vi.waitFor(async()=>{
      const blocked=await owner.query("select 1 from pg_stat_activity where datname=current_database() and $1=any(pg_blocking_pids(pid)) and wait_event_type='Lock' and wait_event=$2",[blocker,event]);
      expect(blocked.rowCount,`기대한 DB 잠금 대기가 없습니다: ${event}`).toBeGreaterThan(0);
    },{timeout:10_000});
  }

  test('상한 1에서 자기 예약은 한 번만 세고 설치 중 타 job이 잡은 용량은 start에서 재검사한다', async () => {
    await limit(1);
    const first=await claimed('설치 경합');
    expect((await start(first.job)).statusCode).toBe(200);
    const other=await task('설치 경합');
    const blocked=await queued(other,'타 묶음 잠금');
    await limit(6);
    expect((await claim()).statusCode).toBe(204);
    expect((await owner.query("select detail from runner_job_events where job=$1 and code='CLAIM_REJECTED'",[blocked.id])).rows).toContainEqual({ detail:{ reasons:expect.arrayContaining(['다른 job 또는 낡은 epoch/host의 보유가 남아 있습니다.']) } });
    const installing=await claimed();
    await limit(2);
    const foreign=(await owner.query("insert into runner_jobs(project_id,kind,payload,state,epoch,dedup_key) values($1,'planning','{}','leased',1,'설치 사이 새 예약') returning id",[project])).rows[0] as { id:string };
    await pool.query("insert into execution_holds(project_id,job,epoch,host_id,boot_id,fence,agent,slots,heavy,slot_state,lock_state) values($1,$2,1,'host-a','boot-a',1,'Codex',1,false,'reserved','none')",[project,foreign.id]);
    const denied=await start(installing.job);
    expect(denied.statusCode,denied.body).toBe(409);
    expect(denied.json()).toMatchObject({ error:{ code:'CLAIM_REJECTED',details:{ reasons:expect.arrayContaining(['전체 실행 상한 또는 Runner 한도를 넘습니다.']) } } });
    expect((await owner.query('select id from task_attempts where job=$1',[installing.job.id])).rows).toEqual([]);
    expect(await hold(installing.job.id)).toMatchObject({ slot_state:'reserved',lock_state:'held' });
  });

  test('인계 트랜잭션 동안 claim은 조정 잠금에서 기다리고 커밋 뒤 QA만 받는다', async () => {
    const { t,job }=await claimed('인계 경합');
    const started=await start(job);
    await release(job,{ kind:'no_process',bootId:'boot-a' },true);
    const other=await task('인계 경합');
    await queued(other,'인계 사이 끼어드는 작업');
    const tx=await pool.connect();
    let pending: ReturnType<typeof claim> | undefined;
    let next: string | null;
    try {
      await tx.query('begin');
      await tx.query('select public.lock_epoch(1)');
      await new RunnerRepository(tx).lock();
      const pid=(await tx.query<{ pid:number }>('select pg_backend_pid() as pid')).rows[0];
      await tx.query("update task_attempts set status='completed',ended_at=now() where job=$1",[job.id]);
      await tx.query("update tasks set status='qa' where id=$1",[t.id]);
      await tx.query("insert into ci_runs(project_id,run_key,stage,pipeline_sha,head_sha,ref,task,attempt,trigger,status,job,fence) values($1,'CI-원자성',1,$2,$2,'agent/test',$3,$4,'task','pass',$5,$6)",[project,sha,t.id,started.json().attemptId,job.id,job.fence]);
      next=await handover(tx,job.id,'qa',started.json().attemptId);
      pending=claim();
      await waitForDatabaseLock(required(pid).pid,'advisory');
      expect((await owner.query("select job,lock_state from execution_holds where task=$1",[t.id])).rows).toEqual([{ job:job.id,lock_state:'held' }]);
      await tx.query('commit');
    } finally {
      await tx.query('rollback');
      tx.release();
      if(pending) await pending;
    }
    const result=await required(pending);
    expect(result.statusCode,result.body).toBe(200);
    expect(result.json().job.id).toBe(next);
    expect(await hold(job.id)).toMatchObject({ lock_state:'handed_over',handed_to_job:next });
    expect(await hold(required(next))).toMatchObject({ lock_state:'held',lock_from_job:job.id });
    expect((await start(result.json().job)).statusCode).toBe(200);
    expect((await claim()).statusCode).toBe(204);
  });

  test.each(['task','conflict_group'] as const)('앱 역할의 두 연결이 %s 부분 unique에서 실제로 경합한다', async axis => {
    const group=axis==='task' ? null : '부분 고유키 경합';
    const first=await task(group),second=axis==='task' ? first : await task(group);
    const job1=await queued(first,'고유키-1'),job2=await queued(second,'고유키-2');
    const a=await pool.connect(),b=await pool.connect();
    const insert=(client: typeof a,jobId: string,taskId: string)=>client.query("insert into execution_holds(project_id,job,epoch,host_id,boot_id,fence,task,conflict_group,agent,slots,heavy,slot_state,lock_state) values($1,$2,1,'host-a','boot-a',1,$3,$4,'Codex',1,false,'reserved','held')",[project,jobId,taskId,group]);
    let pending: Promise<unknown> | undefined;
    try {
      await a.query('begin');
      await b.query('begin');
      const roles=await Promise.all([a.query('select current_user as role'),b.query('select current_user as role')]);
      expect(roles.map(r=>r.rows[0].role)).toEqual(['awbs_app','awbs_app']);
      await insert(a,job1.id,first.id);
      const pid=required((await a.query<{ pid:number }>('select pg_backend_pid() as pid')).rows[0]).pid;
      pending=insert(b,job2.id,second.id).then(()=>({ succeeded:true }),error=>({ code:(error as { code:string }).code,constraint:(error as { constraint:string }).constraint }));
      await waitForDatabaseLock(pid,'transactionid');
      await a.query('commit');
      expect(await pending).toEqual({ code:'23505',constraint:axis==='task' ? 'one_task_lock' : 'one_conflict_lock' });
    } finally {
      await a.query('rollback');
      if(pending) await pending;
      await b.query('rollback');
      a.release();b.release();
    }
    expect((await owner.query("select count(*)::int as count from execution_holds where lock_state='held'")).rows).toEqual([{ count:1 }]);
  });
  /* ---- UAT-TASK-10 지정/실제 하위 Agent 태그: 값의 출처는 실제 흐름(설치 지정·관측·사후 보고)뿐이다 ---- */
  const attemptsOf = async (key: string) => {
    const r = await app.inject({ url: `/api/tasks/${key}/attempts`, headers: { cookie } });
    expect(r.statusCode, r.body).toBe(200);
    return r.json<{ items: { id: string; subagents: unknown }[] }>().items;
  };
  const usage = (attemptId: string, body: object, auth = bearer) =>
    app.inject({ method: 'POST', url: `/api/runner/attempts/${attemptId}/subagent-usage`, headers: { ...headers(), authorization: `Bearer ${auth}` }, payload: body });
  async function designatedStart(keys: { key: string; version: number }[]) {
    await owner.query("update app_settings set workflow=coalesce(workflow,'{}'::jsonb) || '{\"subagentsEnabled\":true}'::jsonb where singleton");
    const { t, job } = await claimed();
    const defs: { id: string; key: string; version: number; hash: string }[] = [];
    for (const k of keys) {
      const hash = createHash('sha256').update(`${k.key}:${String(k.version)}:${t.key}`).digest('hex');
      const def = (await owner.query("insert into subagent_defs(def_key,version,agent,role,tools,sandbox,text,hash,allowed) values($1,$2,'Codex','dev','{}','read-only','지침',$3,true) on conflict (def_key,version) do update set hash=excluded.hash returning id",
        [k.key, k.version, hash])).rows[0] as { id: string };
      await owner.query("insert into task_subagents(project_id,task,role,subagent_id,basis) values($1,$2,'dev',$3,'시험')", [project, t.id, def.id]);
      defs.push({ id: def.id, key: k.key, version: k.version, hash });
    }
    const s = await start(job, { installedSubagents: defs.map(d => ({ id: d.id, version: d.version, hash: d.hash })) });
    expect(s.statusCode, s.body).toBe(200);
    return { t, job, defs, attemptId: s.json<{ attemptId: string }>().attemptId };
  }

  test('UAT-TASK-10 지정: 시작 때 설치한 지정 정의와 그때 버전이 시도 응답에 나오고, 나중에 Task 지정이 바뀌어도 그대로다', async () => {
    const { t, defs, attemptId } = await designatedStart([{ key: 'tag-qa', version: 1 }, { key: 'tag-db', version: 2 }]);
    const [a] = await attemptsOf(t.key);
    expect(a?.id).toBe(attemptId);
    expect(a?.subagents).toEqual({ designated: [{ id: 'tag-db', version: 2 }, { id: 'tag-qa', version: 1 }], used: null, observed: null });
    // Task의 지정을 바꿔도(재판단) 이미 시작한 시도의 지정 기록은 바뀌지 않는다 — 출처는 attempt_subagents다.
    await owner.query('delete from task_subagents where task=$1 and subagent_id=$2', [t.id, defs[0]?.id]);
    expect((await attemptsOf(t.key))[0]?.subagents).toMatchObject({ designated: [{ id: 'tag-db', version: 2 }, { id: 'tag-qa', version: 1 }] });
  });

  test('UAT-TASK-10 실제(실행 중): 마지막 출력 관측 수와 상태가 나온다', async () => {
    const { t, attemptId } = await designatedStart([{ key: 'tag-obs', version: 1 }]);
    const report = { at: now(), limit: 4, running: { Claude: 0, Codex: 1 }, subagents: 2, heavyJobs: 0, resources: { cpuPct: 10, memFreeGB: 20, swapGB: 0 }, sessions: [{ attemptId, observed: 2, reserved: 2, state: 'ok' }] };
    expect((await post('concurrency', report)).statusCode).toBe(200);
    expect((await attemptsOf(t.key))[0]?.subagents).toMatchObject({ observed: { count: 2, state: 'ok' } });
    expect((await post('concurrency', { ...report, at: now(), subagents: 1, sessions: [{ attemptId, observed: 1, reserved: 1, state: 'unconfirmed' }] })).statusCode).toBe(200);
    expect((await attemptsOf(t.key))[0]?.subagents).toMatchObject({ observed: { count: 1, state: 'unconfirmed' } });
  });

  test('UAT-TASK-10 실제(사후 보고): 이름·버전·횟수를 저장하고 지정 행의 사용 여부를 적으며, 다시 보내면 합친다', async () => {
    const { t, job, defs, attemptId } = await designatedStart([{ key: 'tag-used', version: 2 }, { key: 'tag-unused', version: 1 }]);
    const [used, unused] = defs;
    if (!used || !unused) throw new Error('fixture');
    const other = await issueRunnerToken(pool, 'runner-usage-other', 'fake');
    expect((await usage(attemptId, { fence: job.fence + 1, confirm: 'partial', items: [] })).json()).toMatchObject({ error: { code: 'LEASE_LOST' } });
    expect((await usage(attemptId, { fence: job.fence, confirm: 'partial', items: [] }, other)).json()).toMatchObject({ error: { code: 'LEASE_LOST' } });
    expect((await usage(randomUUID(), { fence: job.fence, confirm: 'partial', items: [] })).statusCode).toBe(404);
    // 설치 기록과 다른 버전·hash, 정의 밖 이름에 붙인 버전은 받지 않는다(지어낸 값 차단).
    expect((await usage(attemptId, { fence: job.fence, confirm: 'partial', items: [{ id: used.id, version: 9, hash: null }] })).json()).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
    expect((await usage(attemptId, { fence: job.fence, confirm: 'partial', items: [{ id: 'Explore', version: 1, hash: null }] })).json()).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
    expect((await owner.query('select count(*)::int n from attempt_subagent_usage')).rows).toEqual([{ n: 0 }]);

    const first = await usage(attemptId, { fence: job.fence, confirm: 'partial', items: [{ id: used.id, version: 2, hash: used.hash, count: 2 }, { id: 'Explore', version: null, hash: null }] });
    expect(first.statusCode, first.body).toBe(204);
    expect((await attemptsOf(t.key))[0]?.subagents).toMatchObject({ used: { confirm: 'partial', items: [{ id: 'tag-used', version: 2, count: 2 }, { id: 'Explore', version: null, count: 1 }] } });
    const rows = async () => (await owner.query('select d.def_key,s.observed_used,s.confirm from attempt_subagents s join subagent_defs d on d.id=s.subagent where s.attempt=$1 order by d.def_key', [attemptId])).rows;
    // 일부 관측에 없던 지정은 「모름」(null)이다. 안 썼다고 적지 않는다.
    expect(await rows()).toEqual([{ def_key: 'tag-unused', observed_used: null, confirm: 'partial' }, { def_key: 'tag-used', observed_used: true, confirm: 'partial' }]);

    // 시도·job이 끝난 뒤에도 그 job의 마지막 fence면 받는다(세션 종료 뒤 사후 확정).
    await owner.query("update runner_jobs set state='done',lease_until=now()-interval '1 hour' where id=$1", [job.id]);
    const second = await usage(attemptId, { fence: job.fence, confirm: 'confirmed', items: [{ id: 'tag-used', version: null, hash: null, count: 1 }] });
    expect(second.statusCode, second.body).toBe(204);
    // 확인 보고의 이름은 확인 횟수(1)로 바뀐다. Explore는 일부 관측에서만 봤으므로 목록 전체는 여전히 partial이다(리뷰 Codex 3).
    expect((await attemptsOf(t.key))[0]?.subagents).toMatchObject({ used: { confirm: 'partial', items: [{ id: 'tag-used', version: 2, count: 1 }, { id: 'Explore', version: null, count: 1 }] } });
    expect(await rows()).toEqual([{ def_key: 'tag-unused', observed_used: false, confirm: 'confirmed' }, { def_key: 'tag-used', observed_used: true, confirm: 'confirmed' }]);
    // 확정된 뒤 일부 관측 보고가 와도 confirmed는 되돌아가지 않는다.
    expect((await usage(attemptId, { fence: job.fence, confirm: 'partial', items: [] })).statusCode).toBe(204);
    expect(await rows()).toEqual([{ def_key: 'tag-unused', observed_used: false, confirm: 'confirmed' }, { def_key: 'tag-used', observed_used: true, confirm: 'confirmed' }]);
  });

  test('UAT-TASK-10 호환: 지정이 없는 시도에 옛 Runner의 빈 보고(count 없음)가 와도 동작하고, 보여 줄 값이 없으면 null이다', async () => {
    const { t, job } = await claimed();
    const s = await start(job);
    const attemptId = s.json<{ attemptId: string }>().attemptId;
    expect((await usage(attemptId, { fence: job.fence, confirm: 'partial', items: [] })).statusCode).toBe(204);
    expect((await attemptsOf(t.key))[0]?.subagents).toEqual({ designated: [], used: null, observed: null });
    expect((await usage(attemptId, { fence: job.fence, confirm: 'partial', items: [{ id: 'Explore', version: null, hash: null }] })).statusCode).toBe(204);
    expect((await attemptsOf(t.key))[0]?.subagents).toEqual({ designated: [], used: { confirm: 'partial', items: [{ id: 'Explore', version: null, count: 1 }] }, observed: null });
  });
  /* ---- M8-04 끝 관측(2026-11-30 운영 버그): 보고 주기보다 짧은 시도에도 시도마다 관측 1건 ---- */
  const final = (attemptId: string, body: object, auth = bearer) =>
    app.inject({ method: 'POST', url: `/api/runner/attempts/${attemptId}/observation`, headers: { ...headers(), authorization: `Bearer ${auth}` }, payload: body });
  const observationRows = async (attemptId: string) => (await owner.query('select observed,reserved,state,process_state,grade,cli from attempt_observations where attempt=$1 order by record_no', [attemptId])).rows;

  test('M8-04 끝 관측: 주기 보고 없이 끝난 시도도 끝 관측을 받아 1행을 남기고, 시도 응답에 나온다', async () => {
    const { t, job } = await claimed();
    const attemptId = (await start(job)).json<{ attemptId: string }>().attemptId;
    const a = (await owner.query('select model_id,effort from task_attempts where id=$1', [attemptId])).rows[0] as { model_id: string; effort: string };
    // 실행 실패로 시도가 먼저 닫혀도(주기 보고 0회) 끝 관측은 받는다. 그 job의 마지막 fence면 된다.
    expect((await post(`attempts/${attemptId}/status`, { fence: job.fence, status: 'failed', model: a.model_id, effort: a.effort, at: now() })).statusCode).toBe(204);
    await owner.query("update runner_jobs set state='failed',lease_until=now()-interval '1 hour' where id=$1", [job.id]);
    const slotsBefore = (await hold(job.id))?.slots;
    expect(await observationRows(attemptId)).toEqual([]);
    const r = await final(attemptId, { fence: job.fence, observed: 0, state: 'ok', at: now() });
    expect(r.statusCode, r.body).toBe(204);
    expect(await observationRows(attemptId)).toEqual([{ observed: 0, reserved: 0, state: 'ok', process_state: { ended: true }, grade: 'unver', cli: 'Codex' }]);
    expect((await attemptsOf(t.key))[0]?.subagents).toMatchObject({ observed: { count: 0, state: 'ok' } });
    // 실행 보유는 바꾸지 않는다(슬롯 반환은 프로세스 그룹 종료 증거로만).
    expect((await hold(job.id))?.slots).toBe(slotsBefore);
  });

  test('M8-04 끝 관측: 시도마다 1건이다(같은 값 재전송은 그대로, 다른 값은 409), 낡은 fence·다른 Runner·없는 시도는 거부', async () => {
    const { job } = await claimed();
    const attemptId = (await start(job)).json<{ attemptId: string }>().attemptId;
    const other = await issueRunnerToken(pool, 'runner-final-other', 'fake');
    expect((await final(attemptId, { fence: job.fence + 1, observed: 0, state: 'ok', at: now() })).json()).toMatchObject({ error: { code: 'LEASE_LOST' } });
    expect((await final(attemptId, { fence: job.fence, observed: 0, state: 'ok', at: now() }, other)).json()).toMatchObject({ error: { code: 'LEASE_LOST' } });
    expect((await final(randomUUID(), { fence: job.fence, observed: 0, state: 'ok', at: now() })).statusCode).toBe(404);
    expect((await final(attemptId, { fence: job.fence, observed: -1, state: 'ok', at: now() })).statusCode).toBe(400);
    expect((await final(attemptId, { fence: job.fence, observed: 0, state: 'gone', at: now() })).statusCode).toBe(400);
    expect(await observationRows(attemptId)).toEqual([]);
    expect((await final(attemptId, { fence: job.fence, observed: 1, state: 'ok', at: now() })).statusCode).toBe(204);
    expect((await final(attemptId, { fence: job.fence, observed: 1, state: 'ok', at: now() })).statusCode).toBe(204);
    expect((await final(attemptId, { fence: job.fence, observed: 2, state: 'ok', at: now() })).json()).toMatchObject({ error: { code: 'INVALID_TRANSITION' } });
    expect((await final(attemptId, { fence: job.fence, observed: 1, state: 'unconfirmed', at: now() })).json()).toMatchObject({ error: { code: 'INVALID_TRANSITION' } });
    expect((await observationRows(attemptId)).map(r => r.observed)).toEqual([1]);
  });

  // Codex 리뷰 1(PR #49): Runner ID·fence만 보면 PC가 바뀐 뒤 새 호스트가 옛 호스트 시도의 끝 관측을 확정할 수 있었다.
  test('M8-04 끝 관측: PC가 바뀌면 옛 호스트 시도의 끝 관측은 409이고 저장하지 않는다', async () => {
    const { job } = await claimed();
    const attemptId = (await start(job)).json<{ attemptId: string }>().attemptId;
    const changed = await post('host', { hostId: 'host-b', bootId: 'boot-b', cpu: 'fake', cores: 12, memGB: 16, swapGB: 0, diskFreeGB: 100, os: 'fake' });
    expect(changed.json()).toMatchObject({ hostChanged: true });
    expect((await owner.query('select status from task_attempts where id=$1', [attemptId])).rows).toEqual([{ status: 'interrupted' }]);
    expect((await final(attemptId, { fence: job.fence, observed: 123, state: 'ok', at: now() })).json()).toMatchObject({ error: { code: 'INVALID_TRANSITION' } });
    expect(await observationRows(attemptId)).toEqual([]);
  });

  test('M8-04 끝 관측: 같은 PC가 재시작한 뒤 도착한 옛 시도의 끝 관측은 받는다(대기함이 재시작을 넘어 보냄)', async () => {
    const { job } = await claimed();
    const attemptId = (await start(job)).json<{ attemptId: string }>().attemptId;
    expect((await post('host', { hostId: 'host-a', bootId: 'boot-restarted', cpu: 'fake', cores: 20, memGB: 32, swapGB: 0, diskFreeGB: 100, os: 'fake' })).json()).toMatchObject({ hostChanged: false });
    expect((await owner.query('select status from task_attempts where id=$1', [attemptId])).rows).toEqual([{ status: 'interrupted' }]);
    const r = await final(attemptId, { fence: job.fence, observed: 0, state: 'unconfirmed', at: now() });
    expect(r.statusCode, r.body).toBe(204);
    expect((await observationRows(attemptId)).map(o => [o.observed, o.state])).toEqual([[0, 'unconfirmed']]);
  });

  test('M8-04 끝 관측: 앞 관측이 끊김이면 끝 관측도 끊김이고, 끝 관측 뒤 늦게 온 주기 보고는 저장하지 않는다', async () => {
    const { t, job } = await claimed();
    const attemptId = (await start(job)).json<{ attemptId: string }>().attemptId;
    const report = { at: now(), limit: 4, running: { Claude: 0, Codex: 1 }, subagents: 0, heavyJobs: 0, resources: { cpuPct: 10, memFreeGB: 20, swapGB: 0 }, sessions: [{ attemptId, observed: 0, reserved: 1, state: 'unconfirmed' }] };
    expect((await post('concurrency', report)).statusCode).toBe(200);
    expect((await final(attemptId, { fence: job.fence, observed: 0, state: 'ok', at: now() })).statusCode).toBe(204);
    // 시도는 아직 running이다. 끝 관측보다 먼저 만든 주기 보고가 늦게 와도 「마지막 관측」을 덮지 않는다(200, 행 없음).
    const late = await post('concurrency', { ...report, at: now(), sessions: [{ attemptId, observed: 3, reserved: 3, state: 'ok' }] });
    expect(late.statusCode, late.body).toBe(200);
    expect((await observationRows(attemptId)).map(r => [r.observed, r.state, r.process_state])).toEqual([[0, 'unconfirmed', {}], [0, 'unconfirmed', { ended: true }]]);
    expect((await attemptsOf(t.key))[0]?.subagents).toMatchObject({ observed: { count: 0, state: 'unconfirmed' } });
  });

  /* ---- 리뷰 Codex(review-codex.md) 재현: 확인 수준·화면 갱신·입력 경계 ---- */
  test('리뷰 Codex 1: 일부 관측 사용은 하위 Agent 재작업률 통계에 넣지 않고, 확인된 사용만 센다', async () => {
    const { t, job, defs, attemptId } = await designatedStart([{ key: 'tag-stat', version: 1 }]);
    const def = defs[0];
    if (!def) throw new Error('fixture');
    expect((await usage(attemptId, { fence: job.fence, confirm: 'partial', items: [{ id: def.id, version: 1, hash: def.hash }] })).statusCode).toBe(204);
    await owner.query("update task_attempts set status='completed',ended_at=now() where id=$1", [attemptId]);
    const qa = await attemptFor(owner, project, t.id, { kind: 'qa', no: 2, status: 'completed', agent: 'Codex' });
    await owner.query("insert into verifications(project_id,attempt,result,head_sha,spec_revision,cmd,expected,actual) values($1,$2,'FAIL',$3,1,'test','통과','실패')", [project, qa, sha]);
    const stat = async () => {
      const r = await app.inject({ url: '/api/settings/agent-usage', headers: { cookie } });
      expect(r.statusCode, r.body).toBe(200);
      return r.json<{ subagents: { defKey: string; decisions: number; failures: number; reworkRate: number | null }[] }>().subagents.find(d => d.defKey === 'tag-stat');
    };
    expect(await stat()).toMatchObject({ decisions: 0, failures: 0, reworkRate: null });
    // 사용 여부 자체는 사실대로 남는다(일부 관측으로 본 사용).
    expect((await owner.query('select observed_used,confirm from attempt_subagents where attempt=$1', [attemptId])).rows).toEqual([{ observed_used: true, confirm: 'partial' }]);
    expect((await usage(attemptId, { fence: job.fence, confirm: 'confirmed', items: [{ id: 'tag-stat', version: null, hash: null }] })).statusCode).toBe(204);
    expect(await stat()).toMatchObject({ decisions: 1, failures: 1, reworkRate: 1 });
  });

  test('리뷰 Codex 2: 사용 보고와 관측 변화는 시도 변경 알림을 같은 커밋에 남긴다(같은 관측의 반복은 알리지 않음)', async () => {
    const { t, job, attemptId } = await designatedStart([{ key: 'tag-notify', version: 1 }]);
    const events = async () => (await owner.query<{ ref: { taskKey: string; attemptId: string } }>("select ref from change_events where topic='attempt' and ref->>'attemptId'=$1 order by seq", [attemptId])).rows.map(r => r.ref);
    const before = (await events()).length;
    const report = { at: now(), limit: 4, running: { Claude: 0, Codex: 1 }, subagents: 2, heavyJobs: 0, resources: { cpuPct: 10, memFreeGB: 20, swapGB: 0 }, sessions: [{ attemptId, observed: 2, reserved: 2, state: 'ok' }] };
    expect((await post('concurrency', report)).statusCode).toBe(200);
    expect(await events()).toHaveLength(before + 1);
    expect((await post('concurrency', { ...report, at: now() })).statusCode).toBe(200);
    expect(await events()).toHaveLength(before + 1);
    expect((await post('concurrency', { ...report, at: now(), sessions: [{ attemptId, observed: 1, reserved: 1, state: 'ok' }] })).statusCode).toBe(200);
    expect(await events()).toHaveLength(before + 2);
    expect((await usage(attemptId, { fence: job.fence, confirm: 'partial', items: [{ id: 'Explore', version: null, hash: null }] })).statusCode).toBe(204);
    const all = await events();
    expect(all).toHaveLength(before + 3);
    expect(all.at(-1)).toEqual({ taskKey: t.key, attemptId });
    // 거절된 보고(검증 실패)는 알림을 남기지 않는다.
    expect((await usage(attemptId, { fence: job.fence, confirm: 'partial', items: [{ id: 'Explore', version: 3, hash: null }] })).statusCode).toBe(400);
    expect(await events()).toHaveLength(before + 3);
  });

  test('리뷰 Codex 3: 일부 관측에서만 본 이름은 확인 보고가 와도 confirmed로 올라가지 않는다(순서 무관)', async () => {
    const subOf = async (key: string) => (await attemptsOf(key))[0]?.subagents;
    const a = await designatedStart([]);
    expect((await usage(a.attemptId, { fence: a.job.fence, confirm: 'partial', items: [{ id: 'Explore', version: null, hash: null }, { id: 'Plan', version: null, hash: null, count: 3 }] })).statusCode).toBe(204);
    expect((await usage(a.attemptId, { fence: a.job.fence, confirm: 'confirmed', items: [{ id: 'Plan', version: null, hash: null }] })).statusCode).toBe(204);
    expect(await subOf(a.t.key)).toMatchObject({ used: { confirm: 'partial', items: [{ id: 'Explore', count: 1 }, { id: 'Plan', count: 1 }] } });
    expect((await owner.query('select name,confirm,uses from attempt_subagent_usage where attempt=$1 order by name', [a.attemptId])).rows)
      .toEqual([{ name: 'Explore', confirm: 'partial', uses: 1 }, { name: 'Plan', confirm: 'confirmed', uses: 1 }]);
    // 확인 뒤 새 이름이 일부 관측으로 오면 목록은 partial로 내려가고, 확인된 이름의 횟수는 바뀌지 않는다.
    await owner.query("update runner_jobs set state='done' where id=$1", [a.job.id]);
    const b = await designatedStart([]);
    expect((await usage(b.attemptId, { fence: b.job.fence, confirm: 'confirmed', items: [{ id: 'Plan', version: null, hash: null }] })).statusCode).toBe(204);
    expect(await subOf(b.t.key)).toMatchObject({ used: { confirm: 'confirmed', items: [{ id: 'Plan', count: 1 }] } });
    expect((await usage(b.attemptId, { fence: b.job.fence, confirm: 'partial', items: [{ id: 'Plan', version: null, hash: null, count: 5 }, { id: 'Explore', version: null, hash: null }] })).statusCode).toBe(204);
    expect(await subOf(b.t.key)).toMatchObject({ used: { confirm: 'partial', items: [{ id: 'Explore', count: 1 }, { id: 'Plan', count: 1 }] } });
  });

  test('리뷰 Codex 4: 공백만인 이름·NUL이 든 이름은 500이 아니라 400이고 아무것도 저장하지 않는다', async () => {
    const { job, attemptId } = await designatedStart([]);
    for (const id of ['   ', '\t', 'a\u0000b']) {
      const r = await usage(attemptId, { fence: job.fence, confirm: 'partial', items: [{ id: 'Explore', version: null, hash: null }, { id, version: null, hash: null }] });
      expect(r.statusCode, `${JSON.stringify(id)} ${r.body}`).toBe(400);
      expect(r.json()).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
    }
    expect((await owner.query('select count(*)::int n from attempt_subagent_usage where attempt=$1', [attemptId])).rows).toEqual([{ n: 0 }]);
    expect((await usage(attemptId, { fence: job.fence, confirm: 'partial', items: [{ id: ' Explore ', version: null, hash: null }] })).statusCode).toBe(204);
  });
});
