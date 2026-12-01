import type { Agent } from '../api/generated/client.ts';
import type { ApiRequest } from '../api/client.ts';

/** POST /runner/usage 본문 */
export type UsageReport = ApiRequest<'reportUsage'>['body'];

/**
 * Agent별 남은 사용량을 모아 바뀐 것만 보고한다.
 * 값은 CLI 출력에서 읽는다: Claude `rate_limit_event`(cli/claude.ts) → Execution(exec/session.ts `usage`) → 여기. Codex `exec --json`은 이 값을 주지 않아 늘 모름이다.
 * 사용량 부족 시 대기/하향 판단은 서버 `run-grade`가 한다(G §9.3-3) — Runner는 보고만 한다.
 */
/** 서버 runner/usage.ts와 같은 기다림 규칙: 갱신 시각 + 5초, 갱신 시각을 모르면 0% 보고 뒤 60분. */
export const USAGE_RESET_MARGIN_MS = 5_000;
export const USAGE_RECHECK_MS = 60 * 60_000;

export class UsageTracker {
  readonly #state = new Map<Agent, { remainPct?: number; resetAt?: string; tokens: number; zeroAt?: number }>();
  readonly #dirty = new Set<Agent>();
  readonly #now: () => number;
  constructor(now: () => number = Date.now) { this.#now = now; }

  update(agent: Agent, reading: { remainPct: number; resetAt?: Date }): void {
    const { remainPct, resetAt } = reading;
    if (!Number.isFinite(remainPct) || remainPct < 0 || remainPct > 100) {
      throw new RangeError(`남은 사용량이 0~100이 아닙니다: ${String(remainPct)}`);
    }
    if (resetAt && Number.isNaN(resetAt.getTime())) throw new RangeError('리셋 시각이 올바르지 않습니다.');
    const s = this.#get(agent);
    // 반올림하지 않는다 — 19.6%가 20%로 바뀌면 「20% 미만」 정책을 비켜 간다. 표시 반올림은 화면이 한다.
    const pct = remainPct;
    const at = resetAt?.toISOString();
    if (s.remainPct === pct && s.resetAt === at) return;
    if (pct <= 0 && (s.remainPct === undefined || s.remainPct > 0)) s.zeroAt = this.#now();
    s.remainPct = pct;
    if (at === undefined) delete s.resetAt;
    else s.resetAt = at;
    this.#dirty.add(agent);
  }

  /**
   * CLI 호출이 사용량 한도로 끝났다(cli/usage-limit.ts). 값이 같아도 새 보고로 보낸다.
   * 왜: 서버는 갱신 시각을 모르는 0%를 「보고 뒤 60분」 기다린다. 다시 소진이면 그 기다림을 새 보고 시각부터 다시 세야 한다.
   */
  exhausted(agent: Agent, resetAt?: Date): void {
    if (resetAt && Number.isNaN(resetAt.getTime())) throw new RangeError('리셋 시각이 올바르지 않습니다.');
    const s = this.#get(agent);
    s.remainPct = 0;
    s.zeroAt = this.#now();
    if (resetAt) s.resetAt = resetAt.toISOString();
    else delete s.resetAt;
    this.#dirty.add(agent);
  }

  /**
   * 지금 이 Agent의 유료 호출을 시작하지 말고 기다릴 시각. 기다리지 않아도 되면 null.
   * 서버 배정과 같은 규칙이다. Runner가 한 job 안에서 다음 Agent를 부를 때(예: Codex 다음 Claude) 쓸모없는 유료 호출을 막는다.
   */
  waitUntil(agent: Agent): Date | null {
    const s = this.#state.get(agent);
    if (s?.remainPct === undefined || s.remainPct > 0) return null;
    const until = s.resetAt !== undefined ? Date.parse(s.resetAt) + USAGE_RESET_MARGIN_MS : s.zeroAt !== undefined ? s.zeroAt + USAGE_RECHECK_MS : undefined;
    return until !== undefined && this.#now() < until ? new Date(until) : null;
  }

  /** 알고 있는 리셋 시각(ISO). 모르면 undefined */
  resetAt(agent: Agent): string | undefined { return this.#state.get(agent)?.resetAt; }

  /** 아직 서버에 보내지 못한 값이 있는가 */
  pending(agent: Agent): boolean { return this.#dirty.has(agent) && this.#state.get(agent)?.remainPct !== undefined; }

  addTokens(agent: Agent, n: number): void {
    if (!Number.isInteger(n) || n < 0) throw new RangeError(`토큰 수가 올바르지 않습니다: ${String(n)}`);
    if (n === 0) return;
    this.#get(agent).tokens += n;
    this.#dirty.add(agent);
  }

  /** 보고할 본문을 꺼낸다. 남은 사용량을 아직 모르는 Agent는 다음으로 미룬다. */
  drain(): UsageReport[] {
    const out: UsageReport[] = [];
    for (const agent of [...this.#dirty]) {
      const s = this.#get(agent);
      if (s.remainPct === undefined) continue;
      this.#dirty.delete(agent);
      out.push({
        agent,
        remainPct: s.remainPct,
        ...(s.resetAt !== undefined && { resetAt: s.resetAt }),
        ...(s.tokens > 0 && { tokensUsed: s.tokens }),
      });
    }
    return out;
  }

  /** 보고에 실패한 본문을 되돌린다. 그사이 새 값이 왔으면 새 값이 그대로 남는다. */
  restore(reports: readonly UsageReport[]): void {
    for (const r of reports) this.#dirty.add(r.agent);
  }

  #get(agent: Agent) {
    let s = this.#state.get(agent);
    if (!s) {
      s = { tokens: 0 };
      this.#state.set(agent, s);
    }
    return s;
  }
}
