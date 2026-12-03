/**
 * 오류를 화면 문구로 바꾸는 규칙(G§0.3 「오류 처리 규칙」, contracts §1.1) — 화면 오류 문구의 단 한 곳.
 *
 * 화면 문구에는 무엇이 안 됐는지와 할 수 있는 일을 쓴다. HTTP 상태 숫자(404 등)·내부 코드(PROJECT_NOT_FOUND 등)는
 * 화면에 쓰지 않는다(owner 지시 2026-11-28 「404 PROJECT_NOT_FOUND 같은 코드값을 그대로 보여주지 않기」).
 * 코드는 개발자용으로만 남긴다: 브라우저 개발자 도구 콘솔(reportError)과 ApiError 객체(code·status·body.requestId).
 *
 * - 코드별 문구는 아래 ERROR_COPY 표 하나에 있다. 표에 없는 코드는 오류 갈래(kind)별 일반 문구를 쓴다.
 * - **서버가 보낸 자유 글(message·fix·errors[].message·details.reasons·결과의 error 원문)은 화면에 쓰지 않는다.**
 *   화면 문장은 오직 이 파일의 표에서 나온다(Codex 재리뷰 error-copy-2: 글자 패턴으로 거르는 방식은 소문자·숫자·문장부호로 우회됐다).
 *   서버 자유 글은 개발자용으로 콘솔(reportError·reportResult)에만 남는다.
 *   단, 실행 거부(CLAIM_REJECTED)의 details.reasons는 서버 코드가 만드는 **정해진 문장과 정확히 같을 때만**
 *   표(claim-reasons.ts)의 화면 문장으로 바꿔 보인다. 글을 그대로 옮기지 않고, 표에 없는 이유는 보이지 않는다.
 * - 400·409의 「그 요청만의 이유」는 서버가 주는 **구조화된 값**(코드·필드 path·rule·details의 키 목록)을 표로 바꿔 만든다(reasonOf).
 *   구조화 값이 없으면 코드별 일반 문구다. 구조화 값도 모양을 확인한 것만 쓴다(예: TD 키는 /^TD-\d+$/).
 * - 외부 시스템이 준 결과 문구(SMTP 응답·Runner/Agent 실패 사유 등)는 원본에 그 자리가 있는 화면에서만
 *   ExternalRaw(「외부 응답 원문」 줄, 비밀 가림 뒤)로 따로 보인다. 원본에 자리가 없으면 보이지 않는다(shared/ui/ExternalRaw.tsx).
 * - 모르는 원인은 단정하지 않는다(예: PDF 실패를 시간 초과로 쓰지 않는다).
 * - 문구 톤은 원본 errFlags(P L6846–6851)·불러오기 실패 카드(P L695–697)와 같다: 「…하지 못했습니다」 + 「…하세요」.
 */
import type { ApiError, ErrorKind } from '../api/client.ts';
import { claimReasons } from './claim-reasons.ts';

/**
 * 문구 표 조회. 서버가 준 문자열(코드·rule·key)로 표를 찾을 때는 반드시 이것을 쓴다.
 * 왜: 일반 객체는 `__proto__`·`constructor`·`toString` 같은 키를 상속해, 모르는 값이 일반 안내 대신
 * 객체·함수를 돌려줘 React가 그리다 앱 오류 화면이 됐다(Codex 3차 리뷰 4). 자기 키이고 문자열일 때만 돌려준다.
 */
export function lookup<T = string>(table: Readonly<Record<string, T>>, key: unknown): T | undefined {
  if (typeof key !== 'string' || !Object.hasOwn(table, key)) return undefined;
  return table[key];
}
import type { ErrorCode } from '../api/contract.ts';

/** 한 오류의 화면 문구. title: 짧은 원인(오류 막대 제목 뒷부분), what: 무엇이 안 됐는지, todo: 할 수 있는 일 */
export interface ErrorCopy { title: string; what: string; todo: string }

type CopyKey = ErrorCode | 'NETWORK_ERROR' | 'TIMEOUT';

const RETRY_LATER = '잠시 후 다시 시도하세요. 계속 실패하면 서버 로그를 확인해야 합니다.';
const RELOAD = '화면을 새로 불러와 최신 상태를 확인한 뒤 다시 하세요.';

