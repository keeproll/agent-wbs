import type { ApiClient } from '../api/client.ts';

/*
 * 시작하지 못하고 기다리는 job을 Runner 로그에 남긴다(2026-12-03 reverify-stuck).
 *
 * 왜: 서버 claim이 허용 해제된 모델 등급으로 같은 job을 매초 거절했지만 Runner는 claim 결과(없음)만 받아 로그에 아무것도 없었다.
 * 서버는 저절로 풀리지 않는 등급 사유와 10분 넘은 대기를 경고(claim-wait)로 띄운다. Runner는 그 목록(GET /api/runner/jobs/waits)을 주기적으로 읽어
 * 같은 job·같은 사유는 한 번만 warn으로 남긴다. 사유가 바뀌면 다시 남기고, 목록에서 빠진 job은 잊는다(다시 생기면 다시 남긴다).
 */
export class ClaimWaitLog {
  readonly #d: { api: ApiClient; epoch: () => number; warn: (message: string) => void };
  readonly #seen = new Map<string, string>();
  constructor(options: { api: ApiClient; epoch: () => number; warn: (message: string) => void }) { this.#d = options; }

  async check(): Promise<void> {
    const { items } = (await this.#d.api('getClaimWaits', { epoch: this.#d.epoch() })).body;
    for (const item of items) {
      if (this.#seen.get(item.jobId) === item.message) continue;
      this.#seen.set(item.jobId, item.message);
      this.#d.warn(`시작 대기 job ${item.jobId}${item.taskKey ? ` (${item.taskKey})` : ''}: ${item.message}`);
    }
    const open = new Set(items.map((item) => item.jobId));
    for (const id of [...this.#seen.keys()]) if (!open.has(id)) this.#seen.delete(id);
  }
}
