import { ANALYSIS_ORDER, SPLIT_RULES, type AgentName, type RejudgeAsk, type SplitRule } from './agents.ts';
import { bindingProblem, bound, boundRef, judgedContentHash } from './binding.ts';
import { agreeJudgements } from './consensus.ts';
import { judgedOfDraftTask } from './judged.ts';
import { PlanningPayloadError, type BootJob, type BootstrapPayload } from './payload.ts';
import { withRelations } from './relations.ts';
import { JobRun, PlanningAgentFailed, type PlanningOutcome } from './run.ts';
import { runSteps, type Step } from './steps.ts';

/*
 * 「의견 다른 항목만 다시 판단」(resumeStep=rejudge, 2026-12-02 owner 결정).
 *
 * 왜: 재분석은 WBS 전체를 새로 만들어 매번 다른 곳에서 의견 다름이 생겼다(운영 r2 1건 → r3 3건).
 * 그래서 팀장이 승인 대기 초안에서 누르면, 초안 내용은 그대로 두고 두 Agent의 결론이 갈린 (Task, 규칙)만 다시 묻는다.
 *
 * 묻는 방법
 * - 서버가 payload.rejudge에 초안(판단 기록 뺀 Task·관계)과 항목·앞선 두 결론·근거를 준다. Runner는 처음 판단과 같은 방법으로
 *   판단 대상 내용(judgedOfDraftTask)과 관계 정보(withRelations)를 만든다. 대상은 갈린 Task뿐이고 관계 표에는 초안 전체를 쓴다.
 * - 각 Agent에게 한 번씩 묻는다(유료 호출 보통 2번. 답 형식이 틀리면 CLI 어댑터가 Agent마다 형식 수정을 최대 1번 더 요청해 최대 4번). 요청에 그 Agent 자신의 앞선 결론·근거와 상대 Agent의 결론·근거를 함께 준다.
 *   상대 근거를 주는 이유: 같은 질문만 다시 하면 같은 답이 나오기 쉽다. 서로 근거를 보고 다시 생각하게 한다.
 * - 저장 키는 (job 내용 + 입력)이다(run.call, PR #50 규칙). 같은 초안·같은 항목으로 다시 누르면 이미 받은 답을 다시 사지 않는다.
 *   재분석은 회차(runNo)가 바뀌므로 다른 진행 기록을 쓴다.
 * 합치기: 처음 판단과 같은 consensus.ts 규칙. 두 결론이 같을 때만 기록하고, 다르면 의견 다름으로 보고한다. 물은 항목 밖의 답은 버린다.
 */

const LABEL = '의견 다른 항목 다시 판단';
const QUESTION = '분할 규칙 다시 판단';

/** 다시 묻는 요청의 안내 글. 실제 CLI 어댑터는 요청 본문(rejudge.guide)에 그대로 넣는다. */
export const REJUDGE_GUIDE = [
  '이전 판단에서 두 Agent의 결론이 갈린 항목만 다시 판단합니다. rejudge.items의 (target, rule)만 답하세요.',
  'yours는 당신의 이전 결론과 근거, other는 다른 Agent의 결론과 근거입니다. basis가 null이면 그 근거가 남아 있지 않은 것입니다.',
  '상대 근거가 맞으면 결론을 바꾸고, 틀렸다고 보면 어느 부분이 왜 틀렸는지 근거에 적으세요. 상대를 따르는 것 자체가 목표는 아닙니다.',
  'Task 내용은 이전 판단 때와 같습니다. ruleGuide의 정의와 relations 정보를 다시 확인하세요.',
].join(' ');

type Item = NonNullable<BootJob['payload']['rejudge']>['items'][number];
const isSplitRule = (rule: string): rule is SplitRule => (SPLIT_RULES as readonly string[]).includes(rule);

