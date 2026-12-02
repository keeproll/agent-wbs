import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { RulesRequest } from '../../src/planning/agents.ts';
import { judgedContentHash } from '../../src/planning/binding.ts';
import { runPlanningJob } from '../../src/planning/index.ts';
import { judgedOfDraftTask } from '../../src/planning/judged.ts';
import { apiError, bodyOf, bootstrapJob, context, draftContent, fakeApi, progress, tempHome } from './harness.ts';

/*
 * 「의견 다른 항목만 다시 판단」(resumeStep=rejudge, 2026-12-02 owner 결정).
 * 운영 r3: 초안 Task는 그대로 두고 두 Agent 결론이 갈린 (Task, 규칙)만 다시 묻는다. 유료 호출은 Agent마다 1번.
 */

let home: string;
let cleanup: () => Promise<void>;
beforeEach(async () => ({ home, cleanup } = await tempHome()));
afterEach(async () => cleanup());

const draft = () => {
  const content = draftContent();
  // DraftContent 타입은 estimate를 빼 두지만 harness 값에는 있다. 다시 판단 payload 초안은 합친 추정을 가진다.
  return { ...content, tasks: content.tasks.map((t) => {
    const full = t as typeof t & { estimate: Record<string, unknown> };
    return { ...full, estimate: { ...full.estimate, agreedBy: ['Claude' as const, 'Codex' as const] } };
  }) };
};
const items = [
  { target: 'T1', rule: 'contract' as const, results: { Claude: 'met' as const, Codex: 'not_met' as const }, bases: { Claude: '계약은 앞에서 분리됨', Codex: 'API 응답 형식을 함께 바꿈' } },
  // 2026-12-02 이전 초안은 근거(bases)가 없다.
  { target: 'T2', rule: 'revert' as const, results: { Claude: 'not_met' as const, Codex: 'met' as const } },
];
function rejudgeJob(over: { id?: string; fence?: number } = {}) {
  const job = bootstrapJob({ resumeStep: 'rejudge', runNo: 3, ...over });
  job.payload.rejudge = { revision: 4, items, draft: draft() as never };
  return job;
}
const submitted = { submitRejudge: { status: 201, body: { revision: 5 } } } as const;
const reply = (op: string) => (op === 'submitRejudge' ? submitted.submitRejudge : undefined);

