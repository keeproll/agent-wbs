import Type, { type TProperties, type TSchema } from 'typebox';
import * as v from '../vocabulary.ts';
import * as c from './common.ts';
import { RUN_FAILURE_KINDS } from '../domain/run-failure.ts';
import { INTERRUPT_CAUSES } from '../domain/attempt-interrupt.ts';

const { AnyOf, Nullable, Opt, List, Text } = c;

/** reset-cleanup의 holds[]와 정상 재시작 조회가 같은 DB 필드 이름을 쓴다. lease 정보는 조회 때만 덧붙인다. */
export const ExecutionHold = Type.Object({
  id: c.Id, project_id: Nullable(c.Id), job: c.Id, attempt: Nullable(c.Id), epoch: c.Epoch,
  host_id: Nullable(Text), boot_id: Nullable(Text), fence: Nullable(c.Fence), pgid: Nullable(c.PositiveInt4), cgroup: Nullable(Text),
  task: Nullable(c.Id), conflict_group: Nullable(Text), agent: c.Agent, slots: c.Int4Count, heavy: Type.Boolean(),
  slot_state: AnyOf('none', 'reserved', 'active', 'unconfirmed'),
  lock_state: AnyOf('none', 'held', 'orphaned', 'handed_over', 'released'),
  lock_from_job: Nullable(c.Id), handed_to_job: Nullable(c.Id), release_proof: Nullable(AnyOf('no_process', 'group_empty', 'boot_changed', 'cgroup_empty')),
  closed_at: Nullable(c.Timestamp), created_at: c.Timestamp, updated_at: c.Timestamp,
  lease_owner: Opt(Nullable(Text)), lease_until: Opt(Nullable(c.Timestamp)),
}, { title: 'ExecutionHold' });

/* ---- 판단 기록(data-model §2.3-1, D-33·D-34). 이름과 구조를 그대로 쓴다. ---- */
const judgement = {
  result: AnyOf('met', 'not_met'),
  agreedBy: List(c.Agent, { minItems: 2, uniqueItems: true }),
  basis: Text,
  judgedAt: c.Timestamp,
  sourceRef: Type.String({ pattern: '^sha256:[0-9a-f]{64}$', description: '판단 입력 지문: sha256:<64 lowercase hex>. 일반 규칙은 JudgedContent를 RFC 8785 JCS로 직렬화한 UTF-8의 SHA-256이다. 분할 전체 판단은 기존 splitSubjectHash(판단을 뺀 ops + splitTasks의 JCS SHA-256)다. 서버 계산과 다르면 VERSION_CONFLICT이며 판단을 저장하지 않는다.' }),
};
const splitRule = AnyOf('revert', 'contract', 'refactor');
const cpRule = AnyOf('ac_meaning', 'layer_order', 'test_included');
const subjectHash = c.Sha256;
/** rule별 최대 1건은 서버가 검사한다. */
const judgements = <T extends TSchema>(item: T) =>
  c.Body({ schemaVersion: Type.Literal(1), items: List(item, { maxItems: 3 }) });
/** 새 Task·초안·CP: sourceRef의 입력 지문을 대조한 뒤 그 지문을 subjectHash로 보관한다. */
export const NewJudgedRules = judgements(c.Body({ rule: splitRule, ...judgement }));
export const NewSplitJudgements = judgements(c.Body({ rule: cpRule, ...judgement }));
/** 저장된 기록과 기존 Task 재판단. subjectHash와 sourceRef는 모두 실제 판단한 변경 후 내용을 가리킨다. */
export const JudgedRules = judgements(c.Body({ rule: splitRule, ...judgement, subjectHash }));
export const SplitJudgements = judgements(c.Body({ rule: cpRule, ...judgement, subjectHash }));
/**
 * 팀장 결정(2026-12-02 owner 결정, 설계 가이드에는 없는 규칙). 다시 판단해도 두 Agent 결론이 갈린 초안 항목에만 팀장이 충족·불충족을 고르고 사유를 적는다.
 * 두 Agent의 합의가 아니므로 items(합의 기록)와 섞지 않고 따로 둔다. subjectHash가 지금 Task 내용과 다르면 무효다.
 * Runner 보고 계약(NewJudgedRules·JudgedRules)에는 없어서 Runner는 이 기록을 보낼 수 없다.
 */
export const LeadDecision = c.Body({
  rule: splitRule,
  result: AnyOf('met', 'not_met'),
  decidedBy: Type.Literal('팀장'),
  reason: Type.String({ minLength: 1, maxLength: 300, pattern: '\\S' }),
  decidedAt: c.Timestamp,
  subjectHash,
  /** 결정할 때 두 Agent의 마지막 결론(다시 판단한 결과)과 근거 */
  agents: c.Body({ Claude: c.Body({ result: AnyOf('met', 'not_met'), basis: Opt(Type.String()) }), Codex: c.Body({ result: AnyOf('met', 'not_met'), basis: Opt(Type.String()) }) }),
});
/** 저장된 판단 기록(초안·Task 화면 조회). 합의 기록 items에 팀장 결정 leadDecisions가 붙을 수 있다. */
export const RecordedJudgedRules = c.Body({ schemaVersion: Type.Literal(1), items: List(c.Body({ rule: splitRule, ...judgement, subjectHash }), { maxItems: 3 }), leadDecisions: Opt(List(LeadDecision, { maxItems: 3 })) });

/* ---- Change Proposal 변경(P `ops`, G§5.6). 저장·시뮬레이션이 P의 키를 그대로 쓴다. ---- */
/** Task별 분할 근거(G§5.2-1). 초안 Task와 CP가 추가하는 Task가 같은 정의를 쓴다. */
const splitBasis = Text;
const lines = List(Type.String());
const proposedTask = {
  title: Type.String({ minLength: 1, maxLength: 200 }),
  type: c.WorkType,
  domain: c.Domain,
  rel: Opt(List(c.Domain)),
  wp: c.Id,
  priority: c.Priority,
  assignee: c.Agent,
  verifier: c.Agent,
  purpose: Type.String(),
  doneCond: Type.String(),
  est: Opt(c.Hours),
  lo: Opt(c.Hours),
  hi: Opt(c.Hours),
  tok: Opt(Type.Number({ minimum: 0 })),
  conf: Opt(c.Confidence),
  basis: Opt(Type.String()),
  ac: Opt(List(c.Body({ given: Text, when: Text, then: Text, method: Opt(Type.String()) }))),
  srcV: Opt(c.Int4Count),
  splitBasis: Opt(splitBasis),
  // 선택 필드(data-model §2.4-1). design의 kind 중복은 시뮬레이션이 검사한다.
  scope: Opt(lines),
  files: Opt(lines),
  design: Opt(List(c.Body({ kind: c.DesignKind, content: c.Json }), { maxItems: 4 })),
};
/** 충돌 묶음은 Planning만 지정한다(G§6.6). 생략과 명시한 null은 다르다: 분할 CP의 생략은 상속이다. */
const planned = { conflictGroup: Opt(Nullable(Text)) };
const ModifyOp = (field: string, after: Parameters<typeof Opt>[0]) =>
  c.Body({ op: AnyOf('modify'), task: c.TaskKey, field: AnyOf(field), before: Opt(Type.Unknown()), after });
/** CP가 바꾸는 기존 Task 또는 새 Task의 ref */
export const ProposalTarget = Type.String({ pattern: '^(TASK-[0-9]{4,}|NEW-[0-9]+)$' });
export const NewTaskRef = Type.String({ pattern: '^NEW-[0-9]+$' });
const proposalOp = (title: string, judged: TProperties) =>
  Type.Union(
    [
      c.Body({
        op: AnyOf('add'),
        ref: NewTaskRef,
        t: c.Body({ ...proposedTask, ...judged }),
        preds: List(c.Body({ pred: c.Id, type: c.DepType })),
      }),
      ...['title', 'doneCond', 'scopeAdd', 'acAdd'].map((field) => ModifyOp(field, Text)),
      ModifyOp('priority', c.Priority),
      ...['assignee', 'verifier'].map((field) => ModifyOp(field, c.Agent)),
      c.Body({ op: AnyOf('remove'), task: c.TaskKey }),
      c.Body({ op: AnyOf('dep-add'), pred: c.Id, succ: c.Id, type: c.DepType }),
      c.Body({ op: AnyOf('dep-remove'), pred: c.Id, succ: c.Id }),
    ],
    { title },
  );
/** 저장된 변경 */
export const ProposalOp = proposalOp('ProposalOp', { ...planned, judgedRules: Opt(JudgedRules) });
/** 팀장 작성: 판단 기록과 충돌 묶음은 쓸 수 없다. */
export const LeadProposalOp = proposalOp('LeadProposalOp', {});
export const PlanningProposalOp = proposalOp('PlanningProposalOp', { ...planned, judgedRules: Opt(NewJudgedRules) });
/** 분할 CP(source.kind=split)의 추가 Task는 분할 근거가 필수다. */
export const LeadSplitProposalOp = proposalOp('LeadSplitProposalOp', { splitBasis });
export const PlanningSplitProposalOp = proposalOp('PlanningSplitProposalOp', {
  ...planned, splitBasis, judgedRules: Opt(NewJudgedRules),
});
/** 판단 job이 주는 ops: 저장된 변경에서 판단 기록만 뺀 것 */
export const JudgedProposalOp = proposalOp('JudgedProposalOp', planned);
export const JudgedSplitProposalOp = proposalOp('JudgedSplitProposalOp', { ...planned, splitBasis });

