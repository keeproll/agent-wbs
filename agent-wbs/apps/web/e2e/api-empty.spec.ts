/**
 * 빈 DB 첫 화면(프로젝트 등록 전) — 실제 API(LAN 모드)·전용 DB. `pnpm --filter @awbs/web e2e:api-empty`가 환경을 만든다.
 * 환경 변수가 없으면(일반 `W e2e`) 건너뛴다.
 *
 * 왜: 운영 서버에 프로젝트를 아직 등록하지 않은 팀장이 설정 화면을 열자 「가용 용량」 카드가
 * 「(404 PROJECT_NOT_FOUND)」 오류를 보였다. 첫 화면부터 실제 데이터로, 오류 없이 그려져야 한다.
 *
 * 확인하는 것(메뉴 12개 + 설정 6탭):
 * - 화면에 오류 카드·오류 막대·오류 안내가 하나도 없다.
 * - 화면이 보낸 API 요청이 4xx·5xx로 끝나지 않는다(로그인 전 세션 확인 401만 예외).
 * - 화면 글자에 내부 오류 코드(예: PROJECT_NOT_FOUND)·HTTP 상태 숫자가 없다.
 */
import { expect, test, type Page } from '@playwright/test';
import { fillPin, todayPin } from './support/pin.ts';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expectNoErrorCodes } from './support/no-error-codes.ts';
import { compareRegion, hasBaseline, visualOut } from './support/visual.ts';

const apiAvailable = !!process.env.AWBS_E2E_API;
test.skip(!apiAvailable, '실제 API 환경이 없다. pnpm --filter @awbs/web e2e:api-empty로 실행한다.');

const PATHS = [
  '/project',
  '/settings/runner', '/settings/agent', '/settings/plan', '/settings/report', '/settings/notify', '/settings/system',
  '/dashboard', '/wbs', '/design', '/planning', '/exec', '/verify', '/ci', '/change', '/history', '/report',
];

/** 오류를 그리는 공통 모양: 불러오기 실패 카드·오류 막대·위험 안내·카드 안 오류 */
const ERROR_UI = '.load-err, .errbar, .banner.danger, [role="alert"]';

async function login(page: Page, path: string) {
  await page.goto(path);
  await expect(page).toHaveURL(`/login?next=${encodeURIComponent(path)}`);
  await fillPin(page, todayPin());
  await page.getByRole('button', { name: '로그인' }).click();
  await expect(page).toHaveURL(path);
}

test('빈 DB 첫 화면: 메뉴·설정 탭 어디에도 오류가 없다', async ({ page }) => {
  test.setTimeout(120_000);
  const failed: string[] = [];
  let loggedIn = false;
  page.on('response', (r) => {
    const url = new URL(r.url());
    if (!url.pathname.startsWith('/api/') || r.status() < 400) return;
    // 로그인 전 세션 확인은 401이 정상이다.
    if (!loggedIn && r.status() === 401) return;
    failed.push(`${r.request().method()} ${url.pathname} ${String(r.status())} (${page.url()})`);
  });
  await login(page, PATHS[0] ?? '/project');
  loggedIn = true;

  for (const path of PATHS) {
    await test.step(path, async () => {
      await page.goto(path);
      await expect(page.locator('h1').first()).toBeVisible();
      await page.waitForLoadState('networkidle');
      await expect(page.locator('.skp, .area-loading, [aria-busy="true"]')).toHaveCount(0);
      const errors = await page.locator(ERROR_UI).allInnerTexts();
      expect.soft(errors, `${path} 오류 표시`).toEqual([]);
      await expectNoErrorCodes(page, path);
    });
  }
  expect(failed, '실패한 API 요청').toEqual([]);
});

/**
 * 시각 비교: 빈 DB의 「가용 용량 — 관측값」 카드가 원본(UI-12-01C, P L2289–2323)과 같은 모양(가동률·근거·7일 막대·중단 구간 표)으로
 * 그려지는지 본다. 값(가동률·기록)은 실제 빈 DB 값이라 원본 Mock과 달라 비율은 기록만 하고, 카드 폭·구성 요소는 검사한다.
 * 결과(원본 | 구현 | 차이)는 임시 폴더(visualOut)에 남는다.
 */
test.describe('시각 비교', () => {
  test.skip(!hasBaseline(), '원본 스크린샷 폴더가 없다(~/.cache/agent-wbs-baseline).');
  test.use({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });

  test('빈 DB 가용 용량 카드 ↔ 원본 UI-12-01C', async ({ page }) => {
    await login(page, '/settings/runner');
    const card = page.getByRole('region', { name: '가용 용량 — 관측값' });
    await card.scrollIntoViewIfNeeded();
    await page.waitForLoadState('networkidle');
    await page.evaluate(() => document.fonts.ready);
    await page.mouse.move(1900, 1070);
    await expect(card.getByRole('alert')).toHaveCount(0);
    await expect(card.locator('.kv').first()).toContainText('관측 가동률');
    await expect(card.locator('.kv').first()).toContainText('기록 부족 — 정책 가정값 60% 사용');
    await expect(card.locator('.cday')).toHaveCount(7);
    await expect(card.getByRole('region', { name: '최근 중단 구간 표' })).toBeVisible();
    const box = await card.boundingBox();
    if (!box) throw new Error('카드 위치 없음');
    expect(Math.abs(box.width - 1692), `카드 폭 ${String(box.width)}`).toBeLessThanOrEqual(2);
    const png = await page.screenshot({ animations: 'disabled', caret: 'hide' });
    const out = visualOut('AWBS_EMPTY_VISUAL_OUT', 'error-copy-empty');
    const r = compareRegion('UI-12-01C-empty-capacity', 'desktop/UI-12-01C.png', { x: 0, y: 0, width: 1692, height: 537 }, png,
      { x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width), height: Math.round(box.height) }, out);
    writeFileSync(join(out, 'summary.md'), `| 영역 | 크기 | 차이 픽셀 | 비율 | 차이 원인 |\n|---|---|---:|---:|---|\n| ${r.name} | ${r.size} | ${String(r.diffPixels)} | ${(r.ratio * 100).toFixed(2)}% | 값 차이만: 원본 Mock(가동률 100%·707시간·중단 5건·Mock 버튼) ↔ 빈 DB 실제 값(기록 부족·가정값·중단 없음). 카드 머리·배치·막대·표 열은 같음 |\n`);
    console.log(`[시각 비교] ${r.file} ${(r.ratio * 100).toFixed(2)}%`);
  });
});
