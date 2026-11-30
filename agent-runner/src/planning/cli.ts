import { Ajv2020 } from 'ajv/dist/2020.js';
import { PLANNING_REPORT_SCHEMAS } from '../api/generated/client.ts';
import type { Agent } from '../api/generated/client.ts';
import { createParser } from '../cli/adapters.ts';
import { JsonlDecoder } from '../cli/stream.ts';
import type { CommandResult } from '../readiness/command.ts';
import type { PlanningAgent, PlanningAgents, RulesRequest } from './agents.ts';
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
const text = { type: 'string', minLength: 1 };
const list = (items: Schema): Schema => ({ type: 'array', items });
const object = (properties: Record<string, Schema>): Schema => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const enumOf = (...values: string[]): Schema => ({ type: 'string', enum: values });
const verdict = { rule: text, result: enumOf('met', 'not_met'), basis: text };
// 분할 규칙 5·7·9 판단: met의 뜻과 근거를 쓰는 방식을 계약에도 적는다(rule-guide.ts).
const ruleVerdict = { ...verdict, result: { ...enumOf('met', 'not_met'), description: RULE_RESULT_MEANING }, basis: { ...text, description: BASIS_STYLE } };
const draft = withoutJudgements(pick(reports.submitDraft as Schema, ['phases', 'wps', 'tasks', 'deps'])) as Schema;
const draftTask = draft.properties?.tasks?.items;
if (!draftTask?.properties) throw new Error('Planning 초안 계약이 없습니다.');
delete draftTask.properties.estimate;
draftTask.required = draftTask.required?.filter(key => key !== 'estimate') ?? [];
const estimate = reports.submitEstimates?.properties?.items?.items;
if (!estimate) throw new Error('Planning 추정 계약이 없습니다.');
const estimateItem = pick(estimate, ['estHours', 'loHours', 'hiHours', 'tokensK', 'confidence', 'basis']);
estimateItem.properties = { ...estimateItem.properties, ref: text };
estimateItem.required = [...new Set([...(estimateItem.required ?? []), 'ref', 'basis'])];
export const PLANNING_OUTPUTS: Record<Exclude<keyof PlanningAgent, 'name'>, Schema> = {
  analyze: pick(reports.submitPlanningAnalysis as Schema, ['summary', 'items']),
  crossReview: object({ summary: text, reviews: reports.submitPlanningReviews?.properties?.reviews as Schema,
    tech: pick(reports.submitTechProposals as Schema, ['decisions', 'conditionJudgements']) }),
  draft,
  proposeChanges: withoutJudgements(pick(reports.submitPlanningProposal as Schema, ['title', 'reason', 'ops'])) as Schema,
  proposeSplit: withoutJudgements(pick(reports.submitPlanningProposal as Schema, ['title', 'reason', 'ops'])) as Schema,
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

export function planningAgents(run: (agent: Agent, prompt: string, resume?: string) => Promise<CommandResult>): PlanningAgents {
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  const components = withoutJudgements(reports.components);
  const validators = Object.fromEntries(Object.entries(PLANNING_OUTPUTS).map(([method, schema]) => [method, ajv.compile({ ...schema, components })]));
  const make = (name: Agent): PlanningAgent => {
    const agent: Record<string, unknown> = { name };
    for (const [method, schema] of Object.entries(PLANNING_OUTPUTS)) agent[method] = async (input: unknown) => {
      // 분할 규칙 판단은 규칙 키만으로는 질문 방향이 뒤집힐 수 있어 가이드 정의를 요청 본문에 붙인다(rule-guide.ts).
      const request = method === 'judgeRules' ? { ...(input as RulesRequest), ruleGuide: ruleGuide((input as RulesRequest).rules) } : input;
      const prompt = `Planning 질문: ${method}\n입력 자료만 읽고 분석하세요. 파일 수정·명령 설치·외부 쓰기·하위 Agent 호출은 금지합니다. 판단 근거를 지어내지 마세요. decisionGuide가 있으면 그대로 따르세요. ruleGuide가 있으면 그 정의대로 판단하세요.\n마지막 메시지는 아래 JSON Schema를 만족하는 JSON 하나만 내세요. agreedBy·judgedRules는 Runner가 계산합니다.\n출력 계약: ${JSON.stringify({ ...schema, components })}\n요청: ${JSON.stringify(request)}`;
      let next = prompt, resume: string | undefined;
      for (let attempt = 0; attempt < 2; attempt++) {
        // 실행·임대·예산 오류는 형식 오류가 아니므로 다시 호출하지 않는다.
        const result = planningResult(name, await run(name, next, resume));
        try {
          const value = planningJson(result.text);
          if (!validators[method]?.(value)) throw new Error(`Planning ${method} 출력이 계약과 다릅니다: ${ajv.errorsText(validators[method]?.errors)}`);
          return value;
        } catch (error) {
          if (attempt === 1) throw error;
          resume = result.sessionId;
          next = prompt.replace('\n요청: ', '\n형식 수정 요청(1회): 직전 답은 JSON 문법 또는 출력 계약에 맞지 않습니다. 같은 요청의 답을 계약에 맞는 JSON 하나로 다시 내세요.\n요청: ');
        }
      }
      throw new Error('Planning 형식 수정을 마치지 못했습니다.');
    };
    return agent as unknown as PlanningAgent;
  };
  return { Codex: make('Codex'), Claude: make('Claude') };
}
