import { runFailureKind, type RunFailureKind } from '@awbs/shared';
import { iso, type Db } from './db.ts';
import { currentRunnerJob, type PlanningJob } from './jobs.ts';
import { LEAD_STEPS, waitingForLead, type StepStatus } from './steps.ts';
import { githubProblem } from '../runner/service.ts';
import type { RunnerRepository } from '../runner/repository.ts';
import { usageWaits, type UsageWait } from '../runner/usage.ts';

/** 임대 기한이 지나도 이만큼은 실행 중으로 둔다. 서버·DB 시계 흔들림과 갱신(renew) 요청이 오가는 시간 여유다. */
export const LEASE_GRACE_SECONDS = 5;

/*
 * 초기 분석 진행 표시(GET /api/project의 bootstrap.progress, 2026-11-30 owner 요청).
 * 화면이 「Runner가 지금 일하는지, 기다리는지, 멈췄는지」를 보이도록 서버가 계산한다. 저장하지 않는 읽기 전용 값이다.
 *
 * 근거로 읽는 것:
 * - runner_jobs: 이 분석(payload.planningJobId)의 job과 지금 job(currentRunnerJob)·상태·자원 보류 시각(resource_retry_at)
 * - runner_job_events: 임대 시각(prepared)·실패(finished+code, prestart_failed, lease_lost)
 * - runner_readiness: paid_calls(유료 호출 장부 요약), resources(자원 보류)
 * - agent_usage: 구독 사용량 소진 대기(runner/usage.ts, 배정과 같은 판정)
 * - runner_sessions·app_settings: 마지막 생존 보고(heartbeat)와 끊김 판정
 * - system_state·runner_commands: 초기화 정리 대기, external_write_authority: GitHub 쓰기 권한
 */

export interface Step { key: string; status: StepStatus; at: string | null }
export type WaitReason = 'paid_limit' | 'usage' | 'runner_offline' | 'lease_expired' | 'resources' | 'busy' | 'github' | 'cleanup' | 'reconcile' | 'pending';

export interface PaidLedger {
  /** unlimited: owner가 Runner 한도를 「한도 없음」으로 둠(limit은 null, used는 장부의 전체 사용 수) */
  used: number | null; limit: number | null; reached: boolean; unlimited: boolean;
  calls: { number: number; at: string; job: string; agent: 'Codex' | 'Claude'; result: string }[];
}

const PAID_HEAD = /(\d+)\/(\d+)회 사용/;
const PAID_UNLIMITED = /한도 없음 · (\d+)회 사용/;
const PAID_LINE = /^#(\d+) (\S+) job=(\S+) (Codex|Claude) .*결과=(\w+)/;

/**
 * Runner 준비 점검 paid_calls 항목(사람이 읽는 장부 요약, agent-runner paidCallDetail)을 읽는다.
 * 첫 줄: 「유료 호출 한도 도달: AI 실행 꺼짐 · 19/19회 사용 · …」(한도 없음이면 「AI 실행 예산 있음 · 한도 없음 · 12회 사용 · …」), 다음 줄부터 호출마다 「#n 시각 job=<id> Agent 모델 Effort 결과=…」.
 * 왜 글을 읽나: Runner가 장부를 구조화된 값으로 보내지 않는다. 형식이 바뀌면 호출 수를 모를 뿐 화면은 「대기」 이유를 다른 근거로 보인다.
 */
export function parsePaidCalls(status: string, detail: string): PaidLedger {
  const lines = detail.split('\n');
  const first = lines[0] ?? '';
  const head = PAID_HEAD.exec(first), open = head ? null : PAID_UNLIMITED.exec(first);
  const used = head ? Number(head[1]) : open ? Number(open[1]) : null, limit = head ? Number(head[2]) : null;
  const unlimited = open !== null;
  const reached = status !== 'ok' && (first.startsWith('유료 호출 한도') || first.includes('장부 확인 불가') || (used !== null && limit !== null && used >= limit));
  const calls = lines.slice(1).flatMap((line) => {
    const m = PAID_LINE.exec(line);
    return m ? [{ number: Number(m[1]), at: String(m[2]), job: String(m[3]), agent: m[4] as 'Codex' | 'Claude', result: String(m[5]) }] : [];
  });
  return { used, limit, reached, unlimited, calls };
}

