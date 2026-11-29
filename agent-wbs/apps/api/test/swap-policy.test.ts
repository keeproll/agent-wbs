import { expect, test } from 'vitest';
import { swapPolicy } from '../src/runner/swap.ts';

test('swap 설정의 기본값·변경·경계 검증', () => {
  expect(swapPolicy({})).toEqual({ windowMs: 180_000, growthGB: 1 / 1024 });
  expect(swapPolicy({ AWBS_SWAP_WINDOW_SECONDS: '60', AWBS_SWAP_GROWTH_MIB: '2' })).toEqual({ windowMs: 60_000, growthGB: 2 / 1024 });
  for (const value of ['0', '59', '3601', 'NaN', '1.5']) expect(() => swapPolicy({ AWBS_SWAP_WINDOW_SECONDS: value })).toThrow();
  for (const value of ['0', '-1', '1025', 'Infinity', 'garbage']) expect(() => swapPolicy({ AWBS_SWAP_GROWTH_MIB: value })).toThrow();
});
