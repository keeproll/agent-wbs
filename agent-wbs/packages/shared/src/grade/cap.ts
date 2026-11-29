import { effortLevel, effortValue, type EffortLevel } from './effort.ts';
import type { Agent } from '../vocabulary.ts';
import type { Catalog, Grade } from './policy.ts';

/**
 * 최대 Effort 상한(owner 설정, M8 검증 동안 high). Runner `AWBS_AGENT_MAX_EFFORT`와 같은 이름·같은 철자다.
 * Runner는 상한을 넘는 Effort를 차감 전에 거부한다(agent-runner `src/exec/paid-calls.ts`, 지금 low·medium·high만 받음). 서버는 그 전에 등급을 상한 안에 둔다.
 * 서버는 xhigh·max도 받는다: Runner가 상한을 넓히기 전까지는 쓰지 않지만, 상한 없는 등급 정책(G§7.3 상향)을 그대로 쓸 수 있게 남긴다.
 * 운영에서는 Runner와 같은 값을 둔다(기본 high).
 */
export const EFFORT_CAPS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type EffortCap = (typeof EFFORT_CAPS)[number];
export const DEFAULT_EFFORT_CAP: EffortCap = 'high';

const CAP_LEVEL: Readonly<Record<EffortCap, EffortLevel>> = { low: 1, medium: 2, high: 3, xhigh: 4, max: 5 };

export const isEffortCap = (value: unknown): value is EffortCap => typeof value === 'string' && (EFFORT_CAPS as readonly string[]).includes(value);
export const effortCapLevel = (cap: EffortCap): EffortLevel => CAP_LEVEL[cap];

/** 등급의 Effort가 상한을 넘는지. 승인 매핑이 없는 값은 판정하지 않는다(gradeError가 따로 거부한다). */
export function overEffortCap(agent: Agent, grade: Grade, cap: EffortCap): boolean {
  const level = effortLevel(agent, grade.modelId, grade.effort);
  return level !== null && level > CAP_LEVEL[cap];
}

/** 상한을 넘는 보고 Effort를 뺀 카탈로그. 재작업 상향·사용량 하향이 상한 밖 등급을 고르지 않게 한다. */
export function capCatalog(catalog: Catalog, cap: EffortCap): Catalog {
  const max = CAP_LEVEL[cap];
  return {
    agent: catalog.agent,
    models: catalog.models.map((m) => ({
      ...m,
      efforts: m.efforts.filter((e) => {
        const level = effortLevel(catalog.agent, m.modelId, e);
        return level === null || level <= max;
      }),
    })),
  };
}

/**
 * 상한을 넘으면 같은 모델의 상한 단계로 맞춘다. 넘지 않거나 맞출 값이 없으면 null.
 * Planning이 고른 등급(초안·재판단)에 쓴다. 왜 거부하지 않나: 초안은 유료 호출 5회 묶음이라(B-8) 등급 하나 때문에 다시 부르면 비용이 크다.
 */
export function capGrade(agent: Agent, grade: Grade, cap: EffortCap): { grade: Grade; from: string } | null {
  if (!overEffortCap(agent, grade, cap)) return null;
  const effort = effortValue(agent, grade.modelId, CAP_LEVEL[cap]);
  return effort === null ? null : { grade: { modelId: grade.modelId, effort }, from: grade.effort };
}

/** 등급 근거에 붙이는 문구. 이력·초안 화면에서 바뀐 이유를 그대로 보인다. */
export const effortCapNote = (from: string, cap: EffortCap) => `최대 Effort 상한 ${cap}에 맞춤(제안 ${from})`;
