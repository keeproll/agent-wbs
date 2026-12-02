import Type from 'typebox';
import * as c from '../common.ts';
import * as m from '../models.ts';
import { operation } from '../operation.ts';

const { Body, Opt, List, Text } = c;
const Job = c.JobContext;
const planning = { principal: 'runner' } as const;

const replanned = { 201: m.ReplanSummary, 202: m.ReplanSummary };

export const planningOperations = [
  operation({
    ...planning,
    id: 'submitEstimates',
    method: 'POST',
    path: '/api/planning/estimates',
    summary: 'Task별 추정 등록·재추정(완료 Task 거부)',
    body: Body({ ...Job, items: List(Body({ taskKey: c.TaskKey, ...m.Estimate }), { minItems: 1 }) }),
    responses: { 200: Type.Object({ replan: Opt(m.ReplanSummary) }) },
    // 완료 Task의 추정은 409 INVALID_TRANSITION이고 묶음 전체를 저장하지 않는다(M2-07 리뷰 F7, contracts §1.1 상태 오류).
    errors: ['TASK_NOT_FOUND', 'INVALID_TRANSITION'],
  }),
  operation({
    ...planning,
    id: 'requestReplan',
    method: 'POST',
    path: '/api/planning/replans',
    summary: '일정 재조정. 서버가 다시 계산하며 정책이 꺼져 있으면 202',
    body: Body({
      ...Job,
      trigger: Text,
      // 참고값. 서버 계산에 쓰지 않는다.
      capacity: Body({
        rate: Type.Number({ minimum: 0, maximum: 1 }),
        concurrency: c.Count,
        subRatio: Type.Number({ minimum: 0 }),
      }),
    }),
    responses: replanned,
    errors: ['SCHEDULE_CYCLE'],
  }),
  operation({
    ...planning,
    id: 'submitDraft',
    method: 'POST',
    path: '/api/planning/bootstrap/:jobId/draft',
    summary: '초기 WBS 초안 등록(승인 전 WBS 미반영). 현재 실행 job만 받는다',
    body: Body({
      fence: c.Fence,
      ...m.WbsDraft,
      /**
       * 초안을 쓸 때 Runner가 main에서 읽은 검사 정의(.agentwbs/pipeline.yaml) 상태. skeleton이면 명령이 아직 정해지지 않은 기본 틀이다.
       * skeleton이면 서버는 WBS 맨 앞 「빌드·검사 정의」 Task(산출물 .agentwbs/pipeline.yaml, 다른 Task 모두의 선행)를 요구한다.
       */
      pipeline: c.AnyOf('skeleton', 'defined'),
      /** 두 Agent의 결론이 달라 judgedRules에 넣지 않은 판단(어느 Agent가 어떤 결론인지). 서버는 기록이 없는 항목에만 붙여 보여 준다. */
      disagreements: c.Opt(c.List(m.DraftDisagreement)),
    }),
    responses: { 201: Type.Object({ revision: Type.Integer({ minimum: 1 }) }) },
    errors: ['INVALID_TRANSITION', 'EXTERNAL_WRITE_BLOCKED', 'VERSION_CONFLICT'],
  }),
  operation({
    ...planning,
    id: 'submitRejudge',
    method: 'POST',
    path: '/api/planning/bootstrap/:jobId/rejudge',
    summary: '「의견 다른 항목만 다시 판단」 결과. 합의한 판단은 judgements, 다시 갈린 항목은 disagreements. 서버가 같은 초안 내용의 새 revision으로 저장',
    body: Body({
      fence: c.Fence,
      /** 다시 판단한 초안 revision(job payload의 rejudge.revision) */
      revision: c.PositiveInt4,
      /** 합의한 판단. 대상 Task마다 하나, 물은 규칙만 */
      judgements: List(Body({ target: Text, judgedRules: m.NewJudgedRules })),
      disagreements: List(m.DraftDisagreement),
    }),
    responses: { 201: Type.Object({ revision: Type.Integer({ minimum: 1 }) }) },
    errors: ['INVALID_TRANSITION', 'EXTERNAL_WRITE_BLOCKED', 'VERSION_CONFLICT'],
  }),
  operation({
    ...planning,
    id: 'submitRevise',
    method: 'POST',
    path: '/api/planning/bootstrap/:jobId/revise',
    summary: '「부분 수정」 결과(2026-12-02 owner 결정). 바뀐 Task·새 Task(합의 추정·판단 포함)와 고친 뒤 관계 전체. 서버가 수정 범위를 검사하고 새 초안 revision으로 저장',
    body: Body({
      fence: c.Fence,
      /** 고친 초안 revision(job payload의 revise.revision) */
      revision: c.PositiveInt4,
      /** 내용이 바뀐 Task와 새 Task만. 바뀌지 않은 Task는 보내지 않는다(서버가 기존 추정·판단을 그대로 둔다). */
      tasks: List(m.DraftTask),
      /** 고친 뒤의 선행 관계 전체 */
      deps: List(m.DraftDep),
      /** 내용은 그대로이고 선행·후행 관계만 바뀐 Task의 새 판단 */
      judgements: List(Body({ target: Text, judgedRules: m.NewJudgedRules })),
      disagreements: List(m.DraftDisagreement),
    }),
    responses: { 201: Type.Object({ revision: Type.Integer({ minimum: 1 }) }) },
    errors: ['INVALID_TRANSITION', 'EXTERNAL_WRITE_BLOCKED', 'VERSION_CONFLICT'],
  }),
  operation({
    ...planning,
    id: 'submitTechProposals',
    method: 'POST',
    path: '/api/planning/bootstrap/:jobId/tech',
    summary: '기술 결정 제안(근거·대안)과 조건부 선호별 조건 충족 판단. 등록한 조건부 제약마다 판단이 정확히 하나 필요',
    body: Body({ fence: c.Fence, decisions: List(Body(m.TechProposal)), conditionJudgements: Opt(List(Body(m.ConditionJudgement))) }),
    responses: { 201: null },
    errors: ['INVALID_TRANSITION', 'EXTERNAL_WRITE_BLOCKED'],
  }),
  operation({
    ...planning,
    id: 'createPlanningSession',
    method: 'POST',
    path: '/api/planning/sessions',
    summary: 'Planning 세션 생성',
    body: Body({ ...Job, title: Text, scope: Text }),
    responses: { 201: Type.Object({ id: c.Id }) },
  }),
  operation({
    ...planning,
    id: 'submitPlanningAnalysis',
    method: 'POST',
    path: '/api/planning/sessions/:id/analyses',
    summary: 'Agent별 독립 분석',
    body: Body({ ...Job, agent: c.Agent, summary: Text, items: List(Text) }),
    responses: { 201: null },
  }),
  operation({
    ...planning,
    id: 'submitPlanningReviews',
    method: 'POST',
    path: '/api/planning/sessions/:id/reviews',
    summary: '교차 검토(일치·이견·조정)',
    body: Body({
      ...Job,
      reviews: List(
        Body({
          topic: Text,
          // 원본 P plannings.review의 agree/diff. 한글 저장값은 서버가 조회 때만 변환한다.
          kind: c.AnyOf('agree', 'diff', '일치', '이견'),
          codex: Type.String(),
          claude: Type.String(),
          ops: Opt(List(m.PlanningProposalOp)),
          codexOps: Opt(List(m.PlanningProposalOp)),
          claudeOps: Opt(List(m.PlanningProposalOp)),
          memo: Opt(Type.String()),
        }),
        { minItems: 1 },
      ),
    }),
    inputRules: ['uniqueDesignKind'],
    responses: { 201: null },
  }),
  operation({
    ...planning,
    id: 'submitPlanningProposal',
    method: 'POST',
    path: '/api/planning/proposals',
    summary: 'Change Proposal 제출(정책에 따라 자동 반영/보류/검토)',
    body: m.proposalBody(
      {
        ...Job,
        // 분할 CP의 AC 의미·계층 순서·테스트 포함 판단(D-34)
        splitJudgements: Opt(m.NewSplitJudgements),
        // 내용이 바뀌는 기존 Task의 변경 후 판단(D-33). 새 Task는 add의 t.judgedRules에 쓴다.
        taskJudgements: Opt(List(Body({ taskKey: c.TaskKey, judgedRules: m.NewJudgedRules }))),
      },
      m.PlanningProposalOp,
      m.PlanningSplitProposalOp,
    ),
    inputRules: ['uniqueDesignKind'],
    responses: { 201: Type.Object({ id: c.Id, cpKey: Type.String(), status: m.ProposalStatus }) },
    errors: ['INVALID_TRANSITION', 'VERSION_CONFLICT'],
  }),
  operation({
    ...planning,
    id: 'submitProposalJudgements',
    method: 'POST',
    path: '/api/planning/proposals/:id/judgements',
    summary: '저장된 CP(팀장 작성 포함)의 판단 기록. 작업 payload의 hash와 다르면 VERSION_CONFLICT',
    body: Body({
      ...Job,
      judgements: List(Body({ target: m.ProposalTarget, judgedRules: m.JudgedRules })),
      splitJudgements: Opt(m.SplitJudgements),
    }),
    responses: { 204: null },
    errors: ['VERSION_CONFLICT', 'INVALID_TRANSITION'],
  }),
  operation({
    ...planning,
    id: 'submitTaskPlan',
    method: 'POST',
    path: '/api/planning/tasks/:taskKey/plan',
    summary: '등급·하위 Agent·충돌 묶음·분할 판단과 근거. subjectHash 불일치는 VERSION_CONFLICT',
    errors: ['VERSION_CONFLICT'],
    body: Body({
      ...Job,
      grades: m.roleGrades,
      subagents: m.roleSubagents,
      conflictGroup: c.Nullable(Body({ name: Text, reason: Text })),
      judgedRules: Opt(m.JudgedRules),
    }),
    responses: { 204: null },
  }),
];
