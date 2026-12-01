import { afterEach, expect, test, vi } from 'vitest';
import { IntegrationQueue } from '../../src/ci/integration/queue.ts';
import { runIntegrationCheck } from '../../src/ci/integration/check.ts';
import { PIPELINE_SKELETON } from '../../src/ci/pipeline.ts';
import { fixture, git } from './int-fixture.ts';

/* 「빌드·검사 정의」 Task의 ② 통합 확인 — 팀장이 승인한 새 정의로만 실행·병합한다(owner 결정 2026-12-01, G 4.13). */
vi.setConfig({ testTimeout: 30_000 });

let f: Awaited<ReturnType<typeof fixture>>;
const queues: IntegrationQueue[] = [];
afterEach(async () => { for (const queue of queues.splice(0)) await queue.close(); await f.close(); });
const open = async () => { const queue = await IntegrationQueue.open(f.deps); queues.push(queue); return queue; };
const puts = () => f.github.requests.filter(r => r.method === 'PUT');

test('main 정의가 기본 틀이면 일반 PR의 ①은 명령 없이 기준 실패(사람이 읽는 문장)로 끝나고 병합하지 않는다', async () => {
  f = await fixture('agent/task', { skeleton: true });
  // 일반 Task(승인 SHA 없음)는 .agentwbs/ 변경이 보호 경로로 거부된다.
  const result = await (await open()).run(f.request);
  expect(result).toMatchObject({ kind: 'rework', reason: 'task_failed', task: { failStep: 'runner:protected-paths' } });
  expect(f.calls).toEqual([]); expect(puts()).toEqual([]);
});

test('승인한 정의 SHA로 온 「빌드·검사 정의」 Task는 병합본의 새 정의로 ①·②를 하고 그 SHA를 근거로 병합한다', async () => {
  f = await fixture('agent/task', { skeleton: true });
  const approved = git(f.remote, 'rev-parse', `${f.head}:.agentwbs/pipeline.yaml`);
  const result = await (await open()).run({ ...f.request, pipelineSha: approved });
  expect(result).toMatchObject({ kind: 'merged', pipelineSha: approved, task: { status: 'pass', pipelineSha: approved }, integration: { status: 'pass', pipelineSha: approved } });
  // main이 기본 틀이라 기준 설치는 건너뛰고(①), 새 정의의 명령만 실행한다.
  expect(f.calls.map(c => c.argv[1])).toEqual(['install', 'typecheck', 'lint', 'unit', 'build', 'contract',
    'install', 'int-build', 'int-test', 'int-migrate', 'int-services', 'int-health', 'int-e2e']);
  expect(puts()).toHaveLength(1);
});

test('병합본의 정의가 승인한 SHA와 다르면 실행·push·병합하지 않고 다시 승인받으라고 알린다', async () => {
  f = await fixture('agent/task', { skeleton: true });
  await expect((await open()).run({ ...f.request, pipelineSha: 'a'.repeat(40) })).rejects.toThrow('팀장이 승인한 정의와 다릅니다');
  expect(f.calls).toEqual([]); expect(puts()).toEqual([]);
});

test('② 정의에 명령 미정 단계가 남아 있으면 아무것도 실행하지 않고 첫 단계 실패로 그 이유를 남긴다', async () => {
  f = await fixture('agent/task', { skeleton: true });
  const check = await runIntegrationCheck(f.deps, { baseSha: f.base, pipelineSha: 'b'.repeat(40), source: PIPELINE_SKELETON }, f.base);
  expect(check).toMatchObject({ status: 'fail', failStep: 'install' });
  expect(check.steps[0]?.attempts[0]?.stderr).toContain('검사 정의가 아직 없음 — 「빌드·검사 정의」 Task를 먼저 완료하세요');
  expect(f.calls).toEqual([]);
  expect(f.deps.heavy.snapshot().running).toBe(0);
});

test('main 정의가 형식 오류여도 승인한 「빌드·검사 정의」 Task는 새 정의로 ①·②를 하고 병합한다(Codex 리뷰 2)', async () => {
  f = await fixture('agent/task', { mainSource: 'version: 999\n' });
  const approved = git(f.remote, 'rev-parse', `${f.head}:.agentwbs/pipeline.yaml`);
  const result = await (await open()).run({ ...f.request, pipelineSha: approved });
  expect(result).toMatchObject({ kind: 'merged', pipelineSha: approved, task: { status: 'pass', pipelineSha: approved }, integration: { status: 'pass' } });
  expect(f.calls[0]?.argv[1]).toBe('install');
});

test('main 정의가 형식 오류면 일반 PR은 예외 없이 사람이 읽는 기준 실패로 끝나고 병합하지 않는다', async () => {
  f = await fixture('agent/task', { mainSource: 'version: 999\n' });
  git(f.remote, 'update-ref', 'refs/heads/agent/task', git(f.remote, 'rev-parse', `${f.head}^`));
  f.qa({ passed: true, headSha: git(f.remote, 'rev-parse', 'refs/heads/agent/task'), specRevision: 1 });
  const result = await (await open()).run({ ...f.request, qaHeadSha: git(f.remote, 'rev-parse', 'refs/heads/agent/task') });
  expect(result).toMatchObject({ kind: 'baseline_failed', task: { failStep: 'runner:baseline-install', note: expect.stringContaining('형식이 올바르지 않습니다') } });
  expect(f.calls).toEqual([]); expect(puts()).toEqual([]);
});

test('main 정의 경로가 폴더여도 승인한 「빌드·검사 정의」 Task는 폴더를 정의 파일로 바꿔 ①·②를 하고 병합한다(Codex 재리뷰 1)', async () => {
  f = await fixture('agent/task', { mainSource: 'version: 999\n', mainFolder: true });
  const approved = git(f.remote, 'rev-parse', `${f.head}:.agentwbs/pipeline.yaml`);
  const result = await (await open()).run({ ...f.request, pipelineSha: approved });
  expect(result).toMatchObject({ kind: 'merged', pipelineSha: approved, task: { status: 'pass', rejectedPaths: [] }, integration: { status: 'pass' } });
});
