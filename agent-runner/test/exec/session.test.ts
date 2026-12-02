import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { RunnerApp } from '../../src/app.ts';
import { sessionOptions } from '../../src/cli/args.ts';
import { nodeHostSources } from '../../src/resources/host.ts';
import { ApiError, ApiTransportError, createApiClient } from '../../src/api/client.ts';
import { Outbox } from '../../src/api/outbox.ts';
import { Secret } from '../../src/security/secret.ts';
import { State } from '../../src/state/state.ts';
import { CliReportError, Execution, interruptCause } from '../../src/exec/session.ts';
import { GitCommandError } from '../../src/git/repository.ts';
import { GitHubError } from '../../src/github/client.ts';
import { CredentialError } from '../../src/github/credential.ts';
import { PaidCalls } from '../../src/exec/paid-calls.ts';
import { HeavySemaphore } from '../../src/resources/heavy.ts';
import { PIPELINE_FORMAT_GUIDE, PIPELINE_SKELETON } from '../../src/ci/pipeline.ts';
import { ResourceReporter } from '../../src/resources/reporter.ts';
import { UsageTracker } from '../../src/resources/usage.ts';
import { installFakeCli } from '../fakes/cli.ts';
import type { ClaimedJob, ExecutionHold } from '../../src/api/generated/client.ts';
import type { ExecutionOptions } from '../../src/exec/session.ts';

const roots: string[] = [];
const states: State[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(states.splice(0).map(s => s.close()));
  await Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true })));
});
const job: Extract<ClaimedJob, { kind: 'attempt' }> = { id: 'job', kind: 'attempt', fence: 9, leaseUntil: new Date(Date.now() + 60000).toISOString(), payload: { taskKey: 'TASK-0001', kind: 'dev', agent: 'Codex', branch: 'agent/task', baseCommit: 'a'.repeat(40), inputVersion: 1, instructions: { spec: '작업 지시' } } };

test.each(['Codex', 'Claude'] as const)('검사 정의 Task의 %s 개발·재작업 CLI 지시문에 기본 틀 원문과 형식 규칙·이전 실패를 준다', async agent => {
  const t = await setup({ cliAgent: agent, ...(agent === 'Claude' && { lines: [{ type: 'result', subtype: 'success', is_error: false, result: '완료' }] }) });
  const failure = '① 실패: 새 검사 정의의 형식이 올바르지 않습니다. 14행 · definitionRef: 허용하지 않는 키입니다.';
  for (const kind of ['dev', 'rework'] as const) {
    await t.exec.run({ ...job, payload: { ...job.payload, agent, kind, pipelineTask: true, instructions: { spec: '작업 지시', ...(kind === 'rework' && { pipelineFailure: failure }) } } });
    const instructions = JSON.parse(t.fake.calls().at(-1)?.stdin.split('\n')[0] ?? '') as Record<string, unknown>;
    expect(instructions.pipelineFormatGuide).toBe(PIPELINE_FORMAT_GUIDE);
    expect(String(instructions.pipelineFormatGuide)).toContain(PIPELINE_SKELETON);
    expect(String(instructions.pipelineFormatGuide)).toContain('task의 unit·contract 명령은 pnpm [--dir <폴더>] [run] <스크립트>');
    expect(String(instructions.pipelineFormatGuide)).toContain('시험이 아직 없으면 vitest는 --passWithNoTests, playwright는 --pass-with-no-tests');
    expect(String(instructions.pipelineFormatGuide)).toContain('Runner가 시험 목록을 수집해 시험 삭제를 잡는다');
    if (kind === 'rework') expect(instructions.pipelineFailure).toBe(failure);
  }
  await t.exec.run({ ...job, payload: { ...job.payload, agent } });
  expect(JSON.parse(t.fake.calls().at(-1)?.stdin.split('\n')[0] ?? '')).not.toHaveProperty('pipelineFormatGuide');
});
async function setup({ installBad = false, installGood = false, isolation = true, lines, hang = false, recovered = true, startMismatch = false, renewPast = false, closeStdout = false, holdsUnavailable = false, prepare, cliAgent = 'Codex' }: { installBad?: boolean; installGood?: boolean; isolation?: boolean; lines?: unknown[]; hang?: boolean; recovered?: boolean; startMismatch?: boolean; renewPast?: boolean; closeStdout?: boolean; holdsUnavailable?: boolean; prepare?: () => Promise<void>; cliAgent?: 'Codex' | 'Claude' } = {}) {
  job.leaseUntil = new Date(Date.now() + 60000).toISOString();
  const home = await mkdtemp(join(process.env.AWBS_TEST_TMP ?? tmpdir(), 'session-')); roots.push(home);
  const fake = installFakeCli(join(home, 'fake'), cliAgent === 'Codex' ? 'codex' : 'claude', { lines: lines ?? [{ type: 'thread.started', thread_id: 'thread-1' }, { type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 2, output_tokens: 3 } }], hang, closeStdout });
  const state = await State.open(home); states.push(state);
  const requests: { path: string; body: Record<string, unknown>; key: string | null }[] = [];
  const replay = new Map<string, Response>();
  const remote = new Map<string, ExecutionHold>();
  const reserve = (id: string, fence: number, attempt: string | null = null) => remote.set(id, {
    id: `hold-${id}`, project_id: null, job: id, attempt, epoch: state.snapshot.epoch,
    host_id: 'host', boot_id: 'boot', fence, pgid: null, cgroup: null, task: null, conflict_group: null,
    agent: 'Codex', slots: 1, heavy: true, slot_state: 'reserved', lock_state: 'held', lock_from_job: null,
    handed_to_job: null, release_proof: null, closed_at: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  });
  const api = createApiClient({ baseUrl: 'http://fake.invalid', token: new Secret('fake'), fetch: async (url, init) => {
    const path = new URL(String(url)).pathname;
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
    requests.push({ path, body, key: new Headers(init?.headers).get('idempotency-key') });
    const key = new Headers(init?.headers).get('idempotency-key');
    const cached = key ? replay.get(key) : undefined;
    if (cached) return cached.clone();
    let reply: unknown;
    if (path.endsWith('/host')) reply = { mode: 'auto', caps: { total: 6, Codex: 6, Claude: 6, heavy: 1 }, recommended: { total: 6, Codex: 6, Claude: 6, heavy: 1 }, hostChanged: false };
    if (path.endsWith('/run-grade')) reply = { model: 'gpt-6.2-sol', effort: 'high', adjust: null, locked: false, floorEffort: 'low', allowedModels: ['gpt-6.2-sol'], policy: { onUsage: 'wait', lowPct: 20, onRework: 'up1', notifyAt: 2 } };
    else if (path.endsWith('/subagents')) reply = { enabled: installBad || installGood, items: installBad || installGood ? [{ id: 'def', key: 'helper', agent: cliAgent, version: 1, hash: installBad ? '0'.repeat(64) : createHash('sha256').update('instruction').digest('hex'), file: 'instruction', sandbox: 'read-only' }] : [] };
    else if (path.endsWith('/start')) {
      if (startMismatch) return Response.json({ error: { code: 'SUBAGENT_INSTALL_FAILED', message: '설치 중 허용 버전이 바뀜', action: '시작', fix: '정의 재조회', errors: [], details: {}, requestId: 'fake' } }, { status: 422 });
      const attemptId = `attempt-${requests.filter(r => r.path.endsWith('/start')).length}`;
      reply = { attemptId };
      reserve(path.split('/').at(-2) ?? '', Number(body.fence), attemptId);
    }
    else if (path.endsWith('/renew')) reply = { leaseUntil: renewPast ? '2020-01-01T00:00:00.000Z' : new Date(Date.now() + 60000).toISOString() };
    else if (path.endsWith('/holds')) { if (holdsUnavailable) throw new ApiTransportError('getExecutionHolds'); reply = { holds: [...remote.values()] }; }
    else if (path.endsWith('/jobs/claim')) reply = { job: (body.kinds as string[]).includes('attempt') ? job : { id: 'stop-job', kind: 'stop_attempt', fence: 1, leaseUntil: new Date(Date.now() + 60000).toISOString(), payload: { attemptId: 'attempt-1', reason: 'manual' } } };
    else if (path.endsWith('/interrupt')) reply = { taskStatus: 'paused' };
    else if (path.endsWith('/slots/acquire')) reserve(path.split('/').at(-3) ?? '', Number(body.fence));
    else if (path.endsWith('/process')) {
      expect(fake.calls()).toHaveLength(requests.filter(r => r.path.endsWith('/process')).length - 1);
      const hold = remote.get(path.split('/').at(-2) ?? '');
      if (hold) { hold.pgid = Number(body.processGroup); hold.slot_state = 'active'; }
    }
    else if (path.endsWith('/slots/release')) {
      const hold = remote.get(path.split('/').at(-3) ?? '');
      if (hold) hold.slot_state = 'none';
    }
    else if (path.endsWith('/release')) remote.delete(path.split('/').at(-2) ?? '');
    const response = reply === undefined ? new Response(null, { status: 204 }) : Response.json(reply);
    if (key) replay.set(key, response.clone());
    return response;
  } });
  const outbox = new Outbox(state, api);
  const sessions: { attemptId: string; agent: 'Codex' | 'Claude'; observed: number; reserved: number; state: 'ok' | 'unconfirmed'; children: number }[] = [];
  const heavy = new HeavySemaphore(1);
  const reporter = new ResourceReporter({ api, epoch: () => state.snapshot.epoch, heavy });
  await reporter.reportHost({ hostId: 'host', bootId: 'boot', cpu: 'fake', cores: 4, memGB: 16, swapGB: 0, diskFreeGB: 100, os: 'fake' });
  const options: ExecutionOptions = { home, identity: { hostId: 'host', bootId: 'boot' }, api, outbox, epoch: () => state.snapshot.epoch, ready: () => true, env: { PATH: process.env.PATH }, binaries: { Codex: fake.path, Claude: cliAgent === 'Claude' ? fake.path : '/never-claude' }, prepare: async () => { await prepare?.(); return { cwd: home, headSha: 'a'.repeat(40) }; }, budget: () => 2, sessions, heavy, canStart: (agent, slots, local) => reporter.canStart(agent, slots, local), ...(isolation ? { isolation: { name: 'fake', flags: () => [], wrap: l => l } } : {}) };
  const exec = new Execution(options);
  if (recovered) await exec.recover();
  return { home, exec, requests, fake, sessions, outbox, heavy, options, remote, state, api, reserve };
}

