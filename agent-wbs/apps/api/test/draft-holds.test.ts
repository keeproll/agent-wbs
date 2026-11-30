import { readFileSync } from 'node:fs';
import { DEFAULT_SPLIT_SETTINGS } from '@awbs/shared';
import { expect, test } from 'vitest';
import { draftHolds, draftSplitSummary, type StoredDraft } from '../src/project/draft.ts';

/*
 * 2026-11-30 운영 초기 분석 PL-000 초안 r1 재현(읽기 전용으로 가져온 wbs_drafts.content 그대로).
 * 화면에는 「분할 판단 필요 / 판단 기록이 없어」로 보였지만, 기록은 저장·승인 경로가 같은 subjectHash로 찾는다.
 * 보류 이유는 두 Agent가 6건 모두 not_met(기준 불충족)으로 판단했기 때문이다(질문 방향 뒤집힘, agent-runner rule-guide.ts).
 * 승인 보류(D-33)는 그대로 둔다: 불충족·미기록·내용 변경은 계속 거부된다.
 */
const r1 = (): StoredDraft => JSON.parse(readFileSync(new URL('./bootstrap-r1-draft.json', import.meta.url), 'utf8')) as StoredDraft;
const holds = (draft: StoredDraft) => draftHolds(draft, DEFAULT_SPLIT_SETTINGS).map((h) => `${h.ref}:${h.rule}:${h.code}`);

test('운영 r1: 판단 기록 6개를 모두 찾고(기록 없음 0), 결과가 불충족이라 보류한다', () => {
  expect(holds(r1())).toEqual([
    'T1:revert:JUDGEMENT_NOT_MET', 'T1:contract:JUDGEMENT_NOT_MET', 'T1:refactor:JUDGEMENT_NOT_MET',
    'T2:revert:JUDGEMENT_NOT_MET', 'T2:contract:JUDGEMENT_NOT_MET', 'T2:refactor:JUDGEMENT_NOT_MET']);
});

test('같은 기록이 충족이면 승인 보류가 없다 — 저장 경로와 승인 경로의 키·subjectHash가 맞다', () => {
  const draft = r1();
  for (const task of draft.tasks) for (const item of task.judgedRules?.items ?? []) item.result = 'met';
  expect(holds(draft)).toEqual([]);
});

test('판단 기록이 정말 없으면 계속 거부한다(기록 없음)', () => {
  const draft = r1();
  delete draft.tasks[0]?.judgedRules;
  for (const item of draft.tasks[1]?.judgedRules?.items ?? []) item.result = 'met';
  expect(holds(draft)).toEqual(['T1:revert:JUDGEMENT_MISSING', 'T1:contract:JUDGEMENT_MISSING', 'T1:refactor:JUDGEMENT_MISSING']);
});

test('판단 뒤 Task 내용이 바뀌면(subjectHash 불일치) 충족 기록도 무효라 계속 거부한다', () => {
  const draft = r1();
  for (const task of draft.tasks) for (const item of task.judgedRules?.items ?? []) item.result = 'met';
  const t2 = draft.tasks[1];
  if (!t2?.overview) throw new Error('fixture');
  t2.overview.doneCond += ' (바뀜)';
  expect(holds(draft)).toEqual(['T2:revert:JUDGEMENT_MISSING', 'T2:contract:JUDGEMENT_MISSING', 'T2:refactor:JUDGEMENT_MISSING']);
});

test('분할 점검 기준 1: 제목 괄호 안 파일 경로의 /는 목적 나열이 아니다(운영 r1 의심 2 → 0)', () => {
  expect(draftSplitSummary(r1(), DEFAULT_SPLIT_SETTINGS)).toEqual({ pass: 2, suspect: 0, violation: 0 });
});
