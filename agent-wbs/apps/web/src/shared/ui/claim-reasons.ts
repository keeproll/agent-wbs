/**
 * 실행 거부(409 CLAIM_REJECTED)의 `details.reasons`를 화면 문장으로 바꾸는 표(errors.ts reasonOf가 쓴다).
 *
 * - 서버 자유 글을 그대로 쓰지 않는다(errors.ts 머리말 규칙). 서버 코드가 만드는 **정해진 문장**과 등급 판정 **코드값**만
 *   이 표에서 찾아 화면 문장으로 바꾼다. 표에 없는 이유는 보이지 않는다(개발자 콘솔에는 남는다).
 *   왜: 글자 패턴으로 거르는 방식은 우회됐다(Codex 재리뷰 error-copy-2). 정확히 같은 문장만 통과시키면 우회할 수 없다.
 * - 코드값(USAGE_EXHAUSTED 등)은 화면에 쓰지 않는다. 코드는 표의 키로만 쓴다(owner 지시 2026-11-28).
 * - 서버 문장이 바뀌면 test/claim-reasons.test.ts가 서버 소스와 이 표를 대조해 실패한다(빠진 문장을 알려 준다).
 */
/** 자기 키이고 문자열일 때만 돌려준다(errors.ts lookup과 같은 규칙. 서로 가져오면 순환이 생겨 여기 따로 둔다). */
function lookup(table: Readonly<Record<string, string>>, key: unknown): string | undefined {
  return typeof key === 'string' && Object.hasOwn(table, key) ? table[key] : undefined;
}

/** 서버가 만드는 정해진 문장(apps/api runner/service.ts·routes.ts·swap.ts, packages/shared domain/state.ts claimReasons) → 화면 문장 */
const SENTENCE: Readonly<Record<string, string>> = {
  // apps/api runner/service.ts
  '실행 PC 사양 보고가 필요합니다.': 'Runner가 실행 PC 사양을 아직 보고하지 않았습니다.',
  'Planning의 실행 등급 판단이 필요합니다.': 'Planning이 이 Task의 실행 등급(모델·Effort)을 아직 정하지 않았습니다.',
  '종료를 확인하지 못한 보유가 있습니다.': '종료를 확인하지 못한 실행 자리가 있습니다.',
  '전체 실행 상한 또는 Runner 한도를 넘습니다.': '동시 실행 자리가 모두 차 있습니다(전체 상한 또는 Runner 한도).',
  'Agent 실행 상한을 넘습니다.': '이 Agent의 동시 실행 자리가 모두 차 있습니다.',
  '무거운 작업 상한을 넘습니다.': '무거운 작업 자리가 모두 차 있습니다.',
  '메모리 여유 또는 최근 swap 증가·관측 부족을 확인하세요.': 'Runner PC의 메모리 여유가 부족하거나 최근 swap이 늘었습니다(관측이 부족할 때도 같습니다).',
  '이전 실행 보유의 정리가 필요합니다.': '이전 실행 자리의 정리가 끝나지 않았습니다.',
  '현재 PC와 부팅 ID가 달라졌습니다.': 'Runner PC가 다시 시작되어 이전 정보와 맞지 않습니다.',
  '①에서 검사한 현재 head로 검증해야 합니다.': '① Task 검사를 통과한 현재 커밋으로만 검증할 수 있습니다.',
  'Task 명세가 필요합니다.': 'Task 명세가 없습니다.',
  '이미 대기 중이거나 실행 중인 요청이 있습니다.': '이미 대기 중이거나 실행 중인 요청이 있습니다.',
  '입력 기준 커밋 보고가 필요합니다.': 'Runner가 입력 자료의 기준 커밋을 아직 보고하지 않았습니다.',
  // apps/api runner/routes.ts·swap.ts
  '지정한 하위 Agent의 재판단이 필요합니다.': '지정한 하위 Agent를 Planning이 다시 판단해야 합니다.',
  '검사 실행 용량이 부족합니다.': '검사를 실행할 자리가 부족합니다.',
  '시작 때 판정한 모델과 Effort로 실행해야 합니다.': '시작 때 정한 모델·Effort와 다르게 실행할 수 없습니다.',
  '자원 관측의 부팅 ID가 현재 PC와 다릅니다.': 'Runner PC가 다시 시작되어 자원 관측 정보가 맞지 않습니다.',
  // packages/shared domain/state.ts claimReasons
  '열린 시도가 있습니다.': '아직 끝나지 않은 실행 시도가 있습니다.',
  '다른 job 또는 낡은 epoch/host의 보유가 남아 있습니다.': '다른 실행이나 이전 Runner의 실행 자리가 남아 있습니다.',
  '자기 보유의 실행·정리 확인이 끝나지 않았습니다.': '이 Task의 이전 실행 정리 확인이 끝나지 않았습니다.',
  '정리 대기 중입니다.': 'Runner가 정리를 기다리는 중입니다.',
  '선행 조건이 충족되어야 개발을 실행할 수 있습니다.': '선행 조건이 충족되어야 개발을 실행할 수 있습니다.',
  '현재 상태에서 시도할 수 없습니다.': '지금 Task 상태에서는 실행할 수 없습니다.',
  '현재 job·epoch·host의 자기 예약이 필요합니다.': '이 실행을 위한 Runner의 자리 예약이 아직 없습니다.',
  '현재 상태에서 허용되지 않는 시도 종류입니다.': '지금 Task 상태에서는 이 종류의 실행을 할 수 없습니다.',
  '팀장 시작 버튼이 필요합니다.': '팀장이 실행 요청 버튼을 눌러야 시작합니다.',
  '① Task 검사, QA 또는 통합 실패가 필요합니다.': '재작업은 ① Task 검사·QA·통합 중 하나가 실패한 뒤에만 할 수 있습니다.',
  '자동 재작업 한도 초과입니다.': '자동 재작업 한도를 넘었습니다.',
  '현재 head의 ① Task 검사 통과가 필요합니다.': '현재 커밋이 ① Task 검사를 통과해야 검증할 수 있습니다.',
  'BLOCKED 원인 해결 후 팀장 검증 요청이 필요합니다.': '검증이 막힌 원인을 해결한 뒤 팀장이 검증을 요청해야 합니다.',
  '① 통과 후 최초 검증, BLOCKED·낡은 결과 뒤 새 검증 또는 근거 무효화가 필요합니다.': '지금은 새 검증을 시작할 조건(① 통과 뒤 첫 검증, 막힘·낡은 결과 뒤 재검증, 근거 무효화)이 아닙니다.',
  '중단된 종류로 팀장이 재개해야 합니다.': '중단된 것과 같은 종류로 팀장이 재개해야 합니다.',
  '같은 등급 또는 모델 허용 해제 후 재판단한 유효 등급이 필요합니다.': '재개하려면 같은 등급, 또는 모델 허용 해제 뒤 다시 정한 유효한 등급이 필요합니다.',
  '실패한 종류로 재시도해야 합니다.': '실패한 것과 같은 종류로 재시도해야 합니다.',
  '시도 이력에 연속 실패가 없습니다.': '재시도할 실패 기록이 없습니다.',
  '자동 재시도 한도 초과입니다.': '자동 재시도 한도를 넘었습니다.',
};

