/**
 * 초기 WBS 승인 분할 판단 보류 문구(features/project/draftHolds.ts). 2026-11-30 운영 초안 r1 재현:
 * 기록이 있는데 결과가 불충족이면 「기록이 없어」가 아니라 Task·규칙·근거·다음 할 일을 보인다. 코드값은 쓰지 않는다.
 */
import { describe, expect, it } from 'vitest';
import { ApiError } from '../src/shared/api/client.ts';
import type { ErrorBody } from '../src/shared/api/contract.ts';
import { basisSummary, disagreementLines, draftHoldItems } from '../src/features/project/draftHolds.ts';
import { causeMessage } from '../src/shared/ui/errors.ts';

const CODE = /[A-Z]{3,}_[A-Z_]+|\b(?:revert|contract|refactor)\b/;
// 근거(Agent 자유 글)에는 규칙 키와 같은 일반 단어가 남을 수 있다. 근거에서는 모호하지 않은 코드값만 본다.
const BASIS_CODE = /[A-Z]{3,}_[A-Z_]+|(?<![\w/.-])(?:not_met|met)(?![\w/-])/;
const T1_REVERT = "Claude: 입력 자료에는 규칙 정의와 decisionGuide가 없어서, 규칙 이름 그대로 '이미 들어간 변경을 되돌리는 작업인지'로 판단했습니다. T1은 src/greet.js에 greetEn을 새로 더하는 작업(guide.md 12행)입니다.\nCodex: 기존 변경을 취소하는 단계가 없습니다.";
const item = (rule: string, result: string, basis: string) => ({ rule, result, basis, agreedBy: ['Claude', 'Codex'], judgedAt: '2026-11-30T06:34:27.074Z', sourceRef: 'sha256:x', subjectHash: 'x' });
const draft = {
  tasks: [
    { ref: 'T1', title: 'greetEn(name) 영어 인사 함수 추가 (src/greet.js)', judgedRules: { schemaVersion: 1, items: [item('revert', 'not_met', T1_REVERT), item('contract', 'not_met', 'Codex: 계약 변경 없음.')] } },
    { ref: 'T2', title: 'greet·greetEn vitest 단위 시험 정비 (src/greet.test.js)', judgedRules: { schemaVersion: 1, items: [] } },
  ],
} as never;
const held = (items: object[]) => new ApiError('rejected', 409, 'SPLIT_JUDGEMENT_REQUIRED',
  { error: { code: 'SPLIT_JUDGEMENT_REQUIRED', message: '서버 자유 글', action: '', fix: '서버 fix', errors: [], details: { items }, requestId: 'r' } } as unknown as ErrorBody);

