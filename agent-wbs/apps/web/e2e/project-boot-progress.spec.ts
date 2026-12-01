/**
 * 초기 분석 진행 표시(2026-11-30 owner 요청) — 실행 중 · 한도 대기 · Runner 끊김 · 실패 4상태.
 * 운영 재분석 멈춤(유료 호출 19/19 도달, 「다시 시도」 job이 queued로 계속 대기, 화면 변화 없음)을 화면에서 구분할 수 있는지 본다.
 * 화면 캡처: AWBS_PROGRESS_SHOTS=<폴더>를 주면 상태마다 PNG를 남긴다(보고서용). 비교 기준은 없다.
 */
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { fakeApi, json, RUNNER } from './support/fake-api.ts';
import { bootProject, steps, T0, type Progress } from './support/project-fixtures.ts';

test.use({ viewport: { width: 1440, height: 900 } });
const CODE = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/;
const NOW = new Date('2026-11-05T20:00:00+09:00'); // = T0
const ago = (seconds: number) => new Date(NOW.getTime() - seconds * 1000).toISOString();
const step = (page: Page, key: string) => page.locator(`[data-step="${key}"]`);
const wait = (over: Partial<NonNullable<Progress['wait']>>) => ({ reason: 'pending', paidUsed: null, paidLimit: null, lastHeartbeatAt: null, retryAt: null, busyJobs: 0, github: null, leaseUntil: null, usage: [], ...over }) as NonNullable<Progress['wait']>;

async function shot(page: Page, name: string) {
  const dir = process.env.AWBS_PROGRESS_SHOTS;
  if (dir) await page.screenshot({ path: join(dir, `${name}.png`), animations: 'disabled', caret: 'hide' });
}
async function open(page: Page, project: ReturnType<typeof bootProject>, online = true) {
  await page.clock.install({ time: NOW });
  const api = await fakeApi(page, { project });
  if (!online) api.on('GET /api/runner-state', (route) => json(route, 200, { ...RUNNER, connection: { ...RUNNER.connection, online: false } }));
  await page.goto('/project');
  await expect(page.getByRole('heading', { name: /초기 분석/, level: 1 })).toBeVisible();
  return api;
}

test('실행 중: 지금 단계 카드에 스피너 · 경과 시간 · 몇 번째 유료 호출인지, 5초마다 다시 읽는다', async ({ page }) => {
  const api = await open(page, bootProject({
    runNo: 2, steps: steps('draft'),
    logs: [{ at: ago(900), text: '교차 검토 · 이견 조정 완료' }, { at: ago(754), text: 'WBS 초안 작성 시작' }],
    progress: { state: 'running', at: T0, step: { key: 'draft', startedAt: ago(754) }, runnerJob: { state: 'started', since: ago(800) },
      calls: { count: 5, current: { n: 5, agent: 'Claude', at: ago(30) } } },
  }));
  const live = page.getByTestId('boot-live');
  await expect(step(page, 'draft').getByTestId('boot-live')).toBeVisible();
  await expect(live.locator('.bspin')).toHaveCount(1);
  await expect(live).toContainText('Runner가 Claude를 실행 중입니다 (이번 분석의 5번째 유료 호출)');
  // 시계는 설치 시각부터 실제로 흐른다. 부하에 따라 몇 초 늦게 읽을 수 있어 「12분 34초 이상」으로 본다.
  const seconds = async () => {
    const m = /시작 뒤 (\d+)분 (\d+)초/.exec(await live.innerText());
    return m ? Number(m[1]) * 60 + Number(m[2]) : -1;
  };
  await expect.poll(seconds).toBeGreaterThanOrEqual(754);
  expect(await seconds()).toBeLessThan(754 + 10);
  await expect(page.getByTestId('boot-wait')).toHaveCount(0);
  await shot(page, '1-running');
  const before = api.requests('GET /api/project').length;
  const first = await seconds();
  await page.clock.fastForward(6_000);
  await expect.poll(seconds).toBeGreaterThanOrEqual(first + 5);
  await expect.poll(() => api.requests('GET /api/project').length).toBeGreaterThan(before);
});