/** 자동 반영은 held, 수동 승인·반영은 409(contracts §2.1) */
export const HoldReason = Type.Object(
  {
    code: AnyOf('JUDGEMENT_MISSING', 'JUDGEMENT_NOT_MET', 'ORDER_NOT_PRESERVED', 'ACTIVE_TASK_BLOCKED'),
    taskKey: Opt(c.TaskKey),
    rule: Opt(Type.Union([splitRule, cpRule])),
    message: Type.String(),
  },
  { title: 'HoldReason' },
);
/** D-33~35 외의 반영 불가 사유(완료 Task 수정, 순환 등) */
const issues = List(
  // taskKey는 특정 Task의 문제일 때만. 새 Task는 idMap의 예상 키
  Type.Object({ index: Nullable(c.Count), code: Type.String(), taskKey: Opt(c.TaskKey), message: Type.String() }),
);

/** 취소로 제거된 관계와 실제로 풀리는 후속(contracts §2.1, D-27) */
const Relation = { pred: c.TaskKey, succ: c.TaskKey, type: c.DepType };
export const Impact = Type.Object(
  {
    removedDependencies: List(
      Type.Object({ ...Relation, reason: AnyOf('pred-cancelled', 'succ-cancelled', 'dep-remove') }),
    ),
    unblockedSuccessors: List(
      Type.Object({
        taskKey: c.TaskKey,
        // 비어 있을 때만 실제로 풀린다.
        remainingBlockers: List(Type.Object({ ...Relation, predStatus: Nullable(c.TaskStatus) })),
      }),
    ),
  },
  { title: 'Impact' },
);

/* ---- Task ---- */
export const WbsNode = Type.Object(
  {
    id: c.Id,
    kind: AnyOf('phase', 'work_package'),
    parentId: Nullable(c.Id),
    title: Type.String(),
    wbsPath: Type.String(),
    sortOrder: Type.Integer(),
  },
  { title: 'WbsNode' },
);
const taskSummary = {
  id: c.Id,
  taskKey: c.TaskKey,
  wbsNodeId: c.Id,
  wbsPath: Type.String(),
  title: Type.String(),
  workType: c.WorkType,
  primaryDomain: c.Domain,
  relatedDomains: List(c.Domain),
  priority: c.Priority,
  assigneeAgent: Nullable(c.Agent),
  verifierAgent: Nullable(c.Agent),
  lifecycleStatus: c.TaskStatus,
  verifState: c.VerifState,
  blocked: Type.Boolean(),
  preds: List(c.TaskKey),
  checklist: Type.Object({ done: c.Count, total: c.Count }),
  gate: Type.Object({ passed: c.Count, total: c.Count }),
  schedule: Nullable(
    Type.Object({
      estHours: c.Hours,
      loHours: c.Hours,
      hiHours: c.Hours,
      progressPct: c.Pct,
      end: Nullable(c.DateOnly),
      baselineEnd: Nullable(c.DateOnly),
    }),
  ),
  updatedAt: c.Timestamp,
  deletedAt: Nullable(c.Timestamp),
};
export const TaskSummary = Type.Object(taskSummary, { title: 'TaskSummary' });
export const Dependency = Type.Object(
  { id: c.Id, pred: c.TaskKey, succ: c.TaskKey, type: c.DepType },
  { title: 'Dependency' },
);

/** data-model §2.3 task_specs, P SPEC_GROUPS */
const specOverview = {
  purpose: Type.String(),
  background: Type.String(),
  scope: lines,
  out: lines,
  precond: Type.String(),
  doneCond: Type.String(),
};
const specBody = {
  req: lines, work: lines, steps: lines, inputs: lines, outputs: lines, files: lines,
  constraints: lines, errors: lines, docs: lines, verify: lines,
};
const ac = { given: Text, when: Text, then: Text, method: Type.String() };
const output = {
  name: Text,
  kind: Text,
  required: Type.Boolean(),
  verify: Type.String(),
  delivered: Type.Boolean(),
};
/**
 * 재판단 요청(M2-08, G§7.2·D-29). 허용 해제·최저선 변경·하위 Agent 해제로 Planning Agent가 등급·하위 Agent 지정을
 * 다시 판단해야 할 때 estimate job의 `policy.rejudge`에 싣는다. job payload 자체는 기존 estimate 모양 그대로다.
 * - reason: model_disallowed(허용 해제) / floor_changed(최저선 변경) / subagent_disallowed(하위 Agent 해제) / grade_changed(팀장 고정·해제)
 * - trigger: 팀장 화면·이력에 보이는 사유 문구
 * - targets: 다시 판단할 Task와 역할(dev·qa). payload `tasks`에도 같은 Task가 현재 내용·hash와 함께 있다.
 */
export const RejudgeRequest = Type.Object(
  {
    reason: AnyOf('model_disallowed', 'floor_changed', 'subagent_disallowed', 'grade_changed'),
    trigger: Type.String({ minLength: 1 }),
    targets: List(Type.Object({ taskKey: c.TaskKey, roles: List(c.RunRole, { minItems: 1, uniqueItems: true }) }, { additionalProperties: false }), { minItems: 1 }),
  },
  { title: 'RejudgeRequest', additionalProperties: false },
);
/** estimate job의 정책 묶음. 재판단이면 rejudge가 있다. 그 밖의 정책 값은 자유 형식(기존 계약 c.Json과 호환). */
export const SplitLimits = c.Body({ maxHours: Type.Number({ exclusiveMinimum: 0 }), maxFiles: c.PositiveInt4 });
export const EstimatePolicy = Type.Object(
  { rejudge: Type.Optional(RejudgeRequest), gradeChange: Type.Optional(c.Uuid), splitSettings: Opt(SplitLimits) },
  { title: 'EstimatePolicy', additionalProperties: true },
);
/** 규칙 5·7·9의 판단 대상이자 subjectHash 계산 대상(data-model §2.3-1). 범위를 늘리거나 줄이지 않는다. */
export const JudgedContent = Type.Object(
  {
    title: Type.String(),
    scope: lines,
    out: lines,
    doneCond: Type.String(),
    spec: c.Body(specBody),
    ac: List(c.Body(ac)),
    // 제출 여부는 상태라서 뺀다.
    outputs: List(c.Body({ name: Text, kind: Text, required: Type.Boolean(), verify: Type.String() })),
    designs: List(c.Body({ kind: c.DesignKind, content: c.Json })),
    conflictGroup: Nullable(Type.String()),
  },
  { title: 'JudgedContent', additionalProperties: false, description: 'subjectHash는 이 객체의 RFC 8785 JCS 직렬화 UTF-8 바이트를 SHA-256으로 계산한 64자리 소문자 16진수다. sourceRef는 sha256: 뒤에 같은 값을 붙인다. Unicode 정규화는 하지 않는다. 고정 예시는 contracts/fixtures/judgement-bindings.json에 있다.' },
);
const checklist = {
  content: Text,
  required: Type.Boolean(),
  done: Type.Boolean(),
  verifyMethod: Nullable(Type.String()),
  evidence: Nullable(Type.String()),
  note: Nullable(Type.String()),
};
export const ChecklistItem = Type.Object({ itemKey: c.Id, ...checklist }, { title: 'ChecklistItem' });
export const SpecInput = {
  overview: Opt(c.Body(specOverview)),
  spec: Opt(c.Body(specBody)),
  ac: Opt(List(c.Body(ac))),
};
export const ChecklistInput = {
  content: checklist.content,
  required: checklist.required,
  verifyMethod: Opt(checklist.verifyMethod),
};
export const ChecklistPatch = {
  content: Opt(checklist.content),
  required: Opt(checklist.required),
  done: Opt(checklist.done),
  verifyMethod: Opt(checklist.verifyMethod),
  evidence: Opt(checklist.evidence),
  note: Opt(checklist.note),
};
export const OutputInput = c.Body(output);

export const Grade = Type.Object(
  { modelId: Type.String(), effort: Type.String(), reason: Type.String(), locked: Type.Boolean() },
  { title: 'Grade' },
);
/** 개요 편집(UAT-TASK-02, P1111–1127). 토큰은 천 개(K) 단위다. */
const EditHours = Type.Number({ exclusiveMinimum: 0, maximum: 400 });
export const TaskEstimateInput = c.Body({
  estHours: EditHours, loHours: EditHours, hiHours: EditHours, tokensK: c.Count,
});
/**
 * Task 생성 때의 추정(srv-perf, 조정자 결정 2026-11-27). 원본 Wizard 입력은 예상 시간 하나다(P wizErrs·createTask).
 * 필드 이름·범위는 TaskEstimateInput(updateTask)과 같다. 범위(×0.7~×1.6)·토큰(×140K)·신뢰도 「하」는 서버가 정한다.
 */
export const TaskCreateEstimateInput = c.Body({ estHours: EditHours });
const IndependentEstimate = c.Body({
  estHours: Type.Number({ exclusiveMinimum: 0 }), loHours: Type.Number({ exclusiveMinimum: 0 }), hiHours: Type.Number({ exclusiveMinimum: 0 }),
  tokensK: Opt(Type.Number({ minimum: 0 })), confidence: c.Confidence, basis: Text,
});
export const IndependentEstimates = c.Body({ Claude: IndependentEstimate, Codex: IndependentEstimate });
export const TaskEstimate = Type.Object({
  estHours: c.Hours, loHours: c.Hours, hiHours: c.Hours, tokensK: Nullable(Type.Number({ minimum: 0 })),
  confidence: c.Confidence, basis: Type.String(), agreedBy: Type.String(), at: c.Timestamp,
  independentEstimates: Opt(Nullable(IndependentEstimates)),
}, { title: 'TaskEstimate' });
export const TaskDetail = Type.Object(
  {
    ...taskSummary,
    spec: Type.Object({
      overview: Type.Object(specOverview),
      spec: Type.Object(specBody),
      ac: List(Type.Object(ac)),
    }),
    outputs: List(Type.Object(output)),
    designs: List(Type.Object({ kind: c.DesignKind, content: c.Json })),
    checklistItems: List(ChecklistItem),
    predecessors: List(Dependency),
    successors: List(Dependency),
    planningApprovedAt: Nullable(c.Timestamp),
    estimate: Nullable(TaskEstimate),
    fixStart: Nullable(c.DateOnly),
    actStart: Nullable(c.Timestamp),
    actEnd: Nullable(c.Timestamp),
    actualHours: c.Hours,
    conflictGroup: Nullable(Type.String()),
    srcInputVersion: Nullable(c.Int4Count),
    grades: Type.Object({ dev: Nullable(Grade), qa: Nullable(Grade) }),
    subagents: Type.Object({ dev: List(c.Id), qa: List(c.Id) }),
    split: Nullable(
      Type.Object({
        basis: Type.String(),
        judgedRules: Nullable(RecordedJudgedRules),
        exceptions: List(
          Type.Object({ rule: Type.String(), why: Type.String(), by: Type.String(), at: c.Timestamp }),
        ),
      }),
    ),
  },
  { title: 'TaskDetail' },
);
export const FieldChange = Type.Object({ field: Type.String(), before: Type.Unknown(), after: Type.Unknown() });
export const TaskChanged = Type.Object({ task: TaskDetail, changes: List(FieldChange) }, { title: 'TaskChanged' });

