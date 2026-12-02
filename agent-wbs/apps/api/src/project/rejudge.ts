import { AGENTS, judgementOf, SPLIT_RULES, type Agent, type JudgedRule, type LeadDecision } from '@awbs/shared';
import { changeEvent, LEAD, type Db } from './db.ts';
import { draftSource, draftSplitSummary, type DraftDisagreement, type NewJudgedRules, type StoredDraft, type StoredDraftTask } from './draft.ts';
import { ProjectError } from './errors.ts';
import { boundJudgements, subjectHash } from './hash.ts';
import { followUpJob, log, resetSteps, setStep, steps, type PlanningJob } from './jobs.ts';
import { bootstrapForLead, reportedJob, splitSettings, waitingDraft, type DraftRow } from './service.ts';
import { techSnapshot } from '../planning/job-snapshot.ts';

/*
 * 초기 WBS 초안의 「의견 다른 항목만 다시 판단」과 「팀장 결정」(2026-12-02 owner 결정).
 *
 * 왜 필요한가: 재분석은 WBS 전체를 새로 만들어, 고친 곳이 아닌 다른 곳에서 새 의견 다름이 생겼다(운영 r2 1건 → r3 3건).
 * 그래서 초안 내용(Task)은 그대로 두고, 두 Agent의 결론이 갈린 (Task, 규칙)만 다시 묻는다.
 *
 * 다시 판단(rejudge)
 * - 팀장이 누르면 같은 초기 분석 작업에 resumeStep=rejudge인 Runner job을 만든다. payload에 초안 내용과 다시 물을 항목·앞선 두 결론·근거를 싣는다.
 * - Runner는 두 Agent에게 한 번씩 묻고(유료 호출 보통 2번, 답 형식이 틀리면 Agent마다 최대 1번 더) submitRejudge로 보고한다. 서버는 합의한 판단만 기록에 넣고,
 *   같은 초안 내용의 새 revision으로 저장한다(Task 내용 그대로라 subjectHash도 그대로다).
 * - 다시 갈린 항목에는 rejudgedAt을 붙인다. 이 표시가 있어야 팀장 결정을 받는다.
 * - Runner가 실패하거나 사용량이 소진되면 초안을 그대로 두고 승인 대기로 돌아간다. 팀장은 「다시 판단」을 다시 누를 수 있다
 *   (같은 초안·같은 항목이면 요청이 같아, 이미 받은 Agent 답은 Runner 진행 기록에서 다시 쓴다).
 *
 * 팀장 결정(설계 가이드 밖 규칙)
 * - 다시 판단해도 갈린 항목만 팀장이 충족·불충족을 고르고 사유를 적는다. 결정자·사유·시각·두 Agent 결론을 판단 기록(judgedRules.leadDecisions)에 남긴다.
 * - 두 Agent 합의(items)와 섞지 않는다. 결정한 내용의 지문(subjectHash)이 지금 Task 내용과 다르면 무효다(shared judgementOf).
 */

const RULE_LABEL = new Map<string, { no: number; label: string }>(SPLIT_RULES.map((rule, i) => [rule.key, { no: i + 1, label: rule.label }]));
const WORD = { met: '충족', not_met: '불충족' } as const;
const ruleText = (rule: string) => {
  const def = RULE_LABEL.get(rule);
  return def ? `규칙 ${String(def.no)} 「${def.label}」` : '분할 규칙';
};
const key = (target: string, rule: string) => `${target}\u0000${rule}`;

/** 지금 초안에서 아직 판단이 없는 의견 다름. 합의·팀장 결정이 생긴 항목은 빠진다. */
export function openDisagreements(draft: StoredDraft): DraftDisagreement[] {
  const tasks = new Map(draft.tasks.map((task) => [task.ref, task]));
  const seen = new Set<string>();
  return (draft.disagreements ?? []).filter((item) => {
    const task = tasks.get(item.target);
    if (!task || seen.has(key(item.target, item.rule))) return false;
    seen.add(key(item.target, item.rule));
    return judgementOf(task.judgedRules ?? null, item.rule, subjectHash(draftSource(task))).state === 'missing';
  });
}

export async function leadDraft(db: Db, revision: number) {
  const { project, job } = await bootstrapForLead(db);
  const draft = await waitingDraft(db, job);
  if (!draft) throw new ProjectError('INVALID_TRANSITION', { message: '승인 대기 중인 초안이 없습니다. 초기 분석이 끝나기를 기다리세요.' });
  if (draft.revision !== revision) throw new ProjectError('VERSION_CONFLICT', { details: { current: { revision: draft.revision }, changes: [] } });
  if (draft.content.techDecisionVersion !== (await techSnapshot(db, project.id)).techDecisionVersion) {
    throw new ProjectError('VERSION_CONFLICT', { message: '초안의 기술 결정이 바뀌었습니다. 재분석한 초안에서 다시 하세요.', details: { changes: [] } });
  }
  return { job, draft };
}