test('실행 중 · 유료 호출 한도 없음: 몇 번째 호출과 함께 「한도 없음, 지금까지 n회 사용」을 보이고 코드값은 없다', async ({ page }) => {
  await open(page, bootProject({
    runNo: 1, steps: steps('draft'),
    progress: { state: 'running', at: T0, step: { key: 'draft', startedAt: ago(60) }, runnerJob: { state: 'started', since: ago(90) },
      calls: { count: 3, current: { n: 3, agent: 'Codex', at: ago(30) } }, paid: { used: 48, limit: null, reached: false, unlimited: true } },
  }));
  const live = page.getByTestId('boot-live');
  await expect(live).toContainText('Runner가 Codex를 실행 중입니다 (이번 분석의 3번째 유료 호출 · 유료 호출 한도 없음, 지금까지 48회 사용)');
  await expect(page.getByTestId('boot-wait')).toHaveCount(0);
  const text = await page.locator('main').innerText();
  expect(text).not.toMatch(/unlimited/i);
  expect(text).not.toMatch(CODE);
});

test('한도 대기: 다시 시도 뒤 queued — 한도 n/n회 · 할 일 · 직전 실패를 보이고 스피너는 없다(운영 781af430 재현)', async ({ page }) => {
  await open(page, bootProject({
    runNo: 2, status: 'queued', steps: steps('draft', 'wait'),
    logs: [{ at: ago(330), text: '분석 중단 — PLANNING_STEP_FAILED: 분할 판단 실패: AGENT_CALL_LIMIT: owner가 허용한 유료 호출을 모두 썼습니다.' }, { at: ago(180), text: '팀장 다시 시도 — WBS 초안 작성부터' }],
    progress: { state: 'waiting', at: T0, step: null, runnerJob: { state: 'queued', since: ago(180) },
      wait: wait({ reason: 'paid_limit', paidUsed: 19, paidLimit: 19 }), failure: { kind: 'paid_limit', at: ago(330), current: false },
      paid: { used: 19, limit: 19, reached: true, unlimited: false }, calls: { count: 8, current: null } },
  }));
  const banner = page.getByTestId('boot-wait');
  await expect(banner).toHaveAttribute('data-reason', 'paid_limit');
  await expect(banner).toContainText('유료 AI 호출 한도에 도달해 Runner가 AI 실행을 꺼 두었습니다 (19/19회 사용).');
  await expect(banner).toContainText('관리자(owner)에게 유료 호출 한도를 올려 달라고 요청하세요.');
  await expect(banner).toContainText('기다린 시간 3분 0초');
  await expect(banner).toContainText('직전 실행은 2026-11-05 19:54에 멈췄습니다 — owner가 허용한 유료 AI 호출을 모두 써서 Runner가 AI 실행을 멈췄습니다.');
  await expect(banner.getByRole('link', { name: 'Runner 준비 점검 보기' })).toHaveAttribute('href', '/settings/runner');
  await expect(step(page, 'draft').getByTestId('boot-step-wait')).toContainText('시작 대기 유료 호출 한도 도달');
  await expect(page.locator('.bspin')).toHaveCount(0);
  // Runner 보고 줄: 예전 판의 코드값 줄도 문장으로 보인다.
  for (const text of await page.locator('.rpt-li').allInnerTexts()) expect(text).not.toMatch(CODE);
  await expect(page.locator('.rpt-li').first()).toContainText('팀장 다시 시도 — WBS 초안 작성부터');
  await shot(page, '2-paid-limit');
});

