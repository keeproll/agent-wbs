import { SPLIT_RULES, type DraftContent, type ReviseContent, type ReviseRequest } from './agents.ts';
import { bindingProblem, bound, boundRef, canonicalJson, judgedContentHash, withoutJudged } from './binding.ts';
import { agreeEstimates, agreeJudgements } from './consensus.ts';
import { judgedOfDraftTask } from './judged.ts';
import { draftProblem, pipelineTaskProblem } from './output-contract.ts';
import { PlanningPayloadError, type BootJob, type BootstrapPayload } from './payload.ts';
import { withRelations } from './relations.ts';
import type { ApiRequest } from '../api/client.ts';
import { JobRun, PlanningAgentFailed, type PlanningOutcome } from './run.ts';
import { runSteps, type Step } from './steps.ts';
import { WORKLOAD_GUIDE } from './workload-guide.ts';

/*
 * 「부분 수정」(resumeStep=revise, 가이드 밖 owner 결정 2026-12-02).
 *
 * 왜: 승인 전 초안을 고치는 길이 재분석(WBS 전체를 새로 만듦)뿐이라, 한 Task를 고치려 해도 매번 다른 곳에서 새 문제가 생겼다
 * (운영 r6: 「Fastify 서버 골격·health 구현」 한 Task의 규칙 7 불충족). 그래서 팀장이 고른 Task만 고치고, 바뀐 Task만 다시 판단받는다.
 *
 * 묻는 순서(유료 호출)
 * 1. 작성자(Planning) 한 Agent에게 수정을 묻는다: 보통 1번.
 * 2. 내용이 바뀐 Task와 새 Task를 두 Agent에게 추정받는다: 보통 2번(바뀐 Task가 몇 개여도 한 번에 묻는다. 바뀐 Task가 없으면 묻지 않는다).
 * 3. 바뀐 Task·새 Task·관계만 바뀐 Task를 두 Agent에게 분할 판단받는다: 보통 2번(판단할 Task가 없으면 묻지 않는다).
 * 답 형식이 틀리면 다른 Planning 호출과 같이 호출마다 형식 수정을 최대 1번 더 요청한다. 그래서 보통 5번, 최대 10번이다.
 * 저장 키는 (job 내용 + 입력)이다(run.call, PR #50). 같은 초안·같은 Task·같은 지시로 다시 요청하면 이미 받은 답을 다시 사지 않는다.
 *
 * 수정 범위(서버 project/revise.ts와 같은 규칙. 서버가 다시 검사한다)
 * - 고른 Task(targets): 모든 칸. 직접 연결된 선행·후행 Task(neighbors): 범위(overview.scope·out)와 인수 조건(ac)만.
 * - 새 Task: 새 ref, 있는 Work Package, 고칠 수 있는 Task와 (다른 새 Task를 거쳐서라도) 선행 관계로 이어짐.
 * - 선행 관계: 더하거나 뺀 관계마다 한쪽 끝이 고른 Task나 새 Task.
 * 범위를 어긴 답은 형식 수정 요청(1번)으로 다시 받는다. 그래도 어기면 단계 실패이고 초안은 그대로다.
 */

const LABEL = '부분 수정';
const QUESTION = '초안 부분 수정';

/** 작성자에게 주는 안내 글. 실제 CLI 어댑터는 요청 본문(guide)에 그대로 넣는다. */
export const REVISE_GUIDE = [
  '팀장이 고른 Task(targets)를 수정 지시(instruction)대로 고칩니다. 초안의 다른 부분은 그대로 둡니다.',
  'targets의 Task는 모든 칸을 고칠 수 있습니다(ref는 바꾸지 않음). neighbors(targets와 직접 연결된 선행·후행 Task)는 overview.scope·overview.out·ac만 고칠 수 있습니다.',
  '필요하면 새 Task를 더할 수 있습니다. 새 Task는 초안에 없는 새 ref를 쓰고, 있는 wpRef에 넣고, depsAdd로 targets나 neighbors와 선행 관계를 이어야 합니다.',
  '선행 관계는 depsAdd(더하기·종류 바꾸기)와 depsRemove(빼기)로 적습니다. 관계마다 한쪽 끝은 targets나 새 Task여야 합니다.',
  'tasks에는 바꾼 Task와 새 Task만 전체 내용으로 넣습니다. 바꾸지 않은 Task는 넣지 않습니다. Task를 지우거나 Phase·Work Package를 바꾸지 않습니다.',
  'holds는 고른 Task가 지금 승인을 막는 이유입니다. 그 이유가 풀리도록 고치세요.',
].join(' ');

