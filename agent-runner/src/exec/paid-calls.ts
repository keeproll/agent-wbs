import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWrite } from '../state/files.ts';
import type { Agent } from '../api/generated/client.ts';
import type { LaunchJob } from './launches.ts';

export interface PaidCallInput { job: LaunchJob; agent: Agent; model: string; effort: string }
export interface PaidCall extends PaidCallInput {
  number: number; at: string; result: 'unknown' | 'succeeded' | 'failed' | 'cancelled'; finishedAt?: string; exitCode?: number | null;
}
interface Ledger { used: number; calls: PaidCall[] }
/**
 * 유료 호출 한도. 숫자는 누적 상한(0 = AI 실행 꺼짐), 'unlimited'는 횟수 상한 없음(2026-12-01 owner 결정, 실사용).
 * 한도 없음이어도 장부는 모든 호출을 기록·번호 매김하고, 최대 Effort·하위 Agent 차단·서버 사용량 정책은 그대로다.
 * 30회 상한은 M8 실검증 예산(Q-12-잔여)이라 숫자 한도의 최댓값으로 두지 않는다.
 */
export type CallLimit = number | 'unlimited';
export const UNLIMITED = 'unlimited';
const LIMIT_ERROR = 'AWBS_CALL_LIMIT는 0 이상 정수 또는 unlimited(한도 없음)여야 합니다.';

/** 설정 글을 한도로 바꾼다. 'unlimited'는 정확히 그 글자만 받는다(대소문자·공백 다르면 오류). */
export function parseCallLimit(raw: string): CallLimit {
  if (raw === UNLIMITED) return UNLIMITED;
  const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(value)) throw new Error(LIMIT_ERROR);
  return value;
}

/** 새 유료 호출을 시작할 여유가 있는가 */
export function paidRoom(state: { used: number; limit: CallLimit }): boolean {
  return state.limit === UNLIMITED || state.used < state.limit;
}

