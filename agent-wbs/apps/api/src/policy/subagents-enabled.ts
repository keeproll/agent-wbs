import type { PoolClient } from '@awbs/db';

/**
 * 전역 「하위 Agent 사용」(G§7.4-7, B-4). 기본값은 켜짐(policy/service.ts DEFAULT_WORKFLOW와 같다).
 * 끄면: Planning 초안 요청에 정의를 넘기지 않는다(project/jobs.ts), 새 Task 지정을 받지 않는다(초안·Task 판단),
 * Runner에는 지정 정의를 주지 않아 지정된 Task도 기본 Agent만으로 실행한다(runner/routes.ts·service.ts). 지정 기록은 지우지 않는다.
 * 왜 따로 두나: Planning·Runner·프로젝트 모듈이 함께 읽는데, 정책 서비스를 가져오면 서로 가져오는 고리가 생긴다.
 */
export async function subagentsEnabled(client: Pick<PoolClient, 'query'>): Promise<boolean> {
  const row = (await client.query<{ enabled: boolean | null }>("select (workflow->>'subagentsEnabled')::boolean as enabled from app_settings where singleton")).rows[0];
  return row?.enabled ?? true;
}