/** 판단만 바꾼 같은 내용의 초안을 새 revision으로 저장한다. 앞 revision은 superseded가 된다. */
export async function saveRevision(db: Db, job: PlanningJob, content: DraftRow['content']): Promise<number> {
  const revision = (await db.query<{ next: number }>('select coalesce(max(revision),0)+1 as next from wbs_drafts where job=$1', [job.id])).rows[0]?.next ?? 1;
  await db.query("update wbs_drafts set status='superseded' where job=$1 and status='pending'", [job.id]);
  await db.query("insert into wbs_drafts(project_id,job,revision,content,split_check,status) values($1,$2,$3,$4::jsonb,$5::jsonb,'pending')",
    [job.project_id, job.id, revision, JSON.stringify(content), JSON.stringify(draftSplitSummary(content, await splitSettings(db)))]);
  return revision;
}

/** Runner에 보여 줄 초안: 판단 기록·서버 지문을 뺀 Task 내용과 관계. Runner가 판단 대상 내용과 관계 정보를 이 값으로 만든다. */
export function payloadDraft(draft: StoredDraft) {
  return {
    phases: draft.phases, wps: draft.wps, deps: draft.deps,
    tasks: draft.tasks.map((task) => {
      const copy: Partial<StoredDraftTask> = { ...task };
      delete copy.subjectHash;
      delete copy.judgedRules;
      return copy;
    }),
  };
}

/** 팀장: 「의견 다른 항목만 다시 판단」 */
export async function rejudgeBootstrap(db: Db, body: { revision: number }, epoch: number) {
  const { job, draft } = await leadDraft(db, body.revision);
  const items = openDisagreements(draft.content);
  if (!items.length) throw new ProjectError('INVALID_TRANSITION', { message: '다시 판단할 의견 다름이 없습니다.' });
  // 옛 초기 분석에는 rejudge 단계 행이 없다(2026-12-02 이전 등록). 처음 요청할 때 만든다.
  await db.query("insert into planning_job_steps(project_id,job,step_key,status,note) values($1,$2,'rejudge','wait','') on conflict (job,step_key) do nothing", [job.project_id, job.id]);
  await resetSteps(db, job.id, ['rejudge', 'approve']);
  await db.query("update planning_jobs set status='queued',fail=null where id=$1", [job.id]);
  await log(db, job, `팀장 다시 판단 요청 — 초안 r${String(draft.revision)}의 의견 다름 ${String(items.length)}건만 두 Agent에게 다시 묻습니다(초안 내용은 그대로)`);
  await followUpJob(db, job, epoch, { resumeStep: 'rejudge', base: { rejudge: { revision: draft.revision, items, draft: payloadDraft(draft.content) } } });
  await changeEvent(db, job.project_id, { kind: 'planning_job', id: job.id }, 'planning');
  return { jobId: job.id };
}

interface RejudgeBody { fence: number; revision: number; judgements: { target: string; judgedRules: NewJudgedRules }[]; disagreements: DraftDisagreement[] }