test.each(['verified', 'partial', 'unverified', 'missing', 'agent', 'version', 'model', 'options', 'unknown'] as const)('운영 앱 조립: 실제 조합 보고·%s 등급 대조·슬롯 계산(verified 주입 없음)', async mismatch => {
  const t = await setup();
  const directory = join(t.home, 'cli/codex/current/bin');
  await mkdir(directory, { recursive: true }); await symlink(t.fake.path, join(directory, 'codex'));
  const isolation = { name: 'fake', flags: () => [], wrap: <T>(l: T) => l };
  let version = mismatch === 'unknown' ? 'unknown' : '0.172.0';
  const app = new RunnerApp({ home: t.home, state: t.state, api: t.api, version: 'test', env: { PATH: process.env.PATH, API_KEY: 'never-report-secret' },
    warn: () => undefined, hostSources: nodeHostSources(), agentCallLimit: 30, cliRun: async () => ({ code: 0, stdout: version, stderr: '' }),
    cliRegistry: { latest: async () => '0.172.0', install: async () => undefined, probe: async () => undefined },
    execution: { prepare: t.options.prepare, isolation } });
  vi.spyOn(app, 'identity', 'get').mockReturnValue({ hostId: 'host', bootId: 'boot' });
  vi.spyOn(app.runner, 'ready', 'get').mockReturnValue(true);
  vi.spyOn(app.updater, 'applyPending').mockResolvedValue(undefined);
  const options = sessionOptions('Codex', isolation, 'new');
  app.runner.policy = { caps: { total: 6, Claude: 6, Codex: 6, heavy: 1, memReserveGB: 4 }, subagentBudget: { dev: 2, qa: 2 }, heartbeatSeconds: 60, inputCheckMinutes: 5,
    inputRecheck: 0, githubMode: 'gh', ci: { nightAt: '02:00', retry: 1, deployUrl: null, quarantined: [] }, claudeModels: [],
    cliGrades: mismatch === 'missing' ? [] : [{ agent: mismatch === 'agent' ? 'Claude' : 'Codex', version: mismatch === 'version' ? '0.167.0' : version, model: mismatch === 'model' ? 'other' : 'gpt-6.2-sol', options: mismatch === 'options' ? 'different' : options, grade: mismatch === 'partial' || mismatch === 'unverified' ? mismatch : 'verified' }] };
  await app.reporter.reportHost({ hostId: 'host', bootId: 'boot', cpu: 'fake', cores: 4, memGB: 16, swapGB: 0, diskFreeGB: 100, os: 'fake' });
  await app.execution.recover();
  const result = await app.execution.run(job);
  expect(result.reserved).toBe(mismatch === 'verified' ? 1 : 3);
  const reports = () => t.requests.filter(r => r.path.endsWith('/readiness') && r.body.cli);
  expect(reports()).toHaveLength(1);
  expect(reports()[0]?.body.cli).toEqual([{ agent: 'Codex', version, model: 'gpt-6.2-sol', options }]);
  expect(JSON.stringify(reports())).not.toContain('never-report-secret');
  expect(t.requests.findIndex(r => r.path.endsWith('/readiness'))).toBeLessThan(t.requests.findIndex(r => r.path.endsWith('/start')));
  await app.execution.run(job);
  expect(reports()).toHaveLength(1);
  if (mismatch === 'verified') {
    app.runner.policy.cliGrades = [];
    expect((await app.execution.run(job)).reserved).toBe(3);
    expect(reports()).toHaveLength(1);
    version = '0.173.0';
    expect((await app.execution.run(job)).reserved).toBe(3);
    expect(reports()).toHaveLength(2);
    expect((await app.execution.run(job, { resume: true })).reserved).toBe(3);
    expect(reports().at(-1)?.body.cli).toEqual([{ agent: 'Codex', version, model: 'gpt-6.2-sol', options: sessionOptions('Codex', isolation, 'resume') }]);
  }
});

test('실행 조합 보고 실패는 유료 호출·시도 없이 같은 job을 재대기열로 돌려주고 재시도할 수 있다', async () => {
  const t = await setup();
  t.reserve(job.id, job.fence);
  const ledger = new PaidCalls(t.home, 30, 'high'); t.options.paidCalls = ledger;
  t.options.verified = async () => { throw new CliReportError('report failed'); };
  await expect(t.exec.run(job)).rejects.toThrow('report failed');
  expect(t.requests.some(r => r.path.endsWith('/start'))).toBe(false);
  expect(t.requests.some(r => r.path.endsWith('/finish'))).toBe(false);
  expect(t.requests.find(r => r.path.endsWith('/return'))?.body).toMatchObject({ reason: 'cli_report', fence: job.fence });
  expect(t.fake.calls()).toEqual([]);
  expect(await ledger.used()).toBe(0);
  t.options.verified = () => true;
  expect((await t.exec.run(job)).ok).toBe(true);
  expect(await ledger.used()).toBe(1);
});

test('유료 호출 완료 뒤 updater의 조합 보고 실패는 결과와 정확한 장부를 보존한다', async () => {
  const t = await setup();
  const ledger = new PaidCalls(t.home, 30, 'high'); t.options.paidCalls = ledger;
  t.options.updater = { tryClaim: () => () => undefined, applyPending: async () => { throw new CliReportError('report failed after paid call'); } };
  let collected = false;
  const result = await t.exec.run(job, { complete: async output => { expect(output.ok).toBe(true); collected = true; } });
  expect(result.ok).toBe(true); expect(collected).toBe(true);
  expect(t.fake.calls()).toHaveLength(1);
  expect((await ledger.snapshot()).calls).toMatchObject([{ number: 1, result: 'succeeded', exitCode: 0 }]);
  expect(t.requests.some(r => r.path.endsWith('/interrupt') || r.path.endsWith('/return'))).toBe(false);
});

test('수정 요청 전 조합 보고 실패는 추가 호출 없이 원래 출력과 장부를 보존한다', async () => {
  const t = await setup({ lines: [{ type: 'thread.started', thread_id: 'thread-1' }, { type: 'item.completed', item: { type: 'agent_message', text: 'original result' } }, { type: 'turn.completed' }] });
  const ledger = new PaidCalls(t.home, 30, 'high'); t.options.paidCalls = ledger;
  const output = await t.exec.run(job);
  expect(output.text).toBe('original result');
  t.options.verified = async () => { throw new CliReportError('resume report failed'); };
  expect(await t.exec.followUp(job, t.state.snapshot.epoch, output, 'repair')).toEqual({ ok: false, code: null, text: output.text });
  expect(t.fake.calls()).toHaveLength(1);
  expect((await ledger.snapshot()).calls).toMatchObject([{ number: 1, result: 'succeeded' }]);
});

test('버전 대조부터 실행 종료까지 업데이트를 막고 gate 반환 뒤 대기 업데이트를 적용한다', async () => {
  const t = await setup();
  let held = false, applied = false;
  t.options.updater = { tryClaim: () => { held = true; return () => { held = false; }; }, applyPending: async () => { expect(held).toBe(false); applied = true; } };
  t.options.verified = async () => { expect(held).toBe(true); return true; };
  expect((await t.exec.run(job)).reserved).toBe(1);
  expect(applied).toBe(true);
});

test('기본 격리 거부는 start와 실제 CLI 실행 전에 멈춘다', async () => {
  const t = await setup({ isolation: false });
  await expect(t.exec.run(job)).rejects.toMatchObject({ code: 'isolation_undecided' });
  expect(t.requests.some(r => r.path.endsWith('/start'))).toBe(false);
  expect(t.fake.calls()).toEqual([]);
});

test('claim도 run과 같은 하위 Agent 예산을 포함해 canStart를 검사한다', async () => {
  const t = await setup();
  const slots: number[] = [];
  t.options.canStart = (_agent, requested) => { slots.push(requested); return requested === 1 ? { ok: true } : { ok: false, reason: 'limit' }; };
  expect(await t.exec.claim(6)).toMatchObject({ kind: 'stop_attempt' });
  expect(slots.length).toBeGreaterThan(0);
  expect(slots.every(value => value === 3)).toBe(true);
  expect(t.requests.find(r => r.path.endsWith('/jobs/claim'))?.body.kinds).toEqual(['stop_attempt']);
});

