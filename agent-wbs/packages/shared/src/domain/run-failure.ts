/**
 * Runner 실행 실패를 사람이 읽는 문장으로 바꾼다(초기 분석 진행 표시, 2026-11-30 owner 요청).
 *
 * 왜 한곳에 두나: 서버는 「Runner 보고」 줄에, 화면은 단계 카드에 같은 문장을 쓴다.
 * 코드값(예: PLANNING_STEP_FAILED)은 팀장이 할 일을 알려 주지 않으므로 화면에 내보이지 않는다(G§0.3 오류 문구 원칙).
 * 원문은 지금처럼 「외부 응답 원문」 접힘 상자에서만 보인다.
 */
export const RUN_FAILURE_KINDS = [
  'paid_limit', 'effort_limit', 'grade_floor', 'output_invalid', 'runner_lost', 'incomplete', 'checkpoint', 'stale', 'auth', 'payload', 'unknown',
] as const;
export type RunFailureKind = (typeof RUN_FAILURE_KINDS)[number];

/**
 * 실패 종류를 고른다. Runner는 Agent 호출 실패를 단계 실패(PLANNING_STEP_FAILED) 안의 메시지로 감싸 보내므로
 * 메시지 속 표지(AGENT_CALL_LIMIT 등)를 코드보다 먼저 본다.
 */
export function runFailureKind(code: string | null | undefined, message: string | null | undefined = ''): RunFailureKind {
  const text = message ?? '';
  if (code === 'AGENT_CALL_LIMIT' || text.includes('AGENT_CALL_LIMIT')) return 'paid_limit';
  if (code === 'AGENT_EFFORT_LIMIT' || text.includes('AGENT_EFFORT_LIMIT')) return 'effort_limit';
  // 서버가 최저선 아래 등급을 받지 않음(grade/floor-failure.ts). 항목은 floorFailureOf(message)로 읽는다.
  if (code === 'GRADE_BELOW_FLOOR' || text.includes('GRADE_BELOW_FLOOR(')) return 'grade_floor';
  switch (code) {
    case 'LEASE_LOST': case 'CANCELLED': case 'RECONCILE': return 'runner_lost';
    case 'INCOMPLETE_ANALYSIS': return 'incomplete';
    case 'CHECKPOINT_UNREADABLE': return 'checkpoint';
    case 'VERSION_CONFLICT': case 'EPOCH_MISMATCH': return 'stale';
    case 'AUTHENTICATION_FAILED': return 'auth';
    case 'UNSUPPORTED_PAYLOAD': case 'INVALID_RESUME_STEP': return 'payload';
    case 'PLANNING_AGENT_FAILED': return 'output_invalid';
    default: break;
  }
  if (/형식|모양이 다릅니다|schema/i.test(text)) return 'output_invalid';
  return 'unknown';
}

