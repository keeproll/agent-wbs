/**
 * 화면 글자에 내부 오류 코드·HTTP 상태 숫자가 없는지 확인한다(owner 지시: 「404 PROJECT_NOT_FOUND 같은 코드값을 화면에 보이지 않기」).
 * 코드는 개발자 콘솔에만 남는다(src/shared/ui/errors.ts reportError).
 *
 * - 코드 모양: 대문자 3자 이상 + 밑줄로 이어진 낱말(예: PROJECT_NOT_FOUND, CLAIM_REJECTED, NETWORK_ERROR).
 * - 상태 숫자: 오류 응답 상태(4xx·5xx 중 쓰는 것)가 낱말로 따로 서 있는 경우.
 * 화면 전체(body)의 보이는 글자를 본다. 접근성 숨김 글자(.sr)도 innerText에 들어오므로 함께 걸린다.
 */
import { expect, type Locator, type Page } from '@playwright/test';

export const CODE_PATTERN = /[A-Z]{3,}_[A-Z_]+/;
export const STATUS_PATTERN = /(?<![\d.:/-])(?:400|401|403|404|409|422|429|500|502|503|504)(?![\d.:/-])/;

export async function expectNoErrorCodes(target: Page | Locator, label = ''): Promise<void> {
  const text = await ('goto' in target ? target.locator('body') : target).innerText();
  expect.soft(text.match(CODE_PATTERN)?.[0] ?? null, `${label} 화면에 오류 코드`).toBeNull();
  expect.soft(text.match(STATUS_PATTERN)?.[0] ?? null, `${label} 화면에 HTTP 상태 숫자`).toBeNull();
}