test('job 결합은 실제 출력 전달 뒤 확인하고 슬롯 반환 뒤 같은 임대 안에서 결과를 수집한다', async () => {
  const t = await setup({ lines: [
    { type: 'item.completed', item: { type: 'agent_message', text: '검증한 결과' } },
    { type: 'turn.completed' },
  ] });
  const events: string[] = [];
  const result = await t.exec.run(job, {
    prompt: '추가 지시 데이터',
    delivered: async () => { expect(t.fake.calls()).toHaveLength(1); events.push('delivered'); },
    complete: async output => {
      expect(t.requests.some(r => r.path.endsWith('/slots/release'))).toBe(true);
      expect(t.sessions).toEqual([]);
      expect(output.text).toBe('검증한 결과');
      events.push('complete');
    },
  });
  expect(result.ok).toBe(true);
  expect(events).toEqual(['delivered', 'complete']);
  expect(t.fake.calls()[0]?.stdin).toContain('추가 지시 데이터');
});

test('설치 실패면 시도를 만들지 않고 SUBAGENT_INSTALL_FAILED를 outbox에 남긴다', async () => {
  const t = await setup({ installBad: true });
  await expect(t.exec.run(job)).rejects.toMatchObject({ code: 'SUBAGENT_INSTALL_FAILED' });
  await t.outbox.flush();
  expect(t.requests.some(r => r.path.endsWith('/start'))).toBe(false);
  expect(t.requests.find(r => r.path.endsWith('/finish'))?.body).toMatchObject({ fence: 9, status: 'failed', error: { code: 'SUBAGENT_INSTALL_FAILED' } });
  expect(t.requests.find(r => r.path.endsWith('/release'))?.body).toMatchObject({ proof: { kind: 'no_process' } });
  expect(t.fake.calls()).toEqual([]);
});

test('설치 후 서버의 정의 버전 대조가 거절되어도 실제 CLI를 실행하지 않는다', async () => {
  const t = await setup({ startMismatch: true });
  await expect(t.exec.run(job)).rejects.toMatchObject({ status: 422, error: { code: 'SUBAGENT_INSTALL_FAILED' } });
  expect(t.fake.calls()).toEqual([]);
  expect(t.requests.find(r => r.path.endsWith('/finish'))?.body).toMatchObject({ status: 'failed', error: { code: 'SUBAGENT_INSTALL_FAILED' } });
});

test('start→process 순서를 지키고 예산을 지시문에 넣으며 같은 등급·작업 폴더에서만 CLI resume', async () => {
  const t = await setup();
  const first = await t.exec.run(job);
  expect(first.observation.state).toBe('ok');
  expect(first.reserved).toBe(3);
  expect(t.fake.calls()[0]?.stdin).toContain('동시 하위 Agent 예산: 0 (설정 예산 2');
  expect(t.requests.findIndex(r => r.path.endsWith('/start'))).toBeLessThan(t.requests.findIndex(r => r.path.endsWith('/process')));
  expect(t.sessions).toHaveLength(0);
  expect((await t.exec.launches.list()).every(r => r.completedAt)).toBe(true);
  await t.exec.run({ ...job, id: 'job-2', fence: 10 }, { resume: true });
  expect(t.fake.calls()[1]?.argv).toContain('resume');
  expect(t.fake.calls()[1]?.argv).toContain('thread-1');
  await t.outbox.flush();
  expect(t.requests.filter(r => r.path.endsWith('/slots/release')).every(r => (r.body.proof as { kind: string }).kind === 'group_empty')).toBe(true);
  expect([...new Map(t.requests.filter(r => r.path.endsWith('/start')).map(r => [r.key, r.body.fence])).values()]).toEqual([9, 10]);
}, 15000);

test('출력 단절은 수를 0으로 확정하지 않고 보수 예산을 유지한다', async () => {
  const t = await setup({ lines: [{ type: 'thread.started', thread_id: 'thread-1' }] });
  const result = await t.exec.run(job);
  expect(result.observation.state).toBe('unconfirmed');
  expect(result.reserved).toBe(3);
  expect(result.ok).toBe(false);
  await t.outbox.flush();
  expect(t.requests.find(r => r.path.endsWith('/status') && r.body.status === 'failed')?.body).toMatchObject({ status: 'failed', model: 'gpt-6.2-sol', effort: 'high', fence: 9 });
});

test('M5-01 호환: 배경 여부가 빠진 Claude 호출은 전경으로 추정하지 않고 보유를 유지한다', async () => {
  const t = await setup({ lines: [
    { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', name: 'Agent', id: 'call-1' }] } },
    { type: 'system', subtype: 'task_started', task_id: 'task-1', task_type: 'agent', tool_use_id: 'call-1' },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'call-1' }] } },
    { type: 'result', subtype: 'success', is_error: false },
  ] });
  t.options.binaries.Claude = t.fake.path;
  const result = await t.exec.run({ ...job, payload: { ...job.payload, agent: 'Claude' } });
  expect(result.observation).toMatchObject({ observed: 1, state: 'unconfirmed' });
  expect(result.reserved).toBe(3);
});

test('실제 사용 보고: Claude가 부른 하위 Agent 이름·횟수를 사후 보고에 싣는다(같은 호출은 한 번, 이름 없는 호출은 세지 않음)', async () => {
  const call = (id: string, input: object) => ({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', name: 'Agent', id, input }] } });
  const t = await setup({ lines: [
    call('call-1', { subagent_type: 'Explore', prompt: 'a' }),
    call('call-1', { subagent_type: 'Explore', prompt: 'a' }),
    call('call-2', { subagent_type: 'Explore', prompt: 'b' }),
    call('call-3', { subagent_type: 'db-migrator', prompt: 'c' }),
    call('call-4', { prompt: '이름 없음' }),
    { type: 'result', subtype: 'success', is_error: false },
  ] });
  t.options.binaries.Claude = t.fake.path;
  await t.exec.run({ ...job, payload: { ...job.payload, agent: 'Claude' } });
  await t.outbox.flush();
  const usage = t.requests.filter(r => r.path.endsWith('/subagent-usage'));
  expect(usage).toHaveLength(1);
  expect(usage[0]?.path).toBe('/api/runner/attempts/attempt-1/subagent-usage');
  expect(usage[0]?.body).toEqual({ fence: 9, confirm: 'partial', items: [
    { id: 'Explore', version: null, hash: null, count: 2 },
    { id: 'db-migrator', version: null, hash: null, count: 1 },
  ] });
});

test('실제 사용 보고: Codex 출력에는 이름이 없어 빈 목록(모름)을 보낸다', async () => {
  const t = await setup();
  await t.exec.run(job);
  await t.outbox.flush();
  expect(t.requests.find(r => r.path.endsWith('/subagent-usage'))?.body).toEqual({ fence: 9, confirm: 'partial', items: [] });
});

test.each([{ cwd: '/다른/폴더' }, { agent: 'Claude' }, { model: '다른-model' }, { effort: 'low' }])('CLI resume 로컬 조건이 달라지면 새 세션: %j', async change => {
  const t = await setup();
  await t.exec.run(job);
  const dir = join(t.home, 'state/sessions'), [name] = await readdir(dir);
  if (!name) throw new Error('세션 기록이 없습니다.');
  const path = join(dir, name);
  await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, 'utf8')) as object, ...change }));
  await t.exec.run({ ...job, id: 'next-job' }, { resume: true });
  expect(t.fake.calls()[1]?.argv).not.toContain('resume');
}, 15000);

test('실행 중 lease 만료는 스트림이 살아 있어도 그룹을 멈춘다', async () => {
  const t = await setup({ hang: true });
  // 임대 끝 5초 전(시계 역행 여유)에 멈추므로, 시작 뒤 약 1.5초에 멈추도록 6.5초 남은 임대를 준다.
  const result = await t.exec.run({ ...job, leaseUntil: new Date(Date.now() + 6500).toISOString() });
  expect(result.ok).toBe(false);
  expect(result.proof.kind).toBe('group_empty');
  expect(t.sessions).toEqual([]);
});

test('재시작 대조를 마친 뒤에만 attempt claim을 보내고 기본 격리에서는 받지 않는다', async () => {
  const t = await setup({ recovered: false });
  expect(await t.exec.claim(3)).toBeNull();
  expect(t.requests.some(r => r.path.endsWith('/jobs/claim'))).toBe(false);
  expect(await t.exec.recover()).toBe(true);
  expect(await t.exec.claim(3)).toMatchObject({ id: 'job', fence: 9 });
  const pending = await setup({ isolation: false });
  await pending.exec.recover();
  expect(await pending.exec.claim(3)).toBeNull();
});

test('보유 조회 통신이 끊겨도 종료 신호는 재시작 대조의 재시도를 끝낸다', async () => {
  const t = await setup({ recovered: false, holdsUnavailable: true });
  const controller = new AbortController();
  const recovering = t.exec.recover(undefined, controller.signal);
  setTimeout(() => controller.abort(), 20);
  await expect(recovering).rejects.toThrow();
}, 500);

