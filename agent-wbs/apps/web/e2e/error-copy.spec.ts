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
import { expectNoErrorCodes, screenText } from './support/no-error-codes.ts';
import { fillPin } from './support/pin.ts';
import { RUNNER_FULL, settingsApi } from './support/settings-fixtures.ts';
import { GITHUB_OK, REPO_OK } from './support/project-fixtures.ts';
import { mountTasks, newStore } from './support/task-api.ts';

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

/* ---------------- Codex 리뷰(error-copy) 재현 1~5를 고정한다 ---------------- */

test('리뷰 1: 입력 칸 오류에 섞인 코드·상태 숫자는 화면에 나오지 않고 규칙별 안내로 바뀐다', async ({ page }) => {
  const api = await fakeApi(page);
  api.on('GET /api/tasks/TASK-0001', (route) => json(route, 200, { taskKey: 'TASK-0001', title: '원래 제목', updatedAt: '2026-11-26T01:00:00.000000Z' }));
  api.on('PATCH /api/tasks/TASK-0001', (route) => json(route, 400, errorBody('VALIDATION_FAILED', {
    message: 'VALIDATION_FAILED (400)', errors: [{ path: 'title', rule: 'required', message: 'VALIDATION_FAILED (400): 제목을 입력하세요.' }],
  })));
  await page.goto('/_states');
  await page.getByRole('button', { name: '편집' }).click();
  await page.getByLabel('제목').fill(' ');
  await page.getByRole('button', { name: '저장', exact: true }).click();
  const bar = page.locator('.errbar');
  await expect(bar.getByRole('list', { name: '고칠 항목' })).toContainText('제목 — 제목을 입력하세요.');
  await expect(page.locator('#sb-title-err')).toHaveText('제목을 입력하세요.');
  await expectNoErrorCodes(page, '입력 칸 오류');
});

test('리뷰 1: 받는 사람 추가 거부 사유는 입력 칸 아래에도 코드 없이 표 문구로 보인다', async ({ page }) => {
  const api = await fakeApi(page);
  settingsApi(api);
  api.on('GET /api/settings/mail/recipients', (r) => json(r, 200, { items: [] }));
  api.on('GET /api/settings/mail/smtp', (r) => json(r, 200, { host: 'smtp.test', port: 587, sec: 'starttls', from: 'wbs@example.com', user: '', pwSet: false, updatedAt: null, check: { ok: true, checkedAt: '2026-11-27T00:00:00.000000Z', error: null } }));
  api.on('GET /api/mail/log', (r) => json(r, 200, { items: [], nextCursor: null }));
  api.on('GET /api/reports', (r) => json(r, 200, { items: [], nextCursor: null }));
  await page.goto('/settings/report');
  const rc = page.getByRole('region', { name: '보고서 메일 — 받는 사람' });
  for (const [status, code, message] of [[409, 'INVALID_TRANSITION', 'INVALID_TRANSITION (409)'], [409, 'RECIPIENT_DUPLICATE', 'RECIPIENT_DUPLICATE'], [400, 'VALIDATION_FAILED', 'x']] as const) {
    await test.step(code, async () => {
      api.on('POST /api/settings/mail/recipients', (route) => json(route, status, errorBody(code, {
        message, fix: `${code} (${String(status)})`, ...(code === 'VALIDATION_FAILED' ? { errors: [{ path: 'email', rule: 'format', message: 'VALIDATION_FAILED: email (400)' }] } : {}),
      })));
      await rc.getByLabel('이메일 주소').fill('qa@example.com');
      await rc.getByRole('button', { name: '일간 (매일 07:00)' }).click();
      await rc.getByRole('button', { name: '받는 사람 추가' }).click();
      await expect(rc.getByRole('alert')).toHaveText(code === 'RECIPIENT_DUPLICATE' ? '이미 등록된 주소입니다. 다른 주소를 입력하세요.'
        : code === 'VALIDATION_FAILED' ? '이메일 형식이 올바르지 않습니다 — 예: name@example.com'
          : '지금 상태에서는 이 작업을 할 수 없습니다. 화면을 새로 불러와 최신 상태를 확인한 뒤 다시 하세요.');
      await expectNoErrorCodes(page, `받는 사람 추가 ${code}`);
      await rc.getByRole('button', { name: '일간 (매일 07:00)' }).click();
    });
  }
});

