import type { ErrorObject } from 'ajv';
import type { AgentName, DraftContent, DraftRequest, PlanningAgent, ProposalContent, ProposalRequest, ReviseContent, SplitContent, SplitRequest, TaskPlan, TaskPlanRequest } from './agents.ts';
import { reviseProblem } from './revise.ts';
import { estimateProblem } from './consensus.ts';
import { isAnalysis, isCross, normalizeCross } from './guards.ts';
import { changeSubjects } from './input-diff.ts';

/*
 * Planning AI 답의 출력 계약 — 첫 형식 검사(cli.ts의 JSON Schema)와 Runner가 뒤에서 하는 검사를 한곳에 모은다.
 *
 * 왜 필요한가(운영 #14, 2026-11-30):
 * - 첫 검사는 교차 검토의 조건부 선호 판단(tech.conditionJudgements) 생략을 허용했다. 저장 직전 검사(guards.ts isCross)는 거부했다.
 * - 형식 수정 요청은 첫 검사 안에서만 돌아서, 유료 답 한 번을 버리고 단계가 실패했다.
 *
 * 그래서 답 하나는 cli.ts 형식 수정 루프 안에서 다음 순서로 검사한다.
 *   1. JSON Schema(PLANNING_OUTPUTS)
 *   2. normalizeOutput — Schema가 생략을 허용한 선택 항목을 Runner 내부 모양(agents.ts 타입)으로 채운다. 유료 재요청 없이 받는다.
 *   3. outputProblem — Schema로 적을 수 없는 Runner 검사(저장 guard·합의 전 검사·요청과의 대조). 뒤 단계가 쓰는 함수와 같은 함수다.
 * 2·3을 통과한 답은 뒤 단계의 같은 검사도 통과한다. 3에서 걸리면 형식 수정 요청(1회)으로 고쳐 받는다.
 */

export type PlanningMethod = Exclude<keyof PlanningAgent, 'name'>;

/** 화면 문구에 쓰는 질문 이름. 메서드 이름(코드값)을 화면에 내지 않는다. */
export const QUESTION_LABELS: Record<PlanningMethod, string> = {
  analyze: '분석', crossReview: '교차 검토', draft: 'WBS 초안', reviseDraft: '초안 부분 수정', proposeChanges: '변경 제안', proposeSplit: '분할 제안',
  planTask: '등급·하위 Agent 계획', estimate: '작업량 추정', judgeRules: '분할 규칙 판단', judgeSplit: '분할 판단',
};

export function normalizeOutput(method: PlanningMethod, value: unknown): unknown {
  return method === 'crossReview' ? normalizeCross(value) : value;
}

const ROLE: Record<'dev' | 'qa', string> = { dev: '개발', qa: '검증' };

/** 초안 Task의 하위 Agent는 요청에 준 정의 id만 쓴다. 다른 id는 서버가 거부한다(bootstrap.ts buildDraft와 같은 검사). */
export function draftProblem(content: Pick<DraftContent, 'tasks' | 'deps'>, request: Pick<DraftRequest, 'subagentDefs'> & Partial<Pick<DraftRequest, 'pipeline' | 'allowedModels'>>): string | null {
  // 검사 정의가 기본 틀이면 맨 앞 「빌드·검사 정의」 Task가 있어야 한다. 서버도 같은 규칙으로 초안을 받지 않는다.
  if ((request as Partial<DraftRequest> | undefined)?.pipeline === 'skeleton') {
    const problem = pipelineTaskProblem(content);
    if (problem) return problem;
  }
  const grade = gradeModelProblem(content.tasks, (request as Partial<DraftRequest> | undefined)?.allowedModels);
  if (grade) return grade;
  // 요청에 정의 목록이 없으면 대조할 기준이 없다. 형식 오류로 보고 유료 재요청하지 않는다(뒤 단계가 실제 요청으로 다시 검사한다).
  if (!Array.isArray((request as Partial<DraftRequest> | undefined)?.subagentDefs)) return null;
  const allowed = new Set(request.subagentDefs.map((d) => d.id));
  for (const task of content.tasks) {
    for (const role of ['dev', 'qa'] as const) {
      const unknown = task.subagents[role].find((id) => !allowed.has(id));
      if (unknown) return `${task.ref}의 ${ROLE[role]} 하위 Agent ${unknown}는 허용된 정의가 아닙니다.`;
    }
  }
  return null;
}

/**
 * 등급 모델이 그 Agent의 허용 모델인지(2026-12-03 reverify-stuck). 서버 project/service.ts gradeModelErrors와 같은 규칙이다.
 * 허용 목록 필드가 없으면(이전 서버의 job) 대조하지 않는다. 필드가 있는데 그 Agent의 목록이 비었으면 오류다(서버도 저장하지 않는다, Codex 리뷰 P2).
 */
