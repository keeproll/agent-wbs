import type { InputDiff } from '../git/inputs.ts';
import type { AgentName, Analysis, CrossReview } from './agents.ts';
import { agreedEstimateProblem, type AgreedEstimate, type Disagreement } from './consensus.ts';

/*
 * 진행 기록에서 불러온 단계 결과의 형식 검사(checkpoint.output의 guard).
 * 손상된 값을 그대로 다음 단계에 넘기지 않으려는 것이다(독립 리뷰 4). 모양이 다르면 CHECKPOINT_UNREADABLE로 멈춘다.
 * AI 답에 쓰는 guard는 형식 수정 루프(cli.ts)에서도 같은 함수로 먼저 검사한다. 출력 계약이 허용한 답은 여기서도 통과해야 한다
 * (test/planning/output-contract.test.ts가 고정).
 */

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === 'string');

/** 검사 함수(문제가 없으면 null, 있으면 사람이 읽는 이유)로 guard를 만든다. 저장·불러오기·형식 수정 루프가 같은 함수를 쓴다. */
const guardOf = <T>(problem: (v: unknown) => string | null) =>
  Object.assign((v: unknown): v is T => problem(v) === null, { problem });

const analysisProblem = (v: unknown): string | null => {
  if (!isRecord(v)) return '답이 묶음(객체)이 아닙니다';
  if (typeof v.summary !== 'string') return '분석 요약이 글이 아닙니다';
  if (!strings(v.items)) return '분석 항목이 글 목록이 아닙니다';
  return null;
};
export const isAnalysis = guardOf<Analysis>(analysisProblem);
export const isAnalysisPair = guardOf<Record<AgentName, Analysis>>((v) => {
  if (!isRecord(v)) return '두 분석의 묶음이 아닙니다';
  for (const agent of ['Codex', 'Claude'] as const) {
    const problem = analysisProblem(v[agent]);
    if (problem) return `${agent} 분석: ${problem}`;
  }
  return null;
});

/**
 * 교차 검토 결과. agents.ts CrossReview 타입과 같은 모양이다.
 * 출력 계약(cli.ts PLANNING_OUTPUTS.crossReview)은 서버 submitTechProposals를 따라 조건부 선호 판단(conditionJudgements)을 선택 항목으로 둔다.
 * 생략한 답은 normalizeCross가 빈 목록으로 채운 뒤 이 검사를 받는다(운영 #14: 생략한 답을 저장 직전에 거부해 유료 호출을 버림).
 */
export const isCross = guardOf<CrossReview>((v) => {
  if (!isRecord(v)) return '답이 묶음(객체)이 아닙니다';
  if (typeof v.summary !== 'string') return '합의안 요약이 글이 아닙니다';
  if (!Array.isArray(v.reviews) || !v.reviews.every(isRecord)) return '검토 목록이 묶음 목록이 아닙니다';
  if (v.tech === undefined) return null;
  if (!isRecord(v.tech)) return '기술 결정 제안이 묶음(객체)이 아닙니다';
  if (!Array.isArray(v.tech.decisions)) return '기술 결정 제안의 결정 목록이 없습니다';
  if (!Array.isArray(v.tech.conditionJudgements)) return '기술 결정 제안의 조건부 선호 판단이 목록이 아닙니다';
  return null;
});

/** 출력 계약이 생략을 허용한 선택 항목을 빈 목록으로 채운다. 값을 지어내지 않고, 생략과 빈 목록을 같은 뜻으로 본다(bootstrap.ts submitTech가 서버에 보낼 때도 생략을 빈 목록으로 보낸다). */
export function normalizeCross(v: unknown): unknown {
  if (!isRecord(v) || !isRecord(v.tech) || v.tech.conditionJudgements !== undefined) return v;
  return { ...v, tech: { ...v.tech, conditionJudgements: [] } };
}
export const isDiff = (v: unknown): v is InputDiff[] =>
  Array.isArray(v) && v.every((c) => isRecord(c) && typeof c.path === 'string' && typeof c.added === 'number' && typeof c.deleted === 'number');
export const isDisagreements = (v: unknown): v is { disagreements: Disagreement[] } =>
  isRecord(v) && Array.isArray(v.disagreements) && v.disagreements.every((d) => isRecord(d) && typeof d.target === 'string' && typeof d.rule === 'string');
/** 합의 추정 목록. 항목마다 agreeEstimates와 같은 검증 함수(agreedEstimateProblem)를 쓴다. */
export const isEstimates = Object.assign(
  (v: unknown): v is AgreedEstimate[] => Array.isArray(v) && v.every((e) => agreedEstimateProblem(e) === null),
  { problem: (v: unknown) => (Array.isArray(v) ? v.map(agreedEstimateProblem).find((p) => p !== null) ?? null : '목록이 아닙니다') },
);