test('리뷰 2: 저장소 접근 확인 실패에 GitHub 응답 원문(404 Not Found)이 나오지 않는다', async ({ page }) => {
  const api = await fakeApi(page, { project: NO_PROJECT });
  api.on('GET /api/settings/github', (route) => json(route, 200, GITHUB_OK));
  api.on('GET /api/system/resets', (route) => json(route, 200, { items: [] }));
  await page.goto('/project');
  await page.getByRole('button', { name: '예시 값 채우기' }).click();
  api.on('POST /api/project/repo-checks', (route) => json(route, 202, { id: 'rc-1' }));
  api.on('GET /api/project/repo-checks/rc-1', (route) => json(route, 200, { ...REPO_OK, status: 'failed', private: null, commit: null, structure: null, error: 'GET 저장소: 404 Not Found' }));
  await page.getByRole('button', { name: '저장소 접근 확인' }).click();
  await expect(page.getByTestId('check-line')).toHaveText('실패 저장소에 접근하지 못했습니다. 주소와 GitHub 연결 권한을 확인한 뒤 다시 확인하세요.');
  await page.getByRole('button', { name: '등록 · 초기 분석 시작' }).click();
  await expect(page.getByText('저장소 확인에 실패했습니다 — 저장소에 접근하지 못했습니다.')).toBeVisible();
  await expectNoErrorCodes(page, '저장소 확인');
});

test('리뷰 3: Evidence 원본 링크가 실패해도 앱에 남아 오류 막대로 알린다(오류 JSON 화면 없음)', async ({ page }) => {
  const api = await fakeApi(page);
  mountTasks(api, newStore());
  let asked = 0;
  await page.route('**/api/evidence/*/content', (route) => { asked++; return json(route, 404, errorBody('NOT_FOUND', { message: 'NOT_FOUND evidence' })); });
  await page.goto('/wbs/TASK-0007?tab=verif');
  const link = page.locator('a[href*="/api/evidence/"]').first();
  await expect(link).toBeVisible();
  await link.click();
  await expect(page.locator('.errbar')).toContainText('파일을 받지 못했습니다 — 대상을 찾을 수 없음');
  await expect(page).toHaveURL(/\/wbs\/TASK-0007/);
  expect(asked).toBe(1);
  await expect(page.getByRole('heading', { level: 2 }).first()).toBeVisible();
  await expect(page.locator('body')).not.toContainText('"error"');
  await expectNoErrorCodes(page, 'Evidence 내려받기');
});

test('리뷰 4: 밑줄 없는 코드 낱말(INTERNAL·TIMEOUT)도 오류 막대에 나오지 않는다', async ({ page }) => {
  const api = await fakeApi(page);
  api.on('GET /api/tasks/TASK-0001', (route) => json(route, 200, { taskKey: 'TASK-0001', title: '원래 제목', updatedAt: '2026-11-26T01:00:00.000000Z' }));
  api.on('PATCH /api/tasks/TASK-0001', (route) => json(route, 409, errorBody('INVALID_TRANSITION', { message: 'INTERNAL', fix: 'TIMEOUT' })));
  await page.goto('/_states');
  await page.getByRole('button', { name: '편집' }).click();
  await page.getByLabel('제목').fill('새 제목');
  await page.getByRole('button', { name: '저장', exact: true }).click();
  await expect(page.locator('.errbar')).toContainText('지금 상태에서는 이 작업을 할 수 없습니다.');
  await expectNoErrorCodes(page, '밑줄 없는 코드');
});

