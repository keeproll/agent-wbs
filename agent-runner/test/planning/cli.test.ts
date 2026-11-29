import { expect, test } from 'vitest';
import { planningAgents, planningJson } from '../../src/planning/cli.ts';

const reply = (text: string) => ({ code: 0, stderr: '', stdout: `${JSON.stringify({ type: 'system', subtype: 'init', session_id: 'session-1' })}\n${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text })}\n` });
const good = { summary: '분석', items: ['항목'] };

test.each([JSON.stringify(good), `설명\n\`\`\`json\n${JSON.stringify(good)}\n\`\`\`\n끝`, '[{"text":"} \\" ["}]'])('설명·울타리와 문자열 안 괄호를 안전하게 처리한다: %s', text => {
  expect(planningJson(text)).toEqual(JSON.parse(text.startsWith('설명') ? JSON.stringify(good) : text));
});

test.each(['{} {}', '[1] {"x":2}', '설명만', '{"x":', '{broken {"summary":"a","items":[]}}', '[}', '{} }', '] []'])('모호하거나 잘린 JSON을 거부한다: %s', text => {
  expect(() => planningJson(text)).toThrow();
});

test('형식 실패만 같은 세션으로 한 번 수정하고 두 번 모두 호출한다', async () => {
  const calls: { prompt: string; resume?: string }[] = [];
  const agents = planningAgents(async (_agent, prompt, resume) => {
    calls.push({ prompt, ...(resume && { resume }) });
    return reply(calls.length === 1 ? '{}' : JSON.stringify(good));
  });
  expect(await agents.Claude.analyze({} as never)).toEqual(good);
  expect(calls).toHaveLength(2);
  expect(calls[1]).toMatchObject({ resume: 'session-1', prompt: expect.stringContaining('형식 수정 요청(1회)') });
});

test('연속 형식 실패는 두 번에서 멈추고 CLI·예산 오류는 수정 호출하지 않는다', async () => {
  let count = 0;
  const bad = planningAgents(async () => { count++; return reply('{}'); });
  await expect(bad.Claude.analyze({} as never)).rejects.toThrow('계약');
  expect(count).toBe(2);
  count = 0;
  const failed = planningAgents(async () => { count++; return { ...reply('{}'), code: 1 }; });
  await expect(failed.Claude.analyze({} as never)).rejects.toThrow('정상 종료');
  expect(count).toBe(1);
  count = 0;
  const limited = planningAgents(async () => { count++; throw new Error('AGENT_CALL_LIMIT'); });
  await expect(limited.Claude.analyze({} as never)).rejects.toThrow('AGENT_CALL_LIMIT');
  expect(count).toBe(1);
});