describe('초기 WBS 승인 분할 판단 보류', () => {
  it('불충족이면 어떤 Task의 어떤 규칙이 왜 불충족인지와 재분석 안내를 보인다', () => {
    const result = draftHoldItems({ items: [
      { ref: 'T1', rule: 'revert', code: 'JUDGEMENT_NOT_MET', reason: '서버 자유 글' },
      { ref: 'T1', rule: 'contract', code: 'JUDGEMENT_NOT_MET' },
    ] }, draft);
    expect(result?.lines).toEqual([
      "「greetEn(name) 영어 인사 함수 추가 (src/greet.js)」 · 규칙 5 「혼자 되돌릴 수 있음」 — Planning 판단: 이 기준을 지키지 않음. 근거: 입력 자료에는 규칙 정의와 decisionGuide가 없어서, 규칙 이름 그대로 '이미 들어간 변경을 되돌리는 작업인지'로 판단했습니다.",
      '「greetEn(name) 영어 인사 함수 추가 (src/greet.js)」 · 규칙 7 「공유 계약 변경은 따로」 — Planning 판단: 이 기준을 지키지 않음. 근거: 계약 변경 없음.',
    ]);
    expect(result?.label).toBe('승인을 막은 판단');
    expect(result?.next).toContain('「부분 수정」');
    expect(result?.next).toContain('분할 제안은 승인된 Task에만');
    for (const text of [...(result?.lines ?? []), result?.next ?? '']) expect(text).not.toMatch(CODE);
  });

  it('기록 없음은 기록이 없거나 내용이 바뀌었다고 보이고 재분석으로 다시 판단받게 한다', () => {
    const result = draftHoldItems({ items: [{ ref: 'T2', rule: 'refactor', code: 'JUDGEMENT_MISSING' }] }, draft);
    expect(result).toEqual({ label: '판단 기록이 없는 항목', next: '「재분석 요청」으로 Planning에게 분할 기준 판단을 다시 받으세요.',
      lines: ['「greet·greetEn vitest 단위 시험 정비 (src/greet.test.js)」 · 규칙 9 「정리와 기능 변경은 따로」 — 판단 기록이 없거나, 판단한 뒤 Task 내용이 바뀌었습니다.'] });
  });

  // 2026-12-02 실사용 r1(조사 7-1): 두 Agent 결론이 갈린 판단이 「기록 없음」으로만 보여 잘림으로 오해했다.
  it('의견이 갈린 항목은 「기록 없음」이 아니라 어느 Agent가 어떤 결론인지 보이고, 보류는 그대로다', () => {
    const result = draftHoldItems({ items: [
      { ref: 'T2', rule: 'contract', code: 'JUDGEMENT_MISSING', opinions: { Claude: 'met', Codex: 'not_met' } },
      { ref: 'T2', rule: 'refactor', code: 'JUDGEMENT_MISSING' },
    ] }, draft);
    expect(result?.lines).toEqual([
      '「greet·greetEn vitest 단위 시험 정비 (src/greet.test.js)」 · 규칙 7 「공유 계약 변경은 따로」 — 서로 의견 다름: Claude는 지킴, Codex는 지키지 않음으로 판단했습니다. 합의가 없어 기록하지 않았습니다.',
      '「greet·greetEn vitest 단위 시험 정비 (src/greet.test.js)」 · 규칙 9 「정리와 기능 변경은 따로」 — 판단 기록이 없거나, 판단한 뒤 Task 내용이 바뀌었습니다.',
    ]);
    expect(result?.label).toBe('승인을 막은 판단');
    expect(result?.next).toContain('「다시 판단」');
    expect(result?.next).toContain('「팀장 결정」');
    for (const text of [...(result?.lines ?? []), result?.next ?? '']) expect(text).not.toMatch(CODE);
    // 모양이 틀린 의견(같은 결론·모르는 값)은 의견 다름으로 보이지 않는다.
    const odd = draftHoldItems({ items: [{ ref: 'T2', rule: 'contract', code: 'JUDGEMENT_MISSING', opinions: { Claude: 'met', Codex: 'met' } }] }, draft);
    expect(odd?.lines[0]).toContain('판단 기록이 없거나');
  });

  it('초안 화면에도 의견이 갈린 판단을 Task·규칙·각 Agent 결론으로 보인다', () => {
    const lines = disagreementLines({ ...(draft as object), disagreements: [{ target: 'T1', rule: 'refactor', results: { Claude: 'not_met', Codex: 'met' } }, { target: 'T9', rule: 'revert', results: { Claude: 'met', Codex: 'not_met' } }] } as never);
    expect(lines).toEqual(['「greetEn(name) 영어 인사 함수 추가 (src/greet.js)」 · 규칙 9 「정리와 기능 변경은 따로」 — Claude는 지키지 않음, Codex는 지킴']);
    expect(disagreementLines(draft)).toEqual([]);
  });

  it('모양이 맞지 않는 항목은 서버 글을 쓰지 않고 개수만 보인다', () => {
    const result = draftHoldItems({ items: [{ ref: 'T9', rule: 'revert', code: 'JUDGEMENT_NOT_MET' }, { ref: 'T1', rule: '__proto__', code: 'X' }, 'TEXT'] }, draft);
    expect(result?.lines).toEqual(['그 밖에 판단이 끝나지 않은 항목 3개']);
    expect(draftHoldItems({ items: [] }, draft)).toBeNull();
    expect(draftHoldItems(null, draft)).toBeNull();
  });

  it('Codex 교차 리뷰 P2-2: 근거 속 판단 결과·내부 코드는 화면용 한글로 바꾼다(경로 속 글자는 그대로)', () => {
    expect(basisSummary('Claude: revert 기준은 not_met입니다.\nCodex: 공통 코드와 사용처를 함께 바꿉니다.')).toBe('revert 기준은 불충족입니다.');
    expect(basisSummary('Claude: contract·refactor 모두 met, JUDGEMENT_NOT_MET 아님.')).toBe('contract·refactor 모두 충족, 내부 코드 아님.');
    expect(basisSummary('Claude: tests/contract 파일과 contracts/ 폴더는 그대로입니다.')).toBe('tests/contract 파일과 contracts/ 폴더는 그대로입니다.');
    const result = draftHoldItems({ items: [{ ref: 'T1', rule: 'contract', code: 'JUDGEMENT_NOT_MET' }] },
      { tasks: [{ ref: 'T1', title: '작업', judgedRules: { schemaVersion: 1, items: [item('contract', 'not_met', 'Claude: 계약 기준은 not_met입니다.')] } }] } as never);
    for (const line of result?.lines ?? []) expect(line).not.toMatch(BASIS_CODE);
    expect(result?.lines[0]).toContain('근거: 계약 기준은 불충족입니다.');
  });

  // Codex 재리뷰 1: 문장 끝 구두점·괄호·따옴표 앞뒤의 코드값도 바꾼다. 파일 이름(met.json 등)은 그대로.
  it.each([
    ['판단 결과는 not_met.', '판단 결과는 불충족.'],
    ['서버 분류는 JUDGEMENT_NOT_MET.', '서버 분류는 내부 코드.'],
    ['결과: met.', '결과: 충족.'],
    ['결과는 (not_met)이고 「met」이 아닙니다.', '결과는 (불충족)이고 「충족」이 아닙니다.'],
    ['결과 "not_met", \'met\'!', '결과 "불충족", \'충족\'!'],
    ['met.json과 src/not_met.ts, docs/met 은 파일입니다.', 'met.json과 src/not_met.ts, docs/met 은 파일입니다.'],
  ])('구두점 경계: %s', (input, output) => {
    expect(basisSummary(`Claude: ${input}`)).toBe(output);
  });

  // Codex 재리뷰 2: 규칙 키와 같은 일반 영어 단어·명령 이름은 문맥 없이 구분할 수 없어 바꾸지 않는다.
  it.each([
    'git revert 한 번으로 이 변경을 되돌릴 수 있습니다.',
    'The API contract stays unchanged.',
    'The team met yesterday.',
    'revert.',
  ])('뜻을 바꾸지 않음: %s', (input) => {
    expect(basisSummary(`Claude: ${input}`)).toBe(input);
  });

  it('근거 요약은 첫 Agent의 첫 문장만, 길면 줄인다', () => {
    expect(basisSummary('Claude: 첫 문장입니다. 둘째 문장.\nCodex: 다른 근거.')).toBe('첫 문장입니다.');
    expect(basisSummary('Codex: 마침표 없는 근거')).toBe('마침표 없는 근거');
    expect(basisSummary('가'.repeat(200))).toHaveLength(140);
  });

  it('Codex 교차 리뷰 P2-3: 공통 문구는 규칙 번호를 고정하지 않는다(분할 제안의 D-34 판단도 같은 코드)', () => {
    const cp = new ApiError('rejected', 409, 'SPLIT_JUDGEMENT_REQUIRED', { error: { code: 'SPLIT_JUDGEMENT_REQUIRED', message: 'm', action: '', fix: '', errors: [],
      details: { holdReasons: [{ code: 'JUDGEMENT_MISSING', rule: 'ac_meaning' }] }, requestId: 'r' } } as unknown as ErrorBody);
    expect(causeMessage(cp, false)).not.toMatch(/규칙 \d/);
    expect(causeMessage(cp, false)).not.toMatch(CODE);
  });

  it('오류 막대 본문은 「기록이 없어」로 단정하지 않고 불충족·기록 없음 개수를 나눠 보인다', () => {
    const message = causeMessage(held([{ code: 'JUDGEMENT_NOT_MET' }, { code: 'JUDGEMENT_NOT_MET' }, { reason: 'JUDGEMENT_MISSING' }]), false);
    expect(message).not.toContain('기록이 없어');
    expect(message).toContain('판단 결과가 「기준을 지키지 않음」인 항목 2개 · 판단 기록이 없거나 판단 뒤 내용이 바뀐 항목 1개');
    expect(message).not.toContain('서버');
    expect(message).not.toMatch(CODE);
  });
});
