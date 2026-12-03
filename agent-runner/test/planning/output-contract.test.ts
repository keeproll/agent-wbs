import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { ReviseContent } from '../../src/planning/agents.ts';
import type { Agent } from '../../src/api/generated/client.ts';
import { CP_RULES, SPLIT_RULES, type DraftContent, type EstimateVerdict, type ProposalContent, type RuleVerdict, type SplitContent, type SplitVerdict } from '../../src/planning/agents.ts';
import { PlanningCheckpoints } from '../../src/planning/checkpoint.ts';
import { planningAgents, planningOutputSchema, PLANNING_OUTPUTS } from '../../src/planning/cli.ts';
import { agreeEstimates, agreeJudgements, agreeSplitJudgements } from '../../src/planning/consensus.ts';
import { isAnalysis, isAnalysisPair, isCross, isEstimates } from '../../src/planning/guards.ts';
import { runPlanningJob } from '../../src/planning/index.ts';
import { changeSubjects, plainOps, splitContext } from '../../src/planning/input-diff.ts';
import { judgedOfDraftTask, splitTasksOf } from '../../src/planning/judged.ts';
import { describeSchemaErrors, draftProblem, FIELD_LABELS, normalizeOutput, outputProblem, splitProblem, type PlanningMethod } from '../../src/planning/output-contract.ts';
import { bodyOf, bootstrapJob, content, context, fakeApi, progress, tempHome, wbsSnapshot } from './harness.ts';

/*
 * 출력 계약 시험: AI 답의 첫 형식 검사(Schema)와 Runner가 뒤에서 하는 검사(저장 guard 등)가 같은 계약을 쓰는지 본다.
 * 운영 #14(2026-11-30): 교차 검토 답이 선택 항목 tech.conditionJudgements를 생략했다.
 * 첫 검사는 통과했는데 저장 검사가 「모양이 다릅니다」로 거부해 유료 호출 한 번을 버렸다.
 */

const lines = (records: unknown[]) => ({ code: 0, stderr: '', stdout: records.map((r) => `${JSON.stringify(r)}\n`).join('') });
/** Claude·Codex CLI의 JSONL 출력 모양(test/fakes/agent-cli.mjs와 같음) */
const reply = (agent: Agent, text: string) => (agent === 'Codex'
  ? lines([{ type: 'thread.started', thread_id: 'thread-1' }, { type: 'item.completed', item: { type: 'agent_message', text } }, { type: 'turn.completed', usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } }])
  : lines([{ type: 'system', subtype: 'init', session_id: 'session-1' }, { type: 'result', subtype: 'success', is_error: false, result: text }]));

/** #14와 같은 모양: summary 문자열, reviews 객체 3개, tech.decisions 객체 3개, tech.conditionJudgements 없음 */
const cross14 = {
  summary: '합의안 요약',
  reviews: [1, 2, 3].map((n) => ({ topic: `주제 ${String(n)}`, kind: 'agree', codex: '동의', claude: '동의' })),
  tech: { decisions: [1, 2, 3].map((n) => ({ area: `영역 ${String(n)}`, title: '제목', choice: '선택', reason: '이유', alternatives: '' })) },
};
const analysis = { summary: '분석', items: ['항목'] };

let home: string;
let cleanup: () => Promise<void>;
beforeEach(async () => ({ home, cleanup } = await tempHome()));
afterEach(async () => cleanup());

/** 실제 CLI 어댑터(planningAgents)에 가짜 CLI 출력을 물린다. 유료 호출 없음. */
function cliAgents(answer: (agent: Agent, prompt: string) => unknown, raw = false) {
  const calls: { agent: Agent; prompt: string }[] = [];
  const warnings: string[] = [];
  const agents = planningAgents(async (agent, prompt) => {
    calls.push({ agent, prompt });
    const value = answer(agent, prompt);
    return reply(agent, raw ? String(value) : JSON.stringify(value));
  }, { warn: (message) => { warnings.push(message); } });
  return { agents, calls, warnings };
}

