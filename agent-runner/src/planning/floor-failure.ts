/**
 * 서버가 최저선(G§7.3) 아래 등급을 받지 않은 400(VALIDATION_FAILED, details.floor)을 실패 메시지의 짧은 낱말로 옮긴다
 * (2026-12-03 Codex 리뷰 floor-review 결함 2).
 *
 * 왜: 실패 보고는 code·message 글자뿐이고 서버 errors[]는 여기서 버려진다. 그대로면 화면에는 「입력이 올바르지 않습니다.」만 남아
 * 팀장이 무엇이 최저선 아래인지 알 수 없다. 서버 자유 글은 옮기지 않고, 모양을 검사한 구조화 값만 토큰으로 싣는다.
 * 모양은 agent-wbs packages/shared/src/grade/floor-failure.ts(floorFailureText·floorFailureOf)와 같다. 화면이 같은 규칙으로 읽는다.
 */
export const FLOOR_FAILURE_CODE = 'GRADE_BELOW_FLOOR';
/** 단계 메모는 300자로 잘리므로 항목은 앞의 몇 개만 싣고 전체 수를 따로 남긴다. */
const MAX_ITEMS = 4;
const TASK = /^TASK-[0-9]{4,}$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const EFFORT = /^[a-z]{1,16}$/;
const REASONS = new Set(['DB_HIGH', 'VERIFY_GE_DEV']);

function tokenOf(item: unknown): string | null {
  const v = (item ?? {}) as Record<string, unknown>;
  const at = typeof v.task === 'string' && TASK.test(v.task) ? v.task
    : Number.isInteger(v.draft) && (v.draft as number) > 0 && (v.draft as number) < 10_000 ? `draft:${String(v.draft)}` : null;
  const floors = Array.isArray(v.floors) ? v.floors.filter((f): f is string => typeof f === 'string' && REASONS.has(f)) : [];
  if (!at || (v.role !== 'dev' && v.role !== 'qa') || typeof v.modelId !== 'string' || !MODEL.test(v.modelId)
    || typeof v.effort !== 'string' || !EFFORT.test(v.effort) || !floors.length) return null;
  return `${at}/${v.role}/${v.modelId}/${v.effort}/${floors.join('+')}`;
}

/** details.floor가 있으면 `GRADE_BELOW_FLOOR(전체 수): 토큰, 토큰`, 없거나 모양이 틀리면 null. */
export function floorFailureText(details: unknown): string | null {
  const floor = (details as { floor?: unknown } | null | undefined)?.floor;
  if (!Array.isArray(floor)) return null;
  const tokens = floor.map(tokenOf).filter((t): t is string => t !== null);
  if (!tokens.length) return null;
  return `${FLOOR_FAILURE_CODE}(${String(floor.length)}): ${tokens.slice(0, MAX_ITEMS).join(', ')}`;
}
