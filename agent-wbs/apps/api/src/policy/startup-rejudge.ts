import type { Pool } from '@awbs/db';
import { inEpoch } from '../platform/transaction.ts';
import { rejudgeDisallowed } from './service.ts';

/**
 * 서버 기동 때 한 번: 허용 해제된 모델을 쓰는데 재판단을 맡기지 않은 등급을 모아 Planning 재판단(model_disallowed) job 하나로 맡긴다
 * (2026-12-03 reverify-stuck, 운영 QA 등급 104건 복구 경로).
 * - 같은 등급에는 한 번만 맡기므로 다시 기동해도 job을 또 만들지 않는다(policy/service.ts rejudgeDisallowed).
 * - 초기화 정리 중이면 하지 않는다(epoch 잠금이 막는다). 실패해도 서버 기동은 막지 않고 로그만 남긴다(main.ts).
 * - 유료 호출은 Runner가 그 job을 받을 때 생긴다: 추정 2회(두 Agent) + 대상 Task마다 등급 판단 1회.
 * - 대상 Task가 AUTO_REJUDGE_MAX_TASKS보다 많으면 job을 만들지 않고 팀장 경고로 보류한다(Codex 재리뷰). main.ts는 이 점검을 listen 전에 부른다.
 */
export async function startupRejudge(pool: Pool): Promise<{ jobId: string | null; targets: number; held?: number }> {
  const state = (await pool.query<{ epoch: number; cleanup_status: string }>('select epoch,cleanup_status from system_state where id=1')).rows[0];
  if (!state || state.cleanup_status !== 'none') return { jobId: null, targets: 0 };
  return inEpoch(pool, state.epoch, (client) => rejudgeDisallowed(client, { why: '서버 기동 점검 — 허용 해제된 모델을 쓰는 등급이 재판단되지 않은 채 남아 있음' }));
}
