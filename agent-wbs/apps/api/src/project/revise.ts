import { pipelineTaskProblem } from '@awbs/shared';
import { canonicalJson } from '@awbs/shared/judgement';
import { changeEvent, type Db } from './db.ts';
import {
  draftErrors, draftHolds, draftSource, keptDisagreements,
  type DraftDisagreement, type DraftInput, type DraftTaskInput, type NewJudgedRules, type StoredDraft, type StoredDraftTask,
} from './draft.ts';
import { ProjectError, type InputError } from './errors.ts';
import { boundJudgements, subjectHash } from './hash.ts';
import { followUpJob, log, resetSteps, setStep, steps } from './jobs.ts';
import { leadDraft, payloadDraft, saveRevision } from './rejudge.ts';
import { capDraftGrades, gradeFloorErrors, gradeModelErrors, reportedJob, splitSettings, subagentErrors, type DraftRow } from './service.ts';
import { techSnapshot } from '../planning/job-snapshot.ts';

/*
 * 초기 WBS 초안의 「부분 수정」(가이드 밖 owner 결정 2026-12-02).
 *
 * 왜 필요한가: 승인 전 초안을 고치는 길이 재분석(WBS 전체를 새로 만듦)뿐이었다. 그래서 한 Task만 고치려 해도 매번 다른 곳에서 새 문제가 생겼다
 * (운영 r6: 「Fastify 서버 골격·health 구현」 한 Task의 규칙 7 불충족 때문에 승인 불가).
 *
 * 흐름
 * 1. 팀장이 고칠 Task(1개 이상)와 수정 지시를 적어 요청한다(reviseBootstrap). 같은 초기 분석 작업에 resumeStep=revise인 Runner job을 만든다.
 * 2. Runner는 작성자(Planning) 한 Agent에게 수정을 묻는다. 고칠 수 있는 범위는 아래 「수정 범위」뿐이다.
 * 3. 바뀐 Task·새 Task만 두 Agent의 추정과 분할 판단을 다시 받는다. 선행·후행 관계만 바뀐 Task는 분할 판단만 다시 받는다.
 * 4. Runner가 결과를 보고하면(submitRevise) 서버가 범위를 다시 검사하고, 나머지 Task는 그대로 둔 새 초안 revision을 만든다.
 *
 * 수정 범위(서버가 검사, 밖이면 400 VALIDATION_FAILED `rule: scope`)
 * - 고른 Task(targets): 모든 칸을 고칠 수 있다(참조 이름 ref는 그대로).
 * - 고른 Task와 직접 연결된 선행·후행 Task(neighbors): 범위(overview.scope·out)와 인수 조건(ac)만 고칠 수 있다.
 * - 새 Task: 고른 Task·직접 연결 Task(또는 그와 이어진 다른 새 Task)와 선행 관계로 이어져야 한다. 있는 Work Package에만 넣는다.
 * - 선행 관계: 더하거나 뺀 관계마다 한쪽 끝이 고른 Task나 새 Task여야 한다.
 * - Task를 지우거나 Phase·Work Package를 바꾸는 것은 받지 않는다(이번 범위 밖).
 *
 * 판단을 다시 받는 범위(근거는 보고서 d-REPORT.md)
 * - 내용이 바뀐 Task(추정·판단 기록을 뺀 칸 중 하나라도 다름)와 새 Task: 추정·분할 판단을 다시 받는다. 앞 판단·팀장 결정·의견 다름은 버린다.
 * - 내용은 같고 선행·후행 관계만 바뀐 Task(더하거나 뺀 관계의 양 끝): 분할 판단만 다시 받는다.
 *   규칙 5·7(혼자 되돌림·계약 먼저)은 이 Task의 선행·후행 관계를 근거로 판단하기 때문이다. 앞 판단·팀장 결정·의견 다름은 버린다.
 * - 그 밖의 Task: 앞 추정·판단·팀장 결정·의견 다름을 그대로 둔다. 연결된 Task의 내용이 바뀌었어도 자기 관계(선행·후행 목록)는 같기 때문이다.
 */

const MAX_TARGETS = 20;
const key = (dep: { predRef: string; succRef: string }) => `${dep.predRef}\u0000${dep.succRef}`;
type Dep = DraftInput['deps'][number];

