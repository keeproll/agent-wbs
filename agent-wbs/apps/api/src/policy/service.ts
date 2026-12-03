import { execPolicyToApi, type ExecPolicyRow, type PoolClient } from '@awbs/db';
import {
  belowFloor, DEFAULT_EXEC_POLICY, effortLevel, floorOf, gradeError, overEffortCap,
  type Agent, type AttemptKind, type ModelSettings, type ResolveResult, type TaskStatus,
} from '@awbs/shared';
import { canonicalJson, ChangeBatch, deferChange, iso } from '../changes/events.ts';
import { ApiError, assertSameVersion, invalid, isUuid, json } from '../changes/http.ts';
import { requestEstimate } from '../planning/estimate.ts';
import { writeResumeRegrade } from './resume.ts';
import { capPlanningGrade, effortCap } from './effort-cap.ts';
import { floorNames } from './floor-check.ts';
import { DEFAULT_SUBAGENTS_ENABLED } from './subagents-enabled.ts';
import { resolveGrade } from '../runner/service.ts';
import { RunnerRepository } from '../runner/repository.ts';
import { touchSetting, type SettingGroup } from '../settings/version.ts';
import {
  AGENTS, catalogOf, completeOrder, gradesToRejudge, modelKey, planModelChange, ranksOf,
  type GradeRow, type ModelPut, type ModelRow, type Rejudge,
} from './rules.ts';

/**
 * 실행 정책·모델·하위 Agent 설정(G§7, contracts §2.1 `settings/*`)과 Planning 재판단 연결(G§7.2, D-29).
 * 잠금 순서: 공통 관문이 system_state를 먼저 잡는다. 설정 행을 잡은 뒤 영향받는 Task를 id 순서로 잡는다.
 * (설정 행은 다른 쓰기가 Task보다 먼저 잡지 않으므로 서로 기다리는 교착이 생기지 않는다. 생기면 DB가 40P01로 한쪽을 취소한다.)
 */

const LEAD = '팀장';
const PLANNING = 'Planning Agent';
const TERMINAL: readonly TaskStatus[] = ['done', 'cancelled'];

/** G§4.6 「Claude 개발 → Codex QA」를 기본 Workflow로 한다(milestones §1 담당 기준과 같다). */
const DEFAULT_WORKFLOW = { devAgent: 'Claude', qaAgent: 'Codex', subagentsEnabled: DEFAULT_SUBAGENTS_ENABLED } as const;

interface WorkflowJson { devAgent?: Agent; qaAgent?: Agent; subagentsEnabled?: boolean }

/** 설정 변경 이력(Task와 무관한 전역 이력, task=null). 이력 화면의 「유형=설정」으로 보인다. */
async function settingsHistory(client: PoolClient, changes: ChangeBatch, text: string, before: unknown, after: unknown, key: SettingGroup): Promise<void> {
  await touchSetting(client, key);
  const project = (await client.query<{ id: string }>('select id from projects')).rows[0]?.id ?? null;
  await client.query("insert into task_history(project_id,at,actor,task,kind,text,before,after,ref) values($1,clock_timestamp(),$2,null,'설정',$3,$4::jsonb,$5::jsonb,$6::jsonb)",
    [project, LEAD, text, json(before), json(after), JSON.stringify({ key })]);
  changes.add(project, 'settings', { key });
}

/** Task 이력(추가 전용). 시각은 그 Task의 현재 버전보다 늦게 둔다(M2-02 `record`와 같은 규칙). */
async function taskHistory(client: PoolClient, input: { projectId: string; taskId: string; actor: string; text: string; before: unknown; after: unknown; ref: Record<string, unknown> }) {
  await client.query(
    `insert into task_history(project_id,at,actor,task,kind,text,before,after,ref)
     values($1,greatest(clock_timestamp(),(select updated_at+interval '1 microsecond' from tasks where id=$2)),$3,$2,'실행 등급',$4,$5::jsonb,$6::jsonb,$7::jsonb)`,
    [input.projectId, input.taskId, input.actor, input.text, json(input.before), json(input.after), JSON.stringify(input.ref)],
  );
}

/** 등급이 바뀌면 Task 버전을 올린다(contracts §1.3 「등급」은 tasks.updatedAt). 갱신 트리거가 단조 증가를 보장한다. */
async function touchTask(client: PoolClient, changes: ChangeBatch, projectId: string, taskId: string, taskKey: string): Promise<void> {
  await client.query('update tasks set updated_at=clock_timestamp() where id=$1', [taskId]);
  changes.add(projectId, 'task', { taskKey });
}

/* ───────────── 실행 정책 ───────────── */

interface ExecRow extends ExecPolicyRow { updated_at: string; live_inject: boolean }
const EXEC_COLUMNS = `on_usage,low_pct,on_rework,esc_notify,floors,live_inject,auto_retry_limit,auto_rework_limit,${iso('settings_version')} as updated_at`;

async function execRow(client: PoolClient, lock = false): Promise<ExecRow> {
  const row = (await client.query<ExecRow>(`select ${EXEC_COLUMNS} from exec_policy where singleton${lock ? ' for update' : ''}`)).rows[0];
  if (!row) throw new ApiError('UNAVAILABLE', {}, [], '실행 정책 초기값이 없습니다. system seed를 실행하세요.');
  return row;
}

const execView = (row: ExecRow) => ({ ...execPolicyToApi(row, DEFAULT_EXEC_POLICY), updatedAt: row.updated_at });

export async function getExecPolicy(client: PoolClient) { return execView(await execRow(client)); }

export interface ExecPolicyPut {
  updatedAt: string | null; onUsage: 'wait' | 'down'; lowPct: number; onRework: 'same' | 'up1' | 'top'; notifyAt: number;
  floors: { verifyGeDev: boolean; dbHigh: boolean }; autoRetryLimit: number; autoReworkLimit: number;
}

/** 실행 정책 저장(G§7.3). 최저선이 바뀌면 그 아래가 된 등급을 Planning 재판단에 맡긴다(P `normRuns` 「최저선 변경」). */
export async function putExecPolicy(client: PoolClient, body: ExecPolicyPut) {
  const changes = new ChangeBatch();
  const row = await execRow(client, true);
  await assertSameVersion(client, row.updated_at, body.updatedAt, { current: execView(row) });
  const before = execPolicyToApi(row, DEFAULT_EXEC_POLICY);
  await client.query('update exec_policy set on_usage=$1,low_pct=$2,on_rework=$3,esc_notify=$4,floors=$5::jsonb,auto_retry_limit=$6,auto_rework_limit=$7 where singleton',
    [body.onUsage, body.lowPct, body.onRework, body.notifyAt, JSON.stringify(body.floors), body.autoRetryLimit, body.autoReworkLimit]);
  const after = { onUsage: body.onUsage, lowPct: body.lowPct, onRework: body.onRework, notifyAt: body.notifyAt, floors: body.floors, autoRetryLimit: body.autoRetryLimit, autoReworkLimit: body.autoReworkLimit };
  const changed = (Object.keys(after) as (keyof typeof after)[]).filter((key) => canonicalJson(before[key]) !== canonicalJson(after[key]));
  if (changed.length) await settingsHistory(client, changes, `실행 정책 변경 — ${changed.join('·')}`, before, after, 'exec-policy');
  if (changed.includes('floors')) {
    const floorText = `최저선 변경 — 검증≥개발 ${body.floors.verifyGeDev ? '적용' : '해제'}, DB·Migration 높음 이상 ${body.floors.dbHigh ? '적용' : '해제'}`;
    const { grades, catalogs } = await gradeState(client);
    const targets = gradesToRejudge(grades, catalogs, body.floors).filter((item) => item.reason === 'BELOW_FLOOR');
    await requestRejudge(client, changes, targets, 'floor_changed', floorText);
  }
  await changes.emit(client);
  return getExecPolicy(client);
}