/** 코드별 문구 표. 원본에 같은 상황이 있으면 원본 문구를 그대로 쓴다(주석의 P 줄 번호). */
export const ERROR_COPY: Readonly<Record<CopyKey, ErrorCopy>> = {
  // 400 — 입력을 고쳐야 한다(P L6849 e400)
  VALIDATION_FAILED: { title: '서버 검증 실패', what: '서버가 입력값을 받아들이지 않았습니다.', todo: '표시된 항목을 고친 뒤 다시 저장하세요.' },
  DEPENDENCY_SELF: { title: '자기 자신은 선행으로 둘 수 없음', what: 'Task를 자기 자신의 선행 Task로 연결할 수 없습니다.', todo: '다른 Task를 선행으로 고르세요.' },
  LIMIT_EXCEEDS_CAP: { title: '상한을 넘는 값', what: '입력한 동시 실행 수가 이 PC의 상한보다 큽니다.', todo: '상한 이하로 줄인 뒤 다시 저장하세요.' },
  IDEMPOTENCY_KEY_REQUIRED: { title: '요청 형식 오류', what: '화면이 보낸 요청에 필요한 정보가 빠졌습니다.', todo: '화면을 새로 불러온 뒤 다시 하세요.' },
  // 401·403 — 로그인
  LEAD_UNAUTHORIZED: { title: '로그인이 필요함', what: '로그인이 끝났거나 아직 로그인하지 않았습니다.', todo: '다시 로그인하세요.' },
  RUNNER_UNAUTHORIZED: { title: 'Runner 인증 실패', what: 'Runner 인증이 맞지 않습니다.', todo: 'Runner를 다시 연결하세요.' },
  LOGIN_FAILED: { title: '로그인 실패', what: '로그인하지 못했습니다.', todo: 'PIN 번호를 확인한 뒤 다시 시도하세요.' },
  FORBIDDEN_PRINCIPAL: { title: '권한 없음', what: '이 작업을 할 권한이 없습니다.', todo: '팀장 계정으로 로그인했는지 확인하세요.' },
  // 404 — 대상 없음
  TASK_NOT_FOUND: { title: 'Task를 찾을 수 없음', what: 'Task를 찾을 수 없습니다. 삭제되었거나 주소가 바뀌었을 수 있습니다.', todo: 'WBS 목록에서 Task를 다시 고르세요.' },
  PROJECT_NOT_FOUND: { title: '등록된 프로젝트 없음', what: '아직 등록된 프로젝트가 없습니다.', todo: '프로젝트 메뉴에서 먼저 프로젝트를 등록하세요.' },
  WBS_NODE_NOT_FOUND: { title: 'WBS 항목을 찾을 수 없음', what: '고른 WBS 단계·작업 묶음이 지워졌거나 바뀌었습니다.', todo: '최신 WBS에서 다시 고르세요.' },
  DEPENDENCY_NOT_FOUND: { title: '연결을 찾을 수 없음', what: '선행 연결이 이미 지워졌습니다.', todo: RELOAD },
  ATTEMPT_NOT_FOUND: { title: '실행 기록을 찾을 수 없음', what: '실행 기록을 찾을 수 없습니다. 다른 프로젝트의 기록이거나 주소가 바뀌었을 수 있습니다.', todo: '목록에서 다시 고르세요.' },
  MESSAGE_NOT_FOUND: { title: '메시지를 찾을 수 없음', what: '메시지를 찾을 수 없습니다.', todo: RELOAD },
  NOT_FOUND: { title: '대상을 찾을 수 없음', what: '요청한 대상을 찾을 수 없습니다. 삭제되었거나 주소가 바뀌었을 수 있습니다.', todo: '목록에서 다시 고르세요.' },
  // 409 — 지금 상태와 맞지 않음
  VERSION_CONFLICT: { title: '다른 변경이 먼저 저장됨', what: '내가 이 화면을 연 뒤 같은 대상이 먼저 변경되었습니다.', todo: '최신 내용을 확인한 뒤 다시 저장하세요.' },
  EPOCH_MISMATCH: { title: '프로젝트가 초기화됨', what: '프로젝트가 초기화되어 이전 요청을 받을 수 없습니다.', todo: RELOAD },
  DEPENDENCY_DUPLICATE: { title: '이미 연결됨', what: '이미 연결된 선행 Task입니다.', todo: '다른 Task를 고르세요.' },
  RECIPIENT_DUPLICATE: { title: '이미 등록된 주소', what: '이미 등록된 주소입니다.', todo: '다른 주소를 입력하세요.' },
  DEPENDENCY_CYCLE: { title: '순환 연결', what: '이 연결을 추가하면 Task들이 서로를 기다리는 순환이 생깁니다.', todo: '순환 경로의 연결 하나를 빼고 다시 하세요.' },
  TASK_HAS_SUCCESSORS: { title: '후속 Task가 있음', what: '이 Task를 선행으로 둔 후속 Task가 있어 지울 수 없습니다.', todo: '후속 Task의 연결을 먼저 정리하세요.' },
  EXTERNAL_WRITE_BLOCKED: { title: '외부 쓰기 막힘', what: 'GitHub 등 외부로 쓰는 작업이 지금은 막혀 있습니다.', todo: '설정에서 연결 상태를 확인하세요.' },
  PROJECT_EXISTS: { title: '이미 등록된 프로젝트', what: '이미 등록된 프로젝트가 있습니다. 프로젝트는 하나만 등록됩니다.', todo: '새로 시작하려면 「프로젝트 초기화」를 먼저 하세요.' },
  INPUT_UNCHANGED: { title: '바뀐 입력 없음', what: '입력 자료가 지난 버전과 같습니다.', todo: '바뀐 파일을 올린 뒤 다시 하세요.' },
  ATTEMPT_CLOSED: { title: '이미 끝난 실행', what: '이 실행 시도는 이미 끝났습니다.', todo: RELOAD },
  SCHEDULE_CYCLE: { title: '일정 순환', what: '선행 연결에 순환이 있어 일정을 계산할 수 없습니다.', todo: 'WBS에서 순환 연결을 찾아 빼세요.' },
  INVALID_TRANSITION: { title: '지금 상태에서는 할 수 없음', what: '지금 상태에서는 이 작업을 할 수 없습니다.', todo: RELOAD },
  // 「기록 없음」만이 아니라 「판단 결과가 불충족」도 같은 코드다. 기록이 없다고 단정하지 않는다(2026-11-30 운영 초안 r1).
  // 초기 WBS·착수 승인(규칙 5·7·9)과 분할 제안(D-34: AC 의미·계층 순서·시험 포함)이 같은 코드라 규칙 번호를 고정하지 않는다(Codex 교차 리뷰 P2-3).
  SPLIT_JUDGEMENT_REQUIRED: { title: '분할 판단 필요', what: '분할 기준 판단이 「기준을 지킨다」로 끝나지 않은 항목이 있어 반영할 수 없습니다.', todo: 'Planning에게 판단을 다시 받은 뒤 다시 하세요.' },
  ACTIVE_TASK_BLOCKED: { title: '진행 중 Task가 막힘', what: '이 변경을 반영하면 진행 중인 Task가 새로 막힙니다.', todo: '변경 내용을 고친 뒤 다시 하세요.' },
  ORDER_NOT_PRESERVED: { title: '실행 순서 보장 안 됨', what: '이 변경을 반영하면 실행 순서를 지킬 수 없습니다.', todo: '변경 내용을 고친 뒤 다시 하세요.' },
  GATE_NOT_PASSED: { title: '완료 조건 미통과', what: 'Completion Gate 조건을 모두 통과하지 않아 완료 처리할 수 없습니다.', todo: '검증 탭에서 통과하지 못한 조건을 확인하세요.' },
  MERGE_MISMATCH: { title: '병합 정보 불일치', what: '병합 정보가 서버 기록과 맞지 않습니다.', todo: RELOAD },
  CLAIM_REJECTED: { title: '실행을 맡을 수 없음', what: '다른 실행이 이미 이 작업을 맡았거나 지금은 맡을 수 없습니다.', todo: RELOAD },
  LEASE_LOST: { title: '실행 권한 만료', what: '실행 권한이 만료되었습니다.', todo: RELOAD },
  CLEANUP_PENDING: { title: 'Runner 정리 대기', what: 'Runner가 이전 프로젝트 정리를 마치지 않았습니다.', todo: 'Runner를 연결해 정리가 끝난 뒤 다시 하세요.' },
  IDEMPOTENCY_CONFLICT: { title: '요청 중복', what: '같은 요청이 다른 내용으로 이미 처리되었습니다.', todo: RELOAD },
  DECISIONS_PENDING: { title: '승인 대기 결정 있음', what: '아직 승인하지 않은 기술 결정이 있습니다.', todo: '기술 결정을 먼저 승인하세요.' },
  SUBAGENT_INSTALL_FAILED: { title: '하위 Agent 설치 실패', what: '하위 Agent를 설치하지 못해 실행을 시작하지 않았습니다.', todo: 'Runner 기록에서 원인을 확인한 뒤 다시 시도하세요.' },
  // 429·5xx·연결
  RATE_LIMITED: { title: '요청이 너무 많음', what: '짧은 시간에 요청이 너무 많았습니다.', todo: '잠시 기다린 뒤 다시 시도하세요.' },
  INTERNAL: { title: '서버 오류', what: '서버에서 요청을 처리하지 못했습니다.', todo: RETRY_LATER },
  UNAVAILABLE: { title: '서버를 잠시 쓸 수 없음', what: 'Agent WBS 서버가 응답하지 않습니다.', todo: '서버가 실행 중인지, 같은 PC에서 돌고 있다면 PC가 켜져 있는지 확인하세요.' },
  // 시간 초과만이 아니라 렌더러 예외·외부 공개 내용 검사 거부도 같은 코드다(apps/api pdf/service.ts). 원인을 단정하지 않는다(Codex 리뷰 5).
  PDF_FAILED: { title: 'PDF 생성 실패', what: 'PDF를 만들지 못했습니다. 화면의 보고서는 계속 볼 수 있습니다.', todo: '다시 시도하세요. 계속 실패하면 기간을 나눠 생성해 보세요.' },
  NETWORK_ERROR: { title: '서버에 연결할 수 없음', what: 'Agent WBS 서버에 연결할 수 없습니다(응답 없음).', todo: '연결이 복구되면 다시 시도하세요.' },
  TIMEOUT: { title: '서버에 연결할 수 없음', what: 'Agent WBS 서버가 10초 안에 응답하지 않았습니다.', todo: '서버가 실행 중인지 확인한 뒤 다시 시도하세요.' },
};