test('관측 미확인은 새 세션을 막지만 중단 명령은 계속 받는다', async () => {
  const t = await setup();
  t.sessions.push({ attemptId: 'attempt-1', agent: 'Codex', observed: 2, reserved: 3, state: 'unconfirmed', children: 3 });
  expect(await t.exec.claim(10)).toMatchObject({ kind: 'stop_attempt' });
  expect(t.requests.find(r => r.path.endsWith('/jobs/claim'))?.body).toMatchObject({ kinds: ['stop_attempt'], capacity: 10 });
});

test('프로세스가 살아 있는 동안 stdout만 끊겨도 즉시 미확인으로 보유한다', async () => {
  const t = await setup({ hang: true, closeStdout: true, lines: [{ type: 'thread.started', thread_id: 'thread-1' }] });
  const running = t.exec.run(job);
  try {
    for (let i = 0; i < 100 && t.sessions[0]?.state !== 'unconfirmed'; i++) await sleep(10);
    expect(t.sessions[0]).toMatchObject({ state: 'unconfirmed', reserved: 3 });
    expect(await t.exec.claim(3)).toMatchObject({ kind: 'stop_attempt' });
  } finally { await t.exec.shutdown(); await running.catch(() => undefined); }
});

// M5·M7 통합 [제품 위험]: 이 PC의 벽시계는 약 32초마다 2.3초 뒤로 간다.
// Runner가 서버 임대 끝 시각을 자기 벽시계로 재므로, 시계가 뒤로 가면 서버가 임대를 끝낸 뒤에도 몇 초 더 일할 수 있다.
// 그래서 임대 끝 5초 전을 자기 마감으로 본다(여유 ≥ 시계 역행 폭).
test('임대가 시계 역행 여유(5초) 안에 끝나면 실제 실행과 start를 거부한다', async () => {
  const t = await setup();
  await expect(t.exec.run({ ...job, leaseUntil: new Date(Date.now() + 3000).toISOString() })).rejects.toThrow();
  expect(t.fake.calls()).toEqual([]);
  expect(t.requests.some(r => r.path.endsWith('/start'))).toBe(false);
});

test('임대가 이미 끝났으면 실제 실행과 start를 거부한다', async () => {
  const t = await setup();
  await expect(t.exec.run({ ...job, leaseUntil: '2020-01-01T00:00:00.000Z' })).rejects.toThrow();
  expect(t.fake.calls()).toEqual([]);
  expect(t.requests.some(r => r.path.endsWith('/start'))).toBe(false);
});

test('① 명령도 같은 HeavySemaphore와 acquire→process→release 절차를 사용한다', async () => {
  const t = await setup();
  const release = await t.heavy.acquire('다른 전체 테스트');
  const command = t.exec.command({ id: 'job', fence: 9, epoch: 0 }, 'Codex', { file: t.fake.path, args: [], cwd: t.home, env: {}, stdin: '명령' });
  await sleep(30);
  expect(t.fake.calls()).toEqual([]);
  expect(t.heavy.snapshot().waiting).toBe(1);
  release();
  expect((await command).code).toBe(0);
  expect(t.heavy.snapshot().running).toBe(0);
  expect(t.requests.filter(r => /slots\/acquire|\/process|slots\/release/.test(r.path)).map(r => r.path.split('/').slice(-2).join('/'))).toEqual(['slots/acquire', 'job/process', 'slots/release']);
});

test('① 명령도 임대가 유지되는지 확인한 뒤에만 실행한다', async () => {
  const t = await setup({ renewPast: true });
  await expect(t.exec.command({ id: 'job', fence: 9, epoch: 0 }, 'Codex', { file: t.fake.path, args: [], cwd: t.home, env: {}, stdin: '' })).rejects.toThrow('임대');
  expect(t.fake.calls()).toEqual([]);
  expect(t.heavy.snapshot().running).toBe(0);
});

test('실제 ① 어댑터에 명령의 stdout·stderr와 종료 코드를 함께 돌려준다', async () => {
  const t = await setup();
  installFakeCli(join(t.home, 'fake'), 'codex', { lines: ['검사 출력'], stderr: '검사 진단' });
  const output = await t.exec.command({ id: 'job', fence: 9, epoch: 0 }, 'Codex', { file: t.fake.path, args: [], cwd: t.home, env: {}, stdin: '' });
  expect(output).toMatchObject({ code: 0, stdout: '검사 출력\n', stderr: '검사 진단' });
});

