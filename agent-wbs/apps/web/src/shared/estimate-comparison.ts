import { estimateUncertainty, uncertaintyJudgement, type IndependentEstimates } from '@awbs/shared';

/** 원래 추정과 합친 범위를 구분해 보여 준다. 저장하지 않은 옛 값은 복원한 척하지 않는다. */
export function estimateComparison(estimate: { loHours: number; hiHours: number; confidence: string; independentEstimates?: IndependentEstimates | null }): string {
  const pair = estimate.independentEstimates;
  const judgement = uncertaintyJudgement(estimate);
  if (!pair) return judgement.basis;
  const parts = (['Claude', 'Codex'] as const).map(agent => {
    const e = pair[agent];
    return `${agent}: 낙관 ${String(e.loHours)}h · 예상 ${String(e.estHours)}h · 비관 ${String(e.hiHours)}h · 신뢰도 ${e.confidence}`;
  });
  const state = estimateUncertainty(estimate);
  if (state === 'merge_only') parts.push('합친 범위만 넓음 — 조사 필요 조건에 해당하지 않음');
  parts.push(judgement.basis);
  return parts.join(' / ');
}
