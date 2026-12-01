/**
 * 초기 분석 진행 표시 문구(features/project/progress.ts). 대기 이유마다 무슨 일·할 일이 있고 코드값이 없다.
 */
import { describe, expect, test } from 'vitest';
import { formatDateTime } from '../src/shared/format.ts';
import { formatElapsed, runningLine, sinceOf, waitCopy, type BootProgress, type BootWait } from '../src/features/project/progress.ts';

const CODE = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/;
const wait = (over: Partial<BootWait>): BootWait => ({ reason: 'pending', paidUsed: null, paidLimit: null, lastHeartbeatAt: null, retryAt: null, busyJobs: 0, github: null, leaseUntil: null, usage: [], ...over });
const progress = (over: Partial<BootProgress>): BootProgress => ({
  at: '2026-11-30T09:00:00.000Z', state: 'running', runnerJob: { state: 'started', since: '2026-11-30T08:50:00.000Z' }, step: null,
  calls: { count: 0, current: null }, wait: null, failure: null, paid: null, ...over,
});

describe('formatElapsed', () => {
  test.each([[0, '0초'], [59_999, '59초'], [754_000, '12분 34초'], [3_725_000, '1시간 2분'], [-5_000, '0초']])('%d ms → %s', (ms, text) => {
    expect(formatElapsed(ms)).toBe(text);
  });
});

describe('waitCopy', () => {
  test('한도 도달은 n/n회와 owner에게 요청할 일을 적는다', () => {
    const copy = waitCopy(wait({ reason: 'paid_limit', paidUsed: 19, paidLimit: 19 }));
    expect(copy.what).toContain('(19/19회 사용)');
    expect(copy.next).toContain('한도를 올려');
    expect(copy.short).toBe('유료 호출 한도 도달');
  });
  test('Runner 끊김은 기존 원본 문구에 마지막 생존 보고 시각을 더한다', () => {
    const copy = waitCopy(wait({ reason: 'runner_offline', lastHeartbeatAt: '2026-11-30T08:40:00.000Z' }));
    expect(copy.what).toBe('Runner 연결이 끊겨 초기 분석이 멈춰 있습니다 — 다시 연결되면 이어서 진행합니다.');
    expect(copy.next).toContain('마지막 생존 보고 2026-11-30 17:40');
  });
  // PR #45 리뷰 P2-1: GitHub 원인마다 다른 할 일. 「보통 1분 안에 시작」 같은 일반 대기 문구가 아니다.
  test.each([
    [{ problem: 'failed', missing: [] }, 'GitHub 연결 확인에 실패해', '「연결 확인」'],
    [{ problem: 'missing_scope', missing: ['contents', 'pulls'] }, '없는 권한: 저장소 내용(Contents) · Pull requests', '빠진 권한을 더한 뒤'],
    [{ problem: 'expired', missing: [] }, 'GitHub 토큰이 만료되어', '새 토큰'],
    [{ problem: 'authority', missing: [] }, 'GitHub 쓰기 허가', 'Runner'],
  ] as const)('GitHub 대기 %o는 원인과 할 일을 따로 적는다', (github, what, next) => {
    const copy = waitCopy(wait({ reason: 'github', github: { problem: github.problem, missing: [...github.missing] } }));
    expect(copy.what).toContain(what);
    expect(copy.next).toContain(next);
    expect(`${copy.what} ${copy.next}`).not.toContain('1분 안에');
  });
  test('임대가 끝난 job(PR #45 리뷰 P2-2)은 실행 중이 아니라 응답 없음 · 확인 중', () => {
    const copy = waitCopy(wait({ reason: 'lease_expired', leaseUntil: '2026-11-30T08:59:00.000Z' }));
    expect(copy.what).toContain('응답하지 않아');
    expect(copy.short).toBe('Runner 응답 없음 · 확인 중');
    expect(sinceOf(progress({ state: 'waiting', wait: wait({ reason: 'lease_expired', leaseUntil: '2026-11-30T08:59:00.000Z' }) }))).toBe('2026-11-30T08:59:00.000Z');
  });
  test('모든 이유에 문장이 있고 코드값이 없다', () => {
    for (const reason of ['paid_limit', 'runner_offline', 'lease_expired', 'resources', 'busy', 'github', 'cleanup', 'reconcile', 'pending'] as const) {
      const copy = waitCopy(wait({ reason, busyJobs: 2, retryAt: '2026-11-30T09:05:00.000Z' }));
      expect(copy.what.length, reason).toBeGreaterThan(10);
      expect(`${copy.what} ${copy.next} ${copy.short}`, reason).not.toMatch(CODE);
    }
  });
});