test('세션용 하위 Agent 정의는 실행 중 유지하고 실제 ① 전에 소유 hash를 확인해 걷어 낸다', async () => {
  const t = await setup({ installGood: true });
  await t.exec.run(job, {
    delivered: async () => { expect(await readFile(join(t.home, '.codex/agents/helper.toml'), 'utf8')).toContain('instruction'); },
    complete: async () => {
      await expect(readFile(join(t.home, '.codex/agents/helper.toml'))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(readFile(join(t.home, '.codex/agents/.awbs-installed.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    },
  });
});

test('실행 중 중단은 그룹 종료 뒤 interrupt를 보고하고 새 시도는 다른 attemptId를 쓴다', async () => {
  const t = await setup({ hang: true });
  const running = t.exec.run(job);
  for (let i = 0; i < 100 && !t.fake.calls().length; i++) await sleep(10);
  expect(t.exec.stop('attempt-1')).toBe(true);
  const result = await running;
  expect(result.ok).toBe(false);
  expect(result.proof.kind).toBe('group_empty');
  await t.outbox.flush();
  expect(t.requests.find(r => r.path.endsWith('/interrupt'))?.body).toMatchObject({ fence: 9, reason: 'error' });
  expect(t.sessions).toEqual([]);
});

// 2026-11-30 운영: 개발은 성공했지만 결과 push가 GitHub 인증 실패로 멈췄고, 화면에는 「중단 사유 — error」만 보였다.
test('결과 처리(complete)가 GitHub 인증 실패로 멈추면 interrupt에 원인(github_auth)을 함께 보고한다(오류 원문은 보내지 않는다)', async () => {
  const t = await setup();
  const failure = new GitCommandError('git push 실패(종료 코드 128): 원격 저장소 인증 실패 — GitHub 연결·토큰과 저장소 접근 권한을 확인하세요.', 'auth');
  await expect(t.exec.run(job, { complete: async () => { throw failure; } })).rejects.toBe(failure);
  await t.outbox.flush();
  const body = t.requests.find(r => r.path.endsWith('/interrupt'))?.body;
  expect(body).toMatchObject({ fence: 9, reason: 'error', cause: 'github_auth' });
  expect(JSON.stringify(body)).not.toContain('push 실패');
});

// Codex 리뷰 P2-2: 자격 조회 실패·GitHub API 거절·통신 실패도 원인을 보고해야 화면이 할 일을 안내한다.
test.each([
  ['GitHub API 401', new GitHubError('인증 실패', 401, false), 'github_auth'],
  ['GitHub API 권한 부족 403', new GitHubError('권한 부족', 403, false), 'github_auth'],
  ['gh 로그인 토큰 없음', new CredentialError('gh 로그인 토큰을 읽지 못했습니다.'), 'github_auth'],
  ['GitHub API 통신 실패', new GitHubError('통신 실패', 0, true), 'github_network'],
])('결과 처리가 %s로 멈추면 interrupt에 원인을 보고한다', async (_name, failure, cause) => {
  const t = await setup();
  await expect(t.exec.run(job, { complete: async () => { throw failure; } })).rejects.toBe(failure);
  await t.outbox.flush();
  expect(t.requests.find(r => r.path.endsWith('/interrupt'))?.body).toMatchObject({ reason: 'error', cause });
});

test('호출량 제한(재시도하는 403·429)·서버 오류는 인증 원인으로 묶지 않는다', () => {
  expect(interruptCause(new GitHubError('호출량 제한', 403, true, 60))).toBeUndefined();
  expect(interruptCause(new GitHubError('호출량 제한', 429, true, 60))).toBeUndefined();
  expect(interruptCause(new GitHubError('서버 오류', 502, true))).toBeUndefined();
});

test('중단 원인 분류: 원인 사슬의 git 인증·연결 실패만 원인으로 보고, 그 밖에는 보내지 않는다', () => {
  expect(interruptCause(new Error('감쌈', { cause: new GitCommandError('x', 'network') }))).toBe('github_network');
  expect(interruptCause(new GitCommandError('x', 'other'))).toBeUndefined();
  expect(interruptCause(new Error('다른 오류'))).toBeUndefined();
  expect(interruptCause('문자열')).toBeUndefined();
});

test('같은 job을 동시에 두 번 실행해도 두 번째 CLI를 띄우지 않는다', async () => {
  const t = await setup({ hang: true });
  const first = t.exec.run(job);
  try {
    await expect(t.exec.run(job)).rejects.toThrow('이미 실행 중');
  } finally {
    await t.exec.shutdown();
    await first.catch(() => undefined);
  }
  expect(t.fake.calls().length).toBeLessThanOrEqual(1);
});

test('review: 먼저 받은 job도 관측 미확인 뒤에는 새 실행을 시작하지 않아야 한다', async () => {
  const t = await setup({ hang: true, closeStdout: true, lines: [{ type: 'thread.started', thread_id: 'thread-1' }] });
  const first = t.exec.run(job);
  let second: Promise<unknown> | undefined;
  try {
    for (let i = 0; i < 100 && t.sessions[0]?.state !== 'unconfirmed'; i++) await sleep(10);
    expect(t.sessions[0]?.state).toBe('unconfirmed');
    second = t.exec.run({ ...job, id: 'already-claimed-job-2', fence: 10 });
    await expect(second).rejects.toThrow('unconfirmed_session');
    console.log(JSON.stringify({ unconfirmedBeforeSecondRun: true, actualCliStarts: t.fake.calls().length }));
    expect(t.fake.calls()).toHaveLength(1);
  } finally {
    await t.exec.shutdown(); await first.catch(() => undefined); await second?.catch(() => undefined);
  }
});

test('review: 서버 보유가 없는 완료 기록의 pgid 재사용은 새 Runner를 막지 않아야 한다', async () => {
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const t = await setup({ recovered: false });
  const other = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { detached: true, stdio: 'ignore' });
  try {
    await once(other, 'spawn');
    const record = await t.exec.launches.create({ id: 'finished-job', fence: 1, epoch: 0 });
    // 이미 완료한 과거 launch의 pgid가 이후 관계없는 프로세스에 재사용된 상황.
    record.pgid = other.pid ?? 0; record.startTime = '0';
    await t.exec.launches.save(record);
    const recovered = await t.exec.recover();
    expect(process.kill(other.pid ?? 0, 0)).toBe(true);
    expect(recovered).toBe(true);
  } finally {
    const exited = once(other, 'exit'); other.kill('SIGKILL'); await exited;
  }
});

test('review: 비동기 준비도 자리를 먼저 예약해 동시 상한을 넘지 않는다', async () => {
  const gate = Promise.withResolvers<undefined>();
  const t = await setup({ prepare: () => gate.promise });
  const first = t.exec.run(job), second = t.exec.run({ ...job, id: 'second' });
  try {
    await expect(t.exec.run({ ...job, id: 'third' })).rejects.toThrow('limit');
    expect(t.fake.calls()).toEqual([]);
  } finally { gate.resolve(undefined); await t.exec.shutdown(); await Promise.allSettled([first, second]); }
});

test('review: 준비 중 생긴 미확인을 start 직전에 다시 검사한다', async () => {
  const entered = Promise.withResolvers<undefined>(), gate = Promise.withResolvers<undefined>();
  const t = await setup({ prepare: () => { entered.resolve(undefined); return gate.promise; } });
  const running = t.exec.run(job);
  await entered.promise;
  t.sessions.push({ attemptId: 'other', agent: 'Codex', observed: 0, reserved: 1, state: 'unconfirmed', children: 1 });
  gate.resolve(undefined);
  await expect(running).rejects.toThrow('unconfirmed_session');
  expect(t.requests.some(r => r.path.endsWith('/start'))).toBe(false);
  expect(t.fake.calls()).toEqual([]);
});

test('review: 완료된 launch는 보유 없는 재시작 대조에서 제외한다', async () => {
  const t = await setup();
  await t.exec.run(job);
  const records = await t.exec.launches.list();
  expect(records.every(r => r.completedAt)).toBe(true);
  t.remote.clear();
  const record = records.find(r => r.pgid !== null);
  if (!record) throw new Error('실행 기록이 없습니다.');
  record.pgid = process.pid; record.startTime = '0';
  await t.exec.launches.save(record);
  expect(await t.exec.recover()).toBe(true);
});

test('review: process 응답을 기다리는 사이 생긴 미확인도 실행 허가를 막는다', async () => {
  const t = await setup();
  const api = t.options.api;
  t.options.api = async (operation, request) => {
    const response = await api(operation, request);
    if (operation === 'reportJobProcess') t.sessions.push({ attemptId: 'other', agent: 'Codex', observed: 0, reserved: 1, state: 'unconfirmed', children: 1 });
    return response;
  };
  await expect(t.exec.run(job)).rejects.toThrow('unconfirmed_session');
  expect(t.fake.calls()).toEqual([]);
});

test('review2: ① 명령도 최신 로컬 미확인을 보고 실행을 보류해야 한다', async () => {
  const t = await setup();
  t.sessions.push({ attemptId: 'other', agent: 'Codex', observed: 2, reserved: 3, state: 'unconfirmed', children: 3 });
  const denied = t.options.canStart('Codex', 1, t.sessions);
  expect(denied).toMatchObject({ ok: false, reason: 'unconfirmed_session' });
  await expect(t.exec.command({ id: 'job', fence: 9, epoch: 0 }, 'Codex', { file: t.fake.path, args: [], cwd: t.home, env: {}, stdin: '① 검사' })).rejects.toThrow('unconfirmed_session');
  expect(t.fake.calls()).toHaveLength(0);
});

test('review2: 무거운 번호표를 기다리다 미확인이 생기면 명령 슬롯도 예약하지 않는다', async () => {
  const t = await setup();
  const release = await t.heavy.acquire('다른 작업');
  const command = t.exec.command({ id: 'job', fence: 9, epoch: 0 }, 'Codex', { file: t.fake.path, args: [], cwd: t.home, env: {}, stdin: '' });
  const rejected = expect(command).rejects.toThrow('unconfirmed_session');
  try {
    for (let i = 0; i < 100 && t.heavy.snapshot().waiting !== 1; i++) await sleep(10);
    expect(t.heavy.snapshot().waiting).toBe(1);
    t.sessions.push({ attemptId: 'other', agent: 'Codex', observed: 0, reserved: 1, state: 'unconfirmed', children: 1 });
  } finally { release(); }
  await rejected;
  expect(t.requests.some(r => r.path.endsWith('/slots/acquire'))).toBe(false);
  expect(t.fake.calls()).toEqual([]);
  expect(t.heavy.snapshot().running).toBe(0);
});

test('review2: process 응답 뒤 명령 거부도 종료 증명으로 슬롯을 반환한다', async () => {
  const t = await setup();
  const api = t.options.api;
  t.options.api = async (operation, request) => {
    const response = await api(operation, request);
    if (operation === 'reportJobProcess') t.sessions.push({ attemptId: 'other', agent: 'Codex', observed: 0, reserved: 1, state: 'unconfirmed', children: 1 });
    return response;
  };
  await expect(t.exec.command({ id: 'job', fence: 9, epoch: 0 }, 'Codex', { file: t.fake.path, args: [], cwd: t.home, env: {}, stdin: '' })).rejects.toThrow('unconfirmed_session');
  expect(t.fake.calls()).toEqual([]);
  expect(t.requests.find(r => r.path.endsWith('/slots/release'))?.body).toMatchObject({ proof: { kind: 'group_empty' } });
  expect((await t.exec.launches.list()).every(r => r.completedAt)).toBe(true);
  expect(t.heavy.snapshot().running).toBe(0);
});

test('review2: 준비 중인 명령도 세션과 같은 로컬 자리를 예약한다', async () => {
  const t = await setup();
  t.sessions.push({ attemptId: 'other', agent: 'Codex', observed: 2, reserved: 3, state: 'ok', children: 3 });
  const release = await t.heavy.acquire('다른 작업');
  const controller = new AbortController();
  const command = t.exec.command({ id: 'command', fence: 9, epoch: 0 }, 'Codex', { file: t.fake.path, args: [], cwd: t.home, env: {}, stdin: '' }, controller.signal);
  const ended = command.catch(() => undefined);
  try {
    for (let i = 0; i < 100 && t.heavy.snapshot().waiting !== 1; i++) await sleep(10);
    expect(t.heavy.snapshot().waiting).toBe(1);
    await expect(t.exec.run(job)).rejects.toThrow('limit');
  } finally { controller.abort(); release(); await ended; await t.exec.shutdown(); }
  expect(t.fake.calls()).toEqual([]);
});

test('review2: 명령 기록이 사라지면 과거 완료 기록으로 해제하지 않고 미확인 예약을 유지한다', async () => {
  const t = await setup();
  await t.exec.run(job);
  const api = t.options.api;
  t.options.api = async (operation, request) => {
    const response = await api(operation, request);
    if (operation === 'reportJobProcess') {
      const record = (await t.exec.launches.list()).find(r => !r.completedAt && r.pgid !== null);
      if (!record) throw new Error('진행 중인 명령 기록이 없습니다.');
      await rm(join(t.exec.launches.directory, `${record.launchId}.json`));
    }
    return response;
  };
  await expect(t.exec.command({ id: job.id, fence: job.fence, epoch: 0 }, 'Codex', { file: t.fake.path, args: [], cwd: t.home, env: {}, stdin: '' })).rejects.toThrow();
  expect(t.heavy.snapshot().running).toBe(1);
  expect(await t.exec.claim(6)).toMatchObject({ kind: 'stop_attempt' });
}, 15000);


test('review3: 등록 거부는 서버의 no_process와 로컬 그룹 종료를 각각 확인한다', async () => {
  const t = await setup();
  const api = t.options.api;
  const denied = new ApiError('reportJobProcess', 409, { code: 'LEASE_LOST', message: '임대 만료', action: '정리', fix: '다시 받기', errors: [], details: {}, requestId: 'fake' }, null);
  t.options.api = async (operation, request) => {
    if (operation === 'reportJobProcess') throw denied;
    return api(operation, request);
  };
  await expect(t.exec.command({ id: job.id, fence: job.fence, epoch: 0 }, 'Codex', { file: t.fake.path, args: [], cwd: t.home, env: {}, stdin: '' })).rejects.toBe(denied);
  expect(t.requests.find(r => r.path.endsWith('/slots/release'))?.body).toMatchObject({ proof: { kind: 'no_process' } });
  expect(t.fake.calls()).toEqual([]);
  expect((await t.exec.launches.list()).every(r => r.completedAt)).toBe(true);
  expect(t.heavy.snapshot().running).toBe(0);
});

test('M8 전 연결: 실행 직전 격리 재확인이 실패하면 start·CLI 전에 멈추고 이후 claim도 받지 않는다', async () => {
  const t = await setup();
  let checks = 0;
  t.options.recheckIsolation = async () => { checks += 1; return undefined; };
  await expect(t.exec.run(job)).rejects.toMatchObject({ code: 'isolation_undecided' });
  expect(checks).toBe(1);
  expect(t.requests.some(r => r.path.endsWith('/start'))).toBe(false);
  expect(t.fake.calls()).toEqual([]);
  expect(t.exec.isolation).toBeUndefined();
  expect(await t.exec.claim(6)).toBeNull();
});

test('M8 전 연결: 재확인이 돌려준 계층으로 이번 실행을 감싼다(setIsolation으로 바꾼 계층도 같다)', async () => {
  const t = await setup();
  const wrapped: string[] = [];
  const layer = { name: 'rechecked', flags: () => [], wrap: (l: Parameters<NonNullable<ExecutionOptions['isolation']>['wrap']>[0]) => { wrapped.push(l.file); return l; } };
  t.options.recheckIsolation = async () => layer;
  const result = await t.exec.run(job);
  expect(result.ok).toBe(true);
  expect(wrapped).toEqual([t.fake.path]);
  expect(t.exec.isolation).toBe(layer);
  t.exec.setIsolation(undefined);
  delete t.options.recheckIsolation;
  expect(await t.exec.claim(6)).toBeNull();
});


test('시도 유료 호출은 실행 직전 차감하고 장부·실제 CLI 횟수가 같으며 두 번째 호출을 막는다', async () => {
  const t = await setup(); t.options.budget = () => 0;
  t.options.paidCalls = new PaidCalls(t.home, 1);
  const first = await t.exec.run(job);
  expect(first.ok).toBe(true);
  expect(t.fake.calls()).toHaveLength(1);
  expect(await t.options.paidCalls.snapshot()).toMatchObject({ used: 1, calls: [
    { number: 1, job: { id: job.id, fence: job.fence, epoch: 0 }, agent: 'Codex', model: 'gpt-6.2-sol', effort: 'high', result: 'succeeded', exitCode: 0, at: expect.any(String), finishedAt: expect.any(String) },
  ] });
  await expect(t.exec.run(job)).rejects.toThrow('AGENT_CALL_LIMIT');
  expect(t.fake.calls()).toHaveLength(1);
  expect(await t.options.paidCalls.used()).toBe(1);
});

test.each((['Codex', 'Claude'] as const).flatMap(agent => [false, true].map(enabled => ({ agent, enabled }))))('owner 설정 $enabled·$agent 지정 정의가 있어도 안전 경계 검증 전에는 하위 Agent를 차단한다', async ({ agent, enabled }) => {
  const lines = agent === 'Claude' ? [{ type: 'result', subtype: 'success', is_error: false, result: '완료' }] : [
    { type: 'thread.started', thread_id: 'thread-1' },
    { type: 'turn.completed' },
  ];
  const t = await setup({ installGood: enabled, cliAgent: agent, lines });
  t.options.paidCalls = new PaidCalls(t.home, 1);
  const result = await t.exec.run({ ...job, payload: { ...job.payload, agent } });
  expect(result.ok).toBe(true);
  expect(t.fake.calls()).toHaveLength(1);
  expect(t.fake.calls()[0]?.argv.includes(agent === 'Codex' ? 'features.multi_agent=false' : 'Agent,Task')).toBe(true);
  if (agent === 'Codex') {
    expect(t.fake.calls()[0]?.argv).toContain('features.multi_agent_v2=false');
    expect(t.fake.calls()[0]?.argv).toContain('agents.enabled=false');
  }
  expect(await t.options.paidCalls.used()).toBe(1);
  expect(t.requests.find(r => r.path.endsWith('/start'))?.body.installedSubagents).toHaveLength(enabled ? 1 : 0);
});

test('Planning 명령도 가린 실행 기록과 호출 메타데이터를 남기며 실패 출력도 보존한다', async () => {
  const secret = 'known-secret-value-123456';
  const t = await setup({ lines: [
    { type: 'thread.started', thread_id: 'thread-1' },
    { type: 'item.completed', item: { type: 'agent_message', text: `맨 값 ${secret} 끝` } },
    { type: 'turn.failed', error: { message: '실패' } },
  ] });
  t.options.env.AWBS_TOKEN = secret;
  t.options.paidCalls = new PaidCalls(t.home, 1);
  await t.exec.agent({ id: 'analysis', fence: 1, epoch: 0 }, 'Codex', { cwd: t.home, model: 'gpt-6.2-sol', effort: 'high', prompt: 'fake' });
  const files = await readdir(join(t.home, 'transcripts'));
  expect(files).toHaveLength(1);
  if (!files[0]) throw new Error('transcript가 없습니다.');
  const saved = await readFile(join(t.home, 'transcripts', files[0]), 'utf8');
  expect(saved).toContain('runner_call');
  expect(saved).toContain('analysis');
  expect(saved).toContain('turn.failed');
  expect(saved).toContain('[REDACTED]');
  expect(saved).not.toContain(secret);
});

test.each(['Codex', 'Claude'] as const)('%s: 예산을 설정해도 현재 유효 상한 0을 넘는 생성이 보이면 그룹을 중단하고 성공하지 않는다', async agent => {
  const lines = agent === 'Codex' ? [
    { type: 'thread.started', thread_id: 'thread-1' },
    { type: 'item.completed', item: { type: 'collab_tool_call', tool: 'spawn_agent', sender_thread_id: 'thread-1', receiver_thread_ids: ['child-1'], status: 'completed' } },
  ] : [
    { type: 'system', subtype: 'init', session_id: 'session-1' },
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'call-1', name: 'Agent', input: { subagent_type: 'rogue', model: 'unapproved', effort: 'max', prompt: '금지' } }] } },
  ];
  const t = await setup({ cliAgent: agent, installGood: true, lines, hang: true });
  t.options.budget = () => 1;
  t.options.paidCalls = new PaidCalls(t.home, 2);
  const result = await t.exec.run({ ...job, payload: { ...job.payload, agent } });
  expect(result.ok).toBe(false);
  expect(t.requests.some(r => r.path.endsWith('/interrupt'))).toBe(true);
  expect(t.sessions).toEqual([]);
  expect(t.remote.size).toBe(0);
  expect(await t.options.paidCalls.snapshot()).toMatchObject({ used: 1, calls: [{ result: 'cancelled' }] });
  const planning = await t.exec.agent({ id: 'analysis', fence: 1, epoch: 0 }, agent, { cwd: t.home, model: 'gpt-6.2-sol', effort: 'high', prompt: 'fake' });
  expect(planning.code).not.toBe(0);
  expect(t.remote.get('analysis')?.slot_state).toBe('none');
  expect(await t.options.paidCalls.snapshot()).toMatchObject({ used: 2, calls: [{ result: 'cancelled' }, { result: 'cancelled' }] });
});

