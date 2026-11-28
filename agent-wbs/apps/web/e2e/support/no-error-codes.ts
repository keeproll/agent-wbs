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

export const CODE_PATTERN = /[A-Z]{3,}_[A-Z_]+/;
export const KNOWN_CODE_PATTERN = new RegExp(`(?<![A-Za-z_])(?:${[...Object.keys(ERROR_STATUS), 'NETWORK_ERROR', 'TIMEOUT'].join('|')})(?![A-Za-z_])`);
export const STATUS_PATTERN = /(?<![\d.:/-])(?:400|401|403|404|409|422|429|500|502|503|504)(?![\d.:/-])/;

export async function expectNoErrorCodes(target: Page | Locator, label = ''): Promise<void> {
  const text = await ('goto' in target ? target.locator('body') : target).innerText();
  expect.soft(text.match(CODE_PATTERN)?.[0] ?? null, `${label} 화면에 오류 코드`).toBeNull();
  expect.soft(text.match(KNOWN_CODE_PATTERN)?.[0] ?? null, `${label} 화면에 알려진 오류 코드 낱말`).toBeNull();
  expect.soft(text.match(STATUS_PATTERN)?.[0] ?? null, `${label} 화면에 HTTP 상태 숫자`).toBeNull();
}
