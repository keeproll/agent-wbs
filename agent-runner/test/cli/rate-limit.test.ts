import { expect, test } from 'vitest';
import { createClaudeParser } from '../../src/cli/claude.ts';
import { createCodexParser } from '../../src/cli/codex.ts';

// 실제 기록(운영 Planning transcript, Claude Code 2.1.332 `-p --output-format stream-json --verbose`)과 같은 모양.
const real = (windows: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  type: 'rate_limit_event',
  rate_limit_info: { status: 'allowed', resetsAt: 1796558400, rateLimitType: 'seven_day', overageStatus: 'rejected', overageDisabledReason: 'org_level_disabled',
    isUsingOverage: false, unifiedWindows: windows, ...extra },
  uuid: '12ff3c35-9497-4435-92cf-50355df5f263', session_id: '8c8805af-42c9-49f8-bbe7-ca3c63b267d2',
});

test('Claude rate_limit_event: 사용률(0~1)을 남은 사용량(%)과 그 창의 리셋 시각으로 옮긴다', () => {
  expect(createClaudeParser()(real({ seven_day: { utilization: 0.65, resetsAt: 1795953600, status: 'allowed' } }))).toEqual([
    { type: 'rate_limit', remainPct: 35, resetAt: new Date(1795953600 * 1000).toISOString() },
  ]);
  expect(createClaudeParser()(real({ seven_day: { utilization: 0.02, resetsAt: 1796558400, status: 'allowed' } }))).toEqual([
    { type: 'rate_limit', remainPct: 98, resetAt: new Date(1796558400 * 1000).toISOString() },
  ]);
});

test('창이 여럿이면 가장 많이 쓴 창(남은 사용량이 가장 적은 창)을 쓴다', () => {
  expect(createClaudeParser()(real({
    seven_day: { utilization: 0.3, resetsAt: 1796558400, status: 'allowed' },
    five_hour: { utilization: 0.9, resetsAt: 1796000000, status: 'allowed_warning' },
  }))).toEqual([{ type: 'rate_limit', remainPct: 10, resetAt: new Date(1796000000 * 1000).toISOString() }]);
});

test('한도에 걸린 창(status rejected)은 사용률과 무관하게 0%다', () => {
  expect(createClaudeParser()(real({ five_hour: { status: 'rejected', resetsAt: 1796000000 } }, { status: 'rejected' }))).toEqual([
    { type: 'rate_limit', remainPct: 0, resetAt: new Date(1796000000 * 1000).toISOString() },
  ]);
});

test('사용률을 알 수 없으면 지어내지 않는다(사용량 이벤트 없음 = 모름, 원문은 unknown으로 보존)', () => {
  const parse = createClaudeParser();
  for (const windows of [{}, { seven_day: { resetsAt: 1796558400 } }, { seven_day: { utilization: 1.5 } }, { seven_day: { utilization: -0.1 } }, { seven_day: { utilization: '0.5' } }, { seven_day: null }]) {
    const line = real(windows);
    expect(parse(line)).toEqual([{ type: 'unknown', raw: line }]);
  }
  expect(parse({ type: 'rate_limit_event' })).toEqual([{ type: 'unknown', raw: { type: 'rate_limit_event' } }]);
  // 리셋 시각이 이상하면 리셋 시각만 뺀다.
  expect(parse(real({ seven_day: { utilization: 0.5, resetsAt: 'tomorrow' } }))).toEqual([{ type: 'rate_limit', remainPct: 50 }]);
});

test('Codex exec --json은 남은 사용량을 주지 않는다 — turn.completed에서 사용량 이벤트를 만들지 않는다', () => {
  const events = createCodexParser()({ type: 'turn.completed', usage: { input_tokens: 20716, cached_input_tokens: 12672, cache_write_input_tokens: 0, output_tokens: 365, reasoning_output_tokens: 141 } });
  expect(events.some((e) => e.type === 'rate_limit')).toBe(false);
});

