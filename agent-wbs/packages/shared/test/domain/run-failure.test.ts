/**
 * Runner 실행 실패 → 사람이 읽는 문장(domain/run-failure.ts). 2026-11-30 운영 재분석 멈춤 재현:
 * 단계 실패 메시지 안에 AGENT_CALL_LIMIT가 섞여 와도 「유료 호출 한도」로 읽고, 화면 문장에는 코드값이 없다.
 */
import { describe, expect, test } from 'vitest';
import { readableRunnerLog, RUN_FAILURE_COPY, RUN_FAILURE_KINDS, runFailureKind, stopLogText } from '../../src/domain/index.ts';

const CODE = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/;

describe('runFailureKind', () => {
  test('메시지 속 한도 표지가 감싼 코드보다 먼저다(운영 08:44 실패)', () => {
    expect(runFailureKind('PLANNING_STEP_FAILED', '분할 판단 실패: AGENT_CALL_LIMIT: owner가 허용한 유료 호출을 모두 썼습니다.')).toBe('paid_limit');
    expect(runFailureKind('PLANNING_STEP_FAILED', 'AGENT_EFFORT_LIMIT: owner가 허용한 Effort를 넘습니다.')).toBe('effort_limit');
  });
  test('형식 검사 실패(운영 08:33 「모양이 다릅니다」)는 결과 형식 오류다', () => {
    expect(runFailureKind('PLANNING_STEP_FAILED', '교차 검토 · 이견 조정 실패: 「cross」 결과의 형식이 틀려 저장하지 않습니다: 모양이 다릅니다')).toBe('output_invalid');
    expect(runFailureKind('PLANNING_AGENT_FAILED', '')).toBe('output_invalid');
  });
  test.each([
    ['LEASE_LOST', 'runner_lost'], ['CANCELLED', 'runner_lost'], ['RECONCILE', 'runner_lost'], ['INCOMPLETE_ANALYSIS', 'incomplete'],
    ['CHECKPOINT_UNREADABLE', 'checkpoint'], ['VERSION_CONFLICT', 'stale'], ['EPOCH_MISMATCH', 'stale'], ['AUTHENTICATION_FAILED', 'auth'],
    ['UNSUPPORTED_PAYLOAD', 'payload'], ['INVALID_RESUME_STEP', 'payload'], ['PLANNING_STEP_FAILED', 'unknown'], [null, 'unknown'],
  ] as const)('%s → %s', (code, kind) => { expect(runFailureKind(code, '원인 문장')).toBe(kind); });
});

describe('문장', () => {
  test('모든 종류에 무슨 일·할 일이 있고 코드값이 없다', () => {
    for (const kind of RUN_FAILURE_KINDS) {
      const copy = RUN_FAILURE_COPY[kind];
      expect(copy.what.length, kind).toBeGreaterThan(10);
      expect(copy.next.length, kind).toBeGreaterThan(10);
      expect(`${copy.what} ${copy.next}`, kind).not.toMatch(CODE);
    }
  });
  test('Runner 보고 줄: 예전 「분석 중단 — 코드: 원문」과 단계 실패 줄을 사람이 읽는 문장으로 바꾼다', () => {
    expect(readableRunnerLog('분석 중단 — PLANNING_STEP_FAILED: 분할 판단 실패: AGENT_CALL_LIMIT: owner가 허용한 유료 호출을 모두 썼습니다.'))
      .toBe(stopLogText('paid_limit'));
    expect(readableRunnerLog('WBS 초안 작성 실패 — AGENT_CALL_LIMIT: owner가 허용한 유료 호출을 모두 썼습니다.'))
      .toBe(`WBS 초안 작성 실패 — ${RUN_FAILURE_COPY.paid_limit.what}`);
    expect(readableRunnerLog('Codex 독립 분석 시작')).toBe('Codex 독립 분석 시작');
    expect(readableRunnerLog('메모 SOME_CODE: 남은 글')).toBe('메모 남은 글');
    expect(stopLogText('runner_lost')).not.toMatch(CODE);
  });
});