/** Runner: 다시 판단 결과. 합의는 기록에 넣고, 다시 갈린 항목은 팀장 결정을 받을 수 있게 표시한다. */
export async function submitRejudge(db: Db, jobId: string, body: RejudgeBody, principal: string): Promise<{ revision: number }> {
  const job = await reportedJob(db, jobId, body.fence, principal, ['bootstrap']);
  const state = await steps(db, job.id);
  if (!['wait', 'run'].includes(state.get('rejudge') ?? '') || state.get('approve') === 'run') {
    throw new ProjectError('INVALID_TRANSITION', { message: '다시 판단을 요청한 초안이 없습니다.' });
  }
  const asked = (await db.query<{ payload: { rejudge?: { revision: number; items: DraftDisagreement[] } } }>('select payload from runner_jobs where id=$1', [jobId])).rows[0]?.payload.rejudge;
  if (!asked || asked.revision !== body.revision) throw new ProjectError('INVALID_TRANSITION', { message: '이 Runner 작업이 다시 판단한 초안이 아닙니다.' });
  const row = (await db.query<DraftRow>("select id,revision,content from wbs_drafts where job=$1 and status='pending' order by revision desc limit 1 for update", [job.id])).rows[0];
  if (row?.revision !== body.revision) throw new ProjectError('VERSION_CONFLICT', { details: { current: { revision: row?.revision ?? null }, changes: [] } });
  if (row.content.techDecisionVersion !== (await techSnapshot(db, job.project_id)).techDecisionVersion) {
    throw new ProjectError('VERSION_CONFLICT', { message: '다시 판단하는 동안 기술 결정이 바뀌었습니다.', details: { changes: [] } });
  }
  const askedKeys = new Set(asked.items.map((item) => key(item.target, item.rule)));
  const content = structuredClone(row.content);
  const tasks = new Map(content.tasks.map((task) => [task.ref, task]));
  const errors: { path: string; rule: string; message: string }[] = [];
  const agreed = new Set<string>();
  body.judgements.forEach((entry, i) => {
    const task = tasks.get(entry.target);
    const at = `judgements.${String(i)}`;
    if (!task) return void errors.push({ path: `${at}.target`, rule: 'reference', message: '초안에 없는 Task입니다.' });
    if (body.judgements.findIndex((other) => other.target === entry.target) !== i) return void errors.push({ path: `${at}.target`, rule: 'unique', message: '같은 Task의 판단은 하나로 보냅니다.' });
    const rules = entry.judgedRules.items.map((item) => item.rule);
    if (new Set(rules).size !== rules.length) return void errors.push({ path: `${at}.judgedRules`, rule: 'uniqueRule', message: '같은 규칙의 판단은 하나만 적습니다.' });
    const extra = rules.find((rule) => !askedKeys.has(key(entry.target, rule)));
    if (extra) return void errors.push({ path: `${at}.judgedRules`, rule: 'asked', message: '다시 판단을 요청한 규칙이 아닙니다.' });
    const hash = subjectHash(draftSource(task));
    let bound;
    try { bound = boundJudgements(entry.judgedRules, hash); }
    catch { throw new ProjectError('VERSION_CONFLICT', { details: { target: task.ref, subjectHash: hash, changes: [] }, message: '다시 판단한 입력이 초안 Task 내용과 다릅니다.' }); }
    const before = task.judgedRules ?? { schemaVersion: 1 as const, items: [] };
    const leadDecisions = (before.leadDecisions ?? []).filter((decision) => !rules.includes(decision.rule));
    task.judgedRules = { schemaVersion: 1, items: [...before.items.filter((item) => !rules.includes(item.rule)), ...bound.items],
      ...(leadDecisions.length && { leadDecisions }) };
    for (const rule of rules) {
      // 합의 기록이 유효하지 않으면(합의 주체·근거·시각 형식) 합의로 세지 않는다. 그 항목은 아래에서 앞선 의견 다름을 남긴다.
      if (judgementOf(task.judgedRules, rule, hash).state !== 'missing') agreed.add(key(task.ref, rule));
    }
  });
  const split = new Map<string, DraftDisagreement>();
  body.disagreements.forEach((item, i) => {
    const at = `disagreements.${String(i)}`;
    if (!askedKeys.has(key(item.target, item.rule))) return void errors.push({ path: at, rule: 'asked', message: '다시 판단을 요청한 항목이 아닙니다.' });
    if (item.results.Claude === item.results.Codex) return void errors.push({ path: `${at}.results`, rule: 'disagree', message: '두 Agent의 결론이 같으면 의견 불일치가 아닙니다.' });
    if (agreed.has(key(item.target, item.rule)) || split.has(key(item.target, item.rule))) return void errors.push({ path: at, rule: 'unique', message: '같은 항목을 두 번 보고했습니다.' });
    split.set(key(item.target, item.rule), item);
  });
  if (errors.length) throw new ProjectError('VALIDATION_FAILED', { errors });

  const now = new Date().toISOString();
  const basesOf = (item: DraftDisagreement) => Object.fromEntries(AGENTS.flatMap((agent) => (item.bases?.[agent]?.trim() ? [[agent, item.bases[agent].trim()]] : [])));
  content.disagreements = (content.disagreements ?? []).flatMap((old): DraftDisagreement[] => {
    const k = key(old.target, old.rule);
    if (!askedKeys.has(k)) return [old];
    if (agreed.has(k)) return [];
    const again = split.get(k);
    if (!again) return [old];
    const bases = basesOf(again);
    return [{ target: again.target, rule: again.rule, results: { Claude: again.results.Claude, Codex: again.results.Codex }, ...(Object.keys(bases).length && { bases }), rejudgedAt: now }];
  });
  if (!content.disagreements.length) delete content.disagreements;
  const revision = await saveRevision(db, job, content);
  const splitAgain = [...split.keys()].filter((k) => !agreed.has(k)).length;
  const unanswered = askedKeys.size - agreed.size - splitAgain;
  const note = `합의 ${String(agreed.size)}건 · 다시 갈림 ${String(splitAgain)}건${unanswered ? ` · 답 없음 ${String(unanswered)}건` : ''}`;
  await setStep(db, job.id, 'rejudge', 'done', note);
  await setStep(db, job.id, 'approve', 'run');
  await log(db, job, `의견 다른 항목 다시 판단 — ${note} → 초안 r${String(revision)} (Task 내용 그대로, 판단만 갱신) — 팀장 승인 대기`);
  await changeEvent(db, job.project_id, { kind: 'draft', revision }, 'planning');
  return { revision };
}