/* ───────────── Agent 역할·기본 Workflow ───────────── */

interface AppRow { workflow: WorkflowJson | null; heartbeat_seconds: number; heartbeat_misses: number; model_settings: ModelSettings; workflow_version: string; models_version: string; subagents_version: string }

async function appRow(client: PoolClient, lock = false): Promise<AppRow> {
  const row = (await client.query<AppRow>(`select workflow,heartbeat_seconds,heartbeat_misses,model_settings,${iso('workflow_version')} workflow_version,${iso('models_version')} models_version,${iso('subagents_version')} subagents_version from app_settings where singleton${lock ? ' for update' : ''}`)).rows[0];
  if (!row) throw new ApiError('UNAVAILABLE', {}, [], '앱 설정 초기값이 없습니다. system seed를 실행하세요.');
  return row;
}

const workflowOf = (row: AppRow) => ({ ...DEFAULT_WORKFLOW, ...(row.workflow ?? {}) });

export async function getWorkflow(client: PoolClient) {
  const app = await appRow(client);
  const wf = workflowOf(app);
  // Q-07: CLI 실측 전에는 예전에 저장된 true도 사용하지 않는다(owner 2026-11-27 아이템 18).
  return { devAgent: wf.devAgent, qaAgent: wf.qaAgent, liveInject: false as const, heartbeatSeconds: app.heartbeat_seconds, missedHeartbeats: app.heartbeat_misses, updatedAt: app.workflow_version };
}

export interface WorkflowPut { updatedAt: string | null; devAgent: Agent; qaAgent: Agent; liveInject: boolean; heartbeatSeconds: number; missedHeartbeats: number }

/** 기본 담당 Agent·실행 중 전달·heartbeat 주기 저장. 기본 담당은 새 Task에 쓰고 기존 Task는 바꾸지 않는다. */
export async function putWorkflow(client: PoolClient, body: WorkflowPut) {
  if (body.liveInject) throw invalid([{ path: 'liveInject', rule: 'const', message: '실행 중 전달은 준비 중입니다. 메시지는 다음 실행 때 전달됩니다.' }]);
  const app = await appRow(client, true);
  const before = await getWorkflow(client);
  await assertSameVersion(client, app.workflow_version, body.updatedAt, { current: before });
  await client.query('update app_settings set workflow=$1::jsonb,heartbeat_seconds=$2,heartbeat_misses=$3 where singleton',
    [JSON.stringify({ ...workflowOf(app), devAgent: body.devAgent, qaAgent: body.qaAgent }), body.heartbeatSeconds, body.missedHeartbeats]);
  await client.query('update exec_policy set live_inject=$1 where singleton and live_inject is distinct from $1', [body.liveInject]);
  const pick = (v: Omit<WorkflowPut, 'updatedAt'>) => ({ devAgent: v.devAgent, qaAgent: v.qaAgent, liveInject: v.liveInject, heartbeatSeconds: v.heartbeatSeconds, missedHeartbeats: v.missedHeartbeats });
  const was = pick(before);
  const now = pick(body);
  const changes = new ChangeBatch();
  if (JSON.stringify(was) !== JSON.stringify(now)) await settingsHistory(client, changes, 'Agent 역할·기본 Workflow 변경', was, now, 'workflow');
  await changes.emit(client);
  return getWorkflow(client);
}

/* ───────────── 모델 ───────────── */

interface AgentModelRow { id: string; agent: Agent; model_id: string; allowed: boolean; is_new: boolean; report: { label?: string; efforts?: string[] | null; available?: boolean } | null; updated_at: string }

async function modelRows(client: PoolClient, lock = false): Promise<AgentModelRow[]> {
  return (await client.query<AgentModelRow>(`select id,agent,model_id,allowed,is_new,report,${iso('updated_at')} as updated_at from agent_models order by id${lock ? ' for update' : ''}`)).rows;
}

const toModel = (row: AgentModelRow): ModelRow & { available: boolean } => ({
  agent: row.agent, modelId: row.model_id, label: typeof row.report?.label === 'string' ? row.report.label : row.model_id,
  allowed: row.allowed, isNew: row.is_new, efforts: Array.isArray(row.report?.efforts) ? row.report.efforts : null,
  available: row.report?.available !== false,
});

function modelsView(app: AppRow, rows: readonly AgentModelRow[]) {
  const models = rows.map(toModel);
  const settings = app.model_settings;
  const order = completeOrder(settings, models);
  const ranks = ranksOf(order);
  return {
    rankOrder: order, codexFamilyOrder: settings.codexFamilyOrder, claudeModels: settings.claudeModels,
    models: models
      .map((m) => ({
        agent: m.agent, id: m.modelId, label: m.label, rank: ranks.get(modelKey(m.agent, m.modelId)) ?? 0, allowed: m.allowed, isNew: m.isNew,
        available: m.available,
        efforts: m.efforts === null ? null : m.efforts.map((key) => ({ key, level: effortLevel(m.agent, m.modelId, key) })),
      }))
      .sort((a, b) => a.agent.localeCompare(b.agent) || b.rank - a.rank),
    updatedAt: app.models_version,
  };
}

export async function getModels(client: PoolClient) { return modelsView(await appRow(client), await modelRows(client)); }

/**
 * 허용 모델·순서·Claude 모델 목록 저장(G§7.1 ①, owner 2026-11-26 아이템 8).
 * 허용을 해제하면 그 모델을 쓰던 Task 등급을 Planning Agent가 다시 판단한다(G§7.2, 고정 Task 포함·이력 남김).
 * 재판단 전에는 그 Task를 재개하지 않는다(D-29) — run-grade가 MODEL_NOT_ALLOWED로 거절한다.
 */