/** 표에 없는 코드(새로 생긴 코드 등)는 갈래별 일반 문구 */
const BY_KIND: Readonly<Record<ErrorKind, ErrorCopy>> = {
  validation: ERROR_COPY.VALIDATION_FAILED,
  conflict: ERROR_COPY.VERSION_CONFLICT,
  rejected: ERROR_COPY.INVALID_TRANSITION,
  unauthorized: ERROR_COPY.LEAD_UNAUTHORIZED,
  forbidden: ERROR_COPY.FORBIDDEN_PRINCIPAL,
  notFound: ERROR_COPY.NOT_FOUND,
  rateLimited: ERROR_COPY.RATE_LIMITED,
  server: ERROR_COPY.INTERNAL,
  unavailable: ERROR_COPY.UNAVAILABLE,
  network: ERROR_COPY.NETWORK_ERROR,
  timeout: ERROR_COPY.TIMEOUT,
};

export function errorCopy(error: Pick<ApiError, 'code' | 'kind'>): ErrorCopy {
  return lookup<ErrorCopy>(ERROR_COPY, error.code) ?? lookup<ErrorCopy>(BY_KIND, error.kind) ?? ERROR_COPY.INTERNAL;
}

/**
 * HTTP 오류가 아니라 200 응답 안의 실패 결과를 보일 때의 문구. 결과의 원문(error 등)은 화면에 쓰지 않고 콘솔에 남긴다.
 * 원본에 원문 자리가 있는 결과(SMTP·Runner 실패 사유 등)는 이 문구 아래 ExternalRaw로 따로 보인다.
 */
