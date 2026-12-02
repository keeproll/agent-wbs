/**
 * UI-02B 초기 분석 · UI-02C 기술 결정 확정 · UI-02D WBS 초안 승인 — 시나리오 29, UAT-PROJECT-06·07, UAT-PROJECT-UI b·c.
 */
import { expect, test, type Page } from '@playwright/test';
import { errorBody, fakeApi, hold, json, RUNNER, type FakeApi } from './support/fake-api.ts';
import { NODES, TASKS } from './support/wbs-fixture.ts';
import { activeProject, bootProject, DECISIONS, JOB_ID, PREVIEW, PROJECT_ID, steps, T0 } from './support/project-fixtures.ts';

async function openBoot(page: Page, project: ReturnType<typeof bootProject>): Promise<FakeApi> {
  const api = await fakeApi(page, { project });
  api.on('GET /api/project/reset-preview', (route) => json(route, 200, PREVIEW));
  await page.goto('/project');
  await expect(page.getByRole('heading', { name: /초기 분석/, level: 1 })).toBeVisible();
  return api;
}
const step = (page: Page, key: string) => page.locator(`[data-step="${key}"]`);

test('UAT-PROJECT-UI b: 단계 wait/run/done·보고 로그를 보이고, 시간이 지나도 보고 없이는 넘어가지 않는다', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-11-05T20:00:00+09:00') });
  await openBoot(page, bootProject({ steps: steps('codex'), logs: [{ at: T0, text: 'Codex 독립 분석 시작' }] }));
  await expect(step(page, 'repo')).toContainText('완료');
  await expect(step(page, 'codex')).toContainText('진행 중');
  await expect(step(page, 'claude')).toContainText('대기');
  await expect(page.getByText('Codex 독립 분석 시작')).toBeVisible();
  await expect(page.getByText('입력 prototype/ (uiux · docs) (md 3개) @ 2dec2a4 · 저장소 verum-sdn/agent-wbs (main @ 2dec2a4)')).toBeVisible();
  await page.clock.fastForward(60_000);
  await expect(step(page, 'codex')).toContainText('진행 중');
  await expect(page.getByRole('button', { name: /일시정지/ })).toHaveCount(0);
});

test('Runner 끊김이면 멈춤 안내, 단계 실패는 원인·조치와 「다시 시도」(실패 단계 요청)', async ({ page }) => {
  const api = await fakeApi(page, { project: bootProject({ steps: steps('unzip', 'fail'), fail: { reason: 'Git LFS 파일 checkout 실패 — Runner에 git-lfs가 없습니다', fix: 'Runner PC에 git-lfs를 설치한 뒤 다시 시도하세요.' } }) });
  api.on('GET /api/runner-state', (route) => json(route, 200, { ...RUNNER, connection: { ...RUNNER.connection, online: false } }));
  await page.goto('/project');
  await expect(page.getByText('Runner 연결이 끊겨 초기 분석이 멈춰 있습니다 — 다시 연결되면 이어서 진행합니다.')).toBeVisible();
  const fail = page.getByTestId('boot-fail');
  await expect(fail).toContainText('입력 자료 checkout 실패 — Runner가 이 단계를 끝내지 못했습니다.');
  await expect(fail.locator('[data-external-raw]')).toContainText('Git LFS 파일 checkout 실패 — Runner에 git-lfs가 없습니다');
  await expect(fail).toContainText('Runner PC에 git-lfs를 설치한 뒤 다시 시도하세요.');
  await expect(step(page, 'unzip')).toContainText('실패');
  api.on('POST /api/project/bootstrap/retry', (route) => json(route, 202, { jobId: 'j2' }));
  await fail.getByRole('button', { name: '다시 시도' }).click();
  await expect(page.getByText('실패한 단계부터 다시 시도합니다.')).toBeVisible();
  expect(api.requests('POST /api/project/bootstrap/retry')[0]?.postDataJSON()).toEqual({ revision: null, runNo: 1 });
});

test('UAT-PROJECT-UI c: 「등록 취소 (초기화)」는 초기화 확인 창을 열고, 취소하면 분석을 그대로 둔다', async ({ page }) => {
  const api = await openBoot(page, bootProject({ steps: steps('claude') }));
  await page.getByRole('button', { name: '등록 취소 (초기화)' }).click();
  const dialog = page.getByRole('dialog', { name: /프로젝트 초기화/ });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: '취소' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('heading', { name: /초기 분석/, level: 1 })).toBeVisible();
  expect(api.requests('POST /api/project/reset')).toHaveLength(0);
});