/* ---- 실행 · 검증 ---- */
const RunGrade = c.Body({ model: Text, effort: Text });
/** 조정의 이전·이후·사유. regrade는 허용 해제로 재판단한 재개(D-29), up은 모델 이동을 포함한다(D-30). */
export const GradeAdjust = c.Body({
  kind: AnyOf('up', 'down', 'keep', 'regrade'),
  from: RunGrade,
  to: RunGrade,
  reason: Text,
});
export const AttemptStatus = AnyOf(...v.ATTEMPT_STATUSES);
/**
 * 시도의 지정·실제 하위 Agent(UAT-TASK-10, P L1310 「지정 …」「실제 …」 태그). 값은 모두 실제 흐름에서 온다.
 * - designated: 실행 시작(jobs/start) 때 Runner가 설치한 지정 정의(attempt_subagents). 정의 ID(def_key)와 그때의 버전.
 * - used: 세션이 끝난 뒤 Runner가 보고한 실제 사용(subagent-usage). 보고 전이면 null. confirmed=세션 기록 확인, partial=일부 관측.
 *   confirmed는 목록의 모든 이름이 확인 보고로 확인됐을 때만이다. 일부 관측에서만 본 이름이 하나라도 있으면 partial.
 *   items의 id는 CLI가 부른 이름이다. 우리 정의와 맞으면 정의 ID와 버전, 아니면(예: Claude 기본 Explore) 이름만 있고 version은 null.
 * - observed: 실행 중 출력 스트림 관측(추정). 마지막 관측 수와 상태. 관측 보고가 없으면 null.
 */
export const AttemptSubagents = Type.Object(
  {
    designated: List(Type.Object({ id: Type.String(), version: c.Int4Count })),
    used: Nullable(
      Type.Object({
        confirm: AnyOf('confirmed', 'partial'),
        items: List(Type.Object({ id: Type.String(), version: Nullable(c.Int4Count), count: c.Int4Count })),
      }),
    ),
    observed: Nullable(Type.Object({ count: c.Int4Count, state: AnyOf('ok', 'unconfirmed') })),
  },
  { title: 'AttemptSubagents' },
);
export const Attempt = Type.Object(
  {
    id: c.Id,
    attemptKey: Type.String(),
    /**
     * 같은 Task 안의 시도 번호(1부터, 서버가 시도를 만들 때 매긴다. 바뀌지 않고 뒤로 가지 않는다).
     * 「최신 시도」는 시각(startedAt)이 아니라 이 번호로 고른다. 시각은 화면 표시용이다(PC 시계가 뒤로 갈 수 있다).
     */
    attemptNo: Type.Integer({ minimum: 1, maximum: 2147483647 }),
    taskKey: c.TaskKey,
    kind: c.AttemptKind,
    agent: c.Agent,
    status: AttemptStatus,
    startedAt: c.Timestamp,
    endedAt: Nullable(c.Timestamp),
    modelId: Nullable(Type.String()),
    effort: Nullable(Type.String()),
    gradeAdjust: Nullable(GradeAdjust),
    summary: Nullable(Type.String()),
    failure: Nullable(Type.String()),
    /** 중단 원인(Runner가 알아낸 경우만, 예: GitHub 인증 실패). 화면은 코드값 대신 `interruptCopy` 문장을 보인다. */
    failureCause: Nullable(AnyOf(...INTERRUPT_CAUSES)),
    /**
     * 실패한 시도 뒤 서버가 무엇을 하는지(실행 실패 시도와 유효한 FAIL 판정의 QA·재검증 시도만, 그 밖에는 null). 화면의 「다음 작업」 문장·버튼이 이 값을 그대로 따른다.
     * 왜 서버가 알려 주나: 자동 재시도(실행 실패)·자동 재작업(① Task 검사 실패·QA FAIL)·한도 0·한도 초과를 판정하는 곳은 서버 하나다.
     * 화면이 경고 종류로 짐작하면 서버가 멈췄는데도 「자동으로 다시 시도」라고 적을 수 있다(2026-12-02 TASK-0001 ATT-0001-1).
     * - scheduled: 서버가 이 실패를 이어 받을 새 시도 요청을 이미 넣었다(자동 재시도·자동 재작업). Runner 배정을 기다린다.
     * - requested: 서버 자동 진행은 멈췄고, 팀장이 넣은 새 실행 요청이 Runner 배정을 기다린다.
     * - deciding: 서버가 아직 다음 일을 정하지 않았다(실행 정리가 끝나면 정한다).
     * - stopped: 서버가 자동으로 다시 시도하지 않는다. 팀장이 재실행을 요청해야 이어진다.
     */
    autoRetry: Nullable(AnyOf('scheduled', 'requested', 'deciding', 'stopped')),
    tokens: Nullable(c.Count),
    resumedFrom: Nullable(c.Id),
    baseSha: Nullable(c.Sha),
    headSha: Nullable(c.Sha),
    changedFiles: List(Type.String()),
    subagents: AttemptSubagents,
    updatedAt: c.Timestamp,
  },
  { title: 'Attempt' },
);
export const Defect = Type.Object(
  { defKey: Type.String(), text: Type.String(), blocking: Type.Boolean(), resolved: Type.Boolean() },
  { title: 'Defect' },
);
export const Evidence = Type.Object(
  {
    id: c.Id,
    taskKey: c.TaskKey,
    attemptId: Nullable(c.Id),
    verificationId: Nullable(c.Id),
    checklistItemKey: Nullable(c.Id),
    kind: Type.String(),
    /** 경로 입력은 파일 업로드가 아니다. 원본을 읽지 않았으므로 지문·크기는 null이다(UAT-VERIFY-02). */
    path: Opt(Nullable(Type.String())),
    sha256: Nullable(c.Sha256),
    size: Nullable(c.Count),
  },
  { title: 'Evidence' },
);
export const Verification = Type.Object(
  {
    id: c.Id,
    /**
     * 서버 저장 순번(전체 검증에서 하나뿐, 저장할 때 매겨 바뀌지 않고 뒤로 가지 않는다).
     * 「최신 검증」과 최신순 정렬은 시각(at)이 아니라 이 값으로 한다. 시각은 화면 표시용이다(PC 시계가 뒤로 갈 수 있다).
     */
    seq: c.Count,
    verificationKey: Opt(Type.String()),
    taskKey: c.TaskKey,
    attemptId: c.Id,
    result: c.PassFail,
    headSha: c.Sha,
    specRevision: c.Int4Count,
    cmd: Type.String(),
    expected: Type.String(),
    actual: Type.String(),
    defects: List(Defect),
    invalidated: Type.Boolean(),
    at: c.Timestamp,
  },
  { title: 'Verification' },
);
/** G§5.5 5조건 */
export const GateKey = AnyOf('checklist', 'outputs', 'verification', 'defects', 'approval');
/**
 * 「빌드·검사 정의」 Task(산출물 .agentwbs/pipeline.yaml)의 검사 정의 변경 승인(G L228·4.13).
 * - not_required: 검사 정의 Task가 아니다.
 * - waiting_check: 새 정의로 실행한 Task 검사 통과가 아직 없다(승인할 정의가 없음).
 * - waiting_approval: 새 정의로 통과했다. 팀장이 그 정의(pipelineSha)를 승인해야 병합한다.
 * - approved: 지금 정의(pipelineSha)를 팀장이 승인했다.
 */
export const PipelineApproval = Type.Object(
  {
    taskKey: c.TaskKey,
    state: AnyOf('not_required', 'waiting_check', 'waiting_approval', 'approved'),
    pipelineSha: Nullable(c.Sha),
    headSha: Nullable(c.Sha),
    ciRunId: Nullable(c.Id),
    ciRunKey: Nullable(Type.String()),
    pr: Nullable(c.PositiveInt4),
    approvedAt: Nullable(c.Timestamp),
  },
  { title: 'PipelineApproval' },
);

export const Gate = Type.Object(
  {
    taskKey: c.TaskKey,
    passed: Type.Boolean(),
    conditions: List(
      Type.Object({
        key: GateKey,
        result: c.PassFail,
        reason: Type.String(),
      }),
    ),
  },
  { title: 'Gate' },
);
export const HistoryEntry = Type.Object(
  {
    id: c.Id,
    at: c.Timestamp,
    actor: Type.String(),
    taskKey: Nullable(c.TaskKey),
    kind: Type.String(),
    text: Type.String(),
    before: Nullable(Type.String()),
    after: Nullable(Type.String()),
    ref: Nullable(Type.String()),
  },
  { title: 'HistoryEntry' },
);