export const RESULT_COPY = {
  repoCheck: '저장소에 접근하지 못했습니다. 주소와 GitHub 연결 권한을 확인한 뒤 다시 확인하세요.',
  repoStructure: '필수 구조가 없습니다. 아래 표에서 없는 항목을 확인하세요.',
  stepFailed: 'Runner가 이 단계를 끝내지 못했습니다. 「다시 시도」로 실패한 단계부터 다시 실행합니다.',
  smtpCheck: '메일 서버 연결을 확인하지 못했습니다. 서버 주소 · 포트 · 보안 방식 · 계정을 확인한 뒤 「연결 확인」을 누르세요.',
  mailSend: '발송하지 못했습니다',
  pipelineParse: '파일 형식을 확인한 뒤 main에 다시 반영하세요.',
  designFile: '파일을 읽지 못했습니다.',
  githubWarning: 'GitHub 연결 상태를 다시 확인해야 합니다. 「연결 확인」을 누르세요.',
  deliveryFailed: '전달하지 못했습니다.',
} as const;
export function reportResult(target: string, raw: unknown): void {
  console.warn(`[Agent WBS] ${target} 실패`, raw);
}

/** Task 키 목록(details.path 등). 모양이 맞는 키만, 아니면 빈 목록 — 서버 문자열이 섞이지 않게(Codex 3차 리뷰 1). */
export function taskKeysOf(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string' && /^TASK-\d{1,6}$/.test(x)) : [];
}

/**
 * Runner 준비 점검 한 줄(설정 → Runner 준비 상태, 작업 실행 「실행할 수 없는 이유」).
 * Runner는 일부 실패·경고의 detail에 명령 stderr·예외 원문(예: 「spawn … ENOENT」)을 붙인다(agent-runner readiness/checks.ts reason()·runCheck).
 * 그래서 detail을 그대로 보이는 경우는 **생성 코드가 고정 문장·숫자만 만든다고 확인한 key의 warn**뿐이고,
 * 그 밖의 warn·fail은 key별 문구 표로 결과·조치를 만든다(원문은 콘솔). 문구는 각 key 생성 코드의 실제 의미에 맞췄다(Codex 4차 리뷰 대조표: REPORT.md).
 * - fail은 모든 key에서 runCheck 예외 원문(「점검 중 오류: …」)일 수 있어 항상 표 문구다.
 */