test('Planning이 금지된 생성을 내고 즉시 정상 종료해도 성공 코드로 돌려주지 않는다', async () => {
  const t = await setup({ lines: [
    { type: 'thread.started', thread_id: 'thread-1' },
    { type: 'item.completed', item: { type: 'collab_tool_call', tool: 'spawn_agent', sender_thread_id: 'thread-1', receiver_thread_ids: ['child-1'], status: 'completed' } },
    { type: 'item.completed', item: { type: 'agent_message', text: '{"summary":"금지","items":[]}' } },
    { type: 'turn.completed' },
  ] });
  t.options.paidCalls = new PaidCalls(t.home, 1);
  const result = await t.exec.agent({ id: 'analysis', fence: 1, epoch: 0 }, 'Codex', { cwd: t.home, model: 'gpt-6.2-sol', effort: 'high', prompt: 'fake' });
  expect(result.code).not.toBe(0);
  expect(await t.options.paidCalls.snapshot()).toMatchObject({ used: 1, calls: [{ result: 'cancelled' }] });
});

test.each(['agent', 'local_agent', 'local_bash'])('Claude task_started(%s)만 있으면 하위 Agent만 중단하고 Bash는 계속한다', async taskType => {
  const t = await setup({ cliAgent: 'Claude', lines: [
    { type: 'system', subtype: 'init', session_id: 'session-1' },
    { type: 'system', subtype: 'task_started', task_id: 'child', task_type: taskType, tool_use_id: 'missing' },
    { type: 'result', subtype: 'success', is_error: false, result: '완료' },
  ] });
  const result = await t.exec.run({ ...job, payload: { ...job.payload, agent: 'Claude' } });
  expect(result.ok).toBe(taskType === 'local_bash');
  expect(t.requests.some(r => r.path.endsWith('/interrupt'))).toBe(taskType !== 'local_bash');
  const planning = await t.exec.agent({ id: 'analysis', fence: 1, epoch: 0 }, 'Claude', { cwd: t.home, model: 'fake-claude', effort: 'high', prompt: 'fake' });
  expect(planning.code === 0).toBe(taskType === 'local_bash');
});

