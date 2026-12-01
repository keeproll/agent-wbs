import { expect, test } from 'vitest';
import { createParser } from '../../src/cli/adapters.ts';
import { UsageExhaustedError, UsageLimitWatch, usageExhaustedIn } from '../../src/cli/usage-limit.ts';
import { UsageTracker } from '../../src/resources/usage.ts';

const watch = (agent: 'Claude' | 'Codex', lines: object[]) => {
  const w = new UsageLimitWatch(agent), parse = createParser(agent);
  for (const line of lines) for (const event of parse({ kind: 'json', line: 1, raw: JSON.stringify(line), value: line as Record<string, unknown> })) w.apply(event);
  return w;
};

test('Claude: rate_limit_event status=rejected(0%)와 실패 결과면 소진, 갱신 시각은 resetsAt', () => {
  const w = watch('Claude', [
    { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1796558400, unifiedWindows: { five_hour: { utilization: 1, resetsAt: 1796558400, status: 'rejected' } } } },
    { type: 'result', subtype: 'success', is_error: true, result: 'You’ve hit your limit · resets 3pm' },
  ]);
  expect(w.hit(false)).toEqual({ agent: 'Claude', resetAt: new Date(1796558400 * 1000).toISOString() });
  // 성공한 호출은 소진으로 바꾸지 않는다(0% 보고만 서버로 간다).
  expect(w.hit(true)).toBeNull();
});

test('Claude: 사용량 이벤트 없이 결과 글만 있어도 한도 문구면 소진, 옛 「…|초」 글에서 갱신 시각을 읽는다', () => {
  expect(watch('Claude', [{ type: 'result', subtype: 'success', is_error: true, result: 'Claude AI usage limit reached|1796558400' }]).hit(false))
    .toEqual({ agent: 'Claude', resetAt: new Date(1796558400 * 1000).toISOString() });
  expect(watch('Claude', [{ type: 'result', subtype: 'success', is_error: true, result: '5-hour limit reached ∙ resets 3pm' }]).hit(false)).toEqual({ agent: 'Claude' });
  // 다른 API 오류는 소진이 아니다.
  expect(watch('Claude', [{ type: 'result', subtype: 'success', is_error: true, result: 'API Error: 500 Internal Server Error' }]).hit(false)).toBeNull();
  // 허용(allowed) 사용량 이벤트만으로는 소진이 아니다.
  expect(watch('Claude', [
    { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', resetsAt: 1796558400, unifiedWindows: { seven_day: { utilization: 0.02, resetsAt: 1796558400, status: 'allowed' } } } },
    { type: 'result', subtype: 'error_max_turns', is_error: true },
  ]).hit(false)).toBeNull();
});

test('Codex: 「You\'ve hit your usage limit」 error·turn.failed면 소진(갱신 시각 모름), 429 속도 제한은 아님', () => {
  const message = "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro) or try again in 2 hours 13 minutes.";
  expect(watch('Codex', [{ type: 'error', message }, { type: 'turn.failed', error: { message } }]).hit(false)).toEqual({ agent: 'Codex' });
  const other = 'exceeded retry limit, last status: 429 Too Many Requests';
  expect(watch('Codex', [{ type: 'error', message: other }, { type: 'turn.failed', error: { message: other } }]).hit(false)).toBeNull();
});

test('감싼 오류(cause 사슬) 안의 소진도 찾는다', () => {
  const inner = new UsageExhaustedError({ agent: 'Codex' });
  expect(usageExhaustedIn(new Error('감쌈', { cause: new Error('한 번 더', { cause: inner }) }))).toBe(inner);
  expect(usageExhaustedIn(new Error('다른 오류'))).toBeUndefined();
  expect(inner.message).not.toMatch(/USAGE_EXHAUSTED|usage_limit/);
});

test('사용량 기다림 규칙(서버와 같음): 갱신 시각 + 5초, 모르면 0% 뒤 60분, 같은 값이어도 소진은 새 보고', () => {
  let now = Date.parse('2026-12-01T10:00:00.000Z');
  const t = new UsageTracker(() => now);
  t.exhausted('Claude', new Date('2026-12-01T12:00:00.000Z'));
  expect(t.waitUntil('Claude')?.toISOString()).toBe('2026-12-01T12:00:05.000Z');
  t.exhausted('Codex');
  expect(t.waitUntil('Codex')?.toISOString()).toBe('2026-12-01T11:00:00.000Z');
  expect(t.drain()).toEqual([{ agent: 'Claude', remainPct: 0, resetAt: '2026-12-01T12:00:00.000Z' }, { agent: 'Codex', remainPct: 0 }]);
  // 다시 소진이면 값이 같아도 새로 보낸다(서버의 60분은 보고 시각부터 센다).
  now += 61 * 60_000;
  expect(t.waitUntil('Codex')).toBeNull();
  t.exhausted('Codex');
  expect(t.drain()).toEqual([{ agent: 'Codex', remainPct: 0 }]);
  expect(t.waitUntil('Codex')?.getTime()).toBe(now + 60 * 60_000);
  // 갱신 시각 + 5초가 지나면 기다리지 않는다.
  now = Date.parse('2026-12-01T12:00:05.000Z');
  expect(t.waitUntil('Claude')).toBeNull();
  // CLI가 알려 준 0%(rate_limit)도 같은 규칙이고, 0%가 아니면 기다리지 않는다.
  t.update('Claude', { remainPct: 40 });
  expect(t.waitUntil('Claude')).toBeNull();
});
