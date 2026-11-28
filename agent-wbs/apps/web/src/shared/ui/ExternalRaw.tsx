/**
 * 외부 시스템이 준 결과 문구(SMTP 서버 응답, Runner·Agent가 보고한 실패 사유 등)를 보이는 단 한 곳.
 *
 * 규칙(error-copy, Codex 재리뷰 2 반영):
 * - 원본(prototype/uiux)에 그 문구 자리가 있는 화면에서만 쓴다. 예: SMTP 연결 오류(P L2551), 발송 기록 오류(P L4043),
 *   초기 분석 실패(P L752), 계약 파일 읽기 실패(P L1488), 실행 실패 사유(P L1312·L1824), 메시지 전달 실패(P L1373).
 *   원본에 자리가 없으면(파이프라인 해석 오류·저장소 확인 오류 등) 원문을 보이지 않고 shared/ui/errors.ts RESULT_COPY 문구만 쓴다.
 * - 우리 서버의 오류(ApiError)는 여기에 넣지 않는다. 오류 막대·카드는 문구 표만 쓴다.
 * - 보이기 전에 비밀값처럼 보이는 글자를 가린다(maskSecrets). 서버도 저장 전에 가리지만(apps/api platform/redact.ts) 한 번 더 가린다.
 * - 「외부 응답 원문」 표시를 붙여 우리 문구와 구분한다. data-external-raw 속성으로 시험이 이 영역을 구분한다.
 */
const SECRET_PATTERNS: readonly [RegExp, string][] = [
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '••••'],
  [/\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/g, '••••'], // Telegram 봇 토큰
  [/\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 ••••'],
  [/\b(password|passwd|pwd|secret|token|api[_-]?key|authorization)\s*[=:]\s*\S+/gi, '$1=••••'],
  [/\/\/[^/\s:@]+:[^/\s@]+@/g, '//••••@'], // URL 안의 사용자:비밀번호
  [/\b[A-Za-z0-9+/_-]{40,}={0,2}/g, '••••'], // 긴 키 모양 문자열
];

export function maskSecrets(text: string): string {
  return SECRET_PATTERNS.reduce((out, [pattern, to]) => out.replace(pattern, to), text).replace(/\s+/g, ' ').trim();
}

/** block: 제목 아래 한 줄로(기본). inline: 원본처럼 「실패 사유 — 원문」 자리에 그대로 */
export function ExternalRaw({ text, inline = false }: { text: string | null | undefined; inline?: boolean }) {
  const value = text ? maskSecrets(text) : '';
  if (!value) return null;
  if (inline) return <span className="ext-raw" data-external-raw="">{value}</span>;
  return (
    <div className="ext-raw" data-external-raw="">
      <span className="muted">외부 응답 원문</span> <span className="mono">{value}</span>
    </div>
  );
}