/** 팀장이 요청해 승인 대기 초안 위에서 도는 단계(초안은 그대로 두고 결과만 새 revision으로 받는다) */
const LEAD_REQUEST = {
  rejudge: { label: '다시 판단', again: '「다시 판단」' },
  revise: { label: '부분 수정', again: '같은 Task·같은 지시로 「부분 수정」' },
} as const;
export type LeadRequestStep = keyof typeof LEAD_REQUEST;
export const isLeadRequestStep = (key: unknown): key is LeadRequestStep => key === 'rejudge' || key === 'revise';

/**
 * 「다시 판단」·「부분 수정」 Runner job이 결과 없이 끝났다(실패·취소·사용량 소진·결과 없이 완료). 초안은 그대로 두고 승인 대기로 돌아간다.
 * 왜 초기 분석 전체를 실패로 두지 않나: 초안은 멀쩡하고, 팀장은 같은 요청을 다시 하거나 재분석·승인 판단을 이어 갈 수 있다.
 * project/jobs.ts syncPlanningJob이 Runner job의 재개 단계(resumeStep)로 부른다. 처리했으면 true.
 */
/**
 * Runner 원문 속 초안 참조 이름(ref, 예: X1)을 화면 이름으로 바꾼다. Task는 「WBS 번호 「제목」」, Work Package는 「「제목」」.
 * 「다시 판단」·「부분 수정」 실패 메모와 멈춤 로그는 화면에 그대로 보이는데, 화면에는 내부 코드값을 보이지 않기 때문이다(PR #56 Codex 리뷰 P2).
 * 번호는 화면과 같다: Phase → Work Package → Task 순서(1.2.3). 초안에 없는 이름은 그대로 둔다.
 */