/* ---------------- Codex 재리뷰 2: 패턴 우회 + 관문 밖 원문 — 구조로 막았는지 고정한다 ---------------- */

/** 재리뷰 2의 우회 입력 그대로 + 임의 문자열 */
const HOSTILE = [
  '오류 project_not_found', '실패 internal', '실패 Timeout', '오류 ERR2_FAILED', '오류 E2E_FAILED', '오류 2FA_REQUIRED',
  'failed with ENOENT 오류', '실패 HTTP 404.', '실패 HTTP/404', '실패 status:404', 'request failed 한',
];

test('재리뷰 2-1·2-2: 소문자·숫자 코드, 문장부호에 붙은 상태 숫자가 든 서버 문장도 오류 막대·입력 칸에 나오지 않는다', async ({ page }) => {
  const api = await fakeApi(page);
  api.on('GET /api/tasks/TASK-0001', (route) => json(route, 200, { taskKey: 'TASK-0001', title: '원래 제목', updatedAt: '2026-11-26T01:00:00.000000Z' }));
  for (const [i, text] of HOSTILE.entries()) {
    await test.step(text, async () => {
      const status = i % 2 ? 409 : 400;
      api.on('PATCH /api/tasks/TASK-0001', (route) => json(route, status, errorBody(status === 400 ? 'VALIDATION_FAILED' : 'INVALID_TRANSITION', {
        message: text, fix: text, errors: [{ path: 'title', rule: 'required', message: text }], details: { reasons: [text] },
      })));
      await page.goto('/_states');
      await page.getByRole('button', { name: '편집' }).click();
      await page.getByLabel('제목').fill('새 제목');
      await page.getByRole('button', { name: '저장', exact: true }).click();
      await expect(page.locator('.errbar')).toBeVisible();
      expect(await screenText(page)).not.toContain(text);
      await expectNoErrorCodes(page, text);
    });
  }
});

test('재리뷰 2-3 SMTP: 우리 문구 + 「외부 응답 원문」 줄(비밀 가림)로 따로 보이고, 우리 문장에 원문이 섞이지 않는다', async ({ page }) => {
  const api = await fakeApi(page);
  settingsApi(api);
  const raw = 'SMTP 서버 연결 실패 — getaddrinfo ENOTFOUND smtp.invalid password=hunter2';
  api.on('GET /api/settings/mail/smtp', (r) => json(r, 200, { host: 'smtp.invalid', port: 587, sec: 'starttls', from: 'wbs@example.com', user: 'u', pwSet: true, updatedAt: '2026-11-27T00:00:00.000000Z', check: { ok: false, checkedAt: '2026-11-27T00:00:00.000000Z', error: raw } }));
  api.on('GET /api/settings/mail/recipients', (r) => json(r, 200, { items: [] }));
  api.on('GET /api/mail/log', (r) => json(r, 200, { items: [], nextCursor: null }));
  api.on('GET /api/reports', (r) => json(r, 200, { items: [], nextCursor: null }));
  await page.goto('/settings/report');
  const note = page.getByRole('note').filter({ hasText: '메일 서버 연결을 확인하지 못했습니다' });
  await expect(note).toContainText('서버 주소 · 포트 · 보안 방식 · 계정을 확인한 뒤 「연결 확인」을 누르세요.');
  const ext = note.locator('[data-external-raw]');
  await expect(ext).toContainText('외부 응답 원문');
  await expect(ext).toContainText('getaddrinfo ENOTFOUND smtp.invalid');
  await expect(page.locator('body')).not.toContainText('hunter2');
  // 외부 원문 줄을 뺀 화면(우리 문구)에는 원문이 없다
  expect(await screenText(page)).not.toContain('ENOTFOUND');
  await expectNoErrorCodes(page, 'SMTP');
});