/* ---- 메시지 ---- */
export const MessageType = AnyOf('추가 지시', '수정 요청', '질문', '일반 의견');
export const Message = Type.Object(
  {
    id: c.Id,
    msgKey: Type.String(),
    taskKey: c.TaskKey,
    attemptId: Nullable(c.Id),
    dir: AnyOf('out', 'in'),
    /** 들어온 응답은 P의 「응답」 */
    type: AnyOf('추가 지시', '수정 요청', '질문', '일반 의견', '응답'),
    toAgent: Nullable(c.Agent),
    body: Type.String(),
    delivery: Nullable(AnyOf('Draft', 'Queued', 'Sent', 'Acknowledged', 'Failed', 'Cancelled')),
    pendingNext: Type.Boolean(),
    workState: Nullable(Type.String()),
    failReason: Nullable(Type.String()),
    readAt: Nullable(c.Timestamp),
    createdAt: c.Timestamp,
    updatedAt: c.Timestamp,
  },
  { title: 'Message' },
);

/* ---- Planning · CP ---- */
export const ProposalStatus = AnyOf(
  'draft', 'review', 'changes', 'approved', 'rejected', 'applied', 'held',
);
export const ProposalSource = AnyOf('planning', 'message', 'manual', 'split', 'input', 'decision');
/** CP 제출 본문. 분할 CP만 추가 Task에 분할 근거를 요구한다. */
export const proposalBody = <T extends TProperties, O extends TSchema, S extends TSchema>(extra: T, op: O, splitOp: S) => {
  const body = <K extends TSchema, I extends TSchema>(kind: K, item: I) =>
    c.Body({ ...extra, title: Text, reason: Text, source: c.Body({ kind, id: Opt(c.Id) }), ops: List(item, { minItems: 1 }) });
  // 분할 CP는 원래 Task 키가 필수다(조정자 결정 2026-11-26). 충돌 묶음 상속과 분할 검증의 기준이다.
  const splitBody = <I extends TSchema>(item: I) =>
    c.Body({ ...extra, title: Text, reason: Text, source: c.Body({ kind: AnyOf('split'), id: c.TaskKey }), ops: List(item, { minItems: 1 }) });
  return Type.Union([body(AnyOf('planning', 'message', 'manual', 'input', 'decision'), op), splitBody(splitOp)]);
};
export const Proposal = Type.Object(
  {
    id: c.Id,
    cpKey: Type.String(),
    title: Type.String(),
    reason: Type.String(),
    source: Type.Object({ kind: ProposalSource, id: Nullable(Type.String()) }),
    status: ProposalStatus,
    ops: List(ProposalOp),
    idMap: Type.Record(Type.String(), c.TaskKey),
    splitJudgements: Nullable(SplitJudgements),
    /** 기존 Task의 변경 후 내용에 대한 판단. 새 Task의 판단은 ops[].t.judgedRules */
    taskJudgements: List(Type.Object({ taskKey: c.TaskKey, judgedRules: JudgedRules })),
    holdReasons: List(HoldReason),
    issues,
    events: List(
      Type.Object({ at: c.Timestamp, actor: Type.String(), action: Type.String(), comment: Type.String() }),
    ),
    createdAt: c.Timestamp,
    updatedAt: c.Timestamp,
  },
  { title: 'Proposal' },
);
/** P plannings[].review[].choice 값은 원본에 전체 목록이 없어 문자열로 받는다. */
export const PlanningReview = Type.Object(
  {
    id: c.Id,
    topic: Type.String(),
    kind: AnyOf('agree', 'diff'),
    codex: Type.String(),
    claude: Type.String(),
    choice: Nullable(Type.String()),
    memo: Type.String(),
    ops: List(ProposalOp),
    codexOps: List(ProposalOp),
    claudeOps: List(ProposalOp),
    updatedAt: c.Timestamp,
  },
  { title: 'PlanningReview' },
);
export const PlanningAnalysis = Type.Object(
  { agent: c.Agent, summary: Type.String(), items: lines, at: c.Timestamp },
  { title: 'PlanningAnalysis' },
);
export const Planning = Type.Object(
  {
    id: c.Id,
    planningKey: Type.String(),
    title: Type.String(),
    scope: Type.String(),
    analyses: List(PlanningAnalysis),
    reviews: List(PlanningReview),
    proposalId: Nullable(c.Id),
    createdAt: c.Timestamp,
    updatedAt: c.Timestamp,
  },
  { title: 'Planning' },
);

export const MoveKind = AnyOf('delayed', 'advanced', 'new', 'excluded');
/** P TASK-0012 replans 응답. 자동 반영 정책이 꺼져 있으면(202) 기준 버전이 없다(D-10). */
export const ReplanSummary = Type.Object(
  {
    replanId: Type.String(),
    baselineVersion: Nullable(c.PositiveInt4),
    projectEnd: c.DateOnly,
    range: Type.Object({ lo: c.DateOnly, hi: c.DateOnly }),
    moved: List(
      Type.Object({
        taskKey: c.TaskKey,
        kind: MoveKind,
        // 신규 편입은 before, 제외는 after가 없다.
        before: Nullable(c.DateOnly),
        after: Nullable(c.DateOnly),
        deltaDays: Nullable(Type.Number()),
      }),
    ),
  },
  { title: 'ReplanSummary' },
);

/* ---- 설정 값(조회·저장 공용) ---- */
export const Caps = { total: c.Int4Count, Claude: c.Int4Count, Codex: c.Int4Count, heavy: c.Int4Count };
export const SubagentBudget = c.Body({ dev: c.Int4Count, qa: c.Int4Count });
export const ExecPolicy = {
  onUsage: AnyOf('wait', 'down'),
  lowPct: c.Pct,
  onRework: AnyOf('same', 'up1', 'top'),
  notifyAt: c.Int4Count,
};
/** data-model ci_settings */
/** 모델 순서 설정(owner 2026-11-26 아이템 8). 목록은 아래 등급부터, 같은 모델을 두 번 쓰지 않는다. */
const ModelIds = (min = 0) => List(Type.String({ minLength: 1 }), { uniqueItems: true, minItems: min });
export const ModelRankOrder = c.Body({ Claude: ModelIds(), Codex: ModelIds() });
/** Codex 같은 세대 안 계열 순서(아래부터) */
export const CodexFamilyOrder = ModelIds(1);
/** Runner가 보고할 Claude 모델(초기값=Q-06 승인표) */
export const ClaudeModels = ModelIds(1);
export const CiSettings = { nightAt: c.ClockTime, retry: c.Int4Count, deployUrl: Nullable(c.HttpUrl) };

/* ---- 설계 ---- */
/**
 * 기술 결정을 반려하며 팀장이 적는 원하는 방향(2026-12-02 실사용 r1, 조사 7-5). 짧은 글 하나.
 * Agent 제안의 이유(reason)·대안(alternatives)과 다른 항목이다. 결정 상태는 반려 그대로이고, Planning에는 지시로 전달한다.
 */
export const LeadAlternative = Type.String({ minLength: 1, maxLength: 300, pattern: '\\S' });
export const Decision = Type.Object(
  {
    id: c.Id,
    tdKey: Type.String(),
    area: Type.String(),
    title: Type.String(),
    choice: Type.String(),
    authority: AnyOf('lead', 'agent', 'free'),
    level: Nullable(AnyOf('must', 'cond', 'ban')),
    condition: Type.String(),
    status: AnyOf('fixed', 'approved', 'pending', 'rejected', 'noted', 'change'),
    reason: Type.String(),
    alternatives: Type.String(),
    by: Type.String(),
    at: c.Timestamp,
    updatedAt: c.Timestamp,
    // 조건부 선호에서 만든 결정: 원래 제약과 Planning의 조건 충족 판단(근거는 reason)
    constraintId: Opt(Nullable(c.Id)),
    conditionResult: Opt(Nullable(AnyOf('met', 'not_met'))),
    itemKey: Opt(Text), driftId: Opt(c.Id),
    change: Opt(c.Body({ choice: Text, reason: Text, previousStatus: AnyOf('fixed', 'approved'), itemKey: Opt(Text), driftId: Opt(c.Id) })),
    /** 반려 때 팀장이 적은 대안(있을 때만) */
    leadAlternative: Opt(LeadAlternative),
  },
  { title: 'Decision' },
);
/** 조건부 선호 하나의 조건 충족 판단(G§4.12). 근거는 공백 아닌 문장 */
export const ConditionJudgement = { constraintId: c.Id, result: AnyOf('met', 'not_met'), reason: Text };
export const TechProposal = {
  area: Text,
  title: Text,
  choice: Text,
  reason: Text,
  alternatives: Type.String(),
};
export const DesignStore = AnyOf('postgres', 'neo4j', 'questdb', 'redis');
export const IfaceKind = AnyOf('REST', 'WebSocket', 'SSE', 'Kafka');
export const Drift = Type.Object(
  {
    id: c.Id,
    displayKey: Type.String({ pattern: '^DR-[0-9]{2,}$' }),
    itemKey: Type.String(),
    kind: Type.String(),
    where: Type.String(),
    text: Type.String(),
    taskKey: Nullable(c.TaskKey),
    compat: AnyOf('compatible', 'breaking', 'unchecked'),
    status: AnyOf('open', 'done'),
    updatedAt: c.Timestamp,
    resolution: Opt(Type.Intersect([c.Json, Type.Object({ jobStatus: Opt(AnyOf('queued', 'running', 'done', 'failed')) })])),
  },
  { title: 'Drift' },
);

/* ---- 저장소 확인 ---- */
export const RepoStructure = c.Body({
  uiux: Type.Boolean(),
  uiuxFiles: c.Count,
  docs: List(c.RepoPath),
  src: Type.Boolean(),
  contracts: Type.Boolean(),
  agentwbs: Type.Boolean(),
});

