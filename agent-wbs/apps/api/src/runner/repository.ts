import { repeatFailure } from '../notify/events.ts';
import { deferChange } from '../changes/events.ts';
import type { PoolClient, schema, ExecPolicyRow } from '@awbs/db';
import { attemptKey, placeModel, modelRanks, taskBranch, type ModelSettings, type Agent, type AttemptKind } from '@awbs/shared';
import assert from 'node:assert/strict';
import { syncPlanningJob } from '../project/jobs.ts';
import { USAGE_RESET_MARGIN_SECONDS, USAGE_UNTIL } from './usage.ts';
import { PlatformError } from '../platform/errors.ts';
import { DEFAULT_SUBAGENTS_ENABLED } from '../policy/subagents-enabled.ts';

export function required<T>(value: T | null | undefined): T { assert(value !== null && value !== undefined); return value; }

type PgRow<T> = { [K in keyof T]: K extends `${string}_at` | 'lease_until' | 'effective_from' ? Date | Extract<T[K], null> : T[K] };
export type Job = PgRow<typeof schema.runnerJobs.$inferSelect> & { payload: Record<string, unknown> };
export type Hold = PgRow<typeof schema.executionHolds.$inferSelect>;
export type Task = PgRow<typeof schema.tasks.$inferSelect>;
export type Attempt = PgRow<typeof schema.taskAttempts.$inferSelect> & { verification_result: 'PASS' | 'FAIL' | 'BLOCKED' | null; automatic_cause: string | null; verification_disposition: 'current' | 'stale' };