interface ReadinessCopy { warn: readonly [string, string]; fail: readonly [string, string] }
const READINESS_COPY: Readonly<Record<string, ReadinessCopy>> = {
  // checks.ts claude(): fail=CLI 실행 불가·로그인 안 됨, warn=로그인 상태를 읽지 못함
  claude: { fail: ['Claude Code CLI를 실행하지 못했거나 로그인되어 있지 않습니다.', 'Runner PC에서 `claude --version`으로 설치를, `claude auth login`으로 로그인을 확인하세요.'],
    warn: ['Claude Code CLI의 로그인 상태를 확인하지 못했습니다.', 'Runner PC에서 `claude auth status`로 확인하세요.'] },
  // codex(): fail=CLI 실행 불가·로그인 안 됨, warn=로그인 상태 확인 실패
  codex: { fail: ['Codex CLI를 실행하지 못했거나 로그인되어 있지 않습니다.', 'Runner PC에서 `codex --version`으로 설치를, `codex login`으로 로그인을 확인하세요.'],
    warn: ['Codex CLI의 로그인 상태를 확인하지 못했습니다.', 'Runner PC에서 `codex login status`로 확인하세요.'] },
  // tool(git, fail): git 없음
  git: { fail: ['git을 실행하지 못했습니다.', 'Runner PC에 git을 설치하세요.'], warn: ['git을 확인하지 못했습니다.', 'Runner PC에 git을 설치하세요.'] },
  // node(): fail=Node.js 실행 불가, warn=요구 범위 밖 버전
  node: { fail: ['Node.js를 실행하지 못했습니다.', 'Node.js를 설치하세요(.nvmrc 참고).'], warn: ['Node.js 버전이 요구 범위 밖입니다.', '`nvm install`(.nvmrc)으로 맞추세요.'] },
  // tool(pnpm, fail)
  pnpm: { fail: ['pnpm을 실행하지 못했습니다.', '`corepack enable` 후 pnpm을 설치하세요.'], warn: ['pnpm을 확인하지 못했습니다.', '`corepack enable` 후 pnpm을 설치하세요.'] },
  // pg(): warn=주소 미설정 또는 pg_isready 실행 불가, fail=연결 불가
  pg: { fail: ['PostgreSQL에 연결하지 못했습니다.', 'DB 컨테이너가 떠 있는지 확인하세요.'],
    warn: ['PostgreSQL 연결을 점검하지 못했습니다.', '작업 저장소가 쓰는 DB 주소가 설정됐는지, postgresql-client(pg_isready)가 설치됐는지 확인하세요.'] },
  // git/probe.ts checkGitHost(): 이 key는 작업 폴더 잠금(/proc·flock) 점검이다. fail=/proc 읽기 불가, warn=flock 없음 또는 미연결
  repo: { fail: ['작업 폴더 잠금을 확인할 수 없습니다(/proc를 읽지 못함).', 'Linux(WSL2)의 /proc가 마운트된 환경에서 Runner를 실행하세요.'],
    warn: ['강제 종료로 남은 작업 폴더 잠금을 자동으로 회수하지 못합니다(flock 없음).', 'util-linux 패키지(flock)를 설치하세요.'] },
  inputs: { fail: ['입력 자료의 Agent 읽기 권한을 확인하지 못했습니다.', 'Runner 그룹과 입력 소유권·읽기 전용 권한을 확인하세요.'],
    warn: ['입력 자료의 Agent 읽기 권한을 아직 점검하지 않았습니다.', 'Runner를 다시 시작한 뒤 「다시 점검」을 누르세요.'] },
  // disk(): fail=5GB 미만(또는 점검 예외), warn은 고정 문장이라 detail 그대로
  disk: { fail: ['worktree 디스크 여유 공간이 부족하거나 확인하지 못했습니다.', '디스크 공간을 확보하세요.'], warn: ['worktree 디스크 여유 공간을 확인하세요.', '50GB 이상 확보를 권장합니다.'] },
  // subs: 점검 미연결(notChecked) 또는 동기화 문제
  subs: { fail: ['하위 Agent 정의를 동기화하지 못했습니다.', 'Runner를 다시 시작한 뒤 「다시 점검」을 누르세요.'], warn: ['하위 Agent 정의 동기화를 아직 점검하지 않았습니다.', 'Runner를 다시 시작한 뒤 「다시 점검」을 누르세요.'] },
  // obs(): warn=실행 조합이 관측 검증되지 않음 → 보수 계산으로 실행은 계속
  obs: { fail: ['CLI 관측 검증 여부를 점검하지 못했습니다.', '「다시 점검」을 누르세요.'],
    warn: ['실행 조합(CLI 버전·모델·옵션)이 관측 검증되지 않아 보수 계산으로 실행합니다.', '최신 CLI를 그대로 쓰며, 이 조합의 관측 재검증이 등록되면 경고가 풀립니다.'] },
  // tool(gh, warn): GitHub CLI(gh) 없음
  gh: { fail: ['GitHub CLI(gh)를 실행하지 못했습니다.', 'gh 로그인 방식을 쓰려면 gh를 설치하세요.'], warn: ['GitHub CLI(gh)를 실행하지 못했습니다.', 'gh 로그인 방식을 쓰려면 gh를 설치하세요.'] },
  // tool(git lfs, warn): git-lfs 없음
  lfs: { fail: ['git-lfs를 실행하지 못했습니다.', 'LFS 파일이 있는 저장소를 쓰려면 git-lfs를 설치하세요.'], warn: ['git-lfs를 실행하지 못했습니다.', 'LFS 파일이 있는 저장소를 쓰려면 git-lfs를 설치하세요.'] },
  // app.ts withRejectionWarnings(): 서버가 Runner 보고를 거부했거나, 외부 쓰기 권한 대조를 기다리며 설계 보고를 보류 중(보고서 파일과 무관)
  reports: { fail: ['Runner 보고 중 서버가 거부하거나 보류한 것이 있습니다.', 'Runner의 보고 보류·거부 기록을 확인하고 원인을 해결하세요.'],
    warn: ['Runner 보고 중 서버가 거부하거나 보류한 것이 있습니다.', 'Runner의 보고 보류·거부 기록을 확인하고 원인을 해결하세요.'] },
  // app.ts #paidItem(): warn=한도 소진 또는 장부 확인 불가(AI 실행 꺼짐). detail은 고정 문장이라 그대로
  paid_calls: { fail: ['유료 AI 호출 한도를 확인하지 못했습니다.', 'Runner의 호출 장부를 확인하세요.'], warn: ['유료 AI 호출 한도에 도달했거나 장부를 확인하지 못했습니다.', '한도를 확인하세요.'] },
  // ci/night/baseline.ts checkBaselineFont(): warn=고정 글꼴 없음 → 야간 화면 비교는 비교 불가
  font: { fail: ['화면 비교 고정 글꼴을 확인하지 못했습니다.', 'Runner PC에 화면 비교용 글꼴(예: fonts-noto-cjk)을 설치하세요.'],
    warn: ['화면 비교 고정 글꼴이 없어 야간 화면 비교는 비교 불가로 처리됩니다.', 'Runner PC에 화면 비교용 글꼴(예: fonts-noto-cjk)을 설치하세요.'] },
  // checkRendererIsolation(): warn=네트워크 네임스페이스를 못 만들어 실행 인자로만 차단
  render: { fail: ['화면 비교 렌더러의 네트워크 차단을 확인하지 못했습니다.', '「다시 점검」을 누르세요.'],
    warn: ['화면 비교 렌더러를 네트워크 네임스페이스 없이 실행 인자로만 차단합니다.', '사용자 네임스페이스를 허용하세요(예: kernel.unprivileged_userns_clone=1).'] },
};
/**
 * 경고 detail을 그대로 보여도 되는 key — 생성 코드가 고정 문장·숫자·설정 값만 만든다고 확인했다(원문·예외를 붙이지 않음):
 * disk(경로·여유 GB), paid_calls(장부 요약), font·render(고정 문장), repo(flock 고정 문장), obs(조합 라벨·고정 문장), node(파싱한 버전).
 * reports는 거부 경보의 영문 수준어·job id가 섞여 표 문구로 바꾼다.
 */