describe('운영 #14 재현: 교차 검토 답이 조건부 선호 판단을 생략', () => {
  test('형식 수정 요청 없이 받아들이고, 빈 목록으로 저장·제출한다', async () => {
    const fake = fakeApi();
    const { agents, calls } = cliAgents((_agent, prompt) => (prompt.startsWith('Planning 질문: crossReview') ? cross14 : analysis));
    const { ctx } = await context(home, fake.api, { agents });
    const outcome = await runPlanningJob(bootstrapJob(), ctx);

    expect(outcome).toEqual({ status: 'done', result: { waiting: 'tech' } });
    expect(progress(fake.calls)).toContain('cross:done');
    // 분석 2회 + 교차 검토 1회. 형식 수정 요청(유료 재호출)은 없다.
    expect(calls).toHaveLength(3);
    expect(calls.some((c) => c.prompt.includes('형식 수정 요청'))).toBe(false);
    expect(bodyOf(fake.calls, 'submitTechProposals')).toMatchObject({ decisions: cross14.tech.decisions, conditionJudgements: [] });
    expect(fake.schemaErrors).toEqual([]);
  });
});

type Schema = Record<string, unknown> & { $ref?: string; anyOf?: Schema[]; enum?: unknown[]; const?: unknown; type?: string | string[]; items?: Schema; properties?: Record<string, Schema>; required?: string[] };
const KNOWN_PATTERNS: Record<string, string> = { '\\S': 'x', '^NEW-[0-9]+$': 'NEW-1', '^TASK-[0-9]{4,}$': 'TASK-0001' };

/**
 * 출력 계약이 허용하는 가장 작은 답: 필수 항목만, 글은 허용되는 가장 짧은 값, 여러 모양 중에는 첫 모양.
 * `length`는 목록 길이(0 = 계약이 허용하면 빈 목록, 1 = 항목 하나).
 */
function minimal(schema: Schema, root: Schema, length: 0 | 1): unknown {
  if (schema.$ref) return minimal((root.components as { schemas: Record<string, Schema> }).schemas[schema.$ref.split('/').at(-1) ?? ''] as Schema, root, length);
  if (schema.const !== undefined) return schema.const;
  if (schema.enum) return schema.enum[0];
  if (schema.anyOf) return minimal(schema.anyOf[0] as Schema, root, length);
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type ?? (schema.properties ? 'object' : undefined);
  switch (type) {
    case 'object': return Object.fromEntries((schema.required ?? []).map((key) => [key, minimal(schema.properties?.[key] as Schema, root, length)]));
    case 'array': {
      const n = Math.max(length, (schema.minItems as number | undefined) ?? 0, schema.contains ? 1 : 0);
      return Array.from({ length: n }, () => minimal(schema.items as Schema, root, length));
    }
    case 'string': {
      if (typeof schema.pattern === 'string') {
        const value = KNOWN_PATTERNS[schema.pattern];
        if (value === undefined) throw new Error(`최소 답 생성기가 모르는 글 형식입니다: ${schema.pattern}`);
        return value;
      }
      return 'x'.repeat((schema.minLength as number | undefined) ?? 0);
    }
    case 'number': case 'integer':
      return schema.exclusiveMinimum !== undefined ? (schema.exclusiveMinimum as number) + 1 : (schema.minimum as number | undefined) ?? 0;
    case 'boolean': return false;
    case 'null': return null;
    default: throw new Error(`최소 답 생성기가 모르는 모양입니다: ${JSON.stringify(schema).slice(0, 80)}`);
  }
}

const NOW = '2026-11-30T00:00:00.000Z';
const meta = { judgedAt: NOW, sourceRef: 'job-1' };
const pair = <T>(v: T) => ({ Claude: v, Codex: v });
const wbs = wbsSnapshot();

/**
 * 질문마다: Runner가 받은 답을 뒤 단계에서 실제로 쓰는 경로(저장 guard·합의·투영). 던지면 계약 불일치다.
 * 새 질문을 추가하면 여기에도 추가해야 시험이 통과한다(아래 「모든 질문」 시험).
 */
