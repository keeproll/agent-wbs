import { describe, expect, test } from 'vitest';
import type { ApiClient } from '../../src/api/client.ts';
import { ClaimWaitLog } from '../../src/jobs/claim-waits.ts';

// 2026-12-03 reverify-stuck: 서버가 같은 job을 매초 거절해도 Runner 로그에는 아무것도 없었다.
describe('시작 대기 사유 로그', () => {
  test('같은 job·같은 사유는 한 번만, 사유가 바뀌면 다시, 목록에서 빠졌다 다시 생기면 다시 남긴다', async () => {
    let items: { jobId: string; kind: string; taskKey: string | null; needsLead: boolean; message: string; since: string | null }[] = [];
    const calls: { operation: string; epoch: number }[] = [];
    const api = (async (operation: string, request: { epoch: number }) => {
      calls.push({ operation, epoch: request.epoch });
      return { status: 200, headers: new Headers(), body: { items } };
    }) as unknown as ApiClient;
    const warnings: string[] = [];
    const log = new ClaimWaitLog({ api, epoch: () => 3, warn: (m) => warnings.push(m) });
    const stuck = { jobId: 'j1', kind: 'reverify', taskKey: 'TASK-0001', needsLead: true, since: null, message: '팀장 확인 필요 — TASK-0001 재검증 실행을 시작하지 못합니다.' };
    items = [stuck];
    await log.check(); await log.check(); await log.check();
    expect(calls).toEqual(Array.from({ length: 3 }, () => ({ operation: 'getClaimWaits', epoch: 3 })));
    expect(warnings).toEqual(['시작 대기 job j1 (TASK-0001): 팀장 확인 필요 — TASK-0001 재검증 실행을 시작하지 못합니다.']);
    items = [{ ...stuck, message: '다른 사유' }];
    await log.check();
    expect(warnings).toHaveLength(2);
    items = [];
    await log.check();
    items = [{ ...stuck, message: '다른 사유' }];
    await log.check();
    expect(warnings).toEqual([
      '시작 대기 job j1 (TASK-0001): 팀장 확인 필요 — TASK-0001 재검증 실행을 시작하지 못합니다.',
      '시작 대기 job j1 (TASK-0001): 다른 사유', '시작 대기 job j1 (TASK-0001): 다른 사유',
    ]);
  });
});