const READINESS_WARN_DETAIL: ReadonlySet<string> = new Set(['disk', 'paid_calls', 'font', 'render', 'repo', 'obs', 'node']);
export function readinessText(item: { key: unknown; status: unknown; detail?: string | null; fix?: string | null }): { result: string; fix: string } {
  if (item.status === 'ok') return { result: item.detail ?? '', fix: '' };
  const key = String(item.key);
  if (item.status === 'fail' && ['claude', 'codex', 'inputs'].includes(key) && /^(?:입력 자료를 Agent가 읽을 수 없음: )?Runner 그룹 갱신 필요:/.test(item.detail ?? '')) {
    return { result: 'Runner 그룹 갱신이 필요합니다.', fix: 'Runner를 Agent 그룹에 추가하고 새 로그인과 사용자 서비스 관리자 재시작을 마친 뒤 다시 점검하세요.' };
  }
  if (item.status === 'warn' && READINESS_WARN_DETAIL.has(key) && item.detail) return { result: item.detail, fix: item.fix ?? '' };
  const copy = lookup<ReadinessCopy>(READINESS_COPY, key);
  const [result, fix] = copy ? (item.status === 'warn' ? copy.warn : copy.fail) : ['점검을 통과하지 못했습니다.', 'Runner 기록에서 원인을 확인한 뒤 다시 점검하세요.'];
  return { result, fix };
}

