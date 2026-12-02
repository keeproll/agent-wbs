import type { Agent, Confidence } from './vocabulary.ts';

export interface IndependentEstimate {
  estHours: number; loHours: number; hiHours: number; confidence: Confidence; basis: string; tokensK?: number;
}
export type IndependentEstimates = Record<Agent, IndependentEstimate>;
interface UncertaintyEstimate { loHours: number; hiHours: number; confidence: string; independentEstimates?: IndependentEstimates | null }
const uncertain = (e: { loHours: number; hiHours: number; confidence: string }) =>
  e.confidence === '하' || e.hiHours / Math.max(0.1, e.loHours) > 2.5 && e.hiHours - e.loHours > 2;

/** owner 선택 A: 원래 추정의 불확실성은 합집합, 원본 없는 옛 자료만 합친 추정으로 판단한다. */
export function uncertaintyJudgement(estimate: UncertaintyEstimate) {
  const pair = estimate.independentEstimates;
  const agents = pair ? (['Claude', 'Codex'] as const).filter(agent => uncertain(pair[agent])) : [];
  const detail = (e: UncertaintyEstimate) => `신뢰도 ${e.confidence} · 범위 ${String(e.loHours)}h~${String(e.hiHours)}h`;
  return {
    uncertain: pair ? agents.length > 0 : uncertain(estimate), agents,
    basis: pair ? agents.length
      ? agents.map(agent => `${agent} 원래 추정이 불확실: ${detail(pair[agent])}`).join(' / ')
      : 'Claude·Codex 원래 추정은 모두 불확실 조건에 해당하지 않음'
      : `Agent별 원래 추정 기록 없음 — 기존 방식으로 판정: ${detail(estimate)} — ${uncertain(estimate) ? '불확실' : '안정'}`,
  };
}

/** API 스키마로 표현하지 못하는 순서도 검사한다. 원본을 정상 값으로 고쳐 쓰지 않는다. */
export function independentEstimateBounds(pair: IndependentEstimates | undefined): boolean {
  return !pair || [pair.Claude, pair.Codex].every(e => e.loHours > 0 && e.loHours <= e.estHours && e.estHours <= e.hiHours);
}

/** 규칙10(G§5.2-1)의 수치는 유지한다. 원본 없는 옛 추정의 원인은 추측하지 않는다. */
export function estimateUncertainty(estimate: UncertaintyEstimate): 'none' | 'individual' | 'merge_only' | 'unknown' {
  const judgement = uncertaintyJudgement(estimate);
  if (!estimate.independentEstimates) return judgement.uncertain ? 'unknown' : 'none';
  return judgement.uncertain ? 'individual' : uncertain(estimate) ? 'merge_only' : 'none';
}
