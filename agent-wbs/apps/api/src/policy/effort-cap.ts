import { capGrade, DEFAULT_EFFORT_CAP, EFFORT_CAPS, effortCapNote, isEffortCap, type Agent, type EffortCap } from '@awbs/shared';

/** 운영에서 받는 값. Runner `PaidCalls`(agent-runner src/exec/paid-calls.ts)와 같은 범위다. */
export const OPERATING_EFFORT_CAPS: readonly EffortCap[] = ['low', 'medium', 'high'];

/**
 * 서버가 아는 최대 Effort 상한(B-5). Runner와 같은 환경 변수 `AWBS_AGENT_MAX_EFFORT`를 읽는다(기본 high, low·medium·high만).
 * 왜 환경 변수인가: 상한은 owner가 유료 검증 예산과 함께 정하는 운영 값이고, Runner 쪽 값과 같은 이름·같은 규칙이어야 둘이 어긋나지 않는다.
 * 운영 compose는 api·worker에 같은 값을 넘긴다(deploy/compose.prod.yaml, 설치 설정 etc/agent-wbs.env).
 * xhigh·max는 시험(NODE_ENV=test)에서만 받는다: 상한 없는 등급 정책(G§7.3 상향)을 검사하는 기존 시험용이며, 운영 Runner는 그 값을 거부한다.
 * 시작할 때 `loadConfig`가 한 번 검사하므로 잘못된 값이면 API·worker·관리 명령이 뜨지 않는다.
 */
export function effortCap(env: NodeJS.ProcessEnv = process.env): EffortCap {
  const value = env.AWBS_AGENT_MAX_EFFORT ?? DEFAULT_EFFORT_CAP;
  const allowed: readonly string[] = env.NODE_ENV === 'test' ? EFFORT_CAPS : OPERATING_EFFORT_CAPS;
  if (!isEffortCap(value) || !allowed.includes(value)) throw new Error(`AWBS_AGENT_MAX_EFFORT는 ${OPERATING_EFFORT_CAPS.join('·')} 중 하나여야 합니다(Runner와 같은 범위).`);
  return value;
}

/**
 * Planning이 고른 등급(초안·Task 판단·재판단)을 상한 안으로 맞춘다. 맞췄으면 근거(reason)에 이유를 덧붙인다.
 * 왜 거부 대신 맞추나: Planning 출력 하나를 거부하면 그 단계 유료 호출(초안은 5회 묶음, B-8)을 다시 써야 한다.
 * 팀장이 직접 고르는 등급은 맞추지 않고 거부한다(`tasks/grade.ts`) — 사람은 바로 다시 고를 수 있고, 몰래 바꾸면 고정 의도와 다르다.
 */
export function capPlanningGrade<G extends { modelId: string; effort: string; reason: string }>(agent: Agent | null, grade: G, cap: EffortCap = effortCap()): { grade: G; from: string | null } {
  // 담당 Agent가 아직 없으면 Effort 단계를 알 수 없다. 실행 등급 판정이 담당을 정한 뒤 다시 상한을 본다.
  const capped = agent ? capGrade(agent, grade, cap) : null;
  if (!capped) return { grade, from: null };
  return { grade: { ...grade, effort: capped.grade.effort, reason: `${grade.reason} · ${effortCapNote(capped.from, cap)}` }, from: capped.from };
}