export async function putModels(client: PoolClient, body: ModelPut & { updatedAt: string | null }) {
  const changes = new ChangeBatch();
  const app = await appRow(client, true);
  const rows = await modelRows(client, true);
  await assertSameVersion(client, app.models_version, body.updatedAt, { current: modelsView(app, rows) });
  const plan = planModelChange(rows.map(toModel), app.model_settings, body);
  if (plan.errors.length) throw invalid(plan.errors);
  for (const row of rows) {
    const next = plan.rows.find((r) => r.agent === row.agent && r.modelId === row.model_id);
    const rank = plan.ranks.get(modelKey(row.agent, row.model_id)) ?? null;
    await client.query('update agent_models set allowed=$2,is_new=$3,rank=$4 where id=$1 and (allowed,is_new,rank) is distinct from ($2,$3,$4)',
      [row.id, next?.allowed ?? row.allowed, next?.isNew ?? row.is_new, rank]);
  }
  await client.query('update app_settings set model_settings=$1::jsonb where singleton and model_settings is distinct from $1::jsonb', [JSON.stringify(plan.settings)]);
  const changedAllowed = plan.rows.filter((r) => rows.some((o) => o.agent === r.agent && o.model_id === r.modelId && o.allowed !== r.allowed));
  const orderChanged = canonicalJson(plan.settings) !== canonicalJson({ ...app.model_settings, rankOrder: completeOrder(app.model_settings, rows.map(toModel)) });
  if (changedAllowed.length || orderChanged) {
    const text = [
      ...changedAllowed.map((r) => `${r.agent} ${r.modelId} ${r.allowed ? '허용' : '허용 해제'}`),
      ...(orderChanged ? ['모델 순서·목록 변경'] : []),
    ].join(', ');
    await settingsHistory(client, changes, `허용 모델 변경 — ${text}`, { allowed: rows.filter((r) => r.allowed).map((r) => modelKey(r.agent, r.model_id)), settings: app.model_settings },
      { allowed: plan.rows.filter((r) => r.allowed).map((r) => modelKey(r.agent, r.modelId)), settings: plan.settings }, 'models');
  }
  if (plan.disallowed.length) {
    const { grades } = await gradeState(client);
    const catalogs = Object.fromEntries(AGENTS.map((agent) => [agent, catalogOf(agent, plan.rows, plan.ranks)])) as Record<Agent, ReturnType<typeof catalogOf>>;
    const floors = (await execRow(client)).floors;
    const targets = gradesToRejudge(grades, catalogs, floors).filter((item) => item.reason === 'MODEL_NOT_ALLOWED');
    const why = plan.disallowed.map((m) => `${m.agent} 허용 모델 변경 — ${m.modelId} 허용 해제`).join(', ');
    await requestRejudge(client, changes, targets, 'model_disallowed', why);
  }
  await changes.emit(client);
  return getModels(client);
}

/* ───────────── 등급 상태와 재판단 ───────────── */

interface GradeDbRow {
  task: string; task_key: string; project_id: string; status: TaskStatus; role: 'dev' | 'qa'; agent: Agent; model_id: string; effort: string; locked: boolean;
  primary_domain: string; related_domains: string[]; dev_model: string | null; dev_effort: string | null; assignee: Agent;
}

/** 진행 전·중 Task의 역할별 등급과 지금 카탈로그(완료·취소·삭제 Task 제외). */
async function gradeState(client: PoolClient) {
  const rows = (await client.query<GradeDbRow>(
    `select g.task,t.task_key,t.project_id,t.status,g.role,case g.role when 'dev' then t.assignee_agent else t.verifier_agent end as agent,
       g.model_id,g.effort,g.locked,t.primary_domain,t.related_domains::text[] as related_domains,t.assignee_agent as assignee,
       d.model_id as dev_model,d.effort as dev_effort
     from task_grades g join tasks t on t.id=g.task left join task_grades d on d.task=g.task and d.role='dev'
     where t.deleted_at is null and t.status not in ('done','cancelled') order by t.id,g.role`,
  )).rows;
  const grades: (GradeRow & { projectId: string })[] = rows.map((r) => ({
    taskId: r.task, taskKey: r.task_key, projectId: r.project_id, status: r.status, role: r.role, agent: r.agent, modelId: r.model_id, effort: r.effort,
    locked: r.locked, primaryDomain: r.primary_domain, relatedDomains: r.related_domains,
    devLevel: r.dev_model && r.dev_effort ? effortLevel(r.assignee, r.dev_model, r.dev_effort) : null,
  }));
  const app = await appRow(client);
  const models = (await modelRows(client)).map(toModel);
  const ranks = ranksOf(completeOrder(app.model_settings, models));
  const catalogs = Object.fromEntries(AGENTS.map((agent) => [agent, catalogOf(agent, models, ranks)])) as Record<Agent, ReturnType<typeof catalogOf>>;
  return { grades, catalogs };
}

export type RejudgeCode = 'model_disallowed' | 'floor_changed' | 'subagent_disallowed';

/**
 * Planning Agent에게 다시 판단을 맡긴다(조정자 승인 기본안 2026-11-26).
 * 1) 영향받는 Task를 id 순서로 잠근다. 2) 팀장 고정 등급은 고정을 풀고 이력을 남긴다(G§7.2 「고정 Task 포함」).
 * 3) Task마다 「재판단 필요」 이력. 4) 재판단 작업(job kind=estimate) 1개에 대상 Task·역할을 싣는다.
 * 결과(새 등급)는 Planning 보고가 `applyRegrade`로 저장한다(submitTaskPlan 라우트는 M2-07/M5 몫).
 */
async function requestRejudge(client: PoolClient, changes: ChangeBatch, targets: readonly (Rejudge | { taskId: string; taskKey: string; role: 'dev' | 'qa'; grade?: undefined; locked?: undefined; reason: 'SUBAGENT_NOT_ALLOWED' })[], code: RejudgeCode, why: string, actor = LEAD): Promise<string | null> {
  if (!targets.length) return null;
  const taskIds = [...new Set(targets.map((t) => t.taskId))].sort();
  const locked = (await client.query<{ id: string; project_id: string; task_key: string }>('select id,project_id,task_key from tasks where id=any($1::uuid[]) order by id for update', [taskIds])).rows;
  const projectOf = new Map(locked.map((t) => [t.id, t.project_id]));
  for (const target of targets) {
    const projectId = projectOf.get(target.taskId);
    if (!projectId) continue;
    const ref = { taskKey: target.taskKey, role: target.role, rejudge: code };
    if (target.grade && target.locked) {
      await client.query('update task_grades set locked=false,locked_by=null where task=$1 and role=$2', [target.taskId, target.role]);
      await taskHistory(client, { projectId, taskId: target.taskId, actor, ref,
        text: `${target.role === 'dev' ? '개발' : '검증'} 등급 — ${why} — 고정 등급의 모델이 허용 목록에서 빠짐, 고정 해제 후 Planning Agent 재판단`,
        before: { ...target.grade, locked: true }, after: { ...target.grade, locked: false } });
    } else {
      await taskHistory(client, { projectId, taskId: target.taskId, actor, ref,
        text: `${target.role === 'dev' ? '개발' : '검증'} ${target.grade ? '등급' : '하위 Agent 지정'} — ${why} — Planning Agent 재판단 필요`,
        before: target.grade ? { ...target.grade, locked: false } : null, after: null });
    }
  }
  for (const task of locked) {
    if (targets.some((t) => t.taskId === task.id && t.locked)) await touchTask(client, changes, task.project_id, task.id, task.task_key);
  }
  const byTask = new Map<string, { taskKey: string; roles: Set<string>; projectId: string }>();
  for (const target of targets) {
    const projectId = projectOf.get(target.taskId);
    if (!projectId) continue;
    const entry = byTask.get(target.taskId) ?? { taskKey: target.taskKey, roles: new Set<string>(), projectId };
    entry.roles.add(target.role);
    byTask.set(target.taskId, entry);
  }
  const groups = [...byTask.values()].sort((a, b) => a.taskKey.localeCompare(b.taskKey));
  const projectId = groups[0]?.projectId ?? null;
  const epoch = (await client.query<{ epoch: number }>('select epoch from system_state where id=1')).rows[0]?.epoch ?? 0;
  if (!projectId) throw new Error('재판단 프로젝트가 없습니다.');
  const jobId = await requestEstimate(client, projectId, [...byTask.keys()], { reason: code, trigger: why, targets: groups.map((g) => ({ taskKey: g.taskKey, roles: [...g.roles].sort() })) }, epoch, `rejudge:${crypto.randomUUID()}`);
  changes.add(projectId, 'planning', { key: 'rejudge' });
  return jobId;
}