// Codex 교차 리뷰 2: 날짜로 나타낼 수 없는 큰 리셋 시각(toISOString RangeError)이 파서를 깨뜨려 실행 전체가 실패했다.
test.each([10000000000000, 1e308, Number.MAX_SAFE_INTEGER])('범위 밖 리셋 시각(%s)은 리셋 시각만 빼고, 남은 사용량은 그대로 낸다', (resetsAt) => {
  expect(createClaudeParser()(real({ seven_day: { utilization: 0.25, resetsAt, status: 'allowed' } }))).toEqual([{ type: 'rate_limit', remainPct: 75 }]);
  expect(createClaudeParser()(real({ five_hour: { status: 'rejected', resetsAt } }, { status: 'rejected', resetsAt }))).toEqual([{ type: 'rate_limit', remainPct: 0 }]);
});

test('리셋 시각 경계: 9999-12-31T23:59:59Z까지는 쓰고 10000년 1월 1일부터는 뺀다(서버 Timestamp 범위)', () => {
  const last = Date.UTC(9999, 11, 31, 23, 59, 59) / 1000, first = Date.UTC(10000, 0, 1) / 1000;
  expect(createClaudeParser()(real({ seven_day: { utilization: 0, resetsAt: last } }))).toEqual([{ type: 'rate_limit', remainPct: 100, resetAt: '9999-12-31T23:59:59.000Z' }]);
  expect(createClaudeParser()(real({ seven_day: { utilization: 0, resetsAt: first } }))).toEqual([{ type: 'rate_limit', remainPct: 100 }]);
});

// Codex 재리뷰: 0% 창이 둘이면 먼저 나온 창의 리셋만 남아, 그 시각이 지나면 아직 남은 다른 0% 창의 제한까지 풀렸다.
// 창 순서와 무관하게 「가장 낮은 남은 %」와, 그 %인 창들 중 「가장 늦은 리셋 시각」을 낸다. 그중 하나라도 리셋을 모르면 리셋은 모름이다.
const FIVE = 1796000000, SEVEN = 1796558400;
test.each([
  ['5시간 창이 먼저', { five_hour: { status: 'rejected', resetsAt: FIVE }, seven_day: { utilization: 1, resetsAt: SEVEN, status: 'rejected' } }],
  ['7일 창이 먼저', { seven_day: { utilization: 1, resetsAt: SEVEN, status: 'rejected' }, five_hour: { status: 'rejected', resetsAt: FIVE } }],
])('두 창이 모두 0퍼센트면 순서와 무관하게 가장 늦은 리셋 시각을 낸다: %s', (_name, windows) => {
  expect(createClaudeParser()(real(windows, { status: 'rejected', resetsAt: FIVE }))).toEqual([
    { type: 'rate_limit', remainPct: 0, resetAt: new Date(SEVEN * 1000).toISOString() },
  ]);
});

test.each([
  ['리셋을 모르는 창이 먼저', { seven_day: { utilization: 1 }, five_hour: { utilization: 1, resetsAt: FIVE } }],
  ['리셋을 모르는 창이 나중', { five_hour: { utilization: 1, resetsAt: FIVE }, seven_day: { utilization: 1 } }],
  ['리셋이 범위 밖인 창', { five_hour: { utilization: 1, resetsAt: FIVE }, seven_day: { utilization: 1, resetsAt: 1e308 } }],
])('가장 낮은 비율인 창 중 하나라도 리셋을 모르면 리셋 시각을 내지 않는다: %s', (_name, windows) => {
  expect(createClaudeParser()(real(windows))).toEqual([{ type: 'rate_limit', remainPct: 0 }]);
});

test('더 높은 %의 창의 리셋은 쓰지 않는다(가장 낮은 %인 창의 리셋만)', () => {
  expect(createClaudeParser()(real({ seven_day: { utilization: 0.5, resetsAt: SEVEN }, five_hour: { utilization: 1, resetsAt: FIVE } }))).toEqual([
    { type: 'rate_limit', remainPct: 0, resetAt: new Date(FIVE * 1000).toISOString() },
  ]);
});