/** 입력 칸(path:rule)별 안내. path는 마지막 이름만 본다(예: `/body/email` → email). */
const FIELD_COPY: Readonly<Record<string, string>> = {
  'title:required': '제목을 입력하세요.', 'title:minLength': '제목을 입력하세요.',
  'url:pattern': '저장소 주소는 https://github.com/<owner>/<repo> 형식으로 입력하세요.', 'url:format': '저장소 주소는 https://github.com/<owner>/<repo> 형식으로 입력하세요.',
  // 착수 승인 요청의 명세 필수 항목(apps/api tasks/approval.ts approvalReasons와 같은 path·rule)
  'purpose:required': '작업 목적이 필요합니다.', 'doneCond:required': '완료 조건이 필요합니다.',
  'ac:required': 'Acceptance Criteria가 1개 이상 필요합니다.', 'checklist:required': '체크리스트가 1개 이상 필요합니다.',
  'outputs:required': '필수 산출물이 1개 이상 필요합니다.',
  'email:format': '이메일 형식이 올바르지 않습니다 — 예: name@example.com', 'email:pattern': '이메일 형식이 올바르지 않습니다 — 예: name@example.com',
};
/** 입력 칸 규칙(rule)별 일반 안내 */
const FIELD_RULE: Readonly<Record<string, string>> = {
  required: '값을 입력하세요.', minLength: '값을 입력하세요.', maxLength: '너무 깁니다. 줄여서 입력하세요.',
  format: '형식이 맞지 않습니다. 예시 형식으로 입력하세요.', pattern: '형식이 맞지 않습니다. 예시 형식으로 입력하세요.',
  minimum: '값이 너무 작습니다.', maximum: '값이 너무 큽니다.', enum: '고를 수 있는 값이 아닙니다. 목록에서 고르세요.',
  uniqueRule: '같은 값이 두 번 있습니다. 하나만 남기세요.', range: '범위가 맞지 않습니다. 시작과 끝을 확인하세요.',
  // 등급 저장 경계(apps/api policy/floor-check.ts·allowedModel 검사, 2026-12-03 Codex 리뷰 floor-review 결함 2)
  floor: '최저선(설정의 Effort 하한) 아래입니다. 최저선 이상의 Effort를 고르세요.',
  allowedModel: '허용 모델이 아닙니다. 설정 → 허용 모델에 있는 모델을 고르세요.',
};
const fieldName = (path: string | undefined) => (path ?? '').split(/[/.]/).filter(Boolean).at(-1) ?? '';
/** 입력 칸 하나의 화면 문장. 서버의 message는 쓰지 않고 path·rule로만 만든다. */
export function fieldText(field: { path?: string; rule?: string }): string {
  return lookup(FIELD_COPY, `${fieldName(field.path)}:${String(field.rule)}`) ?? lookup(FIELD_RULE, field.rule) ?? '이 항목을 확인하세요.';
}

/** 입력 칸 이름(오류 막대 「고칠 항목」). 서버 path 원문은 쓰지 않고 알려진 칸만 이름으로, 나머지는 「입력 항목」(Codex 3차 리뷰 1). */
const FIELD_LABEL: Readonly<Record<string, string>> = {
  title: '제목', url: '저장소 주소', email: '이메일 주소', name: '이름', purpose: '작업 목적', doneCond: '완료 조건',
  ac: 'Acceptance Criteria', checklist: '체크리스트', outputs: '산출물', driftId: '연결할 불일치', path: '경로',
  choice: '선택', reason: '이유', host: 'SMTP 서버', port: '포트', from: '보내는 주소', target: '목표일',
  effort: '실행 등급 Effort', modelId: '실행 등급 모델',
};
export function fieldLabel(path: unknown): string {
  return lookup(FIELD_LABEL, fieldName(typeof path === 'string' ? path : '')) ?? '입력 항목';
}

/** details 안의 키 목록. 모양이 맞는 값만(자유 글이 섞이지 않게) */
function keysOf(value: unknown, shape: RegExp): string[] {
  return Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string' && shape.test(x)) : [];
}
/**
 * 분할 판단 보류 항목 수를 「불충족」과 「기록 없음」으로 나눈다. 항목의 판단 코드는 초기 WBS 승인은 code, 착수 승인은 reason에 있다.
 * 코드값은 화면에 쓰지 않는다.
 */
export function splitHoldCounts(items: unknown): string {
  if (!Array.isArray(items) || !items.length) return '';
  const codeOf = (item: unknown) => {
    const x = item as { code?: unknown; reason?: unknown } | null;
    return x?.code ?? x?.reason;
  };
  // 기록 없음 중 두 Agent 결론이 갈린 것(초기 WBS 승인의 opinions)은 따로 센다(2026-12-02 실사용 r1, 조사 7-1).
  const split = (item: unknown) => {
    const { Claude, Codex } = ((item as { opinions?: unknown } | null)?.opinions ?? {}) as { Claude?: unknown; Codex?: unknown };
    return codeOf(item) === 'JUDGEMENT_MISSING' && (Claude === 'met' || Claude === 'not_met') && (Codex === 'met' || Codex === 'not_met') && Claude !== Codex;
  };
  const notMet = items.filter((item) => codeOf(item) === 'JUDGEMENT_NOT_MET').length;
  const disagree = items.filter(split).length;
  const missing = items.filter((item) => codeOf(item) === 'JUDGEMENT_MISSING').length - disagree;
  const other = items.length - notMet - missing - disagree;
  return [
    notMet ? `판단 결과가 「기준을 지키지 않음」인 항목 ${String(notMet)}개` : '',
    disagree ? `두 Agent의 의견이 서로 다른 항목 ${String(disagree)}개` : '',
    missing ? `판단 기록이 없거나 판단 뒤 내용이 바뀐 항목 ${String(missing)}개` : '',
    other ? `판단이 필요한 항목 ${String(other)}개` : '',
  ].filter(Boolean).join(' · ');
}
/** 코드별로 구조화된 details를 문구로 바꾸는 표. 없는 코드는 이유를 덧붙이지 않는다. */
const REASON_FROM_DETAILS: Partial<Record<string, (details: Record<string, unknown>) => string>> = {
  DECISIONS_PENDING: (d) => { const keys = keysOf(d.pending, /^TD-\d{1,6}$/); return keys.length ? `정하지 않은 결정이 있습니다: ${keys.join(', ')}` : ''; },
  SPLIT_JUDGEMENT_REQUIRED: (d) => splitHoldCounts(d.items),
  // 실행 거부 이유: 서버가 만드는 정해진 문장·등급 코드만 표(claim-reasons.ts)로 바꿔 보인다(2026-11-30 운영: 이유 없이 일반 문구만 보여 원인을 알 수 없었다).
  CLAIM_REJECTED: claimReasons,
  DEPENDENCY_CYCLE: (d) => { const keys = keysOf(d.path, /^TASK-\d{1,6}$/); return keys.length ? `순환 경로: ${keys.join(' → ')}` : ''; },
};
/**
 * 그 요청만의 이유. 서버 자유 글이 아니라 ① 화면이 직접 만든 이유(localReason, 예: 다시 적용할 항목이 이미 없음)
 * ② 서버 details의 구조화 값(표 REASON_FROM_DETAILS)으로만 만든다. 없으면 빈 문자열.
 */
