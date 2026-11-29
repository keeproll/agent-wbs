// 교차 리뷰 2026-11-29 #2: 전환 전에 출발한 옛 보고의 늦은 409가, 전환 뒤 새로 넣은 정리 결과 보고를 지우면 안 된다.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { ApiError, ApiTransportError, type ApiClient } from '../../src/api/client.ts';
import { Runner } from '../../src/api/runner.ts';
import { State } from '../../src/state/state.ts';

let home: string, state: State;
beforeEach(async () => { home = await mkdtemp(join(process.env.AWBS_TEST_TMP ?? tmpdir(), 'epoch-race-')); state = await State.open(home); });
afterEach(async () => { await state.close(); await rm(home, { recursive: true, force: true }); });

const mismatch = (op: string, currentEpoch: number) => new ApiError(op as 'reportUsage', 409,
  { code: 'EPOCH_MISMATCH', message: '초기화 번호가 다릅니다.', action: '보고', fix: '다시 조회하세요.', errors: [], requestId: 'race', details: { currentEpoch } }, null);

/** reportUsage는 release 전까지 응답을 늦춘 뒤 409(currentEpoch=late)를 준다. 정리 결과 보고는 서버가 잠시 응답하지 않는다(재시도 대상). */
function harness(late: number) {
  let release: (() => void) | undefined, entered: (() => void) | undefined;
  const waiting = new Promise<void>((r) => { entered = r; });
  const held = new Promise<void>((r) => { release = r; });
  const api = (async (op: string) => {
    if (op === 'reportUsage') { entered?.(); await held; throw mismatch(op, late); }
    if (op === 'getCommands') return { status: 200, headers: new Headers(), body: { currentEpoch: 2, commands: [{ id: 'reset-1', epoch: 1, kind: 'reset-cleanup', payload: {} }] } };
    if (op === 'reportCommandResult') throw new ApiTransportError(op as 'reportCommandResult');
    throw new Error(op);
  }) as unknown as ApiClient;
  const runner = new Runner({ state, api, version: 'race', cleanup: async () => ({ status: 'done', items: [], holds: [] }) });
  return { runner, waiting, release: () => release?.() };
}

async function race(late: number) {
  const h = harness(late);
  await h.runner.outbox.enqueue('reportUsage', { epoch: 0, body: { agent: 'Codex', remainPct: 60 } });
  const sending = h.runner.outbox.flush(); await h.waiting;
  // 다른 반복이 먼저 초기화를 알아차려 전환하고, 옛 보고가 아직 전송 중일 때 정리 결과를 저장한다.
  const transition = h.runner.epochMismatch(2);
  while (!state.snapshot.outbox.some((e) => e.operation === 'reportCommandResult')) await new Promise((r) => setImmediate(r));
  const before = state.snapshot.outbox;
  h.release(); await Promise.allSettled([sending, transition]);
  return before;
}

test('늦은 옛 보고의 409(이미 아는 대기 epoch)는 새로 넣은 정리 결과를 지우지 않는다', async () => {
  const before = await race(2);
  expect(before.map((e) => e.operation)).toEqual(['reportCommandResult']);
  expect(state.snapshot.outbox.map((e) => e.id)).toEqual(before.map((e) => e.id));
  expect(state.snapshot.pendingEpoch).toBe(2);
});

test('늦은 409가 더 새로운 초기화(epoch 3)를 알리면 그때만 옛 보고를 버리고 다시 전환한다', async () => {
  await race(3);
  // 옛 보고는 이미 버려진 항목이므로 그 409는 상태를 바꾸지 않는다. 새 초기화는 다음 명령 조회가 알려 준다.
  expect(state.snapshot.pendingEpoch).toBe(2);
  expect(state.snapshot.outbox.map((e) => e.operation)).toEqual(['reportCommandResult']);
});

test('아직 outbox에 남은 항목의 409가 처음 보는 epoch를 알리면 전체를 버린다(기존 계약)', async () => {
  const api = (async (op: string) => { throw mismatch(op, 2); }) as unknown as ApiClient;
  const runner = new Runner({ state, api, version: 'race' });
  await runner.outbox.enqueue('reportUsage', { epoch: 0, body: { agent: 'Codex', remainPct: 60 } });
  await runner.outbox.enqueue('reportUsage', { epoch: 0, body: { agent: 'Claude', remainPct: 50 } });
  await runner.outbox.flush();
  expect(state.snapshot).toMatchObject({ pendingEpoch: 2, outbox: [] });
});


test('이미 아는 대기 epoch에서 남아 있는 한 항목이 409를 받으면 그 항목만 빼고 다른 정리 결과는 계속 보낸다', async () => {
  await state.observeEpoch(2);
  const sent: string[] = [];
  const api = (async (op: string, req: { params?: { id?: string } }) => {
    if (req.params?.id === 'reset-old') throw mismatch(op, 2);
    sent.push(String(req.params?.id)); return { status: 204, headers: new Headers(), body: undefined };
  }) as unknown as ApiClient;
  const runner = new Runner({ state, api, version: 'race' });
  await runner.outbox.enqueue('reportCommandResult', { epoch: 0, params: { id: 'reset-old' }, body: { status: 'done', items: [], holds: [] } });
  await runner.outbox.enqueue('reportCommandResult', { epoch: 1, params: { id: 'reset-1' }, body: { status: 'done', items: [], holds: [] } });
  await runner.outbox.flush(true);
  expect(sent).toEqual(['reset-1']);
  expect(state.snapshot).toMatchObject({ pendingEpoch: 2, outbox: [] });
});
