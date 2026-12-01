/**
 * Codex 리뷰(PR #50 P1): 사용량 소진으로 다시 넣은 추정·Planning·분할 job(usageResumeOf)은 이미 받은 Agent 답을 다시 사지 않는다.
 * 실제 runPlanningJob과 디스크 진행 기록(저장점)을 쓴다. Agent는 FakeAgent(유료 호출 0).
 */
import { afterEach, expect, test } from 'vitest';
import { UsageExhaustedError } from '../../src/cli/usage-limit.ts';
import { runPlanningJob } from '../../src/planning/index.ts';
import type { PlanningJob as ClaimedJob } from '../../src/planning/index.ts';
import { content, context, fakeApi, HASH, NOW, tempHome, wbsSnapshot } from './harness.ts';

const temps: { cleanup(): Promise<void> }[] = [];
afterEach(async () => { await Promise.all(temps.splice(0).map(t => t.cleanup())); });
const home = async () => { const t = await tempHome(); temps.push(t); return t.home; };
const resume = (job: ClaimedJob) => ({ ...job, id: crypto.randomUUID(), fence: 1, payload: { ...job.payload, usageResumeOf: job.id } }) as ClaimedJob;

test.each([
  ['estimate', 'estimate'],
  ['planning', 'analyze'],
] as const)('%s: Codex 답 뒤 Claude가 소진되면, 이어 할 때 끝난 Codex 답을 다시 부르지 않는다', async (kind, method) => {
  const dir = await home();
  const job = { id: crypto.randomUUID(), fence: 1, leaseUntil: NOW, kind, payload: kind === 'estimate'
    ? { tasks: [{ taskKey: 'TASK-0001', workType: 'Implementation', subjectHash: HASH, content: content() }], policy: {} }
    : { tasks: [], policy: {}, proposal: null, planning: { id: crypto.randomUUID(), title: '알림', scope: '설정' } } } as unknown as ClaimedJob;
  const first = await context(dir, fakeApi().api);
  first.claude.fail[method] = new UsageExhaustedError({ agent: 'Claude' });
  expect(await runPlanningJob(job, first.ctx)).toMatchObject({ status: 'failed', error: { code: 'USAGE_EXHAUSTED' } });
  expect(first.codex.called(method)).toBe(1);
  const next = await context(dir, fakeApi().api);
  expect(await runPlanningJob(resume(job), next.ctx)).toMatchObject({ status: 'done' });
  expect(next.codex.called(method)).toBe(0);
  expect(next.claude.called(method)).toBe(1);
});

test('split: 제안과 끝난 판단 뒤 Codex가 소진되면, 이어 할 때 제안·끝난 판단을 다시 부르지 않는다', async () => {
  const dir = await home();
  const job = { id: crypto.randomUUID(), fence: 1, leaseUntil: NOW, kind: 'split',
    payload: { tasks: [{ taskKey: 'TASK-0001', workType: 'Implementation', subjectHash: HASH, content: content() }], policy: { split: { maxHours: 4 } }, wbs: wbsSnapshot() } } as unknown as ClaimedJob;
  const first = await context(dir, fakeApi().api);
  first.codex.fail.judgeSplit = new UsageExhaustedError({ agent: 'Codex' });
  expect(await runPlanningJob(job, first.ctx)).toMatchObject({ status: 'failed', error: { code: 'USAGE_EXHAUSTED' } });
  const judged = first.codex.called('judgeRules') + first.claude.called('judgeRules');
  expect(first.claude.called('proposeSplit')).toBe(1);
  expect(judged).toBeGreaterThan(0);
  const next = await context(dir, fakeApi().api);
  expect(await runPlanningJob(resume(job), next.ctx)).toMatchObject({ status: 'done' });
  expect(next.claude.called('proposeSplit')).toBe(0);
  expect(next.codex.called('judgeRules') + next.claude.called('judgeRules')).toBe(0);
  expect(next.codex.called('judgeSplit')).toBe(1);
});

test('usageResumeOf가 없는 다른 job은 남의 진행 기록을 쓰지 않는다(같은 홈이어도 새로 부른다)', async () => {
  const dir = await home();
  const make = () => ({ id: crypto.randomUUID(), fence: 1, leaseUntil: NOW, kind: 'estimate',
    payload: { tasks: [{ taskKey: 'TASK-0001', workType: 'Implementation', subjectHash: HASH, content: content() }], policy: {} } }) as unknown as ClaimedJob;
  const first = await context(dir, fakeApi().api);
  expect(await runPlanningJob(make(), first.ctx)).toMatchObject({ status: 'done' });
  const next = await context(dir, fakeApi().api);
  expect(await runPlanningJob(make(), next.ctx)).toMatchObject({ status: 'done' });
  expect(next.codex.called('estimate')).toBe(1);
  expect(next.claude.called('estimate')).toBe(1);
});
