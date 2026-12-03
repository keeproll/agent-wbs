/**
 * 최저선 위반 거부의 Runner 실패 메시지 → 화면 문장(grade/floor-failure.ts, 2026-12-03 Codex 리뷰 floor-review 결함 2).
 * RUNNER_MESSAGE는 agent-runner/test/planning/floor-failure.test.ts가 실제 PlanningReporter로 만든 값과 같은 글자다.
 */
import { describe, expect, test } from 'vitest';
import { readableRunnerLog, RUN_FAILURE_COPY, runFailureKind } from '../../src/domain/index.ts';
import { floorFailureOf, floorFailureText, floorViolations, floorViolationText } from '../../src/grade/index.ts';

const RUNNER_MESSAGE = 'WBS 초안 작성 실패: submitDraft GRADE_BELOW_FLOOR(1): draft:1/qa/gpt-6.2-sol/medium/DB_HIGH';

describe('최저선 거부 실패', () => {
  test('Runner 실패 메시지에서 종류와 항목을 읽어 사람 문장으로 바꾼다', () => {
    expect(runFailureKind('PLANNING_STEP_FAILED', RUNNER_MESSAGE)).toBe('grade_floor');
    expect(runFailureKind('STEP_FAILED', RUNNER_MESSAGE)).toBe('grade_floor');
    const failure = floorFailureOf(RUNNER_MESSAGE);
    expect(failure).toEqual({ total: 1, items: [{ draft: 1, role: 'qa', modelId: 'gpt-6.2-sol', effort: 'medium', floors: ['DB_HIGH'] }] });
    expect(failure?.items.map(floorViolationText)).toEqual(['초안 1번째 Task 검증 등급 gpt-6.2-sol · medium — 최저선(DB·Migration 작업 높음 이상) 아래']);
    expect(readableRunnerLog('WBS 초안 작성 실패 — submitDraft GRADE_BELOW_FLOOR(1): draft:1/qa/gpt-6.2-sol/medium/DB_HIGH'))
      .toBe(`WBS 초안 작성 실패 — ${RUN_FAILURE_COPY.grade_floor.what}`);
  });

  test('Task 판단(TASK 키)·두 최저선, 잘린 토큰과 자유 글은 버리고 전체 수는 남긴다', () => {
    const text = floorFailureText([
      { task: 'TASK-0004', role: 'qa', modelId: 'gpt-5.5', effort: 'medium', floors: ['DB_HIGH', 'VERIFY_GE_DEV'] },
      ...Array.from({ length: 5 }, (_, i) => ({ draft: i + 1, role: 'dev' as const, modelId: 'm', effort: 'low', floors: ['DB_HIGH' as const] })),
    ]);
    expect(text.startsWith('GRADE_BELOW_FLOOR(6): TASK-0004/qa/gpt-5.5/medium/DB_HIGH+VERIFY_GE_DEV, draft:1/dev/m/low/DB_HIGH')).toBe(true);
    const parsed = floorFailureOf(`${text.slice(0, -4)}…`);
    expect(parsed?.total).toBe(6);
    expect(parsed?.items.map(floorViolationText)[0]).toBe('TASK-0004 검증 등급 gpt-5.5 · medium — 최저선(DB·Migration 작업 높음 이상, 검증 ≥ 개발) 아래');
    expect(parsed?.items).toHaveLength(3);
    expect(floorFailureOf('GRADE_BELOW_FLOOR(1): <script>/qa/x/y/DB_HIGH')).toEqual({ total: 1, items: [] });
    expect(floorFailureOf('다른 실패')).toBeNull();
  });

  test('서버 details.floor는 모양이 맞는 항목만 받는다', () => {
    expect(floorViolations([
      { task: 'TASK-0001', role: 'qa', modelId: 'gpt-5.5', effort: 'medium', floors: ['VERIFY_GE_DEV', 'NOPE'] },
      { task: 'TASK-0001', draft: 1, role: 'qa', modelId: 'a', effort: 'b', floors: ['DB_HIGH'] },
      { task: '자유 글', role: 'qa', modelId: 'a', effort: 'b', floors: ['DB_HIGH'] },
      { draft: 2, role: 'dev', modelId: 'a b', effort: 'b', floors: ['DB_HIGH'] },
    ])).toEqual([{ task: 'TASK-0001', role: 'qa', modelId: 'gpt-5.5', effort: 'medium', floors: ['VERIFY_GE_DEV'] }]);
  });
});
