import { describe, expect, test } from 'vitest';
import { judgementOf, type JudgedRules, type LeadDecision } from '../../src/index.ts';

/*
 * 팀장 결정(2026-12-02 owner 결정, 설계 가이드 밖 규칙). 두 Agent 합의가 없을 때만, 같은 내용에 대한 유효한 결정을 판단으로 인정한다.
 */
const HASH = 'a'.repeat(64);
const decision = (over: Partial<LeadDecision> = {}): LeadDecision => ({
  rule: 'revert', result: 'met', decidedBy: '팀장', reason: '사용처는 다음 Task에서 바꿈', decidedAt: '2026-12-02T01:00:00.000Z', subjectHash: HASH,
  agents: { Claude: { result: 'met' }, Codex: { result: 'not_met', basis: '공통과 사용처를 같이 바꿈' } }, ...over,
});
const record = (...leadDecisions: LeadDecision[]): JudgedRules => ({ schemaVersion: 1, items: [], leadDecisions });

describe('팀장 결정의 판단 인정', () => {
  test('같은 내용의 결정은 그 결론을 판단으로 쓰고, 화면 문구에 결정자·사유·두 Agent 결론을 담는다', () => {
    expect(judgementOf(record(decision()), 'revert', HASH)).toEqual({ state: 'met', detail: '충족 — 팀장 결정: 사용처는 다음 Task에서 바꿈 (Claude 충족 · Codex 불충족)' });
    expect(judgementOf(record(decision({ result: 'not_met' })), 'revert', HASH).state).toBe('not_met');
    // 다른 규칙의 결정은 쓰지 않는다.
    expect(judgementOf(record(decision()), 'contract', HASH).state).toBe('missing');
  });

  test('Task 내용이 바뀌면(지문 불일치) 결정도 무효다', () => {
    expect(judgementOf(record(decision()), 'revert', 'b'.repeat(64)).state).toBe('missing');
    expect(judgementOf(record(decision()), 'revert', null).state).toBe('missing');
  });

  test('결정자·사유·시각·두 Agent 결론이 없거나 같은 규칙이 두 번이면 결정이 아니다', () => {
    for (const bad of [
      decision({ decidedBy: 'Claude' as never }), decision({ reason: '  ' }), decision({ decidedAt: '2026-02-30T00:00:00Z' }),
      decision({ agents: { Claude: { result: 'met' } } as never }), decision({ agents: { Claude: { result: 'yes' }, Codex: { result: 'met' } } as never }),
    ]) expect(judgementOf(record(bad), 'revert', HASH).state, JSON.stringify(bad)).toBe('missing');
    expect(judgementOf(record(decision(), decision({ result: 'not_met' })), 'revert', HASH).state).toBe('missing');
  });

  test('두 Agent의 유효한 합의가 있으면 합의가 먼저다', () => {
    const agreed: JudgedRules = { schemaVersion: 1, leadDecisions: [decision()], items: [
      { rule: 'revert', result: 'not_met', agreedBy: ['Claude', 'Codex'], basis: '합의 근거', subjectHash: HASH, judgedAt: '2026-12-02T01:00:00Z', sourceRef: `sha256:${HASH}` }] };
    expect(judgementOf(agreed, 'revert', HASH)).toMatchObject({ state: 'not_met', detail: expect.stringContaining('합의 근거') });
  });
});