type Dep = DraftContent['deps'][number];
type Report = Omit<ApiRequest<'submitRevise'>, 'idempotencyKey' | 'epoch'>;
type NewTask = DraftContent['tasks'][number];
const depKey = (dep: { predRef: string; succRef: string }) => `${dep.predRef}\u0000${dep.succRef}`;

/** 고른 Task와 직접 연결된 선행·후행 Task(고른 Task 제외). 서버 reviseNeighbors와 같다. */
export function reviseNeighbors(deps: readonly Dep[], targets: readonly string[]): string[] {
  const picked = new Set(targets);
  const out = new Set<string>();
  for (const dep of deps) {
    if (picked.has(dep.predRef) && !picked.has(dep.succRef)) out.add(dep.succRef);
    if (picked.has(dep.succRef) && !picked.has(dep.predRef)) out.add(dep.predRef);
  }
  return [...out];
}

/** Task 내용 비교용: 추정·판단 기록·서버 지문을 뺀 칸 */
function contentOf(task: object): string {
  const copy: Record<string, unknown> = { ...task };
  delete copy.estimate;
  delete copy.judgedRules;
  delete copy.subjectHash;
  return canonicalJson(copy);
}
/** 직접 연결 Task에서 고칠 수 없는 칸(범위·인수 조건을 뺀 나머지) */
function fixedOf(task: object): string {
  const copy = JSON.parse(contentOf(task)) as Record<string, unknown>;
  delete copy.ac;
  if (copy.overview && typeof copy.overview === 'object') {
    const rest = { ...(copy.overview as Record<string, unknown>) };
    delete rest.scope;
    delete rest.out;
    copy.overview = rest;
  }
  return canonicalJson(copy);
}

export interface Revised {
  /** 고친 뒤 초안 Task 전체(바뀌지 않은 Task는 payload 그대로) */
  tasks: (NewTask & { estimate?: unknown })[];
  deps: Dep[];
  changed: string[]; added: string[];
  /** 내용은 같고 선행·후행 관계만 바뀐 기존 Task */
  relations: string[];
}

