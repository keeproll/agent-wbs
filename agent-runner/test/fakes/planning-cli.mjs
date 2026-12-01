#!/usr/bin/env node
// 시험 전용 CLI. 유료 서비스·전역 Agent CLI·네트워크를 호출하지 않는다.
import { basename } from 'node:path';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { FakeAgent } from '../planning/harness.ts';
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
const name = basename(process.argv[1]).includes('codex') ? 'Codex' : 'Claude';
const method = /Planning 질문: (\w+)/.exec(prompt)?.[1];
if (name === 'Codex') {
  assert(process.argv.some(arg => /^model_reasoning_effort="(?:low|medium|high)"$/.test(arg)));
  assert(process.argv.includes('features.multi_agent=false'));
  if (method) assert(process.argv.includes('sandbox_mode="read-only"'));
} else {
  assert(['low', 'medium', 'high'].includes(process.argv[process.argv.indexOf('--effort') + 1]));
  assert(process.argv.includes('Agent,Task'));
  if (method) assert(process.argv.includes('Read,Glob,Grep'));
}
if (!method && prompt.startsWith('설계 계약의 ')) {
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '가짜 계약 반영 완료' }));
  process.exit(0);
}
if (!method) throw new Error('가짜 CLI가 모르는 질문입니다.');
const scenarioPath = `${process.argv[1]}.scenario.json`;
const scenario = existsSync(scenarioPath) ? JSON.parse(readFileSync(scenarioPath, 'utf8')) : {};
if (scenario.fail === method) process.exit(1);
// 구독 사용량 한도로 끝나는 호출(usageLimit: 질문 이름). 모양은 cli/usage-limit.ts 머리말의 근거와 같다.
// Claude: rate_limit_event status=rejected(+resetsAt) 뒤 is_error 결과. Codex: error·turn.failed의 「You've hit your usage limit」.
if (scenario.usageLimit === method) {
  if (name === 'Codex') {
    const message = "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro) or try again in 2 hours 13 minutes.";
    console.log(JSON.stringify({ type: 'thread.started', thread_id: 'fake-session' }));
    console.log(JSON.stringify({ type: 'error', message }));
    console.log(JSON.stringify({ type: 'turn.failed', error: { message } }));
  } else {
    const resetsAt = scenario.usageReset ?? 1796558400;
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'fake-session' }));
    console.log(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt, rateLimitType: 'five_hour', unifiedWindows: { five_hour: { utilization: 1, resetsAt, status: 'rejected' } } } }));
    console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: `Claude AI usage limit reached|${String(resetsAt)}` }));
  }
  process.exit(1);
}
const request = JSON.parse(prompt.slice(prompt.lastIndexOf('\n요청: ') + 5));
const fake = new FakeAgent(name);
const result = await fake[method](request);
if (method === 'draft') for (const task of result.tasks) delete task.estimate;
let text = JSON.stringify(result);
if (scenario.format === 'wrapped') text = `설명\n\`\`\`json\n${text}\n\`\`\`\n끝`;
if (scenario.format === 'repair' && !prompt.includes('형식 수정 요청(1회)')) text = '{}';
if (name === 'Codex') {
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'fake-session' }));
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }));
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } }));
} else {
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'fake-session' }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text }));
}
