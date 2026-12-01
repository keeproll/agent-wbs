import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { RunnerApp, type RunnerAppDeps } from '../../src/app.ts';
import { ApiTransportError, type OperationId } from '../../src/api/client.ts';
import { buildDesignSnapshot } from '../../src/design/snapshot.ts';
import type { ClaimedJob } from '../../src/api/generated/client.ts';
import { GitPushUnknownError, type GitRepository } from '../../src/git/repository.ts';
import { PaidCalls, type CallLimit } from '../../src/exec/paid-calls.ts';
import { kst } from '../../src/cli/usage-limit.ts';
import { QueuedJobs } from '../../src/jobs/queued.ts';
import { Outbox } from '../../src/api/outbox.ts';
import { State } from '../../src/state/state.ts';
import { bootstrapJob, content, HASH, inputJob, SHA, wbsSnapshot } from '../planning/harness.ts';
import { GitHubModel } from '../fakes/github/model.ts';
import { startFakeGitHub } from '../fakes/github/server.ts';
import { installPlanningCli, probe, queuedServer, testHostSources } from './queued-harness.ts';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { const errors = []; for (const close of cleanup.splice(0).reverse()) try { await close(); } catch (error) { errors.push(error); } if (errors.length) throw errors[0]; });
const lease = () => ({ id: crypto.randomUUID(), fence: 1, leaseUntil: new Date(Date.now() + 60_000).toISOString() });
const task = () => ({ taskKey: 'TASK-0001', workType: 'Implementation' as const, subjectHash: HASH, content: content() });
const cases: [string, () => ClaimedJob, string][] = [
  ['repo_check', () => ({ ...lease(), kind: 'repo_check', payload: { repoCheckId: crypto.randomUUID(), url: 'https://github.com/o/r' } }), 'reportRepoCheck'],
  ['github_check', () => ({ ...lease(), kind: 'github_check', payload: { mode: 'token' } }), 'reportGithubStatus'],
  ['bootstrap', () => ({ ...bootstrapJob(), ...lease() }), 'submitTechProposals'],
  ['input_diff', () => ({ ...inputJob(), ...lease() }), 'submitPlanningProposal'],
  ['planning', () => ({ ...lease(), kind: 'planning', payload: { tasks: [], policy: {}, proposal: null, planning: { id: crypto.randomUUID(), title: '검토', scope: '계획' } } }), 'submitPlanningReviews'],
  ['estimate', () => ({ ...lease(), kind: 'estimate', payload: { tasks: [task()], policy: { largeHours: 8, recommendMax: 4, tokensMaxK: 50, per: 'each', requireAll: true, count: 'main', basis: 'assumed' } } } as ClaimedJob), 'submitEstimates'],
  ['split', () => ({ ...lease(), kind: 'split', payload: { tasks: [task()], policy: {}, wbs: wbsSnapshot() } }), 'submitPlanningProposal'],
];

