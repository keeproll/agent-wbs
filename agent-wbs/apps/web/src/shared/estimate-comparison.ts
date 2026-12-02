import { estimateUncertainty, type IndependentEstimates } from '@awbs/shared';

/** 원래 추정과 합친 범위를 구분해 보여 준다. 저장하지 않은 옛 값은 복원한 척하지 않는다. */
export function estimateComparison(estimate: { loHours: number; hiHours: number; confidence: string; independentEstimates?: IndependentEstimates | null }): string {
  const pair = estimate.independentEstimates;
  if (!pair) return 'Agent별 원래 추정 기록 없음';
  const parts = (['Claude', 'Codex'] as const).map(agent => {
    const e = pair[agent];
    return `${agent}: 낙관 ${String(e.loHours)}h · 예상 ${String(e.estHours)}h · 비관 ${String(e.hiHours)}h · 신뢰도 ${e.confidence}`;
  });
  const state = estimateUncertainty(estimate);
  if (state === 'merge_only') parts.push('범위 통합으로만 불확실해짐 — 각 Agent의 원래 추정은 불확실 조건에 해당하지 않음');
  if (state === 'individual') parts.push('원래 추정에도 불확실성 있음');
  return parts.join(' / ');
}