/** 작성자 답을 초안에 합친다. 범위를 어기면 problem. 서버 mergeRevision과 같은 규칙이다. */
export function mergeRevise(request: Pick<ReviseRequest, 'draft' | 'targets' | 'neighbors' | 'subagentDefs'> & Partial<Pick<ReviseRequest, 'allowedModels'>>, content: ReviseContent): { revised: Revised } | { problem: string } {
  const original = new Map((request.draft.tasks as NewTask[]).map((task) => [task.ref, task]));
  const targets = new Set(request.targets);
  const editable = new Set([...request.targets, ...request.neighbors]);
  const changed = new Map<string, NewTask>();
  const added = new Map<string, NewTask>();
  // 문제 문장은 실패하면 화면에도 보인다. 초안 Task는 참조 이름(서버가 WBS 번호·제목으로 바꾼다), 새 Task는 제목, 어디에도 없는 Task는 설명으로 쓴다.
  // 새 Task·없는 Task의 참조 이름은 서버도 바꿀 수 없어 내부 코드값이 그대로 보이기 때문이다(PR #56 리뷰 P2).
  const name = (ref: string) => {
    if (original.has(ref)) return ref;
    const task = added.get(ref);
    return task ? `새 Task 「${task.title}」` : '초안에도 새 Task에도 없는 Task';
  };
  for (const task of content.tasks) {
    if (changed.has(task.ref) || added.has(task.ref)) return { problem: `${name(task.ref)}를 두 번 보냈습니다.` };
    const before = original.get(task.ref);
    if (!before) { added.set(task.ref, task); continue; }
    if (!editable.has(task.ref)) return { problem: `${task.ref}는 고른 Task도 아니고 고른 Task와 직접 연결되지도 않아 고칠 수 없습니다.` };
    if (contentOf(before) === contentOf(task)) continue;
    if (!targets.has(task.ref) && fixedOf(before) !== fixedOf(task)) return { problem: `${task.ref}는 고른 Task와 직접 연결된 Task라 범위(overview.scope·out)와 인수 조건(ac)만 고칠 수 있습니다.` };
    changed.set(task.ref, task);
  }
  const known = (ref: string) => original.has(ref) || added.has(ref);
  // 관계는 고른 Task나 새 Task에 닿는 것만 바꿀 수 있다. 직접 연결 Task끼리·직접 연결 Task와 먼 Task 사이 관계는 그대로다.
  const touchable = (ref: string) => targets.has(ref) || added.has(ref);
  const deps = new Map(request.draft.deps.map((dep) => [depKey(dep), dep]));
  const relations = new Set<string>();
  for (const dep of content.depsRemove) {
    if (!deps.has(depKey(dep))) return { problem: `없는 선행 관계(${name(dep.predRef)} → ${name(dep.succRef)})는 뺄 수 없습니다.` };
    if (!touchable(dep.predRef) && !touchable(dep.succRef)) return { problem: `고른 Task·새 Task에 닿지 않는 선행 관계(${name(dep.predRef)} → ${name(dep.succRef)})는 뺄 수 없습니다.` };
    deps.delete(depKey(dep));
    relations.add(dep.predRef).add(dep.succRef);
  }
  for (const dep of content.depsAdd) {
    if (!known(dep.predRef) || !known(dep.succRef)) return { problem: `선행 관계(${name(dep.predRef)} → ${name(dep.succRef)})가 없는 Task를 가리킵니다.` };
    if (dep.predRef === dep.succRef) return { problem: `${name(dep.predRef)}를 자기 자신의 선행으로 둘 수 없습니다.` };
    if (!touchable(dep.predRef) && !touchable(dep.succRef)) return { problem: `고른 Task·새 Task에 닿지 않는 선행 관계(${name(dep.predRef)} → ${name(dep.succRef)})는 더하거나 바꿀 수 없습니다.` };
    const same = deps.get(depKey(dep));
    if (same?.depType === dep.depType) continue;
    deps.set(depKey(dep), { predRef: dep.predRef, succRef: dep.succRef, depType: dep.depType });
    relations.add(dep.predRef).add(dep.succRef);
  }
  const finalDeps = [...deps.values()];
  // 새 Task는 고칠 수 있는 Task에 (다른 새 Task를 거쳐서라도) 이어져야 한다.
  const reach = new Set<string>();
  for (let grew = true; grew;) {
    grew = false;
    for (const dep of finalDeps) {
      for (const [from, to] of [[dep.predRef, dep.succRef], [dep.succRef, dep.predRef]] as const) {
        if (added.has(to) && !reach.has(to) && (editable.has(from) || reach.has(from))) { reach.add(to); grew = true; }
      }
    }
  }
  const lonely = [...added.keys()].find((ref) => !reach.has(ref));
  if (lonely) return { problem: `${name(lonely)}는 고른 Task나 직접 연결된 Task와 선행 관계로 이어져야 합니다.` };
  const wps = new Set(request.draft.wps.map((wp) => wp.ref));
  const misplaced = [...added.values()].find((task) => !wps.has(task.wpRef));
  if (misplaced) return { problem: `${name(misplaced.ref)}의 Work Package가 초안에 없습니다. 초안에 있는 Work Package를 고르세요.` };
  // 순환: 고친 관계로 Task 순서를 끝까지 정할 수 있어야 한다.
  const indegree = new Map([...original.keys(), ...added.keys()].map((ref) => [ref, 0]));
  for (const dep of finalDeps) indegree.set(dep.succRef, (indegree.get(dep.succRef) ?? 0) + 1);
  const queue = [...indegree].filter(([, n]) => n === 0).map(([ref]) => ref);
  // 배열 반복자는 도는 동안 뒤에 더한 원소도 본다.
  for (const ref of queue) {
    for (const dep of finalDeps.filter((d) => d.predRef === ref)) {
      const n = (indegree.get(dep.succRef) ?? 0) - 1;
      indegree.set(dep.succRef, n);
      if (n === 0) queue.push(dep.succRef);
    }
  }
  if (queue.length !== indegree.size) return { problem: '고친 선행 관계에 순환이 생깁니다.' };
  // 새 Task는 같은 Work Package의 마지막 Task 뒤(서버와 같은 자리)
  const tasks: Revised['tasks'] = (request.draft.tasks as NewTask[]).map((task) => changed.get(task.ref) ?? task);
  for (const task of added.values()) {
    const last = tasks.findLastIndex((t) => t.wpRef === task.wpRef);
    tasks.splice(last < 0 ? tasks.length : last + 1, 0, task);
  }
  // 검사 정의 Task 규칙: 고치기 전 초안이 이 규칙을 지킨 모양이면 고친 뒤에도 지켜야 한다(서버와 같다).
  if (pipelineTaskProblem({ tasks: request.draft.tasks as NewTask[], deps: request.draft.deps }) === null) {
    const problem = pipelineTaskProblem({ tasks, deps: finalDeps });
    if (problem) return { problem };
  }
  const subagents = draftProblem({ tasks: [...changed.values(), ...added.values()], deps: finalDeps }, { subagentDefs: request.subagentDefs, ...(request.allowedModels && { allowedModels: request.allowedModels }) });
  if (subagents) return { problem: subagents };
  const relationOnly = [...relations].filter((ref) => original.has(ref) && !changed.has(ref));
  if (!changed.size && !added.size && !relationOnly.length) return { problem: '고친 내용이 없습니다. 수정 지시대로 고른 Task를 고치세요.' };
  return { revised: { tasks, deps: finalDeps, changed: [...changed.keys()], added: [...added.keys()], relations: relationOnly } };
}

