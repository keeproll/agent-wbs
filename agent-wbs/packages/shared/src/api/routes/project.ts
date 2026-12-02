import Type from 'typebox';
import * as c from '../common.ts';
import * as m from '../models.ts';
import { operation } from '../operation.ts';

const { AnyOf, Body, Nullable, Opt, List, Text, Page, PageQuery } = c;
const lead = { principal: 'lead' } as const;
const byBody = { ...lead, version: 'body' } as const;
const noVersion = { ...lead, version: 'none' } as const;
const V = c.Version;
const jobCreated = { 202: Type.Object({ jobId: c.Id }) };
const Revision = c.PositiveInt4;

const project = [
  operation({
    ...noVersion,
    id: 'createRepoCheck',
    method: 'POST',
    path: '/api/project/repo-checks',
    summary: '저장소 접근 확인 요청(형식 검사 먼저)',
    body: Body({ url: c.RepoUrl }),
    responses: { 202: Type.Object({ id: c.Id }) },
  }),
  operation({
    ...lead,
    id: 'getRepoCheck',
    method: 'GET',
    path: '/api/project/repo-checks/:id',
    summary: '저장소 접근 확인 결과',
    responses: {
      200: Type.Object({
        id: c.Id,
        url: Type.String(),
        // repo_checks.status의 값 목록은 원본·계획에 없다
        status: Type.String(),
        private: Nullable(Type.Boolean()),
        commit: Nullable(c.Sha),
        structure: Nullable(m.RepoStructure),
        error: Nullable(Type.String()),
      }),
    },
  }),
  operation({
    ...noVersion,
    id: 'createProject',
    method: 'POST',
    path: '/api/project',
    summary: '프로젝트 등록 → 초기 분석 작업 생성(성공한 저장소 확인이 없으면 INVALID_TRANSITION)',
    body: Body({
      name: Text,
      url: c.RepoUrl,
      targetDate: Opt(c.DateOnly),
      constraints: List(
        Type.Union([
          Body({ name: Text, level: AnyOf('must', 'ban') }),
          Body({ name: Text, level: AnyOf('cond'), condition: Text }),
        ]),
      ),
      instruction: Type.String(),
      repoCheckId: c.Id,
    }),
    responses: { 201: Type.Object({ project: Type.Object({ id: c.Id, name: Type.String() }), jobId: c.Id }) },
    errors: ['PROJECT_EXISTS', 'CLEANUP_PENDING', 'INVALID_TRANSITION', 'NOT_FOUND'],
  }),
  operation({
    ...lead,
    id: 'getProject',
    method: 'GET',
    path: '/api/project',
    summary: '등록·입력·bootstrap·변경 감지',
    responses: { 200: m.ProjectState },
  }),
  // UAT-PROJECT-10, P6487–6492, G122·1016: 이름·설명·날짜만 편집한다. 상태는 기존 전이 규칙을 따른다.
  operation({
    ...byBody,
    id: 'updateProject',
    method: 'PATCH',
    path: '/api/project',
    summary: '프로젝트 정보 편집. 날짜 변경은 일정 재계산과 정책에 따른 기준 추가를 같은 트랜잭션에 기록',
    body: Body({ ...V, name: Text, description: Type.String(), startDate: c.DateOnly, targetDate: Nullable(c.DateOnly) }),
    responses: { 200: m.ProjectState },
    errors: ['INVALID_TRANSITION', 'SCHEDULE_CYCLE'],
  }),
  // P4645–4651, UAT-PROJECT-09b: 요청 접수와 실제 main 관측 완료를 구분한다.
  operation({
    ...byBody,
    id: 'checkInputs',
    method: 'POST',
    path: '/api/project/inputs/check',
    summary: '지금 입력 확인 요청. Runner 정책의 inputCheckRequest 증가. 확인 시각은 실제 관측 보고를 받았을 때 갱신',
    body: Body({ ...V }),
    responses: { 202: Type.Object({ inputCheckRequest: c.Count }) },
    errors: ['INVALID_TRANSITION'],
  }),
  operation({
    ...lead,
    version: 'revision',
    id: 'approveBootstrap',
    method: 'POST',
    path: '/api/project/bootstrap/approve',
    summary: '초기 WBS 승인 → WBS + 기준 v1(한 트랜잭션)',
    body: Body({ revision: Revision }),
    responses: { 200: Type.Object({ baselineVersion: Type.Literal(1), taskCount: c.Count }) },
    errors: ['INVALID_TRANSITION', 'SPLIT_JUDGEMENT_REQUIRED'],
  }),
  operation({
    ...lead,
    version: 'revision',
    id: 'rerunBootstrap',
    method: 'POST',
    path: '/api/project/bootstrap/rerun',
    summary: '재분석 요청(확정된 기술 결정 유지)',
    body: Body({ revision: Revision, instruction: Text }),
    responses: jobCreated,
    errors: ['INVALID_TRANSITION'],
  }),
  // 2026-12-02 owner 결정: 초안 내용은 그대로 두고 두 Agent 의견이 갈린 (Task, 규칙)만 다시 묻는다. 유료 호출은 보통 2번(답 형식이 틀리면 Agent마다 최대 1번 더).
  operation({
    ...lead,
    version: 'revision',
    id: 'rejudgeBootstrap',
    method: 'POST',
    path: '/api/project/bootstrap/rejudge',
    summary: '초안의 의견 다른 분할 판단만 다시 판단(초안 내용 유지, 결과는 새 초안 revision). 의견 다름이 없으면 INVALID_TRANSITION',
    body: Body({ revision: Revision }),
    responses: jobCreated,
    errors: ['INVALID_TRANSITION'],
  }),
  // 2026-12-02 owner 결정(설계 가이드 밖): 승인 전 초안에서 고른 Task(와 직접 연결된 Task)만 Planning이 고치고, 바뀐 Task만 추정·판단을 다시 받는다.
  operation({
    ...lead,
    version: 'revision',
    id: 'reviseBootstrap',
    method: 'POST',
    path: '/api/project/bootstrap/revise',
    summary: '초안 부분 수정(고른 Task와 수정 지시). 결과는 새 초안 revision. 초안에 없는 Task면 VALIDATION_FAILED',
    body: Body({
      revision: Revision,
      targets: List(Text, { minItems: 1, maxItems: 20, uniqueItems: true }),
      instruction: Type.String({ minLength: 1, maxLength: 2000, pattern: '\\S' }),
    }),
    responses: jobCreated,
    errors: ['INVALID_TRANSITION'],
  }),
  // 2026-12-02 owner 결정(설계 가이드 밖 규칙): 다시 판단해도 갈린 항목만 팀장이 충족·불충족과 사유로 정한다.
  operation({
    ...lead,
    version: 'revision',
    id: 'decideBootstrapJudgement',
    method: 'POST',
    path: '/api/project/bootstrap/lead-decision',
    summary: '다시 판단해도 갈린 분할 판단의 팀장 결정(사유 필수). 다시 판단하지 않은 항목은 INVALID_TRANSITION. 결과는 새 초안 revision',
    body: Body({
      revision: Revision,
      target: Text,
      rule: AnyOf('revert', 'contract', 'refactor'),
      result: AnyOf('met', 'not_met'),
      reason: Type.String({ minLength: 1, maxLength: 300, pattern: '\\S' }),
    }),
    responses: { 200: Type.Object({ revision: Revision }) },
    errors: ['INVALID_TRANSITION'],
  }),
  operation({
    ...lead,
    version: 'revision',
    id: 'retryBootstrap',
    method: 'POST',
    path: '/api/project/bootstrap/retry',
    summary: '실패 단계부터 다시 시도. 초안이 있으면 revision, 없으면 분석 회차(runNo)를 비교',
    body: Type.Union([Body({ revision: Revision }), Body({ revision: Type.Null(), runNo: Revision })]),
    responses: jobCreated,
    errors: ['INVALID_TRANSITION', 'CLEANUP_PENDING'],
  }),
  operation({
    ...lead,
    version: 'list',
    id: 'confirmTech',
    method: 'POST',
    path: '/api/projects/:projectId/boot/tech/confirm',
    summary: '기술 결정 확정(미결정이 있으면 409). 반려에는 팀장 대안(선택)을 붙일 수 있다',
    body: Body({
      decisions: List(Body({ id: c.Id, choice: AnyOf('approve', 'reject'), updatedAt: c.Timestamp, alternative: Opt(m.LeadAlternative) })),
    }),
    responses: { 200: Type.Object({ decisions: List(m.Decision) }) },
    errors: ['DECISIONS_PENDING', 'INVALID_TRANSITION'],
  }),
  operation({
    ...byBody,
    id: 'setTechAlternative',
    method: 'POST',
    path: '/api/projects/:projectId/boot/tech/:id/alternative',
    summary: '반려한 기술 결정의 팀장 대안 적기·고치기(빈 글이면 지움). 초기 분석이 돌지 않을 때만. 바꾸면 지금 초안은 재분석 전까지 승인할 수 없다',
    body: Body({ ...V, alternative: Type.String({ maxLength: 300 }) }),
    responses: { 200: m.Decision },
    errors: ['INVALID_TRANSITION', 'NOT_FOUND'],
  }),
  operation({
    ...byBody,
    id: 'analyzeInputs',
    method: 'POST',
    path: '/api/project/inputs',
    summary: '「이 버전으로 분석」. commits는 팀장이 확인한 대기 커밋 목록, commit은 조회의 inputHead(입력 사슬 끝)',
    body: Body({
      ...V,
      commit: c.Sha,
      commits: List(c.Sha, { minItems: 1, uniqueItems: true }),
      instr: Opt(Type.String()),
    }),
    responses: jobCreated,
    errors: ['INPUT_UNCHANGED', 'CLEANUP_PENDING', 'INVALID_TRANSITION'],
  }),
  operation({
    ...byBody,
    id: 'skipInputs',
    method: 'POST',
    path: '/api/project/inputs/skip',
    summary: '「분석 안 함」',
    body: Body({ ...V, commits: List(c.Sha, { minItems: 1, uniqueItems: true }) }),
    responses: { 204: null },
    errors: ['INVALID_TRANSITION'],
  }),
  operation({
    ...byBody,
    id: 'retryInputs',
    method: 'POST',
    path: '/api/project/inputs/retry',
    summary: '차이 분석 다시 시도(끝난 단계는 건너뜀). version은 실패한 입력 버전',
    body: Body({ ...V, version: Revision }),
    responses: jobCreated,
    errors: ['INVALID_TRANSITION', 'CLEANUP_PENDING'],
  }),
  operation({
    ...byBody,
    id: 'recheckInputs',
    method: 'POST',
    path: '/api/project/inputs/recheck',
    /*
     * 입력 이력 재작성 경고(alerts key=input_history_rewritten)의 「복구 확인·입력 확인 다시 시도」(조정자 결정 2026-11-26).
     * owner가 정상 merge·복원 커밋으로 마지막 입력 커밋을 새 main의 조상으로 되돌린 뒤 팀장이 누른다.
     * 서버는 Runner 정책의 inputRecheck를 1 올린다. Runner는 그 값이 바뀌면 조상 관계를 다시 관측해 보고한다.
     * 경고는 이 요청이 아니라 서버가 유효한 입력 보고를 받아들이는 트랜잭션에서 해소된다. 재작성 이력을 자동으로 받거나 옛 입력 버전을 지우지 않는다.
     * 열린 재작성 경고가 없으면 409 INVALID_TRANSITION.
     */
    summary: '입력 이력 재작성 복구 확인·입력 확인 다시 시도',
    body: Body({ ...V }),
    responses: { 202: Type.Object({ inputRecheck: c.Count }) },
    errors: ['INVALID_TRANSITION'],
  }),
  operation({
    ...lead,
    version: 'epoch',
    id: 'resetProject',
    method: 'POST',
    path: '/api/project/reset',
    summary: '초기화. epoch는 화면이 본 초기화 번호',
    body: Body({ confirmName: Text, keepSettings: Type.Boolean(), epoch: c.Epoch }),
    responses: { 200: Type.Object({ epoch: c.Epoch }) },
    errors: ['EPOCH_MISMATCH'],
  }),
  operation({
    ...lead,
    id: 'previewReset',
    method: 'GET',
    path: '/api/project/reset-preview',
    summary: '삭제 건수·Runner 정리 내용',
    responses: { 200: m.ResetPreview },
  }),
  operation({
    ...lead,
    id: 'exportProject',
    method: 'GET',
    path: '/api/project/export',
    summary: '내보내기 zip(데이터 JSON·보고서 PDF·Evidence. 비밀값·수신자 제외)',
    binary: 'application/zip',
    responseHeaders: ['Content-Disposition'],
    responses: { 200: null },
  }),
  operation({
    ...lead,
    id: 'listResets',
    method: 'GET',
    path: '/api/system/resets',
    summary: '초기화 기록',
    responses: {
      200: Type.Object({
        items: List(
          Type.Object({
            epoch: c.Epoch,
            at: c.Timestamp,
            actor: Type.String(),
            deletedTaskCount: c.Count,
            keepSettings: Type.Boolean(),
            runnerCleanupStatus: AnyOf('none', 'pending', 'running', 'done', 'failed'),
            cleanupWaitReason: Nullable(AnyOf('external_write_blocked', 'runner')),
            // Runner가 이 초기화의 정리를 보고한 횟수(실패 재시도 포함).
            cleanupAttempts: c.Count,
            // 정리 실패 갈래(Runner 결과 항목 이름에서 서버가 분류). 화면은 이 값만 문구 표로 보인다. 실패가 아니면 빈 목록.
            cleanupFailureKinds: List(AnyOf('external_write_blocked', 'github_auth', 'network', 'wbs_contact', 'process_running', 'repository_mismatch', 'github_setup', 'revert_push', 'local_files', 'invalid_command', 'unknown')),
            // 개발자용: Runner가 보고한 실패 항목 원문(비밀값 가림, 500자). 화면에 그리지 않는다. 실패가 아니면 null.
            cleanupFailure: Nullable(Type.String({ maxLength: 500 })),
            finishedAt: Nullable(c.Timestamp),
          }),
        ),
      }),
    },
  }),
];

