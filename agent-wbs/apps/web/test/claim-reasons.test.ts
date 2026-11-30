import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { claimReasonText, claimReasons } from '../src/shared/ui/claim-reasons.ts';
import { reasonOf } from '../src/shared/ui/errors.ts';
import type { ApiError } from '../src/shared/api/client.ts';

const root = resolve(import.meta.dirname, '../../..');
const SOURCES = [
  'apps/api/src/runner/service.ts', 'apps/api/src/runner/routes.ts', 'apps/api/src/runner/swap.ts', 'packages/shared/src/domain/state.ts',
];
/** 서버 소스에서 실행 거부 이유로 쓰는 정해진 문장(따옴표 하나로 끝나는 글자 그대로의 것)을 모은다. */
function serverSentences(): string[] {
  const out = new Set<string>();
  for (const file of SOURCES) {
    const text = readFileSync(resolve(root, file), 'utf8');
    for (const m of text.matchAll(/(?:reasons\.push\(|rejection\(\[|reasons: \[|rejection\(\[resolved\.missing === 'grade' \? )'([^'$]+)'/g)) if (m[1]) out.add(m[1]);
  }
  return [...out];
}
const claimError = (reasons: unknown): ApiError =>
  ({ status: 409, code: 'CLAIM_REJECTED', kind: 'conflict', body: { error: { code: 'CLAIM_REJECTED', details: { reasons } } } }) as unknown as ApiError;

describe('실행 거부 이유 화면 문장(claim-reasons)', () => {
  it('서버가 실행 거부 이유로 쓰는 정해진 문장은 모두 표에 있다(서버 문장이 바뀌면 여기서 알린다)', () => {
    const sentences = serverSentences();
    expect(sentences.length).toBeGreaterThan(30);
    expect(sentences.filter((s) => claimReasonText(s) === undefined)).toEqual([]);
  });

  it('등급 판정 코드·준비 점검·Effort 상한은 코드값 없이 문장으로 바꾼다', () => {
    expect(claimReasonText('USAGE_EXHAUSTED')).toBe('이 Agent의 남은 사용량이 0%입니다. 리셋 시각이 지나면 다시 요청하세요.');
    expect(claimReasonText('MODEL_NOT_ALLOWED')).toBe('실행 등급의 모델이 허용 모델 목록에 없습니다.');
    expect(claimReasonText('준비 점검이 필요합니다: claude')).toBe('Runner 준비 점검(Claude Code CLI)을 통과하지 못했습니다.');
    expect(claimReasonText('EFFORT_LIMIT: 최대 Effort 상한(high)을 넘는 등급입니다. Task 등급을 상한 이하로 고치세요.'))
      .toBe('실행 등급이 최대 Effort 상한(high)을 넘습니다. Task 등급을 상한 이하로 고치세요.');
    for (const code of ['USAGE_EXHAUSTED', 'BELOW_FLOOR', 'MODEL_NOT_ALLOWED', 'EFFORT_NOT_REPORTED']) expect(claimReasonText(code)).not.toMatch(/[A-Z]{3,}_/);
  });

  it('표에 없는 글·모양이 다른 글·문자열이 아닌 값은 보이지 않는다(서버 자유 글을 옮기지 않는다)', () => {
    for (const x of ['토큰 sk-abc가 거부됨', '준비 점검이 필요합니다: secret', '준비 점검이 필요합니다: constructor', 'EFFORT_LIMIT: 최대 Effort 상한(<b>)을 넘는 등급입니다. Task 등급을 상한 이하로 고치세요.',
      'toString', '__proto__', 'USAGE_EXHAUSTED ', 42, null, { reasons: [] }]) expect(claimReasonText(x)).toBeUndefined();
    expect(claimReasons({ reasons: 'USAGE_EXHAUSTED' })).toBe('');
    expect(claimReasons({})).toBe('');
  });

  it('reasonOf: CLAIM_REJECTED의 이유를 중복 없이 한 줄로 붙이고 모르는 이유는 뺀다', () => {
    expect(reasonOf(claimError(['열린 시도가 있습니다.', '모르는 글', '열린 시도가 있습니다.', 'USAGE_EXHAUSTED'])))
      .toBe('이유: 아직 끝나지 않은 실행 시도가 있습니다. 이 Agent의 남은 사용량이 0%입니다. 리셋 시각이 지나면 다시 요청하세요.');
    expect(reasonOf(claimError(['모르는 글']))).toBe('');
  });
});