/** 고른 Task와 직접 연결된 선행·후행 Task(고른 Task 제외) */
export function reviseNeighbors(deps: readonly Dep[], targets: ReadonlySet<string>): Set<string> {
  const out = new Set<string>();
  for (const dep of deps) {
    if (targets.has(dep.predRef) && !targets.has(dep.succRef)) out.add(dep.succRef);
    if (targets.has(dep.succRef) && !targets.has(dep.predRef)) out.add(dep.predRef);
  }
  return out;
}

/** Task 내용 비교용: 추정·판단 기록·서버 지문을 뺀 칸 */
function contentOf(task: Partial<StoredDraftTask> | DraftTaskInput): string {
  const copy: Record<string, unknown> = { ...task };
  delete copy.estimate;
  delete copy.judgedRules;
  delete copy.subjectHash;
  return canonicalJson(copy);
}
/** 직접 연결 Task에서 고칠 수 없는 칸: 범위(overview.scope·out)와 인수 조건(ac)을 뺀 나머지 */
function fixedOf(task: Partial<StoredDraftTask> | DraftTaskInput): string {
  const copy: Record<string, unknown> = JSON.parse(contentOf(task)) as Record<string, unknown>;
  delete copy.ac;
  const overview = copy.overview as Record<string, unknown> | undefined;
  if (overview) {
    const rest = { ...overview };
    delete rest.scope;
    delete rest.out;
    copy.overview = rest;
  }
  return canonicalJson(copy);
}

/** 팀장: 「부분 수정」 요청 */
export async function reviseBootstrap(db: Db, body: { revision: number; targets: string[]; instruction: string }, epoch: number) {
  const { job, draft } = await leadDraft(db, body.revision);
  const instruction = body.instruction.trim();
  const tasks = new Map(draft.content.tasks.map((task) => [task.ref, task]));
  const errors: InputError[] = [];
  if (!instruction) errors.push({ path: 'instruction', rule: 'required', message: '무엇을 어떻게 고칠지 수정 지시를 적으세요.' });
  if (!body.targets.length || body.targets.length > MAX_TARGETS) errors.push({ path: 'targets', rule: 'count', message: `고칠 Task를 1개 이상 ${String(MAX_TARGETS)}개 이하로 고르세요.` });
  body.targets.forEach((ref, i) => {
    if (!tasks.has(ref)) errors.push({ path: `targets.${String(i)}`, rule: 'reference', message: '초안에 없는 Task입니다.' });
    else if (body.targets.indexOf(ref) !== i) errors.push({ path: `targets.${String(i)}`, rule: 'unique', message: '같은 Task를 두 번 골랐습니다.' });
  });
  if (errors.length) throw new ProjectError('VALIDATION_FAILED', { errors });
  const targets = [...body.targets];
  // 고른 Task가 지금 승인을 막는 이유(규칙·판단 근거)를 함께 준다. Planning이 무엇이 문제인지 알고 고치게 하기 위해서다.
  const holds = draftHolds(draft.content, await splitSettings(db)).filter((hold) => targets.includes(hold.ref)).map((hold) => ({ ref: hold.ref, rule: hold.rule, reason: hold.reason }));
  // 옛 초기 분석에는 revise 단계 행이 없다(2026-12-02 이전 등록). 처음 요청할 때 만든다.
  await db.query("insert into planning_job_steps(project_id,job,step_key,status,note) values($1,$2,'revise','wait','') on conflict (job,step_key) do nothing", [job.project_id, job.id]);
  await resetSteps(db, job.id, ['revise', 'approve']);
  await db.query("update planning_jobs set status='queued',fail=null where id=$1", [job.id]);
  const titles = targets.map((ref) => `「${tasks.get(ref)?.title ?? ref}」`).join(', ');
  await log(db, job, `팀장 부분 수정 요청 — 초안 r${String(draft.revision)}에서 ${titles}만 고칩니다. 지시: ${instruction}`);
  await followUpJob(db, job, epoch, { resumeStep: 'revise', base: { revise: { revision: draft.revision, targets, instruction, holds, draft: payloadDraft(draft.content) } } });
  await changeEvent(db, job.project_id, { kind: 'planning_job', id: job.id }, 'planning');
  return { jobId: job.id };
}

