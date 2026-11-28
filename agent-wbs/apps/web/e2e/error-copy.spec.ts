/**
 * 화면에 오류 코드값이 나오지 않는다(owner 2026-11-28: 「404 PROJECT_NOT_FOUND 같은 코드값을 그대로 보여주지 않도록」).
 * 가짜 API로 대표 오류 코드를 여러 개 주입하고, 오류를 그리는 공통 자리마다 화면 글자에
 * 코드 모양(/[A-Z]{3,}_[A-Z_]+/)·HTTP 상태 숫자(404 등)가 없는지 본다. 대신 「무엇이 안 됐는지 + 할 일」 문구가 보인다.
 *
 * 자리: 카드 안 조회 실패(설정 QueryGate) · 메뉴 불러오기 실패 카드(LoadError) · 저장 오류 막대(ErrorBar) · 충돌 창 · 로그인.
 * 코드는 개발자 콘솔에만 남는다(reportError) — 마지막 시험이 확인한다.
 */
import { expect, test } from '@playwright/test';
import type { ErrorCode } from '../src/shared/api/contract.ts';
import { errorBody, fakeApi, json, NO_PROJECT } from './support/fake-api.ts';
import { expectNoErrorCodes } from './support/no-error-codes.ts';
import { fillPin } from './support/pin.ts';
import { settingsApi } from './support/settings-fixtures.ts';

/** 대표 코드: 갈래(400·401·403·404·409·429·500·503)마다 하나 이상 + 표에 없는 새 코드 */
const CASES: { status: number; code: ErrorCode }[] = [
  { status: 404, code: 'PROJECT_NOT_FOUND' },
  { status: 404, code: 'NOT_FOUND' },
  { status: 409, code: 'CLAIM_REJECTED' },
  { status: 409, code: 'INVALID_TRANSITION' },
  { status: 400, code: 'VALIDATION_FAILED' },
  { status: 403, code: 'FORBIDDEN_PRINCIPAL' },
  { status: 429, code: 'RATE_LIMITED' },
  { status: 500, code: 'INTERNAL' },
  { status: 503, code: 'UNAVAILABLE' },
  { status: 409, code: 'BRAND_NEW_RULE' as ErrorCode },
];
/** 서버 문장에 코드·상태 숫자가 섞여 와도 화면에 옮기지 않는다 */
const dirty = (code: string, status: number) => errorBody(code as ErrorCode, { message: `${code}: failed (${String(status)})`, fix: `retry ${code}` });

test('설정 카드 조회 실패: 가용 용량 카드에 코드 대신 할 일을 보인다(owner 화면 캡처)', async ({ page }) => {
  const api = await fakeApi(page);
  settingsApi(api);
  api.on('GET /api/project', (route) => json(route, 200, NO_PROJECT));
  for (const { status, code } of CASES) {
    await test.step(code, async () => {
      api.on('GET /api/schedule', (route) => json(route, status, dirty(code, status)));
      await page.goto('/settings/runner');
      const card = page.getByRole('region', { name: '가용 용량 — 관측값' });
      await expect(card.getByRole('alert')).toContainText('가용 용량을 불러오지 못했습니다');
      await expect(card.getByRole('alert')).not.toContainText('을(를)');
      await expectNoErrorCodes(page, `가용 용량 ${code}`);
    });
  }
  api.on('GET /api/schedule', (route) => json(route, 404, errorBody('PROJECT_NOT_FOUND', { message: '프로젝트를 찾을 수 없습니다.' })));
  await page.goto('/settings/runner');
  await expect(page.getByRole('region', { name: '가용 용량 — 관측값' }).getByRole('alert'))
    .toContainText('가용 용량을 불러오지 못했습니다 — 아직 등록된 프로젝트가 없습니다. 프로젝트 메뉴에서 먼저 프로젝트를 등록하세요.');
});

