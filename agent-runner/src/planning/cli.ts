import { Ajv2020 } from 'ajv/dist/2020.js';
import { PLANNING_REPORT_SCHEMAS } from '../api/generated/client.ts';
import type { Agent } from '../api/generated/client.ts';
import { createParser } from '../cli/adapters.ts';
import { JsonlDecoder } from '../cli/stream.ts';
import type { CommandResult } from '../readiness/command.ts';
import { CP_RULES, SPLIT_RULES, type PlanningAgent, type PlanningAgents, type RulesRequest } from './agents.ts';
import { describeSchemaErrors, normalizeOutput, outputProblem, QUESTION_LABELS, type PlanningMethod } from './output-contract.ts';
import { BASIS_STYLE, RULE_RESULT_MEANING, ruleGuide } from './rule-guide.ts';

interface Schema { type?: string; properties?: Record<string, Schema>; required?: string[]; items?: Schema; anyOf?: Schema[]; [key: string]: unknown }
const reports = PLANNING_REPORT_SCHEMAS as unknown as Record<string, Schema>;
const pick = (source: Schema, keys: string[]): Schema => source.anyOf ? { anyOf: source.anyOf.map(branch => pick(branch, keys)) }
  : { ...source, properties: Object.fromEntries(Object.entries(source.properties ?? {}).filter(([key]) => keys.includes(key))), required: source.required?.filter(key => keys.includes(key)) ?? [] };
function withoutJudgements(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutJudgements);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'judgedRules').map(([key, item]) => [key, key === 'required' && Array.isArray(item) ? item.filter(v => v !== 'judgedRules') : withoutJudgements(item)]));
}
// 빈칸뿐인 글은 뒤 단계(합의의 근거 검사 등)가 빈 값으로 본다. 첫 검사에서도 같은 뜻으로 막는다.
const text = { type: 'string', minLength: 1, pattern: '\\S' };
const list = (items: Schema): Schema => ({ type: 'array', items });
const object = (properties: Record<string, Schema>): Schema => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const enumOf = (...values: string[]): Schema => ({ type: 'string', enum: values });
const verdict = { rule: enumOf(...CP_RULES), result: enumOf('met', 'not_met'), basis: text };
// 분할 규칙 5·7·9 판단: met의 뜻과 근거를 쓰는 방식을 계약에도 적는다(rule-guide.ts). 규칙 키는 합의(consensus.ts)가 아는 값만 받는다.
const ruleVerdict = { ...verdict, rule: enumOf(...SPLIT_RULES), result: { ...enumOf('met', 'not_met'), description: RULE_RESULT_MEANING }, basis: { ...text, description: BASIS_STYLE } };
const draft = withoutJudgements(pick(reports.submitDraft as Schema, ['phases', 'wps', 'tasks', 'deps'])) as Schema;
const draftTask = draft.properties?.tasks?.items;
if (!draftTask?.properties) throw new Error('Planning 초안 계약이 없습니다.');
delete draftTask.properties.estimate;
draftTask.required = draftTask.required?.filter(key => key !== 'estimate') ?? [];
const estimate = reports.submitEstimates?.properties?.items?.items;
if (!estimate) throw new Error('Planning 추정 계약이 없습니다.');
const estimateItem = pick(estimate, ['estHours', 'loHours', 'hiHours', 'tokensK', 'confidence', 'basis']);
// 합의 전 검사(consensus.ts estimateProblem)는 0시간을 받지 않는다. 서버 계약은 0을 허용하지만 Runner 계약은 0보다 커야 한다.
const positive = (schema: Schema | undefined): Schema => ({ ...schema, exclusiveMinimum: 0 });
estimateItem.properties = { ...estimateItem.properties, estHours: positive(estimateItem.properties?.estHours), loHours: positive(estimateItem.properties?.loHours),
  hiHours: positive(estimateItem.properties?.hiHours), ref: text };
estimateItem.description = 'loHours ≤ estHours ≤ hiHours';
// 분할 제안은 분할 CP 갈래(분할 근거 필수 ops)만 받고, 새 Task(add)가 하나 이상이어야 한다(tasks.ts runSplit).
const proposal = withoutJudgements(pick(reports.submitPlanningProposal as Schema, ['title', 'reason', 'ops'])) as Schema;
const splitBranch = proposal.anyOf?.find((branch) => JSON.stringify(branch.properties?.ops).includes('PlanningSplitProposalOp'));
if (!splitBranch?.properties?.ops) throw new Error('Planning 분할 제안 계약이 없습니다.');
const splitProposal: Schema = { ...splitBranch, properties: { ...splitBranch.properties, ops: { ...splitBranch.properties.ops, contains: { type: 'object', required: ['op'], properties: { op: { const: 'add' } } } } } };
estimateItem.required = [...new Set([...(estimateItem.required ?? []), 'ref', 'basis'])];
/**
 * 질문별 출력 계약(JSON Schema). 답은 이 계약 → normalizeOutput → outputProblem 순서로 형식 수정 루프 안에서 검사한다(output-contract.ts).
 * 이 계약이 허용한 답은 Runner 뒤 단계의 검사도 통과해야 한다(test/planning/output-contract.test.ts가 고정).
 */