export function readableDraftRefs(text: string, draft: Pick<StoredDraft, 'phases' | 'wps' | 'tasks'>): string {
  const names = new Map<string, string>();
  draft.phases.forEach((ph, i) => {
    draft.wps.filter((w) => w.phaseRef === ph.ref).forEach((w, j) => {
      names.set(w.ref, `「${w.title}」`);
      draft.tasks.filter((t) => t.wpRef === w.ref).forEach((t, k) => { names.set(t.ref, `${String(i + 1)}.${String(j + 1)}.${String(k + 1)} 「${t.title}」`); });
    });
  });
  for (const t of draft.tasks) if (!names.has(t.ref)) names.set(t.ref, `「${t.title}」`);
  if (!names.size) return text;
  // 긴 이름부터 맞춘다(T1이 T10의 앞부분을 바꾸지 않게). 앞뒤가 이름 글자(영문·숫자·_·-, 또는 뒤에 오는 .숫자)면 다른 낱말의 일부다.
  const refs = [...names.keys()].sort((a, b) => b.length - a.length).map((ref) => ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return text.replace(new RegExp(`(?<![A-Za-z0-9_.-])(?:${refs.join('|')})(?![A-Za-z0-9_-]|\\.[A-Za-z0-9])`, 'g'), (ref) => names.get(ref) ?? ref);
}

/** 이 job의 승인 대기 초안(가장 최근 pending)으로 Runner 원문의 참조 이름을 바꾼다. 초안이 없으면 그대로다. */
export async function draftRefText(db: Db, job: PlanningJob, text: string): Promise<string> {
  const draft = (await db.query<{ content: StoredDraft }>("select content from wbs_drafts where job=$1 and status='pending' order by revision desc limit 1", [job.id])).rows[0];
  return draft ? readableDraftRefs(text, draft.content) : text;
}

export async function leadRequestStopped(db: Db, job: PlanningJob, step: LeadRequestStep, progress: ReadonlyMap<string, string>, state: string, error?: { code: string; message: string }): Promise<boolean> {
  // 요청 처리 중 = 그 단계가 대기·진행·방금 실패이고 아직 승인 대기로 돌아가지 않았다.
  if (job.kind !== 'bootstrap' || !['wait', 'run', 'fail'].includes(progress.get(step) ?? '')) return false;
  if (progress.get('approve') === 'run' || progress.get('draft') !== 'done') return false;
  // reconcile은 끊긴 job을 대신할 새 job이 이어 한다(M2-05). 여기서 되돌리지 않는다.
  if (state === 'reconcile') return true;
  const { label, again } = LEAD_REQUEST[step];
  const usage = error?.code === 'USAGE_EXHAUSTED';
  const reason = usage ? 'AI 구독 사용량이 소진되어 멈췄습니다' : error?.message ? await draftRefText(db, job, error.message) : (state === 'done' ? `Runner가 ${label} 결과를 보내지 않고 끝났습니다` : `Runner 작업이 ${state} 상태로 멈췄습니다`);
  await setStep(db, job.id, step, 'fail', reason);
  await setStep(db, job.id, 'approve', 'run');
  await db.query("update planning_jobs set status='running',fail=null where id=$1", [job.id]);
  await log(db, job, `${label} 멈춤 — ${reason}. 초안은 그대로입니다. ${usage ? '사용량이 갱신된 뒤 ' : ''}${again}을 다시 누르면 이미 받은 답은 다시 사지 않고 이어 합니다.`);
  return true;
}

/** 팀장 결정: 다시 판단해도 갈린 항목에만. 사유 필수. */
export async function decideBootstrapJudgement(db: Db, body: { revision: number; target: string; rule: JudgedRule; result: 'met' | 'not_met'; reason: string }) {
  const { job, draft } = await leadDraft(db, body.revision);
  const content = structuredClone(draft.content);
  const task = content.tasks.find((t) => t.ref === body.target);
  if (!task) throw new ProjectError('INVALID_TRANSITION', { message: '초안에 없는 Task입니다.' });
  const reason = body.reason.trim();
  if (!reason) throw new ProjectError('VALIDATION_FAILED', { errors: [{ path: 'reason', rule: 'required', message: '결정 사유를 적으세요.' }] });
  const hash = subjectHash(draftSource(task));
  const record = task.judgedRules ?? { schemaVersion: 1 as const, items: [] };
  const previous = record.leadDecisions?.find((d) => d.rule === body.rule && d.subjectHash === hash);
  const open = openDisagreements(content).find((d) => d.target === body.target && d.rule === body.rule);
  if (!open && !previous) {
    throw new ProjectError('INVALID_TRANSITION', { message: '두 Agent의 의견이 갈린 항목이 아닙니다. 팀장 결정은 다시 판단해도 갈린 항목에만 할 수 있습니다.' });
  }
  if (open && !open.rejudgedAt) {
    throw new ProjectError('INVALID_TRANSITION', { message: '먼저 「다시 판단」으로 두 Agent에게 다시 물어 주세요. 한 번도 다시 판단하지 않은 항목은 팀장이 정할 수 없습니다.' });
  }
  const agents = open
    ? Object.fromEntries(AGENTS.map((agent) => [agent, { result: open.results[agent], ...(open.bases?.[agent] && { basis: open.bases[agent] }) }])) as Record<Agent, LeadDecision['agents'][Agent]>
    : (previous as LeadDecision).agents;
  const decision: LeadDecision = { rule: body.rule, result: body.result, decidedBy: LEAD as '팀장', reason, decidedAt: new Date().toISOString(), subjectHash: hash, agents };
  task.judgedRules = { ...record, leadDecisions: [...(record.leadDecisions ?? []).filter((d) => d.rule !== body.rule), decision] };
  if (content.disagreements) {
    content.disagreements = content.disagreements.filter((d) => d.target !== body.target || d.rule !== body.rule);
    if (!content.disagreements.length) delete content.disagreements;
  }
  const revision = await saveRevision(db, job, content);
  await log(db, job, `팀장 결정${previous ? ' 변경' : ''} — 「${task.title}」 ${ruleText(body.rule)}: ${WORD[body.result]} · 사유: ${reason} (Claude ${WORD[agents.Claude.result]} · Codex ${WORD[agents.Codex.result]}) → 초안 r${String(revision)}`);
  await changeEvent(db, job.project_id, { kind: 'draft', revision }, 'planning');
  return { revision };
}

/** 승인 때 Task 이력에 남길 팀장 결정 문장 */
export function leadDecisionHistory(decision: LeadDecision): string {
  return `초기 WBS 초안 팀장 결정 — ${ruleText(decision.rule)}: ${WORD[decision.result]} · 사유: ${decision.reason} (Claude ${WORD[decision.agents.Claude.result]} · Codex ${WORD[decision.agents.Codex.result]})`;
}