test('시나리오 29 · UAT-PROJECT-06 a: 기술 결정 확정 대기 — 미결이면 확정 거부, 모두 정하면 결정 id·버전으로 확정', async ({ page }) => {
  const api = await openBoot(page, bootProject({ steps: steps('tech'), decisions: DECISIONS }));
  const panel = page.getByRole('region', { name: '기술 결정 확정' });
  await expect(panel.getByText('팀장 확인 대기')).toBeVisible();
  await expect(step(page, 'tech')).toContainText('진행 중');
  // 팀장 지정(필수)은 고를 수 없고, 조건부 선호의 조건 판단과 Agent 제안은 근거·대안과 함께 고른다.
  await expect(panel.locator('[data-td="TD-01"]')).toContainText('확정');
  await expect(panel.locator('[data-td="TD-01"]').getByRole('button', { name: '승인' })).toHaveCount(0);
  await expect(panel.locator('[data-td="TD-03"]')).toContainText('조건 시계열 데이터가 있으면 사용');
  await expect(panel.locator('[data-td="TD-05"]')).toContainText('대안 WebSocket — 양방향이 필요 없음');
  await expect(panel.getByText('아직 정하지 않은 Agent 제안 2건')).toBeVisible();

  await panel.locator('[data-td="TD-05"]').getByRole('button', { name: '승인' }).click();
  await panel.getByRole('button', { name: '기술 결정 확정' }).click();
  await expect(page.getByTestId('tech-err')).toHaveText('승인 · 반려를 정하지 않은 제안이 있습니다. 모든 「Agent 제안」 항목을 정한 뒤 확정하세요.');
  expect(api.requests('POST /api/projects/' + PROJECT_ID + '/boot/tech/confirm')).toHaveLength(0);

  // 승인한 결정에는 팀장 대안 칸이 없다.
  await expect(panel.locator('[data-td="TD-05"]').getByLabel('팀장 대안')).toHaveCount(0);
  await panel.locator('[data-td="TD-03"]').getByRole('button', { name: '반려' }).click();
  await expect(panel.locator('[data-td="TD-03"]')).toHaveClass(/off/);
  await expect(panel.getByText('모두 정했습니다 — 확정하면 WBS 초안 작성을 시작합니다.')).toBeVisible();
  await panel.locator('[data-td="TD-03"]').getByLabel('팀장 대안').fill('  PostgreSQL만 사용  ');
  api.on(`POST /api/projects/${PROJECT_ID}/boot/tech/confirm`, (route) => {
    api.on('GET /api/project', (r) => json(r, 200, bootProject({ steps: steps('draft'), decisions: DECISIONS.map((d) => ({ ...d, status: d.id === 'd3' ? 'rejected' : d.id === 'd5' ? 'approved' : d.status, ...(d.id === 'd3' && { leadAlternative: 'PostgreSQL만 사용' }) })) })));
    return json(route, 200, { decisions: [] });
  });
  await panel.getByRole('button', { name: '기술 결정 확정' }).click();
  await expect(page.getByText('기술 결정을 확정했습니다. 이 결정을 기준으로 WBS 초안을 작성합니다.')).toBeVisible();
  await expect(step(page, 'draft')).toContainText('진행 중');
  await expect(panel.getByText('확정됨')).toBeVisible();
  expect(api.requests(`POST /api/projects/${PROJECT_ID}/boot/tech/confirm`)[0]?.postDataJSON()).toEqual({
    decisions: [{ id: 'd3', choice: 'reject', updatedAt: DECISIONS[1]?.updatedAt, alternative: 'PostgreSQL만 사용' }, { id: 'd5', choice: 'approve', updatedAt: DECISIONS[2]?.updatedAt }],
  });
  // 확정 뒤 반려 행에 팀장 대안이 보이고, 초안 작성 중에는 고칠 수 없다.
  await expect(panel.locator('[data-td="TD-03"]').getByTestId('lead-alt')).toHaveText('팀장 대안 PostgreSQL만 사용');
  await expect(panel.getByRole('button', { name: '대안 고치기' })).toHaveCount(0);
});

// 2026-12-02 실사용 r1: 이미 반려하고 확정한 결정에도 재분석 전에 팀장 대안을 적는다.
test('초안 승인 대기: 반려한 결정에 팀장 대안을 적어 저장하고, 의견이 갈린 분할 판단은 「서로 의견 다름」으로 미리 보인다', async ({ page }) => {
  const done = DECISIONS.map((d) => ({ ...d, status: d.status === 'pending' ? (d.id === 'd3' ? 'rejected' : 'approved') : d.status }));
  const project = bootProject({ steps: steps('approve'), decisions: done, draft: true, revision: 2 });
  const draft = (project as unknown as { bootstrap: { draft: Record<string, unknown> } }).bootstrap.draft;
  draft.disagreements = [{ target: 'T2', rule: 'contract', results: { Claude: 'met', Codex: 'not_met' } }];
  const api = await openBoot(page, project);
  const split = page.getByTestId('draft-split-disagree');
  await expect(split).toContainText('분할 판단 — 서로 의견 다름 1건');
  await expect(split.getByRole('listitem')).toHaveText(['「Task API」 · 규칙 7 「공유 계약 변경은 따로」 — Claude는 지킴, Codex는 지키지 않음']);
  await expect(split).not.toContainText('contract');

  const row = page.locator('[data-td="TD-03"]');
  await expect(page.locator('[data-td="TD-05"]').getByRole('button', { name: '대안 적기' })).toHaveCount(0);
  await row.getByRole('button', { name: '대안 적기' }).click();
  await row.getByLabel('팀장 대안').fill('Node 26 (Runner 실행 환경과 같게)');
  api.on(`POST /api/projects/${PROJECT_ID}/boot/tech/d3/alternative`, (route) => json(route, 200, { ...done[1], leadAlternative: 'Node 26 (Runner 실행 환경과 같게)' }));
  await row.getByRole('button', { name: '저장' }).click();
  await expect(page.getByText('팀장 대안을 저장했습니다.', { exact: false })).toBeVisible();
  expect(api.requests(`POST /api/projects/${PROJECT_ID}/boot/tech/d3/alternative`)[0]?.postDataJSON()).toEqual({ alternative: 'Node 26 (Runner 실행 환경과 같게)', updatedAt: done[1]?.updatedAt });
});

