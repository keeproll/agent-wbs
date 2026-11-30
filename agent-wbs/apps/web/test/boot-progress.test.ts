/**
 * 초기 분석 진행 표시 문구(features/project/progress.ts). 대기 이유마다 무슨 일·할 일이 있고 코드값이 없다.
 */
import { describe, expect, test } from 'vitest';
import { formatElapsed, runningLine, sinceOf, waitCopy, type BootProgress, type BootWait } from '../src/features/project/progress.ts';

const CODE = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/;
const wait = (over: Partial<BootWait>): BootWait => ({ reason: 'pending', paidUsed: null, paidLimit: null, lastHeartbeatAt: null, retryAt: null, busyJobs: 0, ...over });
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
  test('모든 이유에 문장이 있고 코드값이 없다', () => {
    for (const reason of ['paid_limit', 'runner_offline', 'resources', 'busy', 'github', 'cleanup', 'reconcile', 'pending'] as const) {
      const copy = waitCopy(wait({ reason, busyJobs: 2, retryAt: '2026-11-30T09:05:00.000Z' }));
      expect(copy.what.length, reason).toBeGreaterThan(10);
      expect(`${copy.what} ${copy.next} ${copy.short}`, reason).not.toMatch(CODE);
    }
  });
});

describe('실행 중 문장·경과 기준', () => {
  test('지금 호출이 있으면 Agent와 이번 분석의 몇 번째 호출인지', () => {
    expect(runningLine(progress({ calls: { count: 3, current: { n: 3, agent: 'Codex', at: '2026-11-30T08:58:00.000Z' } } })))
      .toBe('Runner가 Codex를 실행 중입니다 (이번 분석의 3번째 유료 호출)');
    expect(runningLine(progress({}))).toBe('Runner가 이 단계를 처리하고 있습니다');
  });
  test('실행 중이면 단계 시작 시각, 아니면 job 상태 시각', () => {
    expect(sinceOf(progress({ step: { key: 'draft', startedAt: '2026-11-30T08:55:00.000Z' } }))).toBe('2026-11-30T08:55:00.000Z');
    expect(sinceOf(progress({ state: 'waiting', step: { key: 'draft', startedAt: '2026-11-30T08:55:00.000Z' } }))).toBe('2026-11-30T08:50:00.000Z');
    expect(sinceOf(progress({ runnerJob: null }))).toBeNull();
    expect(sinceOf(progress({ state: 'waiting', wait: wait({ reason: 'runner_offline', lastHeartbeatAt: '2026-11-30T08:58:00.000Z' }) }))).toBe('2026-11-30T08:58:00.000Z');
  });
});