/** 형식 수정 루프(cli.ts)와 단계가 같이 쓰는 검사. 요청 없이 부르면 대조하지 않는다. */
export function reviseProblem(content: ReviseContent, request: unknown): string | null {
  const r = request as Partial<ReviseRequest> | undefined;
  if (!r?.draft || !Array.isArray(r.targets) || !Array.isArray(r.neighbors)) return null;
  const merged = mergeRevise(r as ReviseRequest, content);
  return 'problem' in merged ? merged.problem : null;
}

export async function runRevise(run: JobRun<BootJob>, payload: BootstrapPayload, decisionGuide: string): Promise<PlanningOutcome> {
  const ask = payload.revise;
  if (!ask?.targets.length) throw new PlanningPayloadError('부분 수정 작업에 고칠 Task(revise)가 없습니다.');
  const draft = ask.draft as ReviseRequest['draft'];
  const refs = new Set((draft.tasks as NewTask[]).map((task) => task.ref));
  if (ask.targets.some((ref) => !refs.has(ref))) throw new PlanningPayloadError('부분 수정 대상이 초안에 없는 Task를 가리킵니다.');
  const request: Omit<ReviseRequest, 'jobId'> = {
    guide: REVISE_GUIDE, instruction: ask.instruction, targets: ask.targets, neighbors: reviseNeighbors(draft.deps, ask.targets),
    holds: ask.holds, draft, subagentDefs: payload.subagentDefs, decisionGuide, workloadGuide: WORKLOAD_GUIDE,
    ...(payload.splitSettings && { splitSettings: payload.splitSettings }), ...(payload.allowedModels && { allowedModels: payload.allowedModels }),
  };
  // 관계만 바뀐 Task는 내용이 그대로라 판단 대상은 payload 초안의 그 Task다. 진행 기록에서 다시 읽은 본문도 이 값으로 대조한다.
  const kept = new Map((draft.tasks as NewTask[]).map((task) => [task.ref, judgedOfDraftTask(task as never)]));
  // 전송 직전 대조: 바뀐 Task의 판단은 고친 내용에, 관계만 바뀐 Task의 판단은 그 Task 내용에 묶였는지 본다.
  const bind = (body: unknown) => {
    const sent = (body as { body?: { tasks?: Record<string, unknown>[]; judgements?: { target: string; judgedRules: unknown }[] } }).body;
    for (const t of sent?.tasks ?? []) {
      const problem = bindingProblem(t.judgedRules, judgedContentHash(judgedOfDraftTask(withoutJudged(t) as never)), String(t.ref));
      if (problem) return problem;
    }
    for (const entry of sent?.judgements ?? []) {
      const content = kept.get(entry.target);
      if (!content) return `${entry.target}은 초안에 있던 Task가 아닙니다`;
      const problem = bindingProblem(entry.judgedRules, judgedContentHash(content), entry.target);
      if (problem) return problem;
    }
    return null;
  };
  let revision = 0;
  const step: Step = {
    key: 'revise', label: LABEL, kind: 'agent', saved: () => false,
    run: async () => {
      const response = await run.reporter.send('submitRevise', 'revise', () => bound<Report>(async () => {
        const content = await run.ask(QUESTION, (a) => a.reviseDraft({ jobId: run.job.id, ...request }), request);
        const merged = mergeRevise(request, content);
        if ('problem' in merged) throw new PlanningAgentFailed(run.author.name, LABEL, merged.problem);
        const { revised } = merged;
        // 바뀐 Task·새 Task는 고친 뒤 초안 순서로 묻고 보낸다.
        const freshRefs = revised.tasks.map((task) => task.ref).filter((ref) => revised.changed.includes(ref) || revised.added.includes(ref));
        const fresh = revised.tasks.filter((task) => freshRefs.includes(task.ref)).map((task) => {
          const copy: Record<string, unknown> = { ...task };
          delete copy.estimate;
          return copy as NewTask;
        });
        // 추정: 바뀐 Task·새 Task만(추정은 판단 기록이 아니므로 작성자 내용을 그대로 보여 준다).
        const finals = new Map<string, NewTask & { estimate: Record<string, unknown> }>();
        if (fresh.length) {
          const estimateInput = { workloadGuide: WORKLOAD_GUIDE, ...(payload.splitSettings && { splitSettings: payload.splitSettings }), tasks: fresh.map((t) => ({ ref: t.ref, content: t })), decisionGuide };
          const estimates = await run.both('작업량 추정', (a) => a.estimate({ jobId: run.job.id, ...estimateInput }), estimateInput);
          let agreed;
          try { agreed = new Map(agreeEstimates(freshRefs, estimates).map((e) => [e.ref, e])); }
          catch (error) { throw new PlanningAgentFailed('Runner', '추정 합의', error instanceof Error ? error.message : String(error)); }
          for (const task of fresh) {
            const e = agreed.get(task.ref);
            if (!e) throw new Error(`${task.ref} 추정이 없습니다.`);
            finals.set(task.ref, { ...task, estimate: { estHours: e.estHours, loHours: e.loHours, hiHours: e.hiHours, confidence: e.confidence, basis: e.basis, agreedBy: e.agreedBy,
              ...(e.independentEstimates && { independentEstimates: e.independentEstimates }), ...(e.tokensK !== undefined && { tokensK: e.tokensK }) } });
          }
        }
        // 분할 판단: 바뀐 Task·새 Task·관계만 바뀐 Task. 관계 표는 고친 뒤 초안 전체로 만든다(처음 판단과 같은 모양).
        const all = revised.tasks.map((task) => finals.get(task.ref) ?? task);
        const shown = new Map(all.map((task) => [task.ref, judgedOfDraftTask(task as never)]));
        const targets = [...freshRefs, ...revised.relations];
        let records = new Map<string, { schemaVersion: 1; items: unknown[] }>();
        let split: { target: string; rule: (typeof SPLIT_RULES)[number]; results: { Claude: 'met' | 'not_met'; Codex: 'met' | 'not_met' }; bases?: Partial<Record<'Claude' | 'Codex', string>> }[] = [];
        if (targets.length) {
          const judgeInput = { rules: SPLIT_RULES, ...withRelations(targets.map((ref) => ({ target: ref, content: shown.get(ref) as ReturnType<typeof judgedOfDraftTask> })),
            all.map((t) => ({ target: t.ref, wp: t.wpRef, workType: t.workType, content: shown.get(t.ref) as ReturnType<typeof judgedOfDraftTask> })),
            revised.deps.map((d) => ({ pred: d.predRef, succ: d.succRef, type: d.depType }))), decisionGuide };
          const verdicts = await run.both('분할 규칙 판단', (a) => a.judgeRules({ jobId: run.job.id, ...judgeInput }), judgeInput);
          const result = agreeJudgements(targets, SPLIT_RULES, verdicts,
            { judgedAt: run.iso(), sourceRef: run.job.id, sourceRefFor: (ref) => boundRef(judgedContentHash(shown.get(ref) as ReturnType<typeof judgedOfDraftTask>)) });
          records = result.records as typeof records;
          // 두 Agent가 모두 답했고 결론만 다른 것만 「의견 다름」으로 보고한다(초안 등록과 같다).
          split = result.disagreements.flatMap((d) => {
            const { Claude, Codex } = d.results ?? {};
            if (d.reason !== 'disagree' || !Claude || !Codex || !(SPLIT_RULES as readonly string[]).includes(d.rule)) return [];
            return [{ target: d.target, rule: d.rule as (typeof SPLIT_RULES)[number], results: { Claude, Codex }, ...(d.bases && { bases: d.bases }) }];
          });
        }
        const empty = { schemaVersion: 1 as const, items: [] };
        return { params: { jobId: run.job.id }, body: {
          fence: run.job.fence, revision: ask.revision,
          tasks: freshRefs.map((ref) => ({ ...(finals.get(ref) as NewTask & { estimate: Record<string, unknown> }), judgedRules: records.get(ref) ?? empty })),
          deps: revised.deps,
          judgements: revised.relations.flatMap((ref) => (records.get(ref)?.items.length ? [{ target: ref, judgedRules: records.get(ref) }] : [])),
          disagreements: split,
        } } as Report;
      }, bind, (problem) => new PlanningAgentFailed('Runner', LABEL, problem)), { bind, to: { params: { jobId: run.job.id } } });
      revision = response.body.revision;
      // 단계 완료는 서버가 결과 등록 때 기록한다.
      return null;
    },
  };
  const failed = await runSteps(run, [step]);
  if (failed) return failed;
  return { status: 'done', result: { revised: ask.targets.length, revision } };
}
