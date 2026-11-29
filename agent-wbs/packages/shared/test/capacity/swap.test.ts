import { expect, test } from 'vitest';
import { memoryPressure, swapPressure, type SwapSample } from '../../src/capacity/index.ts';

const series = (values: number[]): SwapSample[] => values.map((swapGB, i) => ({ swapGB, sequence: i + 1, elapsedMs: i * 60_000 }));
test.each([
  ['남은 swap 고정', [0.028, 0.028, 0.028, 0.028], 'stable'],
  ['증가', [0.028, 0.030], 'growing'],
  ['작은 증가가 누적됨', [0.028, 0.0285, 0.029, 0.0295], 'growing'],
  ['감소', [0.03, 0.028, 0.02, 0.01], 'stable'],
  ['임계 미만 증가', [0.028, 0.0281, 0.0282, 0.0283], 'stable'],
  ['관측 없음', [], 'unknown'],
  ['첫 양수 관측', [0.028], 'unknown'],
  ['창 미충족', [0.028, 0.028], 'unknown'],
  ['swap 없음', [0], 'stable'],
  ['증가가 창 밖으로 나감', [0.01, 0.02, 0.02, 0.02, 0.02], 'stable'],
] as const)('%s → %s', (_name, values, expected) => {
  expect(swapPressure(series([...values]))).toBe(expected);
});
test('최근 창·증가 임계는 입력 설정을 따른다', () => {
  expect(swapPressure(series([1, 1]), { windowMs: 60_000, growthGB: 0.01 })).toBe('stable');
  expect(swapPressure(series([1, 1.002]), { windowMs: 60_000, growthGB: 0.01 })).toBe('stable');
  expect(swapPressure(series([1, 1.01]), { windowMs: 60_000, growthGB: 0.01 })).toBe('growing');
});
test.each(['gap', 'sequence', 'backwards'])('%s이면 연속 관측을 새로 쌓는다', kind => {
  const samples = series([1, 1, 1, 1]);
  const last = samples[3]; if (!last) throw new Error('fixture');
  if (kind === 'gap') last.elapsedMs += 180_000;
  if (kind === 'sequence') last.sequence++;
  if (kind === 'backwards') last.elapsedMs = 30_000;
  expect(swapPressure(samples)).toBe('unknown');
});
test('새 swap 판정은 메모리 예비 규칙을 완화하지 않는다', () => {
  expect(memoryPressure(20, 0.028, 4, false)).toBe(false);
  expect(memoryPressure(20, 0.028, 4, true)).toBe(true);
  expect(memoryPressure(3.9, 0.028, 4, false)).toBe(true);
  expect(memoryPressure(20, 0.028, 4)).toBe(true); // 구버전에는 추세 관측이 없다.
});