describe('사용량 소진 대기(2026-12-01 owner)', () => {
  test('갱신 시각을 알면 「사용량 소진 — <Agent> 갱신 대기(예상 <시각>)」, 모르면 다시 확인 시각, 코드값 없음', () => {
    const copy = waitCopy(wait({ reason: 'usage', usage: [
      { agent: 'Claude', resetAt: '2026-12-02T06:00:00.000Z', recheckAt: null },
      { agent: 'Codex', resetAt: null, recheckAt: '2026-12-01T12:00:00.000Z' },
    ] }));
    expect(copy.what).toContain(`사용량 소진 — Claude 갱신 대기(예상 ${formatDateTime('2026-12-02T06:00:00.000Z')})`);
    expect(copy.what).toContain(`사용량 소진 — Codex 갱신 시각 모름(${formatDateTime('2026-12-01T12:00:00.000Z')}에 다시 확인)`);
    expect(copy.short).toBe('사용량 소진 — 갱신 대기');
    expect(copy.next).toContain('자동으로 이어');
    expect(`${copy.what} ${copy.next} ${copy.short}`).not.toMatch(/USAGE|usage|[A-Z]+_[A-Z]+/);
  });
});

describe('실행 중 문장·경과 기준', () => {
  test('지금 호출이 있으면 Agent와 이번 분석의 몇 번째 호출인지', () => {
    expect(runningLine(progress({ calls: { count: 3, current: { n: 3, agent: 'Codex', at: '2026-11-30T08:58:00.000Z' } } })))
      .toBe('Runner가 Codex를 실행 중입니다 (이번 분석의 3번째 유료 호출)');
    expect(runningLine(progress({}))).toBe('Runner가 이 단계를 처리하고 있습니다');
  });
  test('한도 없음이면 장부 전체 사용 수를 사람이 읽는 문장으로 덧붙이고, 코드값(unlimited)은 보이지 않는다', () => {
    const current = { n: 3, agent: 'Codex' as const, at: '2026-11-30T08:58:00.000Z' };
    const line = runningLine(progress({ calls: { count: 3, current }, paid: { used: 48, limit: null, reached: false, unlimited: true } }));
    expect(line).toBe('Runner가 Codex를 실행 중입니다 (이번 분석의 3번째 유료 호출 · 유료 호출 한도 없음, 지금까지 48회 사용)');
    expect(line).not.toMatch(/unlimited/i);
    expect(runningLine(progress({ calls: { count: 3, current }, paid: { used: 3, limit: 30, reached: false, unlimited: false } })))
      .toBe('Runner가 Codex를 실행 중입니다 (이번 분석의 3번째 유료 호출)');
  });
  test('실행 중이면 단계 시작 시각, 아니면 job 상태 시각', () => {
    expect(sinceOf(progress({ step: { key: 'draft', startedAt: '2026-11-30T08:55:00.000Z' } }))).toBe('2026-11-30T08:55:00.000Z');
    expect(sinceOf(progress({ state: 'waiting', step: { key: 'draft', startedAt: '2026-11-30T08:55:00.000Z' } }))).toBe('2026-11-30T08:50:00.000Z');
    expect(sinceOf(progress({ runnerJob: null }))).toBeNull();
    expect(sinceOf(progress({ state: 'waiting', wait: wait({ reason: 'runner_offline', lastHeartbeatAt: '2026-11-30T08:58:00.000Z' }) }))).toBe('2026-11-30T08:58:00.000Z');
  });
});
