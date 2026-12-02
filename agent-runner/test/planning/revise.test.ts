import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { DraftContent, EstimateRequest, ReviseContent, ReviseRequest, RulesRequest } from '../../src/planning/agents.ts';
import { judgedContentHash } from '../../src/planning/binding.ts';
import { planningAgents } from '../../src/planning/cli.ts';
import { runPlanningJob } from '../../src/planning/index.ts';
import { judgedOfDraftTask } from '../../src/planning/judged.ts';
import { mergeRevise, reviseNeighbors } from '../../src/planning/revise.ts';
import { apiError, bodyOf, bootstrapJob, context, draftContent, fakeApi, progress, tempHome } from './harness.ts';

/*
 * 「부분 수정」(resumeStep=revise, 가이드 밖 owner 결정 2026-12-02).
 * 운영 r6 모양: 「Fastify 서버 골격 · health」(S1)가 /health 응답을 계약 없이 구현해 규칙 7(계약 먼저) 불충족으로 승인 보류.
 * 고치는 법: /health 계약을 계약 Task(C1)에 넣고 S1의 선행으로 둔다. 다른 Task는 그대로 둔다.
 */

let home: string;
let cleanup: () => Promise<void>;
beforeEach(async () => ({ home, cleanup } = await tempHome()));
afterEach(async () => cleanup());

type Task = DraftContent['tasks'][number];
const base = draftContent().tasks[0] as Task;
const task = (ref: string, wpRef: string, title: string, over: Partial<Task> = {}): Task & { estimate: Record<string, unknown> } => ({
  ...base, ref, wpRef, title, ...over,
  estimate: { estHours: 2, loHours: 1, hiHours: 3, confidence: '중', basis: '앞 추정', agreedBy: ['Claude', 'Codex'] },
});
/** B1 빌드 → C1 계약, B1 → S1 서버 골격 → U1 사용자 API, B1 → X1 화면(무관) */
const r6 = () => ({
  phases: [{ ref: 'ph1', title: '기반' }],
  wps: [{ ref: 'wp-build', phaseRef: 'ph1', title: '빌드' }, { ref: 'wp-contract', phaseRef: 'ph1', title: '계약' }, { ref: 'wp-server', phaseRef: 'ph1', title: '서버' }],
  tasks: [
    task('B1', 'wp-build', '빌드·검사 정의'),
    task('C1', 'wp-contract', 'OpenAPI 공통 골격', { overview: { ...base.overview, scope: ['공통 오류 응답'] } as NonNullable<Task['overview']> }),
    task('S1', 'wp-server', 'Fastify 서버 골격 · health 구현', { overview: { ...base.overview, scope: ['GET /health 응답 구현'] } as NonNullable<Task['overview']> }),
    task('U1', 'wp-server', '사용자 API'),
    task('X1', 'wp-server', '화면 목록'),
  ],
  deps: [
    { predRef: 'B1', succRef: 'C1', depType: 'FS' as const }, { predRef: 'B1', succRef: 'S1', depType: 'FS' as const },
    { predRef: 'S1', succRef: 'U1', depType: 'FS' as const }, { predRef: 'B1', succRef: 'X1', depType: 'FS' as const },
  ],
});
const holds = [{ ref: 'S1', rule: 'contract' as const, reason: '불충족 — Claude: GET /health 응답을 계약 없이 구현함' }];
function reviseJob(targets: string[], over: { id?: string; fence?: number } = {}) {
  const job = bootstrapJob({ resumeStep: 'revise', runNo: 2, ...over });
  job.payload.revise = { revision: 6, targets, instruction: '/health 계약을 계약 Task에 넣고 서버 골격의 선행으로 두세요', holds, draft: r6() as never };
  return job;
}
const replies = { submitRevise: { status: 201, body: { revision: 7 } } } as const;
const reply = (op: string) => (op === 'submitRevise' ? replies.submitRevise : undefined);
const plain = (ref: string) => {
  const copy: Record<string, unknown> = { ...r6().tasks.find((t) => t.ref === ref) };
  delete copy.estimate;
  return copy as Task;
};
const withScope = (ref: string, scope: string[]) => ({ ...plain(ref), overview: { ...plain(ref).overview, scope } as NonNullable<Task['overview']> });
/** 정석 수정: C1 범위에 /health 계약 추가, C1 → S1 선행 추가(S1 내용은 그대로) */
const contractFix = (): ReviseContent => ({
  tasks: [withScope('C1', ['공통 오류 응답', 'GET /health 응답 계약'])],
  depsAdd: [{ predRef: 'C1', succRef: 'S1', depType: 'FS' }], depsRemove: [],
});