async function setup(job: ClaimedJob, auto = true, limit: CallLimit = 30, overrides: Partial<RunnerAppDeps> = {}, extra?: (operation: OperationId) => unknown, prepare?: (home: string) => Promise<void>) {
  const home = await mkdtemp(join(tmpdir(), 'queued-app-')); cleanup.push(() => rm(home, { recursive: true, force: true }));
  await prepare?.(home);
  const state = await State.open(home); cleanup.push(() => state.close());
  await installPlanningCli(home);
  const jobs = [job];
  const server = queuedServer(jobs, extra);
  const github = await startFakeGitHub('fake-github'); cleanup.push(() => github.close());
  const model = new GitHubModel({ owner: 'o', repo: 'r', private: true, oauthScopes: 'repo', files: ['prototype/uiux/index.html', 'prototype/docs/design.md'] });
  if (overrides.github?.systemKey) model.deployKeys.push({ id: overrides.github.systemKey.id, read_only: false });
  model.install(github);
  const repo = { fetch: async () => SHA, hasCommit: async () => true, worktreeState: async () => ({ kind: 'none' }),
    createWorktree: async () => home, removeWorktree: async () => undefined, inputPath: async () => null, checkoutInput: async () => home,
    prepareProject: async () => ({ commit: SHA, parent: SHA, pipeline: 'kept' }), inputObservation: async () => ({ baseIsAncestor: true, treeHash: SHA, changes: [], commits: [] }),
    // 초안 단계가 읽는 main 검사 정의. 명령이 모두 정해진 정의라 「빌드·검사 정의」 Task 규칙을 요구하지 않는다.
    mainPipeline: async () => ({ baseSha: SHA, pipelineSha: SHA, source: JSON.stringify({ version: 1, stages: {
      task: ['install', 'typecheck', 'lint', 'unit', 'build', 'contract'].map(name => ({ name, argv: ['pnpm', name] })),
      int: [{ name: 'build', argv: ['pnpm', 'build'] }], night: [{ name: 'e2e', argv: ['pnpm', 'e2e'] }], deploy: [{ name: 'up', argv: ['docker', 'compose', 'up'] }] } }) }),
  } as unknown as GitRepository;
  const warnings: string[] = [];
  const app = new RunnerApp({ state, api: server.api, home, version: 'fake', env: { ...process.env, AWBS_PLANNING_CODEX_MODEL: 'fake-codex', AWBS_PLANNING_CLAUDE_MODEL: 'fake-claude' },
    run: probe, cliRun: probe, cliUpdates: false, warn: message => warnings.push(message), hostSources: testHostSources(),
    cliRegistry: { latest: async () => '1.0.0', install: async () => undefined, probe: async () => undefined },
    planningAuto: auto, agentCallLimit: limit,
    repository: async () => repo, execution: { prepare: async () => { throw new Error('시도 아님'); }, isolation: { name: 'fake', flags: () => [], wrap: launch => launch } },
    ...overrides,
    github: { repo: { owner: 'o', repo: 'r' }, mode: 'token', ...overrides.github, baseUrl: github.url },
  });
  const controller = new AbortController(), running = app.run(controller.signal);
  void running.catch(() => undefined);
  cleanup.push(async () => { controller.abort(); await running; });
  return { app, server, home, warnings, model, jobs };
}

test.each(['wrapped', 'repair'])('가짜 CLI의 %s Planning JSON을 받고 형식 수정도 장부에 차감한다', { timeout: 15_000 }, async format => {
  const job = { ...bootstrapJob(), ...lease() };
  const { app, server, home } = await setup(job);
  await writeFile(`${app.bins.codex}.scenario.json`, JSON.stringify({ format }));
  await writeFile(`${app.bins.claude}.scenario.json`, JSON.stringify({ format }));
  await expect.poll(() => server.finished.get(job.id), { timeout: 12_000 }).toMatchObject({ status: 'done' });
  expect(await app.paidCalls.used()).toBe(format === 'wrapped' ? 3 : 6);
  expect(await readdir(join(home, 'transcripts'))).toHaveLength(format === 'wrapped' ? 3 : 6);
});

test.each(['draft', 'cp'])('가짜 CLI %s 묶음의 마지막 호출 실패 후 새 job은 그 호출만 다시 실행한다', { timeout: 20_000 }, async step => {
  const job = { ...(step === 'draft' ? bootstrapJob({ resumeStep: 'draft' }) : inputJob()), ...lease() };
  const { app, server, jobs } = await setup(job);
  await writeFile(`${app.bins.claude}.scenario.json`, JSON.stringify({ fail: 'judgeRules' }));
  await expect.poll(() => server.finished.get(job.id), { timeout: 12_000 }).toMatchObject({ status: 'failed' });
  const used = await app.paidCalls.used();
  expect(used).toBe(step === 'draft' ? 8 : 5);
  await rm(`${app.bins.claude}.scenario.json`);
  const retry = { ...job, ...lease(), payload: { ...job.payload, resumeStep: step } } as ClaimedJob;
  jobs.push(retry);
  await expect.poll(() => server.finished.get(retry.id), { timeout: 12_000 }).toMatchObject({ status: 'done' });
  expect(await app.paidCalls.used()).toBe(used + 1);
});

test.each(cases)('실제 앱 시작 → claim → 가짜 CLI 실행 → %s 결과 보고', { timeout: 15_000 }, async (_kind, make, operation) => {
  const job = make(), { app, server, warnings } = await setup(job);
  await expect.poll(() => server.finished.has(job.id), { timeout: 10_000 }).toBe(true);
  expect(server.finished.get(job.id), JSON.stringify(server.finished.get(job.id))).toMatchObject({ status: 'done' });
  expect(warnings).toEqual([]);
  expect(server.schemaErrors).toEqual([]);
  expect(server.calls.some(call => call.operation === operation)).toBe(true);
  expect(server.calls.some(call => call.operation === 'startJob')).toBe(true);
  if (!['repo_check', 'github_check'].includes(job.kind)) {
    expect(server.calls.some(call => call.operation === 'reportJobProcess')).toBe(true);
    await expect.poll(() => server.holds.get(job.id)?.closed_at).toBeTruthy();
    expect(await app.paidCalls.used()).toBeGreaterThan(0);
  } else expect(await app.paidCalls.used()).toBe(0);
});

