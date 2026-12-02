import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { checkSplit } from '../../src/split/check.ts';
import type { Confidence } from '../../src/vocabulary.ts';
import { HASH, task } from '../proposal/fixtures.ts';
import { uncertaintyJudgement } from '../../src/estimates.ts';

type Values = [number, number, number, Confidence];
const rows = JSON.parse(readFileSync(new URL('./fixtures/r1-estimates.json', import.meta.url), 'utf8')) as { ref: string; Claude: Values; Codex: Values; analysisPred: boolean }[];
const original = ([loHours, estHours, hiHours, confidence]: Values) => ({ loHours, estHours, hiHours, confidence, basis: '원래 추정' });

test('r1 원래 추정의 합집합은 불확실 22개·직접 선행 조사 제외 규칙10 위반 21개다', () => {
  expect(rows).toHaveLength(86);
  const findings = rows.map(row => {
    const Claude = original(row.Claude);
    const Codex = original(row.Codex);
    const confidence = Claude.confidence === '하' || Codex.confidence === '하' ? '하' : '중';
    const estimate = { lo: Math.min(Claude.loHours, Codex.loHours), hi: Math.max(Claude.hiHours, Codex.hiHours),
      est: Math.round((Claude.estHours + Codex.estHours) / 2 * 10) / 10, confidence: confidence as Confidence,
      independentEstimates: { Claude, Codex } };
    const subject = task(row.ref, 'ready', { estimate });
    const result = (analysed: boolean) => checkSplit(subject, analysed ? [{ workType: 'Analysis' }] : [], HASH).items.find(item => item.rule === 'unknown');
    const legacy = task(row.ref, 'ready', { estimate: { lo: estimate.lo, hi: estimate.hi, est: estimate.est, confidence: estimate.confidence } });
    return { uncertain: result(false)?.status === '위반', violation: result(row.analysisPred)?.status === '위반',
      legacyViolation: checkSplit(legacy, row.analysisPred ? [{ workType: 'Analysis' }] : [], HASH).items.find(item => item.rule === 'unknown')?.status === '위반' };
  });
  expect(findings.filter(f => f.uncertain)).toHaveLength(22);
  expect(findings.filter(f => f.violation)).toHaveLength(21);
  expect(findings.filter(f => f.legacyViolation)).toHaveLength(85);
});

test('한쪽의 낮은 신뢰도·넓은 범위도 남기며 두 경계값과 원본 없는 자료의 근거를 보존한다', () => {
  const stable = original([2, 3, 5, '상']);
  const merged = { loHours: 1, hiHours: 10, confidence: '하' };
  const judge = (Claude = stable, Codex = stable) => uncertaintyJudgement({ ...merged, independentEstimates: { Claude, Codex } });
  expect(judge()).toMatchObject({ uncertain: false, agents: [] });
  expect(judge({ ...stable, confidence: '하' })).toMatchObject({ uncertain: true, agents: ['Claude'] });
  expect(judge(stable, { ...stable, hiHours: 5.01 })).toMatchObject({ uncertain: true, agents: ['Codex'] });
  expect(judge(original([1, 2, 3, '상']))).toMatchObject({ uncertain: false, agents: [] });
  expect(judge({ ...stable, confidence: '하' }, { ...stable, confidence: '하' }).agents).toEqual(['Claude', 'Codex']);
  expect(uncertaintyJudgement(merged)).toMatchObject({ uncertain: true, agents: [], basis: expect.stringContaining('기존 방식으로 판정') });
  const finding = checkSplit(task('stable', 'ready', { estimate: { est: 3, lo: 1, hi: 10, confidence: '하', independentEstimates: { Claude: stable, Codex: stable } } }), [], HASH).items.find(item => item.rule === 'unknown');
  expect(finding).toMatchObject({ status: '통과', detail: expect.stringContaining('모두 불확실 조건에 해당하지 않음') });
});