test('서버가 DECISIONS_PENDING으로 거부하면 이유를 보이고 다시 읽는다', async ({ page }) => {
  const api = await openBoot(page, bootProject({ steps: steps('tech'), decisions: DECISIONS }));
  const panel = page.getByRole('region', { name: '기술 결정 확정' });
  await panel.locator('[data-td="TD-03"]').getByRole('button', { name: '승인' }).click();
  await panel.locator('[data-td="TD-05"]').getByRole('button', { name: '승인' }).click();
  api.on(`POST /api/projects/${PROJECT_ID}/boot/tech/confirm`, (route) => json(route, 409, errorBody('DECISIONS_PENDING', { message: '정하지 않은 결정이 있습니다: TD-06', fix: '모든 제안을 승인 또는 반려하세요.', details: { pending: ['TD-06'] } })));
  await panel.getByRole('button', { name: '기술 결정 확정' }).click();
  await expect(page.getByRole('alert')).toContainText('승인 대기 결정 있음');
  await expect(page.getByRole('alert')).toContainText('정하지 않은 결정이 있습니다: TD-06');
});

test('UAT-PROJECT-07: 재분석은 지시와 본 초안 revision을 보내고, 확정 기술 결정은 유지된다', async ({ page }) => {
  const done = DECISIONS.map((d) => ({ ...d, status: d.status === 'pending' ? 'approved' : d.status }));
  const api = await openBoot(page, bootProject({ steps: steps('approve'), decisions: done, draft: true, revision: 2 }));
  await expect(page.getByText('Phase 2 · Work Package 2 · Task 3 · 의존성 2 · 예상 작업량 12.5h (Agent 실행 시간)')).toBeVisible();
  const tree = page.getByRole('tree', { name: 'WBS 초안' });
  await expect(tree).toContainText('1.1.2 Task API');
  await expect(tree).toContainText('구현 / API · Claude 개발 · Codex 검증 · 4.5h (3h~7h) · 선행 1.1.1');
  await expect(page.getByText('분할 점검 — 통과 2 · 의심 1 · 위반 0')).toBeVisible();

  await page.getByRole('button', { name: '재분석 요청' }).click();
  await expect(page.getByText('재분석 지시를 적어 주세요.', { exact: false })).toBeVisible();
  api.on('POST /api/project/bootstrap/rerun', (route) => {
    api.on('GET /api/project', (r) => json(r, 200, bootProject({ steps: steps('codex'), decisions: done, runNo: 2 })));
    return json(route, 202, { jobId: 'j3' });
  });
  await page.getByLabel('재분석 지시').fill('메시지 기능을 별도 Work Package로 분리해줘');
  await page.getByRole('button', { name: '재분석 요청' }).click();
  await expect(page.getByText('재분석을 요청했습니다. Codex 독립 분석부터 다시 진행합니다.')).toBeVisible();
  expect(api.requests('POST /api/project/bootstrap/rerun')[0]?.postDataJSON()).toEqual({ revision: 2, instruction: '메시지 기능을 별도 Work Package로 분리해줘' });
  await expect(page.getByText('재분석 1회')).toBeVisible();
  await expect(page.locator('[data-td="TD-05"]')).toContainText('승인됨');
  await expect(page.getByText('분석이 끝나면 WBS 초안이 여기에 표시됩니다.')).toBeVisible();
});

test('승인 중 새 초안이 오면(409 충돌) 본 적 없는 초안을 자동 승인하지 않는다', async ({ page }) => {
  const api = await openBoot(page, bootProject({ steps: steps('approve'), draft: true, revision: 1 }));
  api.on('POST /api/project/bootstrap/approve', (route) => json(route, 409, errorBody('VERSION_CONFLICT', { details: { current: { revision: 2 }, changes: [] } })));
  await page.getByRole('button', { name: '초기 WBS 승인' }).click();
  const modal = page.getByRole('alertdialog');
  await expect(modal).toBeVisible();
  api.on('GET /api/project', (r) => json(r, 200, bootProject({ steps: steps('approve'), draft: true, revision: 2 })));
  await modal.getByRole('button', { name: '최신 내용에 내 변경 다시 적용' }).click();
  await expect(modal).toHaveCount(0);
  await expect(page.getByText('새 초안을 불러왔습니다. 새 초안을 확인한 뒤 다시 진행하세요.')).toBeVisible();
  await expect(page.getByText('r2')).toBeVisible();
  expect(api.requests('POST /api/project/bootstrap/approve')).toHaveLength(1);
});