test('추가 발급 job: deploy_check도 앱에서 받아 실제 배포 처리기로 실패 근거를 보고한다', { timeout: 10_000 }, async () => {
  const job: ClaimedJob = { ...lease(), kind: 'deploy_check', payload: { commit: SHA } };
  const pipeline = JSON.stringify({ version: 1, stages: { task: ['install', 'typecheck', 'lint', 'unit', 'build', 'contract'].map(name => ({ name, argv: ['false'] })), int: [{ name: 'unit', argv: ['false'] }], night: [{ name: 'unit', argv: ['false'] }], deploy: [{ name: 'up', argv: ['false'] }] } });
  const repo = { deployPipelineAt: async () => ({ pipelineSha: SHA, source: pipeline }) } as unknown as GitRepository;
  const { server, app } = await setup(job, false, 0, { ciAuto: true, repository: async () => repo });
  await expect.poll(() => server.finished.has(job.id), { timeout: 6000 }).toBe(true);
  expect(server.finished.get(job.id)).toMatchObject({ status: 'failed', error: { code: 'DEPLOY_CHECK_FAILED' } });
  expect(server.calls.filter(call => call.operation === 'updateCiRun').some(call => call.body.status === 'fail')).toBe(true);
  expect(server.schemaErrors).toEqual([]);
  expect(await app.paidCalls.used()).toBe(0);
});

test('계약의 예약 job: merge_followup은 슬롯 없이 앱 수신 뒤 실제 main 스냅샷을 보고한다', { timeout: 10_000 }, async () => {
  const job: ClaimedJob = { ...lease(), kind: 'merge_followup', payload: { pr: 1 } };
  const repo = { fetch: async () => SHA, hasCommit: async () => true, taskBase: async () => SHA, listFiles: async () => [] } as unknown as GitRepository;
  const { server, app, model } = await setup(job, false, 0, { ciAuto: true, repository: async () => repo });
  // getPullRequest는 실제 fake GitHub REST를 통과한다.
  model.pulls.set(1, { number: 1, title: 'merged', body: '', head: 'agent/task', base: 'main', state: 'closed', merged: true, mergeCommitSha: SHA });
  await expect.poll(() => server.finished.has(job.id), { timeout: 6000 }).toBe(true);
  expect(server.finished.get(job.id), JSON.stringify(server.finished.get(job.id))).toMatchObject({ status: 'done' });
  expect(server.calls.some(call => call.operation === 'reportDesignSnapshot' && call.body.commit === SHA)).toBe(true);
  expect(server.holds.has(job.id)).toBe(false);
  expect(server.calls.some(call => ['releaseJobSlots', 'acquireJobSlots', 'releaseJob', 'reportJobProcess'].includes(call.operation))).toBe(false);
  expect(server.schemaErrors).toEqual([]);
  expect(await app.paidCalls.used()).toBe(0);
});

test.each([false, true])('design_apply는 관문 뒤 결과를 보고하고, push 응답 유실(%s)은 대조해 CLI·push를 반복하지 않는다', { timeout: 10_000 }, async lost => {
  const job: ClaimedJob = { ...lease(), kind: 'design_apply', payload: { itemKey: 'GET /a', driftId: crypto.randomUUID() } };
  const commit = 'b'.repeat(40), path = 'contracts/api.json';
  const raw = JSON.stringify({ openapi: '3.1.0', info: { title: 'fake', version: '1' }, paths: { '/a': { get: { responses: { 200: { description: 'ok', content: { 'application/json': { schema: { type: 'string' } } } } } } } } });
  const snapshot = await buildDesignSnapshot({ commit, jobId: job.id, fence: 1, ref: 'main', jobKind: job.kind, files: [{ path, raw }] });
  const target = snapshot.items[0]?.contract; if (!target) throw new Error('target');
  const writes: string[] = [];
  let remote = SHA;
  const repo = { fetch: async () => remote, worktreeState: async () => ({ kind: 'none' }), createWorktree: async () => tmpdir(), removeWorktree: async () => undefined,
    importWorktree: async () => commit, commitParents: async () => [SHA], changedPaths: async () => [path], listFiles: async () => [path], fileAt: async () => Buffer.from(raw),
    pushSystemCommit: async (_commit: string, _parent: string, _ssh: unknown, gate: (operation: unknown) => Promise<void>) => { await gate({ kind: 'branch_push', branch: 'main', remote: 'https://github.com/o/r' }); writes.push(commit); remote = commit; if (lost) throw new GitPushUnknownError(); },
  } as unknown as GitRepository;
  const { server, app } = await setup(job, true, 30, { repository: async () => repo, github: { repo: { owner: 'o', repo: 'r' }, mode: 'token', systemKey: { id: 1, socket: '/tmp/fake-socket', knownHosts: '/tmp/fake-hosts' } } },
    op => op === 'getDesignApplyJob' ? { sourceCommit: SHA, path, target } : undefined);
  await expect.poll(() => server.finished.has(job.id), { timeout: 6000 }).toBe(true);
  expect(server.finished.get(job.id), JSON.stringify(server.finished.get(job.id))).toMatchObject({ status: 'done' });
  expect(writes).toEqual([commit]);
  expect(server.calls.some(call => call.operation === 'reportDesignSnapshot')).toBe(true);
  expect(server.schemaErrors).toEqual([]);
  expect(await app.paidCalls.used()).toBe(1);
});

