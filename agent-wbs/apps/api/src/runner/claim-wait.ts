import type { PoolClient } from '@awbs/db';
import { roleOf, type AttemptKind } from '@awbs/shared';
import { deferChange } from '../changes/events.ts';
import { rejudgeAsked, rejudgeDisallowed, rejudgeHeld } from '../policy/service.ts';
import type { Job, RunnerRepository, Task } from './repository.ts';

/*
 * 시작하지 못하는 job을 팀장에게 드러낸다(2026-12-03 reverify-stuck).
 *
 * 왜: 허용 해제된 모델 등급의 재검증 job이 claim마다(약 1초) CLAIM_REJECTED를 쌓았고(2027회 이상), 화면은 「Runner 실행을 기다립니다」,
 * Runner 로그는 아무것도 없었다. 팀장은 왜 멈췄는지 알 수 없었다.
 *
 * 규칙
 * - 거절 이벤트(runner_job_events)는 같은 job의 직전 거절과 사유가 다를 때만 남긴다. 같은 사유의 반복은 처음 한 번이 대표한다.
 * - 사람이 바꾸기 전에는 저절로 풀리지 않는 등급 사유(허용 해제·미보고 모델, Effort 대응 없음, 최저선, 상한)는 곧바로
 *   「팀장 확인 필요」 경고(alerts, key claim-wait:<job>)를 띄운다. 문장은 사람 문장이고 코드값을 쓰지 않는다.
 * - 그 밖의 사유(자리·준비 점검 등)도 같은 job이 10분 넘게 계속 거절되면 같은 경고 자리에 사유와 함께 띄운다(owner 지적).
 * - job이 임대되거나 끝나면 경고를 닫는다(repository.ts state·claim 성공).
 * - 허용 해제 모델 사유가 새로 기록되면 그 Task 등급의 Planning 재판단(model_disallowed)을 맡긴다. 같은 등급에는 한 번만 맡긴다(policy/service.ts rejudgeDisallowed).
 */

export const LONG_WAIT_MS = 10 * 60 * 1000;
export const claimWaitKey = (jobId: string) => `claim-wait:${jobId}`;

/** 등급 판정 거절 코드 → 사람 문장. 저절로 풀리지 않는 사유다(웹 claim-reasons.ts GRADE_CODE와 같은 뜻). */
const STUCK_GRADE: Readonly<Record<string, string>> = {
  MODEL_NOT_ALLOWED: '등급의 모델이 허용 모델 목록에 없습니다.',
  MODEL_UNKNOWN: '등급의 모델을 Runner가 보고한 적이 없습니다.',
  EFFORT_UNMAPPED: '등급의 Effort를 공통 단계로 바꿀 수 없습니다.',
  EFFORT_NOT_REPORTED: '등급의 Effort를 Runner가 그 모델에서 보고하지 않았습니다.',
  BELOW_FLOOR: '등급이 최저선(설정의 Effort 하한)보다 낮습니다.',
  FLOOR_UNDETERMINED: '등급이 최저선을 지키는지 판단할 수 없습니다.',
};
const NO_GRADE = 'Planning의 실행 등급 판단이 필요합니다.';
const EFFORT_LIMIT = /^EFFORT_LIMIT: 최대 Effort 상한\(([a-z]+)\)을 넘는 등급입니다\./;
const READY = /^준비 점검이 필요합니다: ([a-z]+)$/;

/** Runner 준비 점검 항목 → 사람 이름(웹 shared/ui/claim-reasons.ts와 같은 이름, Codex 리뷰 P2). */
const READY_LABEL: Readonly<Record<string, string>> = {
  claude: 'Claude Code CLI', codex: 'Codex CLI', git: 'git', node: 'Node.js', pnpm: 'pnpm', pg: 'PostgreSQL 연결',
  repo: '작업 저장소 접근', disk: 'worktree 디스크 여유', subs: '하위 Agent 정의 동기화', font: '고정 글꼴',
};

const KIND_LABEL: Readonly<Record<string, string>> = { dev: '개발', qa: 'QA', rework: '재작업', reverify: '재검증' };

export function isStuckReason(reason: string): boolean {
  return Object.hasOwn(STUCK_GRADE, reason) || reason === NO_GRADE || EFFORT_LIMIT.test(reason);
}