test('시도 준비 실패·시작 전 취소는 유료 호출을 차감하지 않는다', async () => {
  const t = await setup({ prepare: async () => { throw new Error('준비 실패'); } });
  t.options.paidCalls = new PaidCalls(t.home, 1);
  await expect(t.exec.run(job)).rejects.toThrow('준비 실패');
  expect(await t.options.paidCalls.used()).toBe(0);
  expect(t.fake.calls()).toHaveLength(0);
  const controller = new AbortController(); controller.abort();
  await expect(t.exec.run(job, { signal: controller.signal })).rejects.toThrow();
  expect(await t.options.paidCalls.used()).toBe(0);
});

test('유료 명령은 heavy 슬롯 대기 중 취소되면 사용량을 소비하지 않는다', async () => {
  const t = await setup(); t.options.paidCalls = new PaidCalls(t.home, 1);
  const release = await t.heavy.acquire('other');
  const controller = new AbortController();
  const command = t.exec.agent({ id: 'analysis', fence: 1, epoch: 0 }, 'Codex', { cwd: t.home, model: 'gpt-6.2-sol', effort: 'high', prompt: 'fake' }, controller.signal);
  await expect.poll(() => t.requests.some(request => request.path.endsWith('/renew'))).toBe(true);
  expect(await t.options.paidCalls.used()).toBe(0);
  controller.abort(); await expect(command).rejects.toThrow(); release();
  expect(await t.options.paidCalls.used()).toBe(0);
  expect(t.fake.calls()).toHaveLength(0);
});

test('시도 실행 뒤 취소는 이미 허가한 호출을 돌려주지 않고 cancelled로 남긴다', async () => {
  const t = await setup({ hang: true }); t.options.budget = () => 0;
  t.options.paidCalls = new PaidCalls(t.home, 1);
  const controller = new AbortController(), attempt = t.exec.run(job, { signal: controller.signal });
  await expect.poll(() => t.fake.calls().length).toBe(1);
  controller.abort(); await attempt.catch(() => undefined);
  expect(await t.options.paidCalls.snapshot()).toMatchObject({ used: 1, calls: [{ result: 'cancelled' }] });
});

// 2026-11-30 운영: Runner가 남은 사용량을 한 번도 보고하지 않아 서버가 실행을 늘 거부했다(UsageTracker.update를 부르는 곳이 없었음).
const rateLimitLine = (utilization: number) => ({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', resetsAt: 1796558400, rateLimitType: 'seven_day',
  unifiedWindows: { seven_day: { utilization, resetsAt: 1796558400, status: 'allowed' } } } });

test('사용량 보고: 시도 세션의 Claude rate_limit_event를 UsageTracker로 모아 POST /runner/usage로 보낸다', async () => {
  const t = await setup({ cliAgent: 'Claude', lines: [rateLimitLine(0.1), { type: 'result', subtype: 'success', is_error: false, result: '끝' }, rateLimitLine(0.25)] });
  const tracker = new UsageTracker();
  t.options.usage = (agent, reading) => { tracker.update(agent, reading); };
  await t.exec.run({ ...job, payload: { ...job.payload, agent: 'Claude' } });
  const reporter = new ResourceReporter({ api: t.api, epoch: () => t.state.snapshot.epoch, heavy: t.heavy });
  await reporter.reportUsage(tracker);
  expect(t.requests.filter(r => r.path.endsWith('/runner/usage')).map(r => r.body)).toEqual([
    { agent: 'Claude', remainPct: 75, resetAt: new Date(1796558400 * 1000).toISOString() },
  ]);
});

test('사용량 보고: Planning 명령(유료 호출)의 rate_limit_event도 넘기고, 넘기기 실패는 실행 결과를 바꾸지 않는다', async () => {
  const t = await setup({ cliAgent: 'Claude', lines: [rateLimitLine(0.5), { type: 'result', subtype: 'success', is_error: false, result: '{}' }] });
  t.options.paidCalls = new PaidCalls(t.home, 2);
  const seen: unknown[] = [];
  t.options.usage = (agent, reading) => { seen.push({ agent, ...reading }); throw new RangeError('시험: 값 거부'); };
  const result = await t.exec.agent({ id: 'analysis', fence: 1, epoch: 0 }, 'Claude', { cwd: t.home, model: 'claude-opus-5-5', effort: 'high', prompt: 'fake' });
  expect(result.code).toBe(0);
  expect(seen).toEqual([{ agent: 'Claude', remainPct: 50, resetAt: new Date(1796558400 * 1000) }]);
});

test('사용량 보고: Codex 출력에는 남은 사용량이 없어 아무것도 넘기지 않는다(모름 — 서버는 막지 않는다)', async () => {
  const t = await setup();
  const seen: unknown[] = [];
  t.options.usage = (...args) => { seen.push(args); };
  await t.exec.run(job);
  expect(seen).toEqual([]);
});

test('사용량 보고(운영 앱 조립): 앱의 Execution이 Claude 사용량을 app.usage에 모으고 주기 보고가 보낸다', async () => {
  const t = await setup({ cliAgent: 'Claude', lines: [rateLimitLine(0.4), { type: 'result', subtype: 'success', is_error: false, result: '끝' }] });
  const directory = join(t.home, 'cli/claude/current/bin');
  await mkdir(directory, { recursive: true }); await symlink(t.fake.path, join(directory, 'claude'));
  const isolation = { name: 'fake', flags: () => [], wrap: <T>(l: T) => l };
  const app = new RunnerApp({ home: t.home, state: t.state, api: t.api, version: 'test', env: { PATH: process.env.PATH },
    warn: () => undefined, hostSources: nodeHostSources(), agentCallLimit: 30, cliRun: async () => ({ code: 0, stdout: '2.1.332', stderr: '' }),
    cliRegistry: { latest: async () => '2.1.332', install: async () => undefined, probe: async () => undefined },
    execution: { prepare: t.options.prepare, isolation } });
  vi.spyOn(app, 'identity', 'get').mockReturnValue({ hostId: 'host', bootId: 'boot' });
  vi.spyOn(app.runner, 'ready', 'get').mockReturnValue(true);
  vi.spyOn(app.updater, 'applyPending').mockResolvedValue(undefined);
  app.runner.policy = { caps: { total: 6, Claude: 6, Codex: 6, heavy: 1, memReserveGB: 4 }, subagentBudget: { dev: 2, qa: 2 }, heartbeatSeconds: 60, inputCheckMinutes: 5,
    inputRecheck: 0, githubMode: 'gh', ci: { nightAt: '02:00', retry: 1, deployUrl: null, quarantined: [] }, claudeModels: [], cliGrades: [] };
  await app.reporter.reportHost({ hostId: 'host', bootId: 'boot', cpu: 'fake', cores: 4, memGB: 16, swapGB: 0, diskFreeGB: 100, os: 'fake' });
  await app.execution.recover();
  await app.execution.run({ ...job, payload: { ...job.payload, agent: 'Claude' } });
  await app.reporter.reportUsage(app.usage);
  expect(t.requests.filter(r => r.path.endsWith('/runner/usage')).map(r => r.body)).toEqual([
    { agent: 'Claude', remainPct: 60, resetAt: new Date(1796558400 * 1000).toISOString() },
  ]);
});

test('Codex 교차 리뷰 2: 범위 밖 리셋 시각이 든 rate_limit_event가 있어도 시도는 성공하고 사용량 숫자만 넘긴다', async () => {
  const bad = { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', resetsAt: 1e308, unifiedWindows: { seven_day: { utilization: 0.3, resetsAt: 10000000000000, status: 'allowed' } } } };
  const t = await setup({ cliAgent: 'Claude', lines: [bad, { type: 'result', subtype: 'success', is_error: false, result: '끝' }] });
  const seen: unknown[] = [];
  t.options.usage = (agent, reading) => { seen.push({ agent, ...reading }); };
  const result = await t.exec.run({ ...job, payload: { ...job.payload, agent: 'Claude' } });
  expect(result.code).toBe(0);
  expect(seen).toEqual([{ agent: 'Claude', remainPct: 70 }]);
});

test.each(['five_hour 먼저', 'seven_day 먼저'])('Codex 재리뷰: 두 창이 모두 0%%면 순서와 무관하게 가장 늦은 리셋으로 /runner/usage를 보낸다(%s)', async (order) => {
  const five = { status: 'rejected', resetsAt: 1796000000 }, seven = { status: 'rejected', resetsAt: 1796558400 };
  const windows = order === 'five_hour 먼저' ? { five_hour: five, seven_day: seven } : { seven_day: seven, five_hour: five };
  const t = await setup({ cliAgent: 'Claude', lines: [{ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1796000000, unifiedWindows: windows } },
    { type: 'result', subtype: 'success', is_error: false, result: '끝' }] });
  const tracker = new UsageTracker();
  t.options.usage = (agent, reading) => { tracker.update(agent, reading); };
  await t.exec.run({ ...job, payload: { ...job.payload, agent: 'Claude' } });
  await new ResourceReporter({ api: t.api, epoch: () => t.state.snapshot.epoch, heavy: t.heavy }).reportUsage(tracker);
  expect(t.requests.filter(r => r.path.endsWith('/runner/usage')).map(r => r.body)).toEqual([
    { agent: 'Claude', remainPct: 0, resetAt: new Date(1796558400 * 1000).toISOString() },
  ]);
});