test('UAT-PROJECT-06 b: 초기 WBS 승인 → 기준 v1 안내 후 첫 Task 상세로 이동하고 잠금이 풀린다', async ({ page }) => {
  const api = await openBoot(page, bootProject({ steps: steps('approve'), draft: true, revision: 1 }));
  api.on('POST /api/project/bootstrap/approve', (route) => {
    api.on('GET /api/project', (r) => json(r, 200, activeProject()));
    return json(route, 200, { baselineVersion: 1, taskCount: 3 });
  });
  // M3 통합: 이제 /wbs/:taskKey는 실제 WBS 화면이 그린다. 목록은 계약 모양(WBS 시험 자료)을 쓰고, 순서를 섞어 「Task 키 순서의 첫 번째」를 시험한다.
  api.on(`GET /api/projects/${PROJECT_ID}/tasks`, (route) => json(route, 200, { nodes: NODES, tasks: [TASKS[1], TASKS[0], TASKS[2]] }));
  await page.getByRole('button', { name: '초기 WBS 승인' }).click();
  await expect(page).toHaveURL('/wbs/TASK-0001');
  await expect(page.getByText('초기 WBS 3건을 승인했습니다. 기준 일정 v1이 만들어졌고, 선행 조건이 없는 Task부터 Runner가 실행할 수 있습니다.')).toBeVisible();
  expect(api.requests('POST /api/project/bootstrap/approve')[0]?.postDataJSON()).toEqual({ revision: 1 });
  await expect(page.getByRole('navigation').getByRole('link', { name: 'WBS', exact: true })).not.toHaveAttribute('aria-disabled');
});

test('승인 거부 409 SPLIT_JUDGEMENT_REQUIRED: 오류 막대로 이유를 보이고 다시 시도 버튼은 없다', async ({ page }) => {
  const api = await openBoot(page, bootProject({ steps: steps('approve'), draft: true, revision: 1 }));
  api.on('POST /api/project/bootstrap/approve', (route) => json(route, 409, errorBody('SPLIT_JUDGEMENT_REQUIRED', { message: '분할 판단이 끝나지 않은 Task가 있습니다.' })));
  await page.getByRole('button', { name: '초기 WBS 승인' }).click();
  const bar = page.getByRole('alert');
  await expect(bar).toContainText('승인하지 못했습니다');
  await expect(bar).toContainText('분할 판단 필요');
  await expect(bar.getByRole('button', { name: '다시 시도' })).toHaveCount(0);
});