test('메뉴 불러오기 실패 카드: 코드 없이 원인과 할 일', async ({ page }) => {
  const api = await fakeApi(page);
  for (const { status, code } of CASES) {
    await test.step(code, async () => {
      api.on('GET /api/project', (route) => json(route, status, dirty(code, status)));
      await page.goto('/wbs');
      await expect(page.getByRole('region', { name: 'WBS 화면을 불러오지 못했습니다' })).toBeVisible();
      await expectNoErrorCodes(page, `WBS ${code}`);
    });
  }
  api.on('GET /api/project', (route) => route.abort('connectionrefused'));
  await page.goto('/wbs');
  await expect(page.getByRole('region', { name: 'WBS 화면을 불러오지 못했습니다' })).toContainText('Agent WBS 서버에 연결할 수 없습니다.');
  await expectNoErrorCodes(page, 'WBS 연결 실패');
});

test('저장 오류 막대·충돌 창: 코드 없이 원인과 할 일', async ({ page }) => {
  const api = await fakeApi(page);
  api.on('GET /api/tasks/TASK-0001', (route) => json(route, 200, { taskKey: 'TASK-0001', title: '원래 제목', updatedAt: '2026-11-26T01:00:00.000000Z' }));
  // 500·503은 「이전 요청 결과 모름」 상태를 남겨 다음 저장을 막는다. 그래서 코드마다 화면을 새로 연다.
  const open = async () => { await page.goto('/_states'); await page.getByRole('button', { name: '편집' }).click(); };
  for (const { status, code } of [...CASES, { status: 409, code: 'VERSION_CONFLICT' as ErrorCode }]) {
    await test.step(code, async () => {
      api.on('PATCH /api/tasks/TASK-0001', (route) => json(route, status, dirty(code, status)));
      await open();
      await page.getByLabel('제목').fill('새 제목');
      await page.getByRole('button', { name: '저장', exact: true }).click();
      await expect(code === 'VERSION_CONFLICT' ? page.getByRole('alertdialog') : page.locator('.errbar')).toBeVisible();
      await expectNoErrorCodes(page, `저장 ${code}`);
    });
  }
  await open();
  api.on('PATCH /api/tasks/TASK-0001', (route) => route.abort('connectionrefused'));
  await page.getByRole('button', { name: '저장', exact: true }).click();
  await expect(page.locator('.errbar')).toContainText('저장하지 못했습니다 — 서버에 연결할 수 없음');
  await expectNoErrorCodes(page, '저장 연결 실패');
});

test('로그인 실패·횟수 제한: 코드 없이 안내', async ({ page }) => {
  const api = await fakeApi(page, { session: false });
  for (const { status, code } of [{ status: 401, code: 'LOGIN_FAILED' }, { status: 429, code: 'RATE_LIMITED' }, { status: 500, code: 'INTERNAL' }] as const) {
    await test.step(code, async () => {
      api.on('POST /api/auth/session', (route) => json(route, status, dirty(code, status), code === 'RATE_LIMITED' ? { 'retry-after': '1' } : {}));
      await page.goto('/login');
      await fillPin(page, '261127');
      await page.getByRole('button', { name: '로그인', exact: true }).click();
      await expect(page.getByRole('alert').first()).toBeVisible();
      await expectNoErrorCodes(page, `로그인 ${code}`);
    });
  }
});

test('코드는 개발자 콘솔에만 남는다', async ({ page }) => {
  const logged: unknown[] = [];
  page.on('console', (m) => {
    if (m.type() === 'warning' && m.text().includes('가용 용량 불러오기 실패')) void m.args()[1]?.jsonValue().then((v) => logged.push(v));
  });
  const api = await fakeApi(page);
  settingsApi(api);
  api.on('GET /api/schedule', (route) => json(route, 404, errorBody('PROJECT_NOT_FOUND')));
  await page.goto('/settings/runner');
  await expect(page.getByRole('region', { name: '가용 용량 — 관측값' }).getByRole('alert')).toBeVisible();
  await expect.poll(() => logged).toContainEqual(expect.objectContaining({ status: 404, code: 'PROJECT_NOT_FOUND', requestId: 'req-e2e' }));
  await expectNoErrorCodes(page, '콘솔 시험 화면');
});
