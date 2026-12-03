/**
 * 최저선 위반(G§7.3)으로 등급 저장이 거부됐을 때의 구조화 값과 화면 문장(2026-12-03 Codex 리뷰 floor-review 결함 2).
 *
 * 왜: 초안 등록·부분 수정·Task 판단의 호출자는 Runner다. 서버의 사람 문장(errors[].message)은 Runner 실패 보고에서 버려지고,
 * 화면은 서버 자유 글을 그대로 보이지 않는다(G§0.3 오류 문구 원칙). 그래서 서버는 details.floor에 구조화 값을 싣고,
 * Runner는 그 값만 짧은 낱말(FLOOR_FAILURE_CODE + 항목 토큰)로 실패 메시지에 옮기며, 화면은 모양을 검사한 토큰만 문장으로 바꾼다.
 */
import type { FloorReason } from './policy.ts';

export const FLOOR_FAILURE_CODE = 'GRADE_BELOW_FLOOR';
const FLOOR_REASONS: readonly FloorReason[] = ['DB_HIGH', 'VERIFY_GE_DEV'];
export const FLOOR_NAME: Readonly<Record<FloorReason, string>> = { DB_HIGH: 'DB·Migration 작업 높음 이상', VERIFY_GE_DEV: '검증 ≥ 개발' };
export const floorNames = (reasons: readonly string[]) => reasons.map((r) => (FLOOR_NAME as Record<string, string>)[r] ?? r).join(', ');

/** 최저선 아래 등급 하나. task(Task 키) 또는 draft(초안 Task 순서, 1부터) 중 하나로 가리킨다. */
export interface FloorViolation { task?: string; draft?: number; role: 'dev' | 'qa'; modelId: string; effort: string; floors: FloorReason[] }

const TASK = /^TASK-[0-9]{4,}$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const EFFORT = /^[a-z]{1,16}$/;
/** 실패 메시지에 싣는 최대 항목 수(Runner 단계 메모는 300자로 잘린다). 나머지는 개수로만 남긴다. */
export const FLOOR_FAILURE_MAX_ITEMS = 4;

/** 모양이 맞는 항목만 남긴다(자유 글이 섞이지 않게). */
export function floorViolations(value: unknown): FloorViolation[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item): FloorViolation[] => {
    const v = (item ?? {}) as Record<string, unknown>;
    const task = typeof v.task === 'string' && TASK.test(v.task) ? v.task : undefined;
    const draft = Number.isInteger(v.draft) && (v.draft as number) > 0 && (v.draft as number) < 10_000 ? v.draft as number : undefined;
    const floors = Array.isArray(v.floors) ? v.floors.filter((f): f is FloorReason => (FLOOR_REASONS as readonly unknown[]).includes(f)) : [];
    if ((task === undefined) === (draft === undefined) || (v.role !== 'dev' && v.role !== 'qa')) return [];
    if (typeof v.modelId !== 'string' || !MODEL.test(v.modelId) || typeof v.effort !== 'string' || !EFFORT.test(v.effort) || !floors.length) return [];
    return [{ ...(task ? { task } : { draft: draft as number }), role: v.role, modelId: v.modelId, effort: v.effort, floors }];
  });
}

const tokenOf = (v: FloorViolation) => `${v.task ?? `draft:${String(v.draft)}`}/${v.role}/${v.modelId}/${v.effort}/${v.floors.join('+')}`;
const TOKEN = /^(TASK-[0-9]{4,}|draft:[1-9][0-9]{0,3})\/(dev|qa)\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})\/([a-z]{1,16})\/((?:DB_HIGH|VERIFY_GE_DEV)(?:\+(?:DB_HIGH|VERIFY_GE_DEV))?)$/;
const MARK = new RegExp(`${FLOOR_FAILURE_CODE}\\(([0-9]{1,5})\\): ?([^\\n]*)`);

/** Runner 실패 메시지의 본문: `GRADE_BELOW_FLOOR(전체 수): 토큰, 토큰`. agent-runner/src/planning/reporter.ts가 같은 모양으로 만든다. */
export function floorFailureText(items: readonly FloorViolation[]): string {
  return `${FLOOR_FAILURE_CODE}(${String(items.length)}): ${items.slice(0, FLOOR_FAILURE_MAX_ITEMS).map(tokenOf).join(', ')}`;
}

/** 실패 메시지에서 최저선 항목을 읽는다. 모양이 맞지 않는 토큰(잘린 끝 등)은 버린다. total은 서버가 거부한 전체 수. */
export function floorFailureOf(message: string | null | undefined): { total: number; items: FloorViolation[] } | null {
  const m = MARK.exec(message ?? '');
  if (!m) return null;
  const items = (m[2] ?? '').split(', ').flatMap((token): FloorViolation[] => {
    const t = TOKEN.exec(token.trim());
    if (!t) return [];
    const [, at = '', role, modelId = '', effort = '', floors = ''] = t;
    return [{ ...(at.startsWith('draft:') ? { draft: Number(at.slice(6)) } : { task: at }), role: role as 'dev' | 'qa', modelId, effort, floors: floors.split('+') as FloorReason[] }];
  });
  return { total: Math.max(Number(m[1]), items.length), items };
}

/** 항목 하나의 화면 문장. 예: 「TASK-0004 검증 등급 gpt-5.5 · medium — 최저선(DB·Migration 작업 높음 이상) 아래」 */
export function floorViolationText(v: FloorViolation): string {
  const where = v.task ?? `초안 ${String(v.draft)}번째 Task`;
  return `${where} ${v.role === 'dev' ? '개발' : '검증'} 등급 ${v.modelId} · ${v.effort} — 최저선(${floorNames(v.floors)}) 아래`;
}

/** 실패 메시지 → 화면 줄 목록(항목 문장 + 싣지 못한 나머지 수). 최저선 거부가 아니면 빈 배열. */
export function floorFailureLines(message: string | null | undefined): string[] {
  const failure = floorFailureOf(message);
  if (!failure) return [];
  const rest = failure.total - failure.items.length;
  return [...failure.items.map(floorViolationText), ...(rest > 0 ? [`그 밖에 ${String(rest)}개 등급도 최저선 아래입니다.`] : [])];
}