interface ReviseBody {
  fence: number; revision: number; tasks: DraftTaskInput[]; deps: Dep[];
  judgements: { target: string; judgedRules: NewJudgedRules }[]; disagreements: DraftDisagreement[];
}
interface Asked { revision: number; targets: string[] }

/** 고친 초안(판단 기록 붙이기 전)과 바뀐 범위. 수정 범위 밖이면 errors에 담는다. */
export function mergeRevision(draft: StoredDraft, asked: Asked, body: Pick<ReviseBody, 'tasks' | 'deps'>) {
  const errors: InputError[] = [];
  const add = (path: string, rule: string, message: string) => errors.push({ path, rule, message });
  const original = new Map(draft.tasks.map((task) => [task.ref, task]));
  const targets = new Set(asked.targets);
  const neighbors = reviseNeighbors(draft.deps, targets);
  const editable = new Set([...targets, ...neighbors]);
  const changed = new Map<string, DraftTaskInput>();
  const added = new Map<string, DraftTaskInput>();
  body.tasks.forEach((task, i) => {
    const at = `tasks.${String(i)}`;
    if (body.tasks.findIndex((other) => other.ref === task.ref) !== i) return add(`${at}.ref`, 'unique', '같은 Task를 두 번 보냈습니다.');
    const before = original.get(task.ref);
    if (!before) return void added.set(task.ref, task);
    if (!editable.has(task.ref)) return add(`${at}.ref`, 'scope', '고르지 않았고 고른 Task와 직접 연결되지도 않은 Task는 고칠 수 없습니다.');
    if (contentOf(before) === contentOf(task)) return add(`${at}.ref`, 'unchanged', '바뀌지 않은 Task는 보내지 않습니다.');
    if (!targets.has(task.ref) && fixedOf(before) !== fixedOf(task)) {
      return add(`${at}`, 'scope', '고른 Task와 직접 연결된 Task는 범위와 인수 조건만 고칠 수 있습니다.');
    }
    changed.set(task.ref, task);
  });
  // 관계: 더하거나 뺀 관계마다 한쪽 끝이 고른 Task나 새 Task여야 한다. 종류(FS·SS)가 바뀐 관계는 뺀 것과 더한 것으로 본다.
  // 직접 연결 Task끼리·직접 연결 Task와 먼 Task 사이 관계는 바꾸지 않는다(먼 Task의 관계가 바뀌면 고른 범위 밖까지 다시 판단해야 한다).
  const touchable = (ref: string) => targets.has(ref) || added.has(ref);
  const before = new Map(draft.deps.map((dep) => [key(dep), dep]));
  const after = new Map(body.deps.map((dep) => [key(dep), dep]));
  const relations = new Set<string>();
  const differ = (a: Dep | undefined, b: Dep | undefined) => !a || !b || a.depType !== b.depType;
  body.deps.forEach((dep, i) => {
    if (!differ(before.get(key(dep)), dep)) return;
    if (!touchable(dep.predRef) && !touchable(dep.succRef)) return add(`deps.${String(i)}`, 'scope', '고른 Task·새 Task에 닿지 않는 선행 관계는 더하거나 바꿀 수 없습니다.');
    relations.add(dep.predRef).add(dep.succRef);
  });
  for (const dep of draft.deps) {
    if (!differ(dep, after.get(key(dep)))) continue;
    if (after.has(key(dep))) continue; // 종류가 바뀐 관계는 위에서 셌다.
    if (!touchable(dep.predRef) && !touchable(dep.succRef)) add('deps', 'scope', `고른 Task·새 Task에 닿지 않는 선행 관계(${dep.predRef} → ${dep.succRef})는 뺄 수 없습니다.`);
    relations.add(dep.predRef).add(dep.succRef);
  }
  // 새 Task는 고칠 수 있는 Task에 (다른 새 Task를 거쳐서라도) 이어져야 한다. 아무 데도 이어지지 않은 새 Task는 이번 수정과 무관하다.
  const reach = new Set<string>();
  for (let grew = true; grew;) {
    grew = false;
    for (const dep of body.deps) {
      for (const [from, to] of [[dep.predRef, dep.succRef], [dep.succRef, dep.predRef]] as const) {
        if (added.has(to) && !reach.has(to) && (editable.has(from) || reach.has(from))) { reach.add(to); grew = true; }
      }
    }
  }
  body.tasks.forEach((task, i) => {
    if (added.has(task.ref) && !reach.has(task.ref)) add(`tasks.${String(i)}.ref`, 'scope', '새 Task는 고른 Task나 직접 연결된 Task와 선행 관계로 이어져야 합니다.');
  });
  // 새 Task는 같은 Work Package의 마지막 Task 뒤에 넣는다(승인 때 Work Package 안 순서가 WBS 번호가 된다).
  const tasks: DraftTaskInput[] = draft.tasks.map((task) => {
    const next = changed.get(task.ref);
    if (next) return next;
    const copy: Partial<StoredDraftTask> = { ...task };
    delete copy.subjectHash;
    delete copy.judgedRules;
    return copy as DraftTaskInput;
  });
  for (const task of added.values()) {
    const last = tasks.findLastIndex((t) => t.wpRef === task.wpRef);
    tasks.splice(last < 0 ? tasks.length : last + 1, 0, task);
  }
  const merged: DraftInput = { phases: draft.phases, wps: draft.wps, tasks, deps: body.deps };
  errors.push(...draftErrors(merged));
  // 검사 정의 Task 규칙(owner 결정 2026-12-01): 고치기 전 초안이 이 규칙을 지킨 모양이면 고친 뒤에도 지켜야 한다.
  if (pipelineTaskProblem(draft) === null) {
    const problem = pipelineTaskProblem(merged);
    if (problem) add('tasks', 'pipelineTask', problem);
  }
  // 관계만 바뀐 Task: 내용이 바뀌지 않은 기존 Task 중 더하거나 뺀 관계의 끝
  const relationOnly = [...relations].filter((ref) => original.has(ref) && !changed.has(ref));
  return { merged, changed: [...changed.keys()], added: [...added.keys()], relations: relationOnly, errors };
}