/** 같은 트랜잭션의 잠금 순서: epoch → Runner 조정 잠금 → Task/job/보유. */
export class RunnerRepository {
  readonly client: PoolClient;
  constructor(client: PoolClient) { this.client = client; }
  async lock() { await this.client.query("select pg_advisory_xact_lock(hashtextextended('runner-dispatch',0))"); }
  async now() { return required((await this.client.query<{ at: Date }>('select clock_timestamp() as at')).rows[0]).at; }
  async host() { return (await this.client.query<typeof schema.runnerHosts.$inferSelect>('select * from runner_hosts order by record_no desc limit 1')).rows[0]; }
  async hostBoot(host: string) { return (await this.client.query<{ boot_id: string }>('select boot_id from runner_hosts where host_id=$1 order by record_no desc limit 1', [host])).rows[0]?.boot_id; }
  async authority() { return (await this.client.query<typeof schema.externalWriteAuthority.$inferSelect>('select * from external_write_authority where singleton for update')).rows[0]; }
  async cleanup() { return Boolean((await this.client.query("select 1 from system_state where cleanup_status='pending' union all select 1 from runner_commands where status<>'done' limit 1")).rowCount); }
  async task(key: string) { return (await this.client.query<Task>('select * from tasks where task_key=$1 and deleted_at is null for update', [key])).rows[0]; }
  async taskById(id: string) { return (await this.client.query<Task>('select * from tasks where id=$1 and deleted_at is null for update', [id])).rows[0]; }
  async versionMatches(id: string, version: string, table: 'tasks' | 'task_attempts' = 'tasks') {
    return Boolean((await this.client.query(`select 1 from ${table} where id=$1 and updated_at=$2::timestamptz`, [id, version])).rowCount);
  }
  async job(id: string) { return (await this.client.query<Job>('select * from runner_jobs where id::text=$1 for update', [id])).rows[0]; }
  async candidates(kinds: readonly string[], epoch: number) {
    return (await this.client.query<Job>(`select * from runner_jobs where epoch=$1 and kind=any($2::job_kind[]) and
      (resource_retry_at is null or resource_retry_at<=clock_timestamp()) and
      (state='queued' or kind='repo_check' and state in ('leased','started') and lease_until<=clock_timestamp())
      order by record_no for update skip locked`, [epoch, kinds])).rows;
  }
  async holds() { return (await this.client.query<Hold>('select * from execution_holds where closed_at is null for update')).rows; }
  async ownedHolds(principal: string, epoch: number) {
    return (await this.client.query<Hold & { lease_owner: string; lease_until: Date | null }>(`select h.*,j.lease_owner,j.lease_until
      from execution_holds h join runner_jobs j on j.id=h.job
      where h.closed_at is null and h.epoch=$2 and j.epoch=$2 and j.lease_owner=$1 order by h.created_at,h.id`, [principal, epoch])).rows;
  }
  async hold(job: string) { return (await this.client.query<Hold>('select * from execution_holds where job=$1 order by (closed_at is null) desc,fence desc nulls last,created_at desc,id desc limit 1 for update', [job])).rows[0]; }
  async history(task: string) {
    return (await this.client.query<Attempt>(`select a.*,v.result as verification_result,j.payload->>'automaticCause' as automatic_cause,
      case when exists(select 1 from verification_invalidations i where i.verification=v.id) then 'stale' else 'current' end verification_disposition
      from task_attempts a join runner_jobs j on j.id=a.job left join verifications v on v.attempt=a.id where a.task=$1 order by a.attempt_no`, [task])).rows;
  }
  async attempt(id: string) { return (await this.client.query<Attempt>('select * from task_attempts where id::text=$1 for update', [id])).rows[0]; }
  async grades(task: string) { return (await this.client.query<typeof schema.taskGrades.$inferSelect>('select * from task_grades where task=$1', [task])).rows; }
  async models(agent: string) { return (await this.client.query<typeof schema.agentModels.$inferSelect>('select * from agent_models where agent=$1 order by rank,model_id', [agent])).rows; }
  async policy() { return required((await this.client.query<ExecPolicyRow>('select * from exec_policy where singleton')).rows[0]); }
  async settings() { return (await this.client.query<typeof schema.concurrencySettings.$inferSelect>('select * from concurrency_settings where singleton')).rows[0]; }
  async appSettings() { return required((await this.client.query<typeof schema.appSettings.$inferSelect>('select * from app_settings where singleton')).rows[0]); }
  /**
   * 가장 최근 사용량 보고. `expired`는 그 보고의 리셋 시각(+5초 여유)이 이미 지났다는 뜻이다.
   * 리셋 시각이 없는 0% 보고는 보고 뒤 60분이 지나면 만료다(runner/usage.ts 사용량 소진 대기). 리셋 시각이 없는 0% 초과 보고는 만료가 없다.
   * 최신 행을 먼저 고른 뒤 만료를 본다. 왜: 만료된 최신 보고를 건너뛰면 더 오래된 보고로 되돌아간다(Codex 교차 리뷰 1).
   */
  async usage(agent: string) {
    return (await this.client.query<{ remain_pct: string; expired: boolean }>(
      `select remain_pct,coalesce(case when reset_at is not null then reset_at+make_interval(secs=>$2)<=now() when remain_pct<=0 then ${USAGE_UNTIL}<=now() end,false) expired
       from agent_usage u where agent=$1 order by record_no desc limit 1`, [agent, USAGE_RESET_MARGIN_SECONDS])).rows[0];
  }
  async readiness() { return (await this.client.query<typeof schema.runnerReadiness.$inferSelect>('select * from runner_readiness')).rows; }
  async concurrency() { return (await this.client.query<PgRow<typeof schema.runnerConcurrencyLog.$inferSelect>>('select * from runner_concurrency_log where host_id=(select host_id from runner_hosts order by record_no desc limit 1) order by record_no desc limit 1')).rows[0]; }
  async swapSamples(stream: string, since: number) {
    // shortcut: 한 창은 최대 512개 관측으로 제한한다. 1분보다 훨씬 잦은 보고가 필요해지면 보관 방식을 바꾼다.
    const rows = (await this.client.query<{ resources: { swapGB: number; observation: { sequence: number; elapsedMs: number } } }>(`select resources from
      (select record_no,host_id,resources from runner_concurrency_log order by record_no desc limit 512) recent
      where host_id=(select host_id from runner_hosts order by record_no desc limit 1)
        and resources->'observation'->>'streamId'=$1 and (resources->'observation'->>'elapsedMs')::double precision >= $2
      order by record_no desc`, [stream, since])).rows.reverse();
    return [...new Map(rows.map(r => [r.resources.observation.sequence, { ...r.resources.observation, swapGB: r.resources.swapGB }])).values()];
  }
  async knownSwapStream(stream: string) { return Boolean((await this.client.query("select 1 from runner_concurrency_log where host_id=(select host_id from runner_hosts order by record_no desc limit 1) and resources->'observation'->>'streamId'=$1 limit 1", [stream])).rowCount); }
  async observations() { return (await this.client.query<typeof schema.cliObservationGrades.$inferSelect>('select * from cli_observation_grades')).rows; }
  async latestObservation(attempt: string) { return (await this.client.query<typeof schema.attemptObservations.$inferSelect>('select * from attempt_observations where attempt=$1 order by record_no desc limit 1', [attempt])).rows[0]; }
  /** 끝 관측(process_state.ended=true). 시도마다 최대 1건이다(reportAttemptObservation). */
  async finalObservation(attempt: string) { return (await this.client.query<typeof schema.attemptObservations.$inferSelect>(`select * from attempt_observations where attempt=$1 and process_state @> '{"ended":true}' order by record_no limit 1`, [attempt])).rows[0]; }
  async dependencies(task: string) {
    return (await this.client.query<{ dep_type: 'FS' | 'SS'; status: Task['status'] }>('select d.dep_type,t.status from task_dependencies d join tasks t on t.id=d.pred where d.succ=$1', [task])).rows;
  }
  async taskCheck(task: Task, head?: string) {
    const check = (await this.client.query<{ passed: boolean }>(`select c.status='pass' and c.spec_revision=s.revision
      and c.input_version is not distinct from coalesce(t.src_input_version,(select id from input_versions where project_id=t.project_id order by v desc limit 1)) passed
      from ci_runs c join task_specs s on s.task=c.task join tasks t on t.id=c.task
      where c.task=$1 and c.stage=1 and c.head_sha=$2 order by c.run_no desc limit 1`, [task.id, head ?? null])).rows[0];
    return Boolean(check?.passed);
  }
  /**
   * 끝난 Task(done·cancelled)의 브랜치 중 그 Task에 열린 실행 보유가 없는 것. 최근 것부터 500개.
   * 브랜치는 시도 기록(task_attempts.branch)과, 시도가 생기기 전에 Runner가 받은 attempt job(runner_jobs.payload.branch) 둘 다에서 모은다.
   * 왜 job도 보나: 취소는 시작 전 Task만 되는데, Runner는 start 전에 작업 폴더를 준비한다. 시작 전 실패로 끝난 job의 폴더도 지워야 한다.
   * Runner가 그 브랜치의 작업 폴더를 정리한다(collect-prepare). 보유가 열려 있으면 아직 정리 대상이 아니다.
   */
  async closedBranches() {
    return (await this.client.query<{ branch: string }>(`select branch from (
        select t.id task,a.branch,coalesce(a.ended_at,a.started_at) at from task_attempts a join tasks t on t.id=a.task
          where t.status in ('done','cancelled') and a.branch is not null
        union all
        select t.id,j.payload->>'branch',j.updated_at from runner_jobs j join tasks t on t.project_id=j.project_id and t.task_key=j.payload->>'taskKey'
          where j.kind='attempt' and t.status in ('done','cancelled') and j.payload ? 'branch') x
      where not exists(select 1 from execution_holds h where h.task=x.task and h.closed_at is null)
      group by branch order by max(at) desc, branch limit 500`)).rows.map(r => r.branch);
  }
  async spec(task: string) { return (await this.client.query<{ revision: number; overview: object; spec: object; ac: unknown[] }>('select revision,overview,spec,ac from task_specs where task=$1', [task])).rows[0]; }
  async input(project: string, id: string | null = null) { return (await this.client.query<{ id: string; v: number; commit_sha: string }>('select id,v,commit_sha from input_versions where project_id=$1 and ($2::uuid is null or id=$2) order by v desc limit 1', [project,id])).rows[0]; }
  async subagents(task: string, role: string) {
    return (await this.client.query<typeof schema.subagentDefs.$inferSelect>(`select d.* from task_subagents s join subagent_defs d on d.id=s.subagent_id where s.task=$1 and s.role=$2
      and coalesce((select (workflow->>'subagentsEnabled')::boolean from app_settings where singleton),$3)`, [task, role, DEFAULT_SUBAGENTS_ENABLED])).rows;
  }
  async event(job: Job, kind: string, code: string | null = null, detail: object = {}) {
    await this.client.query('insert into runner_job_events(project_id,job,kind,code,detail) values($1,$2,$3,$4,$5)', [job.project_id, job.id, kind, code, detail]);
  }
  async historyEvent(task: Task, event: string, detail: object) {
    await this.client.query("insert into task_history(project_id,task,kind,actor,text,ref) values($1,$2,$3,'runner',$3,$4)", [task.project_id, task.id, event, detail]);
  }
  async enqueue(project: string | null, epoch: number, kind: string, payload: object, dedup: string, generation: number | null = null) {
    const id = (await this.client.query<{ id: string }>(`insert into runner_jobs(project_id,epoch,kind,payload,dedup_key,state,generation) values($1,$2,$3,$4,$5,'queued',$6)
      on conflict(dedup_key) do nothing returning id`, [project, epoch, kind, payload, dedup, generation])).rows[0]?.id;
    if (id && ['bootstrap', 'input_diff'].includes(kind)) await syncPlanningJob(this.client, id, 'queued');
    return id;
  }
  async openJob(taskKey: string) { return (await this.client.query<Job>("select * from runner_jobs where kind='attempt' and payload->>'taskKey'=$1 and state in ('queued','leased','started','reconcile') limit 1", [taskKey])).rows[0]; }
  async lease(job: Job, owner: string, generation: number | null, agent: Agent) {
    const leased = required((await this.client.query<Job>(`update runner_jobs set state='leased',lease_owner=$2,lease_until=clock_timestamp()+interval '60 seconds',fence=fence+1,attempts=attempts+1,generation=$3::int,
      payload=case when kind='attempt' then payload||jsonb_build_object('branch',$4::text,'agent',$5::text) else payload end where id=$1 returning *`, [job.id, owner, generation, job.kind === 'attempt' ? taskBranch(String(job.payload.taskKey), generation ?? 1) : null,agent])).rows[0]);
    this.designJobChanged(leased);
    return leased;
  }
  async renew(job: string) { return required((await this.client.query<{ lease_until: Date }>("update runner_jobs set lease_until=clock_timestamp()+interval '60 seconds' where id=$1 returning lease_until", [job])).rows[0]).lease_until; }
  async state(job: string, state: string, error?: { code: string; message: string }) {
    const row = (await this.client.query<Pick<Job, 'id' | 'project_id' | 'kind'>>('update runner_jobs set state=$2 where id=$1 returning id,project_id,kind', [job, state])).rows[0];
    await syncPlanningJob(this.client, job, state, error);
    if (['done','failed','cancelled'].includes(state)) await this.client.query('update alerts set resolved_at=clock_timestamp() where key=any($1::text[]) and resolved_at is null',[[`runner:resources:${job}`,`claim-wait:${job}`]]);
    if (row) this.designJobChanged(row);
  }
  /**
   * 계약 반영 job(design_apply)의 상태가 바뀌면 설계 화면에 알린다(M6 통합, M6-07 남은 연결).
   * 왜: 화면의 반영 job 상태(queued·running·done·failed)는 불일치 응답의 jobStatus로 보인다. 이벤트가 없으면 화면이 4초 다시 읽기에만 기대게 된다.
   * 이벤트는 그 트랜잭션이 커밋될 때 함께 나간다(deferChange). 되돌리면 버려진다.
   */
  private designJobChanged(job: Pick<Job, 'id' | 'project_id' | 'kind'>) {
    if (job.kind === 'design_apply' && job.project_id) deferChange(this.client, job.project_id, 'design', { id: job.id });
  }
  async reserve(job: Job, host: string, boot: string, agent: string, slots: number, heavy: boolean, task?: Task) {
    const existing = await this.hold(job.id);
    if (existing && !existing.closed_at) {
      await this.client.query("update execution_holds set host_id=$2,boot_id=$3,fence=$4,slot_state='reserved',slots=$5,heavy=$6 where id=$1", [existing.id, host, boot, job.fence, slots, heavy]);
    } else await this.client.query(`insert into execution_holds(project_id,job,epoch,host_id,boot_id,fence,task,conflict_group,agent,slots,heavy,slot_state,lock_state)
      values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'reserved',$12)`, [job.project_id, job.id, job.epoch, host, boot, job.fence, task?.id ?? null, task?.conflict_group ?? null, agent, slots, heavy, task ? 'held' : 'none']);
  }
  async process(job: string, pgid: number, cgroup: string | null) { await this.client.query("update execution_holds set slot_state='active',pgid=$2,cgroup=$3 where job=$1 and closed_at is null", [job, pgid, cgroup]); }
  async release(hold: Hold, proof: string, unlock: boolean) {
    const lock = unlock && hold.lock_state === 'held' ? 'released' : hold.lock_state;
    await this.client.query(`update execution_holds set slot_state='none',lock_state=$2::lock_state,release_proof=case when slot_state<>'none' then $3 else release_proof end,
      closed_at=case when $2::lock_state='held' then null else clock_timestamp() end where id=$1`, [hold.id, lock, proof]);
  }
  async createAttempt(job: Job, task: Task, kind: AttemptKind, host: string, head: string, model: string, effort: string, adjust: object | null, resumed: string | null) {
    const spec = await this.spec(task.id);
    const input = await this.input(task.project_id,task.src_input_version);
    const n = (await this.history(task.id)).length + 1;
    const row = required((await this.client.query<{ id: string }>(`insert into task_attempts(project_id,task,attempt_key,attempt_no,job,base_sha,head_sha,spec_revision,input_version,kind,agent,status,started_at,model_id,effort,grade_adjust,resumed_from,branch,generation)
      values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'running',clock_timestamp(),$12,$13,$14,$15,$16,$17) returning id`,
    [task.project_id, task.id, attemptKey(task.task_key, n), n, job.id, job.payload.baseCommit, head, required(spec).revision, input?.id ?? task.src_input_version, kind,
      job.payload.agent, model, effort, adjust, resumed, job.payload.branch, job.generation])).rows[0]);
    await this.client.query('update execution_holds set attempt=$2 where job=$1 and closed_at is null', [job.id, row.id]);
    await this.client.query("update tasks set status=$2,verif_state=$3,execution_head_sha=$4,act_start=coalesce(act_start,clock_timestamp()) where id=$1", [task.id, kind === 'qa' ? 'qa' : kind === 'reverify' ? 'verifying' : 'running',kind === 'qa' || kind === 'reverify' ? 'running' : 'none',head]);
    await this.state(job.id, 'started');
    await this.client.query('update runner_jobs set resource_returns=0,resource_retry_at=null where id=$1',[job.id]);
    await this.client.query('update alerts set resolved_at=clock_timestamp() where key=$1 and resolved_at is null',[`runner:resources:${job.id}`]);
    await this.event(job, 'started', null, { attemptId: row.id, host });
    return row.id;
  }
  async closeAttempt(a: Attempt, status: 'failed' | 'interrupted', at: Date, detail: object) {
    await this.client.query('update task_attempts set status=$2,ended_at=greatest(started_at,$3),failure=$4 where id=$1', [a.id, status, at, detail]);
    await this.client.query("update tasks set status=$2,verif_state='none' where id=$1", [a.task, status === 'failed' ? 'failed' : 'paused']);
  }
  async transfer(from: Hold, next: string) {
    await this.client.query("update execution_holds set lock_state='handed_over',handed_to_job=$2,closed_at=clock_timestamp() where id=$1", [from.id, next]);
    await this.client.query(`insert into execution_holds(project_id,job,epoch,task,conflict_group,agent,slots,heavy,slot_state,lock_state,lock_from_job)
      select project_id,$2,epoch,task,conflict_group,$3,0,false,'none','held',job from execution_holds where id=$1`, [from.id, next,
      required((await this.job(next))).payload.agent]);
  }
  async unconfirm(job: string, orphan = false) {
    await this.client.query(`update execution_holds set slot_state=case when slot_state='none' then 'none' else 'unconfirmed' end::slot_state,
      lock_state=case when $2 and lock_state='held' then 'orphaned' else lock_state end,
      closed_at=case when $2 and slot_state='none' then clock_timestamp() else closed_at end where job=$1 and closed_at is null`, [job, orphan]);
  }
  async expired(at: Date) { return (await this.client.query<Job>(`select * from runner_jobs j where state in ('leased','started') and kind<>'repo_check' and
    (lease_until<=$1 or exists(select 1 from runner_sessions s join app_settings cfg on cfg.singleton
      where s.runner_id=substring(j.lease_owner from 8) and s.ended_at is null and s.last_heartbeat_at<= $1 - make_interval(secs=>cfg.heartbeat_seconds*cfg.heartbeat_misses))) for update`, [at])).rows; }
  /** 끊긴 세션을 닫고 닫은 수를 돌려준다. */
  async closeSessions(at: Date) { return (await this.client.query(`update runner_sessions s set ended_at=last_heartbeat_at,end_reason='unknown' from app_settings cfg
    where cfg.singleton and ended_at is null and last_heartbeat_at<=$1::timestamptz-make_interval(secs=>cfg.heartbeat_seconds*cfg.heartbeat_misses)`, [at])).rowCount ?? 0; }
  async liveSession() { return Boolean((await this.client.query('select 1 from runner_sessions where ended_at is null limit 1')).rowCount); }
  /** 열린 입력 이력 재작성 경고의 복구 확인 번호(없으면 0). Runner 정책 inputRecheck. */
  async inputRecheck() { return (await this.client.query<{ n: number }>("select coalesce(max((target->>'recheck')::int),0)::int n from alerts where key='input_history_rewritten' and resolved_at is null")).rows[0]?.n ?? 0; }
  async inputCheckRequest() { return (await this.client.query<{ n: number }>('select input_check_request n from projects')).rows[0]?.n ?? 0; }
  async heartbeat(runner: string) { await this.client.query('update runner_sessions set last_heartbeat_at=clock_timestamp() where runner_id=$1 and ended_at is null', [runner]); }
  async sessions() { return (await this.client.query<PgRow<typeof schema.runnerSessions.$inferSelect>>('select * from runner_sessions order by record_no')).rows; }
  async session(runner: string, event: string, at: string, reason?: string) {
    if (event === 'start') await this.client.query('insert into runner_sessions(runner_id,started_at,last_heartbeat_at) values($1,$2,$2)', [runner, at]);
    else await this.client.query('update runner_sessions set ended_at=$2,end_reason=$3 where runner_id=$1 and ended_at is null', [runner, at, reason ?? 'manual']);
  }
  async saveHost(b: { hostId: string; bootId: string; cpu: string; cores: number; memGB: number; swapGB: number; diskFreeGB: number; os: string; perSessionGB?: number; samples?: number }) {
    await this.client.query(`insert into runner_hosts(host_id,boot_id,cpu,cores,mem_gb,swap_gb,disk_gb,os,per_session_gb,samples,seen_at)
      values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,clock_timestamp())`, [b.hostId,b.bootId,b.cpu,b.cores,b.memGB,b.swapGB,b.diskFreeGB,b.os,b.perSessionGB ?? null,b.samples ?? 0]);
  }
  async setAuthority(host: string, changed: boolean) {
    if (changed) await this.client.query("update external_write_authority set host_id=$1,generation=generation+1,state='blocked',blocked_reason='PC 변경 후 이전 쓰기 중지 확인과 외부 상태 대조가 필요합니다.',reconciled_at=null where singleton", [host]);
    else await this.client.query("insert into external_write_authority(singleton,host_id,generation,state) values(true,$1,1,'granted') on conflict do nothing", [host]);
  }
  async saveReadiness(at: string, items: { key: string; status: string; detail: string; fix?: string }[]) {
    for (const item of items) {
      const previous = (await this.client.query<{ status: string }>('select status from runner_readiness where key=$1', [item.key])).rows[0];
      // resources는 자원 보고의 단조 순번을 검사했으므로 벽시각 역행에도 최신 판정을 표시한다.
      const written = await this.client.query("insert into runner_readiness(key,status,detail,fix,at) values($1,$2,$3,$4,$5) on conflict(key) do update set status=excluded.status,detail=excluded.detail,fix=excluded.fix,at=excluded.at where runner_readiness.key='resources' or runner_readiness.at<=excluded.at", [item.key,item.status,item.detail,item.fix ?? '',at]);
      if (written.rowCount && previous?.status === 'fail' && item.status === 'fail') await repeatFailure(this.client, `admin|ready|${item.key}`);
    }
  }
  async saveModels(agent: Agent, models: { id: string; label: string; efforts: string[] | null }[]) {
    const added: string[] = [];
    // 새 모델 추가와 팀장의 순서 저장이 같은 설정 행을 잠가 서로 덮어쓰지 않게 한다.
    const settings = required((await this.client.query<{ model_settings: ModelSettings }>('select model_settings from app_settings where singleton for update')).rows[0]).model_settings;
    let order = [...settings.rankOrder[agent]];
    for (const model of models) order = placeModel(order,model.id,agent,settings.codexFamilyOrder);
    const ranks = modelRanks(order);
    // 목록에서 빠져도 팀장이 정한 허용·순서를 지우지 않는다. 다시 보고되면 그대로 쓴다.
    await this.client.query(`update agent_models set report=coalesce(report,'{}')||'{"available":false}'::jsonb
      where agent=$1 and not(model_id=any($2::text[])) and report->'available' is distinct from 'false'::jsonb`, [agent, models.map(m => m.id)]);
    for (const model of models) {
      const exists = (await this.client.query('select 1 from agent_models where agent=$1 and model_id=$2', [agent, model.id])).rowCount;
      await this.client.query(`insert into agent_models(agent,model_id,rank,report) values($1,$2,$3,$4)
        on conflict(agent,model_id) do update set rank=excluded.rank,report=coalesce(agent_models.report,'{}')||excluded.report`, [agent,model.id,ranks.get(model.id),{ ...model, available: true }]);
      if (!exists) added.push(model.id);
    }
    if (JSON.stringify(order) !== JSON.stringify(settings.rankOrder[agent])) {
      await this.client.query('update app_settings set model_settings=$1', [{ ...settings,rankOrder:{ ...settings.rankOrder,[agent]:order } }]);
      await this.client.query('update agent_models set rank=ordering.ordinality from unnest($2::text[]) with ordinality as ordering(id,ordinality) where agent=$1 and model_id=ordering.id', [agent,order]);
    }
    return added;
  }
  async saveUsage(b: { agent: string; remainPct: number; resetAt?: string; tokensUsed?: number }) {
    await this.client.query('insert into agent_usage(agent,remain_pct,reset_at,tokens_used) values($1,$2,$3,$4)', [b.agent,b.remainPct,b.resetAt ?? null,b.tokensUsed ?? null]);
  }
  async saveConcurrency(host: string, b: { limit: number; running: { Claude: number; Codex: number }; subagents: number; heavyJobs: number; resources: object; adjust?: object }) {
    await this.client.query('insert into runner_concurrency_log(host_id,"limit",running,subagents,heavy,resources,adjust) values($1,$2,$3,$4,$5,$6,$7)', [host,b.limit,b.running.Claude+b.running.Codex,JSON.stringify({ observed: b.subagents }),b.heavyJobs,b.resources,b.adjust ?? null]);
  }
  async saveObservation(h: Hold, cli: string, version: string, grade: string, observed: number, reserved: number, state: string, at: string) {
    await this.client.query("insert into attempt_observations(project_id,attempt,cli,version,grade,observed,reserved,state,process_state,at) values($1,$2,$3,$4,$5,$6,$7,$8,'{}',$9)", [h.project_id,h.attempt,cli,version,grade,observed,reserved,state,at]);
    if (h.slot_state !== 'none') await this.client.query("update execution_holds set slots=$2,slot_state=case when $3='unconfirmed' then 'unconfirmed' else slot_state end where id=$1", [h.id,1+reserved,state]);
  }
  /** 끝 관측 저장. process_state에 「CLI 프로세스가 끝난 뒤의 관측」임을 적는다. 실행 보유(execution_holds)는 건드리지 않는다. */
  async saveFinalObservation(a: Pick<Attempt, 'id' | 'project_id' | 'agent'>, version: string, grade: string, observed: number, reserved: number, state: string, at: string) {
    await this.client.query(`insert into attempt_observations(project_id,attempt,cli,version,grade,observed,reserved,state,process_state,at) values($1,$2,$3,$4,$5,$6,$7,$8,'{"ended":true}',$9)`, [a.project_id,a.id,a.agent,version,grade,observed,reserved,state,at]);
  }
  async observationConfig(agent: string) { return (await this.client.query<{ conditions: object }>("select report->'cli' as conditions from agent_models where agent=$1 and report->'cli' is not null limit 1", [agent])).rows[0]; }
  async saveObservationConfig(agent: string, detail: object) {
    const saved = await this.client.query("update agent_models set report=jsonb_set(coalesce(report,'{}'),'{cli}',$2::jsonb) where agent=$1", [agent,JSON.stringify(detail)]);
    if (!saved.rowCount) throw new PlatformError('UNAVAILABLE', { reason: 'cli_models_missing', agent });
  }
  async saveInstalled(task: Task, attemptId: string, defs: { id: string; version: number; hash: string }[]) {
    for (const d of defs) await this.client.query("insert into attempt_subagents(project_id,attempt,subagent,designated,installed,version,def_hash) values($1,$2,$3,true,true,$4,$5)", [task.project_id,attemptId,d.id,d.version,d.hash]);
  }
  /**
   * 실제 사용한 하위 Agent 사후 보고(subagent-usage, UAT-TASK-10 「실제」 태그)를 저장한다.
   * 설치한 지정 정의(attempt_subagents)와 맞는 이름은 정의 ID·버전·hash를 붙이고, 아니면 이름만 남긴다.
   * 다시 보내면 합친다: 이름은 늘기만 하고, 횟수는 큰 값, confirmed는 partial로 되돌아가지 않는다.
   * 지정 정의 행에는 사용 여부(observed_used)와 확정도(confirm)를 함께 적는다. partial 보고에 없는 지정은 「모름」(null)으로 둔다.
   */
  async saveSubagentUsage(a: Attempt, confirm: 'confirmed' | 'partial', items: { id: string; version: number | null; hash: string | null; count?: number }[]) {
    const installed = (await this.client.query<{ subagent: string; key: string; version: number; def_hash: string }>(
      'select s.subagent,d.def_key as key,s.version,s.def_hash from attempt_subagents s join subagent_defs d on d.id=s.subagent where s.attempt=$1', [a.id])).rows;
    const merged = new Map<string, { def?: (typeof installed)[number]; uses: number }>();
    items.forEach((item, i) => {
      const def = installed.find(d => d.subagent === item.id || d.key === item.id);
      if (def ? (item.version !== null && item.version !== def.version) || (item.hash !== null && item.hash !== def.def_hash) : item.version !== null || item.hash !== null)
        throw new PlatformError('VALIDATION_FAILED', {}, [{ path: `items.${String(i)}`, rule: 'installed', message: `하위 Agent ${item.id}의 버전·hash가 이 시도에 설치한 기록과 다릅니다.` }]);
      const name = def?.key ?? item.id;
      const prev = merged.get(name);
      merged.set(name, { ...(def && { def }), uses: Math.min(2147483647, (prev?.uses ?? 0) + (item.count ?? 1)) });
    });
    // 이름별 합치기(리뷰 Codex 3). 확인 수준은 이름마다 따로 둔다.
    // - 확인(confirmed) 보고에 든 이름만 confirmed가 된다. 일부 관측(partial)에서만 본 이름은 partial로 남는다.
    // - 처음 confirmed가 된 이름의 횟수는 확인 보고 값으로 바꾼다(일부 관측 횟수와 섞지 않음). 확인된 이름은 partial 보고로 바뀌지 않는다.
    for (const [name, u] of merged) await this.client.query(
      `insert into attempt_subagent_usage(project_id,attempt,name,subagent,version,def_hash,uses,confirm) values($1,$2,$3,$4,$5,$6,$7,$8)
       on conflict (attempt,name) do update set
         uses=case when attempt_subagent_usage.confirm='confirmed' and excluded.confirm<>'confirmed' then attempt_subagent_usage.uses
           when attempt_subagent_usage.confirm<>'confirmed' and excluded.confirm='confirmed' then excluded.uses
           else greatest(attempt_subagent_usage.uses,excluded.uses) end,
         confirm=case when attempt_subagent_usage.confirm='confirmed' then 'confirmed' else excluded.confirm end`,
      [a.project_id, a.id, name, u.def?.subagent ?? null, u.def?.version ?? null, u.def?.def_hash ?? null, u.uses, confirm]);
    // 지정 행: 사용 여부(observed_used)는 사실대로 두고, 확인 수준(confirm)은 그 정의의 이름 행을 따른다.
    // 이름 행이 없으면 보고 전체의 확인 수준을 쓴다(확인 보고에 없으면 「안 씀」, 일부 관측뿐이면 「모름」).
    // 재작업률 통계는 confirm='confirmed'인 행만 센다(settings/read.ts, 가이드 §6.7-7).
    await this.client.query(
      `update attempt_subagents s set
         confirm=coalesce((select u.confirm from attempt_subagent_usage u where u.attempt=s.attempt and u.subagent=s.subagent),
           case when s.confirm='confirmed' or $2='confirmed' then 'confirmed' else 'partial' end),
         observed_used=case when exists(select 1 from attempt_subagent_usage u where u.attempt=s.attempt and u.subagent=s.subagent) then true
           when $2='confirmed' or s.confirm='confirmed' then false else s.observed_used end
       where s.attempt=$1`, [a.id, confirm]);
    // 열린 화면(실행 탭·작업 실행·설정 사용 현황)이 다시 읽게 시도 변경을 알린다(리뷰 Codex 2). 저장과 같은 트랜잭션에서 커밋된다.
    await this.attemptChanged(a);
  }
  /** 시도 표시 값이 바뀌었음을 알린다(화면 구독 topic 'attempt'). */
  async attemptChanged(a: Pick<Attempt, 'id' | 'task' | 'project_id'>) {
    const taskKey = (await this.client.query<{ task_key: string }>('select task_key from tasks where id=$1', [a.task])).rows[0]?.task_key;
    deferChange(this.client, a.project_id, 'attempt', { taskKey: taskKey ?? null, attemptId: a.id });
  }
  async allTasks() { return (await this.client.query<Task>('select * from tasks where deleted_at is null')).rows; }
  async hostHistory() { return (await this.client.query<PgRow<typeof schema.runnerHosts.$inferSelect>>('select * from runner_hosts order by record_no desc limit 20')).rows; }
  async allUsage() { return (await this.client.query<PgRow<typeof schema.agentUsage.$inferSelect>>("select distinct on(agent) * from agent_usage order by agent,record_no desc")).rows; }
  async quarantinedTests() { return (await this.client.query<{ test_key:string }>('select test_key from flaky_tests where quarantined and project_id=(select id from projects) order by test_key')).rows.map(r => r.test_key); }
  async ciSettings() { return required((await this.client.query<typeof schema.ciSettings.$inferSelect>('select * from ci_settings where singleton')).rows[0]); }
  async githubSettings() { return (await this.client.query<typeof schema.githubSettings.$inferSelect>('select * from github_settings where singleton')).rows[0]; }
  async grantAuthority(generation: number) { return (await this.client.query("update external_write_authority set state='granted',blocked_reason=null,reconciled_at=clock_timestamp() where singleton and generation=$1 returning generation", [generation])).rowCount; }
  async reportStatus(a: Attempt, model: string, effort: string, adjust: object | null) {
    await this.client.query('update task_attempts set model_id=$2,effort=$3,grade_adjust=$4 where id=$1', [a.id,model,effort,adjust]);
  }
  async alert(project: string | null, key: string, message: string, target: object = {}) {
    // 같은 키가 열려 있으면 새 사유(target)로 갱신하고 확인을 푼다. 팀장이 확인한 경고가 열린 채 같은 사유가 다시 생기면
    // 알림 목록(확인 안 한 것만)에서 빠진 채로 남아 화면 버튼이 사라졌다(2026-12-03 TASK-0001 rework-limit). policy·claim-wait·notify와 같은 방식.
    const written = await this.client.query<{ id: string; inserted: boolean }>(`insert into alerts(project_id,key,severity,target) values($1,$2,'warn',$3)
      on conflict (coalesce(project_id::text,'global'),key) where resolved_at is null do update set target=excluded.target,acknowledged_at=null
      returning id,(xmax=0) inserted`, [project,key,{ ...target, message }]);
    const row = written.rows[0];
    if (row && !row.inserted && key.startsWith('retry:')) await repeatFailure(this.client, `fail|retry|${key.slice(6)}`);
    if (row) deferChange(this.client, project, 'alert', { id: row.id });
  }
}