/** 등급 판정 거절 코드(packages/shared grade/resolve.ts·policy.ts) → 화면 문장. 코드값 자체는 화면에 쓰지 않는다. */
const GRADE_CODE: Readonly<Record<string, string>> = {
  USAGE_EXHAUSTED: '이 Agent의 남은 사용량이 0%입니다. 리셋 시각이 지나면 다시 요청하세요.',
  BELOW_FLOOR: '실행 등급이 최저선(설정의 Effort 하한)보다 낮습니다. Planning 재판단이 필요합니다.',
  FLOOR_UNDETERMINED: '실행 등급이 최저선을 지키는지 판단할 수 없습니다(Effort 단계 대응이 없습니다).',
  PREVIOUS_DEV_MISSING: '재작업할 이전 개발 시도가 없습니다.',
  MODEL_UNKNOWN: '실행 등급의 모델을 Runner가 보고한 적이 없습니다.',
  MODEL_NOT_ALLOWED: '실행 등급의 모델이 허용 모델 목록에 없습니다.',
  EFFORT_UNMAPPED: '실행 등급의 Effort를 공통 단계로 바꿀 수 없습니다.',
  EFFORT_NOT_REPORTED: '실행 등급의 Effort를 Runner가 그 모델에서 보고하지 않았습니다.',
};

/** 준비 점검 키(서버 문장 「준비 점검이 필요합니다: <key>」) → 화면 이름 */
const READINESS_NAME: Readonly<Record<string, string>> = {
  claude: 'Claude Code CLI', codex: 'Codex CLI', git: 'git', node: 'Node.js', pnpm: 'pnpm',
  pg: 'PostgreSQL 연결', repo: '작업 저장소 접근', disk: 'worktree 디스크 여유', subs: '하위 Agent 정의 동기화',
};
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

/** 이유 하나의 화면 문장. 표에 없으면 undefined(화면에 쓰지 않는다). */
export function claimReasonText(reason: unknown): string | undefined {
  if (typeof reason !== 'string') return undefined;
  const fixed = lookup(SENTENCE, reason) ?? lookup(GRADE_CODE, reason);
  if (fixed) return fixed;
  const ready = /^준비 점검이 필요합니다: ([a-z]+)$/.exec(reason);
  if (ready) {
    const name = lookup(READINESS_NAME, ready[1]);
    return name ? `Runner 준비 점검(${name})을 통과하지 못했습니다.` : undefined;
  }
  const cap = /^EFFORT_LIMIT: 최대 Effort 상한\(([a-z]+)\)을 넘는 등급입니다\. Task 등급을 상한 이하로 고치세요\.$/.exec(reason);
  if (cap?.[1] && EFFORTS.has(cap[1])) return `실행 등급이 최대 Effort 상한(${cap[1]})을 넘습니다. Task 등급을 상한 이하로 고치세요.`;
  return undefined;
}

/** `details.reasons` 전체의 화면 문장. 같은 문장은 한 번만, 모르는 이유는 뺀다. 없으면 빈 문자열. */
export function claimReasons(details: Record<string, unknown>): string {
  const reasons = Array.isArray(details.reasons) ? details.reasons : [];
  const texts = [...new Set(reasons.map(claimReasonText).filter((x): x is string => x !== undefined))];
  return texts.length ? `이유: ${texts.join(' ')}` : '';
}