/** 홈 잠금 아래 영속 순번. 실행 허가 직전에 저장하며 결과를 모르면 unknown으로 보존한다. */
// CLI 내장 하위 Agent는 부모 CLI 호출 1회에 포함한다. 별도 CLI 프로세스 실행만 새 호출이다.
// shortcut: Runner가 허가한 CLI만 센다. Agent·CI의 임의 중첩 CLI까지 막으려면 계정·네트워크 격리를 강화한다.
export class PaidCalls {
  #tail: Promise<unknown> = Promise.resolve();
  readonly home: string;
  readonly limit: CallLimit;
  readonly maxEffort: string;
  readonly #log: ((call: PaidCall) => void) | undefined;
  constructor(home: string, limit: CallLimit, maxEffort = 'high', log?: (call: PaidCall) => void) {
    this.home = home; this.limit = limit; this.maxEffort = maxEffort; this.#log = log;
    if (limit !== UNLIMITED && (!Number.isSafeInteger(limit) || limit < 0)) throw new Error(LIMIT_ERROR);
    if (!['low', 'medium', 'high'].includes(maxEffort)) throw new Error('AWBS_AGENT_MAX_EFFORT는 low·medium·high 중 하나여야 합니다.');
  }
  async #read(): Promise<Ledger> {
    try {
      const value = JSON.parse(await readFile(join(this.home, 'paid-calls.json'), 'utf8')) as Partial<Ledger>;
      if (!value || !Number.isSafeInteger(value.used) || (value.used ?? -1) < 0 || value.calls !== undefined && (!Array.isArray(value.calls) || value.calls.some(call => !call || !Number.isSafeInteger(call.number) || call.number < 1 || call.number > (value.used ?? 0) || !call.job || typeof call.job.id !== 'string' || !['Codex', 'Claude'].includes(call.agent) || typeof call.model !== 'string' || typeof call.effort !== 'string' || typeof call.at !== 'string' || !['unknown', 'succeeded', 'failed', 'cancelled'].includes(call.result)))) throw new Error('유료 호출 기록이 손상되었습니다. 원본을 보존하세요.');
      // 이전 숫자 장부의 사용량은 유지한다. 없던 과거 호출 내용을 만들지 않는다.
      return { used: value.used as number, calls: value.calls ?? [] };
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { used: 0, calls: [] }; throw error; }
  }
  async snapshot() { await this.#tail; return { ...await this.#read(), limit: this.limit, maxEffort: this.maxEffort }; }
  async used(): Promise<number> { return (await this.snapshot()).used; }
  async available(): Promise<boolean> { try { return paidRoom(await this.snapshot()); } catch { return false; } }
  #queue<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#tail.then(work); this.#tail = next.catch(() => undefined); return next;
  }
  async #save(ledger: Ledger, call: PaidCall) {
    await mkdir(this.home, { recursive: true, mode: 0o700 });
    await atomicWrite(this.home, 'paid-calls.json', JSON.stringify(ledger));
    try { this.#log?.(structuredClone(call)); } catch { /* 로그 장애가 실행·영속 장부를 바꾸지 않는다. */ }
  }
  take(input: PaidCallInput): Promise<number> {
    return this.#queue(async () => {
      const levels = ['low', 'medium', 'high'];
      if (!levels.includes(input.effort) || levels.indexOf(input.effort) > levels.indexOf(this.maxEffort)) throw new Error('AGENT_EFFORT_LIMIT: owner가 허용한 Effort를 넘습니다.');
      const ledger = await this.#read();
      if (!paidRoom({ used: ledger.used, limit: this.limit })) throw new Error('AGENT_CALL_LIMIT: owner가 허용한 유료 호출을 모두 썼습니다.');
      const call: PaidCall = { job: { id: input.job.id, fence: input.job.fence, epoch: input.job.epoch }, agent: input.agent, model: input.model, effort: input.effort, number: ++ledger.used, at: new Date().toISOString(), result: 'unknown' };
      ledger.calls.push(call); await this.#save(ledger, call); return call.number;
    });
  }
  finish(number: number, result: PaidCall['result'], exitCode?: number | null): Promise<void> {
    return this.#queue(async () => {
      const ledger = await this.#read(), call = ledger.calls.find(call => call.number === number);
      if (!call) throw new Error('유료 호출 기록이 없습니다.');
      Object.assign(call, { result, finishedAt: new Date().toISOString(), ...(exitCode !== undefined && { exitCode }) });
      await this.#save(ledger, call);
    });
  }
}

/**
 * 준비 점검 paid_calls의 사람이 읽는 장부 요약. 첫 줄 모양은 서버 진행 표시(apps/api project/progress.ts parsePaidCalls)와 owner 명령서 점검이 읽는다.
 * - 숫자 한도: 「AI 실행 예산 있음 · 3/30회 사용 · 남은 27회 · …」
 * - 한도 없음: 「AI 실행 예산 있음 · 한도 없음 · 42회 사용 · …」(설정 글 unlimited는 보이지 않는다)
 */
export function paidCallDetail(state: Awaited<ReturnType<PaidCalls['snapshot']>>): string {
  const tail = `최대 ${state.maxEffort} · 하위 Agent 꺼짐(안전 경계 미검증, 유효 상한 0)`;
  let head: string;
  if (state.limit === UNLIMITED) head = `AI 실행 예산 있음 · 한도 없음 · ${state.used}회 사용 · ${tail}`;
  else {
    const remaining = Math.max(0, state.limit - state.used);
    const status = state.limit === 0 ? '유료 호출 한도 0: AI 실행 꺼짐' : remaining === 0 ? '유료 호출 한도 도달: AI 실행 꺼짐' : 'AI 실행 예산 있음';
    head = `${status} · ${state.used}/${state.limit}회 사용 · 남은 ${remaining}회 · ${tail}`;
  }
  return [head,
    ...state.calls.map(call => `#${call.number} ${call.at} job=${call.job.id} ${call.agent} ${call.model} ${call.effort} 결과=${call.result}${call.exitCode !== undefined ? ` 종료=${String(call.exitCode)}` : ''}`)].join('\n');
}