// 2026-11-30 운영 초안 r1 재현: 판단 기록은 있는데 결과가 불충족이라 보류됐다. 화면이 「기록이 없어」라고 단정하지 않고
// 어떤 Task의 어떤 규칙이 왜 불충족인지(판단 근거 첫 문장)와 다음 할 일을 보인다. 코드값은 보이지 않는다.
test('승인 보류: 불충족은 Task·규칙·근거·재분석 안내로, 기록 없음은 따로 보인다', async ({ page }) => {
  const project = bootProject({ steps: steps('approve'), draft: true, revision: 1 });
  const judged = (rule: string, basis: string) => ({ rule, result: 'not_met', basis, agreedBy: ['Claude', 'Codex'], judgedAt: '2026-11-30T06:34:27.074Z', sourceRef: `sha256:${'a'.repeat(64)}`, subjectHash: 'a'.repeat(64) });
  const draft = (project as unknown as { bootstrap: { draft: { tasks: Record<string, unknown>[] } } }).bootstrap.draft;
  draft.tasks = draft.tasks.map((t) => (t.ref === 'T1' ? { ...t, judgedRules: { schemaVersion: 1, items: [
    judged('revert', "Claude: 입력 자료에는 규칙 정의와 decisionGuide가 없어서, 규칙 이름 그대로 '이미 들어간 변경을 되돌리는 작업인지'로 판단했습니다. 둘째 문장.\nCodex: 취소 단계 없음."),
  ] } } : t));
  const api = await openBoot(page, project);
  api.on('POST /api/project/bootstrap/approve', (route) => json(route, 409, errorBody('SPLIT_JUDGEMENT_REQUIRED', { message: '서버 자유 글', fix: '서버 조치 글', details: { items: [
    { ref: 'T1', title: 'Drizzle Schema 설계', rule: 'revert', code: 'JUDGEMENT_NOT_MET', reason: '불충족 — 서버 자유 글' },
    { ref: 'T2', title: 'Task API', rule: 'contract', code: 'JUDGEMENT_MISSING', reason: '기록 없음' },
    { ref: 'T2', title: 'Task API', rule: 'refactor', code: 'JUDGEMENT_MISSING', reason: '기록 없음', opinions: { Claude: 'not_met', Codex: 'met' } },
  ] } })));
  await page.getByRole('button', { name: '초기 WBS 승인' }).click();
  const bar = page.getByRole('alert');
  await expect(bar).toContainText('분할 판단 필요');
  await expect(bar).not.toContainText('기록이 없어');
  await expect(bar).toContainText('판단 결과가 「기준을 지키지 않음」인 항목 1개 · 두 Agent의 의견이 서로 다른 항목 1개 · 판단 기록이 없거나 판단 뒤 내용이 바뀐 항목 1개');
  const list = bar.getByRole('list', { name: '승인을 막은 판단' });
  await expect(list.getByRole('listitem')).toHaveText([
    "「Drizzle Schema 설계」 · 규칙 5 「혼자 되돌릴 수 있음」 — Planning 판단: 이 기준을 지키지 않음. 근거: 입력 자료에는 규칙 정의와 decisionGuide가 없어서, 규칙 이름 그대로 '이미 들어간 변경을 되돌리는 작업인지'로 판단했습니다.",
    '「Task API」 · 규칙 7 「공유 계약 변경은 따로」 — 판단 기록이 없거나, 판단한 뒤 Task 내용이 바뀌었습니다.',
    '「Task API」 · 규칙 9 「정리와 기능 변경은 따로」 — 서로 의견 다름: Claude는 지키지 않음, Codex는 지킴으로 판단했습니다. 합의가 없어 기록하지 않았습니다.',
  ]);
  await expect(bar).toContainText('다음 할 일: 의견이 갈린 항목은 초안의 「다시 판단」으로 그 항목만');
  await expect(bar).toContainText('판단이 맞다면 아래 「부분 수정」에서 그 Task를 고르고');
  for (const raw of ['JUDGEMENT_', 'SPLIT_JUDGEMENT_REQUIRED', 'revert', 'contract', '서버 자유 글', '서버 조치 글']) await expect(bar).not.toContainText(raw);
  await expect(bar.getByRole('button', { name: '다시 시도' })).toHaveCount(0);
});

// Codex 교차 리뷰 P2-2·재리뷰 1·2 재현: 판단 결과 코드는 구두점 앞에서도 바꾸고, 규칙 키와 같은 일반 단어(git revert)는 뜻을 바꾸지 않는다.
test('승인 보류: 판단 근거 속 판단 결과 코드(not_met)는 문장 끝 마침표 앞에서도 바꾸고, git revert 같은 일반 설명은 그대로 둔다', async ({ page }) => {
  const project = bootProject({ steps: steps('approve'), draft: true, revision: 1 });
  const draft = (project as unknown as { bootstrap: { draft: { tasks: Record<string, unknown>[] } } }).bootstrap.draft;
  draft.tasks = draft.tasks.map((t) => (t.ref === 'T1' ? { ...t, judgedRules: { schemaVersion: 1, items: [
    { rule: 'revert', result: 'not_met', basis: 'Claude: git revert 한 번으로는 되돌릴 수 없어 판단 결과는 not_met.\nCodex: 공통 코드와 사용처를 함께 바꿉니다.', agreedBy: ['Claude', 'Codex'], judgedAt: '2026-11-30T06:34:27.074Z', sourceRef: `sha256:${'a'.repeat(64)}`, subjectHash: 'a'.repeat(64) },
  ] } } : t));
  const api = await openBoot(page, project);
  api.on('POST /api/project/bootstrap/approve', (route) => json(route, 409, errorBody('SPLIT_JUDGEMENT_REQUIRED', { details: { items: [{ ref: 'T1', rule: 'revert', code: 'JUDGEMENT_NOT_MET' }] } })));
  await page.getByRole('button', { name: '초기 WBS 승인' }).click();
  const bar = page.getByRole('alert');
  await expect(bar.getByRole('listitem')).toHaveText(['「Drizzle Schema 설계」 · 규칙 5 「혼자 되돌릴 수 있음」 — Planning 판단: 이 기준을 지키지 않음. 근거: git revert 한 번으로는 되돌릴 수 없어 판단 결과는 불충족.']);
  for (const raw of ['not_met', 'JUDGEMENT_']) await expect(bar).not.toContainText(raw);
});