test('사용량 소진 대기(2026-12-01 owner): 실패가 아니라 노란 대기 배너에 Agent별 갱신 예상 시각, 할 일 없음, 코드값 없음', async ({ page }) => {
  await open(page, bootProject({
    runNo: 1, status: 'queued', steps: steps('claude', 'wait'),
    progress: { state: 'waiting', at: T0, step: null, runnerJob: { state: 'queued', since: ago(120) },
      wait: wait({ reason: 'usage', usage: [{ agent: 'Claude', resetAt: '2026-11-05T13:00:00.000Z', recheckAt: null }, { agent: 'Codex', resetAt: null, recheckAt: '2026-11-05T11:30:00.000Z' }] }),
      calls: { count: 2, current: null } },
  }));
  const banner = page.getByTestId('boot-wait');
  await expect(banner).toHaveAttribute('data-reason', 'usage');
  await expect(banner).toContainText('사용량 소진 — Claude 갱신 대기(예상 2026-11-05 22:00)');
  await expect(banner).toContainText('사용량 소진 — Codex 갱신 시각 모름(2026-11-05 20:30에 다시 확인)');
  await expect(banner).toContainText('갱신되면 Runner가 멈춘 단계부터 자동으로 이어 하고');
  await expect(page.getByTestId('boot-fail')).toHaveCount(0);
  await expect(page.locator('.bspin')).toHaveCount(0);
  const text = await page.locator('main').innerText();
  expect(text).not.toMatch(CODE);
  expect(text).not.toMatch(/\busage\b/);
  await shot(page, '6-usage-wait');
});

test('Runner 끊김: 진행 중이던 단계는 「멈춤」, 배너는 하나에 마지막 생존 보고 시각을 보인다', async ({ page }) => {
  await open(page, bootProject({
    steps: steps('codex'),
    progress: { state: 'waiting', at: T0, step: { key: 'codex', startedAt: ago(1500) }, runnerJob: { state: 'leased', since: ago(1500) },
      wait: wait({ reason: 'runner_offline', lastHeartbeatAt: ago(600) }) },
  }), false);
  const banner = page.getByTestId('boot-wait');
  await expect(banner).toHaveAttribute('data-reason', 'runner_offline');
  await expect(page.getByText('Runner 연결이 끊겨 초기 분석이 멈춰 있습니다 — 다시 연결되면 이어서 진행합니다.')).toHaveCount(1);
  await expect(banner).toContainText('마지막 생존 보고 2026-11-05 19:50. Runner PC가 켜져 있는지, Runner가 실행 중인지 확인하세요.');
  await expect(banner).toContainText('기다린 시간 10분 0초');
  await expect(step(page, 'codex').getByTestId('boot-step-wait')).toContainText('멈춤 Runner 연결 끊김');
  await expect(page.getByTestId('boot-live')).toHaveCount(0);
  await shot(page, '3-runner-offline');
});

test('실패: 단계 카드와 Runner 보고 줄은 사람이 읽는 원인 · 다음 할 일(코드값 없음), 한도에 닿은 채면 다시 시도 전에 알린다', async ({ page }) => {
  const raw = 'Claude 독립 분석 실패: AGENT_CALL_LIMIT: owner가 허용한 유료 호출을 모두 썼습니다.';
  const list = steps('claude', 'fail').map((s) => (s.key === 'claude' ? { ...s, note: raw } : s));
  await open(page, bootProject({
    steps: list, fail: { reason: raw, fix: 'Runner의 종료·외부 상태를 확인한 뒤 「다시 시도」를 누르세요.' },
    logs: [{ at: ago(60), text: `Claude 독립 분석 실패 — ${raw}` }, { at: ago(59), text: '분석 중단 — owner가 허용한 유료 AI 호출을 모두 써서 Runner가 AI 실행을 멈췄습니다.' }],
    progress: { state: 'failed', at: T0, step: null, runnerJob: { state: 'failed', since: ago(300) }, failure: { kind: 'paid_limit', at: ago(59), current: true },
      paid: { used: 19, limit: 19, reached: true, unlimited: false } },
  }));
  const card = step(page, 'claude');
  await expect(card).toContainText('실패');
  await expect(card.getByTestId('boot-step-fail')).toContainText('owner가 허용한 유료 AI 호출을 모두 써서 Runner가 AI 실행을 멈췄습니다.');
  await expect(card.getByTestId('boot-step-fail')).toContainText('다음 할 일: 관리자(owner)에게 유료 호출 한도를 올려 달라고 요청한 뒤 「다시 시도」를 누르세요.');
  expect(await card.innerText()).not.toMatch(CODE);
  for (const text of await page.locator('.rpt-li').allInnerTexts()) expect(text).not.toMatch(CODE);
  const fail = page.getByTestId('boot-fail');
  await expect(fail).toContainText('Claude 독립 분석 실패 — owner가 허용한 유료 AI 호출을 모두 써서 Runner가 AI 실행을 멈췄습니다.');
  await expect(fail.getByTestId('boot-fail-paid')).toContainText('지금 유료 AI 호출 한도에 도달해 있습니다 (19/19회 사용). 「다시 시도」를 눌러도 한도가 늘기 전에는 시작하지 않고 대기합니다.');
  await expect(fail.getByRole('button', { name: '다시 시도' })).toBeEnabled();
  await expect(page.getByTestId('boot-wait')).toHaveCount(0);
  await expect(page.locator('.bspin')).toHaveCount(0);
  await shot(page, '4-failed');
});

