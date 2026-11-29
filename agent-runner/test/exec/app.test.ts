import { mkdtemp, rm } from 'node:fs/promises';
import { afterEach, expect, test, vi } from 'vitest';
import type { ApiClient } from '../../src/api/client.ts';
import type { ExecutionHold } from '../../src/api/generated/client.ts';
import { RunnerApp } from '../../src/app.ts';
import { nodeHostSources } from '../../src/resources/host.ts';
import { State } from '../../src/state/state.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const roots: string[] = [], states: State[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(states.splice(0).map(s => s.close())); await Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))); });
test('RunnerApp 시작은 서버 보유와 launch 대조 실패를 우회하지 않는다', async () => {
  const home = await mkdtemp('/home/keeproll/.orca/bots/agentwbs/archive/2026-11-27/M5-02/app-'); roots.push(home);
  const state = await State.open(home); states.push(state);
  let holds: ExecutionHold[] = [];
  const api = (async (operation: string) => ({ status: operation === 'getExecutionHolds' ? 200 : 204, headers: new Headers(), body: operation === 'getExecutionHolds' ? { holds } : undefined })) as unknown as ApiClient;
  const app = new RunnerApp({ home, state, api, version: 'fake', env: {}, warn: () => undefined, hostSources: nodeHostSources(), cliRegistry: { latest: () => Promise.resolve('1.0.0'), install: () => Promise.resolve(), probe: () => Promise.resolve() } });
  await app.init();
  vi.spyOn(app, 'reportHost').mockResolvedValue(); vi.spyOn(app.updater, 'recover').mockResolvedValue(); vi.spyOn(app, 'checkReadiness').mockResolvedValue({ at: new Date().toISOString(), items: [] }); vi.spyOn(app, 'reportModels').mockResolvedValue(); vi.spyOn(app, 'checkGithub').mockResolvedValue();
  holds = [{ id: 'hold', project_id: null, job: 'lost', attempt: null, epoch: 0, host_id: app.identity.hostId, boot_id: app.identity.bootId, fence: 1, pgid: null, cgroup: null, task: null, conflict_group: null, agent: 'Codex', slots: 1, heavy: false, slot_state: 'unconfirmed', lock_state: 'none', lock_from_job: null, handed_to_job: null, release_proof: null, closed_at: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString() }];
  await expect(app.bootstrap()).rejects.toThrow('unconfirmed');
});

test('조합 보고는 중복·동시 호출을 합치고 실패·epoch 변경 뒤에는 다시 보낸다', async () => {
  const home = await mkdtemp(join(tmpdir(), 'cli-report-')); roots.push(home);
  const state = await State.open(home); states.push(state);
  const sent: unknown[] = [];
  const warnings: string[] = [];
  let fail = false;
  const api = (async (_operation: string, request: { body: unknown }) => {
    sent.push(request.body);
    const body = request.body as { cli?: unknown; items: { key: string }[] };
    if (fail && (body.cli || body.items.some(item => item.key === 'codex'))) throw new Error('temporary');
    return { status: 204, headers: new Headers() };
  }) as unknown as ApiClient;
  const app = new RunnerApp({ home, state, api, version: 'fake', env: {}, warn: message => warnings.push(message), hostSources: nodeHostSources(),
    cliRegistry: { latest: async () => '1.0.0', install: async () => undefined, probe: async () => undefined } });
  const body = { at: new Date().toISOString(), items: [], cli: [{ agent: 'Codex' as const, version: '0.172.0', model: 'gpt-6.2-sol', options: 'exec --json' }] };
  await Promise.all([app.reportReadiness(body), app.reportReadiness(body)]);
  expect(sent).toHaveLength(1);
  const changed = { ...body, cli: body.cli.map(c => ({ ...c, model: 'other' })) };
  fail = true;
  await expect(app.reportReadiness(changed)).rejects.toThrow('temporary');
  expect(warnings).toEqual([expect.stringContaining('실행 조합 보고 실패')]);
  expect(sent[2]).toMatchObject({ items: [expect.objectContaining({ key: 'reports', status: 'warn', detail: expect.stringContaining('temporary') })] });
  fail = false; await app.reportReadiness(changed);
  expect(sent).toHaveLength(4);
  expect(sent[3]).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ key: 'reports', status: 'ok' })]) });
  await state.update(draft => { draft.epoch++; });
  await app.reportReadiness(changed);
  expect(sent).toHaveLength(5);
  fail = true;
  await expect(app.reportReadiness({ ...changed, items: [{ key: 'codex', status: 'ok', detail: 'same combination' }] })).rejects.toMatchObject({ name: 'CliReportError' });
  fail = false;
  await app.reportReadiness(changed);
  expect(sent).toHaveLength(8);
  expect(sent[7]).toMatchObject({ cli: changed.cli });
});
