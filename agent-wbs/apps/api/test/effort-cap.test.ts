import { expect, test } from 'vitest';
import { effortCap } from '../src/policy/effort-cap.ts';

// FIX-S 리뷰 2: 운영 범위는 Runner PaidCalls와 같은 low·medium·high. xhigh·max는 시험(NODE_ENV=test)에서만 받는다.
test('운영에서는 Runner와 같은 low·medium·high만 받고 기본은 high다', () => {
  expect(effortCap({ NODE_ENV: 'production' })).toBe('high');
  for (const v of ['low', 'medium', 'high']) expect(effortCap({ NODE_ENV: 'production', AWBS_AGENT_MAX_EFFORT: v })).toBe(v);
  for (const v of ['xhigh', 'max', 'HIGH', '', 'ultra']) expect(() => effortCap({ NODE_ENV: 'production', AWBS_AGENT_MAX_EFFORT: v })).toThrow('low·medium·high');
  expect(() => effortCap({ AWBS_AGENT_MAX_EFFORT: 'max' })).toThrow('low·medium·high');
});

test('시험에서만 상한 없는 등급 정책 검사용 xhigh·max를 받는다', () => {
  expect(effortCap({ NODE_ENV: 'test', AWBS_AGENT_MAX_EFFORT: 'max' })).toBe('max');
  expect(() => effortCap({ NODE_ENV: 'test', AWBS_AGENT_MAX_EFFORT: 'ultra' })).toThrow();
});