test('일반화: 서버가 어떤 문자열을 보내도(오류 본문 모든 칸) 화면 글자에 그 문자열이 나오지 않는다', async ({ page }) => {
  const SENTINEL = 'zq7-sentinel 서버문장 Xx_Yy9';
  const hostile = (code: string) => ({ error: { code, message: SENTINEL, fix: SENTINEL, action: SENTINEL, requestId: SENTINEL,
    errors: [{ path: 'email', rule: 'format', message: SENTINEL }, { path: 'title', rule: SENTINEL, message: SENTINEL }],
    details: { reasons: [SENTINEL], pending: [SENTINEL], path: [SENTINEL], resource: SENTINEL } } });
  const api = await fakeApi(page);
  settingsApi(api);
  api.on('GET /api/settings/mail/smtp', (r) => json(r, 200, { host: 'smtp.test', port: 587, sec: 'starttls', from: 'wbs@example.com', user: '', pwSet: false, updatedAt: null, check: { ok: true, checkedAt: '2026-11-27T00:00:00.000000Z', error: null } }));
  api.on('GET /api/settings/mail/recipients', (r) => json(r, 200, { items: [] }));
  api.on('GET /api/mail/log', (r) => json(r, 200, { items: [], nextCursor: null }));
  api.on('GET /api/reports', (r) => json(r, 200, { items: [], nextCursor: null }));
  const screens: [string, () => Promise<void>][] = [
    ['설정 카드', async () => { api.on('GET /api/schedule', (r) => json(r, 409, hostile('INVALID_TRANSITION'))); await page.goto('/settings/runner'); await expect(page.locator('.set-err').first()).toBeVisible(); }],
    ['메뉴 오류 카드', async () => { api.on('GET /api/dashboard', (r) => json(r, 400, hostile('VALIDATION_FAILED'))); await page.goto('/dashboard'); await expect(page.locator('.load-err')).toBeVisible(); }],
    ['받는 사람 추가', async () => {
      api.on('POST /api/settings/mail/recipients', (r) => json(r, 400, hostile('VALIDATION_FAILED')));
      await page.goto('/settings/report');
      const rc = page.getByRole('region', { name: '보고서 메일 — 받는 사람' });
      await rc.getByLabel('이메일 주소').fill('qa@example.com');
      await rc.getByRole('button', { name: '일간 (매일 07:00)' }).click();
      await rc.getByRole('button', { name: '받는 사람 추가' }).click();
      await expect(rc.getByRole('alert')).toBeVisible();
    }],
    ['저장 오류 막대', async () => {
      api.on('GET /api/tasks/TASK-0001', (route) => json(route, 200, { taskKey: 'TASK-0001', title: '원래 제목', updatedAt: '2026-11-26T01:00:00.000000Z' }));
      api.on('PATCH /api/tasks/TASK-0001', (r) => json(r, 409, hostile('DECISIONS_PENDING')));
      await page.goto('/_states');
      await page.getByRole('button', { name: '편집' }).click();
      await page.getByLabel('제목').fill('새 제목');
      await page.getByRole('button', { name: '저장', exact: true }).click();
      await expect(page.locator('.errbar')).toBeVisible();
    }],
  ];
  for (const [name, run] of screens) {
    await test.step(name, async () => {
      await run();
      await expect(page.locator('body')).not.toContainText('zq7-sentinel');
      await expect(page.locator('body')).not.toContainText('Xx_Yy9');
    });
  }
});

/* ---------------- Codex 3차 리뷰 1~5 ---------------- */

const Q7 = 'q7-sentinel 오류 PROJECT_NOT_FOUND HTTP 404';