describe('의견 다른 항목만 다시 판단', () => {
  test('갈린 항목만 두 Agent에게 한 번씩, 자기·상대의 앞선 결론과 근거를 함께 물어 합의·다시 갈림을 보고한다', async () => {
    const fake = fakeApi((call) => reply(call.op));
    const { ctx, claude, codex, ws } = await context(home, fake.api);
    // Claude는 T1 계약 기준을 그대로 충족, Codex는 Claude 근거를 보고 충족으로 바꿈 → 합의. T2 되돌리기는 다시 갈림.
    claude.verdicts['T2:revert'] = 'not_met';
    const outcome = await runPlanningJob(rejudgeJob(), ctx);

    expect(outcome).toEqual({ status: 'done', result: { rejudged: 2, revision: 5 } });
    expect(fake.schemaErrors).toEqual([]);
    expect(progress(fake.calls)).toEqual(['rejudge:run']);
    expect(fake.ops()).toEqual(['reportBootstrapProgress', 'submitRejudge']);
    // 유료 호출: Agent마다 1번. 분석·초안·추정은 다시 하지 않고 작업 공간도 건드리지 않는다.
    expect(claude.calls.map((c) => c.method)).toEqual(['judgeRules']);
    expect(codex.calls.map((c) => c.method)).toEqual(['judgeRules']);
    expect(ws.calls).toEqual([]);
    const asked = codex.calls[0]?.request as RulesRequest;
    expect(asked.subjects.map((s) => s.target)).toEqual(['T1', 'T2']);
    expect(asked.rules).toEqual(['revert', 'contract']);
    expect(asked.rejudge?.items).toEqual([
      { target: 'T1', rule: 'contract', yours: { result: 'not_met', basis: 'API 응답 형식을 함께 바꿈' }, other: { agent: 'Claude', result: 'met', basis: '계약은 앞에서 분리됨' } },
      { target: 'T2', rule: 'revert', yours: { result: 'met', basis: null }, other: { agent: 'Claude', result: 'not_met', basis: null } },
    ]);
    expect(asked.rejudge?.guide).toContain('상대');
    // 관계 정보: 처음 판단과 같은 모양(선행·후행).
    expect((asked.subjects[0] as unknown as { relations: { successors: unknown[] } }).relations.successors).toEqual([{ target: 'T2', depType: 'FS' }]);
    expect(asked.decisionGuide).toEqual(expect.any(String));

    const body = bodyOf(fake.calls, 'submitRejudge') as { revision: number; judgements: { target: string; judgedRules: { items: { rule: string; sourceRef: string; agreedBy: string[] }[] } }[]; disagreements: unknown[] };
    expect(body.revision).toBe(4);
    // 물은 항목만 기록한다: 가짜 Agent가 함께 답한 T1 되돌리기·T2 계약은 버린다.
    expect(body.judgements).toHaveLength(1);
    expect(body.judgements[0]?.target).toBe('T1');
    expect(body.judgements[0]?.judgedRules.items.map((i) => i.rule)).toEqual(['contract']);
    expect(body.judgements[0]?.judgedRules.items[0]?.agreedBy).toEqual(['Claude', 'Codex']);
    // 판단은 초안 Task 내용 그대로를 본 판단이다(서버 subjectHash와 같은 지문).
    expect(body.judgements[0]?.judgedRules.items[0]?.sourceRef).toBe(`sha256:${judgedContentHash(judgedOfDraftTask(draft().tasks[0] as never))}`);
    expect(body.disagreements).toEqual([{ target: 'T2', rule: 'revert', results: { Claude: 'not_met', Codex: 'met' }, bases: { Claude: 'Claude: revert 근거', Codex: 'Codex: revert 근거' } }]);
  });

  test('실패 뒤 팀장이 같은 초안으로 다시 누르면(새 job) 이미 받은 답은 다시 사지 않는다', async () => {
    const first = fakeApi((call) => (call.op === 'submitRejudge' ? apiError('submitRejudge', 409, 'INVALID_TRANSITION') : undefined));
    const one = await context(home, first.api);
    one.claude.fail.judgeRules = new Error('Claude 중단');
    expect(await runPlanningJob(rejudgeJob(), one.ctx)).toMatchObject({ status: 'failed', error: { code: 'PLANNING_STEP_FAILED' } });
    expect(progress(first.calls)).toEqual(['rejudge:run', 'rejudge:fail']);
    expect(one.codex.called('judgeRules')).toBe(1);

    const again = fakeApi((call) => reply(call.op));
    const two = await context(home, again.api);
    const outcome = await runPlanningJob(rejudgeJob({ id: '11111111-1111-4111-8111-555555555555', fence: 9 }), two.ctx);
    expect(outcome).toMatchObject({ status: 'done' });
    expect(two.codex.called('judgeRules')).toBe(0);
    expect(two.claude.called('judgeRules')).toBe(1);
  });

  test('다시 물을 항목이 없거나 초안에 없는 Task를 가리키면 Agent를 부르지 않고 멈춘다', async () => {
    const fake = fakeApi();
    const { ctx, claude, codex } = await context(home, fake.api);
    const empty = bootstrapJob({ resumeStep: 'rejudge' });
    expect(await runPlanningJob(empty, ctx)).toMatchObject({ status: 'failed', error: { code: 'UNSUPPORTED_PAYLOAD' } });
    const unknown = rejudgeJob();
    if (unknown.payload.rejudge) unknown.payload.rejudge.items = [{ ...items[0], target: 'T9' } as never];
    expect(await runPlanningJob(unknown, ctx)).toMatchObject({ status: 'failed', error: { code: 'UNSUPPORTED_PAYLOAD' } });
    expect(claude.calls.length + codex.calls.length).toBe(0);
    expect(fake.calls).toEqual([]);
  });
});