/** 지금 등급(모델·Effort·effective_from 이후)에 허용 해제 재판단(model_disallowed)을 이미 맡긴 Task·역할(`<task id>:<role>`). */
export async function rejudgeAsked(client: Pick<PoolClient, 'query'>, taskIds: readonly string[]): Promise<Set<string>> {
  return new Set((await client.query<{ task: string; role: string }>(
    `select g.task::text as task,g.role::text as role from task_grades g
     where g.task=any($1::uuid[]) and exists(select 1 from task_history h where h.task=g.task and h.kind='실행 등급'
       and h.ref->>'role'=g.role::text and h.ref->>'rejudge'='model_disallowed' and h.at>=g.effective_from
       and h.before->>'modelId'=g.model_id and h.before->>'effort'=g.effort)`,
    [taskIds])).rows.map((row) => `${row.task}:${row.role}`));
}

/**
 * 아직 재판단을 맡기지 않은 허용 밖 등급을 찾아 Planning 재판단(model_disallowed)을 맡긴다(2026-12-03 reverify-stuck).
 * 왜: putModels는 「해제하는 그 순간」 있던 등급만 재판단에 넘긴다. 해제 뒤에 저장된 등급(초기 WBS 승인 등)은
 * 영영 재판단되지 않아 claim이 MODEL_NOT_ALLOWED로 끝없이 거절했다(운영 QA 등급 104건 gpt-6.1-sol).
 * 가이드 G§7.2 「허용을 해제하면 그 모델을 쓰던 Task는 다른 허용 모델로 다시 판단」을 해제 뒤 생긴 등급에도 적용한다.
 * - 같은 등급(Task·역할·모델·Effort, 그 등급이 정해진 뒤)에 재판단을 이미 맡겼으면 다시 맡기지 않는다(유료 호출 반복 방지).
 *   재판단이 실패해 등급이 그대로면 claim 경고(「팀장 확인 필요」)로 팀장이 고친다.
 * - 대상 전체를 job 하나(estimate)에 싣는다. 서버 기동·초기 WBS 승인·claim 거절이 부른다.
 */
export async function rejudgeDisallowed(client: PoolClient, options: { taskIds?: readonly string[]; why: string; force?: boolean }): Promise<{ jobId: string | null; targets: number; held?: number }> {
  // 허용 모델 저장(putModels)과 같은 행을 먼저 잡아 동시에 같은 등급을 두 번 맡기지 않는다.
  await appRow(client, true);
  const pending = await pendingDisallowed(client);
  // 대량이면 자동으로 맡기지 않는다(Codex 재리뷰). claim은 Task 하나씩 부르므로 범위가 아니라 전체 미요청 수로 판단한다.
  if (!options.force && rejudgeTaskCount(pending) > AUTO_REJUDGE_MAX_TASKS) {
    await holdRejudge(client, pending);
    return { jobId: null, targets: 0, held: pending.length };
  }
  await releaseRejudgeHold(client);
  const targets = options.taskIds ? pending.filter((item) => options.taskIds?.includes(item.taskId)) : pending;
  if (!targets.length) return { jobId: null, targets: 0 };
  const changes = new ChangeBatch();
  const jobId = await requestRejudge(client, changes, targets, 'model_disallowed', options.why, '시스템');
  await changes.emit(client);
  return { jobId, targets: targets.length };
}

/**
 * 초기 WBS 승인 때: 초안 등록 뒤 최저선이 바뀌어 최저선 아래가 된 등급을 최저선 재판단(floor_changed)에 맡긴다(2026-12-03 운영 TASK-0004).
 * 최저선 변경(putExecPolicy)과 같은 규칙이다. 대량(AUTO_REJUDGE_MAX_TASKS 초과)이면 자동으로 맡기지 않고 held로 돌려준다.
 */
export async function rejudgeBelowFloor(client: PoolClient, options: { taskIds: readonly string[]; why: string }): Promise<{ jobId: string | null; targets: number; held?: number }> {
  const { grades, catalogs } = await gradeState(client);
  const scoped = grades.filter((g) => options.taskIds.includes(g.taskId));
  const targets = gradesToRejudge(scoped, catalogs, (await execRow(client)).floors).filter((item) => item.reason === 'BELOW_FLOOR');
  if (!targets.length) return { jobId: null, targets: 0 };
  if (rejudgeTaskCount(targets) > AUTO_REJUDGE_MAX_TASKS) return { jobId: null, targets: 0, held: targets.length };
  const changes = new ChangeBatch();
  const jobId = await requestRejudge(client, changes, targets, 'floor_changed', options.why, '시스템');
  await changes.emit(client);
  return { jobId, targets: targets.length };
}

/* ───────────── 대량 자동 재판단 보류(Codex 재리뷰 2026-12-03) ───────────── */

/**
 * 자동 재판단(서버 기동·claim 거절·초기 WBS 승인)이 한 번에 맡길 수 있는 Task 수의 상한. 넘으면 job을 만들지 않고 팀장 결정을 받는다.
 * 왜 10: 재판단 job 하나의 유료 호출은 추정 2회 + Task마다 1회라, 10개면 12회(형식 수정까지 24회)로 평소 Planning 작업 한 번과 비슷한 규모다.
 * 그보다 많으면 사고(운영: 설계 문서 예시 모델이 104건에 들어감)일 가능성이 커서, 106~212회 같은 지출을 사람 결정 없이 예약하지 않는다.
 * 설정 값으로 두지 않는다: 안전 장치이고, 넘으면 관리 명령으로 명시적으로 진행할 수 있다.
 * 팀장이 설정 화면에서 모델 허용을 해제하는 명시적 경로(putModels)는 이 상한을 쓰지 않는다(팀장 결정 자체이므로).
 */