test('3차 1-A: 필드 path에 든 서버 문자열은 오류 막대에 나오지 않고 「입력 항목」으로', async ({ page }) => {
  const api = await fakeApi(page);
  api.on('GET /api/tasks/TASK-0001', (route) => json(route, 200, { taskKey: 'TASK-0001', title: '원래 제목', updatedAt: '2026-11-26T01:00:00.000000Z' }));
  api.on('PATCH /api/tasks/TASK-0001', (route) => json(route, 400, errorBody('VALIDATION_FAILED', { message: Q7, fix: Q7, errors: [{ path: Q7, rule: 'required', message: Q7 }, { path: 'title', rule: 'required', message: Q7 }] })));
  await page.goto('/_states');
  await page.getByRole('button', { name: '편집' }).click();
  await page.getByLabel('제목').fill('새 제목');
  await page.getByRole('button', { name: '저장', exact: true }).click();
  const list = page.locator('.errbar').getByRole('list', { name: '고칠 항목' });
  await expect(list).toContainText('입력 항목 — 값을 입력하세요.');
  await expect(list).toContainText('제목 — 제목을 입력하세요.');
  await expect(page.locator('body')).not.toContainText('q7-sentinel');
  await expectNoErrorCodes(page, '필드 path');
});

test('3차 1-B: 순환 경로의 서버 문자열은 「저장 차단」에 나오지 않고 Task 키만 잇는다', async ({ page }) => {
  const api = await fakeApi(page);
  mountTasks(api, newStore());
  await page.goto('/wbs/TASK-0010?tab=deps');
  await expect(page.getByRole('heading', { level: 2 })).toBeVisible();
  api.on('POST /api/tasks/TASK-0010/dependencies', (route) => json(route, 409, errorBody('DEPENDENCY_CYCLE', { message: Q7, fix: Q7, details: { path: ['TASK-0010', Q7, 'TASK-0011'] } })));
  await page.getByRole('button', { name: '+ 선행 Task 추가' }).click();
  await page.getByRole('searchbox', { name: '선행 Task 검색' }).fill('TASK-0011');
  await page.getByRole('listitem').filter({ hasText: 'TASK-0011' }).click();
  const block = page.locator('.addbox').getByRole('alert');
  await expect(block).toContainText('TASK-0010 → TASK-0011');
  await expect(page.locator('body')).not.toContainText('q7-sentinel');
  await expectNoErrorCodes(page, '순환 경로');
});

test('3차 2: 실제 Runner 준비 점검 문장(spawn … ENOENT)은 표 문구로, 원문은 화면에 없다', async ({ page }) => {
  const api = await fakeApi(page);
  settingsApi(api, {
    ...RUNNER_FULL,
    readiness: { at: '2026-11-03T10:58:00.000Z', items: [
      { key: 'claude', status: 'fail', detail: 'Claude Code CLI 실행 불가: spawn /tmp/error-copy-review-missing-tool ENOENT', fix: 'Claude Code CLI를 설치하세요.' },
      { key: 'pg', status: 'warn', detail: 'pg_isready를 실행하지 못함: spawn pg_isready ENOENT', fix: 'postgresql-client를 설치하세요.' },
      { key: 'git', status: 'ok', detail: 'git 2.47.0', fix: null },
      // agent-runner app.ts withRejectionWarnings()가 만드는 모양 그대로(Codex 4차): 서버가 Runner 보고를 거부·보류함
      { key: 'reports', status: 'warn', detail: '보고 거부 1건: 원문 1건, 요약 0건, 고정 0건.\nwarning: 거부 기록 3건을 요약했습니다.', fix: 'Runner의 거부 기록을 확인하고 원인을 해결하세요.' },
    ] },
  } as typeof RUNNER_FULL);
  await page.goto('/settings/runner');
  const table = page.getByRole('region', { name: 'Runner 준비 상태', exact: true });
  await expect(table).toContainText('Claude Code CLI를 실행하지 못했거나 로그인되어 있지 않습니다.');
  await expect(table).toContainText('PostgreSQL 연결을 점검하지 못했습니다.');
  await expect(table).toContainText('git 2.47.0');
  await expect(table).toContainText('Runner 보고 중 서버가 거부하거나 보류한 것이 있습니다.');
  await expect(table).toContainText('Runner의 보고 보류·거부 기록을 확인하고 원인을 해결하세요.');
  await expect(table).not.toContainText('저장 폴더');
  await expect(page.locator('body')).not.toContainText('ENOENT');
  await expectNoErrorCodes(page, '준비 점검');
});

