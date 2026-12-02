import { expect, test, vi } from 'vitest';
import { AttemptFlow, type AttemptFlowOptions } from '../../src/jobs/attempt-flow.ts';
import type { TaskCheckResult } from '../../src/ci/task.ts';
import type { AttemptJob } from '../../src/exec/session.ts';

const job: AttemptJob = { id: 'job', kind: 'attempt', fence: 1, leaseUntil: new Date(Date.now() + 60_000).toISOString(),
  payload: { taskKey: 'TASK-0001', kind: 'dev', agent: 'Codex', branch: 'agent/task', baseCommit: 'a'.repeat(40), inputVersion: 1, instructions: {} } };

function failedCheck(overrides: Partial<TaskCheckResult> = {}): TaskCheckResult {
  return { stage: 'task', status: 'fail', baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), pipelineSha: 'c'.repeat(40),
    failStep: 'runner:test-collection-after', failScope: 'task', rejectedPaths: [], flakyCandidates: [],
    steps: [{ name: 'runner:test-collection-after', status: 'fail', durationMs: 0, attempts: [{ code: null, stdout: '', stderr: '시험 목록 수집 불가: 스크립트 형식' }] }],
    testReview: { required: false, baseSha: '', headSha: '', changes: [], collection: { baselineSha: '', before: [], after: [], removed: [], added: [] } }, ...overrides };
}

function flow(check: TaskCheckResult) {
  const api = vi.fn(async () => ({ status: 204, body: undefined }));
  const collect = vi.fn(async () => { throw new Error('실패 뒤 결과 수집 금지'); });
  const execution = { run: async (_job: AttemptJob, options: Parameters<AttemptFlowOptions['execution']['run']>[1]) => {
    await options?.complete?.({ attemptId: 'attempt' } as never, new AbortController().signal);
  } };
  const runner = { ready: true, poll: async () => undefined, retainedMessages: [], messages: [],
    outbox: { enqueue: async () => ({ request: { idempotencyKey: 'fake' } }) } };
  return { api, collect, run: () => new AttemptFlow({ execution: execution as never, runner: runner as never, api: api as never,
    epoch: () => 1, identity: { hostId: 'host', bootId: 'boot' }, collect, taskCheck: async () => check }).run(job) };
}

test.each([true, false])('정의 Task(%s)의 수집 오류를 시도 실패와 고칠 문장으로 보고한다', async pipelineTask => {
  const problem = '시험 목록 수집 불가: 스크립트 형식';
  const t = flow(failedCheck({ testCollectionProblem: problem, ...(pipelineTask && { definitionProblem: problem }) }));
  await t.run();
  expect(t.api).toHaveBeenCalledWith('reportAttemptResult', expect.objectContaining({ body: expect.objectContaining({ failure: `① 실패: ${problem}` }) }));
  expect(t.collect).not.toHaveBeenCalled();
});

test.each([true, false])('정의 Task(%s)의 긴 실패 보고는 가린 뒤 1000자 예산 안에 넣는다', async pipelineTask => {
  const problem = `시험 목록 수집 불가: ${'x'.repeat(5000)} TOKEN=fake-secret-value 마지막 오류`;
  const t = flow(failedCheck({ testCollectionProblem: problem, ...(pipelineTask && { definitionProblem: problem }) }));
  await t.run();
  const request = t.api.mock.calls.at(-1) as unknown as [string, { body: { failure: string } }];
  const failure = request[1].body.failure;
  expect(failure).toMatch(/^① 실패: 시험 목록 수집 불가:/);
  expect(failure).toContain('TOKEN=[REDACTED] 마지막 오류');
  expect(failure).not.toContain('fake-secret-value');
  expect(failure.length).toBeLessThanOrEqual(1000);
});

test.each(['baseline', 'task'] as const)('%s 환경 예외는 실패 단계와 마지막 stderr를 가리고 제한해 던진다', async failScope => {
  const check = failedCheck({ failScope, ...(failScope === 'baseline' && { testCollectionProblem: '기준 수집 오류', note: '기준 확인 필요' }) });
  check.steps = [{ name: 'runner:test-collection-after', status: 'fail', durationMs: 0, attempts: [
    { code: null, stdout: '', stderr: '이전 시도 문장' },
    { code: null, stdout: 'stdout은 보내지 않는다', stderr: `${'x'.repeat(5000)}\nTOKEN=fake-secret-value 마지막 실패` },
  ] }];
  const t = flow(check);
  const error = await t.run().catch((error: unknown) => error);
  expect(error).toBeInstanceOf(Error);
  const message = (error as Error).message;
  expect(message).toContain('runner:test-collection-after:');
  expect(message).toContain('TOKEN=[REDACTED] 마지막 실패');
  expect(message).not.toMatch(/fake-secret-value|이전 시도 문장|stdout은/);
  expect(message.length).toBeLessThan(4200);
  expect(t.api).not.toHaveBeenCalled();
});