test('기본 조회 작업은 자동 분석이 꺼져 있고 예산이 0이어도 처리한다', { timeout: 10_000 }, async () => {
  const job = cases[0]?.[1](); if (!job) throw new Error('fixture');
  const logs: string[] = [];
  const { app, server } = await setup(job, false, 0, { info: message => logs.push(message), attemptAuto: true, execution: { prepare: async () => { throw new Error('무료 확인은 작업 폴더를 쓰지 않는다'); } } });
  await expect.poll(() => server.finished.get(job.id), { timeout: 6000 }).toMatchObject({ status: 'done' });
  expect(await app.paidCalls.used()).toBe(0);
  expect(app.execution.isolation).toBeUndefined();
  expect(logs.some(line => line.includes('유료 호출 한도 0: AI 실행 꺼짐'))).toBe(true);
  expect(server.calls.filter(call => call.operation === 'reportReadiness').some(call => JSON.stringify(call.body).includes('유료 호출 한도 0: AI 실행 꺼짐'))).toBe(true);
  const readiness = JSON.stringify(server.calls.filter(call => call.operation === 'reportReadiness'));
  expect(readiness).toContain('Claude 하위 Agent 꺼짐');
  expect(readiness).toContain('Codex 하위 Agent 꺼짐');
  expect(readiness).toContain('유효 상한은 0');
  expect(server.calls.filter(call => call.operation === 'claimJob').every(call => (call.body.kinds as string[]).every(kind => ['repo_check', 'github_check'].includes(kind)))).toBe(true);
});

test('설정과 다른 등록 저장소는 실제 접근 결과와 함께 불일치 이유를 보고한다', { timeout: 10_000 }, async () => {
  const job = cases[0]?.[1](); if (!job) throw new Error('fixture');
  const { server } = await setup(job, false, 0, { github: { repo: { owner: 'o', repo: 'other' }, mode: 'token' },
    githubFetch: async (input, init) => { const url = new URL(String(input)); url.pathname = url.pathname.replace('/repos/o/other', '/repos/o/r'); return fetch(url, init); } });
  await expect.poll(() => server.finished.has(job.id), { timeout: 6000 }).toBe(true);
  expect(server.calls.find(call => call.operation === 'reportRepoCheck')?.body).toMatchObject({ access: true, error: expect.stringContaining('AWBS_GITHUB_REPO') });
});

test('예산 상한은 재시작·동시 요청에도 유지되고 high 초과와 손상 기록은 거부한다', async () => {
  const home = await mkdtemp(join(tmpdir(), 'paid-calls-')); cleanup.push(() => rm(home, { recursive: true, force: true }));
  const input = (effort: string) => ({ job: { id: 'job', fence: 1, epoch: 0 }, agent: 'Codex' as const, model: 'fake-model', effort });
  const budget = new PaidCalls(home, 2);
  expect((await Promise.allSettled([budget.take(input('high')), budget.take(input('medium')), budget.take(input('low'))])).map(result => result.status)).toEqual(['fulfilled', 'fulfilled', 'rejected']);
  expect(await new PaidCalls(home, 2).available()).toBe(false);
  await expect(new PaidCalls(home, 30).take(input('xhigh'))).rejects.toThrow('AGENT_EFFORT_LIMIT');
  await expect(new PaidCalls(home, 30, 'medium').take(input('high'))).rejects.toThrow('AGENT_EFFORT_LIMIT');
  expect(await budget.snapshot()).toMatchObject({ used: 2, calls: [
    { number: 1, job: input('high').job, model: 'fake-model', effort: 'high', result: 'unknown', at: expect.any(String) },
    { number: 2, effort: 'medium', result: 'unknown' },
  ] });
  await writeFile(join(home, 'paid-calls.json'), JSON.stringify({ used: 2 }));
  const legacy = new PaidCalls(home, 3);
  expect(await legacy.snapshot()).toMatchObject({ used: 2, calls: [] });
  await legacy.finish(await legacy.take(input('high')), 'failed', 1);
  expect(await new PaidCalls(home, 3).snapshot()).toMatchObject({ used: 3, calls: [{ number: 3, result: 'failed', exitCode: 1 }] });
  await writeFile(join(home, 'paid-calls.json'), 'broken');
  expect(await new PaidCalls(home, 30).available()).toBe(false);
  await expect(new PaidCalls(home, 30).take(input('high'))).rejects.toThrow();
  expect(() => new PaidCalls(home, -1)).toThrow();
  expect(() => new PaidCalls(home, 1.5)).toThrow();
});