/** 거절 사유 하나의 사람 문장. 서버가 만드는 정해진 문장은 그대로, 코드값은 문장으로 바꾼다. */
export function reasonText(reason: string): string {
  if (Object.hasOwn(STUCK_GRADE, reason)) return STUCK_GRADE[reason] as string;
  if (reason === NO_GRADE) return 'Planning이 이 Task의 실행 등급을 아직 정하지 않았습니다.';
  const cap = EFFORT_LIMIT.exec(reason);
  if (cap) return `등급이 최대 Effort 상한(${cap[1] ?? ''})을 넘습니다.`;
  const ready = READY.exec(reason);
  if (ready) return `Runner 준비 점검에서 「${READY_LABEL[ready[1] ?? ''] ?? '기타'}」 항목을 통과하지 못했습니다.`;
  if (reason === 'USAGE_EXHAUSTED') return '이 Agent의 남은 사용량이 0%입니다.';
  if (reason === 'PREVIOUS_DEV_MISSING') return '재작업할 이전 개발 시도가 없습니다.';
  // 그 밖의 코드값(대문자·밑줄)은 화면에 내지 않는다.
  return /^[A-Z_]+$/.test(reason) ? '실행 조건을 확인하지 못했습니다.' : reason;
}

const sameReasons = (a: unknown, b: readonly string[]) => Array.isArray(a) && a.length === b.length && a.every((x, i) => x === b[i]);

async function upsertAlert(client: Pick<PoolClient, 'query'>, projectId: string | null, key: string, severity: string, target: Record<string, unknown>) {
  const open = (await client.query<{ id: string; severity: string; target: Record<string, unknown> | null }>(
    'select id,severity,target from alerts where project_id is not distinct from $1 and key=$2 and resolved_at is null for update', [projectId, key])).rows[0];
  if (open) {
    if (open.severity === severity && open.target?.message === target.message) return;
    // 사유가 바뀌면 팀장이 다시 보도록 확인 표시를 지운다(mail/queue.ts와 같은 규칙).
    await client.query('update alerts set severity=$2,target=$3::jsonb,acknowledged_at=null where id=$1', [open.id, severity, JSON.stringify(target)]);
    deferChange(client, projectId, 'alert', { id: open.id });
    return;
  }
  const id = (await client.query<{ id: string }>('insert into alerts(project_id,key,severity,target) values($1,$2,$3,$4::jsonb) on conflict do nothing returning id',
    [projectId, key, severity, JSON.stringify(target)])).rows[0]?.id;
  if (id) deferChange(client, projectId, 'alert', { id });
}

/** job이 임대되거나 끝나면 시작 대기 경고를 닫는다. */
export async function resolveClaimWait(client: Pick<PoolClient, 'query'>, jobId: string) {
  const rows = (await client.query<{ id: string; project_id: string | null }>(
    'update alerts set resolved_at=clock_timestamp() where key=$1 and resolved_at is null returning id,project_id', [claimWaitKey(jobId)])).rows;
  for (const row of rows) deferChange(client, row.project_id, 'alert', { id: row.id });
}

/** 같은 job의 지금 거절이 이어진 시작 시각: 마지막 임대·시작·종료 등 다른 이벤트 뒤의 첫 거절. */
async function waitingSince(client: Pick<PoolClient, 'query'>, jobId: string): Promise<Date | null> {
  return (await client.query<{ at: Date | null }>(
    `select min(created_at) at from runner_job_events where job=$1 and kind='prepared' and code='CLAIM_REJECTED'
       and created_at>coalesce((select max(created_at) from runner_job_events where job=$1 and (kind<>'prepared' or coalesce(code,'')<>'CLAIM_REJECTED')),'-infinity')`,
    [jobId])).rows[0]?.at ?? null;
}

/**
 * attempt job claim 거절을 기록한다. claim(runner/service.ts)이 CLAIM_REJECTED를 잡은 자리에서 부른다.
 * 허용 해제 모델 재판단 요청이 실패해도 claim은 계속한다(저장점으로 되돌린다). 이 함수가 다른 후보의 배정을 막으면 안 된다.
 */