const REQUESTS: Record<PlanningMethod, unknown> = {
  analyze: {}, crossReview: {}, planTask: {}, estimate: {}, judgeRules: {}, judgeSplit: {},
  // 생성기의 Id는 'x'다. 초안의 하위 Agent는 요청에 준 정의 id만 쓰므로 그 id를 정의로 준다(Schema로는 요청마다 다른 목록을 적을 수 없다).
  draft: { subagentDefs: [{ id: 'x', defKey: 'x', version: 1, agent: 'Claude', role: 'dev' }] },
  proposeChanges: { wbs }, proposeSplit: { wbs },
  // 부분 수정은 요청의 초안·고른 Task와 대조한다. 초안이 없는 요청이면 대조하지 않는다(revise.ts reviseProblem).
  reviseDraft: {},
};
const DOWNSTREAM: Record<PlanningMethod, (value: unknown, request: unknown) => void> = {
  analyze: (v) => { expect(isAnalysis(v)).toBe(true); expect(isAnalysisPair(pair(v))).toBe(true); },
  crossReview: (v) => { expect(isCross.problem(v)).toBeNull(); },
  draft: (v, request) => {
    const draft = v as DraftContent;
    expect(draftProblem(draft, request as never)).toBeNull();
    for (const task of draft.tasks) judgedOfDraftTask(task);
  },
  reviseDraft: (v) => {
    const revised = v as ReviseContent;
    for (const task of revised.tasks) judgedOfDraftTask(task);
    expect(revised.depsRemove.every((d) => typeof d.predRef === 'string')).toBe(true);
  },
  proposeChanges: (v) => { expect(changeSubjects(plainOps((v as ProposalContent).ops), wbs)).not.toHaveProperty('problem'); },
  proposeSplit: (v) => {
    const split = v as SplitContent;
    expect(splitProblem(split)).toBeNull();
    const ops = plainOps(split.ops);
    expect(changeSubjects(ops, wbs, splitContext(ops, { taskKey: 'TASK-0001', content: content(), workType: 'Implementation' }))).not.toHaveProperty('problem');
    splitTasksOf(ops, 'TASK-0001', wbs);
  },
  planTask: (v) => { expect(v).toHaveProperty('grades'); },
  estimate: (v) => {
    const list = v as EstimateVerdict[];
    expect(isEstimates(agreeEstimates(list.map((e) => e.ref), pair(list)))).toBe(true);
  },
  judgeRules: (v) => { agreeJudgements((v as RuleVerdict[]).map((r) => r.target), SPLIT_RULES, pair(v as RuleVerdict[]), meta); },
  judgeSplit: (v) => { agreeSplitJudgements(CP_RULES, pair(v as SplitVerdict[]), meta); },
};

describe('계약 시험: 출력 계약이 허용한 최소 답은 Runner 뒤 단계 검사도 통과한다', () => {
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  const methods = Object.keys(PLANNING_OUTPUTS) as PlanningMethod[];

  test('모든 질문에 뒤 단계 경로가 있다', () => {
    expect(Object.keys(DOWNSTREAM).sort()).toEqual([...methods].sort());
  });

  test.each(methods.flatMap((method) => [[method, 0], [method, 1]] as const))('%s · 목록 길이 %i', (method, length) => {
    const schema = planningOutputSchema(method) as Schema;
    const value = minimal(schema, schema, length);
    const validate = ajv.compile(schema);
    // 생성기 자체 검사: 만든 답이 정말 계약을 통과해야 의미가 있다.
    expect(validate(value), ajv.errorsText(validate.errors)).toBe(true);
    const normalized = normalizeOutput(method, value);
    expect(outputProblem(method, normalized, REQUESTS[method])).toBeNull();
    DOWNSTREAM[method](normalized, REQUESTS[method]);
  });

  test('화면 문구용 항목 이름이 출력 계약의 모든 항목에 있다', () => {
    const names = new Set<string>();
    const walk = (s: unknown): void => {
      if (!s || typeof s !== 'object') return;
      if (Array.isArray(s)) { s.forEach(walk); return; }
      const properties = (s as Schema).properties;
      if (properties && typeof properties === 'object') Object.keys(properties).forEach((k) => names.add(k));
      Object.values(s).forEach(walk);
    };
    methods.forEach((m) => { walk(planningOutputSchema(m)); });
    expect([...names].filter((n) => !(n in FIELD_LABELS))).toEqual([]);
  });
});