export const PLANNING_OUTPUTS: Record<PlanningMethod, Schema> = {
  analyze: pick(reports.submitPlanningAnalysis as Schema, ['summary', 'items']),
  crossReview: object({ summary: text, reviews: reports.submitPlanningReviews?.properties?.reviews as Schema,
    tech: pick(reports.submitTechProposals as Schema, ['decisions', 'conditionJudgements']) }),
  draft,
  // 「부분 수정」(2026-12-02 owner 결정): 바꾼 Task·새 Task(초안 Task 모양)와 선행 관계 변경만 받는다.
  reviseDraft: object({ tasks: list(draftTask), depsAdd: draft.properties?.deps as Schema, depsRemove: list(object({ predRef: text, succRef: text })) }),
  proposeChanges: proposal,
  proposeSplit: splitProposal,
  planTask: pick(reports.submitTaskPlan as Schema, ['grades', 'subagents', 'conflictGroup']),
  estimate: list(estimateItem),
  judgeRules: list(object({ target: text, ...ruleVerdict })),
  judgeSplit: list(object(verdict)),
};

/** 기존 JSONL 해석기를 통과한 최종 메시지만 받는다. 종료 성공·JSON·출력 계약 중 하나라도 없으면 실패다. */
export function planningText(agent: Agent, result: CommandResult): string {
  return planningResult(agent, result).text;
}

function planningResult(agent: Agent, result: CommandResult): { text: string; sessionId?: string } {
  const decoder = new JsonlDecoder(), parse = createParser(agent);
  let ok = false, message: string | undefined, sessionId: string | undefined;
  for (const record of [...decoder.push(Buffer.from(result.stdout)), ...decoder.end()]) for (const event of parse(record)) {
    if (event.type === 'result') { ok = event.ok; if (event.text !== undefined) message = event.text; }
    if (event.type === 'message') message = event.text;
    if (event.type === 'session') sessionId = event.sessionId;
    if (event.type === 'agent_call' || event.type === 'subagent_unlinked') throw new Error('Planning에서 하위 Agent 호출을 허용하지 않습니다.');
  }
  if (result.code !== 0 || !ok || message === undefined) throw new Error('Planning CLI의 정상 종료와 최종 답을 확인하지 못했습니다.');
  return { text: message, ...(sessionId && { sessionId }) };
}

/** 앞뒤 설명·코드 울타리 안에서도 완전한 최상위 JSON 하나만 받는다. 모호한 후보는 고르게 하지 않는다. */
export function planningJson(text: string): unknown {
  const values: unknown[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '}' || text[i] === ']') throw new Error('Planning JSON 밖에 닫는 괄호가 있습니다.');
    if (text[i] !== '{' && text[i] !== '[') continue;
    const start = i, stack: string[] = [];
    let quoted = false, escaped = false;
    for (; i < text.length; i++) {
      const ch = text[i];
      if (quoted) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') quoted = false;
      } else if (ch === '"') quoted = true;
      else if (ch === '{' || ch === '[') stack.push(ch);
      else if (ch === '}' || ch === ']') {
        if (stack.pop() !== (ch === '}' ? '{' : '[')) throw new Error('Planning JSON 괄호가 맞지 않습니다.');
        if (stack.length === 0) break;
      }
    }
    if (stack.length || quoted) throw new Error('Planning JSON이 잘렸습니다.');
    values.push(JSON.parse(text.slice(start, i + 1)));
  }
  if (values.length !== 1) throw new Error('Planning JSON은 명확한 값 하나여야 합니다.');
  return values[0];
}

const components = withoutJudgements(reports.components);
/** Agent에게 보여 주고 검사하는 그대로의 출력 계약(공용 정의 포함). 시험이 같은 계약으로 최소 답을 만든다. */
export function planningOutputSchema(method: PlanningMethod): Schema {
  return { ...PLANNING_OUTPUTS[method], components };
}

