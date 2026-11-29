import type { PoolClient } from '@awbs/db';

/**
 * 전역 「하위 Agent 사용」 기본값(저장값이 없을 때). 꺼짐이다 — 정책 서비스·Runner 저장소·Planning이 모두 이 값을 쓴다.
 * 왜 한곳에: 기본값이 갈라지면 화면은 「사용 안 함」인데 Planning은 켬으로 읽는 일이 생긴다(FIX-S 리뷰 1).
 */
export const DEFAULT_SUBAGENTS_ENABLED = false;

/**
 * Runner가 하위 Agent를 막고 있는지(agent-runner `src/cli/args.ts` SUBAGENT_BLOCK_REASON).
 * 지금 Runner는 CLI의 정의·모델·Effort 강제 경계가 검증되기 전까지 owner가 켜도 하위 Agent 도구를 항상 막는다(유효 상한 0, 생성이 관측되면 실행 중단).
 * Runner가 막는 동안 Planning이 Task에 하위 Agent를 지정하면 쓰이지 않거나 실행이 중단되므로 서버는 지정하지 않는다.
 * Runner가 경계를 검증해 차단을 풀 때 이 값도 함께 바꾼다(시험 subagents-gate.test.ts가 두 값을 대조한다).
 */
export const RUNNER_BLOCKS_SUBAGENTS = true;

/**
 * 전역 「하위 Agent 사용」(G§7.4-7, B-4). 끄면 Runner에는 지정 정의를 주지 않아 지정된 Task도 기본 Agent만으로 실행한다(runner/routes.ts·service.ts).
 * 지정 기록은 지우지 않는다.
 */
export async function subagentsEnabled(client: Pick<PoolClient, 'query'>): Promise<boolean> {
  const row = (await client.query<{ enabled: boolean | null }>("select (workflow->>'subagentsEnabled')::boolean as enabled from app_settings where singleton")).rows[0];
  return row?.enabled ?? DEFAULT_SUBAGENTS_ENABLED;
}

/**
 * Planning이 Task에 하위 Agent를 지정해도 되는지: 전역 사용이 켜져 있고 Runner가 막고 있지 않을 때만.
 * 아니면 초안 요청에 정의를 넘기지 않고(project/jobs.ts), 초안 지정은 거부하며(project/service.ts), Task 판단의 지정은 바꾸지 않는다(planning/split.ts).
 */
export async function subagentDesignationAllowed(client: Pick<PoolClient, 'query'>): Promise<boolean> {
  return !RUNNER_BLOCKS_SUBAGENTS && await subagentsEnabled(client);
}
