import { expect, test } from 'vitest';
import { estimateUncertainty, independentEstimateBounds, uncertaintyJudgement } from '@awbs/shared';
import { estimateComparison } from '../src/shared/estimate-comparison.ts';

const claude = { loHours: 1, estHours: 1.5, hiHours: 2.5, confidence: '상' as const, basis: '구현과 검증' };
const codex = { ...claude, loHours: 2, estHours: 3, hiHours: 5 };
const merged = { loHours: 1, hiHours: 5, confidence: '상', independentEstimates: { Claude: claude, Codex: codex } };

test('합친 범위만 넓은 추정은 원본 수치를 유지하고 조사 불필요 근거를 보인다', () => {
  expect(estimateUncertainty(merged)).toBe('merge_only');
  expect(estimateComparison(merged)).toContain('Claude: 낙관 1h · 예상 1.5h · 비관 2.5h');
  expect(estimateComparison(merged)).toContain('Codex: 낙관 2h · 예상 3h · 비관 5h');
  expect(estimateComparison(merged)).toContain('합친 범위만 넓음 — 조사 필요 조건에 해당하지 않음');
  expect(uncertaintyJudgement(merged).uncertain).toBe(false);
});

test('경계값·낮은 신뢰도·원본 없는 옛 추정의 원인을 구별한다', () => {
  expect(estimateUncertainty({ ...merged, hiHours: 2.5 })).toBe('none');
  expect(estimateUncertainty({ ...merged, loHours: 1, hiHours: 3 })).toBe('none');
  expect(estimateUncertainty({ ...merged, confidence: '하', independentEstimates: { Claude: { ...claude, confidence: '하' }, Codex: codex } })).toBe('individual');
  expect(estimateUncertainty({ loHours: 1, hiHours: 5, confidence: '상' })).toBe('unknown');
  expect(estimateComparison({ loHours: 1, hiHours: 5, confidence: '상' })).toContain('Agent별 원래 추정 기록 없음 — 기존 방식으로 판정');
  expect(independentEstimateBounds({ Claude: { ...claude, estHours: 6 }, Codex: codex })).toBe(false);
});

test('화면은 어느 Agent의 원래 추정이 불확실한지 설명한다', () => {
  const estimate = { ...merged, independentEstimates: { Claude: claude, Codex: { ...codex, confidence: '하' as const } } };
  expect(estimateComparison(estimate)).toContain('Codex 원래 추정이 불확실');
  expect(uncertaintyJudgement(estimate).agents).toEqual(['Codex']);
});