const emptyAllowed = (agent: AgentName) => `${agent}의 허용 모델이 없습니다. 팀장이 설정 → 허용 모델에서 ${agent}의 허용 모델을 먼저 설정해야 합니다.`;

export function gradeModelProblem(tasks: readonly Pick<DraftContent['tasks'][number], 'ref' | 'assigneeAgent' | 'verifierAgent' | 'grades'>[], allowed: Partial<Record<AgentName, string[]>> | undefined): string | null {
  if (!allowed) return null;
  for (const task of tasks) {
    for (const role of ['dev', 'qa'] as const) {
      const agent = role === 'dev' ? task.assigneeAgent : task.verifierAgent;
      const list = allowed[agent] ?? [];
      const modelId = task.grades[role].modelId;
      if (!list.length) return emptyAllowed(agent);
      if (!list.includes(modelId)) return `${task.ref}의 ${ROLE[role]} 등급 모델 ${modelId}은(는) ${agent} 허용 모델이 아닙니다. 허용 모델(${list.join(', ')}) 중에서 고르세요.`;
    }
  }
  return null;
}

/**
 * 등급 재판단(estimate job의 policy.rejudge)·Task 판단의 답: 다시 묻는 역할(roles)의 등급 모델이 허용 모델인지.
 * 허용 목록은 서버가 policy.allowedModels로 준다. 없으면 대조하지 않고, 있는데 그 Agent의 목록이 비었으면 오류다.
 */
export function planTaskProblem(plan: TaskPlan, request: TaskPlanRequest | undefined): string | null {
  const allowed = (request?.policy as { allowedModels?: Partial<Record<AgentName, string[]>> } | undefined)?.allowedModels;
  const content = request?.content as { assigneeAgent?: AgentName | null; verifierAgent?: AgentName | null } | undefined;
  if (!allowed || !content || !Array.isArray(request?.roles)) return null;
  for (const role of request.roles) {
    if (role !== 'dev' && role !== 'qa') continue;
    const agent = role === 'dev' ? content.assigneeAgent : content.verifierAgent;
    const list = agent ? allowed[agent] ?? [] : [];
    const modelId = plan.grades[role].modelId;
    if (agent && !list.length) return emptyAllowed(agent);
    if (agent && !list.includes(modelId)) return `${ROLE[role]} 등급 모델 ${modelId}은(는) ${agent} 허용 모델이 아닙니다. 허용 모델(${list.join(', ')}) 중에서 고르세요.`;
  }
  return null;
}

/*
 * 「빌드·검사 정의」 Task 규칙 — 서버 agent-wbs/packages/shared/src/domain/pipeline-task.ts와 같은 규칙·문장이다(Runner는 shared를 쓰지 않아 옮겨 둠).
 * 검사 정의가 기본 틀이면 초안 맨 앞 Task가 산출물 `.agentwbs/pipeline.yaml`을 갖고, 다른 모든 Task가 완료 후 시작(FS)으로 그 Task를 기다려야 한다.
 */
export const PIPELINE_OUTPUT = '.agentwbs/pipeline.yaml';
export const PIPELINE_TASK_TITLE = '빌드·검사 정의';
const isPipelineTask = (task: { outputs: readonly { name: string }[] }) => task.outputs.some((o) => o.name === PIPELINE_OUTPUT);
export function pipelineTaskProblem(draft: Pick<DraftContent, 'tasks' | 'deps'>): string | null {
  const first = draft.tasks[0];
  if (!first || !isPipelineTask(first)) {
    return `검사 정의(${PIPELINE_OUTPUT})가 아직 명령이 정해지지 않은 기본 틀입니다. WBS 맨 앞(첫 Task)에 「${PIPELINE_TASK_TITLE}」 Task를 두고 산출물에 ${PIPELINE_OUTPUT}을 넣으세요.`;
  }
  const others = draft.tasks.slice(1).filter(isPipelineTask).map((t) => t.ref);
  if (others.length) return `${PIPELINE_OUTPUT}을 산출물로 갖는 Task는 맨 앞 「${PIPELINE_TASK_TITLE}」 Task 하나여야 합니다. 함께 가진 Task: ${others.join(', ')}`;
  const reached = new Set([first.ref]);
  for (let grew = true; grew;) {
    grew = false;
    for (const d of draft.deps) {
      if (d.depType === 'FS' && reached.has(d.predRef) && !reached.has(d.succRef)) { reached.add(d.succRef); grew = true; }
    }
  }
  const missing = draft.tasks.filter((t) => !reached.has(t.ref)).map((t) => t.ref);
  return missing.length
    ? `「${PIPELINE_TASK_TITLE}」 Task(${first.ref})가 다른 모든 Task의 선행(완료 후 시작)이어야 합니다. 이 Task를 기다리지 않는 Task: ${missing.join(', ')}`
    : null;
}