/* ---- CI ---- */
export const CiE2e = c.Body({ passed:c.Count,total:c.Count });
export const CiGithubStatus = c.Body({ headSha:c.Sha,context:Text,state:AnyOf('pending','success','failure','error'),reportedAt:c.Timestamp,url:Opt(c.HttpUrl) });
export const CiServiceConfig = c.Body({ path:c.RepoPath,commit:c.Sha,status:AnyOf('ok','error','missing'),raw:Nullable(Type.String()),error:Nullable(Type.String()) });
export const CiObservedSettings = { serviceConfig:Opt(Nullable(CiServiceConfig)) };
export const CiStep = c.Body({ name: Text, status: c.CiStatus, durationMs: c.Count });
export const CiRun = Type.Object(
  {
    id: c.Id,
    runKey: Type.String(),
    stage: c.CiStage,
    status: c.CiStatus,
    taskKey: Nullable(c.TaskKey),
    attemptId: Nullable(c.Id),
    ref: Type.String(),
    pr: Nullable(c.PositiveInt4),
    trigger: Nullable(Type.String()),
    baseSha: Nullable(c.Sha),
    headSha: Nullable(c.Sha),
    mergeSha: Nullable(c.Sha),
    treeSha: Nullable(c.Sha),
    pipelineSha: Nullable(c.Sha),
    steps: List(CiStep),
    failStep: Nullable(Type.String()),
    failScope: Opt(Nullable(c.AnyOf('baseline', 'task'))),
    logExcerpt: Nullable(Type.String()),
    artifacts: lines,
    url: Nullable(Type.String()),
    startedAt: c.Timestamp,
    finishedAt:Opt(Nullable(c.Timestamp)),
    note:Opt(Nullable(Type.String())),
    e2e:Opt(Nullable(CiE2e)),
    githubStatus:Opt(Nullable(CiGithubStatus)),
    baselineResolved:Nullable(Type.Boolean()),
    autoReintegrate:AnyOf('none','pending','blocked'),
    autoReintegrateReason:Nullable(Type.String()),
    retryAllowed:Type.Boolean(),
    retryBlockedReason:Nullable(Type.String()),
    taskStatus:Nullable(c.TaskStatus),
    mergeStatus:Nullable(c.QueueStatus),
    mergeCompleted:Type.Boolean(),
    actualMergeSha:Nullable(c.Sha),
    causeCandidates:Opt(List(c.Body({ commit:c.Sha,taskKey:Nullable(c.TaskKey) }))),
  },
  { title: 'CiRun' },
);
export const MergeQueueItem = Type.Object(
  {
    id: c.Id,
    pr: c.PositiveInt4,
    taskKey: c.TaskKey,
    position: c.Int4Count,
    status: c.QueueStatus,
    qaHeadSha: Nullable(c.Sha),
    syncedHeadSha: Nullable(c.Sha),
    baseSha: Nullable(c.Sha),
    ciRunId: Nullable(c.Id),
    actualMergeSha: Nullable(c.Sha),
    queuedAt:Opt(c.Timestamp),
    mergedAt:Opt(Nullable(c.Timestamp)),
  },
  { title: 'MergeQueueItem' },
);

/* ---- 추정 · 초안 ---- */
export const Estimate = {
  independentEstimates: Opt(IndependentEstimates),
  estHours: c.Hours,
  loHours: c.Hours,
  hiHours: c.Hours,
  tokensK: Opt(Type.Number({ minimum: 0 })),
  confidence: c.Confidence,
  basis: Text,
  agreedBy: List(c.Agent, { minItems: 1, uniqueItems: true }),
};
const GradeProposal = c.Body({ modelId: Text, effort: Text, reason: Text });
export const roleGrades = c.Body({ dev: GradeProposal, qa: GradeProposal });
export const roleSubagents = c.Body({ dev: List(c.Id), qa: List(c.Id), basis: Type.String() });
/** 초안 안에서만 쓰는 참조(승인 때 Task ID가 정해진다) */
const Ref = Text;

const draftTask = <T extends TSchema>(judgedRules: T) => c.Body({
  ref: Ref,
  wpRef: Ref,
  title: Type.String({ minLength: 1, maxLength: 200 }),
  workType: c.WorkType,
  primaryDomain: c.Domain,
  relatedDomains: List(c.Domain),
  priority: c.Priority,
  assigneeAgent: c.Agent,
  verifierAgent: c.Agent,
  estimate: c.Body(Estimate),
  ...SpecInput,
  outputs: List(OutputInput),
  checklist: List(c.Body(ChecklistInput)),
  grades: roleGrades,
  subagents: roleSubagents,
  splitBasis,
  judgedRules: Opt(judgedRules),
  conflictGroup: Nullable(Text),
  designItems: List(c.Body({ itemKey: Text, change: Text })),
});

export const DraftDep = c.Body({ predRef: Ref, succRef: Ref, depType: c.DepType });
/** 초기 WBS 초안(contracts §3.3). 저장된 초안의 판단에는 hash가 있다. */
const wbsDraft = <T extends TSchema>(judgedRules: T) => ({
  phases: List(c.Body({ ref: Ref, title: Text }), { minItems: 1 }),
  wps: List(c.Body({ ref: Ref, phaseRef: Ref, title: Text }), { minItems: 1 }),
  tasks: List(draftTask(judgedRules), { minItems: 1 }),
  deps: List(DraftDep),
});
export const WbsDraft = wbsDraft(NewJudgedRules);
/** 「부분 수정」(2026-12-02 owner 결정) 결과 보고의 Task·관계 한 줄. 초안 등록과 같은 모양이다. */
export const DraftTask = draftTask(NewJudgedRules);
/**
 * 두 Agent의 분할 판단이 서로 다른 결론이라 판단 기록에서 뺀 항목(2026-12-02 실사용 r1, 조사 7-1).
 * 기록이 아니라 보류 사유를 보여 주는 정보다. 승인은 여전히 보류된다(합의로 위장하지 않음).
 */
export const DraftDisagreement = c.Body({
  target: Ref, rule: splitRule, results: c.Body({ Claude: AnyOf('met', 'not_met'), Codex: AnyOf('met', 'not_met') }),
  /** 각 Agent의 근거. 「다시 판단」 때 상대 Agent에게 보여 준다. 2026-12-02 이전 초안에는 없다. */
  bases: Opt(c.Body({ Claude: Opt(Type.String()), Codex: Opt(Type.String()) })),
  /** 서버가 붙인다: 「다시 판단」을 거치고도 갈린 시각. 이 값이 있어야 팀장 결정을 받는다(Runner 보고에서는 무시). */
  rejudgedAt: Opt(c.Timestamp),
});
/**
 * 「부분 수정」으로 만든 초안이면 무엇이 바뀌었는지(2026-12-02 owner 결정, 가이드 밖). 서버가 붙인다.
 * from: 고치기 전 revision · targets: 팀장이 고르라고 한 Task · changed: 내용이 바뀐 Task · added: 새 Task ·
 * relations: 내용은 그대로이고 선행·후행 관계만 바뀌어 분할 판단을 다시 받은 Task
 */
export const DraftRevised = c.Body({ from: c.PositiveInt4, targets: List(Ref), changed: List(Ref), added: List(Ref), relations: List(Ref) });
const StoredDraft = { ...wbsDraft(RecordedJudgedRules), disagreements: Opt(List(DraftDisagreement)), revised: Opt(DraftRevised) };
/** 승인을 막는 항목(D-33): 켜진 규칙 5·7·9 중 유효한 충족 판단이 없는 (Task, 규칙). 「부분 수정」이 기본으로 고를 Task다. */
export const DraftHoldRef = c.Body({ ref: Ref, rule: splitRule, code: AnyOf('JUDGEMENT_MISSING', 'JUDGEMENT_NOT_MET') });

/* ---- 화면 조회 응답. 필드 근거는 프로토타입 계산 결과(P 줄 번호)이고 표시 문자열 대신 값을 보낸다. ---- */
const N = Type.Number();
const Str = Type.String();
const MaybeStr = Nullable(Type.String());
const MaybeDate = Nullable(c.DateOnly);
const obj = Type.Object;

export const Alert = Type.Object(
  { id: c.Id, key: Str, severity: Str, taskKey: Nullable(c.TaskKey), target: MaybeStr, text: Str, at: c.Timestamp },
  { title: 'Alert' },
);

/** P simulate L4304, M1-05 결과 */
const simulation = {
  issues,
  holdReasons: List(HoldReason),
  idMap: Type.Record(Type.String(), c.TaskKey),
  diff: List(
    obj({ index: c.Count, op: Str, target: Str, field: Str, before: Type.Unknown(), after: Type.Unknown() }),
  ),
  impact: Impact,
};
export const ProposalPreview = Type.Object({ previewHash: Str, ...simulation }, { title: 'ProposalPreview' });
/** 반영 결과. 문제가 있으면 status가 held이고 issues에 사유가 있다. */
export const ProposalApplied = Type.Object({ proposal: Proposal, ...simulation }, { title: 'ProposalApplied' });

