/** UAT-AUTH-01·02·03(UI-AUTH) — 가짜 API로 화면 흐름을 확인한다. 실제 API 연결 시험은 states-auth-api.spec.ts. */
import { expect, test } from '@playwright/test';
import { fillPin } from './support/pin.ts';
import { errorBody, fakeApi, json, SESSION } from './support/fake-api.ts';

test('UAT-AUTH-01 보호 화면 → 로그인 화면 1개(PIN) → 성공 후 요청 화면으로 이동', async ({ page }) => {
  const api = await fakeApi(page, { session: false });
  let loggedIn = false;
  api.on('GET /api/session', (route) => (loggedIn ? json(route, 200, SESSION) : json(route, 401, errorBody('LEAD_UNAUTHORIZED'))));
  api.on('POST /api/auth/session', (route) => { loggedIn = true; return route.fulfill({ status: 204 }); });

  await page.goto('/wbs/TASK-0007?tab=spec');
  await expect(page).toHaveURL('/login?next=%2Fwbs%2FTASK-0007%3Ftab%3Dspec');
  await expect(page.getByRole('heading', { level: 1, name: '로그인' })).toBeVisible();
  await expect(page.getByRole('group', { name: 'PIN 번호', exact: true })).toBeVisible();
  // 보호 데이터 요청을 하지 않는다.
  expect(api.calls().filter(c => c !== 'GET /api/session')).toEqual([]);

  await fillPin(page, '261128');
  await page.getByRole('button', { name: '로그인' }).click();
  await expect(page).toHaveURL('/wbs/TASK-0007?tab=spec');
  await expect(page.getByRole('heading', { level: 1, name: 'WBS' })).toBeVisible();
  const login = api.requests('POST /api/auth/session')[0];
  expect(login?.postDataJSON()).toEqual({ method: 'pin', pin: '261128' });
});