const reportSummary = {
  id: c.Id,
  // 표시 번호(P mkReport L3880: RPT-D-261027 · RPT-W-261026 · RPT-C-001). 화면 목록·PDF 파일 이름·메일 제목이 쓴다(M6-01 보강).
  reportKey: Type.String({ pattern: '^RPT-(D-[0-9]{6}|W-[0-9]{6}|C-[0-9]{3,})$' }),
  kind: AnyOf('daily', 'weekly', 'custom'),
  from: c.DateOnly,
  to: c.DateOnly,
  view: c.ReportView,
  generatedAt: c.Timestamp,
  dueAt: Nullable(c.Timestamp),
  reason: Nullable(Type.String()),
};
const reports = [
  operation({
    ...lead,
    id: 'listReports',
    method: 'GET',
    path: '/api/projects/:projectId/reports',
    summary: '보고서 목록(최신순)',
    query: Type.Object({ ...PageQuery, kind: Opt(reportSummary.kind) }),
    responses: { 200: Page(Type.Object(reportSummary)) },
  }),
  operation({
    ...noVersion,
    id: 'createReport',
    method: 'POST',
    path: '/api/projects/:projectId/reports',
    summary: '기간 지정 생성(from ≤ to ≤ 오늘, 최대 93일)',
    body: Body({ from: c.DateOnly, to: c.DateOnly, view: c.ReportView }),
    responses: { 201: Type.Object(reportSummary) },
  }),
  operation({
    ...lead,
    id: 'getReport',
    method: 'GET',
    path: '/api/reports/:reportId',
    summary: '스냅샷 + 「생성 이후 변경」 요약',
    responses: {
      200: Type.Object({
        ...reportSummary,
        snapshot: m.ReportSnapshot,
        // 「생성 이후 일정 재조정 N회 — 현재 완료 예상 X (보고서 기준 Y)」
        changesSince: Type.Object({
          replans: c.Count,
          currentEnd: Nullable(c.DateOnly),
          reportEnd: Nullable(c.DateOnly),
        }),
      }),
    },
  }),
  operation({
    ...lead,
    id: 'getReportPdf',
    method: 'GET',
    path: '/api/reports/:reportId/pdf',
    summary: 'PDF(서버 렌더링, 캐시)',
    query: Type.Object({ view: c.ReportView }),
    binary: 'application/pdf',
    responseHeaders: ['Content-Disposition'],
    responses: { 200: null },
    errors: ['PDF_FAILED'],
  }),
];