// 2026-12-02 owner 결정(가이드 밖): 승인 전 초안 「부분 수정」. 운영 r6처럼 합의된 불충족 하나가 승인을 막을 때
// 그 Task가 처음부터 골라져 있고, 유료 호출 수를 미리 알리며, 요청에는 본 초안 revision·고른 Task·지시만 보낸다. 코드값은 보이지 않는다.
test('부분 수정: 승인을 막는 Task가 기본 선택되고, 호출 수 안내 뒤 revision·Task·지시로 요청한다', async ({ page }) => {
  const project = bootProject({ steps: steps('approve'), draft: true, revision: 6 });
  const draft = (project as unknown as { bootstrap: { draft: Record<string, unknown> } }).bootstrap.draft;
  (project as unknown as { bootstrap: { draft: Record<string, unknown> } }).bootstrap.draft = { ...draft, holds: [{ ref: 'T2', rule: 'contract', code: 'JUDGEMENT_NOT_MET' }] };
  const api = await openBoot(page, project);
  const box = page.getByTestId('draft-revise');
  await expect(box.getByRole('checkbox', { name: /Task API/ })).toBeChecked();
  await expect(box.getByRole('checkbox', { name: /Drizzle Schema 설계/ })).not.toBeChecked();
  await expect(box).toContainText('승인을 막음');
  await expect(page.getByTestId('draft-revise-cost')).toContainText('보통 5번');
  await expect(page.getByTestId('draft-revise-cost')).toContainText('최대 10번');
  await box.getByRole('button', { name: '부분 수정 요청' }).click();
  await expect(box).toContainText('수정 지시를 적으세요');
  expect(api.requests('POST /api/project/bootstrap/revise')).toHaveLength(0);
  api.on('POST /api/project/bootstrap/revise', (route) => json(route, 202, { jobId: 'j2' }));
  await box.getByRole('checkbox', { name: /Drizzle Schema 설계/ }).check();
  await box.getByLabel('수정 지시').fill('GET /health 응답 계약을 계약 Task에 넣고 서버 골격 Task의 선행으로 둬');
  await box.getByRole('button', { name: '부분 수정 요청' }).click();
  await expect(page.getByText('고른 Task만 Planning에게 고치게 합니다.', { exact: false })).toBeVisible();
  // 고른 순서가 아니라 초안 순서로 보낸다.
  expect(api.requests('POST /api/project/bootstrap/revise')[0]?.postDataJSON()).toEqual({ revision: 6, targets: ['T1', 'T2'], instruction: 'GET /health 응답 계약을 계약 Task에 넣고 서버 골격 Task의 선행으로 둬' });
  for (const raw of ['JUDGEMENT_', 'contract', 'T1', 'T2']) await expect(box).not.toContainText(raw);
});

test('부분 수정: 진행 중이면 고치기 전 초안과 진행 안내를, 끝난 초안에는 바뀐 Task 요약을 보인다', async ({ page }) => {
  const list = [...steps('approve', 'wait').slice(0, -1).map((s) => ({ ...s, status: 'done' })), { key: 'revise', status: 'run', at: T0, note: '' }, { key: 'approve', status: 'wait', at: null, note: '' }];
  const running = bootProject({ steps: list as never, draft: true, revision: 6 });
  await openBoot(page, running);
  await expect(page.getByTestId('draft-revising')).toContainText('Planning이 고른 Task를 고치고 있습니다');
  await expect(page.getByRole('button', { name: '초기 WBS 승인' })).toBeDisabled();
  await expect(step(page, 'revise')).toContainText('진행 중');
  const done = bootProject({ steps: steps('approve'), draft: true, revision: 7 });
  const d = (done as unknown as { bootstrap: { draft: Record<string, unknown> } }).bootstrap;
  d.draft = { ...d.draft, revised: { from: 6, targets: ['T2'], changed: ['T2'], added: [], relations: ['T1'] } };
  await openBoot(page, done);
  const line = page.getByTestId('draft-revised');
  await expect(line).toContainText('r6에서 고른 Task만 고친 초안');
  await expect(line).toContainText('내용이 바뀐 Task 1개 — 1.1.2 「Task API」');
  await expect(line).toContainText('선행 관계만 바뀐 Task 1개 — 1.1.1 「Drizzle Schema 설계」 (분할 판단만 다시 받음)');
});

test('승인 500 → 같은 멱등 키로 다시 시도', async ({ page }) => {
  const api = await openBoot(page, bootProject({ steps: steps('approve'), draft: true, revision: 1 }));
  api.on('POST /api/project/bootstrap/approve', (route) => json(route, 500, errorBody('INTERNAL')));
  await page.getByRole('button', { name: '초기 WBS 승인' }).click();
  await expect(page.getByRole('alert')).toContainText('서버에서 요청을 처리하지 못했습니다');
  api.on('POST /api/project/bootstrap/approve', (route) => {
    api.on('GET /api/project', (r) => json(r, 200, activeProject()));
    return json(route, 200, { baselineVersion: 1, taskCount: 3 });
  });
  api.on(`GET /api/projects/${PROJECT_ID}/tasks`, (route) => json(route, 200, { nodes: [], tasks: [{ taskKey: 'TASK-0001' }] }));
  await page.getByRole('alert').getByRole('button', { name: '다시 시도' }).click();
  await expect(page).toHaveURL('/wbs/TASK-0001');
  const [a, b] = api.requests('POST /api/project/bootstrap/approve');
  expect(a?.headers()['idempotency-key']).toBe(b?.headers()['idempotency-key']);
});

