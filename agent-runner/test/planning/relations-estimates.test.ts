import { afterEach, beforeEach, expect, test } from 'vitest';
import { runPlanningJob } from '../../src/planning/index.ts';
import { agreeEstimates } from '../../src/planning/consensus.ts';
import { fingerprint } from '../../src/planning/binding.ts';
import { proposalRelations, withRelations } from '../../src/planning/relations.ts';
import { judgedOfDraftTask } from '../../src/planning/judged.ts';
import { addOp, bootstrapJob, context, draftContent, fakeApi, tempHome, wbsSnapshot } from './harness.ts';

let home: string;
let cleanup: () => Promise<void>;
beforeEach(async () => ({ home, cleanup } = await tempHome()));
afterEach(async () => cleanup());

test('초안·독립 추정은 작업량 정의·현재 상한을 받고 판단은 선행·후행·같은 묶음·공통 파일을 받는다', async () => {
  const fake = fakeApi();
  const { ctx, claude, codex } = await context(home, fake.api);
  const draft = draftContent();
  for (const task of draft.tasks) task.spec = { req: [], work: [], steps: [], inputs: [], outputs: [], files: ['src/shared.ts'], constraints: [], errors: [], docs: [], verify: [] };
  claude.draftValue = draft;
  const job = bootstrapJob({ resumeStep: 'draft' });
  Object.assign(job.payload, { splitSettings: { maxHours: 3, maxFiles: 5 } });
  expect((await runPlanningJob(job, ctx)).status).toBe('done');
  for (const agent of [claude, codex]) {
    const estimate = agent.calls.find(c => c.method === 'estimate')?.request;
    expect(estimate).toMatchObject({ splitSettings: { maxHours: 3, maxFiles: 5 }, workloadGuide: expect.stringContaining('세션이 실제 작업하는 시간'), decisionGuide: expect.any(String) });
    const request = agent.calls.find(c => c.method === 'judgeRules')?.request;
    expect(request).toMatchObject({ decisionGuide: expect.any(String), subjects: [
      { target: 'T1', relations: { successors: [{ target: 'T2', depType: 'FS' }], sameWp: ['T2'], sharedFiles: [{ target: 'T2', files: ['src/shared.ts'] }] } },
      { target: 'T2', relations: { predecessors: [{ target: 'T1', depType: 'FS' }], sameWp: ['T1'] } },
    ] });
    expect(JSON.stringify(request)).toContain('Task T2');
  }
  expect(claude.calls.find(c => c.method === 'draft')?.request).toMatchObject({ splitSettings: { maxHours: 3, maxFiles: 5 }, workloadGuide: expect.stringContaining('세션이 실제 작업하는 시간') });
  expect(fake.schemaErrors).toEqual([]);
});

test('범위 통합만으로 불확실해진 경우에도 원래 두 추정은 별도로 보존하고 공식은 유지한다', () => {
  const claude = { ref: 'T1', loHours: 1, estHours: 1.5, hiHours: 2.5, confidence: '상' as const, basis: '구현과 검증' };
  const codex = { ...claude, loHours: 2, estHours: 3, hiHours: 5, basis: '관련 시험 포함' };
  const [merged] = agreeEstimates(['T1'], { Claude: [claude], Codex: [codex] });
  expect(merged).toMatchObject({ loHours: 1, estHours: 2.3, hiHours: 5, independentEstimates: {
    Claude: { loHours: 1, estHours: 1.5, hiHours: 2.5, basis: '구현과 검증' },
    Codex: { loHours: 2, estHours: 3, hiHours: 5, basis: '관련 시험 포함' },
  } });
});

test('관계 정보는 충돌 묶음·상대 계약 내용도 포함하며 상대 내용만 바뀌어도 요청 지문이 바뀐다', () => {
  const content = judgedOfDraftTask(draftContent().tasks[0] as NonNullable<ReturnType<typeof draftContent>['tasks'][number]>);
  const tasks = [
    { target: 'A', wp: 'one', workType: 'Implementation', content: { ...content, conflictGroup: '공통' } },
    { target: 'B', wp: 'two', workType: 'Design', content: { ...content, title: '공유 계약', conflictGroup: '공통' } },
  ];
  const subject = [{ target: 'A', content: tasks[0]?.content ?? content }];
  const before = withRelations(subject, tasks, []);
  expect(before.subjects[0]?.relations).toMatchObject({ sameWp: [], sameConflictGroup: ['B'], tasks: ['B'] });
  expect(before.relationTasks).toMatchObject([{ target: 'B', content: { title: '공유 계약' } }]);
  tasks[1] = { ...tasks[1] as typeof tasks[number], content: { ...content, title: '계약 변경됨', conflictGroup: '공통' } };
  expect(fingerprint(withRelations(subject, tasks, []))).not.toBe(fingerprint(before));
  expect(withRelations(subject, [], []).subjects[0]?.relations.available).toBe(false);
});

test('변경 제안 판단은 추가·삭제한 선행 관계와 취소 Task를 변경 후 그래프에 반영한다', () => {
  const base = wbsSnapshot();
  const first = base.tasks[0];
  if (!first) throw new Error('시험 Task 없음');
  const target = { ...first, taskKey: 'TASK-0002' };
  const snapshot = { ...base, tasks: [first, target], dependencies: [{ pred: first.taskKey, succ: target.taskKey, type: 'FS' as const }] };
  const subjects = [{ target: target.taskKey, content: target.content }];
  expect(proposalRelations(subjects, snapshot, [{ op: 'dep-remove', pred: first.taskKey, succ: target.taskKey }, { op: 'dep-add', pred: first.taskKey, succ: target.taskKey, type: 'SS' }]).subjects[0]?.relations.predecessors).toEqual([{ target: first.taskKey, depType: 'SS' }]);
  expect(proposalRelations(subjects, snapshot, [{ op: 'remove', task: 'TASK-0001' }]).subjects[0]?.relations.tasks).not.toContain('TASK-0001');
  expect(proposalRelations(subjects, snapshot, [{ op: 'dep-remove', pred: 'TASK-0001', succ: target.taskKey }]).subjects[0]?.relations.predecessors).toEqual([]);
  const after = { ...target.content, conflictGroup: '상속 묶음' };
  const inherited = proposalRelations([{ target: 'NEW-1', content: after }, { target: 'NEW-2', content: after }], snapshot, [addOp('NEW-1'), addOp('NEW-2')]);
  expect(inherited.subjects[0]?.relations.sameConflictGroup).toEqual(['NEW-2']);
});
