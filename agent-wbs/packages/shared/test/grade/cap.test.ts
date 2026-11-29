import { describe, expect, test } from 'vitest';
import {
  capCatalog, capGrade, DEFAULT_EXEC_POLICY, effortCapLevel, isEffortCap, overEffortCap, resolveRunGrade,
} from '../../src/grade/index.ts';
import type { Catalog, PastAttempt, ResolveInput } from '../../src/grade/index.ts';

// B-5: 최대 Effort 상한(M8 high). Runner(paid-calls.ts)와 같은 철자·같은 단계다.
const E = ['low', 'medium', 'high', 'xhigh', 'max'];
const OPUS = 'claude-opus-5-5';
const SONNET = 'claude-sonnet-5-5';
const catalog: Catalog = { agent: 'Claude', models: [{ modelId: OPUS, rank: 3, allowed: true, efforts: E }, { modelId: SONNET, rank: 2, allowed: true, efforts: E }] };
const past = (kind: PastAttempt['kind'], modelId: string, effort: string, status: PastAttempt['status'] = 'completed'): PastAttempt => ({ kind, modelId, effort, status });
const run = (o: Partial<ResolveInput> = {}) => resolveRunGrade({
  kind: 'dev', taskGrade: { modelId: SONNET, effort: 'high', locked: false }, task: { primaryDomain: 'FE', relatedDomains: [], devLevel: 3 },
  history: [], catalog, policy: DEFAULT_EXEC_POLICY, remainPct: 80, effortCap: 'high', ...o,
});

test('상한 값은 Runner와 같은 철자(공통 단계 1~5)이고 다른 값은 받지 않는다', () => {
  expect(['low', 'medium', 'high', 'xhigh', 'max'].map((v) => isEffortCap(v))).toEqual([true, true, true, true, true]);
  expect(['ultra', 'HIGH', '', undefined].map((v) => isEffortCap(v))).toEqual([false, false, false, false]);
  expect(['low', 'medium', 'high', 'xhigh', 'max'].map((v) => effortCapLevel(v as 'low'))).toEqual([1, 2, 3, 4, 5]);
});

test('상한을 넘는 등급만 같은 모델의 상한 단계로 맞춘다(미매핑 값은 건드리지 않는다)', () => {
  expect(capGrade('Claude', { modelId: OPUS, effort: 'max' }, 'high')).toEqual({ grade: { modelId: OPUS, effort: 'high' }, from: 'max' });
  expect(capGrade('Codex', { modelId: 'gpt-5.5', effort: 'xhigh' }, 'medium')).toEqual({ grade: { modelId: 'gpt-5.5', effort: 'medium' }, from: 'xhigh' });
  expect(capGrade('Claude', { modelId: OPUS, effort: 'high' }, 'high')).toBeNull();
  expect(capGrade('Claude', { modelId: OPUS, effort: 'ultra' }, 'high')).toBeNull();
  expect(overEffortCap('Claude', { modelId: OPUS, effort: 'xhigh' }, 'high')).toBe(true);
  expect(overEffortCap('Claude', { modelId: 'unknown', effort: 'max' }, 'high')).toBe(false);
});

test('상한 카탈로그는 상한 밖 보고 Effort만 뺀다', () => {
  expect(capCatalog(catalog, 'high').models.map((m) => m.efforts)).toEqual([['low', 'medium', 'high'], ['low', 'medium', 'high']]);
  expect(catalog.models[0]?.efforts).toEqual(E);
});

describe('실행 등급(resolveRunGrade + effortCap)', () => {
  test('재작업 한 단계 상향(up1): high에서 xhigh로 가지 않고 한 단계 위 모델의 high로 간다', () => {
    expect(run({ kind: 'rework', history: [past('dev', SONNET, 'high')] })).toMatchObject({
      ok: true, grade: { modelId: OPUS, effort: 'high' }, adjust: { kind: 'up', alreadyTop: false },
    });
  });

  test('최상위 모델의 high에서는 더 올리지 않고 같은 등급(alreadyTop)', () => {
    expect(run({ kind: 'rework', history: [past('dev', OPUS, 'high')] })).toMatchObject({
      ok: true, grade: { modelId: OPUS, effort: 'high' }, adjust: { kind: 'up', alreadyTop: true },
    });
  });

  test('최상위로 상향(top)도 상한 안의 최상위다', () => {
    expect(run({ kind: 'rework', policy: { ...DEFAULT_EXEC_POLICY, onRework: 'top' }, history: [past('dev', SONNET, 'low')] })).toMatchObject({
      ok: true, grade: { modelId: OPUS, effort: 'high' },
    });
  });

  test('저장 등급이 상한을 넘으면 몰래 낮추지 않고 EFFORT_LIMIT으로 거절한다', () => {
    expect(run({ taskGrade: { modelId: OPUS, effort: 'xhigh', locked: true } })).toEqual({ ok: false, code: 'EFFORT_LIMIT' });
  });

  test('상한을 낮춘 뒤 재개·재작업의 직전 등급이 상한 밖이면 거절한다', () => {
    expect(run({ history: [past('dev', OPUS, 'xhigh', 'interrupted')] })).toEqual({ ok: false, code: 'EFFORT_LIMIT' });
    expect(run({ kind: 'rework', history: [past('dev', OPUS, 'max')] })).toEqual({ ok: false, code: 'EFFORT_LIMIT' });
  });

  test('상한을 주지 않으면 이전 판정 그대로(xhigh로 상향)', () => {
    expect(run({ kind: 'rework', history: [past('dev', SONNET, 'high')], effortCap: undefined })).toMatchObject({ grade: { modelId: SONNET, effort: 'xhigh' } });
  });
});