export async function runRejudge(run: JobRun<BootJob>, payload: BootstrapPayload, decisionGuide: string): Promise<PlanningOutcome> {
  const ask = payload.rejudge;
  if (!ask?.items.length) throw new PlanningPayloadError('다시 판단 작업에 다시 물을 항목(rejudge)이 없습니다.');
  const tasks = new Map(ask.draft.tasks.map((task) => [task.ref, task]));
  const items = ask.items.filter((item): item is Item & { rule: SplitRule } => tasks.has(item.target) && isSplitRule(item.rule));
  if (items.length !== ask.items.length) throw new PlanningPayloadError('다시 판단 항목이 초안에 없는 Task·규칙을 가리킵니다.');
  const content = new Map([...tasks].map(([ref, task]) => [ref, judgedOfDraftTask(task)]));
  const targets = [...new Set(items.map((item) => item.target))];
  const rules = SPLIT_RULES.filter((rule) => items.some((item) => item.rule === rule));
  const asked = new Set(items.map((item) => `${item.target}\u0000${item.rule}`));
  // 처음 판단과 같은 관계 정보: 대상은 갈린 Task, 관계 표는 초안 전체 Task·선행 관계.
  const related = withRelations(targets.map((target) => ({ target, content: content.get(target) as ReturnType<typeof judgedOfDraftTask> })),
    ask.draft.tasks.map((t) => ({ target: t.ref, wp: t.wpRef, workType: t.workType, content: content.get(t.ref) as ReturnType<typeof judgedOfDraftTask> })),
    ask.draft.deps.map((d) => ({ pred: d.predRef, succ: d.succRef, type: d.depType })));
  const inputOf = (agent: AgentName) => {
    const other = ANALYSIS_ORDER.find((name) => name !== agent) as AgentName;
    const rejudge: RejudgeAsk = { guide: REJUDGE_GUIDE, items: items.map((item) => ({
      target: item.target, rule: item.rule,
      yours: { result: item.results[agent], basis: item.bases?.[agent] ?? null },
      other: { agent: other, result: item.results[other], basis: item.bases?.[other] ?? null },
    })) };
    return { rules, ...related, decisionGuide, rejudge };
  };
  // 전송 직전 대조: 합의 기록마다 그 Task의 보여 준 내용에 묶였는지 본다. 진행 기록에서 다시 읽은 본문도 같은 검사를 거친다.
  const bind = (request: unknown) => {
    for (const entry of (request as { body?: { judgements?: { target: string; judgedRules: unknown }[] } }).body?.judgements ?? []) {
      const shown = content.get(entry.target);
      if (!shown) return `${entry.target}은 다시 판단한 Task가 아닙니다`;
      const problem = bindingProblem(entry.judgedRules, judgedContentHash(shown), entry.target);
      if (problem) return problem;
    }
    return null;
  };
  let revision = 0;
  const step: Step = {
    key: 'rejudge', label: LABEL, kind: 'agent', saved: () => false,
    run: async () => {
      const response = await run.reporter.send('submitRejudge', 'rejudge', () => bound(async () => {
        // 두 Agent에게 각각 한 번. 서로의 이번 답은 넘기지 않는다(이전 결론·근거만 준다).
        const verdicts = {} as Record<AgentName, Awaited<ReturnType<typeof run.author.judgeRules>>>;
        for (const agent of ANALYSIS_ORDER) {
          const input = inputOf(agent);
          verdicts[agent] = await run.call(run.ctx.agents[agent], QUESTION, (a) => a.judgeRules({ jobId: run.job.id, ...input }), input);
        }
        const { records, disagreements } = agreeJudgements(targets, rules, verdicts,
          { judgedAt: run.iso(), sourceRef: run.job.id, sourceRefFor: (ref) => boundRef(judgedContentHash(content.get(ref) as ReturnType<typeof judgedOfDraftTask>)) });
        const judgements = targets.flatMap((target) => {
          const agreed = (records.get(target)?.items ?? []).filter((item) => asked.has(`${target}\u0000${item.rule}`));
          return agreed.length ? [{ target, judgedRules: { schemaVersion: 1 as const, items: agreed } }] : [];
        });
        const split = disagreements.flatMap((d) => {
          const { Claude, Codex } = d.results ?? {};
          if (d.reason !== 'disagree' || !Claude || !Codex || !asked.has(`${d.target}\u0000${d.rule}`)) return [];
          return [{ target: d.target, rule: d.rule, results: { Claude, Codex }, ...(d.bases && { bases: d.bases }) }];
        });
        return { params: { jobId: run.job.id }, body: { fence: run.job.fence, revision: ask.revision, judgements, disagreements: split } };
      }, bind, (problem) => new PlanningAgentFailed('Runner', LABEL, problem)), { bind, to: { params: { jobId: run.job.id } } });
      revision = response.body.revision;
      // 단계 완료는 서버가 결과 등록 때 기록한다.
      return null;
    },
  };
  const failed = await runSteps(run, [step]);
  if (failed) return failed;
  return { status: 'done', result: { rejudged: items.length, revision } };
}