/*
 * M8-04 끝 관측(2026-11-30 운영 버그): 주기 보고(60초)보다 짧은 시도도 관측이 남게, 출력이 끝나면 시도마다 한 번 보낸다.
 * observed는 시도 중 최댓값(peak), state는 끊김 여부다. 세션을 주기 보고 목록에서 뺀 뒤 outbox로 보낸다.
 */
const finals = (t: Awaited<ReturnType<typeof setup>>) => t.requests.filter(r => r.path.endsWith('/observation'));

test('끝 관측: 짧은 정상 시도도 슬롯 반환 뒤 끝 관측을 정확히 한 번 보낸다(0·ok)', async () => {
  const t = await setup();
  let listed: number | undefined;
  const enqueue = t.outbox.enqueue.bind(t.outbox);
  vi.spyOn(t.outbox, 'enqueue').mockImplementation(async (operation, request) => {
    if (operation === 'reportAttemptObservation') listed = t.sessions.length;
    return enqueue(operation, request as never);
  });
  const result = await t.exec.run(job);
  expect(result.ok).toBe(true);
  await t.outbox.flush();
  expect(finals(t)).toHaveLength(1);
  expect(finals(t)[0]).toMatchObject({ path: '/api/runner/attempts/attempt-1/observation', body: { fence: 9, observed: 0, state: 'ok', at: expect.any(String) } });
  expect(finals(t)[0]?.key).toEqual(expect.any(String));
  // 보낼 때 이미 주기 보고 목록에서 빠져 있다(늦은 주기 보고가 끝 관측 뒤에 같은 시도를 싣지 않게).
  expect(listed).toBe(0);
  expect(t.requests.findIndex(r => r.path.endsWith('/slots/release'))).toBeLessThan(t.requests.findIndex(r => r.path.endsWith('/observation')));
});

test('끝 관측: 결과 없이 출력이 끊기면 unconfirmed로 보낸다', async () => {
  const t = await setup({ lines: [{ type: 'thread.started', thread_id: 'thread-1' }] });
  await t.exec.run(job);
  await t.outbox.flush();
  expect(finals(t).map(r => r.body)).toEqual([{ fence: 9, observed: 0, state: 'unconfirmed', at: expect.any(String) }]);
});

test('끝 관측: observed는 끝 순간의 수가 아니라 시도 중 최댓값(peak)이다', async () => {
  const t = await setup({ cliAgent: 'Claude', lines: [
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Agent', id: 'tool-A', input: {} }] } },
    { type: 'system', subtype: 'task_started', task_id: 'task-A', task_type: 'local_agent', tool_use_id: 'tool-A', run_id: '001', is_backgrounded: true },
    { type: 'system', subtype: 'task_notification', task_id: 'task-A', tool_use_id: 'tool-A', run_id: '001', status: 'completed' },
    { type: 'result', subtype: 'success', is_error: false },
  ] });
  const result = await t.exec.run({ ...job, payload: { ...job.payload, agent: 'Claude' } });
  await t.outbox.flush();
  expect(result.observation).toMatchObject({ observed: 0, peak: 1 });
  expect(finals(t).map(r => r.body)).toEqual([{ fence: 9, observed: 1, state: result.observation.state, at: expect.any(String) }]);
});

test('끝 관측: 중단(stop)·결과 처리 실패에서도 한 번만 보낸다', async () => {
  const t = await setup({ hang: true });
  const running = t.exec.run(job);
  for (let i = 0; i < 100 && !t.fake.calls().length; i++) await sleep(10);
  expect(t.exec.stop('attempt-1')).toBe(true);
  await running;
  await t.outbox.flush();
  expect(finals(t)).toHaveLength(1);
  expect(finals(t)[0]?.path).toBe('/api/runner/attempts/attempt-1/observation');
  const u = await setup();
  const failure = new Error('결과 처리 실패');
  await expect(u.exec.run(job, { complete: async () => { throw failure; } })).rejects.toBe(failure);
  await u.outbox.flush();
  expect(finals(u)).toHaveLength(1);
  expect(u.requests.some(r => r.path.endsWith('/interrupt'))).toBe(true);
});

test('끝 관측: CLI를 띄운 뒤 오류로 빠져나와도 끊김(unconfirmed)으로 보낸다', async () => {
  const t = await setup({ hang: true });
  const api = t.options.api;
  t.options.api = (async (operation: string, request: never) => {
    if (operation === 'reportJobProcess') { await api(operation as never, request); throw new Error('process 보고 뒤 오류'); }
    return api(operation as never, request);
  }) as typeof api;
  const exec = new Execution(t.options);
  await exec.recover();
  await expect(exec.run(job)).rejects.toThrow('process 보고 뒤 오류');
  await t.outbox.flush();
  expect(finals(t).map(r => r.body)).toEqual([{ fence: 9, observed: 0, state: 'unconfirmed', at: expect.any(String) }]);
});

// Codex 리뷰 2(PR #49): 성공 표시를 대기함 저장보다 먼저 하면, 첫 저장 실패 뒤 오류 처리의 재시도가 바로 끝나 끝 관측이 0건이 된다.
test('끝 관측: 대기함 첫 저장이 실패해도 오류 처리에서 다시 저장해 한 번 보낸다', async () => {
  const t = await setup();
  const enqueue = t.outbox.enqueue.bind(t.outbox);
  let failed = 0;
  vi.spyOn(t.outbox, 'enqueue').mockImplementation(async (operation, request) => {
    if (operation === 'reportAttemptObservation' && failed++ === 0) throw new Error('상태 파일 쓰기 실패(일시)');
    return enqueue(operation, request as never);
  });
  await expect(t.exec.run(job)).rejects.toThrow('상태 파일 쓰기 실패');
  await t.outbox.flush();
  expect(failed).toBe(2);
  expect(finals(t)).toHaveLength(1);
  expect(t.requests.some(r => r.path.endsWith('/interrupt'))).toBe(true);
});

describe('구독 사용량 소진(owner 2026-12-01): 시도', () => {
  const message = "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro) or try again in 2 hours 13 minutes.";
  const limitLines = [{ type: 'thread.started', thread_id: 'thread-1' }, { type: 'error', message }, { type: 'turn.failed', error: { message } }];
  test('CLI가 한도로 끝나면 실패 대신 usage_limit 중단으로 보고하고, 그 전에 0%를 보낸다(자동 재시도·재작업 횟수에 들어가지 않음)', async () => {
    const t = await setup({ lines: limitLines });
    const order: string[] = [];
    const exec = new Execution({ ...t.options, usageLimits: { exhausted: async hit => { order.push(`exhausted:${hit.agent}:${hit.resetAt ?? '모름'}`); }, waiting: () => null, flush: async () => undefined } });
    await exec.recover();
    const result = await exec.run(job);
    expect(result.ok).toBe(false);
    await t.outbox.flush();
    expect(order).toEqual(['exhausted:Codex:모름']);
    expect(t.requests.find(r => r.path.endsWith('/interrupt'))?.body).toMatchObject({ reason: 'usage_limit', fence: 9 });
    expect(t.requests.some(r => r.path.endsWith('/status') && r.body.status === 'failed')).toBe(false);
  });
  test('0%를 서버에 보내지 못하면 지금처럼 실패로 보고한다(서버가 모르는 재개가 헛돌지 않게)', async () => {
    const t = await setup({ lines: limitLines });
    const exec = new Execution({ ...t.options, usageLimits: { exhausted: async () => { throw new Error('보고 실패'); }, waiting: () => null, flush: async () => undefined } });
    await exec.recover();
    await exec.run(job);
    await t.outbox.flush();
    expect(t.requests.some(r => r.path.endsWith('/interrupt'))).toBe(false);
    expect(t.requests.find(r => r.path.endsWith('/status') && r.body.status === 'failed')?.body).toMatchObject({ status: 'failed' });
  });
  test('한도와 무관한 실패(429 속도 제한 재시도 끝)는 그대로 실패다', async () => {
    const other = 'exceeded retry limit, last status: 429 Too Many Requests';
    const t = await setup({ lines: [{ type: 'thread.started', thread_id: 'thread-1' }, { type: 'error', message: other }, { type: 'turn.failed', error: { message: other } }] });
    const hits: unknown[] = [];
    const exec = new Execution({ ...t.options, usageLimits: { exhausted: async hit => { hits.push(hit); }, waiting: () => null, flush: async () => undefined } });
    await exec.recover();
    await exec.run(job);
    await t.outbox.flush();
    expect(hits).toEqual([]);
    expect(t.requests.some(r => r.path.endsWith('/status') && r.body.status === 'failed')).toBe(true);
  });
});