/** `warn`: 형식 오류 원문(JSON 해석기·검사 도구 문구)을 남기는 Runner 로그. 화면 문구에는 원문을 넣지 않는다. */
export function planningAgents(run: (agent: Agent, prompt: string, resume?: string) => Promise<CommandResult>, options: { warn?: (message: string) => void } = {}): PlanningAgents {
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  const validators = Object.fromEntries(Object.keys(PLANNING_OUTPUTS).map((method) => [method, ajv.compile(planningOutputSchema(method as PlanningMethod))]));
  const make = (name: Agent): PlanningAgent => {
    const agent: Record<string, unknown> = { name };
    for (const method of Object.keys(PLANNING_OUTPUTS)) agent[method] = async (input: unknown) => {
      // 분할 규칙 판단은 규칙 키만으로는 질문 방향이 뒤집힐 수 있어 가이드 정의를 요청 본문에 붙인다(rule-guide.ts).
      const request = method === 'judgeRules' ? { ...(input as RulesRequest), ruleGuide: ruleGuide((input as RulesRequest).rules) } : input;
      const prompt = `Planning 질문: ${method}\n입력 자료만 읽고 분석하세요. 파일 수정·명령 설치·외부 쓰기·하위 Agent 호출은 금지합니다. 판단 근거를 지어내지 마세요. decisionGuide가 있으면 그대로 따르세요. pipelineGuide가 있으면 그 규칙을 반드시 지키세요. ruleGuide가 있으면 그 정의대로 판단하세요. rejudge가 있으면 그 guide를 따르고 rejudge.items의 항목만 답하세요. guide가 있으면 그 안내를 따르세요. allowedModels(또는 policy.allowedModels)가 있으면 등급(grades)의 모델은 그 Agent의 목록에서만 고르세요.\n마지막 메시지는 아래 JSON Schema를 만족하는 JSON 하나만 내세요. agreedBy·judgedRules는 Runner가 계산합니다.\n출력 계약: ${JSON.stringify(planningOutputSchema(method as PlanningMethod))}\n요청: ${JSON.stringify(request)}`;
      const label = QUESTION_LABELS[method as PlanningMethod];
      /**
       * 답 하나의 형식 검사. 틀리면 두 문구를 만든다.
       * - screen: 화면·단계 메모에 나가는 사람이 읽는 한국어 문장. 검사 도구·JSON 해석기 원문과 항목 이름(코드값)을 넣지 않는다.
       * - detail: Agent가 고칠 수 있게 원문을 담은 설명. 형식 수정 요청과 Runner 로그에만 쓴다.
       * JSON·계약과 무관한 Runner 오류는 형식 오류가 아니므로 그대로 던진다(유료 재호출하지 않음).
       */
      const examine = (text: string): { value: unknown } | { screen: string; detail: string } => {
        let parsed: unknown;
        try { parsed = planningJson(text); }
        catch (error) { return { screen: `${label} 답의 JSON 문법이 올바르지 않습니다`, detail: `JSON 문법: ${error instanceof Error ? error.message : String(error)}` }; }
        const validate = validators[method];
        if (!validate?.(parsed)) return { screen: `${label} 답이 출력 계약과 다릅니다: ${describeSchemaErrors(validate?.errors)}`, detail: `출력 계약 위반: ${ajv.errorsText(validate?.errors)}` };
        // 계약이 생략을 허용한 선택 항목은 빈 값으로 채워 받는다(유료 재요청 없음). 그 뒤 Runner 검사를 저장 guard와 같은 함수로 한다.
        const value = normalizeOutput(method as PlanningMethod, parsed);
        const problem = outputProblem(method as PlanningMethod, value, input);
        return problem ? { screen: `${label} 답을 받을 수 없습니다: ${problem}`, detail: `Runner 검사: ${problem}` } : { value };
      };
      let next = prompt, resume: string | undefined;
      for (let attempt = 0; attempt < 2; attempt++) {
        // 실행·임대·예산 오류는 형식 오류가 아니므로 다시 호출하지 않는다.
        const result = planningResult(name, await run(name, next, resume));
        const checked = examine(result.text);
        if ('value' in checked) return checked.value;
        options.warn?.(`Planning ${name} ${method} 답 형식 오류(${String(attempt + 1)}/2회): ${checked.detail}`);
        if (attempt === 1) throw new Error(`형식 수정을 한 번 요청했지만 다시 맞지 않았습니다. ${checked.screen}`);
        resume = result.sessionId;
        const fix = `\n형식 수정 요청(1회): 직전 답은 JSON 문법 또는 출력 계약에 맞지 않습니다. 같은 요청의 답을 계약에 맞는 JSON 하나로 다시 내세요.\n직전 답의 문제: ${checked.detail}\n요청: `;
        next = prompt.replace('\n요청: ', () => fix);
      }
      throw new Error('Planning 형식 수정을 마치지 못했습니다.');
    };
    return agent as unknown as PlanningAgent;
  };
  return { Codex: make('Codex'), Claude: make('Claude') };
}