test('리뷰 P1: 기술 결정을 고른 채 다른 메뉴로 가면 편집 보호가 묻고, 취소하면 선택이 남는다', async ({ page }) => {
  await openBoot(page, bootProject({ steps: steps('tech'), decisions: DECISIONS }));
  const td5 = page.locator('[data-td="TD-05"]');
  await td5.getByRole('button', { name: '승인', exact: true }).click();
  await page.getByRole('navigation').getByRole('link', { name: '설정', exact: true }).click();
  const dialog = page.getByRole('alertdialog', { name: '편집 내용 버리기' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: '취소' }).click();
  await expect(page).toHaveURL('/project');
  await expect(td5.getByRole('button', { name: '승인', exact: true })).toHaveAttribute('aria-pressed', 'true');
  // 초안 재분석 지시만 쓴 경우에도 같은 보호기 하나가 지킨다(초안 단계).
});

test('리뷰 P2: 기술 결정 충돌 재적용의 응답을 잃으면 같은 키·같은 본문으로 다시 보낸다', async ({ page }) => {
  const api = await openBoot(page, bootProject({ steps: steps('tech'), decisions: DECISIONS }));
  const panel = page.getByRole('region', { name: '기술 결정 확정' });
  await panel.locator('[data-td="TD-03"]').getByRole('button', { name: '승인' }).click();
  await panel.locator('[data-td="TD-05"]').getByRole('button', { name: '반려' }).click();
  const url = `POST /api/projects/${PROJECT_ID}/boot/tech/confirm`;
  api.on(url, (route) => json(route, 409, errorBody('VERSION_CONFLICT', { details: { current: null, changes: [] } })));
  await panel.getByRole('button', { name: '기술 결정 확정' }).click();
  const modal = page.getByRole('alertdialog');
  await expect(modal).toBeVisible();
  let n = 0;
  api.on(url, (route) => (++n === 1 ? route.abort('failed') : json(route, 200, { decisions: [] })));
  await modal.getByRole('button', { name: '최신 내용에 내 변경 다시 적용' }).click();
  await expect(modal).toContainText('Agent WBS 서버에 연결할 수 없습니다');
  await modal.getByRole('button', { name: '최신 내용에 내 변경 다시 적용' }).click();
  await expect(modal).toHaveCount(0);
  const [, a, b] = api.requests(url);
  expect(a?.headers()['idempotency-key']).toBeTruthy();
  expect(b?.headers()['idempotency-key']).toBe(a?.headers()['idempotency-key']);
  expect(b?.postDataJSON()).toEqual(a?.postDataJSON());
});

test('리뷰 P1: 초안 단계의 재분석 지시도 같은 보호기 하나로 지킨다', async ({ page }) => {
  await openBoot(page, bootProject({ steps: steps('approve'), decisions: DECISIONS.map((d) => ({ ...d, status: d.status === 'pending' ? 'approved' : d.status })), draft: true }));
  await page.getByLabel('재분석 지시').fill('메시지 기능을 분리해줘');
  await page.getByRole('navigation').getByRole('link', { name: '설정', exact: true }).click();
  await expect(page.getByRole('alertdialog', { name: '편집 내용 버리기' })).toBeVisible();
  await page.getByRole('button', { name: '저장하지 않고 이동' }).click();
  await expect(page).toHaveURL(/\/settings/);
});

test('재리뷰 P2-2: 기술 결정 충돌 창의 최신 불러오기가 실패하면 선택을 지우지 않고 성공 안내도 없다', async ({ page }) => {
  const api = await openBoot(page, bootProject({ steps: steps('tech'), decisions: DECISIONS }));
  const url = `POST /api/projects/${PROJECT_ID}/boot/tech/confirm`;
  api.on(url, (route) => json(route, 409, errorBody('VERSION_CONFLICT', { details: { current: null, changes: [] } })));
  for (const td of ['TD-03', 'TD-05']) await page.locator(`[data-td="${td}"]`).getByRole('button', { name: '승인', exact: true }).click();
  await page.getByRole('button', { name: '기술 결정 확정', exact: true }).click();
  const modal = page.getByRole('alertdialog');
  await expect(modal).toBeVisible();
  api.on('GET /api/project', (r) => json(r, 503, errorBody('UNAVAILABLE')));
  await modal.getByRole('button', { name: '최신 내용 불러오기 (내 변경 버림)' }).click();
  await expect(modal).toContainText('최신 내용을 불러오지 못했습니다');
  await expect(page.getByText('최신 내용을 불러왔습니다. 내 변경은 적용되지 않았습니다.')).toHaveCount(0);
  await expect(page.locator('[data-td="TD-05"]').getByRole('button', { name: '승인', exact: true })).toHaveAttribute('aria-pressed', 'true');
  // 조회가 되살아나면 그때 버리고 닫는다.
  api.on('GET /api/project', (r) => json(r, 200, bootProject({ steps: steps('tech'), decisions: DECISIONS })));
  await modal.getByRole('button', { name: '최신 내용 불러오기 (내 변경 버림)' }).click();
  await expect(modal).toHaveCount(0);
  await expect(page.getByText('최신 내용을 불러왔습니다. 내 변경은 적용되지 않았습니다.')).toBeVisible();
  await expect(page.locator('[data-td="TD-05"]').getByRole('button', { name: '승인', exact: true })).toHaveAttribute('aria-pressed', 'false');
});

