import type { Agent } from '../api/generated/client.ts';
import type { CliEvent } from './events.ts';

/*
 * 구독 사용량 소진 판별(owner 2026-12-01: 「한도 없음」이어도 구독 사용량을 다 쓰면 갱신까지 기다린다).
 *
 * CLI가 사용량 한도로 끝난 호출은 실패·형식 오류가 아니다. Runner는 남은 사용량 0%를 보고하고, job을 실패 대신 「사용량 소진」으로 끝낸다.
 * 서버는 갱신 뒤 같은 단계부터 이어 할 job을 넣는다(apps/api runner/usage.ts).
 *
 * 근거(출력 모양)
 * - Claude: 실제 기록(Claude Code 2.1.332, 운영 transcripts)의 `rate_limit_event.rate_limit_info.status`는 `allowed`였다.
 *   Agent SDK 문서의 같은 필드 값은 `allowed`·`allowed_warning`·`rejected`이고, `rejected`가 한도에 걸린 상태다. cli/claude.ts가 이것을 0%로 옮긴다.
 *   한도에 걸린 호출은 `result`가 `is_error: true`로 끝나며 글은 CLI 판마다 다르다
 *   (예: 「Claude AI usage limit reached|1796558400」, 「You've hit your limit · resets 3pm」, 「5-hour limit reached ∙ resets 3pm」).
 *   그래서 ① 이번 호출에서 0% 사용량 이벤트를 봤거나 ② 실패 결과 글이 한도 문구면 소진으로 본다.
 * - Codex: `exec --json`은 남은 사용량을 주지 않는다. 한도에 걸리면 `error`·`turn.failed` 메시지로만 알린다.
 *   공식 저장소 codex-rs `UsageLimitReachedError`의 문구는 「You've hit your usage limit. … try again …」로 시작한다. 갱신 시각은 사람이 읽는
 *   지역 시각 글이라 믿고 읽지 않는다(모름 → 서버가 60분 뒤 다시 실행해 본다).
 *   「429 Too Many Requests」 같은 잠깐의 속도 제한은 CLI가 스스로 다시 시도하므로 소진으로 보지 않는다.
 * - 성공한 호출은 소진으로 바꾸지 않는다. 0% 보고는 그대로 서버에 가고, 다음 배정부터 기다린다.
 */
const CLAUDE_LIMIT = /usage limit reached|hit your (?:usage )?limit|(?:5-hour|five-hour|weekly|session|opus|sonnet) limit reached/i;
const CODEX_LIMIT = /hit your usage limit|usage limit reached|usage_limit_reached/i;
/** 옛 Claude 글의 「…|<유닉스 초>」 갱신 시각 */
const CLAUDE_EPOCH = /\|(\d{9,11})\b/;
const MAX_TIMESTAMP_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999);

export interface UsageLimitHit { agent: Agent; resetAt?: string }

/** 한 CLI 호출의 이벤트를 보며 사용량 소진 여부를 모은다. */
export class UsageLimitWatch {
  readonly agent: Agent;
  #zero: { resetAt?: string } | undefined;
  #texts: string[] = [];
  constructor(agent: Agent) { this.agent = agent; }

  apply(event: CliEvent): void {
    if (event.type === 'rate_limit' && event.remainPct <= 0) this.#zero = event.resetAt === undefined ? {} : { resetAt: event.resetAt };
    if (event.type === 'result' && !event.ok && event.text) this.#texts.push(event.text);
    if (event.type === 'error') this.#texts.push(event.message);
  }

  /** 호출이 성공하지 못했고 원인이 사용량 한도면 그 내용, 아니면 null. */
  hit(succeeded: boolean): UsageLimitHit | null {
    if (succeeded) return null;
    const pattern = this.agent === 'Claude' ? CLAUDE_LIMIT : CODEX_LIMIT;
    const text = this.#texts.find(t => pattern.test(t));
    if (!this.#zero && text === undefined) return null;
    let resetAt = this.#zero?.resetAt;
    const epoch = this.agent === 'Claude' && text !== undefined ? CLAUDE_EPOCH.exec(text)?.[1] : undefined;
    if (resetAt === undefined && epoch !== undefined && Number(epoch) * 1000 < MAX_TIMESTAMP_MS) resetAt = new Date(Number(epoch) * 1000).toISOString();
    return resetAt === undefined ? { agent: this.agent } : { agent: this.agent, resetAt };
  }
}

/** 화면과 같은 시각 모양: Asia/Seoul `YYYY-MM-DD HH:mm`(apps/web shared/format.ts formatDateTime). */
const KST = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
export function kst(value: string | Date): string {
  const p = Object.fromEntries(KST.formatToParts(new Date(value)).map(part => [part.type, part.value]));
  return `${p.year ?? ''}-${p.month ?? ''}-${p.day ?? ''} ${p.hour ?? ''}:${p.minute ?? ''}`;
}

/**
 * 사람이 읽는 문장(job 종료 메시지·준비 점검 paid_calls 줄). 코드값을 쓰지 않는다.
 * recheckAt: 갱신 시각을 모를 때 다시 실행해 볼 시각(없으면 「60분 뒤」).
 */
export function usageLimitText(hit: UsageLimitHit, recheckAt?: Date): string {
  if (hit.resetAt) return `사용량 소진 — ${hit.agent} 갱신 대기(예상 ${kst(hit.resetAt)})`;
  return `사용량 소진 — ${hit.agent} 갱신 시각 모름(${recheckAt ? `${kst(recheckAt)}에` : '60분 뒤'} 다시 확인)`;
}

/** 구독 사용량 소진으로 CLI 호출을 하지 못했거나 호출이 한도로 끝났다. 실패·형식 오류로 바꾸지 않고 job을 USAGE_EXHAUSTED로 끝낸다. */
export class UsageExhaustedError extends Error {
  override name = 'UsageExhaustedError';
  readonly hit: UsageLimitHit;
  constructor(hit: UsageLimitHit) { super(usageLimitText(hit)); this.hit = hit; }
}

/** 오류나 그 원인(cause) 사슬 안의 사용량 소진. 감싼 오류(PlanningAgentFailed 등)를 지나 찾는다. */
export function usageExhaustedIn(error: unknown): UsageExhaustedError | undefined {
  for (let current = error, depth = 0; current && depth < 10; current = (current as { cause?: unknown }).cause, depth++) {
    if (current instanceof UsageExhaustedError) return current;
  }
  return undefined;
}
