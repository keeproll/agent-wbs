import type { InputChangeReporter } from '../git/inputs.ts';
import type { GitRepository } from '../git/repository.ts';
import type { MainBasis } from './integration/check.ts';
import { parsePipeline, undefinedSteps } from './pipeline.ts';

/** 화면의 「파이프라인 정의」 단계 설명(원본 P L3526 문구). 예전에는 단계 코드(task 등)를 그대로 보내 화면에 코드값이 보였다. */
const STAGE_TEXT = {
  task: { when: 'Agent 작업 종료 직후 · Task worktree · 무거운 작업 상한 적용', gate: '통과해야 검증 Agent에게 넘어감' },
  int: { when: '검증 PASS 후 병합 대기열 · 한 번에 하나', gate: '통과해야 GitHub PR 병합 (main 보호 규칙)' },
  night: { when: '매일 02:00 · main', gate: '실패 시 대시보드 알림 · 원인 Task 추적' },
  deploy: { when: '팀장 요청 또는 Phase 완료', gate: 'Web Service 정상 기동 + 브라우저 접속' },
} as const;

/**
 * 고정한 main의 파이프라인 정의를 입력 관측 API(reportInputChanges)로 보고한다. ①·②가 같은 함수를 쓴다.
 * 왜: 서버는 보고받은 main 정의(pipelineSha)로만 ①·② 결과를 받는다. 관측하지 않은 정의의 결과는 근거가 아니다.
 * 서버가 이 head를 받아들이지 않았으면(이력 재작성 등) 예외다. 받아들였다고 추측하지 않는다.
 */
export async function observeMainPipeline(inputs: InputChangeReporter, repo: Pick<GitRepository, 'inputObservation'>, basis: MainBasis): Promise<void> {
  const pipeline = parsePipeline(basis.source);
  const result = await inputs.report({ fetch: async () => basis.baseSha, inputObservation: async (base, head) => ({
    ...await repo.inputObservation(base, head), pipelineObservation: { baseSha: basis.baseSha, pipelineSha: basis.pipelineSha,
      definition: { path: '.agentwbs/pipeline.yaml', commit: basis.baseSha, status: 'ok', error: null, raw: basis.source,
        stages: Object.entries(pipeline.stages).map(([stage, steps]) => ({ stage: stage as 'task' | 'int' | 'night' | 'deploy',
          when: STAGE_TEXT[stage as keyof typeof STAGE_TEXT].when, gate: STAGE_TEXT[stage as keyof typeof STAGE_TEXT].gate, steps: steps.map(s => s.name) })),
        pending: undefinedSteps(pipeline) } },
  }) });
  if (!('head' in result) || result.head !== basis.baseSha || result.historyRewritten) throw new Error('main 파이프라인 관측을 서버가 수용하지 않았습니다.');
}