/** P L4488·L4490 */
/** rejudge(「의견 다른 항목만 다시 판단」)는 팀장이 처음 요청할 때 생기는 단계라 그 전 초기 분석에는 없다(2026-12-02 owner 결정). */
/** revise(「부분 수정」)도 팀장이 처음 요청할 때 생긴다(2026-12-02 owner 결정). */
const BOOT_STEPS = ['check', 'unzip', 'repo', 'codex', 'claude', 'cross', 'tech', 'draft', 'rejudge', 'revise', 'approve'] as const;
const INPUT_STEPS = ['check', 'unzip', 'diff', 'impact', 'cp'] as const;
export const JobStepKey = AnyOf(
  'check', 'unzip', 'repo', 'codex', 'claude', 'cross', 'tech', 'draft', 'rejudge', 'revise', 'approve', 'diff', 'impact', 'cp',
);
const jobView = <const T extends readonly string[]>(...keys: T) => ({
  jobId: c.Id,
  runNo: c.PositiveInt4,
  status: AnyOf('queued', 'running', 'done', 'failed', 'cancelled'),
  steps: List(obj({ key: AnyOf(...keys), status: c.StepStatus, at: Nullable(c.Timestamp), note: Str })),
  logs: List(obj({ at: c.Timestamp, text: Str })),
  fail: Nullable(obj({ reason: Str, fix: Str })),
});
/**
 * 초기 분석 진행 표시(2026-11-30 owner 요청: 「동작 중인지, 계속 기다려도 되는지」). 서버가 Runner job·임대·이벤트·준비 점검·생존 보고에서 계산한다.
 * - state: running(Runner가 실행 중) · waiting(대기, 이유는 wait) · failed(실패, 종류는 failure) · lead(팀장 차례) · done(끝)
 * - at: 서버 시각. 화면은 경과 시간을 이 값 기준으로 센다(PC 시계 차이 방지).
 * - calls: 이번 분석(같은 Planning 작업)의 유료 AI 호출 수와 지금 실행 중인 호출(Runner 준비 점검 paid_calls 장부 기준).
 * - failure: 이 분석의 가장 최근 실패. current=false면 지금 job보다 앞선 실행의 실패다(다시 시도 뒤 대기 중일 때 이유를 보인다).
 * - paid: Runner 유료 호출 장부 요약(준비 점검 paid_calls). reached면 Runner가 분석 job을 가져가지 않는다 — 실패 상태에서 「다시 시도」 전에 알린다.
 *   unlimited면 owner가 한도를 「한도 없음」으로 두었다(limit=null, used=장부 전체 사용 수, 2026-12-01 owner 결정).
 * 코드값은 보내지 않고 종류(kind)만 보낸다. 문장은 화면이 shared RUN_FAILURE_COPY로 만든다.
 */
const BootProgress = obj({
  at: c.Timestamp,
  state: AnyOf('running', 'waiting', 'failed', 'lead', 'done'),
  runnerJob: Nullable(obj({ state: AnyOf('queued', 'leased', 'started', 'reconcile', 'done', 'failed', 'cancelled'), since: c.Timestamp })),
  step: Nullable(obj({ key: AnyOf(...BOOT_STEPS), startedAt: Nullable(c.Timestamp) })),
  calls: obj({
    count: c.Count,
    current: Nullable(obj({ n: c.PositiveInt4, agent: AnyOf('Codex', 'Claude'), at: c.Timestamp })),
  }),
  wait: Nullable(obj({
    reason: AnyOf('paid_limit', 'usage', 'runner_offline', 'lease_expired', 'resources', 'busy', 'github', 'cleanup', 'reconcile', 'pending'),
    paidUsed: Nullable(c.Count),
    paidLimit: Nullable(c.Count),
    lastHeartbeatAt: Nullable(c.Timestamp),
    retryAt: Nullable(c.Timestamp),
    busyJobs: c.Count,
    /** reason=github의 원인: 서버 외부 쓰기 허가 없음 · GitHub 연결 실패 · 권한 누락(missing에 권한 이름) · 토큰 만료. 배정(claim)과 같은 판정 */
    github: Nullable(obj({
      problem: AnyOf('authority', 'failed', 'missing_scope', 'expired'),
      missing: List(AnyOf('contents', 'pulls', 'statuses', 'metadata')),
    })),
    /** reason=lease_expired: 끝난 임대 기한. 임대가 끝난 job은 서버가 보고를 받지 않으므로 「실행 중」이 아니다(시계 여유 5초) */
    leaseUntil: Nullable(c.Timestamp),
    /**
     * reason=usage: 구독 사용량을 다 써서 갱신을 기다리는 Agent(2026-12-01 owner). 분석은 Codex·Claude를 함께 쓰므로 한쪽만 소진이어도 기다린다.
     * resetAt: CLI가 알려 준 갱신 시각, recheckAt: 갱신 시각을 모를 때 다시 실행해 볼 시각. 다른 이유면 빈 목록.
     */
    usage: List(obj({ agent: AnyOf('Codex', 'Claude'), resetAt: Nullable(c.Timestamp), recheckAt: Nullable(c.Timestamp) })),
  })),
  failure: Nullable(obj({ kind: AnyOf(...RUN_FAILURE_KINDS), at: c.Timestamp, current: Type.Boolean() })),
  paid: Nullable(obj({ used: Nullable(c.Count), limit: Nullable(c.Count), reached: Type.Boolean(), unlimited: Type.Boolean() })),
});
const projectBase = {
  epoch: c.Epoch,
  cleanup: AnyOf('none', 'pending', 'running', 'failed'),
};
const registered = {
  ...projectBase,
  id: c.Id,
  name: Str,
  description: Str,
  startDate: c.DateOnly,
  /** Runner가 마지막으로 유효한 main 관측을 보고한 시각. 요청 접수·브라우저 조회 시각이 아니다. */
  inputCheckedAt: Nullable(c.Timestamp),
  repo: obj({ url: c.RepoUrl, owner: Str, name: Str, branch: AnyOf('main'), baseCommit: Nullable(c.Sha) }),
  targetDate: MaybeDate,
  instruction: Str,
  constraints: List(obj({ id: c.Id, name: Str, level: AnyOf('must', 'cond', 'ban'), condition: Str })),
  registeredAt: c.Timestamp,
  inputs: List(
    obj({
      v: c.PositiveInt4,
      at: c.Timestamp,
      commit: c.Sha,
      mdList: List(c.RepoPath),
      changes: List(obj({ path: c.RepoPath, change: AnyOf('added', 'modified', 'deleted') })),
      instruction: Str,
      result: MaybeStr,
      taskCount: c.Count,
    }),
  ),
  changeCommits: List(
    obj({
      sha: c.Sha,
      at: c.Timestamp,
      author: Str,
      message: Str,
      state: AnyOf('pending', 'skipped', 'analyzed'),
      files: List(
        obj({ path: c.RepoPath, change: AnyOf('added', 'modified', 'deleted'), added: c.Count, deleted: c.Count }),
      ),
    }),
  ),
  /** 입력 사슬의 끝: Runner가 마지막으로 보고한 main 끝 커밋(처음에는 등록 커밋). 「이 버전으로 분석」은 이 커밋으로 고정한다. */
  inputHead: c.Sha,
  inputJob: Nullable(obj({ ...jobView(...INPUT_STEPS), version: c.PositiveInt4, proposalId: Nullable(c.Id) })),
  updatedAt: c.Timestamp,
};
/** 등록 전 / 초기 분석 / 진행 중(data-model §3.4, P project·boot) */
export const ProjectState = Type.Union(
  [
    obj({ state: AnyOf('none'), ...projectBase }),
    obj({
      state: AnyOf('boot'),
      ...registered,
      bootstrap: obj({
        ...jobView(...BOOT_STEPS),
        decisions: List(Decision),
        revision: Nullable(c.PositiveInt4),
        draft: Nullable(
          obj({ ...StoredDraft, splitCheck: obj({ pass: c.Count, suspect: c.Count, violation: c.Count }),
            /** 지금 승인을 막는 (Task, 규칙). 「부분 수정」의 기본 선택에 쓴다(2026-12-02 owner 결정). */
            holds: List(DraftHoldRef) }),
        ),
        progress: BootProgress,
      }),
    }),
    obj({ state: AnyOf('active'), ...registered, approvedAt: c.Timestamp, approvedTaskCount: c.Count }),
  ],
  { title: 'ProjectState' },
);

/** P resetImpact L4696 */
export const ResetPreview = Type.Object(
  {
    epoch: c.Epoch,
    projectName: Str,
    counts: obj({
      tasks: c.Count, running: c.Count, subagents: c.Count, attempts: c.Count, verifications: c.Count,
      evidence: c.Count, proposals: c.Count, messages: c.Count, history: c.Count, reports: c.Count,
      baselines: c.Count, inputs: c.Count,
    }),
    sending: obj({ mail: c.Count, notify: c.Count }, { description: '이미 외부로 보내기 시작한 건수다. 초기화해도 회수할 수 없다.' }),
    runner: obj({ branches: List(Str), worktrees: c.Count, worktreesEstimated: Type.Literal(true, { description: '기록된 Agent 브랜치 수로 계산한 추정값이다. 실제 작업 폴더 수와 다를 수 있다.' }), mergedTasks: c.Count }),
    repo: registered.repo,
  },
  { title: 'ResetPreview' },
);

/** P schedule L4279, M1-04 결과. 날짜는 Asia/Seoul */
const Rate = Type.Number({ minimum: 0, maximum: 1 });
const schedulePeriod = { s: N, e: N };
const projectSchedule = {
  start: c.DateOnly,
  end: c.DateOnly,
  lo: c.DateOnly,
  hi: c.DateOnly,
  baselineVersion: c.Count,
  baselineEnd: MaybeDate,
  firstBaselineEnd: MaybeDate,
  target: MaybeDate,
  slipDays: N,
  slackDays: Nullable(N),
  elapsedDays: N,
  remainingDays: N,
  totalHours: c.Hours,
  doneHours: c.Hours,
  remainHours: c.Hours,
  progressPct: c.Pct,
  plannedPct: c.Pct,
  doneRatePct: c.Pct,
  doneHoursRatePct: c.Pct,
  doneCount: c.Count,
  taskCount: c.Count,
};
/** M1-04 경고. 시계 오차로 자른 값의 이전·이후를 보존한다(세션 또는 Task). */
export const ScheduleWarning = Type.Union(
  [
    obj({ code: AnyOf('USAGE_RESET_UNKNOWN'), agent: c.Agent }),
    obj({
      code: AnyOf('CLOCK_SKEW_CLAMPED'), taskKey: c.TaskKey, field: AnyOf('actStart', 'actEnd'), before: Str, after: Str,
    }),
    obj({
      code: AnyOf('CLOCK_SKEW_CLAMPED'), sessionFrom: Str, field: AnyOf('lastHeartbeatAt', 'to'), before: Str, after: Str,
    }),
  ],
  { title: 'ScheduleWarning' },
);
export const Schedule = Type.Object(
  {
    calcVersion: c.Count,
    at: c.Timestamp,
    tasks: List(
      obj({
        taskKey: c.TaskKey,
        start: c.DateOnly,
        end: c.DateOnly,
        lo: c.DateOnly,
        hi: c.DateOnly,
        estHours: c.Hours,
        loHours: c.Hours,
        hiHours: c.Hours,
        progressPct: c.Pct,
        started: Type.Boolean(),
        done: Type.Boolean(),
        isNew: Type.Boolean(),
        baselineStart: MaybeDate,
        baselineEnd: MaybeDate,
        slipDays: Nullable(N),
        // 유효 작업 시간 축(시나리오별)
        mid: obj(schedulePeriod),
        optimistic: obj(schedulePeriod),
        pessimistic: obj(schedulePeriod),
      }),
    ),
    project: obj(projectSchedule),
    capacity: obj({
      days: List(obj({ date: c.DateOnly, rate: Rate })),
      measured: Rate,
      enough: Type.Boolean(),
      loggedHours: c.Hours,
      rate: Rate,
      rateLo: Rate,
      rateHi: Rate,
      todayRate: Rate,
    }),
    blackouts: List(obj({ date: c.DateOnly, note: Str })),
    warnings: List(ScheduleWarning),
  },
  { title: 'Schedule' },
);