test('M3-08 재리뷰 P2: 최신 불러오기 중 Esc로 닫으면 늦은 응답이 새 선택을 지우지 않는다(signal)', async ({ page }) => {
  const original = bootProject({ steps: steps('tech'), decisions: DECISIONS });
  const api = await openBoot(page, original);
  api.on(`POST /api/projects/${PROJECT_ID}/boot/tech/confirm`, (route) => json(route, 409, errorBody('VERSION_CONFLICT', { details: { current: null, changes: [] } })));
  for (const td of ['TD-03', 'TD-05']) await page.locator(`[data-td="${td}"]`).getByRole('button', { name: '승인', exact: true }).click();
  await page.getByRole('button', { name: '기술 결정 확정', exact: true }).click();
  const modal = page.getByRole('alertdialog');
  await expect(modal).toBeVisible();
  const slow = hold((route) => json(route, 200, original).catch(() => undefined));
  api.on('GET /api/project', slow.handler);
  await modal.getByRole('button', { name: '최신 내용 불러오기 (내 변경 버림)' }).click();
  await expect.poll(() => api.requests('GET /api/project').length).toBeGreaterThan(1);
  const loading = await slow.started;
  const cancelled = page.waitForEvent('requestfailed', { predicate: request => request === loading });
  await page.keyboard.press('Escape');
  await expect(modal).toHaveCount(0);
  const changed = page.locator('[data-td="TD-05"]').getByRole('button', { name: '반려', exact: true });
  await changed.click();
  slow.release();
  await cancelled;
  await expect(changed).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-td="TD-03"]').getByRole('button', { name: '승인', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByText('최신 내용을 불러왔습니다. 내 변경은 적용되지 않았습니다.')).toHaveCount(0);
});

// PR #52 Codex 리뷰 P2-1: 이전 판에서 보관한 선택(모양 {결정 id: 선택})을 복원해도 화면이 깨지지 않는다.
test('이전 판에서 보관한 기술 결정 선택도 복원된다', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await fakeApi(page, { project: bootProject({ steps: steps('tech'), decisions: DECISIONS }) });
  await page.addInitScript(({ jobId }) => {
    window.name = 'awbs-tab:review-tab';
    sessionStorage.setItem('awbs.tab', 'review-tab');
    sessionStorage.setItem(`awbs.draft:project:boot:tech:${jobId}`, JSON.stringify({
      tabId: 'review-tab', savedAt: Date.now(), path: '/project', label: '기술 결정 승인 · 반려 선택', data: { d3: 'reject', d5: 'approve' },
    }));
  }, { jobId: JOB_ID });
  await page.goto('/project');
  const offer = page.getByRole('region', { name: /기술 결정 승인 · 반려 선택 — 저장하지 못한 초안/ });
  await offer.getByRole('button', { name: '복원', exact: true }).click();
  await expect(page.getByRole('region', { name: '기술 결정 확정', exact: true })).toBeVisible();
  await expect(page.locator('[data-td="TD-03"]').getByRole('button', { name: '반려', exact: true })).toHaveAttribute('aria-pressed', 'true');
  expect(errors).toEqual([]);
});

// PR #52 Codex 리뷰 P2-2: 대안 두 행을 고치다 한 행만 닫아도 나머지 행의 저장 안 한 입력을 지킨다.
test('대안을 두 행에서 고치다가 한 행만 닫아도 나머지 입력을 보호한다', async ({ page }) => {
  const rejected = DECISIONS.map((d) => ({ ...d, status: d.status === 'pending' ? 'rejected' : d.status }));
  await openBoot(page, bootProject({ steps: steps('approve'), decisions: rejected, draft: true }));
  const one = page.locator('[data-td="TD-03"]');
  const two = page.locator('[data-td="TD-05"]');
  await one.getByRole('button', { name: '대안 적기', exact: true }).click();
  await one.getByLabel('팀장 대안').fill('첫째 대안 보존');
  await two.getByRole('button', { name: '대안 적기', exact: true }).click();
  await two.getByLabel('팀장 대안').fill('둘째 대안 취소');
  await two.getByRole('button', { name: '취소', exact: true }).click();
  await page.getByRole('navigation').getByRole('link', { name: '설정', exact: true }).click();
  await expect(page.getByRole('alertdialog', { name: '편집 내용 버리기' })).toBeVisible();
});