test('앱의 초기 분석은 예산 2회에서 세 번째 교차 검토 CLI를 띄우지 않고 실패를 보고한다', { timeout: 10_000 }, async () => {
  const job = { ...bootstrapJob(), ...lease() };
  const { app, server } = await setup(job, true, 2);
  await expect.poll(() => server.finished.has(job.id), { timeout: 6000 }).toBe(true);
  expect(server.finished.get(job.id)).toMatchObject({ status: 'failed' });
  // 한도를 넘는 세 번째 waiting 프로세스는 등록되지만 실행 허가는 받지 않는다.
  expect((await app.paidCalls.snapshot()).calls).toHaveLength(2);
  await app.reportPaidCalls();
  expect(server.calls.filter(call => call.operation === 'reportReadiness').some(call => JSON.stringify(call.body).includes('유료 호출 한도 도달: AI 실행 꺼짐'))).toBe(true);
  expect(server.calls.some(call => call.operation === 'submitTechProposals')).toBe(false);
  expect(await app.paidCalls.used()).toBe(2);
});

test('한도 없음(unlimited): 장부가 30회를 넘어도 초기 분석을 실행하고 모든 호출을 이어 번호 매김하며 준비 점검은 정상이다', { timeout: 15_000 }, async () => {
  const job = { ...bootstrapJob(), ...lease() };
  // 앱 시작 전 옛 장부(used만, M8 시험 한도 30을 넘긴 수)도 이어 센다.
  const { app, server } = await setup(job, true, 'unlimited', {}, undefined, home => writeFile(join(home, 'paid-calls.json'), JSON.stringify({ used: 45 })));
  await expect.poll(() => server.finished.get(job.id), { timeout: 12_000 }).toMatchObject({ status: 'done' });
  const ledger = await app.paidCalls.snapshot();
  expect(ledger.used).toBe(48);
  expect(ledger.calls.map(call => call.number)).toEqual([46, 47, 48]);
  await app.reportPaidCalls();
  const paid = server.calls.filter(call => call.operation === 'reportReadiness').flatMap(call => (call.body as { items: { key: string; status: string; detail: string; fix: string }[] }).items).filter(item => item.key === 'paid_calls').at(-1);
  expect(paid).toMatchObject({ status: 'ok' });
  expect(paid?.detail.split('\n')[0]).toBe('AI 실행 예산 있음 · 한도 없음 · 48회 사용 · 최대 high · 하위 Agent 꺼짐(안전 경계 미검증, 유효 상한 0)');
  expect(paid?.detail).not.toContain('unlimited');
  expect(server.schemaErrors).toEqual([]);
});