/** 분할 제안은 새 Task가 하나 이상이고, 새 Task마다 분할 근거가 있어야 한다(tasks.ts runSplit과 같은 검사). */
export function splitProblem(content: Pick<SplitContent, 'ops'>): string | null {
  const adds = content.ops.flatMap((op) => (op.op === 'add' ? [op] : []));
  if (adds.length === 0) return '나눈 새 Task가 없습니다.';
  const blank = adds.find((op) => !op.t.splitBasis.trim());
  return blank ? `${blank.ref}의 분할 근거가 비었습니다.` : null;
}

/** 기존 Task 내용 변경은 WBS 스냅샷에 있는 Task만 가리킨다(input-diff.ts judgeChanges와 같은 함수). */
function changesProblem(content: Pick<ProposalContent | SplitContent, 'ops'>, request: Pick<ProposalRequest | SplitRequest, 'wbs'>): string | null {
  // 요청에 WBS 스냅샷이 없으면 대조하지 않는다(draftProblem과 같은 이유).
  if (!(request as Partial<ProposalRequest> | undefined)?.wbs) return null;
  const result = changeSubjects(content.ops, request.wbs);
  return 'problem' in result ? result.problem : null;
}

/** Schema를 통과하고 정규화한 답의 Runner 검사. 문제가 없으면 null, 있으면 사람이 읽는 이유. */
export function outputProblem(method: PlanningMethod, value: unknown, request: unknown): string | null {
  switch (method) {
    case 'analyze': return isAnalysis.problem(value);
    case 'crossReview': return isCross.problem(value);
    case 'estimate': {
      for (const [i, item] of (value as unknown[]).entries()) {
        const problem = estimateProblem(item);
        if (problem) return `${String(i + 1)}번째 추정: ${problem}`;
      }
      return null;
    }
    case 'draft': return draftProblem(value as DraftContent, request as DraftRequest);
    case 'reviseDraft': return reviseProblem(value as ReviseContent, request);
    case 'planTask': return planTaskProblem(value as TaskPlan, request as TaskPlanRequest);
    case 'proposeChanges': return changesProblem(value as ProposalContent, request as ProposalRequest);
    case 'proposeSplit': return splitProblem(value as SplitContent) ?? changesProblem(value as SplitContent, request as SplitRequest);
    default: return null;
  }
}

/** 출력 계약 항목 이름 → 화면 이름. 출력 계약의 모든 항목에 이름이 있어야 한다(output-contract.test.ts가 고정). */
export const FIELD_LABELS: Record<string, string> = {
  ac: '인수 조건', after: '바꿀 값', agreedBy: '합의 주체', alternatives: '대안', area: '영역', assignee: '담당 Agent', assigneeAgent: '담당 Agent',
  background: '배경', basis: '근거', before: '이전 값', change: '변경 내용', checklist: '체크리스트', choice: '선택', claude: 'Claude 의견', claudeOps: 'Claude 변경안',
  codex: 'Codex 의견', codexOps: 'Codex 변경안', conditionJudgements: '조건부 선호 판단', conf: '신뢰도', confidence: '신뢰도', conflictGroup: '충돌 묶음',
  constraintId: '기술 제약 번호', constraints: '제약', content: '내용', decisions: '기술 결정', delivered: '전달 여부', depType: '선후 관계 종류', deps: '선후 관계', depsAdd: '더하거나 바꿀 선후 관계', depsRemove: '뺄 선후 관계',
  design: '설계', designItems: '설계 항목', dev: '개발', docs: '문서', domain: '주 영역', doneCond: '완료 조건', effort: '노력 수준', errors: '오류 처리',
  est: '예상 시간', estHours: '예상 시간', field: '바꿀 항목', files: '파일', given: '전제', grades: '등급', hi: '비관 시간', hiHours: '비관 시간',
  inputs: '입력', itemKey: '설계 항목 키', items: '항목', judgedAt: '판단 시각', judgedRules: '판단 기록', kind: '종류', lo: '낙관 시간', loHours: '낙관 시간',
  memo: '메모', method: '확인 방법', modelId: '모델', name: '이름', op: '변경 종류', ops: '변경 목록', out: '범위 밖', outputs: '산출물', overview: '개요',
  phaseRef: '단계 참조', phases: '단계', precond: '선행 조건', pred: '선행 Task', predRef: '선행 Task', preds: '선행 Task', primaryDomain: '주 영역',
  priority: '우선순위', purpose: '목적', qa: '검증', reason: '이유', ref: '참조 번호', rel: '관련 영역', relatedDomains: '관련 영역', req: '요구사항',
  required: '필수 여부', result: '결과', reviews: '검토 목록', rule: '규칙', schemaVersion: '기록 판', scope: '범위', sourceRef: '판단 출처', spec: '명세',
  splitBasis: '분할 근거', srcV: '원본 판', steps: '절차', subagents: '하위 Agent', succ: '후행 Task', succRef: '후행 Task', summary: '요약',
  t: '새 Task 내용', target: '판단 대상', task: '대상 Task', tasks: 'Task', tech: '기술 결정 제안', then: '기대 결과', title: '제목', tok: '토큰',
  tokensK: '토큰(천 단위)', topic: '주제', type: '종류', verifier: '검증 Agent', verifierAgent: '검증 Agent', verify: '검증 방법',
  verifyMethod: '검증 방법', when: '동작', work: '작업', workType: '작업 유형', wp: '작업 묶음', wpRef: '작업 묶음 참조', wps: '작업 묶음',
};