export const AUTO_REJUDGE_MAX_TASKS = 10;
export const REJUDGE_HOLD_KEY = 'rejudge-hold:model_disallowed';

/** 허용 해제 모델을 쓰는데 아직 재판단을 맡기지 않은 등급(전체). */
export async function pendingDisallowed(client: PoolClient): Promise<Rejudge[]> {
  const { grades, catalogs } = await gradeState(client);
  const found = gradesToRejudge(grades, catalogs, (await execRow(client)).floors).filter((item) => item.reason === 'MODEL_NOT_ALLOWED');
  if (!found.length) return [];
  const asked = await rejudgeAsked(client, [...new Set(found.map((item) => item.taskId))]);
  return found.filter((item) => !asked.has(`${item.taskId}:${item.role}`));
}

export const rejudgeTaskCount = (items: readonly { taskId: string }[]) => new Set(items.map((item) => item.taskId)).size;

/** 재판단 유료 호출 예상: 추정 2회(두 Agent) + Task마다 등급 판단 1회. 형식 수정이 붙으면 최대 2배. */
export const rejudgeCalls = (tasks: number) => ({ min: 2 + tasks, max: 2 * (2 + tasks) });

async function holdRejudge(client: PoolClient, pending: readonly Rejudge[]) {
  const tasks = rejudgeTaskCount(pending);
  const calls = rejudgeCalls(tasks);
  const message = `팀장 확인 필요 — 허용 해제된 모델 등급 ${String(pending.length)}건(Task ${String(tasks)}개)의 자동 재판단을 보류했습니다. `
    + `재판단하면 유료 호출이 약 ${String(calls.min)}~${String(calls.max)}회 생깁니다. `
    + '관리 명령으로 재판단(task-grades rejudge-disallowed --apply) 또는 같은 Agent 허용 모델로 대체(task-grades replace-model)를 선택하세요.';
  const project = (await client.query<{ project_id: string }>('select project_id from tasks where id=$1', [pending[0]?.taskId])).rows[0]?.project_id ?? null;
  const open = (await client.query<{ id: string; target: { message?: string } | null }>(
    'select id,target from alerts where project_id is not distinct from $1 and key=$2 and resolved_at is null for update', [project, REJUDGE_HOLD_KEY])).rows[0];
  const target = JSON.stringify({ message, grades: pending.length, tasks, calls });
  if (open) {
    if (open.target?.message === message) return;
    await client.query("update alerts set severity='warn',target=$2::jsonb,acknowledged_at=null where id=$1", [open.id, target]);
    deferChange(client, project, 'alert', { id: open.id });
    return;
  }
  const id = (await client.query<{ id: string }>("insert into alerts(project_id,key,severity,target) values($1,$2,'warn',$3::jsonb) on conflict do nothing returning id",
    [project, REJUDGE_HOLD_KEY, target])).rows[0]?.id;
  if (id) deferChange(client, project, 'alert', { id });
}

async function releaseRejudgeHold(client: Pick<PoolClient, 'query'>) {
  const rows = (await client.query<{ id: string; project_id: string | null }>(
    'update alerts set resolved_at=clock_timestamp() where key=$1 and resolved_at is null returning id,project_id', [REJUDGE_HOLD_KEY])).rows;
  for (const row of rows) deferChange(client, row.project_id, 'alert', { id: row.id });
}

/** 대량 자동 재판단 보류 경고가 열려 있는지(claim 경고 문장이 쓴다). */
export async function rejudgeHeld(client: Pick<PoolClient, 'query'>): Promise<boolean> {
  return ((await client.query('select 1 from alerts where key=$1 and resolved_at is null limit 1', [REJUDGE_HOLD_KEY])).rowCount ?? 0) > 0;
}

/* ───────────── 허용 해제 모델의 1회 일괄 대체(owner 결정 2026-12-03) ───────────── */

export const BULK_REPLACE_ACTOR = '시스템(owner 결정)';

export interface ReplaceModelInput { agent: Agent; from: string; to: string; reason: string; raiseToFloor?: boolean }
export interface ReplaceModelResult {
  changed: { taskKey: string; role: 'dev' | 'qa'; effort: string }[];
  /** --raise-to-floor로 최저선까지 올린 등급(원래 Effort → 올린 Effort, 최저선 사유 코드). */
  raised: { taskKey: string; role: 'dev' | 'qa'; from: string; to: string; reasons: string[] }[];
  skippedLocked: { taskKey: string; role: 'dev' | 'qa'; effort: string }[];
}

/**
 * 허용 해제된 모델(from)을 쓰는 등급을 같은 Agent의 허용 모델(to)로, Effort는 그대로 바꾼다. 관리 명령 `task-grades replace-model`이 부른다.
 * 왜: 운영 QA 등급 104건(gpt-6.1-sol)은 Planning 판단이 아니라 설계 문서 예시 값이었다. owner가 이 1회에 한해 재판단(유료) 대신
 * 결정론적 대체를 정했다(2026-12-03). 앞으로의 허용 해제는 그대로 재판단(rejudgeDisallowed, G§7.2) 경로를 쓴다.
 * - 팀장 고정 등급·다른 모델·완료·취소·삭제 Task는 건드리지 않는다. 고정 등급은 건너뛴 목록으로 돌려준다.
 * - from은 보고됐고 미허용, to는 보고됐고 허용이어야 하며, 바꾼 등급마다 Effort가 to에서 보고된 단계이고 최저선을 지켜야 한다.
 * - 실행 중(임대·시작·정리 대기)인 job이 있거나, 대상 Task에 끝나지 않은 재판단·추정(estimate) job이 있으면 거부한다.
 * - 재추정·재판단 job을 만들지 않는다(유료 호출 0회, owner 결정). Task 이력(실행 등급)과 설정 이력에 사유·행위자를 남긴다.
 * 거부는 ApiError(VALIDATION_FAILED·INVALID_TRANSITION)의 message로 알린다. 부르는 쪽이 트랜잭션을 되돌리면 dry-run이 된다.
 */