test('실패 뒤 첫 칸을 선택하고 앞자리가 같은 PIN도 끝까지 다시 입력한다', async ({ page }) => {
  const api = await fakeApi(page, { session: false });
  let loggedIn = false;
  api.on('GET /api/session', route => loggedIn ? json(route, 200, SESSION) : json(route, 401, errorBody('LEAD_UNAUTHORIZED')));
  api.on('POST /api/auth/session', (route, request) => {
    loggedIn = (request.postDataJSON() as { pin: string }).pin === '261128';
    return loggedIn ? route.fulfill({ status: 204 }) : json(route, 401, errorBody('LOGIN_FAILED'));
  });
  await page.goto('/login');
  await fillPin(page, '261127');
  await page.getByRole('button', { name: '로그인', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('로그인하지 못했습니다');
  const first = page.getByRole('textbox', { name: 'PIN 1번째 숫자', exact: true });
  await expect(first).toBeFocused();
  expect(await first.evaluate(input => [(input as HTMLInputElement).selectionStart, (input as HTMLInputElement).selectionEnd])).toEqual([0, 1]);
  await page.keyboard.type('261128');
  await page.getByRole('button', { name: '로그인', exact: true }).click();
  await expect(page).toHaveURL('/dashboard');
  expect(api.requests('POST /api/auth/session').map(request => request.postDataJSON() as unknown)).toEqual([
    { method: 'pin', pin: '261127' }, { method: 'pin', pin: '261128' },
  ]);
});

test('여러 글자 자동완성·IME 입력을 6칸에 나누고 같은 숫자 덮어쓰기도 다음 칸으로 옮긴다', async ({ page }) => {
  await fakeApi(page, { session: false });
  await page.goto('/login');
  const inputs = page.getByRole('group', { name: 'PIN 번호', exact: true }).getByRole('textbox');
  await inputs.first().focus();
  await page.keyboard.insertText('261128');
  for (const [index, digit] of [...'261128'].entries()) await expect(inputs.nth(index)).toHaveValue(digit);
  await expect(inputs.last()).toBeFocused();
  await inputs.first().focus();
  await page.keyboard.insertText('2');
  await expect(inputs.nth(1)).toBeFocused();
  await inputs.first().focus();
  await inputs.first().evaluate(input => {
    input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    (input as HTMLInputElement).value = '2２６１１２７';
    input.dispatchEvent(new InputEvent('input', { bubbles: true, data: '２６１１２７', inputType: 'insertCompositionText', isComposing: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', isComposing: true, bubbles: true }));
  });
  await expect(inputs.first()).toBeFocused();
  await inputs.first().evaluate(input => {
    input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '２６１１２７' }));
  });
  for (const [index, digit] of [...'261127'].entries()) await expect(inputs.nth(index)).toHaveValue(digit);
  await expect(inputs.last()).toBeFocused();
});

test('PIN 6칸은 모바일 숫자 키패드·자동 이동·백스페이스·붙여넣기를 지원한다', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const api = await fakeApi(page, { session: false });
  await page.goto('/login');
  const inputs = page.getByRole('group', { name: 'PIN 번호', exact: true }).getByRole('textbox');
  await expect(inputs).toHaveCount(6);
  for (const input of await inputs.all()) await expect(input).toHaveAttribute('inputmode', 'numeric');
  const submit = page.getByRole('button', { name: '로그인', exact: true });
  await expect(submit).toBeDisabled();
  await inputs.first().focus();
  await page.keyboard.type('26');
  await expect(inputs.nth(2)).toBeFocused();
  await page.keyboard.press('Backspace');
  await expect(inputs.nth(1)).toBeFocused();
  await expect(inputs.nth(1)).toHaveValue('');
  await page.keyboard.type('61128');
  await expect(submit).toBeEnabled();
  await expect(inputs.last()).toBeFocused();
  await page.keyboard.press('Backspace');
  await expect(submit).toBeDisabled();
  await inputs.first().evaluate(input => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text', '261128');
    input.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  });
  for (const [index, digit] of [...'261128'].entries()) await expect(inputs.nth(index)).toHaveValue(digit);
  await expect(inputs.last()).toBeFocused();
  await expect(submit).toBeEnabled();
  expect(api.requests('POST /api/auth/session')).toHaveLength(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('UAT-AUTH-03 틀린 PIN 반복: 실패 안내, 429는 Retry-After 동안 막고 보호 데이터는 보이지 않는다', async ({ page }) => {
  // 실제 PC의 벽시계 역행 대신 시험용 시계로 Retry-After 경과를 재현한다.
  await page.clock.install({ time: new Date('2026-11-28T00:00:00.000Z') });
  const api = await fakeApi(page, { session: false });
  let tries = 0;
  api.on('POST /api/auth/session', (route) => {
    tries += 1;
    return tries <= 2 ? json(route, 401, errorBody('LOGIN_FAILED')) : json(route, 429, errorBody('RATE_LIMITED'), { 'Retry-After': '3' });
  });
  await page.goto('/dashboard');

  const submit = page.getByRole('button', { name: /로그인|다시 시도/ });
  for (let i = 0; i < 2; i++) {
    await fillPin(page, '000000');
    await submit.click();
    await expect(page.getByRole('alert')).toContainText('로그인하지 못했습니다. PIN 번호를 확인한 뒤 다시 입력하세요.');
    await expect(page.getByRole('alert')).not.toContainText(/LOGIN_FAILED|RATE_LIMITED/);
  }
  await fillPin(page, '000000');
  await submit.click();
  await expect(page.getByRole('alert')).toContainText('로그인 시도가 너무 많습니다');
  await expect(page.getByRole('alert')).not.toContainText(/LOGIN_FAILED|RATE_LIMITED/);
  await expect(page.getByRole('alert')).not.toContainText(/unlock|잠금 해제|관리 명령/);
  await expect(page.getByRole('button', { name: /초 뒤 다시 시도/ })).toBeDisabled();
  await page.clock.runFor(3_250);
  await expect(page.getByRole('button', { name: '로그인', exact: true })).toBeEnabled({ timeout: 6_000 });
  await expect(page.getByRole('textbox', { name: 'PIN 1번째 숫자', exact: true })).toBeFocused();
  expect(tries).toBe(3);
  await expect(page.getByRole('navigation', { name: '주 메뉴' })).toHaveCount(0);
  expect(api.calls().filter((c) => c.startsWith('GET /api/project') || c.startsWith('GET /api/runner'))).toEqual([]);
});