describe('구독 사용량 소진(owner 2026-12-01): 실패가 아니라 갱신 대기 · 같은 단계부터 이어 하기', () => {
  const usageReports = (server: ReturnType<typeof queuedServer>) => server.calls.filter(call => call.operation === 'reportUsage').map(call => call.body);
  test('Claude가 한도로 끝나면 단계 실패 없이 USAGE_EXHAUSTED로 끝내고 0%·갱신 시각을 먼저 보고하며, 갱신 뒤 이어 하기는 끝난 Codex 답을 다시 사지 않는다', { timeout: 30_000 }, async () => {
    const job = { ...bootstrapJob(), ...lease() };
    const { app, server, jobs } = await setup(job);
    const past = Math.floor(Date.now() / 1000) - 10;
    await writeFile(`${app.bins.claude}.scenario.json`, JSON.stringify({ usageLimit: 'analyze', usageReset: past }));
    await expect.poll(() => server.finished.get(job.id), { timeout: 12_000 }).toMatchObject({ status: 'failed', error: { code: 'USAGE_EXHAUSTED' } });
    // 단계 실패(fail)를 보고하지 않는다 — 화면에 빨간 실패가 뜨지 않는다.
    expect(server.calls.some(call => call.operation === 'reportBootstrapProgress' && call.body.status === 'fail')).toBe(false);
    // 끝내기 전에 0%와 갱신 시각을 서버에 보냈다(서버가 그 보고로 배정을 막는다).
    const finishAt = server.calls.findIndex(call => call.operation === 'finishJob');
    const reportAt = server.calls.findIndex(call => call.operation === 'reportUsage' && call.body.agent === 'Claude' && call.body.remainPct === 0);
    expect(reportAt).toBeGreaterThanOrEqual(0);
    expect(reportAt).toBeLessThan(finishAt);
    expect(usageReports(server).find(body => body.agent === 'Claude')).toMatchObject({ remainPct: 0, resetAt: new Date(past * 1000).toISOString() });
    // 형식 수정 요청을 하지 않았다: Codex 분석 1 + Claude 분석 1(한도로 끝남)
    const used = await app.paidCalls.used();
    expect(used).toBe(2);
    expect((await app.paidCalls.snapshot()).calls.map(call => [call.agent, call.result])).toEqual([['Codex', 'succeeded'], ['Claude', 'failed']]);
    // 서버가 같은 단계(claude)부터 이어 할 job을 넣었다고 보고 갱신 뒤 실행한다(이미 지난 갱신 시각이라 Runner도 막지 않는다).
    await rm(`${app.bins.claude}.scenario.json`);
    const resumed = { ...bootstrapJob({ id: crypto.randomUUID(), resumeStep: 'claude' }), ...lease() } as ClaimedJob;
    jobs.push(resumed);
    await expect.poll(() => server.finished.get(resumed.id), { timeout: 12_000 }).toMatchObject({ status: 'done' });
    // 처음부터 끝까지 한 번에 하면 3회다. 끝난 Codex 분석은 진행 기록에서 다시 써서 한도로 끝난 1회만 더해진다.
    expect(await app.paidCalls.used()).toBe(4);
  });

  test('갱신 시각 전에는 그 Agent를 부르지 않는다(유료 호출 0) — 다시 넣은 job도 곧바로 USAGE_EXHAUSTED', { timeout: 30_000 }, async () => {
    const job = { ...bootstrapJob(), ...lease() };
    const { app, server, jobs } = await setup(job);
    const future = Math.floor(Date.now() / 1000) + 3600;
    await writeFile(`${app.bins.claude}.scenario.json`, JSON.stringify({ usageLimit: 'analyze', usageReset: future }));
    await expect.poll(() => server.finished.get(job.id), { timeout: 12_000 }).toMatchObject({ error: { code: 'USAGE_EXHAUSTED' } });
    const used = await app.paidCalls.used();
    await rm(`${app.bins.claude}.scenario.json`);
    const again = { ...bootstrapJob({ id: crypto.randomUUID(), resumeStep: 'claude' }), ...lease() } as ClaimedJob;
    jobs.push(again);
    await expect.poll(() => server.finished.get(again.id), { timeout: 12_000 }).toMatchObject({ status: 'failed', error: { code: 'USAGE_EXHAUSTED' } });
    expect(await app.paidCalls.used()).toBe(used);
    expect(app.usage.waitUntil('Claude')?.toISOString()).toBe(new Date(future * 1000 + 5000).toISOString());
    // 다른 Agent(Codex)는 막지 않는다.
    expect(app.usage.waitUntil('Codex')).toBeNull();
    // 준비 점검 paid_calls: 첫 줄은 그대로, 그 아래에 사람이 읽는 대기 줄(코드값 없음).
    await app.reportPaidCalls();
    const paid = server.calls.filter(call => call.operation === 'reportReadiness').flatMap(call => (call.body as { items: { key: string; detail: string }[] }).items).filter(item => item.key === 'paid_calls').at(-1);
    const lines = paid?.detail.split('\n') ?? [];
    expect(lines[0]).toMatch(/^AI 실행 예산 있음 · \d+\/30회 사용/);
    expect(lines[1]).toBe(`사용량 소진 — Claude 갱신 대기(예상 ${kst(new Date(future * 1000))})`);
    expect(paid?.detail).not.toMatch(/USAGE_EXHAUSTED|usage_limit/);
  });

  test('Codex 한도 오류(갱신 시각 모름): 0%를 갱신 시각 없이 보고하고 60분 동안 Codex를 부르지 않는다', { timeout: 30_000 }, async () => {
    const job = { ...bootstrapJob(), ...lease() };
    const { app, server } = await setup(job);
    await writeFile(`${app.bins.codex}.scenario.json`, JSON.stringify({ usageLimit: 'analyze' }));
    await expect.poll(() => server.finished.get(job.id), { timeout: 12_000 }).toMatchObject({ status: 'failed', error: { code: 'USAGE_EXHAUSTED' } });
    const codex = usageReports(server).find(body => body.agent === 'Codex');
    expect(codex).toMatchObject({ remainPct: 0 });
    expect(codex).not.toHaveProperty('resetAt');
    expect(await app.paidCalls.used()).toBe(1);
    const until = app.usage.waitUntil('Codex');
    expect(until).not.toBeNull();
    expect(Math.abs((until?.getTime() ?? 0) - (Date.now() + 60 * 60_000))).toBeLessThan(15_000);
  });
});