const ciPath = '/api/projects/:projectId/ci';
const FlakyTest = Type.Object({
  id: c.Id,
  testKey: Type.String(),
  lastFailedAt:Opt(Nullable(c.Timestamp)),
  rate: Type.String(),
  quarantined: Type.Boolean(),
  taskKey: Nullable(c.TaskKey),
  updatedAt: c.Timestamp,
});
// 같은 설정 한 벌의 다른 경로(`/api/settings/ci`). 저장 전에는 updatedAt이 null이다.
const settingVersion = { updatedAt: Nullable(c.Timestamp) };
const ciSettings = Type.Object({ ...m.CiSettings, ...m.CiObservedSettings, ...settingVersion });
const ci = [
  operation({
    ...lead,
    id: 'listCiRuns',
    method: 'GET',
    path: `${ciPath}/runs`,
    summary: '실행 기록',
    query: Type.Object({ ...PageQuery, stage: Opt(c.CiStage), taskKey: Opt(c.TaskKey) }),
    responses: { 200: Page(m.CiRun) },
  }),
  operation({
    ...lead,
    id: 'getCiRun',
    method: 'GET',
    path: `${ciPath}/runs/:id`,
    summary: '실행 상세',
    responses: { 200: m.CiRun },
  }),
  operation({
    ...lead,
    id: 'getMergeQueue',
    method: 'GET',
    path: `${ciPath}/queue`,
    summary: '병합 대기열',
    responses: { 200: Type.Object({ items: List(m.MergeQueueItem) }) },
  }),
  operation({
    ...noVersion,
    id: 'retryCiRun',
    method: 'POST',
    path: `${ciPath}/runs/:id/retry`,
    summary: '다시 실행',
    responses: jobCreated,
    errors: ['EXTERNAL_WRITE_BLOCKED'],
  }),
  operation({
    ...noVersion,
    id: 'requestDeployCheck',
    method: 'POST',
    path: `${ciPath}/deploy-check`,
    summary: '배포 확인 요청',
    responses: jobCreated,
    errors: ['EXTERNAL_WRITE_BLOCKED'],
  }),
  operation({
    ...lead,
    id: 'listFlakyTests',
    method: 'GET',
    path: `${ciPath}/flaky`,
    summary: '불안정 테스트',
    responses: { 200: Type.Object({ items: List(FlakyTest) }) },
  }),
  operation({
    ...byBody,
    id: 'updateFlakyTest',
    method: 'PATCH',
    path: `${ciPath}/flaky/:id`,
    summary: '격리·해제',
    body: Body({ ...V, quarantined: Type.Boolean() }),
    responses: { 200: FlakyTest },
  }),
  operation({
    ...lead,
    id: 'getPipeline',
    method: 'GET',
    path: `${ciPath}/pipeline`,
    summary: '파이프라인 정의 표시',
    responses: { 200: m.Pipeline },
  }),
  operation({
    ...lead,
    id: 'getCiSettings',
    method: 'GET',
    path: `${ciPath}/settings`,
    summary: 'CI 실행 설정',
    responses: { 200: ciSettings },
  }),
  operation({
    ...byBody,
    id: 'updateCiSettings',
    method: 'PATCH',
    path: `${ciPath}/settings`,
    summary: 'CI 실행 설정 변경',
    body: Type.Object(
      {
        ...settingVersion,
        nightAt: Opt(m.CiSettings.nightAt),
        retry: Opt(m.CiSettings.retry),
        deployUrl: Opt(m.CiSettings.deployUrl),
      },
      { additionalProperties: false, minProperties: 2 },
    ),
    responses: { 200: ciSettings },
  }),
];