/** what: 무슨 일이 있었나 · next: 팀장이 할 일. 「다시 시도」는 실패한 단계부터 다시 한다(끝난 단계는 다시 하지 않음). */
export const RUN_FAILURE_COPY: Record<RunFailureKind, { what: string; next: string }> = {
  paid_limit: {
    what: 'owner가 허용한 유료 AI 호출을 모두 써서 Runner가 AI 실행을 멈췄습니다.',
    next: '관리자(owner)에게 유료 호출 한도를 올려 달라고 요청한 뒤 「다시 시도」를 누르세요. 끝난 단계는 다시 하지 않습니다.',
  },
  effort_limit: {
    what: 'owner가 허용한 최대 Effort보다 높은 실행이 필요해 Runner가 멈췄습니다.',
    next: '관리자(owner)에게 최대 Effort 설정을 확인해 달라고 요청한 뒤 「다시 시도」를 누르세요.',
  },
  grade_floor: {
    what: 'Planning Agent가 고른 실행 등급이 최저선(설정의 Effort 하한) 아래라 서버가 저장하지 않았습니다.',
    next: '「다시 시도」를 누르면 이 단계부터 다시 판단합니다(유료 호출을 다시 씁니다). 최저선이 맞는지 설정 → 실행 정책에서 먼저 확인하세요.',
  },
  output_invalid: {
    what: 'Agent가 돌려준 결과의 형식이 맞지 않아 저장하지 않았습니다.',
    next: '「다시 시도」를 누르면 이 단계부터 다시 실행합니다(유료 호출을 다시 씁니다). 같은 실패가 반복되면 관리자에게 알려 주세요.',
  },
  runner_lost: {
    what: 'Runner 연결이 끊기거나 작업 임대가 만료되어 분석이 중단되었습니다.',
    next: 'Runner PC가 켜져 있고 Runner가 연결되어 있는지 확인한 뒤 「다시 시도」를 누르세요.',
  },
  incomplete: {
    what: 'Runner가 필요한 분석 단계를 마치지 않고 작업을 끝냈습니다.',
    next: '「다시 시도」를 누르세요. 반복되면 관리자에게 Runner 기록 확인을 요청하세요.',
  },
  checkpoint: {
    what: 'Runner가 저장해 둔 중간 결과를 읽지 못했습니다.',
    next: '관리자에게 Runner 기록 확인을 요청한 뒤 「다시 시도」를 누르세요.',
  },
  stale: {
    what: '분석 도중 프로젝트 상태가 바뀌어 이전 실행의 결과를 받지 않았습니다.',
    next: '지금 상태를 확인한 뒤 필요하면 「다시 시도」를 누르세요.',
  },
  auth: {
    what: 'Runner 인증이 거부되어 분석을 멈췄습니다.',
    next: '관리자에게 Runner 연결 설정 확인을 요청하세요.',
  },
  payload: {
    what: 'Runner가 이 분석 요청을 처리할 수 없다고 응답했습니다.',
    next: '관리자에게 Runner 버전 확인을 요청한 뒤 「다시 시도」를 누르세요.',
  },
  unknown: {
    what: 'Runner가 이 단계를 끝내지 못했습니다.',
    next: '「외부 응답 원문」에서 원인을 확인한 뒤 「다시 시도」를 누르세요.',
  },
};

const LEGACY_STOP = /^분석 중단 — ([A-Z][A-Z0-9_]*): ([\s\S]*)$/;
/** 단계 실패 보고 줄(서버 reportProgress): 「<단계 이름> 실패 — <Runner 원문>」 */
const STEP_FAIL = /^(.+?) 실패 — ([\s\S]*)$/;
const CODE_TOKEN = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b:?\s*/g;

/**
 * 「Runner 보고」 한 줄을 사람이 읽는 문장으로 바꾼다.
 * - 「분석 중단 — 코드: 원문」(예전 판이 남긴 줄) → 「분석 중단 — <무슨 일>」
 * - 「<단계> 실패 — 원문」 → 「<단계> 실패 — <무슨 일>」. 원문은 실패 배너의 「외부 응답 원문」에서 본다.
 * - 그 밖의 줄에 코드값(AGENT_CALL_LIMIT 같은 대문자_밑줄 낱말)이 섞여 있으면 그 낱말만 지운다.
 */
export function readableRunnerLog(text: string): string {
  const stop = LEGACY_STOP.exec(text);
  if (stop) return stopLogText(runFailureKind(stop[1], stop[2]));
  const fail = STEP_FAIL.exec(text);
  if (fail) return `${String(fail[1])} 실패 — ${RUN_FAILURE_COPY[runFailureKind(null, fail[2])].what}`;
  return text.replace(CODE_TOKEN, '');
}

/** 분석 중단 줄(새로 쓰는 형식). 코드값은 싣지 않는다. */
export function stopLogText(kind: RunFailureKind): string {
  return `분석 중단 — ${RUN_FAILURE_COPY[kind].what}`;
}