interface RunnerJobRow { id: string; state: string; created_at: string; resource_retry_at: string | null; retry_pending: boolean; lease_until: string | null; lease_expired: boolean }
interface EventRow { job: string; kind: string; code: string | null; message: string | null; at: string }

export async function bootProgress(db: Db, job: PlanningJob & { fail?: { code?: string; reason?: string } | null }, steps: readonly Step[]) {
  const at = (await db.query<{ at: string }>(`select ${iso('clock_timestamp()')} at`)).rows[0]?.at ?? new Date().toISOString();
  const jobs = (await db.query<RunnerJobRow>(
    `select id::text,state::text,${iso('created_at')} created_at,${iso('resource_retry_at')} resource_retry_at,
       coalesce(resource_retry_at>clock_timestamp(),false) retry_pending,
       ${iso('lease_until')} lease_until,coalesce(lease_until<clock_timestamp()-make_interval(secs=>$2),false) lease_expired
     from runner_jobs where payload->>'planningJobId'=$1 order by record_no`, [job.id, LEASE_GRACE_SECONDS])).rows;
  const ids = jobs.map((row) => row.id);
  const currentId = await currentRunnerJob(db, job.id);
  const current = jobs.find((row) => row.id === currentId) ?? null;
  const events = ids.length ? (await db.query<EventRow>(
    `select job::text,kind,code,coalesce(detail->'error'->>'message',detail->>'message') message,${iso('created_at')} at
     from runner_job_events where job=any($1::uuid[]) order by created_at,id`, [ids])).rows : [];

  // 단계: 지금 Runner가 진행 중이라고 보고한 단계(팀장 단계 제외)
  const running = steps.find((step) => step.status === 'run' && !LEAD_STEPS.has(step.key));
  const step = running ? { key: running.key, startedAt: running.at } : null;

  // 유료 호출: 이번 분석의 job들이 쓴 호출만 센다.
  const paidRow = (await db.query<{ status: string; detail: string }>("select status,detail from runner_readiness where key='paid_calls'")).rows[0];
  const paid = paidRow ? parsePaidCalls(paidRow.status, paidRow.detail) : null;
  const mine = (paid?.calls ?? []).filter((call) => ids.includes(call.job));
  // 서버가 아직 보고를 받는 job만 「실행 중」이다. 임대가 끝난 job은 진행 보고가 409 LEASE_LOST로 거부된다(runner/service.ts checkedJob).
  const held = current && ['leased', 'started'].includes(current.state);
  const active = held && !current.lease_expired;
  const runningCall = active ? [...mine].reverse().find((call) => call.job === current.id && call.result === 'unknown') : undefined;
  const calls = {
    count: mine.length,
    current: runningCall ? { n: mine.indexOf(runningCall) + 1, agent: runningCall.agent, at: runningCall.at } : null,
  };

  // 실패: 지금 분석이 실패면 그 사유, 아니면 이 분석의 가장 최근 실패 이벤트(앞선 실행)
  // 사용량 소진(USAGE_EXHAUSTED)으로 끝난 실행은 실패가 아니라 갱신 대기다(2026-12-01 owner). 실패 표시에 쓰지 않는다.
  const failEvent = [...events].reverse().find((e) => e.kind === 'prestart_failed' || e.kind === 'lease_lost' || (e.kind === 'finished' && e.code !== null && e.code !== 'USAGE_EXHAUSTED'));
  const eventKind = (e: EventRow): RunFailureKind => runFailureKind(e.code ?? (e.kind === 'lease_lost' ? 'LEASE_LOST' : null), e.message);
  let failure: { kind: RunFailureKind; at: string; current: boolean } | null = null;
  if (job.status === 'failed') {
    failure = { kind: job.fail ? runFailureKind(job.fail.code, job.fail.reason) : failEvent ? eventKind(failEvent) : 'unknown', at: failEvent?.at ?? at, current: true };
  } else if (failEvent) {
    failure = { kind: eventKind(failEvent), at: failEvent.at, current: failEvent.job === currentId };
  }

  const since = !current ? null : ['leased', 'started'].includes(current.state)
    ? ([...events].reverse().find((e) => e.job === current.id && e.kind === 'prepared' && e.code === null)?.at ?? current.created_at)
    : current.created_at;
  const runnerJob = current && since ? { state: current.state, since } : null;

  const base = { at, runnerJob, step, calls, failure, paid: paid ? { used: paid.used, limit: paid.limit, reached: paid.reached, unlimited: paid.unlimited } : null };
  const progress = (states: State, wait: Wait | null = null) => ({ ...base, state: states, wait });
  if (job.status === 'done') return progress('done');
  if (job.status === 'failed') return progress('failed');
  if (waitingForLead('bootstrap', new Map(steps.map((s) => [s.key, s.status])))) return progress('lead');

  // 대기 이유 근거
  const session = (await db.query<{ online: boolean; last: string | null }>(
    `select (s.ended_at is null and clock_timestamp()-s.last_heartbeat_at < make_interval(secs=>a.heartbeat_seconds*a.heartbeat_misses)) online,
       ${iso('s.last_heartbeat_at')} last
     from runner_sessions s cross join app_settings a where a.singleton order by s.record_no desc limit 1`)).rows[0];
  const online = session?.online ?? false;
  const lastHeartbeatAt = session?.last ?? null;
  const wait = (reason: WaitReason, extra: Partial<Wait> = {}): Wait => ({
    reason, paidUsed: paid?.used ?? null, paidLimit: paid?.limit ?? null, lastHeartbeatAt, retryAt: null, busyJobs: 0, github: null, leaseUntil: null, usage: [], ...extra,
  });

  if (active) return online ? progress('running') : progress('waiting', wait('runner_offline'));
  if (held) return progress('waiting', online ? wait('lease_expired', { leaseUntil: current.lease_until }) : wait('runner_offline'));
  if (current?.state === 'reconcile') return progress('waiting', wait(online ? 'reconcile' : 'runner_offline'));
  if (current?.state !== 'queued') return progress('waiting', wait(online ? 'pending' : 'runner_offline'));

  const cleanup = Boolean((await db.query(
    "select 1 from system_state where cleanup_status<>'none' union all select 1 from runner_commands where status<>'done' limit 1")).rowCount);
  if (cleanup) return progress('waiting', wait('cleanup'));
  if (!online) return progress('waiting', wait('runner_offline'));
  if (paid?.reached) return progress('waiting', wait('paid_limit'));
  // 배정(claim)과 같은 판정: 분석은 두 Agent를 함께 쓰므로 어느 한쪽이라도 소진이면 갱신을 기다린다.
  const usage = await usageWaits(db);
  if (usage.length) return progress('waiting', wait('usage', { usage }));
  // 배정(claim)과 같은 조건: 서버 외부 쓰기 허가 + GitHub 연결·권한·만료(githubProblem)
  const authority = (await db.query<{ state: string }>('select state from external_write_authority where singleton')).rows[0];
  if (authority?.state !== 'granted') return progress('waiting', wait('github', { github: { problem: 'authority', missing: [] } }));
  const settings = (await db.query<NonNullable<Awaited<ReturnType<RunnerRepository['githubSettings']>>>>('select * from github_settings where singleton')).rows[0];
  const problem = githubProblem(settings, new Date(at));
  if (problem) {
    const scopes = (settings?.scopes ?? {}) as Record<string, unknown>;
    const missing = SCOPES.filter((key) => scopes[key] === 'missing');
    return progress('waiting', wait('github', { github: { problem, missing: problem === 'missing_scope' ? missing : [] } }));
  }
  const resources = (await db.query<{ status: string }>("select status from runner_readiness where key='resources'")).rows[0];
  if (current.retry_pending || resources?.status === 'warn') {
    return progress('waiting', wait('resources', { retryAt: current.retry_pending ? current.resource_retry_at : null }));
  }
  const busy = Number((await db.query<{ n: string }>(
    "select count(*) n from runner_jobs where state in ('leased','started') and not (id=any($1::uuid[]))", [ids])).rows[0]?.n ?? 0);
  if (busy > 0) return progress('waiting', wait('busy', { busyJobs: busy }));
  return progress('waiting', wait('pending'));
}

export type State = 'running' | 'waiting' | 'failed' | 'lead' | 'done';
const SCOPES = ['contents', 'pulls', 'statuses', 'metadata'] as const;
export type Scope = (typeof SCOPES)[number];
export interface Wait {
  reason: WaitReason; paidUsed: number | null; paidLimit: number | null; lastHeartbeatAt: string | null; retryAt: string | null; busyJobs: number;
  github: { problem: 'authority' | 'failed' | 'missing_scope' | 'expired'; missing: Scope[] } | null; leaseUntil: string | null;
  usage: UsageWait[];
}