test('3차 3: 외부 응답 원문 줄은 컴포넌트 안에서 비밀을 가린다(JSON·인용·CLI 인자·Cookie·토큰)', async ({ page }) => {
  const api = await fakeApi(page);
  settingsApi(api);
  const raw = 'SMTP 연결 실패 {"password":"review-secret"} --password review-cli-secret Cookie: session=review-cookie-secret';
  api.on('GET /api/settings/mail/smtp', (r) => json(r, 200, { host: 'smtp.invalid', port: 587, sec: 'starttls', from: 'wbs@example.com', user: 'u', pwSet: true, updatedAt: '2026-11-27T00:00:00.000000Z', check: { ok: false, checkedAt: '2026-11-27T00:00:00.000000Z', error: raw } }));
  api.on('GET /api/settings/mail/recipients', (r) => json(r, 200, { items: [] }));
  api.on('GET /api/mail/log', (r) => json(r, 200, { items: [], nextCursor: null }));
  api.on('GET /api/reports', (r) => json(r, 200, { items: [], nextCursor: null }));
  await page.goto('/settings/report');
  await expect(page.locator('[data-external-raw]').first()).toContainText('SMTP 연결 실패');
  for (const secret of ['review-secret', 'review-cli-secret', 'review-cookie-secret']) await expect(page.locator('body')).not.toContainText(secret);
});

test('3차 4: 모르는 규칙 이름(__proto__·constructor)이 와도 앱 오류 화면이 아니라 일반 안내', async ({ page }) => {
  const api = await fakeApi(page);
  api.on('GET /api/tasks/TASK-0001', (route) => json(route, 200, { taskKey: 'TASK-0001', title: '원래 제목', updatedAt: '2026-11-26T01:00:00.000000Z' }));
  api.on('PATCH /api/tasks/TASK-0001', (route) => json(route, 400, errorBody('VALIDATION_FAILED', { errors: [{ path: 'title', rule: '__proto__', message: 'x' }, { path: '__proto__', rule: 'constructor', message: 'x' }] })));
  await page.goto('/_states');
  await page.getByRole('button', { name: '편집' }).click();
  await page.getByLabel('제목').fill('새 제목');
  await page.getByRole('button', { name: '저장', exact: true }).click();
  const list = page.locator('.errbar').getByRole('list', { name: '고칠 항목' });
  await expect(list).toContainText('제목 — 이 항목을 확인하세요.');
  await expect(list).toContainText('입력 항목 — 이 항목을 확인하세요.');
  await expect(page.getByText('Unexpected Application Error')).toHaveCount(0);
});

test('3차 5: 검사기는 외부 원문 DOM만 빼고, 같은 코드가 우리 문구에 있으면 잡는다', async ({ page }) => {
  await page.setContent('<body><div id="ours">PROJECT_NOT_FOUND 실패 HTTP 404.</div><span data-external-raw>PROJECT_NOT_FOUND 실패 HTTP 404.</span></body>');
  const text = await screenText(page);
  expect(text).toContain('PROJECT_NOT_FOUND');
  expect(text.match(/PROJECT_NOT_FOUND/g)?.length).toBe(1);
  await page.setContent('<body><div>정상 안내</div><span data-external-raw>PROJECT_NOT_FOUND</span></body>');
  expect(await screenText(page)).not.toContain('PROJECT_NOT_FOUND');
  // 외부 원문 요소는 검사 뒤 다시 보인다
  await expect(page.locator('[data-external-raw]')).toBeVisible();
});