export async function replaceDisallowedModel(client: PoolClient, input: ReplaceModelInput): Promise<ReplaceModelResult> {
  const refuse = (message: string, code: 'VALIDATION_FAILED' | 'INVALID_TRANSITION' = 'VALIDATION_FAILED') => new ApiError(code, {}, [], message);
  if (input.from === input.to) throw refuse('--from과 --to가 같습니다.');
  // 허용 모델 저장(putModels)·재판단 요청(rejudgeDisallowed)과 같은 설정 행을 먼저 잡는다(잠금 순서: 설정 행 → Task id 순).
  await appRow(client, true);
  const models = await modelRows(client);
  const row = (modelId: string) => models.find((m) => m.agent === input.agent && m.model_id === modelId);
  const from = row(input.from);
  const to = row(input.to);
  if (!from) throw refuse(`${input.agent} 모델 ${input.from}은(는) Runner가 보고한 적이 없습니다.`);
  if (from.allowed) throw refuse(`${input.agent} 모델 ${input.from}은(는) 아직 허용 모델입니다. 허용 해제된 모델만 대체합니다.`);
  if (!to) throw refuse(`${input.agent} 모델 ${input.to}은(는) Runner가 보고한 적이 없습니다.`);
  if (!to.allowed) throw refuse(`${input.agent} 모델 ${input.to}은(는) 허용 모델이 아닙니다. 설정 → 허용 모델에서 먼저 허용하세요.`);
  const running = Number((await client.query<{ n: string }>("select count(*) n from runner_jobs where state in ('leased','started','reconcile')")).rows[0]?.n ?? 0);
  if (running) throw refuse(`실행 중(임대·시작·정리 대기)인 job이 ${String(running)}개 있습니다. 모두 끝난 뒤 다시 실행하세요.`, 'INVALID_TRANSITION');

  const { grades, catalogs } = await gradeState(client);
  const matched = grades.filter((g) => g.agent === input.agent && g.modelId === input.from);
  const skippedLocked = matched.filter((g) => g.locked);
  const targets = matched.filter((g) => !g.locked);
  const view = (g: GradeRow) => ({ taskKey: g.taskKey, role: g.role, effort: g.effort });
  if (!targets.length) return { changed: [], raised: [], skippedLocked: skippedLocked.map(view) };

  const open = (await client.query<{ task_key: string }>(
    `select distinct t.task_key from runner_jobs j cross join lateral jsonb_array_elements(coalesce(j.payload->'tasks','[]'::jsonb)) e join tasks t on t.task_key=e->>'taskKey'
     where j.kind='estimate' and j.state not in ('done','failed','cancelled') and t.id=any($1::uuid[]) order by 1`, [targets.map((g) => g.taskId)])).rows.map((r) => r.task_key);
  if (open.length) throw refuse(`재판단·추정 job이 끝나지 않은 Task가 있습니다(${open.slice(0, 5).join(', ')}${open.length > 5 ? ` 외 ${String(open.length - 5)}개` : ''}). 끝난 뒤 다시 실행하세요.`, 'INVALID_TRANSITION');

  const floors = (await execRow(client)).floors;
  const cap = effortCap();
  // 같은 Task의 개발 등급을 먼저 정해야 검증 등급의 「검증 ≥ 개발」 최저선을 바뀐 개발 등급으로 본다.
  const ordered = [...targets].sort((a, b) => a.taskKey.localeCompare(b.taskKey) || (a.role === 'dev' ? -1 : 1) - (b.role === 'dev' ? -1 : 1));
  const plan = new Map<GradeRow, string>();
  const raised: ReplaceModelResult['raised'] = [];
  const problems: string[] = [];
  const label = (g: GradeRow, effort: string) => `${g.taskKey} ${g.role === 'dev' ? '개발' : '검증'} ${input.to} · ${effort}`;
  for (const g of ordered) {
    const grade = { modelId: input.to, effort: g.effort };
    const error = gradeError(catalogs[input.agent], grade);
    if (error) { problems.push(`${label(g, g.effort)}: ${error === 'EFFORT_NOT_REPORTED' ? `${input.to}에서 보고된 Effort가 아닙니다` : `실행에 쓸 수 없는 등급입니다(${error})`}`); continue; }
    // 최대 Effort 상한(B-5)을 넘으면 실행이 EFFORT_LIMIT로 거절된다(Codex 재리뷰). --keep-effort이므로 몰래 낮추지 않고 거부한다.
    if (overEffortCap(input.agent, grade, cap)) { problems.push(`${label(g, g.effort)}: 최대 Effort 상한(${cap})을 넘습니다`); continue; }
    const devGrade = g.role === 'qa' ? targets.find((d) => d.taskId === g.taskId && d.role === 'dev') : undefined;
    const devLevel = devGrade && plan.has(devGrade) ? effortLevel(input.agent, input.to, plan.get(devGrade) ?? '') : g.devLevel;
    const floor = floorOf(g.role, { primaryDomain: g.primaryDomain, relatedDomains: g.relatedDomains, devLevel }, floors);
    const below = belowFloor(input.agent, { ...grade, locked: false }, floor);
    if (below === false) { plan.set(g, g.effort); continue; }
    // --raise-to-floor(2026-12-03 운영 TASK-0004): 최저선이 요구할 때만, 대체 모델이 보고한 Effort 중 최저선을 지키는 가장 낮은 단계로 올린다.
    const level = floor?.level;
    const up = input.raiseToFloor && below === true && level !== undefined
      ? catalogs[input.agent].models.find((m) => m.modelId === input.to)?.efforts
        .filter((e) => (effortLevel(input.agent, input.to, e) ?? 0) >= level && !overEffortCap(input.agent, { modelId: input.to, effort: e }, cap) && !gradeError(catalogs[input.agent], { modelId: input.to, effort: e }))
        .sort((a, b) => (effortLevel(input.agent, input.to, a) ?? 0) - (effortLevel(input.agent, input.to, b) ?? 0))[0]
      : undefined;
    if (up) { plan.set(g, up); raised.push({ taskKey: g.taskKey, role: g.role, from: g.effort, to: up, reasons: floor?.reasons ?? [] }); continue; }
    problems.push(`${label(g, g.effort)}: ${input.raiseToFloor && below === true
      ? `최저선(${floorNames(floor?.reasons ?? [])})을 지키는 Effort가 ${input.to}에 없거나 최대 Effort 상한(${cap})을 넘습니다`
      : `최저선 아래이거나 최저선을 판정할 수 없습니다${below === true ? '(--raise-to-floor로 최저선까지 올릴 수 있습니다)' : ''}`}`);
  }
  if (problems.length) throw refuse(`대체하면 실행할 수 없는 등급이 ${String(problems.length)}개 있어 아무것도 바꾸지 않았습니다.\n${problems.slice(0, 10).join('\n')}`);

  const taskIds = [...new Set(targets.map((g) => g.taskId))].sort();
  const locked = new Map((await client.query<{ id: string; project_id: string; task_key: string }>(
    'select id,project_id,task_key from tasks where id=any($1::uuid[]) and deleted_at is null order by id for update', [taskIds])).rows.map((t) => [t.id, t]));
  const changes = new ChangeBatch();
  const changed: GradeRow[] = [];
  for (const g of ordered) {
    const task = locked.get(g.taskId);
    const effort = plan.get(g) ?? g.effort;
    const lift = raised.find((r) => r.taskKey === g.taskKey && r.role === g.role);
    const how = lift ? `Effort ${lift.from} → ${lift.to} 최저선 맞춤` : 'Effort 그대로';
    // 잠그는 사이 바뀐 등급(다른 모델·Effort·고정)은 건드리지 않는다.
    const current = task && (await client.query<{ reason: string }>(
      'update task_grades set model_id=$4,effort=$7,reason=$5||reason,effective_from=now() where task=$1 and role=$2 and model_id=$3 and effort=$6 and not locked returning reason',
      [g.taskId, g.role, input.from, input.to, `허용 해제 모델 ${input.from}의 1회 일괄 대체(${input.to}, ${how}) — ${input.reason}. 원래 근거: `, g.effort, effort])).rows[0];
    if (!task || !current) continue;
    await taskHistory(client, { projectId: task.project_id, taskId: g.taskId, actor: BULK_REPLACE_ACTOR,
      text: `${g.role === 'dev' ? '개발' : '검증'} 등급 — 허용 해제 모델의 1회 일괄 대체 — ${input.reason} — ${input.from} · ${g.effort} → ${input.to} · ${effort}${lift ? ` — 최저선 맞춤(${floorNames(lift.reasons)})` : ''}`,
      before: { modelId: input.from, effort: g.effort, locked: false }, after: { modelId: input.to, effort, locked: false },
      ref: { taskKey: g.taskKey, role: g.role, replace: 'owner_bulk', from: input.from, to: input.to, ...(lift && { floor: { from: lift.from, to: lift.to, reasons: lift.reasons } }) } });
    changed.push(g);
  }
  for (const task of locked.values()) {
    if (changed.some((g) => g.taskId === task.id)) await touchTask(client, changes, task.project_id, task.id, task.task_key);
  }
  const project = (await client.query<{ id: string }>('select id from projects')).rows[0]?.id ?? null;
  await client.query("insert into task_history(project_id,at,actor,task,kind,text,before,after,ref) values($1,clock_timestamp(),$2,null,'설정',$3,$4::jsonb,$5::jsonb,$6::jsonb)",
    [project, BULK_REPLACE_ACTOR, `허용 해제 모델의 1회 일괄 대체 — ${input.agent} ${input.from} → ${input.to}(Effort 그대로${raised.length ? `, 최저선 맞춤 ${String(raised.length)}개` : ''}) 등급 ${String(changed.length)}개 — ${input.reason}`,
      JSON.stringify({ modelId: input.from, count: changed.length }), JSON.stringify({ modelId: input.to, count: changed.length }),
      JSON.stringify({ key: 'models', replace: 'owner_bulk', agent: input.agent, from: input.from, to: input.to, skippedLocked: skippedLocked.length, raisedToFloor: raised.length })]);
  changes.add(project, 'settings', { key: 'models' });
  await changes.emit(client);
  // 대체로 대량 보류 사유가 사라졌으면 보류 경고를 닫는다(남은 수가 상한 이하면 다음 기동·claim이 기존대로 맡긴다).
  if (rejudgeTaskCount(await pendingDisallowed(client)) <= AUTO_REJUDGE_MAX_TASKS) await releaseRejudgeHold(client);
  return { changed: changed.map(view), raised, skippedLocked: skippedLocked.map(view) };
}