// PR #45 리뷰 P2-1: GitHub 권한 누락은 「Runner 시작 대기」가 아니라 원인(없는 권한)과 할 일을 보인다.
test('GitHub 권한 누락: 없는 권한과 「연결 확인」 할 일을 보이고, 일반 대기 문구는 없다', async ({ page }) => {
  await open(page, bootProject({
    status: 'queued', steps: steps('check', 'wait'),
    progress: { state: 'waiting', at: T0, step: null, runnerJob: { state: 'queued', since: ago(120) },
      wait: wait({ reason: 'github', github: { problem: 'missing_scope', missing: ['contents'] } }) },
  }));
  const banner = page.getByTestId('boot-wait');
  await expect(banner).toHaveAttribute('data-reason', 'github');
  await expect(banner).toContainText('GitHub 토큰에 필요한 권한이 없어 Runner가 분석을 시작하지 않습니다 (없는 권한: 저장소 내용(Contents)).');
  await expect(banner).toContainText('토큰에 빠진 권한을 더한 뒤 설정 → Runner · 실행 환경의 「GitHub 연결」 카드에서 「연결 확인」을 누르세요.');
  await expect(banner).not.toContainText('1분 안에');
  await expect(banner.getByRole('link', { name: 'Runner 준비 점검 보기' })).toHaveAttribute('href', '/settings/runner');
  await expect(step(page, 'check').getByTestId('boot-step-wait')).toContainText('시작 대기 GitHub 권한 누락');
  await shot(page, '5-github-scope');
});

// PR #45 리뷰 P2-2: 임대가 끝난 job은 서버가 보고를 받지 않으므로 스피너를 보이지 않는다.
test('임대 만료: 진행 중이던 단계는 스피너 없이 「멈춤 — 응답 없음 · 확인 중」', async ({ page }) => {
  await open(page, bootProject({
    steps: steps('draft'),
    progress: { state: 'waiting', at: T0, step: { key: 'draft', startedAt: ago(900) }, runnerJob: { state: 'started', since: ago(900) },
      wait: wait({ reason: 'lease_expired', leaseUntil: ago(70) }) },
  }));
  const banner = page.getByTestId('boot-wait');
  await expect(banner).toHaveAttribute('data-reason', 'lease_expired');
  await expect(banner).toContainText('Runner가 작업 기한(2026-11-05 19:58) 안에 응답하지 않아, 이 단계가 아직 진행 중인지 서버가 확인하고 있습니다.');
  await expect(banner).toContainText('기다린 시간 1분 10초');
  await expect(page.getByTestId('boot-live')).toHaveCount(0);
  await expect(page.locator('.bspin')).toHaveCount(0);
  await expect(step(page, 'draft').getByTestId('boot-step-wait')).toContainText('멈춤 Runner 응답 없음 · 확인 중');
  await shot(page, '6-lease-expired');
});