describe('형식 수정 루프: 저장 검사에 걸릴 답은 루프 안에서 고쳐 받는다', () => {
  const estimateRequest = { jobId: 'j', tasks: [{ ref: 'T1', content: {} }] };
  const goodEstimate = [{ ref: 'T1', estHours: 2, loHours: 1, hiHours: 3, confidence: '중', basis: '근거' }];

  test('계약은 통과하지만 Runner 검사(낙관 ≤ 예상 ≤ 비관)에 걸린 추정은 형식 수정 요청 1회로 고친다', async () => {
    const answers = [[{ ...goodEstimate[0], loHours: 5 }], goodEstimate];
    const { agents, calls } = cliAgents(() => answers[calls.length - 1]);
    expect(await agents.Codex.estimate(estimateRequest as never)).toEqual(goodEstimate);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.prompt).toContain('형식 수정 요청(1회)');
    expect(calls[1]?.prompt).toContain('낙관 ≤ 예상 ≤ 비관');
  });

  test('허용되지 않은 하위 Agent를 고른 초안도 형식 수정 요청으로 고친다', async () => {
    const schema = planningOutputSchema('draft') as Schema;
    const draft = minimal(schema, schema, 1) as DraftContent;
    const { agents, calls } = cliAgents(() => (calls.length === 1 ? draft : { ...draft, tasks: draft.tasks.map((t) => ({ ...t, subagents: { dev: [], qa: [], basis: '' } })) }));
    await agents.Claude.draft({ subagentDefs: [] } as never);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.prompt).toContain('허용된 정의가 아닙니다');
  });

  // 2026-12-03 reverify-stuck: Planning Agent가 설계 문서 속 gpt-6.1-sol(허용 해제)을 QA 등급으로 골랐고 실행이 끝없이 거절됐다.
  test('허용 모델이 아닌 등급을 고른 초안은 형식 수정 요청으로 고치고, 요청에 허용 모델 목록을 싣는다', async () => {
    const schema = planningOutputSchema('draft') as Schema;
    const draft = minimal(schema, schema, 1) as DraftContent;
    const withQa = (modelId: string) => ({ ...draft, tasks: draft.tasks.map((t) => ({ ...t, subagents: { dev: [], qa: [], basis: '' }, verifierAgent: 'Codex' as const,
      grades: { ...t.grades, dev: { ...t.grades.dev, modelId: t.assigneeAgent === 'Codex' ? 'gpt-6.2-sol' : 'claude-opus-5-5' }, qa: { ...t.grades.qa, modelId } } })) });
    const allowedModels = { Claude: ['claude-opus-5-5'], Codex: ['gpt-6.2-sol'] };
    const { agents, calls } = cliAgents(() => (calls.length === 1 ? withQa('gpt-6.1-sol') : withQa('gpt-6.2-sol')));
    await agents.Claude.draft({ subagentDefs: [], allowedModels } as never);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.prompt).toContain('"allowedModels":{"Claude":["claude-opus-5-5"],"Codex":["gpt-6.2-sol"]}');
    expect(calls[0]?.prompt).toContain('등급(grades)의 모델은 그 Agent의 목록에서만 고르세요');
    expect(calls[1]?.prompt).toContain('검증 등급 모델 gpt-6.1-sol은(는) Codex 허용 모델이 아닙니다');
    // 허용 목록 필드가 없는 옛 요청은 대조하지 않는다. 필드가 있는데 목록이 비면 오류다(Codex 리뷰 P2: 서버도 저장하지 않는다).
    expect(draftProblem(withQa('gpt-6.1-sol'), { subagentDefs: [] })).toBeNull();
    expect(draftProblem(withQa('gpt-6.2-sol'), { subagentDefs: [], allowedModels: { Claude: ['claude-opus-5-5'], Codex: [] } }))
      .toBe('Codex의 허용 모델이 없습니다. 팀장이 설정 → 허용 모델에서 Codex의 허용 모델을 먼저 설정해야 합니다.');
  });

  test('등급 재판단(planTask) 답도 다시 묻는 역할의 모델이 허용 목록 밖이면 형식 수정으로 고친다', () => {
    const request = { jobId: 'j', taskKey: 'TASK-0001', roles: ['qa'], content: { assigneeAgent: 'Claude', verifierAgent: 'Codex' }, policy: { allowedModels: { Claude: ['claude-opus-5-5'], Codex: ['gpt-6.2-sol'] } } };
    const plan = (qa: string) => ({ grades: { dev: { modelId: 'gpt-6.1-sol', effort: 'high', reason: 'r' }, qa: { modelId: qa, effort: 'high', reason: 'r' } }, subagents: { dev: [], qa: [], basis: '' } });
    expect(outputProblem('planTask', plan('gpt-6.1-sol'), request)).toBe('검증 등급 모델 gpt-6.1-sol은(는) Codex 허용 모델이 아닙니다. 허용 모델(gpt-6.2-sol) 중에서 고르세요.');
    // 다시 묻지 않은 역할(dev)은 보지 않는다. 서버가 그 등급을 바꾸지 않는다.
    expect(outputProblem('planTask', plan('gpt-6.2-sol'), request)).toBeNull();
    expect(outputProblem('planTask', plan('gpt-6.2-sol'), { ...request, policy: { allowedModels: { Claude: ['claude-opus-5-5'], Codex: [] } } }))
      .toBe('Codex의 허용 모델이 없습니다. 팀장이 설정 → 허용 모델에서 Codex의 허용 모델을 먼저 설정해야 합니다.');
  });

  test('두 번 모두 틀리면 화면 문구는 어떤 항목이 왜 틀렸는지 문장으로 말하고 코드값을 내지 않는다', async () => {
    const broken = { ...cross14, tech: { conditionJudgements: [] } };
    const { agents, calls } = cliAgents(() => broken);
    const error = await agents.Claude.crossReview({} as never).then(() => null, (e: unknown) => e as Error);
    expect(calls).toHaveLength(2);
    // Agent에게는 고칠 항목 이름을 그대로 알려 준다.
    expect(calls[1]?.prompt).toContain('decisions');
    expect(error?.message).toBe('형식 수정을 한 번 요청했지만 다시 맞지 않았습니다. 교차 검토 답이 출력 계약과 다릅니다: 「기술 결정 제안 › 기술 결정」 항목이 빠졌습니다');
    for (const code of ['crossReview', 'decisions', 'tech', 'must', '/']) expect(error?.message).not.toContain(code);
  });

  test('여러 모양 중 하나를 고르는 자리는 갈래별 오류 대신 한 문장으로 줄인다', () => {
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    const validate = ajv.compile(planningOutputSchema('proposeChanges'));
    expect(validate({ title: '제목', reason: '이유', ops: [{ op: 'modify', task: 'TASK-0001' }] })).toBe(false);
    expect(describeSchemaErrors(validate.errors)).toBe('답 전체의 모양이 허용된 모양 중 어느 것과도 맞지 않습니다');
  });

  test('저장 검사에 걸리면 저장 키 대신 이유를 말한다', async () => {
    const checkpoint = await (await PlanningCheckpoints.open(home)).load(1, 'work', 1);
    const error = await checkpoint.saveOutput('cross', { summary: '요약', reviews: [], tech: { decisions: [] } } as never, isCross).then(() => null, (e: unknown) => e as Error);
    expect(error?.message).toBe('AI 답의 형식이 틀려 저장하지 않습니다: 기술 결정 제안의 조건부 선호 판단이 목록이 아닙니다');
  });
});

