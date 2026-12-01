/**
 * 실행 시도 「중단 사유」를 사람이 읽는 문장으로 바꾼다(2026-11-30 운영: 화면에 「중단 사유 — error」만 보였다).
 *
 * 왜 한곳에 두나: Runner가 보내는 사유(reason)와 원인(cause)은 코드값이다. 코드값은 팀장이 할 일을 알려 주지 않으므로
 * 화면에 그대로 내보이지 않는다(G§0.3 오류 문구 원칙). 화면은 이 표의 문장만 쓴다.
 */

/**
 * 중단 원인(선택). Runner가 원인을 알아낸 경우에만 보낸다.
 * - github_auth: GitHub 인증 실패(예: Task 브랜치 push가 401로 거절됨).
 * - github_network: GitHub에 연결하지 못함.
 */
export const INTERRUPT_CAUSES = ['github_auth', 'github_network'] as const;
export type InterruptCause = (typeof INTERRUPT_CAUSES)[number];

/** what: 무슨 일이 있었나 · next: 팀장이 할 일. */
export interface InterruptCopy { what: string; next: string }

/** 재개가 무엇을 하는지(조사 결과 2026-11-30): 재개는 새 시도로 Agent를 다시 실행한다. 같은 작업 폴더와 세션을 이어 쓴다. */
const RESUME_PAID = '재개하면 새 시도로 Agent를 다시 실행합니다(유료 호출).';
const RESUME_NOTE = `${RESUME_PAID} 이미 만든 작업 폴더의 변경은 그대로 이어 씁니다.`;

/** 사유별 기본 문장(계약 EndReason과 서버가 직접 닫는 사유). */
const REASON_COPY: Record<string, InterruptCopy> = {
  reboot: { what: 'Runner PC가 재부팅되어 실행이 끊겼습니다.', next: `Runner가 다시 연결되면 「재개 요청」을 누르세요. ${RESUME_NOTE}` },
  power_off: { what: 'Runner PC가 꺼져 실행이 끊겼습니다.', next: `PC를 켜고 Runner가 연결되면 「재개 요청」을 누르세요. ${RESUME_NOTE}` },
  usage_limit: { what: 'AI 사용량 한도에 닿아 실행을 멈췄습니다.', next: `사용량이 갱신되면 Runner가 같은 시도를 자동으로 이어 합니다. 갱신 뒤에도 이어 하지 않으면 「재개 요청」을 누르세요. ${RESUME_NOTE}` },
  host_changed: { what: 'Runner PC가 바뀌어 이전 PC의 실행을 중단으로 닫았습니다.', next: `새 PC의 Runner가 연결되면 「재개 요청」을 누르세요. 이전 PC의 작업 폴더는 이어 쓰지 못합니다. ${RESUME_PAID}` },
  // ↑ 작업 폴더를 이어 쓴다는 공통 문장은 붙이지 않는다. PC가 바뀌면 이전 PC의 폴더를 쓰지 못한다(Codex 리뷰 P3-4).
  unknown: { what: 'Runner의 생존 신호(heartbeat)가 끊겨 실행을 중단으로 닫았습니다.', next: `Runner PC와 연결 상태를 확인한 뒤 「재개 요청」을 누르세요. ${RESUME_NOTE}` },
  manual: { what: '사람이 실행을 중지했습니다.', next: `이어서 하려면 「재개 요청」을 누르세요. ${RESUME_NOTE}` },
  error: { what: 'Runner가 이 시도를 처리하다 오류로 멈췄습니다.', next: `관리자에게 Runner 기록(로그) 확인을 요청한 뒤 「재개 요청」을 누르세요. ${RESUME_NOTE}` },
};

const CAUSE_COPY: Record<InterruptCause, InterruptCopy> = {
  github_auth: {
    what: 'Agent 작업은 끝났지만, 결과를 GitHub에 올리는 중(push·PR) GitHub 인증에 실패해 멈췄습니다.',
    next: `설정 → GitHub 연결에서 인증 상태와 저장소 쓰기 권한(Contents 쓰기)을 확인한 뒤 「재개 요청」을 누르세요. ${RESUME_NOTE}`,
  },
  github_network: {
    what: 'Agent 작업은 끝났지만, 결과를 GitHub에 올리는 중(push·PR) GitHub에 연결하지 못해 멈췄습니다.',
    next: `Runner PC의 네트워크를 확인한 뒤 「재개 요청」을 누르세요. ${RESUME_NOTE}`,
  },
};

const FALLBACK: InterruptCopy = { what: '알 수 없는 이유로 실행이 중단되었습니다.', next: `관리자에게 Runner 기록 확인을 요청한 뒤 「재개 요청」을 누르세요. ${RESUME_NOTE}` };

/** 중단 사유·원인 → 문장. 원인이 있으면 원인 문장이 우선이다. 모르는 값이어도 코드값을 돌려주지 않는다. */
export function interruptCopy(reason: string | null | undefined, cause?: InterruptCause | null): InterruptCopy {
  if (cause && Object.hasOwn(CAUSE_COPY, cause)) return CAUSE_COPY[cause];
  return reason && Object.hasOwn(REASON_COPY, reason) ? REASON_COPY[reason] as InterruptCopy : FALLBACK;
}