export function reasonOf(error: ApiError): string {
  if (error.localReason) return error.localReason;
  const details = error.body?.error.details;
  const make = lookup(REASON_FROM_DETAILS as Readonly<Record<string, (details: Record<string, unknown>) => string>>, error.code);
  return make && details && typeof details === 'object' ? make(details as Record<string, unknown>) : '';
}

/**
 * 개발자용 기록. 화면에는 코드를 쓰지 않으므로 지원·디버깅에 필요한 값(상태·코드·요청 번호)은 콘솔에 남긴다.
 * 같은 오류 객체는 한 번만 남긴다(다시 그릴 때마다 쌓이지 않게).
 */
const reported = new WeakSet<object>();
export function reportError(error: ApiError, target: string): void {
  if (reported.has(error)) return;
  reported.add(error);
  console.warn(`[Agent WBS] ${target} 실패`, { status: error.status, code: error.code, kind: error.kind, requestId: error.body?.error.requestId ?? null, body: error.body });
}

/** 같은 요청을 그대로 다시 보내도 되는 오류인가. 400(입력 수정 필요)·409(최신 상태 확인 필요)는 아니다. */
export const canRetry = (error: ApiError): boolean =>
  error.kind === 'server' || error.kind === 'network' || error.kind === 'timeout' || error.kind === 'unavailable';

/** 오류 막대 제목의 뒷부분(원본 errFlags P L6846–6851 문구를 따른다) */
export function causeTitle(error: ApiError): string {
  return errorCopy(error).title;
}

/** 원인과 조치 문장(저장·작업 실패용). keepsInput이면 입력이 남아 있다고 알린다(원본 P L6847). */
export function causeMessage(error: ApiError, keepsInput = true): string {
  const copy = errorCopy(error);
  const kept = keepsInput ? '입력한 내용은 화면에 그대로 남아 있습니다.' : '';
  return [copy.what, reasonOf(error), kept, copy.todo].filter(Boolean).join(' ');
}

/**
 * 「무엇을 불러오지 못했습니다」 다음에 붙일 원인·조치 한두 문장(조회 실패용).
 * 예: 「아직 등록된 프로젝트가 없습니다. 프로젝트 메뉴에서 먼저 프로젝트를 등록하세요.」
 */
export function loadFailMessage(error: ApiError): string {
  const copy = errorCopy(error);
  return [copy.what, reasonOf(error), copy.todo].filter(Boolean).join(' ');
}

/** 목적어에 맞는 조사 을/를. 끝 글자에 받침이 있으면 「을」. 한글이 아니면 「을(를)」 대신 「를」을 쓰지 않도록 받침 규칙을 숫자·영문에도 적용한다. */
export function objectParticle(word: string): '을' | '를' {
  const last = word.trim().at(-1) ?? '';
  const code = last.charCodeAt(0);
  if (code >= 0xac00 && code <= 0xd7a3) return (code - 0xac00) % 28 === 0 ? '를' : '을';
  // 영문·숫자: 읽을 때 받침이 생기는 끝소리(예: Evidence → 「를」, CI → 「를」, 1·3·6·7·8·0 → 「을」)
  if (/[013678]$/.test(last)) return '을';
  if (/[lmnLMN]$/.test(last)) return '을';
  return '를';
}

/** 「가용 용량을」「Evidence를」처럼 조사를 붙인 목적어 */
export const withObject = (word: string): string => `${word}${objectParticle(word)}`;
