import type { Agent, Confidence } from './vocabulary.ts';

export interface IndependentEstimate {
  estHours: number; loHours: number; hiHours: number; confidence: Confidence; basis: string; tokensK?: number;
}
export type IndependentEstimates = Record<Agent, IndependentEstimate>;

/** API 스키마로 표현하지 못하는 순서도 검사한다. 원본을 정상 값으로 고쳐 쓰지 않는다. */
export function independentEstimateBounds(pair: IndependentEstimates | undefined): boolean {
  return !pair || [pair.Claude, pair.Codex].every(e => e.loHours > 0 && e.loHours <= e.estHours && e.estHours <= e.hiHours);
}

/** 규칙10(G§5.2-1)의 수치는 유지한다. 원본 없는 옛 추정의 원인은 추측하지 않는다. */
export function estimateUncertainty(estimate: { loHours: number; hiHours: number; confidence: string; independentEstimates?: IndependentEstimates | null }): 'none' | 'individual' | 'merge_only' | 'unknown' {
  const range = (e: { loHours: number; hiHours: number }) => e.hiHours / Math.max(0.1, e.loHours) > 2.5 && e.hiHours - e.loHours > 2;
  if (estimate.confidence !== '하' && !range(estimate)) return 'none';
  const pair = estimate.independentEstimates;
  if (!pair) return 'unknown';
  return [pair.Claude, pair.Codex].some(e => e.confidence === '하' || range(e)) ? 'individual' : 'merge_only';
}
