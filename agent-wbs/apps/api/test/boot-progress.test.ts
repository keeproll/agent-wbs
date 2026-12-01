/**
 * 초기 분석 진행 표시의 유료 호출 장부 읽기(project/progress.ts parsePaidCalls).
 * 모양은 agent-runner paidCallDetail(exec/paid-calls.ts)과 같다. 운영 2026-11-30 조사 시점의 첫 줄을 그대로 쓴다.
 */
import { describe, expect, test } from 'vitest';
import { parsePaidCalls } from '../src/project/progress.ts';

const LINES = [
  '#18 2026-11-30T08:44:10.000Z job=204a738c-0000-4000-8000-000000000000 Claude claude-opus high 결과=succeeded 종료=0',
  '#19 2026-11-30T08:44:20.000Z job=204a738c-0000-4000-8000-000000000000 Codex gpt-5 high 결과=unknown',
];

describe('parsePaidCalls', () => {
  test('한도 도달: 사용/한도와 호출 줄을 읽는다', () => {
    const ledger = parsePaidCalls('warn', ['유료 호출 한도 도달: AI 실행 꺼짐 · 19/19회 사용 · 남은 0회 · 최대 high · 하위 Agent 꺼짐(안전 경계 미검증, 유효 상한 0)', ...LINES, '하위 Agent 안내 줄'].join('\n'));
    expect(ledger).toMatchObject({ used: 19, limit: 19, reached: true });
    expect(ledger.calls).toEqual([
      { number: 18, at: '2026-11-30T08:44:10.000Z', job: '204a738c-0000-4000-8000-000000000000', agent: 'Claude', result: 'succeeded' },
      { number: 19, at: '2026-11-30T08:44:20.000Z', job: '204a738c-0000-4000-8000-000000000000', agent: 'Codex', result: 'unknown' },
    ]);
  });
  test('예산이 남았으면(ok) 도달이 아니다', () => {
    expect(parsePaidCalls('ok', 'AI 실행 예산 있음 · 3/30회 사용 · 남은 27회')).toMatchObject({ used: 3, limit: 30, reached: false, calls: [] });
  });
  test('한도 없음(2026-12-01 owner 결정): 전체 사용 수만 읽고 도달이 아니다', () => {
    const ledger = parsePaidCalls('ok', ['AI 실행 예산 있음 · 한도 없음 · 42회 사용 · 최대 high · 하위 Agent 꺼짐(안전 경계 미검증, 유효 상한 0)', ...LINES].join('\n'));
    expect(ledger).toMatchObject({ used: 42, limit: null, reached: false, unlimited: true });
    expect(ledger.calls).toHaveLength(2);
    expect(parsePaidCalls('ok', 'AI 실행 예산 있음 · 3/30회 사용 · 남은 27회').unlimited).toBe(false);
  });
  test('한도 0·장부 확인 불가도 AI 실행 꺼짐이다', () => {
    expect(parsePaidCalls('warn', '유료 호출 한도 0: AI 실행 꺼짐 · 0/0회 사용 · 남은 0회').reached).toBe(true);
    expect(parsePaidCalls('warn', '유료 호출 장부 확인 불가: AI 실행 꺼짐. 원본 장부를 보존하고 확인하세요.')).toMatchObject({ used: null, limit: null, reached: true });
  });
  test('모양을 모르는 글은 호출 수를 모를 뿐 오류가 아니다', () => {
    expect(parsePaidCalls('warn', '알 수 없는 형식')).toEqual({ used: null, limit: null, reached: false, unlimited: false, calls: [] });
  });
});