describe('화면 문구: JSON 문법 오류 원문을 단계 메모에 내지 않는다(PR #44 Codex 리뷰 P2)', () => {
  test('두 번 모두 JSON 문법이 틀리면 단계 메모는 한국어 문장만 담고, 원문은 로그와 형식 수정 요청에만 남는다', async () => {
    const fake = fakeApi();
    const { agents, calls, warnings } = cliAgents(() => '{"summary":,"items":[]}', true);
    const { ctx } = await context(home, fake.api, { agents });
    const outcome = await runPlanningJob(bootstrapJob(), ctx);

    expect(outcome).toMatchObject({ status: 'failed' });
    expect(calls).toHaveLength(2);
    const fail = fake.calls.filter((c) => c.op === 'reportBootstrapProgress').at(-1)?.request.body;
    expect(fail).toMatchObject({ stepKey: 'codex', status: 'fail' });
    const note = String(fail?.note);
    expect(note).toBe('Codex 독립 분석 실패: Codex Codex 독립 분석: 형식 수정을 한 번 요청했지만 다시 맞지 않았습니다. 분석 답의 JSON 문법이 올바르지 않습니다');
    for (const raw of ['Unexpected', 'valid JSON', 'summary', 'items', 'analyze']) expect(note).not.toContain(raw);
    // Agent가 고칠 수 있게 형식 수정 요청에는 원문을, 운영자가 원인을 볼 수 있게 로그에도 원문을 남긴다.
    expect(calls[1]?.prompt).toContain('Unexpected');
    expect(warnings).toHaveLength(2);
    expect(warnings.every((w) => w.includes('Unexpected'))).toBe(true);
  });
});
