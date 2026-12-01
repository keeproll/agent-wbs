/**
 * 구독 사용량 소진 대기 문장(2026-12-01 owner: 「사용량 소진 — <Agent> 갱신 대기(예상 <시각>)」).
 * 서버(runner/usage.ts)가 정한 기다림만 받아 문장으로 바꾼다. 코드값은 쓰지 않는다.
 * - 갱신 시각을 알면(Claude가 알려 줌) 그 시각 + 5초 뒤 Runner가 자동으로 이어 한다.
 * - 모르면(Codex는 한도 오류로만 안다) 다시 실행해 볼 시각을 보인다. 그때 아직 소진이면 다시 기다린다.
 */
import { formatDateTime } from './format.ts';

export interface UsageWaitView { agent: string; resetAt: string | null; recheckAt: string | null }

export function usageWaitLine(w: UsageWaitView): string {
  if (w.resetAt) return `사용량 소진 — ${w.agent} 갱신 대기(예상 ${formatDateTime(w.resetAt)})`;
  return `사용량 소진 — ${w.agent} 갱신 시각 모름(${w.recheckAt ? `${formatDateTime(w.recheckAt)}에 ` : '잠시 뒤 '}다시 확인)`;
}