export async function recordClaimRejection(repo: RunnerRepository, job: Job, task: Task | undefined, details: Record<string, unknown>) {
  const client = repo.client;
  const reasons = Array.isArray(details.reasons) ? details.reasons.filter((r): r is string => typeof r === 'string') : [];
  const last = (await client.query<{ kind: string; code: string | null; detail: { reasons?: unknown } | null }>(
    'select kind,code,detail from runner_job_events where job=$1 order by created_at desc,id desc limit 1', [job.id])).rows[0];
  const recorded = !(last?.kind === 'prepared' && last.code === 'CLAIM_REJECTED' && sameReasons(last.detail?.reasons, reasons));
  if (recorded) await repo.event(job, 'prepared', 'CLAIM_REJECTED', details);
  const stuck = reasons.filter(isStuckReason);
  const kind = String(job.payload.kind ?? '');
  const role = kind ? roleOf(kind as AttemptKind) : null;
  // 재판단 요청은 사유가 새로 기록될 때만 본다(claim은 약 1초마다 온다). 남은 등급은 서버 기동 점검(startup-rejudge.ts)이 모아 맡긴다.
  if (recorded && task && stuck.includes('MODEL_NOT_ALLOWED')) {
    await client.query('savepoint claim_rejudge');
    try {
      await rejudgeDisallowed(client as PoolClient, { taskIds: [task.id], why: `${task.task_key} ${KIND_LABEL[kind] ?? ''} 실행 거절 — 등급의 모델이 허용 목록에 없음` });
      await client.query('release savepoint claim_rejudge');
    } catch {
      await client.query('rollback to savepoint claim_rejudge');
    }
  }
  const since = await waitingSince(client, job.id);
  const now = await repo.now();
  const long = since !== null && now.getTime() - since.getTime() >= LONG_WAIT_MS;
  if (!stuck.length && !long) { await resolveClaimWait(client, job.id); return; }

  const texts = [...new Set(reasons.map(reasonText))];
  const label = `${task?.task_key ?? '작업'} ${KIND_LABEL[kind] ?? ''}`.trim();
  let message: string;
  if (stuck.length) {
    const grade = task && role ? (await repo.grades(task.id)).find((g) => g.role === role) : undefined;
    const gradeText = grade ? ` ${role === 'dev' ? '개발' : '검증'} 등급 ${grade.model_id} · ${grade.effort}:` : '';
    // 재판단을 실제로 맡긴 기록이 없으면 「맡겼습니다」라고 말하지 않는다(Codex 리뷰 P2: 요청 생성 실패를 삼키고 맡겼다고 안내했다).
    // 같은 사유의 다음 claim도 이 기록으로 판단하므로 문장이 되돌아가지 않는다. 다음 서버 기동 점검이 맡기면 그때 문장이 바뀐다.
    const asked = stuck.includes('MODEL_NOT_ALLOWED') && task && role ? (await rejudgeAsked(client, [task.id])).has(`${task.id}:${role}`) : true;
    const action = !asked && await rejudgeHeld(client)
      ? '자동 재판단을 보류했습니다(허용 해제된 모델 등급이 많아 팀장 결정이 필요합니다). 경고 목록의 「자동 재판단 보류」를 확인하세요.'
      : !asked
      ? '자동 재판단을 요청하지 못했습니다. Task 실행 등급 또는 허용 모델 설정을 확인하세요.'
      : stuck.includes('MODEL_NOT_ALLOWED')
      ? 'Planning Agent에게 허용 모델로 등급 재판단을 맡겼습니다. 재판단이 끝나면 자동으로 이어 갑니다. 재판단이 실패하거나 급하면 Task 실행 등급을 허용 모델로 바꾸거나 설정의 허용 모델을 확인하세요.'
      : 'Task 실행 등급 또는 설정(허용 모델·최저선·최대 Effort)을 확인하세요.';
    message = `팀장 확인 필요 — ${label} 실행을 시작하지 못합니다.${gradeText} ${stuck.map(reasonText).join(' ')} ${action}`;
  } else {
    message = `${label} 실행이 10분 넘게 시작하지 못하고 기다립니다. 이유: ${texts.join(' ')}`;
  }
  await upsertAlert(client, job.project_id, claimWaitKey(job.id), stuck.length ? 'warn' : 'info', {
    message, jobId: job.id, kind, needsLead: stuck.length > 0, reasons: texts, since: since?.toISOString() ?? null,
    ...(task && { taskKey: task.task_key }),
  });
}

/** Runner가 로그에 남길 시작 대기 목록(GET /api/runner/jobs/waits). 경고가 열린 job만 준다. */
export async function claimWaits(client: Pick<PoolClient, 'query'>) {
  const rows = (await client.query<{ target: Record<string, unknown> }>(
    "select target from alerts where key like 'claim-wait:%' and resolved_at is null order by created_at,id")).rows;
  return {
    items: rows.flatMap(({ target }) => typeof target.jobId === 'string' && typeof target.message === 'string' ? [{
      jobId: target.jobId, kind: typeof target.kind === 'string' ? target.kind : '', taskKey: typeof target.taskKey === 'string' ? target.taskKey : null,
      needsLead: target.needsLead === true, message: target.message, since: typeof target.since === 'string' ? target.since : null,
    }] : []),
  };
}
