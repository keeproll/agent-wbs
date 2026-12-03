import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { ApiError } from '../../src/api/client.ts';
import { runPlanningJob } from '../../src/planning/index.ts';
import { floorFailureText } from '../../src/planning/floor-failure.ts';
import { bootstrapJob, context, fakeApi, tempHome } from './harness.ts';

/*
 * 2026-12-03 Codex 리뷰 floor-review 결함 2 재현: 서버가 최저선 아래 등급을 400으로 거부하면 Runner 실패 보고에는
 * 「submitDraft VALIDATION_FAILED: 입력이 올바르지 않습니다.」만 남아 무엇이 최저선 아래인지 화면이 알 수 없었다.
 * 아래 실패 메시지는 agent-wbs packages/shared/test/grade/floor-failure.test.ts의 RUNNER_MESSAGE와 같은 글자다(화면 문장 변환 시험).
 */
let home: string;
let cleanup: () => Promise<void>;
beforeEach(async () => ({ home, cleanup } = await tempHome()));
afterEach(async () => { await cleanup(); });

const floorError = (details: unknown) => new ApiError('submitDraft', 400, {
  code: 'VALIDATION_FAILED', message: '입력이 올바르지 않습니다.', fix: '',
  errors: [{ path: 'tasks.0.grades.qa.effort', rule: 'floor', message: 't1 검증 등급 — 서버 자유 글' }], details,
} as never, null);

describe('최저선 거부 사유를 실패 보고까지 옮긴다', () => {
  test('초안 등록이 최저선으로 거부되면 단계 실패·job 실패 메시지에 구조화 항목이 남는다(서버 자유 글은 옮기지 않음)', async () => {
    await runPlanningJob(bootstrapJob(), (await context(home, fakeApi().api)).ctx);
    const fake = fakeApi((call) => (call.op === 'submitDraft'
      ? floorError({ floor: [{ draft: 1, role: 'qa', modelId: 'gpt-6.2-sol', effort: 'medium', floors: ['DB_HIGH'] }] }) : undefined));
    const { ctx } = await context(home, fake.api);
    const outcome = await runPlanningJob(bootstrapJob({ id: '11111111-1111-4111-8111-333333333333', fence: 2, resumeStep: 'draft' }), ctx);
    const message = 'WBS 초안 작성 실패: submitDraft GRADE_BELOW_FLOOR(1): draft:1/qa/gpt-6.2-sol/medium/DB_HIGH';
    expect(outcome).toEqual({ status: 'failed', error: { code: 'PLANNING_STEP_FAILED', message } });
    const failed = fake.calls.filter((c) => c.op === 'reportBootstrapProgress').map((c) => (c.request.body as { status: string; note?: string }))
      .find((b) => b.status === 'fail');
    expect(failed?.note).toBe(message);
    expect(fake.ops().filter((op) => op === 'submitDraft')).toHaveLength(1);
  });

  test('details.floor가 없거나 모양이 틀린 400은 지금처럼 VALIDATION_FAILED로 남고, 많으면 앞 4개와 전체 수만 싣는다', () => {
    expect(floorFailureText({})).toBeNull();
    expect(floorFailureText({ floor: [{ task: '자유 글', role: 'qa', modelId: 'a', effort: 'b', floors: ['DB_HIGH'] }] })).toBeNull();
    const many = Array.from({ length: 6 }, (_, i) => ({ task: `TASK-000${String(i + 1)}`, role: 'qa', modelId: 'gpt-5.5', effort: 'medium', floors: ['VERIFY_GE_DEV', '자유 글'] }));
    expect(floorFailureText({ floor: many })).toBe('GRADE_BELOW_FLOOR(6): TASK-0001/qa/gpt-5.5/medium/VERIFY_GE_DEV, TASK-0002/qa/gpt-5.5/medium/VERIFY_GE_DEV, '
      + 'TASK-0003/qa/gpt-5.5/medium/VERIFY_GE_DEV, TASK-0004/qa/gpt-5.5/medium/VERIFY_GE_DEV');
  });
});