export interface RegradeInput { taskKey: string; role: 'dev' | 'qa'; modelId: string; effort: string; reason: string; actor?: string }

/**
 * Planning Agent의 재판단 결과(새 등급)를 저장한다. Planning 보고 라우트(POST /planning/tasks/:taskKey/plan)가 부를 함수다.
 * - 허용·매핑·보고된 등급이어야 하고 최저선 아래면 안 된다(재판단 등급은 팀장 고정이 아니므로 최저선 예외가 없다).
 * - 이전→이후 등급을 이력에 남기고 Task 버전을 올린다. 재추정·재조정은 Planning·일정 쪽이 이어서 한다(G§7.3).
 */
export async function applyRegrade(client: PoolClient, input: RegradeInput): Promise<void> {
  const task = (await client.query<{ id: string; project_id: string; status: TaskStatus; assignee_agent: Agent; verifier_agent: Agent; primary_domain: string; related_domains: string[] }>(
    'select id,project_id,status,assignee_agent,verifier_agent,primary_domain,related_domains::text[] as related_domains from tasks where task_key=$1 and deleted_at is null for update', [input.taskKey])).rows[0];
  if (!task) throw new ApiError('TASK_NOT_FOUND', { taskKey: input.taskKey }, [], 'Task를 찾을 수 없습니다.');
  if (TERMINAL.includes(task.status)) throw new ApiError('INVALID_TRANSITION', { taskKey: input.taskKey, status: task.status }, [], '완료·취소된 Task의 등급은 바꾸지 않습니다.');
  const agent = input.role === 'dev' ? task.assignee_agent : task.verifier_agent;
  const { catalogs } = await gradeState(client);
  // 최대 Effort 상한(B-5): Planning 재판단 등급이 상한을 넘으면 상한 단계로 맞추고 근거에 이유를 남긴다.
  const { effort, reason } = capPlanningGrade(agent, { modelId: input.modelId, effort: input.effort, reason: input.reason }).grade;
  const grade = { modelId: input.modelId, effort };
  const problem = gradeError(catalogs[agent], grade);
  if (problem) throw invalid([{ path: problem.startsWith('MODEL') ? 'modelId' : 'effort', rule: problem, message: `실행에 쓸 수 없는 등급입니다(${problem}).` }]);
  const grades = (await client.query<{ role: string; model_id: string; effort: string; locked: boolean }>('select role,model_id,effort,locked from task_grades where task=$1', [task.id])).rows;
  const dev = input.role === 'dev' ? grade : grades.find((g) => g.role === 'dev');
  const devLevel = dev ? effortLevel(task.assignee_agent, 'modelId' in dev ? dev.modelId : dev.model_id, dev.effort) : null;
  const floors = (await execRow(client)).floors;
  const floor = floorOf(input.role, { primaryDomain: task.primary_domain, relatedDomains: task.related_domains, devLevel }, floors);
  if (belowFloor(agent, { ...grade, locked: false }, floor) !== false) throw invalid([{ path: 'effort', rule: 'floor', message: '최저선 아래이거나 최저선을 판정할 수 없는 등급입니다.' }]);
  const old = grades.find((g) => g.role === input.role);
  await client.query(
    `insert into task_grades(project_id,task,role,model_id,effort,reason,locked,locked_by,effective_from) values($1,$2,$3,$4,$5,$6,false,null,now())
     on conflict(task,role) do update set model_id=excluded.model_id,effort=excluded.effort,reason=excluded.reason,locked=false,locked_by=null,effective_from=now()`,
    [task.project_id, task.id, input.role, input.modelId, effort, reason]);
  await taskHistory(client, { projectId: task.project_id, taskId: task.id, actor: input.actor ?? PLANNING, ref: { taskKey: input.taskKey, role: input.role },
    text: `${input.role === 'dev' ? '개발' : '검증'} 등급 Planning Agent 재판단 — ${reason}`,
    before: old ? { modelId: old.model_id, effort: old.effort, locked: old.locked } : null, after: { ...grade, locked: false } });
  // 부르는 쪽(Planning 보고)이 뒤에서 다른 행을 더 잠글 수 있으므로 변경 이벤트는 커밋 직전에 쓴다(deferChange).
  await client.query('update tasks set updated_at=clock_timestamp() where id=$1', [task.id]);
  deferChange(client, task.project_id, 'task', { taskKey: input.taskKey });
}

/* ───────────── 재개 등급(D-29) ───────────── */

