import type { Agent } from '@awbs/shared';
import { iso, type Db } from '../project/db.ts';

/*
 * 구독 사용량 소진 대기(owner 2026-12-01: 「한도 없음」이어도 사용량을 다 쓰면 갱신까지 기다린다).
 *
 * 근거는 Runner가 보고한 최신 남은 사용량(agent_usage, POST /runner/usage) 하나다. 실행 등급 판정(resolveGrade)·
 * Planning 배정(claim)·초기 분석 진행 표시가 모두 이 규칙을 쓴다. 왜 한곳: 표시는 「곧 시작」인데 배정은 막으면 끝없이 기다린다.
 *
 * - 남은 사용량 0% 보고가 최신이면 그 Agent는 「소진」이다.
 * - 리셋 시각을 알면 그 시각 + 5초(시계 흔들림 여유)까지 기다린다. 그 뒤에는 보고를 만료로 보고 다시 실행해 본다.
 * - 리셋 시각을 모르면(Codex는 사용량을 알려 주지 않아 한도 오류로만 안다) 보고 시각 + 60분까지 기다린 뒤 다시 실행해 본다.
 *   왜 60분: Runner가 쓰는 `codex exec --json`에는 남은 사용량 조회가 없다(공식 App Server의 account/rateLimits/read는 있지만
 *   운영에 고정한 CLI·전용 계정에서 검증하지 않아 아직 쓰지 않는다). 그래서 지금은 다시 실행해 보는 것이 확인이고, 소진 중이면 CLI가 곧바로 한도 오류로 끝나
 *   토큰은 거의 쓰지 않지만 유료 호출 장부의 1회로 남는다. 5시간 창 기준 많아야 5번이다.
 *   다시 소진이면 Runner가 새 보고를 보내 기다림이 다시 시작된다.
 */
export const USAGE_RESET_MARGIN_SECONDS = 5;
export const USAGE_RECHECK_MINUTES = 60;

/** 기다림이 끝나는 시각(SQL). 0%가 아니면 null이다. 테이블 별칭 u의 remain_pct·reset_at·created_at을 쓴다. */
export const USAGE_UNTIL = `case when u.remain_pct<=0 then coalesce(u.reset_at+make_interval(secs=>${String(USAGE_RESET_MARGIN_SECONDS)}),u.created_at+make_interval(mins=>${String(USAGE_RECHECK_MINUTES)})) end`;

export interface UsageWait {
  agent: Agent;
  /** CLI가 알려 준 리셋 시각. 모르면 null */
  resetAt: string | null;
  /** 리셋 시각을 모를 때 다시 실행해 볼 시각. 알면 null */
  recheckAt: string | null;
}

/** 지금 사용량 소진으로 기다리는 Agent(이름순). */
export async function usageWaits(db: Db): Promise<UsageWait[]> {
  return (await db.query<UsageWait>(
    `select agent,${iso('reset_at')} "resetAt",case when reset_at is null then ${iso(`(created_at+make_interval(mins=>${String(USAGE_RECHECK_MINUTES)}))`)} end "recheckAt"
     from (select distinct on (agent) agent,remain_pct,reset_at,created_at from agent_usage order by agent,record_no desc) u
     where clock_timestamp() < ${USAGE_UNTIL}
     order by agent`)).rows;
}
