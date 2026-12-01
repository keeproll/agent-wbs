import type { PoolClient } from '@awbs/db';
import { PIPELINE_OUTPUT } from '@awbs/shared';
import { PlatformError } from '../platform/errors.ts';
import { deferChange } from '../changes/events.ts';
import { LEAD, record } from '../tasks/history.ts';

/*
 * 「빌드·검사 정의」 Task의 검사 정의 변경 팀장 승인(owner 결정 2026-12-01, G L228 「.agentwbs/ 변경 시 팀장 승인」, 4.13).
 *
 * 흐름
 * 1. 산출물 이름이 `.agentwbs/pipeline.yaml`인 Task만 그 파일을 바꿀 수 있다(attempt payload pipelineTask → Runner ①).
 * 2. Runner ①은 main 정의(기본 틀일 수 있음) 대신 그 커밋의 새 정의로 실제로 실행한다. 통과한 ①의 pipelineSha가 「새 정의」다.
 * 3. 팀장이 그 정의(pipelineSha)를 승인한다. 승인은 Task 이력(kind 「검사 정의 승인」)으로 남는다(감사 기록, 표 추가 없음).
 * 4. 승인 전에는 병합 대기열에 넣지 않는다(integrationDecision). ②·병합·완료 판정은 승인한 정의를 기준 정의로 쓴다.
 * 정의를 다시 바꾸면 pipelineSha가 달라져 다시 승인해야 한다. 왜: 승인한 내용과 실제로 병합되는 정의가 같아야 한다.
 */
export const APPROVAL_KIND = '검사 정의 승인';
const ALERT_KEY = (taskId: string) => `pipeline-approval:${taskId}`;

export async function isPipelineTask(client: Pick<PoolClient, 'query'>, taskId: string): Promise<boolean> {
  return Boolean((await client.query('select 1 from task_outputs where task=$1 and name=$2 limit 1', [taskId, PIPELINE_OUTPUT])).rowCount);
}

/** 가장 최근에 승인한 정의 SHA. 없으면 null. */
export async function approvedPipelineSha(client: Pick<PoolClient, 'query'>, taskId: string): Promise<string | null> {
  return (await client.query<{ sha: string }>(`select ref->>'pipelineSha' sha from task_history where task=$1 and kind=$2 order by record_no desc limit 1`,
    [taskId, APPROVAL_KIND])).rows[0]?.sha ?? null;
}

interface TaskRow { id: string; task_key: string; project_id: string; execution_head_sha: string | null }
export interface PipelineApprovalView {
  taskKey: string; state: 'not_required' | 'waiting_check' | 'waiting_approval' | 'approved';
  pipelineSha: string | null; headSha: string | null; ciRunId: string | null; ciRunKey: string | null; pr: number | null; approvedAt: string | null;
}

/**
 * 지금 상태. 기준 커밋은 Gate와 같은 「현재 실행 head」(execution_head_sha, 없으면 마지막 시도의 head)다.
 * 그 head의 가장 최근 ①이 통과했을 때만 승인할 정의가 있다.
 */
export async function pipelineApproval(client: Pick<PoolClient, 'query'>, task: TaskRow): Promise<PipelineApprovalView> {
  const none = { pipelineSha: null, headSha: null, ciRunId: null, ciRunKey: null, pr: null, approvedAt: null };
  if (!await isPipelineTask(client, task.id)) return { taskKey: task.task_key, state: 'not_required', ...none };
  const head = task.execution_head_sha ?? (await client.query<{ head_sha: string | null }>(
    'select head_sha from task_attempts where task=$1 order by attempt_no desc limit 1', [task.id])).rows[0]?.head_sha ?? null;
  const run = head ? (await client.query<{ id: string; run_key: string; pipeline_sha: string; status: string; pr: number | null }>(
    'select id,run_key,pipeline_sha,status,pr from ci_runs where task=$1 and stage=1 and head_sha=$2 order by run_no desc limit 1', [task.id, head])).rows[0] : undefined;
  if (!run || run.status !== 'pass') return { taskKey: task.task_key, state: 'waiting_check', ...none, headSha: head };
  // 승인은 언제나 「마지막 승인 하나」에 묶인다. 완료 기준(approvedPipelineSha)도 같은 기록을 읽는다.
  // 왜: 정의를 A → B → A로 바꿨을 때 예전 A 승인을 다시 쓰면, 화면은 「승인됨」인데 완료 기준은 B라 병합이 멈춘다(Codex 리뷰 1).
  const latest = (await client.query<{ sha: string; at: string }>(`select ref->>'pipelineSha' sha,to_char(at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') at
    from task_history where task=$1 and kind=$2 order by record_no desc limit 1`, [task.id, APPROVAL_KIND])).rows[0];
  const approved = latest?.sha === run.pipeline_sha;
  return { taskKey: task.task_key, state: approved ? 'approved' : 'waiting_approval', pipelineSha: run.pipeline_sha, headSha: head,
    ciRunId: run.id, ciRunKey: run.run_key, pr: run.pr, approvedAt: approved ? latest.at : null };
}

