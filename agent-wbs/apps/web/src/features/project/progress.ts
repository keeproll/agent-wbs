/**
 * 초기 분석 진행 표시 문구(2026-11-30 owner 요청: 「Runner·Agent가 동작 중인지, 계속 기다려도 되는지」).
 * 서버 bootstrap.progress(값)를 받아 화면 문장으로 바꾼다. 코드값은 받지도 보이지도 않는다.
 *
 * 원본 근거
 * - 원본은 Runner 끊김·정리 대기를 단계 표 위 노란 배너(banner warn, P L751 waitL)로 보인다. 다른 대기 이유도 같은 자리·같은 모양으로 보인다.
 * - 실행 중 표시는 원본 버튼 스피너 .bspin(P L595)을 진행 중 단계 카드(bs-run, P L557)에 붙인다. 원본에 진행 막대는 없다.
 * - 가이드 G L65 「실패 단계 빨간 표시 + 원인 · 조치 안내」, G L238 「Runner가 연결되어 있지 않으면 … 대기」, G L320 「실행할 수 없는 이유」.
 */
import { RUN_FAILURE_COPY } from '@awbs/shared';
import { formatDateTime } from '../../shared/format.ts';
import { usageWaitLine } from '../../shared/usage-wait.ts';
import type { BootProject } from './labels.ts';

export type BootProgress = BootProject['bootstrap']['progress'];
export type BootWait = NonNullable<BootProgress['wait']>;

/** 경과 시간: 59초 → 「59초」, 754초 → 「12분 34초」, 3725초 → 「1시간 2분」 */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
  if (h > 0) return `${String(h)}시간 ${String(m)}분`;
  if (m > 0) return `${String(m)}분 ${String(s)}초`;
  return `${String(s)}초`;
}

/** 대기 이유 → 무슨 일(what) · 팀장이 할 일(next) · 단계 카드용 짧은 이름(short) */
export function waitCopy(wait: BootWait): { what: string; next: string; short: string } {
  switch (wait.reason) {
    case 'paid_limit': {
      const count = wait.paidUsed !== null && wait.paidLimit !== null ? ` (${String(wait.paidUsed)}/${String(wait.paidLimit)}회 사용)` : '';
      return {
        what: `유료 AI 호출 한도에 도달해 Runner가 AI 실행을 꺼 두었습니다${count}. 한도가 늘기 전에는 분석이 시작되지 않습니다.`,
        next: '관리자(owner)에게 유료 호출 한도를 올려 달라고 요청하세요. 한도가 늘면 Runner가 자동으로 이어서 진행합니다.',
        short: '유료 호출 한도 도달',
      };
    }
    case 'usage': {
      // 2026-12-01 owner: 구독 사용량을 다 쓰면 실패가 아니라 갱신 대기다. 갱신되면 같은 단계부터 자동으로 이어 한다.
      const lines = wait.usage.map(usageWaitLine);
      return {
        what: `${lines.length ? lines.join(' · ') : '사용량 소진 — 갱신 대기'}. 초기 분석은 Codex·Claude를 함께 쓰므로 사용량이 갱신될 때까지 시작하지 않습니다.`,
        next: '할 일은 없습니다. 갱신되면 Runner가 멈춘 단계부터 자동으로 이어 하고, 이미 끝난 Agent 답은 다시 사지 않습니다.',
        short: '사용량 소진 — 갱신 대기',
      };
    }
    case 'runner_offline':
      return {
        what: 'Runner 연결이 끊겨 초기 분석이 멈춰 있습니다 — 다시 연결되면 이어서 진행합니다.',
        next: `${wait.lastHeartbeatAt ? `마지막 생존 보고 ${formatDateTime(wait.lastHeartbeatAt)}. ` : ''}Runner PC가 켜져 있는지, Runner가 실행 중인지 확인하세요.`,
        short: 'Runner 연결 끊김',
      };
    case 'resources':
      return {
        what: `Runner PC의 여유 메모리가 부족하거나 swap이 늘고 있어 새 실행을 잠시 보류하고 있습니다${wait.retryAt ? ` (다음 시도 ${formatDateTime(wait.retryAt)})` : ''}.`,
        next: '자원이 회복되면 Runner가 자동으로 다시 시도합니다. 오래 계속되면 Runner PC에서 다른 무거운 프로그램을 줄이세요.',
        short: '자원 부족으로 보류',
      };
    case 'busy':
      return {
        what: `Runner가 다른 작업 ${String(wait.busyJobs)}건을 먼저 처리하고 있어 차례를 기다립니다.`,
        next: '앞 작업이 끝나면 자동으로 시작합니다.',
        short: '다른 작업 처리 중',
      };
    case 'github':
      return githubCopy(wait.github);
    case 'lease_expired':
      return {
        what: `Runner가 작업 기한${wait.leaseUntil ? `(${formatDateTime(wait.leaseUntil)})` : ''} 안에 응답하지 않아, 이 단계가 아직 진행 중인지 서버가 확인하고 있습니다.`,
        next: 'Runner가 다시 응답하면 이어서 진행합니다. 응답이 없으면 보통 1분 안에 「중단」으로 정리되고, 그때 「다시 시도」할 수 있습니다. Runner PC가 켜져 있는지 확인하세요.',
        short: 'Runner 응답 없음 · 확인 중',
      };
    case 'cleanup':
      return {
        what: '이전 초기화의 Runner 정리가 끝나야 진행됩니다 — Runner를 연결하세요.',
        next: '',
        short: '초기화 정리 대기',
      };
    case 'reconcile':
      return {
        what: 'Runner가 끊겼던 이전 실행이 어디까지 끝났는지 확인하고 있습니다.',
        next: '확인이 끝나면 이어서 진행합니다.',
        short: '이전 실행 확인 중',
      };
    case 'pending':
      return {
        what: 'Runner가 아직 이 분석 작업을 가져가지 않았습니다.',
        next: 'Runner가 연결되어 있으면 보통 1분 안에 시작합니다. 몇 분 넘게 그대로면 설정 → Runner · 실행 환경의 준비 점검을 확인하세요.',
        short: 'Runner 시작 대기',
      };
  }
}