/** P dashVM L6274 */
const counts = <const T extends readonly string[]>(...keys: T) => List(obj({ key: AnyOf(...keys), count: c.Count }));
const taskRef = { taskKey: c.TaskKey, title: Str };
export const Dashboard = Type.Object(
  {
    at: c.Timestamp,
    tasks: obj({ total: c.Count, done: c.Count, active: c.Count, blocked: c.Count }),
    byWorkType: counts(...v.WORK_TYPES),
    byDomain: counts(...v.DOMAINS),
    schedule: Nullable(obj({ ...projectSchedule, rate: Rate })),
    panels: obj({
      late: List(obj({ ...taskRef, baselineEnd: MaybeDate, end: c.DateOnly, slipDays: Nullable(N), paused: Type.Boolean() })),
      approvals: List(
        Type.Union([
          obj({ kind: AnyOf('planning'), id: c.Id, planningKey: Opt(Str), title: Str, unresolved: c.Count }),
          obj({ kind: AnyOf('proposal'), id: c.Id, cpKey: Opt(Str), title: Str, status: ProposalStatus }),
        ]),
      ),
      executions: List(
        Type.Union([
          obj({ kind: AnyOf('running'), ...taskRef, attemptId: c.Id, attemptKey: Opt(Str), attemptKind: c.AttemptKind, agent: c.Agent }),
          obj({ kind: AnyOf('ready'), ...taskRef }),
        ]),
      ),
      rework: List(obj({ ...taskRef, verificationId: Nullable(c.Id), result: Nullable(c.PassFail), defects: c.Count })),
      gate: List(obj({ ...taskRef, unmet: List(GateKey) })),
      messages: List(Message),
    }),
    recent: List(
      Type.Union([
        obj({ kind: AnyOf('attempt'), at: c.Timestamp, id: c.Id, attemptKey: Opt(Str), taskKey: c.TaskKey, agent: c.Agent, text: Str, status: AttemptStatus }),
        obj({ kind: AnyOf('verification'), at: c.Timestamp, id: c.Id, verificationKey: Opt(Str), taskKey: c.TaskKey, agent: c.Agent, text: Str, result: c.PassFail }),
      ]),
    ),
    grades: List(
      obj({
        agent: c.Agent, modelId: Str, effort: Str, attempts: c.Count, judged: c.Count, fails: c.Count,
        // 판정 전이면 null
        reworkRatePct: Nullable(c.Pct),
        escalations: c.Count, tokens: c.Count,
      }),
    ),
    alerts: List(Alert),
  },
  { title: 'Dashboard' },
);

/** unknown은 heartbeat 누락 때 서버가 기록한다. */
const EndReason = AnyOf('reboot', 'power_off', 'error', 'manual', 'unknown');
/** P conc L4118, integrity L4373, G§6.6·§6.7 */
export const ObservationGrade = AnyOf('verified', 'partial', 'unverified');
export const RunnerState = Type.Object(
  {
    connection: obj({
      online: Type.Boolean(),
      runnerId: MaybeStr,
      version: MaybeStr,
      lastHeartbeatAt: Nullable(c.Timestamp),
      sessionStartedAt: Nullable(c.Timestamp),
    }),
    readiness: Nullable(
      obj({
        at: c.Timestamp,
        items: List(obj({ key: c.ReadinessKey, status: c.ReadinessStatus, detail: Str, fix: MaybeStr })),
      }),
    ),
    host: Nullable(
      obj({
        hostId: Str, bootId: Str, cpu: Str, cores: c.Int4Count, memGB: N, swapGB: N, diskFreeGB: N, os: Str,
        perSessionGB: Nullable(N), samples: c.Int4Count, seenAt: c.Timestamp,
        recommended: obj(Caps), warnings: List(Str),
      }),
    ),
    hostHistory: List(obj({ hostId: Str, cpu: Str, cores: c.Int4Count, memGB: N, seenAt: c.Timestamp })),
    concurrency: obj({
      mode: AnyOf('auto', 'manual'),
      caps: obj(Caps),
      memReserveGB: N,
      limit: Nullable(c.Count),
      used: obj({ total: c.Count, Claude: c.Count, Codex: c.Count }),
      subagentsObserved: c.Count,
      subagentsHeld: c.Count,
      subRatio: N,
      heavyJobs: c.Count,
      resources: Nullable(obj({ cpuPct: N, memFreeGB: N, swapGB: N, at: c.Timestamp })),
      parallelWidth: c.Count,
      startable: c.Count,
      factor: AnyOf('cap', 'runner_limit', 'parallel_tasks'),
      pressure: Type.Boolean(),
      conflictWaits: List(obj({ taskKey: c.TaskKey, conflictGroup: Str, by: c.TaskKey })),
      adjustments: List(obj({ at: c.Timestamp, from: c.Count, to: c.Count, by: Str, reason: Str })),
    }),
    sessions: List(
      obj({
        attemptId: c.Id, taskKey: c.TaskKey, agent: c.Agent, observed: c.Count, reserved: c.Count,
        state: c.ObservationState, grade: ObservationGrade,
      }),
    ),
    unconfirmedHolds: List(obj({ jobId: c.Id, taskKey: Nullable(c.TaskKey), hostId: MaybeStr, slots: c.Count })),
    observation: obj({
      budget: SubagentBudget,
      profiles: List(
        obj({
          agent: c.Agent, version: Str, model: Str, options: Str, grade: ObservationGrade,
          verifiedVersion: MaybeStr, verifiedAt: Nullable(c.Timestamp), notes: Str,
        }),
      ),
    }),
    /**
     * wait: 지금 사용량 소진으로 이 Agent의 유료 작업을 시작하지 않고 기다리는 중(2026-12-01 owner). 아니면 null.
     * resetAt은 CLI가 알려 준 갱신 시각(그 시각 + 5초 뒤 자동 재개), recheckAt은 갱신 시각을 모를 때 다시 실행해 볼 시각(보고 + 60분).
     */
    usage: List(obj({ agent: c.Agent, remainPct: c.Pct, resetAt: Nullable(c.Timestamp), at: c.Timestamp,
      wait: Nullable(obj({ resetAt: Nullable(c.Timestamp), recheckAt: Nullable(c.Timestamp) })) })),
    // 최근 중단 구간. to가 null이면 아직 끊긴 상태(P L6684)
    gaps: List(obj({ from: c.Timestamp, to: Nullable(c.Timestamp), reason: EndReason })),
    externalWrite: obj({ state: AnyOf('granted', 'blocked'), reason: MaybeStr }),
  },
  { title: 'RunnerState' },
);
export const Integrity = Type.Object(
  { checkedAt: c.Timestamp, items: List(obj({ key: Str, label: Str, ok: Type.Boolean(), detail: Str })) },
  { title: 'Integrity' },
);