/**
 * 중단된 시도를 재개할 때 쓸 등급(G§6.5·§7.3, D-29). 판정은 M1-06 `resolveRunGrade` 그대로다.
 * - 직전 시도 모델이 허용 중이면 같은 등급(`resume`).
 * - 허용 해제됐으면 재판단된 Task 등급(`regrade`). Task 등급도 아직 그 모델이면(재판단 전) MODEL_NOT_ALLOWED로 거절.
 * M2 통합: 실행 직전 등급 API(run-grade, M2-05)와 같은 판정 함수(`resolveGrade`)를 쓴다. 남은 사용량 보고가 없어도 거절하지 않는다.
 */
export async function resumeGrade(client: PoolClient, attemptId: string): Promise<ResolveResult> {
  if (!isUuid(attemptId)) throw new ApiError('ATTEMPT_NOT_FOUND', { attemptId }, [], '실행 시도를 찾을 수 없습니다.');
  const attempt = (await client.query<{ task: string; kind: AttemptKind; attempt_no: number }>('select task,kind,attempt_no from task_attempts where id=$1', [attemptId])).rows[0];
  if (!attempt) throw new ApiError('ATTEMPT_NOT_FOUND', { attemptId }, [], '실행 시도를 찾을 수 없습니다.');
  const repo = new RunnerRepository(client);
  const task = await repo.taskById(attempt.task);
  if (!task) throw new ApiError('TASK_NOT_FOUND', {}, [], 'Task를 찾을 수 없습니다.');
  const history = (await repo.history(task.id)).filter((a) => a.attempt_no <= attempt.attempt_no);
  const resolved = await resolveGrade(repo, task, attempt.kind, { history });
  return 'missing' in resolved ? { ok: false, code: 'MODEL_UNKNOWN' } : resolved.result;
}

/**
 * 재판단 등급으로 재개할 때의 이력(D-29 「이전→이후 등급·사유를 이력에 기록」).
 * 실제 재개는 M2-05 시도 시작(runner/service.ts `start`)이 같은 `writeResumeRegrade`로 남긴다.
 * 재판단 재개가 아니면(같은 등급 재개·재판단 전·종료된 시도) 409 INVALID_TRANSITION.
 */
export async function recordResumeRegrade(client: PoolClient, attemptId: string): Promise<void> {
  const result = await resumeGrade(client, attemptId);
  const task = (await client.query<{ id: string; project_id: string; task_key: string }>('select t.id,t.project_id,t.task_key from tasks t join task_attempts a on a.task=t.id where a.id=$1', [attemptId])).rows[0];
  if (!task || !await writeResumeRegrade(client, task, attemptId, result)) throw new ApiError('INVALID_TRANSITION', { attemptId }, [], '재판단한 등급으로 재개하는 시도가 아닙니다.');
}

/* ───────────── 하위 Agent ───────────── */

interface DefRow { id: string; def_key: string; version: number; agent: Agent; role: string; tools: string[]; sandbox: string; text: string; hash: string; allowed: boolean; ref: string | null; updated_at: string }

async function defRows(client: PoolClient, lock = false): Promise<DefRow[]> {
  return (await client.query<DefRow>(`select id,def_key,version,agent,role,tools,sandbox,text,hash,allowed,ref,${iso('updated_at')} as updated_at from subagent_defs order by ${lock ? 'id' : 'def_key,version'}${lock ? ' for update' : ''}`)).rows;
}

function subagentsView(app: AppRow, defs: readonly DefRow[]) {
  return {
    enabled: workflowOf(app).subagentsEnabled,
    defs: [...defs].sort((a, b) => a.def_key.localeCompare(b.def_key) || a.version - b.version).map((d) => ({
      id: d.id, version: d.version, agent: d.agent, role: d.role, tools: d.tools.join(' · '), sandbox: d.sandbox, text: d.text, hash: d.hash, allowed: d.allowed, ref: d.ref,
    })),
    updatedAt: app.subagents_version,
  };
}

export async function getSubagents(client: PoolClient) { return subagentsView(await appRow(client), await defRows(client)); }

/**
 * 하위 Agent 사용 켜기/끄기와 정의별 허용(G§7.4-7). 해제하면 그 정의를 지정한 Task를 Planning Agent가 다시 판단한다.
 * G는 「진행 전 Task」라고 하지만, 재작업·재개를 기다리는 Task도 다음 시도에서 설치가 거절되므로 완료·취소 전 Task 전부를 맡긴다(P L4587과 같음).
 */
export async function putSubagents(client: PoolClient, body: { updatedAt: string | null; enabled: boolean; allowed: readonly { id: string; allowed: boolean }[] }) {
  const batch = new ChangeBatch();
  const app = await appRow(client, true);
  const defs = await defRows(client, true);
  await assertSameVersion(client, app.subagents_version, body.updatedAt, { current: subagentsView(app, defs) });
  const errors = body.allowed.flatMap((item, index) => (defs.some((d) => d.id === item.id) ? [] : [{ path: `allowed.${String(index)}.id`, rule: 'exists', message: '없는 하위 Agent 정의입니다.' }]));
  if (errors.length) throw invalid(errors);
  const turnedOff: DefRow[] = [];
  const changes: string[] = [];
  for (const item of body.allowed) {
    const def = defs.find((d) => d.id === item.id);
    if (!def || def.allowed === item.allowed) continue;
    await client.query('update subagent_defs set allowed=$2 where id=$1', [def.id, item.allowed]);
    changes.push(`${def.def_key} v${String(def.version)} ${item.allowed ? '허용' : '허용 해제'}`);
    if (!item.allowed) turnedOff.push(def);
  }
  const wf = workflowOf(app);
  if (wf.subagentsEnabled !== body.enabled) {
    await client.query('update app_settings set workflow=$1::jsonb where singleton', [JSON.stringify({ ...wf, subagentsEnabled: body.enabled })]);
    changes.push(`하위 Agent 사용 ${body.enabled ? '켜기' : '끄기'}`);
  }
  if (changes.length) await settingsHistory(client, batch, `하위 Agent 설정 변경 — ${changes.join(', ')}`, null, { enabled: body.enabled, allowed: body.allowed }, 'subagents');
  if (turnedOff.length) {
    const rows = (await client.query<{ task: string; task_key: string; role: 'dev' | 'qa' }>(
      `select distinct s.task,t.task_key,s.role from task_subagents s join tasks t on t.id=s.task
       where s.subagent_id=any($1::uuid[]) and t.deleted_at is null and t.status not in ('done','cancelled') order by t.task_key,s.role`, [turnedOff.map((d) => d.id)])).rows;
    const why = `하위 Agent 허용 해제 — ${turnedOff.map((d) => `${d.def_key} v${String(d.version)}`).join(', ')}`;
    await requestRejudge(client, batch, rows.map((r) => ({ taskId: r.task, taskKey: r.task_key, role: r.role, reason: 'SUBAGENT_NOT_ALLOWED' as const })), 'subagent_disallowed', why);
  }
  await batch.emit(client);
  return getSubagents(client);
}

