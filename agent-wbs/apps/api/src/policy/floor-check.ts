import type { PoolClient } from '@awbs/db';
import { belowFloor, effortLevel, floorNames, floorOf, type Agent, type ExecPolicy, type FloorViolation } from '@awbs/shared';

type Db = Pick<PoolClient, 'query'>;

/**
 * 최저선(G§7.3 「검증 Effort ≥ 개발 Effort」·「DB·Migration 작업 Effort 높음 이상」, 팀장이 정하는 정책 G§7.1)을 등급 저장 경계에서 본다.
 * 왜(2026-12-03 운영 TASK-0004): 초안·승인이 최저선을 보지 않고 Planning 등급을 저장해, DB Task의 medium 등급이 실행 때 BELOW_FLOOR로 막힐 상태였다.
 * Planning 재판단 저장(applyRegrade)과 실행 판정(claim)은 이미 최저선을 지키게 한다. 같은 규칙을 초안·부분 수정·Task 판단 저장에도 둔다.
 * 판정할 수 없는 등급(Effort 단계 대응이 없는 모델)은 여기서 막지 않는다. 실행 판정이 FLOOR_UNDETERMINED로 다시 본다.
 */
export { floorNames } from '@awbs/shared';

export async function execFloors(db: Db): Promise<ExecPolicy['floors']> {
  const row = (await db.query<{ floors: ExecPolicy['floors'] }>('select floors from exec_policy where singleton')).rows[0];
  return row?.floors ?? { dbHigh: true, verifyGeDev: true };
}

export interface FloorInput {
  role: 'dev' | 'qa'; agent: Agent | null; grade: { modelId: string; effort: string };
  primaryDomain: string; relatedDomains: readonly string[]; dev: { agent: Agent | null; modelId: string; effort: string } | null;
}

/**
 * 등급이 최저선 아래로 확실하면 사람 문장(text)과 구조화 값(violation, details.floor용)을, 아니면 null.
 * violation의 Task 지칭(task 또는 draft)은 부르는 쪽이 붙인다(grade/floor-failure.ts).
 */
export function floorProblem(input: FloorInput, floors: ExecPolicy['floors']): { text: string; violation: Omit<FloorViolation, 'task' | 'draft'> } | null {
  if (!input.agent) return null;
  const devLevel = input.dev?.agent ? effortLevel(input.dev.agent, input.dev.modelId, input.dev.effort) : null;
  const floor = floorOf(input.role, { primaryDomain: input.primaryDomain, relatedDomains: input.relatedDomains, devLevel }, floors);
  if (belowFloor(input.agent, { ...input.grade, locked: false }, floor) !== true || !floor) return null;
  return {
    text: `${input.grade.modelId} · ${input.grade.effort}은(는) 최저선(${floorNames(floor.reasons)}) 아래입니다. 최저선 이상으로 고르세요.`,
    violation: { role: input.role, modelId: input.grade.modelId, effort: input.grade.effort, floors: [...floor.reasons] },
  };
}