/** GitHub 권한 이름(설정 화면 「GitHub 연결」 카드의 권한 표와 같은 이름) */
const SCOPE_LABEL: Record<string, string> = {
  contents: '저장소 내용(Contents)', pulls: 'Pull requests', statuses: '커밋 상태(Commit statuses)', metadata: '메타데이터(Metadata)',
};

/** GitHub 때문에 시작하지 못할 때: 원인마다 할 일이 다르다(배정 판정 githubProblem과 같은 구분, PR #45 리뷰 P2-1). */
function githubCopy(github: BootWait['github']): { what: string; next: string; short: string } {
  const check = '설정 → Runner · 실행 환경의 「GitHub 연결」 카드에서 「연결 확인」을 누르세요. 확인되면 Runner가 자동으로 이어서 진행합니다.';
  switch (github?.problem) {
    case 'missing_scope':
      return {
        what: `GitHub 토큰에 필요한 권한이 없어 Runner가 분석을 시작하지 않습니다 (없는 권한: ${github.missing.map((key) => SCOPE_LABEL[key] ?? key).join(' · ')}).`,
        next: `토큰에 빠진 권한을 더한 뒤 ${check}`,
        short: 'GitHub 권한 누락',
      };
    case 'expired':
      return {
        what: 'GitHub 토큰이 만료되어 Runner가 분석을 시작하지 않습니다.',
        next: `새 토큰을 발급해 등록한 뒤 ${check}`,
        short: 'GitHub 토큰 만료',
      };
    case 'authority':
      return {
        what: 'GitHub 쓰기 허가가 아직 이 Runner PC로 정리되지 않아 분석을 시작하지 않습니다.',
        next: 'Runner가 연결되어 이전 작업 정리를 마치면 자동으로 시작합니다. 오래 계속되면 설정 → Runner · 실행 환경의 Runner 연결 · 준비 상태를 확인하세요.',
        short: 'GitHub 쓰기 허가 대기',
      };
    default:
      return {
        what: 'GitHub 연결 확인에 실패해 Runner가 분석을 시작하지 않습니다.',
        next: `Runner PC의 GitHub 로그인(또는 토큰)을 확인한 뒤 ${check}`,
        short: 'GitHub 연결 실패',
      };
  }
}

/**
 * 실행 중 단계 카드 문장: 「Runner가 Codex를 실행 중입니다 (이번 분석의 3번째 유료 호출)」.
 * owner가 한도를 「한도 없음」으로 두었으면(2026-12-01) 남은 횟수 대신 장부 전체 사용 수를 덧붙인다:
 * 「… (이번 분석의 3번째 유료 호출 · 유료 호출 한도 없음, 지금까지 48회 사용)」. 숫자 한도일 때 문장은 그대로다.
 */
export function runningLine(progress: BootProgress): string {
  const call = progress.calls.current;
  const paid = progress.paid;
  const open = paid?.unlimited && paid.used !== null ? ` · 유료 호출 한도 없음, 지금까지 ${String(paid.used)}회 사용` : '';
  if (call) return `Runner가 ${call.agent}를 실행 중입니다 (이번 분석의 ${String(call.n)}번째 유료 호출${open})`;
  return 'Runner가 이 단계를 처리하고 있습니다';
}

/** 실패 문장. 종류를 모르면 기존 공통 문구와 같은 뜻이다. */
export const failureCopy = (progress: BootProgress) => RUN_FAILURE_COPY[progress.failure?.kind ?? 'unknown'];

/** 경과 시간 기준 시각: 진행 중 단계의 시작 시각, Runner 끊김이면 마지막 생존 보고, 임대 만료면 끝난 기한, 그 밖에는 Runner job이 지금 상태가 된 시각 */
export function sinceOf(progress: BootProgress): string | null {
  if (progress.state === 'running' && progress.step?.startedAt) return progress.step.startedAt;
  if (progress.wait?.reason === 'runner_offline' && progress.wait.lastHeartbeatAt) return progress.wait.lastHeartbeatAt;
  if (progress.wait?.reason === 'lease_expired' && progress.wait.leaseUntil) return progress.wait.leaseUntil;
  return progress.runnerJob?.since ?? null;
}
