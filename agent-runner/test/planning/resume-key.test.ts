/**
 * Codex 재리뷰(PR #50 P1-2): 같은 job·fence를 복구(Runner 재시작)할 때 이미 보고한 앞 Task를 건너뛰어도,
 * 다음 Task에 앞 Task의 저장된 답을 쓰면 안 된다. 저장 키는 호출 순번이 아니라 실제 질문 입력(대상 Task 포함)이다.
 * 리뷰어 재현(unlimited-review-codex-2-evidence/rv50b-queue-repro.mjs)을 그대로 옮겼다. 실제 QueuedJobs·runPlanningJob·디스크 저장점, Agent·서버는 가짜.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { Outbox } from '../../src/api/outbox.ts';
import { QueuedJobs } from '../../src/jobs/queued.ts';
import { runPlanningJob, type PlanningJob } from '../../src/planning/index.ts';
import { State } from '../../src/state/state.ts';
import { queuedServer } from '../jobs/queued-harness.ts';
import { content, context, fakeApi, HASH, tempHome } from './harness.ts';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

test('같은 job·fence 복구에서 앞 Task 보고를 건너뛰어도 다음 Task는 자기 질문으로 다시 묻고 자기 답을 보고한다', async () => {
  const temp = await tempHome(); cleanups.push(() => temp.cleanup());
  const state = await State.open(temp.home); cleanups.push(() => state.close());
  const tasks = ['TASK-0001', 'TASK-0002'].map(taskKey => ({ taskKey, workType: 'Implementation' as const, subjectHash: HASH, content: content(taskKey) }));
  const job = { id: crypto.randomUUID(), fence: 1, leaseUntil: new Date(Date.now() + 60000).toISOString(), kind: 'estimate', payload: {
    tasks, policy: { rejudge: { reason: 'floor_changed', trigger: 'policy change', targets: tasks.map(t => ({ taskKey: t.taskKey, roles: ['dev'] })) } },
  } } as unknown as PlanningJob;
  const server = queuedServer([job]);
  const planningApi = fakeApi();
  const interrupted = new AbortController();
  let phase = 1, secondCalls = 0;
  const options = { home: temp.home, api: server.api, outbox: new Outbox(state, server.api), runnerId: state.snapshot.runnerId,
    identity: () => ({ hostId: 'host', bootId: 'boot' }), epoch: () => 0, ready: () => true, kinds: async () => ['estimate' as const],
    execute: async (leased: PlanningJob, signal: AbortSignal) => {
      const t = await context(temp.home, planningApi.api, { epoch: 0, signal });
      const original = t.claude.planTask.bind(t.claude);
      t.claude.planTask = async (request: Parameters<typeof original>[0]) => {
        if (phase === 1 && request.taskKey === 'TASK-0002') { interrupted.abort(new Error('Runner 종료 흉내')); signal.throwIfAborted(); }
        if (phase === 2 && request.taskKey === 'TASK-0002') secondCalls++;
        return { ...await original(request), conflictGroup: { name: request.taskKey === 'TASK-0001' ? 'group-task-1' : 'group-task-2', reason: 'Task별 묶음' } };
      };
      return runPlanningJob(leased, t.ctx);
    },
  } as unknown as ConstructorParameters<typeof QueuedJobs>[0];
  await expect(new QueuedJobs(options).runNext(1, interrupted.signal)).rejects.toThrow();
  const saved = JSON.parse(await readFile(join(temp.home, 'state/queued-jobs/job.json'), 'utf8')) as { job: { id: string }; outcome?: unknown };
  expect(saved.job.id).toBe(job.id);
  expect(saved.outcome).toBeUndefined();
  expect(planningApi.calls.filter(c => c.op === 'submitTaskPlan')).toHaveLength(1);
  Object.assign(server.holds.get(job.id) ?? {}, { host_id: 'host', boot_id: 'boot' });
  phase = 2;
  await new QueuedJobs(options).runNext(1);
  const task2 = planningApi.calls.find(c => c.op === 'submitTaskPlan' && c.request.params?.taskKey === 'TASK-0002');
  expect(server.finished.get(job.id)).toMatchObject({ status: 'done' });
  expect((task2?.request.body as { conflictGroup: { name: string } } | undefined)?.conflictGroup.name).toBe('group-task-2');
  expect(secondCalls).toBe(1);
  expect(planningApi.schemaErrors).toEqual([]);
});

test('저장 키 규칙: 다른 Task·다른 질문 내용은 다른 답, jobId만 다른 같은 질문은 같은 답, 질문을 알 수 없는 호출은 저장하지 않는다', async () => {
  const temp = await tempHome(); cleanups.push(() => temp.cleanup());
  const { JobRun } = await import('../../src/planning/run.ts');
  const t = await context(temp.home, fakeApi().api);
  const job = { id: crypto.randomUUID(), fence: 1, leaseUntil: new Date(Date.now() + 60000).toISOString(), kind: 'estimate',
    payload: { tasks: [], policy: {} } } as unknown as PlanningJob;
  const checkpoint = await t.ctx.checkpoints.load(t.ctx.epoch, `estimate:${job.id}`, 1);
  const agent = { name: 'Claude', planTask: async (r: { taskKey: string; jobId: string }) => ({ for: r.taskKey, n: ++calls }) } as never;
  let calls = 0;
  const ask = (run: InstanceType<typeof JobRun>, taskKey: string, jobId = job.id) =>
    run.call(agent, '등급 재판단', (a) => (a as unknown as { planTask(r: object): Promise<{ for: string; n: number }> }).planTask({ jobId, taskKey }));
  const first = new JobRun(job, t.ctx, checkpoint);
  expect(await ask(first, 'TASK-0001')).toEqual({ for: 'TASK-0001', n: 1 });
  expect(await ask(first, 'TASK-0002')).toEqual({ for: 'TASK-0002', n: 2 });
  // 새 실행(복구)에서 순서를 바꿔 물어도 각 Task의 답을 그대로 돌려준다. Agent는 다시 부르지 않는다.
  const again = new JobRun(job, t.ctx, checkpoint);
  expect(await ask(again, 'TASK-0002')).toEqual({ for: 'TASK-0002', n: 2 });
  expect(await ask(again, 'TASK-0001', crypto.randomUUID())).toEqual({ for: 'TASK-0001', n: 1 });
  expect(calls).toBe(2);
  // Agent 메서드를 바로 부르지 않는 호출 모양은 질문을 알 수 없으므로 저장하지 않고 매번 묻는다.
  let raw = 0;
  const odd = async () => { raw++; return Promise.resolve({ raw }); };
  await again.call(agent, '기타', odd); await again.call(agent, '기타', odd);
  expect(raw).toBe(2);
});