/** 보고서 12개 구성(G L379-392, P report L3796). int/ext 보기가 같은 값을 쓴다. */
const rel = { taskKey: c.TaskKey, wbsPath: Str, title: Str };
const actors = { assignee: Nullable(c.Agent), verifier: Nullable(c.Agent) };
const ratio = obj({ done: c.Count, total: c.Count });
const checklistCount = obj({ done: c.Count, total: c.Count, requiredLeft: c.Count });
const grade = Nullable(obj({ modelId: Str, effort: Str }));
const blockers = List(obj({ pred: c.TaskKey, type: c.DepType, status: c.TaskStatus }));
const gateCount = obj({ passed: c.Count, unmet: List(GateKey) });
const lastVerification = Nullable(obj({ id: c.Id, result: c.PassFail, cmd: Str, actual: Str }));
const moved = List(
  obj({ taskKey: c.TaskKey, title: Str, kind: MoveKind, before: MaybeDate, after: MaybeDate, deltaDays: Nullable(N) }),
);
export const ReportSnapshot = Type.Object(
  {
    // 생성 시점의 프로젝트 이름(M6-02). 보고서·PDF 제목은 이 값을 쓴다. 왜: 보고서는 생성 시점 기록이라 나중에 이름을 바꿔도 그대로여야 한다.
    // 이름을 알 수 없는 옛 보고서(projectNameStatus = unknown)만 null이다.
    projectName: Nullable(Str),
    // 이름의 출처(Codex 리뷰 4차 P2-2).
    // snapshot = 생성할 때 기록(새 보고서는 늘 이것이고 이름이 반드시 있다).
    // filled = 옛 보고서에 마이그레이션 0030(옛 0047)이 채움(이름을 바꾼 적 없는 프로젝트라 지금 이름이 그때 이름).
    // unknown = 옛 보고서인데 이름을 바꾼 적이 있어 그때 이름을 알 수 없음(projectName = null, 화면·PDF는 「이름 미상(기존 보고서)」).
    // 출처와 이름이 맞는지(snapshot·filled는 이름 있음, unknown은 null)는 snapshotProblem()이 검사한다.
    projectNameStatus: AnyOf('snapshot', 'filled', 'unknown'),
    summary: obj({
      taskCount: c.Count, doneCount: c.Count, doneBefore: c.Count, workPct: c.Pct, workPctBefore: c.Pct,
      baselineVersion: c.Count, forecast: MaybeDate, lo: MaybeDate, hi: MaybeDate, forecastBefore: MaybeDate,
      target: MaybeDate, uptimePct: c.Pct, ratePct: c.Pct, blocked: c.Count,
      statuses: List(obj({ status: c.TaskStatus, count: c.Count })),
      started: List(obj({ ...rel, at: c.Timestamp })),
      attempts: obj({
        total: c.Count, dev: c.Count, qa: c.Count, pass: c.Count, fail: c.Count, escalated: c.Count,
        interrupted: c.Count, tokens: c.Count,
      }),
    }),
    issues: List(obj({ level: AnyOf('bad', 'warn', 'info'), text: Str, taskKey: Nullable(c.TaskKey) })),
    series: List(
      obj({ day: c.DateOnly, done: c.Count, attempts: c.Count, fails: c.Count, uptimePct: c.Pct, forecast: MaybeDate }),
    ),
    done: List(
      obj({
        ...rel, ...actors, workType: c.WorkType, domain: c.Domain,
        actStart: Nullable(c.Timestamp), actEnd: c.Timestamp, estHours: c.Hours, actualHours: c.Hours,
        attempts: c.Count, slipDays: Nullable(N), verification: lastVerification, checklist: checklistCount,
        outputs: obj({ delivered: c.Count, names: List(Str) }), doneCond: Str,
      }),
    ),
    active: List(
      obj({
        ...rel, ...actors, workType: c.WorkType, domain: c.Domain, status: c.TaskStatus, progressPct: c.Pct,
        actStart: Nullable(c.Timestamp), end: MaybeDate, lo: MaybeDate, hi: MaybeDate, slipDays: Nullable(N),
        remainHours: Nullable(c.Hours),
        lastAttempt: Nullable(
          obj({ attemptKey: Str, kind: c.AttemptKind, agent: c.Agent, grade, status: AttemptStatus, summary: Str }),
        ),
        verification: lastVerification, checklist: checklistCount, gate: gateCount,
        blockingDefects: c.Count, blockers, next: Str,
      }),
    ),
    failures: List(
      obj({
        verificationId: c.Id, taskKey: c.TaskKey, title: Str, agent: c.Agent, at: c.Timestamp, cmd: Str, expected: Str,
        actual: Str, defects: List(Str), evidence: List(Str),
        messages: List(obj({ msgKey: Str, delivery: Str })),
        reworks: List(obj({ attemptKey: Str, status: AttemptStatus })),
      }),
    ),
    attempts: List(
      obj({
        attemptKey: Str, taskKey: c.TaskKey, kind: c.AttemptKind, agent: c.Agent, grade, startedAt: c.Timestamp,
        endedAt: Nullable(c.Timestamp), status: AttemptStatus, summary: Str, adjust: Nullable(GradeAdjust),
        files: c.Count, tokens: c.Count,
      }),
    ),
    replans: List(
      obj({ replanId: Str, at: c.Timestamp, trigger: Str, before: MaybeDate, after: c.DateOnly, lo: c.DateOnly, hi: c.DateOnly, moved }),
    ),
    gaps: List(obj({ from: c.Timestamp, to: Nullable(c.Timestamp), minutes: c.Count, reason: EndReason })),
    messages: List(
      obj({
        at: c.Timestamp, taskKey: c.TaskKey, dir: AnyOf('out', 'in'), agent: Nullable(c.Agent), type: Str,
        delivery: MaybeStr, pendingNext: Type.Boolean(), firstLine: Str,
      }),
    ),
    next: List(
      obj({
        ...rel, ...actors, status: c.TaskStatus, start: c.DateOnly, end: c.DateOnly, estHours: c.Hours, grade, blockers,
        conflictGroup: MaybeStr,
      }),
    ),
    all: List(
      obj({
        ...rel, ...actors, status: c.TaskStatus, progressPct: c.Pct, checklist: ratio, verifState: c.VerifState,
        end: MaybeDate, slipDays: Nullable(N), blocked: Type.Boolean(),
      }),
    ),
    /**
     * 어느 시점 기준인가(owner 2026-11-27 아이템 13: 기간 말 시점 재구성).
     * - asOf: 이 시각 직전까지의 기록과 그 시점 상태로 만들었다(기간 끝과 생성 시각 중 이른 쪽).
     * - stateFrom: 상태를 되살릴 수 있는 가장 이른 시각(상태 기록 시작). null이면 처음부터 기록이 있다.
     * - missing: 'state'면 그 시점 상태를 되살릴 수 없어 상태 칸(분포·진행 중·예정·전체 표 등)을 비웠다. 화면은 「기록 없음」으로 보인다.
     * 이 필드가 생기기 전에 만든 보고서에는 없다(생성 시각 기준).
     * - currentSettings: 그 시점 값을 알 수 없어 **지금 값**으로 계산한 설정 묶음(일정 정책·작업 불가일·heartbeat·동시 실행 한도).
     *   비어 있으면 모든 설정을 그 시점 값으로 썼다. 화면은 「설정은 현재 값」으로 표시한다.
     */
    basis: c.Opt(obj({
      asOf: c.Timestamp, stateFrom: Nullable(c.Timestamp), missing: List(AnyOf('state')),
      currentSettings: c.Opt(List(AnyOf('schedule', 'blackouts', 'heartbeat', 'concurrency'))),
      // 경계 불확실 건수: 실제 커밋 시각을 몰라 T 전에 확정됐는지 알 수 없어 넣지 않은 이력 행 수(재리뷰 4). 0이면 없다.
      uncertain: c.Opt(c.Count),
    })),
  },
  { title: 'ReportSnapshot' },
);

/** P CI_PIPE L3525. 원문은 main 커밋의 것이며 해석하지 못하면 stages가 null이다. */
export const Pipeline = Type.Object(
  {
    serviceConfig:Opt(CiServiceConfig),
    path: AnyOf('.agentwbs/pipeline.yaml'),
    commit: Nullable(c.Sha),
    status: AnyOf('ok', 'error', 'missing'),
    error: MaybeStr,
    raw: MaybeStr,
    stages: Nullable(List(obj({ stage: c.CiStage, when: Str, gate: Str, steps: List(Str) }))),
    /**
     * 명령이 아직 정해지지 않은 단계(`단계:이름`, 예: task:install). 비어 있지 않으면 첫 커밋이 만든 기본 틀(또는 일부만 채운 정의)이다.
     * 이 단계들은 실행하지 않고 「검사 정의가 아직 없음」으로 실패한다. 예전 관측에는 없다.
     */
    pending: Opt(List(Str)),
  },
  { title: 'Pipeline' },
);

/** P DS_MOCK L3559 */
const fileStatus = AnyOf('ok', 'draft', 'error');
export const designOverview = {
  components: List(obj({ id: c.Id, layer: Str, name: Str, tech: Str, note: Str, decisionId: Nullable(c.Id) })),
  links: List(obj({ from: c.Id, to: c.Id, via: Str, contractPath: MaybeStr })),
  files: List(
    obj({ path: Str, kind: Str, format: Str, status: fileStatus, commit: Nullable(c.Sha), itemCount: c.Count, error: MaybeStr, raw: Opt(MaybeStr), sourceCommit: Opt(Nullable(c.Sha)) }),
  ),
  versions: List(obj({ v: c.PositiveInt4, at: c.Timestamp, by: Str, note: Str, breaking: Type.Boolean() })),
};
/** 해석기가 없는 형식은 raw만 있고 content가 null이다(G L430, Q-14). */
export const DesignSource = Type.Object(
  { path: Str, format: Str, commit: Nullable(c.Sha), status: fileStatus, raw: MaybeStr },
  { title: 'DesignSource' },
);
export const IfaceContent = Nullable(
  Type.Union([
    obj({
      type: AnyOf('REST'), auth: Str, request: Str, response: Str, validation: List(Str),
      errors: List(obj({ code: Str, http: Str, cond: Str })), tables: List(Str),
    }),
    obj({
      type: AnyOf('message'), auth: Str, messages: List(obj({ name: Str, direction: Str, schema: Str })), rules: List(Str),
      decisionKeys: Opt(List(Type.String({ pattern: '^TD-[0-9]{2,}$' }), { maxItems: 256 })),
      topic: Nullable(
        obj({ key: Str, partitions: Str, retention: Str, delivery: Str, dlq: Str, compat: Str, consumers: List(Str) }),
      ),
    }),
  ]),
);
export const DataContent = Nullable(
  Type.Union([
    obj({
      type: AnyOf('postgres'),
      columns: List(
        obj({
          name: Str, type: Str, nullable: Type.Boolean(), pk: Type.Boolean(), unique: Type.Boolean(), fk: MaybeStr,
          default: MaybeStr, desc: Str,
        }),
      ),
      constraints: List(Str),
      indexes: List(obj({ name: Str, columns: Str, kind: Str })),
      usedBy: List(Str),
    }),
    obj({ type: AnyOf('neo4j-label'), props: Str, note: Str, constraints: List(Str) }),
    obj({ type: AnyOf('neo4j-relation'), from: Str, to: Str, props: Str }),
    obj({
      type: AnyOf('questdb'), timestamp: Str, partition: Str, retention: Str, dedup: Str, symbols: Str, columns: Str,
      ingest: Str, aggregation: Str,
    }),
    obj({ type: AnyOf('redis'), use: Str, value: Str, ttl: Str, invalidation: Str, persistence: Str }),
  ]),
);
