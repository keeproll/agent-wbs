/**
 * 화면 글자에 내부 오류 코드·HTTP 상태 숫자가 없는지 확인한다(owner 지시: 「404 PROJECT_NOT_FOUND 같은 코드값을 화면에 보이지 않기」).
 * 코드는 개발자 콘솔에만 남는다(src/shared/ui/errors.ts reportError).
 *
 * - 코드 모양: 대문자 3자 이상 + 밑줄로 이어진 낱말(예: PROJECT_NOT_FOUND, CLAIM_REJECTED, NETWORK_ERROR).
 * - 상태 숫자: 오류 응답 상태(4xx·5xx 중 쓰는 것)가 낱말로 따로 서 있는 경우.
 * - 알려진 코드 낱말: 계약 오류 코드 전부 + NETWORK_ERROR·TIMEOUT. 밑줄 없는 INTERNAL·UNAVAILABLE·TIMEOUT도 걸린다(Codex 리뷰 4).
 *   목록은 계약(@awbs/shared errors.ts ERROR_STATUS)에서 직접 읽는다 — 화면 문구 표와 독립이라 표에서 빠진 코드도 걸린다.
 * 화면 전체(body)의 보이는 글자를 본다. 접근성 숨김 글자(.sr)도 innerText에 들어오므로 함께 걸린다.
 */
import { expect, type Locator, type Page } from '@playwright/test';
import { ERROR_STATUS } from '../../../../packages/shared/src/api/errors.ts';

/** 대문자·숫자 코드 낱말(ERR2_FAILED·E2E_FAILED·2FA_REQUIRED 포함) */
export const CODE_PATTERN = /(?<![A-Za-z0-9])[A-Z0-9]*[A-Z][A-Z0-9]*_[A-Z0-9_]+/;
/** 계약 오류 코드 낱말 — 대소문자 무시(project_not_found·internal·Timeout도 걸린다, Codex 재리뷰 2) */
export const KNOWN_CODE_PATTERN = new RegExp(`(?<![A-Za-z0-9_])(?:${[...Object.keys(ERROR_STATUS), 'NETWORK_ERROR', 'TIMEOUT'].join('|')})(?![A-Za-z0-9_])`, 'i');
/**
 * 오류 상태 숫자. 문장 끝 마침표·앞의 콜론·슬래시에 붙어도 걸린다(「HTTP 404.」「status:404」「HTTP/404」, Codex 재리뷰 2).
 * 다른 숫자의 일부(날짜 2026-11-28, 1404, 4.04)와 한글 단위가 붙은 수(500건)는 상태 숫자가 아니다.
 */
export const STATUS_PATTERN = /(?<![\d.,])(?:400|401|403|404|409|422|429|500|502|503|504)(?![\d가-힣%]|\.\d)/;

/**
 * 화면 글자(외부 응답 원문 줄 제외)를 읽는다. 외부 응답 원문(ExternalRaw, data-external-raw)은 원본에 자리가 있는 외부 시스템 문구라
 * 이 검사의 대상이 아니다 — 대신 우리 문구에 원문이 섞이지 않는지 따로 본다(error-copy.spec).
 * **DOM 영역으로 뺀다**: 그 요소들만 잠깐 숨기고 innerText를 읽는다. 같은 글자가 다른 곳(우리 문구)에 있으면 그대로 남아 걸린다.
 * (이전에는 원문 글자를 화면 전체에서 지워, 우리 문구에 같은 코드가 있어도 거짓 통과했다 — Codex 3차 리뷰 5)
 */
export async function screenText(target: Page | Locator): Promise<string> {
  const root = 'goto' in target ? target.locator('body') : target;
  return root.evaluate((el) => {
    const raws = [...el.querySelectorAll<HTMLElement>('[data-external-raw]')];
    const saved = raws.map((r) => r.style.display);
    raws.forEach((r) => { r.style.display = 'none'; });
    try { return (el as HTMLElement).innerText; } finally { raws.forEach((r, n) => { r.style.display = saved[n] ?? ''; }); }
  });
}

export async function expectNoErrorCodes(target: Page | Locator, label = ''): Promise<void> {
  const text = await screenText(target);
  expect.soft(text.match(CODE_PATTERN)?.[0] ?? null, `${label} 화면에 오류 코드`).toBeNull();
  expect.soft(text.match(KNOWN_CODE_PATTERN)?.[0] ?? null, `${label} 화면에 알려진 오류 코드 낱말`).toBeNull();
  expect.soft(text.match(STATUS_PATTERN)?.[0] ?? null, `${label} 화면에 HTTP 상태 숫자`).toBeNull();
}