test('5초 여유가 없는 임대는 start·실행·성공 보고를 하지 않는다', async () => {
  const home = await mkdtemp(join(tmpdir(), 'queued-lease-')); cleanup.push(() => rm(home, { recursive: true, force: true }));
  const state = await State.open(home); cleanup.push(() => state.close());
  const job = cases[0]?.[1](); if (!job) throw new Error('fixture');
  const server = queuedServer([job], operation => operation === 'renewJob' ? { leaseUntil: new Date(Date.now() + 2000).toISOString() } : undefined);
  let executed = false;
  const queued = new QueuedJobs({ home, api: server.api, outbox: new Outbox(state, server.api), runnerId: state.snapshot.runnerId,
    identity: () => ({ hostId: 'host', bootId: 'boot' }), epoch: () => 0, ready: () => true, kinds: async () => ['repo_check'],
    execute: async () => { executed = true; return { status: 'done', result: {} }; } });
  await expect(queued.runNext(1)).rejects.toThrow('임대');
  expect(executed).toBe(false);
  expect(server.calls.some(call => call.operation === 'startJob' || call.operation === 'finishJob')).toBe(false);
});

test.each(['repo_check', 'github_check', 'merge_followup'] as const)('무료 %s는 capacity 0에도 요청하고 슬롯 보고 없이 실행한다', async kind => {
  const home = await mkdtemp(join(tmpdir(), 'queued-free-')); cleanup.push(() => rm(home, { recursive: true, force: true }));
  const state = await State.open(home); cleanup.push(() => state.close());
  const payload = kind === 'repo_check' ? { repoCheckId: crypto.randomUUID(), url: 'https://github.com/o/r' } : kind === 'github_check' ? { mode: 'token' } : { pr: 1 };
  const job = { ...lease(), kind, payload } as ClaimedJob;
  const server = queuedServer([job]);
  let ready = false, executions = 0;
  const queued = new QueuedJobs({ home, api: server.api, outbox: new Outbox(state, server.api), runnerId: state.snapshot.runnerId,
    identity: () => ({ hostId: 'host', bootId: 'boot' }), epoch: () => 0, ready: () => ready, kinds: async () => [kind],
    execute: async () => { executions++; return { status: 'done', result: {} }; } });
  await queued.runNext(0);
  ready = true; await queued.runNext(-1);
  expect(server.calls).toEqual([]);
  await queued.runNext(0);
  expect(executions).toBe(1);
  expect(server.calls.find(call => call.operation === 'claimJob')?.body).toEqual({ kinds: [kind], capacity: 0 });
  expect(server.calls.some(call => call.operation === 'startJob')).toBe(true);
  expect(server.calls.some(call => ['releaseJobSlots', 'acquireJobSlots', 'releaseJob', 'reportJobProcess'].includes(call.operation))).toBe(false);
  expect(server.holds.size).toBe(0);
  expect(server.schemaErrors).toEqual([]);
});

test('CLI가 정상 종료해도 모르는 분석 JSON을 성공으로 꾸미지 않는다', { timeout: 10_000 }, async () => {
  const job = { ...bootstrapJob(), ...lease() };
  const { app, server } = await setup(job);
  await writeFile(app.bins.codex, '#!/usr/bin/env node\nprocess.stdin.resume(); process.stdin.on("end", () => { console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"{}"}})); console.log(JSON.stringify({type:"turn.completed"})); });\n', { mode: 0o700 });
  await expect.poll(() => server.finished.has(job.id), { timeout: 6000 }).toBe(true);
  expect(server.finished.get(job.id)).toMatchObject({ status: 'failed' });
  expect(server.calls.some(call => call.operation === 'submitTechProposals')).toBe(false);
  expect(await app.paidCalls.used()).toBe(2);
});