/** Runner: 「부분 수정」 결과. 범위를 검사하고, 바뀐 Task만 새 추정·판단으로 바꾼 새 초안 revision을 만든다. */
export async function submitRevise(db: Db, jobId: string, body: ReviseBody, principal: string): Promise<{ revision: number }> {
  const job = await reportedJob(db, jobId, body.fence, principal, ['bootstrap']);
  const state = await steps(db, job.id);
  if (!['wait', 'run'].includes(state.get('revise') ?? '') || state.get('approve') === 'run') {
    throw new ProjectError('INVALID_TRANSITION', { message: '부분 수정을 요청한 초안이 없습니다.' });
  }
  const asked = (await db.query<{ payload: { revise?: Asked } }>('select payload from runner_jobs where id=$1', [jobId])).rows[0]?.payload.revise;
  if (!asked || asked.revision !== body.revision) throw new ProjectError('INVALID_TRANSITION', { message: '이 Runner 작업이 고친 초안이 아닙니다.' });
  const row = (await db.query<DraftRow>("select id,revision,content from wbs_drafts where job=$1 and status='pending' order by revision desc limit 1 for update", [job.id])).rows[0];
  if (row?.revision !== body.revision) throw new ProjectError('VERSION_CONFLICT', { details: { current: { revision: row?.revision ?? null }, changes: [] } });
  if (row.content.techDecisionVersion !== (await techSnapshot(db, job.project_id)).techDecisionVersion) {
    throw new ProjectError('VERSION_CONFLICT', { message: '부분 수정하는 동안 기술 결정이 바뀌었습니다.', details: { changes: [] } });
  }
  const result = mergeRevision(row.content, asked, body);
  const { merged, changed, added, relations, errors } = result;
  const fresh = new Set([...changed, ...added]);
  const sent = body.tasks.filter((task) => fresh.has(task.ref));
  errors.push(...await subagentErrors(db, sent, (i) => `tasks.${String(body.tasks.indexOf(sent[i] as DraftTaskInput))}`));
  errors.push(...await gradeModelErrors(db, sent, (i) => `tasks.${String(body.tasks.indexOf(sent[i] as DraftTaskInput))}`));
  errors.push(...await gradeFloorErrors(db, sent, (i) => `tasks.${String(body.tasks.indexOf(sent[i] as DraftTaskInput))}`));
  if (!fresh.size && !relations.length) errors.push({ path: 'tasks', rule: 'noChange', message: '고친 내용이 없습니다.' });
  // 관계만 바뀐 Task의 새 판단: 그 Task에만, 하나씩
  const rejudged = new Set(relations);
  body.judgements.forEach((entry, i) => {
    if (!rejudged.has(entry.target)) errors.push({ path: `judgements.${String(i)}.target`, rule: 'asked', message: '관계만 바뀐 Task가 아닙니다. 바뀐 Task의 판단은 tasks에 넣습니다.' });
    else if (body.judgements.findIndex((other) => other.target === entry.target) !== i) errors.push({ path: `judgements.${String(i)}.target`, rule: 'unique', message: '같은 Task의 판단은 하나로 보냅니다.' });
  });
  if (errors.length) throw new ProjectError('VALIDATION_FAILED', { errors });
  const capped = capDraftGrades(merged.tasks.filter((task) => fresh.has(task.ref)));

  // 판단 기록 붙이기: 바뀐·새 Task는 보낸 판단, 관계만 바뀐 Task는 judgements, 나머지는 앞 기록 그대로.
  const kept = new Map(row.content.tasks.map((task) => [task.ref, task]));
  const judgedOf = new Map(body.judgements.map((entry) => [entry.target, entry.judgedRules]));
  const bind = (ref: string, record: NewJudgedRules | undefined, hash: string) => {
    if (!record) return undefined;
    try { return boundJudgements(record, hash); }
    catch { throw new ProjectError('VERSION_CONFLICT', { details: { target: ref, subjectHash: hash, changes: [] }, message: '판단한 입력이 고친 Task 내용과 다릅니다.' }); }
  };
  const tasks: StoredDraftTask[] = merged.tasks.map((task) => {
    const hash = subjectHash(draftSource(task));
    if (fresh.has(task.ref)) {
      const record = bind(task.ref, task.judgedRules, hash);
      const copy: Partial<DraftTaskInput> = { ...task };
      delete copy.judgedRules;
      return { ...(copy as Omit<DraftTaskInput, 'judgedRules'>), subjectHash: hash, ...(record && { judgedRules: record }) };
    }
    const before = kept.get(task.ref) as StoredDraftTask;
    if (rejudged.has(task.ref)) {
      const record = bind(task.ref, judgedOf.get(task.ref), hash) ?? { schemaVersion: 1 as const, items: [] };
      const copy: Partial<StoredDraftTask> = { ...before };
      delete copy.judgedRules;
      return { ...(copy as StoredDraftTask), judgedRules: record };
    }
    return before;
  });
  const redone = new Set([...fresh, ...rejudged]);
  const base: StoredDraft = { phases: merged.phases, wps: merged.wps, deps: merged.deps, tasks };
  const reported = keptDisagreements(base, body.disagreements.filter((item) => redone.has(item.target)));
  if (reported.errors.length) throw new ProjectError('VALIDATION_FAILED', { errors: reported.errors });
  // 다시 판단하지 않은 Task의 의견 다름(다시 판단 표시 포함)은 그대로 둔다.
  const disagreements = [...(row.content.disagreements ?? []).filter((item) => !redone.has(item.target)), ...reported.kept];
  const revisedFrom = { from: row.revision, targets: [...asked.targets], changed, added, relations };
  const content = { ...base, ...(disagreements.length && { disagreements }), revised: revisedFrom, techDecisionVersion: row.content.techDecisionVersion };
  const revision = await saveRevision(db, job, content);
  const name = (ref: string) => `「${tasks.find((t) => t.ref === ref)?.title ?? ref}」`;
  const note = [`바뀐 Task ${String(changed.length)}개`, `새 Task ${String(added.length)}개`, `관계만 바뀐 Task ${String(relations.length)}개`].join(' · ');
  await setStep(db, job.id, 'revise', 'done', note);
  await setStep(db, job.id, 'approve', 'run');
  const listed = [...changed, ...added, ...relations].map(name).join(', ');
  await log(db, job, `부분 수정 — ${note}${listed ? `(${listed})` : ''} → 초안 r${String(revision)}. 나머지 Task는 그대로이고, 바뀐 Task만 추정·분할 판단을 다시 받았습니다 — 팀장 승인 대기`);
  if (capped.length) await log(db, job, `최대 Effort 상한에 맞춘 등급 ${String(capped.length)}개 — ${capped.join(', ')}`);
  await changeEvent(db, job.project_id, { kind: 'draft', revision }, 'planning');
  return { revision };
}