const designPath = '/api/projects/:projectId/design';
const designQuery = { ref: Opt(Text) };
const designItem = { key: Type.String(), name: Type.String(), description: Opt(Nullable(Type.String())), taskKey: Nullable(c.TaskKey), status: Type.String() };
const design = [
  operation({
    ...lead,
    id: 'getDesign',
    method: 'GET',
    path: designPath,
    summary: '설계 버전·결정 수·승인 대기·불일치',
    query: Type.Object(designQuery),
    responses: {
      200: Type.Object({
        version: Nullable(c.Count),
        decisions: c.Count,
        pending: c.Count,
        drifts: c.Count,
        driftItems: Opt(List(m.Drift)),
        ...m.designOverview,
      }),
    },
  }),
  operation({
    ...lead,
    id: 'listDecisions',
    method: 'GET',
    path: `${designPath}/decisions`,
    summary: '기술 결정 목록',
    responses: { 200: Type.Object({ items: List(m.Decision) }) },
  }),
  operation({
    principal: 'runner',
    id: 'createDecision',
    method: 'POST',
    path: `${designPath}/decisions`,
    summary: '기술 결정 추가. agent는 팀장 승인 대기, free는 재량 기록',
    body: Type.Union([
      Body({ ...c.JobContext, authority: AnyOf('agent', 'free'), ...m.TechProposal }),
      Body({ ...c.JobContext, authority: AnyOf('agent', 'free'), ...m.TechProposal, itemKey: Text, driftId: c.Id }),
    ]),
    responses: { 201: m.Decision },
    errors: ['EXTERNAL_WRITE_BLOCKED'],
  }),
  ...(['approve', 'reject'] as const).map((action) =>
    operation({
      ...byBody,
      id: `${action}Decision`,
      method: 'POST',
      path: `/api/design/decisions/:id/${action}`,
      summary: `기술 결정 ${action === 'approve' ? '승인' : '반려'}`,
      body: Body({ ...V, comment: Opt(Type.String()) }),
      responses: { 200: m.Decision },
      errors: ['INVALID_TRANSITION'],
    }),
  ),
  operation({
    ...byBody,
    id: 'changeDecision',
    method: 'POST',
    path: '/api/design/decisions/:id/change',
    summary: '기술 결정 변경 제안',
    body: Type.Union([
      Body({ ...V, choice: Text, reason: Text }),
      Body({ ...V, choice: Text, reason: Text, itemKey: Text, driftId: c.Id }),
    ]),
    responses: { 200: m.Decision },
    errors: ['INVALID_TRANSITION'],
  }),
  operation({
    ...lead,
    id: 'listInterfaces',
    method: 'GET',
    path: `${designPath}/interfaces`,
    summary: '인터페이스 목록',
    query: Type.Object({ ...designQuery, kind: Opt(m.IfaceKind) }),
    responses: { 200: Type.Object({ items: List(Type.Object({ ...designItem, kind: m.IfaceKind })) }) },
  }),
  operation({
    ...lead,
    id: 'getInterface',
    method: 'GET',
    path: `${designPath}/interfaces/:key`,
    summary: '인터페이스 상세',
    query: Type.Object(designQuery),
    responses: { 200: Type.Object({ ...designItem, kind: m.IfaceKind, source: m.DesignSource, content: m.IfaceContent }) },
  }),
  operation({
    ...lead,
    id: 'listDataItems',
    method: 'GET',
    path: `${designPath}/data`,
    summary: '데이터 항목 목록',
    query: Type.Object({ ...designQuery, store: Opt(m.DesignStore) }),
    responses: { 200: Type.Object({ items: List(Type.Object({ ...designItem, store: m.DesignStore })) }) },
  }),
  operation({
    ...lead,
    id: 'getDataItem',
    method: 'GET',
    path: `${designPath}/data/:key`,
    summary: '데이터 항목 상세',
    query: Type.Object(designQuery),
    responses: { 200: Type.Object({ ...designItem, store: m.DesignStore, source: m.DesignSource, content: m.DataContent }) },
  }),
  operation({
    ...lead,
    id: 'getOwnership',
    method: 'GET',
    path: `${designPath}/ownership`,
    summary: '소유권·흐름',
    query: Type.Object(designQuery),
    responses: {
      200: Type.Object({
        items: List(
          Type.Object({
            data: Type.String(),
            source: Type.String(),
            copy: Type.String(),
            sync: Type.String(),
            lag: Type.String(),
          }),
        ),
      }),
    },
  }),
  operation({
    ...lead,
    id: 'listDesignRefs',
    method: 'GET',
    path: `${designPath}/refs`,
    summary: '설계 기준 목록(M6 통합). 설계 캐시가 있는 main·브랜치와 그 최신 커밋. 세대 접미사(-hN)가 붙은 브랜치도 고를 수 있게 한다',
    responses: { 200: Type.Object({ items: List(Type.Object({ ref: Type.String(), commit: Type.String(), at: c.Timestamp })) }) },
  }),
  operation({
    ...lead,
    id: 'listDrifts',
    method: 'GET',
    path: `${designPath}/drifts`,
    summary: '불일치',
    query: Type.Object(designQuery),
    responses: { 200: Type.Object({ items: List(m.Drift) }) },
  }),
  operation({
    ...byBody,
    id: 'resolveDrift',
    method: 'POST',
    path: `${designPath}/drifts/:id/resolve`,
    summary: '불일치 처리. contract는 Runner job의 결과 커밋 뒤 resolved',
    body: Body({ ...V, how: AnyOf('contract', 'code'), decisionId: Opt(c.Id) }),
    responses: { 200: m.Drift, 202: Type.Object({ jobId: c.Id }) },
    errors: ['EXTERNAL_WRITE_BLOCKED', 'INVALID_TRANSITION'],
  }),
];

export const projectOperations = [...project, ...reports, ...ci, ...design];