test.each([false, true])('저장된 start 뒤 부팅 변경(%s): 같은 부팅만 재개하고 재부팅이면 갱신 없이 종료 증거를 보고한다', async reboot => {
  const home = await mkdtemp(join(tmpdir(), 'queued-reboot-')); cleanup.push(() => rm(home, { recursive: true, force: true }));
  const state = await State.open(home); cleanup.push(() => state.close());
  const job = { ...bootstrapJob(), ...lease() }, server = queuedServer([job]);
  const identity = { hostId: 'host', bootId: 'old-boot' };
  let executions = 0;
  const options = { home, api: server.api, outbox: new Outbox(state, server.api), runnerId: state.snapshot.runnerId,
    identity: () => identity, epoch: () => 0, ready: () => true, kinds: async () => ['bootstrap' as const],
    execute: async () => { if (++executions === 1) throw new ApiTransportError('submitTechProposals'); return { status: 'done' as const, result: {} }; } };
  await expect(new QueuedJobs(options).runNext(1)).rejects.toThrow();
  const calls = server.calls.length;
  await expect(new QueuedJobs(options).runNext(0)).resolves.toBeUndefined();
  expect(server.calls).toHaveLength(calls);
  const hold = server.holds.get(job.id); if (!hold) throw new Error('hold');
  Object.assign(hold, { host_id: 'host', boot_id: 'old-boot', pgid: 123 });
  // 배포 전 버전이 저장한 start 전용 기록도 복구한다.
  const savedPath = join(home, 'state/queued-jobs/job.json');
  const old = JSON.parse(await readFile(savedPath, 'utf8')) as { identity?: unknown }; delete old.identity;
  await writeFile(savedPath, JSON.stringify(old));
  const renews = server.calls.filter(call => call.operation === 'renewJob').length;
  if (reboot) identity.bootId = 'new-boot';
  const restarted = new QueuedJobs(options);
  await restarted.runNext(1);
  if (reboot) {
    await restarted.runNext(1); await restarted.runNext(1);
    expect(server.calls.filter(call => call.operation === 'renewJob')).toHaveLength(renews);
    expect(executions).toBe(1);
    expect(server.finished.has(job.id)).toBe(false);
    expect(server.calls.find(call => call.operation === 'releaseJob')?.body.proof).toEqual({ kind: 'boot_changed', bootId: 'old-boot', currentBootId: 'new-boot', processGroup: 123 });
  } else { expect(executions).toBe(2); expect(server.finished.get(job.id)).toMatchObject({ status: 'done' }); }
  expect(JSON.parse(await readFile(join(home, 'state/queued-jobs/job.json'), 'utf8'))).toBeNull();
});


test('claim 직후 start 기록 전 재부팅도 옛 임대를 연장하거나 CLI를 실행하지 않는다', async () => {
  const home = await mkdtemp(join(tmpdir(), 'queued-prestart-reboot-')); cleanup.push(() => rm(home, { recursive: true, force: true }));
  const state = await State.open(home); cleanup.push(() => state.close());
  let failRenew = true, executed = false;
  const job = { ...bootstrapJob(), ...lease() }, server = queuedServer([job], operation => {
    if (operation === 'renewJob' && failRenew) { failRenew = false; throw new ApiTransportError('renewJob'); }
    return undefined;
  });
  const identity = { hostId: 'host', bootId: 'old-boot' };
  const options = { home, api: server.api, outbox: new Outbox(state, server.api), runnerId: state.snapshot.runnerId,
    identity: () => identity, epoch: () => 0, ready: () => true, kinds: async () => ['bootstrap' as const],
    execute: async () => { executed = true; return { status: 'done' as const, result: {} }; } };
  await expect(new QueuedJobs(options).runNext(1)).rejects.toThrow();
  const hold = server.holds.get(job.id); if (!hold) throw new Error('hold');
  Object.assign(hold, { host_id: 'host', boot_id: 'old-boot' }); identity.bootId = 'new-boot';
  await new QueuedJobs(options).runNext(1);
  expect(server.calls.filter(call => call.operation === 'renewJob')).toHaveLength(1);
  expect(server.calls.some(call => call.operation === 'startJob')).toBe(false);
  expect(executed).toBe(false);
  expect(hold.closed_at).toBeTruthy();
});