describe('부분 수정', () => {
  test('고른 Task만 고치고, 바뀐 Task만 추정·바뀐 Task와 관계가 바뀐 Task만 판단해 보고한다(유료 보통 5번)', async () => {
    const fake = fakeApi((call) => reply(call.op));
    const { ctx, claude, codex, ws } = await context(home, fake.api);
    claude.reviseValue = contractFix;
    const outcome = await runPlanningJob(reviseJob(['S1', 'C1']), ctx);

    expect(outcome).toEqual({ status: 'done', result: { revised: 2, revision: 7 } });
    expect(fake.schemaErrors).toEqual([]);
    expect(progress(fake.calls)).toEqual(['revise:run']);
    expect(fake.ops()).toEqual(['reportBootstrapProgress', 'submitRevise']);
    expect(ws.calls).toEqual([]);
    // 작성자(Claude) 수정 1번 + 두 Agent 추정 1번씩 + 두 Agent 판단 1번씩 = 5번
    expect(claude.calls.map((c) => c.method)).toEqual(['reviseDraft', 'estimate', 'judgeRules']);
    expect(codex.calls.map((c) => c.method)).toEqual(['estimate', 'judgeRules']);
    const asked = claude.calls[0]?.request as ReviseRequest;
    expect(asked).toMatchObject({ targets: ['S1', 'C1'], instruction: expect.stringContaining('/health'), holds });
    expect(asked.neighbors.sort()).toEqual(['B1', 'U1']);
    expect(asked.guide).toContain('neighbors');
    expect(asked.decisionGuide).toEqual(expect.any(String));
    // 추정은 내용이 바뀐 C1만. 판단은 C1과 관계가 바뀐 S1(내용 그대로)만. 나머지(B1·U1·X1)는 묻지 않는다.
    expect((codex.calls[0]?.request as EstimateRequest).tasks.map((t) => t.ref)).toEqual(['C1']);
    const judged = codex.calls[1]?.request as RulesRequest;
    expect(judged.subjects.map((s) => s.target)).toEqual(['C1', 'S1']);
    // 관계 정보는 고친 뒤 그래프다: S1의 선행에 C1이 있다.
    expect((judged.subjects[1] as unknown as { relations: { predecessors: unknown[] } }).relations.predecessors).toEqual([{ target: 'B1', depType: 'FS' }, { target: 'C1', depType: 'FS' }]);

    const body = bodyOf(fake.calls, 'submitRevise') as { revision: number; tasks: (Task & { estimate: { agreedBy: string[] }; judgedRules: { items: { sourceRef: string }[] } })[]; deps: unknown[]; judgements: { target: string; judgedRules: { items: { sourceRef: string }[] } }[] };
    expect(body.revision).toBe(6);
    expect(body.tasks.map((t) => t.ref)).toEqual(['C1']);
    expect(body.tasks[0]?.estimate.agreedBy).toEqual(['Claude', 'Codex']);
    expect(body.tasks[0]?.judgedRules.items[0]?.sourceRef).toBe(`sha256:${judgedContentHash(judgedOfDraftTask(withScope('C1', ['공통 오류 응답', 'GET /health 응답 계약'])))}`);
    expect(body.deps).toEqual([...r6().deps, { predRef: 'C1', succRef: 'S1', depType: 'FS' }]);
    expect(body.judgements.map((j) => j.target)).toEqual(['S1']);
    expect(body.judgements[0]?.judgedRules.items[0]?.sourceRef).toBe(`sha256:${judgedContentHash(judgedOfDraftTask(plain('S1')))}`);
  });

  test('새 Task 제안: 새 Task와 고친 Task만 추정·판단하고, 새 Task는 같은 Work Package 끝에 들어간다', async () => {
    const fake = fakeApi((call) => reply(call.op));
    const { ctx, claude, codex } = await context(home, fake.api);
    claude.reviseValue = () => ({
      tasks: [withScope('S1', ['계약대로 GET /health 구현']), { ...plain('C1'), ref: 'N1', wpRef: 'wp-contract', title: '/health 응답 계약' }],
      depsAdd: [{ predRef: 'B1', succRef: 'N1', depType: 'FS' }, { predRef: 'N1', succRef: 'S1', depType: 'FS' }], depsRemove: [],
    });
    expect(await runPlanningJob(reviseJob(['S1']), ctx)).toMatchObject({ status: 'done' });
    // 고친 뒤 초안 순서: N1은 계약 Work Package 끝(C1 뒤)이라 S1보다 앞이다.
    expect((codex.calls[0]?.request as EstimateRequest).tasks.map((t) => t.ref)).toEqual(['N1', 'S1']);
    // B1은 새 관계(B1 → N1)의 끝이라 관계만 바뀐 Task로 다시 판단받는다.
    expect((codex.calls[1]?.request as RulesRequest).subjects.map((s) => s.target)).toEqual(['N1', 'S1', 'B1']);
    const body = bodyOf(fake.calls, 'submitRevise') as { tasks: { ref: string }[]; judgements: { target: string }[] };
    expect(body.tasks.map((t) => t.ref)).toEqual(['N1', 'S1']);
    expect(body.judgements.map((j) => j.target)).toEqual(['B1']);
  });

  test('범위 밖 수정(무관한 Task·직접 연결 Task의 제목)은 추정·판단을 사지 않고 단계 실패로 멈춘다', async () => {
    for (const bad of [
      () => ({ tasks: [{ ...plain('X1'), title: '화면 목록 고침' }], depsAdd: [], depsRemove: [] }),
      () => ({ tasks: [{ ...plain('U1'), title: '사용자 API 고침' }], depsAdd: [], depsRemove: [] }),
      // B1은 S1의 직접 선행이지만, B1 → X1은 고른 Task(S1)에 닿지 않는 관계다.
      () => ({ tasks: [], depsAdd: [], depsRemove: [{ predRef: 'B1', succRef: 'X1' }] }),
      () => ({ tasks: [{ ...plain('C1'), ref: 'N9', title: '외딴 새 Task' }], depsAdd: [], depsRemove: [] }),
    ]) {
      const fake = fakeApi((call) => reply(call.op));
      const { ctx, claude, codex } = await context(home, fake.api);
      claude.reviseValue = bad;
      const outcome = await runPlanningJob(reviseJob(['S1']), ctx);
      expect(outcome).toMatchObject({ status: 'failed', error: { code: 'PLANNING_STEP_FAILED' } });
      expect(progress(fake.calls)).toEqual(['revise:run', 'revise:fail']);
      expect(fake.ops()).not.toContain('submitRevise');
      expect(claude.calls.map((c) => c.method)).toEqual(['reviseDraft']);
      expect(codex.calls).toEqual([]);
      await cleanup();
      ({ home, cleanup } = await tempHome());
    }
  });

  test('직접 연결 Task는 범위·인수 조건만 고칠 수 있다. 같은 내용을 그대로 보낸 Task는 바뀐 Task가 아니다', () => {
    const request = { draft: r6() as never, targets: ['S1'], neighbors: reviseNeighbors(r6().deps, ['S1']), subagentDefs: [] };
    const ok = mergeRevise(request, { tasks: [{ ...plain('U1'), ac: [{ given: '계약', when: '호출', then: '200', method: '자동 테스트' }] }, plain('B1')], depsAdd: [], depsRemove: [] });
    expect(ok).toMatchObject({ revised: { changed: ['U1'], added: [], relations: [] } });
    expect(mergeRevise(request, { tasks: [plain('S1'), plain('U1')], depsAdd: [], depsRemove: [] })).toEqual({ problem: expect.stringContaining('고친 내용이 없습니다') });
    expect(mergeRevise(request, { tasks: [], depsAdd: [{ predRef: 'U1', succRef: 'S1', depType: 'FS' }], depsRemove: [] })).toEqual({ problem: expect.stringContaining('순환') });
    // 종류만 바뀐 관계도 관계 변경이다(양 끝을 다시 판단).
    expect(mergeRevise(request, { tasks: [], depsAdd: [{ predRef: 'S1', succRef: 'U1', depType: 'SS' }], depsRemove: [] })).toMatchObject({ revised: { relations: ['S1', 'U1'] } });
  });

  // PR #56 Codex 리뷰 P2: 문제 문장은 실패 메모로 화면에 간다. 서버가 바꿀 수 없는 새 Task·없는 Task의 참조 이름은 쓰지 않는다.
  test('새 Task·없는 Task에 대한 문제 문장은 참조 이름 대신 제목·설명을 쓴다(초안 Task 참조 이름은 서버가 WBS 번호·제목으로 바꾼다)', () => {
    const request = { draft: r6() as never, targets: ['S1'], neighbors: reviseNeighbors(r6().deps, ['S1']), subagentDefs: [] };
    const fresh = { ...plain('C1'), ref: 'N9', wpRef: 'wp-server', title: '/health 응답 계약' };
    const problems = [
      mergeRevise(request, { tasks: [fresh], depsAdd: [], depsRemove: [] }),
      mergeRevise(request, { tasks: [{ ...fresh, wpRef: 'wp-ghost' }], depsAdd: [{ predRef: 'N9', succRef: 'S1', depType: 'FS' }], depsRemove: [] }),
      mergeRevise(request, { tasks: [fresh, fresh], depsAdd: [], depsRemove: [] }),
      mergeRevise(request, { tasks: [], depsAdd: [{ predRef: 'Z7', succRef: 'S1', depType: 'FS' }], depsRemove: [] }),
    ].map((r) => ('problem' in r ? r.problem : ''));
    expect(problems[0]).toBe('새 Task 「/health 응답 계약」는 고른 Task나 직접 연결된 Task와 선행 관계로 이어져야 합니다.');
    expect(problems[1]).toBe('새 Task 「/health 응답 계약」의 Work Package가 초안에 없습니다. 초안에 있는 Work Package를 고르세요.');
    expect(problems[2]).toContain('새 Task 「/health 응답 계약」를 두 번');
    expect(problems[3]).toBe('선행 관계(초안에도 새 Task에도 없는 Task → S1)가 없는 Task를 가리킵니다.');
    for (const text of problems) expect(text).not.toMatch(/N9|Z7|wp-/);
  });

  test('실패 뒤 팀장이 같은 Task·같은 지시로 다시 요청하면(새 job) 이미 받은 수정·추정 답은 다시 사지 않는다', async () => {
    const first = fakeApi((call) => (call.op === 'submitRevise' ? apiError('submitRevise', 409, 'INVALID_TRANSITION') : undefined));
    const one = await context(home, first.api);
    one.claude.reviseValue = contractFix;
    one.claude.fail.judgeRules = new Error('Claude 중단');
    expect(await runPlanningJob(reviseJob(['S1', 'C1']), one.ctx)).toMatchObject({ status: 'failed' });
    expect(progress(first.calls)).toEqual(['revise:run', 'revise:fail']);

    const again = fakeApi((call) => reply(call.op));
    const two = await context(home, again.api);
    two.claude.reviseValue = contractFix;
    expect(await runPlanningJob(reviseJob(['S1', 'C1'], { id: '11111111-1111-4111-8111-666666666666', fence: 4 }), two.ctx)).toMatchObject({ status: 'done' });
    expect(two.claude.calls.map((c) => c.method)).toEqual(['judgeRules']);
    expect(two.codex.calls).toEqual([]);
  });

  test('고칠 Task가 없거나 초안에 없는 Task를 가리키면 Agent를 부르지 않고 멈춘다', async () => {
    const fake = fakeApi();
    const { ctx, claude, codex } = await context(home, fake.api);
    const unknown = reviseJob(['S9']);
    expect(await runPlanningJob(unknown, ctx)).toMatchObject({ status: 'failed', error: { code: 'UNSUPPORTED_PAYLOAD' } });
    expect(claude.calls.length + codex.calls.length).toBe(0);
  });

  /*
   * 실제 CLI 어댑터(planningAgents)를 거친 유료 호출 수. 형식 수정은 다른 Planning 호출과 같은 규칙(호출마다 최대 1번 더)이다.
   * 범위를 어긴 수정 답도 형식 수정 요청으로 한 번 다시 받는다.
   */
  const lines = (records: unknown[]) => ({ code: 0, stderr: '', stdout: records.map((r) => `${JSON.stringify(r)}\n`).join('') });
  const cliReply = (agent: 'Claude' | 'Codex', text: string) => (agent === 'Codex'
    ? lines([{ type: 'thread.started', thread_id: 'thread-1' }, { type: 'item.completed', item: { type: 'agent_message', text } }, { type: 'turn.completed', usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } }])
    : lines([{ type: 'system', subtype: 'init', session_id: 'session-1' }, { type: 'result', subtype: 'success', is_error: false, result: text }]));
  const answer = (prompt: string, outOfScope: boolean) => {
    const method = /^Planning 질문: (\w+)/.exec(prompt)?.[1];
    const request = JSON.parse(prompt.slice(prompt.lastIndexOf('\n요청: ') + '\n요청: '.length)) as { tasks?: { ref: string }[]; subjects?: { target: string }[]; rules?: string[] };
    if (method === 'reviseDraft') return JSON.stringify(outOfScope ? { tasks: [{ ...plain('X1'), title: '무관한 수정' }], depsAdd: [], depsRemove: [] } : contractFix());
    if (method === 'estimate') return JSON.stringify((request.tasks ?? []).map(({ ref }) => ({ ref, estHours: 2, loHours: 1, hiHours: 3, confidence: '중', basis: '근거' })));
    return JSON.stringify((request.subjects ?? []).flatMap(({ target }) => (request.rules ?? []).map((rule) => ({ target, rule, result: 'met', basis: `${target} ${rule} 충족` }))));
  };
  async function adapterRun(outOfScopeFirst: number) {
    const calls: string[] = [];
    const agents = planningAgents(async (agent, prompt) => {
      calls.push(`${agent}:${/^Planning 질문: (\w+)/.exec(prompt)?.[1] ?? ''}`);
      return cliReply(agent, answer(prompt, calls.filter((c) => c.endsWith(':reviseDraft')).length <= outOfScopeFirst));
    });
    const fake = fakeApi((call) => reply(call.op));
    const { ctx } = await context(home, fake.api, { agents });
    return { outcome: await runPlanningJob(reviseJob(['S1', 'C1']), ctx), calls, fake };
  }

  test('실제 어댑터: 형식이 맞으면 유료 호출은 수정 1 + 추정 2 + 판단 2 = 5번이다', async () => {
    const { outcome, calls, fake } = await adapterRun(0);
    expect(outcome).toMatchObject({ status: 'done' });
    expect(fake.schemaErrors).toEqual([]);
    expect(calls).toEqual(['Claude:reviseDraft', 'Codex:estimate', 'Claude:estimate', 'Codex:judgeRules', 'Claude:judgeRules']);
  });

  test('실제 어댑터: 범위 밖 수정 답은 형식 수정 1번으로 다시 받고, 그래도 어기면 추정·판단을 사지 않고 멈춘다', async () => {
    const fixed = await adapterRun(1);
    expect(fixed.outcome).toMatchObject({ status: 'done' });
    expect(fixed.calls.filter((c) => c.endsWith(':reviseDraft'))).toHaveLength(2);
    expect(fixed.calls).toHaveLength(6);
    await cleanup();
    ({ home, cleanup } = await tempHome());
    const broken = await adapterRun(9);
    expect(broken.outcome).toMatchObject({ status: 'failed' });
    expect(broken.calls).toEqual(['Claude:reviseDraft', 'Claude:reviseDraft']);
    expect(broken.fake.ops()).not.toContain('submitRevise');
  });
});