const TYPE_NAMES: Record<string, string> = { string: '글', number: '수', integer: '정수', array: '목록', object: '묶음(객체)', boolean: '참·거짓', null: '빈 값' };

/** `/tech/decisions/0/area` → 「기술 결정 제안 › 기술 결정 › 1번째 › 영역」. 이름이 없는 항목은 이름을 내지 않는다. */
function place(pointer: string, extra?: string): string {
  const parts = pointer.split('/').slice(1).map((p) => p.replaceAll('~1', '/').replaceAll('~0', '~'));
  if (extra !== undefined) parts.push(extra);
  const names = parts.map((p) => (/^\d+$/.test(p) ? `${String(Number(p) + 1)}번째` : FIELD_LABELS[p] ?? '이름 없는 항목'));
  return names.length ? `「${names.join(' › ')}」` : '답 전체';
}

function sentence(error: ErrorObject): string {
  const at = place(error.instancePath);
  const params = error.params as Record<string, unknown>;
  switch (error.keyword) {
    case 'required': return `${place(error.instancePath, String(params.missingProperty))} 항목이 빠졌습니다`;
    case 'type': return `${at}의 자료형이 다릅니다(${String(params.type).split(',').map((t) => TYPE_NAMES[t] ?? '다른 형').join(' 또는 ')}이어야 합니다)`;
    case 'enum': case 'const': return `${at} 값이 허용된 값이 아닙니다`;
    case 'minLength': case 'pattern': return `${at}의 값이 비었거나 형식이 다릅니다`;
    case 'maxLength': case 'maxItems': return `${at}의 길이가 너무 깁니다`;
    case 'minimum': case 'exclusiveMinimum': case 'maximum': case 'exclusiveMaximum': return `${at} 값이 허용 범위를 벗어났습니다`;
    case 'minItems': case 'contains': return `${at}에 꼭 필요한 항목이 없습니다`;
    case 'uniqueItems': return `${at}에 같은 값이 두 번 있습니다`;
    case 'additionalProperties': return `${at}에 계약에 없는 항목이 있습니다`;
    case 'anyOf': case 'oneOf': return `${at}의 모양이 허용된 모양 중 어느 것과도 맞지 않습니다`;
    default: return `${at}의 형식이 다릅니다`;
  }
}

/**
 * JSON Schema 오류를 사람이 읽는 문장으로 바꾼다. 화면·단계 메모에 나가는 문구다.
 * 여러 모양 중 하나(anyOf)를 고르는 자리는 갈래마다 오류가 쏟아지므로, 그 자리 아래 오류는 「어느 모양과도 맞지 않음」 한 문장으로 줄인다.
 */
export function describeSchemaErrors(errors: readonly ErrorObject[] | null | undefined): string {
  const list = errors ?? [];
  const branches = list.filter((e) => e.keyword === 'anyOf' || e.keyword === 'oneOf').map((e) => e.instancePath);
  const inside = (e: ErrorObject) => branches.some((b) => e.keyword !== 'anyOf' && e.keyword !== 'oneOf' && (e.instancePath === b || e.instancePath.startsWith(`${b}/`)));
  const kept = list.filter((e) => !inside(e) && !branches.some((b) => b !== e.instancePath && e.instancePath.startsWith(`${b}/`)));
  const sentences = [...new Set(kept.map(sentence))];
  if (sentences.length === 0) return '답의 형식이 계약과 다릅니다';
  const shown = sentences.slice(0, 3).join('. ');
  return sentences.length > 3 ? `${shown}. 그 밖에 ${String(sentences.length - 3)}건` : shown;
}