/** 팀장 승인. 지금 승인을 기다리는 바로 그 정의(pipelineSha)만 받는다. 마지막 승인이 이미 그 정의면 그대로 돌려준다(멱등). */
export async function approvePipeline(client: PoolClient, task: TaskRow, pipelineSha: string): Promise<PipelineApprovalView> {
  const current = await pipelineApproval(client, task);
  if (current.state === 'not_required') throw new PlatformError('INVALID_TRANSITION', { reason: '검사 정의(.agentwbs/pipeline.yaml)를 맡은 「빌드·검사 정의」 Task가 아닙니다.' });
  if (current.state === 'waiting_check') throw new PlatformError('INVALID_TRANSITION', { reason: '새 검사 정의로 실행한 Task 검사 통과가 아직 없습니다. 통과한 뒤 승인하세요.' });
  if (current.pipelineSha !== pipelineSha) throw new PlatformError('INVALID_TRANSITION', { reason: '승인하려는 정의가 지금 검사를 통과한 정의와 다릅니다. 화면을 새로 고친 뒤 다시 확인하세요.' });
  if (current.state === 'approved') return current;
  await record(client, { projectId: task.project_id, taskId: task.id, actor: LEAD, kind: APPROVAL_KIND,
    text: `검사 정의(${PIPELINE_OUTPUT}) 변경 승인 — 정의 ${pipelineSha.slice(0, 7)} · Task 검사 ${current.ciRunKey ?? ''}`,
    before: null, after: null, ref: { field: 'pipelineApproval', pipelineSha, headSha: current.headSha, ciRun: current.ciRunId } });
  await resolvePipelineAlert(client, task.project_id, task.id);
  deferChange(client, task.project_id, 'task', { taskKey: task.task_key });
  return pipelineApproval(client, task);
}

/** 새 정의로 ①이 통과했는데 아직 승인이 없으면 대시보드 경고로 알린다(승인 요청). */
export async function requestPipelineApproval(client: PoolClient, taskId: string): Promise<void> {
  const task = (await client.query<TaskRow>('select id,task_key,project_id,execution_head_sha from tasks where id=$1', [taskId])).rows[0];
  if (!task) return;
  const view = await pipelineApproval(client, task);
  if (view.state !== 'waiting_approval') return;
  const written = await client.query("insert into alerts(project_id,key,severity,target) values($1,$2,'warn',$3) on conflict do nothing",
    [task.project_id, ALERT_KEY(task.id), { taskKey: task.task_key, message: `${task.task_key} 검사 정의(${PIPELINE_OUTPUT}) 변경 승인 대기 — Task 상세에서 새 정의를 확인하고 승인하세요.` }]);
  if (written.rowCount) deferChange(client, task.project_id, 'alert', { taskKey: task.task_key });
}

async function resolvePipelineAlert(client: PoolClient, projectId: string, taskId: string) {
  const resolved = await client.query('update alerts set resolved_at=clock_timestamp() where project_id=$1 and key=$2 and resolved_at is null', [projectId, ALERT_KEY(taskId)]);
  if (resolved.rowCount) deferChange(client, projectId, 'alert', {});
}
