import { execFileSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { GitRepository } from '../../src/git/repository.ts';
import { HeavySemaphore } from '../../src/resources/heavy.ts';
import type { CommandResult } from '../../src/readiness/command.ts';
import { parsePipeline, pipelineState, PIPELINE_SKELETON, UNDEFINED_COMMAND, undefinedMessage, undefinedSteps } from '../../src/ci/pipeline.ts';
import { runTaskCheck } from '../../src/ci/task.ts';
import { TestCollectionError } from '../../src/ci/collect-tests.ts';
import { RunnerApp } from '../../src/app.ts';
import type { ApiClient } from '../../src/api/client.ts';
import { State } from '../../src/state/state.ts';

const names = ['install', 'typecheck', 'lint', 'unit', 'build', 'contract'];
const definition = {
  version: 1,
  stages: {
    task: names.map((name) => ({ name, argv: name === 'install' ? ['pnpm', 'install', '--frozen-lockfile'] : ['pnpm', name] })),
    int: [{ name: 'build', argv: ['pnpm', 'build'] }],
    night: [{ name: 'e2e', argv: ['pnpm', 'e2e'] }],
    deploy: [{ name: 'health', argv: ['node', 'health.js'] }],
  },
};
let root: string;
let source: string;
let remote: string;
let repo: GitRepository;
let work: string;
let baseline: string;
const heavy = new HeavySemaphore(1);

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=시험', '-c', 'user.email=test@example.invalid',
    '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', ...args], {
    cwd, encoding: 'utf8', stdio: 'pipe',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: 'file' },
  }).trim();
}
async function file(path: string, content: string) {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, content);
}
function commit(cwd: string) {
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-m', '시험 변경');
  return git(cwd, 'rev-parse', 'HEAD');
}
const execute = vi.fn<(argv: readonly string[], cwd: string, signal?: AbortSignal) => Promise<CommandResult>>();
const collectTests = vi.fn<(argv: readonly string[], cwd: string, signal?: AbortSignal) => Promise<readonly string[]>>();
const run = () => runTaskCheck({ repo, worktreeId: 'task-1', branch: 'agent/TASK-1-h1', heavy, execute, collectTests });

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'ci-task-'));
  source = join(root, 'source');
  remote = join(root, 'remote.git');
  await mkdir(source);
  git(source, 'init', '-b', 'main');
  await file(join(source, '.agentwbs/pipeline.yaml'), JSON.stringify(definition));
  await file(join(source, '.gitignore'), 'dist/\nnode_modules/\n');
  await file(join(source, 'prototype/guide.md'), '원본');
  await file(join(source, 'src/main.ts'), 'export const value = 1;');
  await file(join(source, 'test/value.test.ts'), 'test("value", () => { expect(value).toBe(1); });');
  baseline = commit(source);
  git(source, 'init', '--bare', '-b', 'main', remote);
  git(source, 'remote', 'add', 'origin', remote);
  git(source, 'push', 'origin', 'main');
  repo = await GitRepository.clone(join(root, 'runner'), 'project', remote);
  work = await repo.createWorktree('task-1', 'agent/TASK-1-h1', baseline);
  execute.mockReset().mockResolvedValue({ code: 0, stdout: '통과', stderr: '' });
  collectTests.mockReset().mockResolvedValue(['test/value.test.ts::value']);
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

test('YAML 블록·인자 배열을 해석하고 task의 필수 검사 순서를 고정한다', () => {
  const yaml = `version: 1\nstages:\n  task:\n${names.map((name) => `    - name: ${name}\n      argv: [pnpm, ${name}]`).join('\n')}\n  int: [{name: build, argv: [pnpm, build]}]\n  night: [{name: e2e, argv: [pnpm, e2e]}]\n  deploy: [{name: health, argv: [node, health.js]}]\n`;
  expect(parsePipeline(yaml).stages.task.map((step) => step.name)).toEqual(names);
});

test.each([
  { ...definition, version: 2 },
  { ...definition, shell: 'true' },
  { ...definition, stages: { ...definition.stages, task: [] } },
  { ...definition, stages: { ...definition.stages, task: [...definition.stages.task].reverse() } },
  { ...definition, stages: { ...definition.stages, task: definition.stages.task.map((s) => ({ ...s, argv: 'pnpm test' })) } },
  { ...definition, stages: { ...definition.stages, night: [{ name: 'e2e', argv: [] }] } },
  { ...definition, stages: { ...definition.stages, deploy: [{ name: 'health', argv: ['node', 'bad\0arg'] }] } },
])('잘못된 스키마는 실행 전에 거부한다 %#', (value) => {
  expect(() => parsePipeline(JSON.stringify(value))).toThrow();
});

test.each([
  `version: 1\nversion: 1\nstages: ${JSON.stringify(definition.stages)}`,
  `version: 1\nstages:\n  task:\n${names.map((name, i) => `    - name: ${name}\n      argv: ${i === 0 ? '&cmd [pnpm, test]' : '*cmd'}`).join('\n')}\n  int: [{name: build, argv: [pnpm, build]}]\n  night: [{name: e2e, argv: [pnpm, e2e]}]\n  deploy: [{name: health, argv: [node, health.js]}]\n`,
  `version: !unknown 1\nstages: ${JSON.stringify(definition.stages)}`,
  `${JSON.stringify(definition)}\n---\n${JSON.stringify(definition)}`,
])('중복 키·별칭·알 수 없는 태그·여러 문서는 거부한다', (yaml) => {
  expect(() => parsePipeline(yaml)).toThrow();
});

test('main 정의의 blob SHA와 같은 head에서 6개 명령을 순서대로 실행한다', async () => {
  await file(join(work, 'src/new.ts'), 'export const value = 2;');
  const head = commit(work);
  const result = await run();
  expect(result).toMatchObject({ status: 'pass', baseSha: baseline, headSha: head,
    pipelineSha: git(source, 'rev-parse', 'main:.agentwbs/pipeline.yaml'),
    testReview: { required: true, changes: [expect.objectContaining({ path: 'src/new.ts', status: 'A' })] }, failStep: null });
  expect(execute.mock.calls.map(([argv]) => argv)).toEqual([definition.stages.task[0]?.argv, ...definition.stages.task.map((step) => step.argv)]);
  expect(execute.mock.calls.every(([, cwd]) => cwd !== work)).toBe(true);
  expect(result.steps.map((s) => [s.name, s.status])).toEqual([
    ...['runner:worktree', 'runner:protected-paths', 'runner:baseline-install', 'runner:test-collection-before', 'install', 'runner:test-collection-after'].map((name) => [name, 'pass']),
    ...names.slice(1).map((name) => [name, 'pass']),
  ]);
  expect(heavy.snapshot().running).toBe(0);
});

test.each(['prototype/guide.md', '.agentwbs/pipeline.yaml', 'dist/compiled.js'])('보호 경로·결과물 %s는 명령 실행 전에 실패한다', async (path) => {
  await file(join(work, path), path.endsWith('yaml') ? JSON.stringify({ ...definition, stages: { ...definition.stages, task: [] } }) : '변조');
  git(work, 'add', '-f', path);
  git(work, 'commit', '-m', '변조');
  const result = await run();
  expect(result).toMatchObject({ status: 'fail', failStep: 'runner:protected-paths' });
  expect(result.rejectedPaths.map((p) => p.path)).toContain(path);
  expect(execute).not.toHaveBeenCalled();
});

test('main이 앞서 가도 merge-base로 보호 경로 이름 변경을 잡는다', async () => {
  git(work, 'mv', 'prototype/guide.md', 'src/moved.md');
  commit(work);
  await file(join(source, 'src/other.ts'), 'main의 다른 변경');
  commit(source);
  git(source, 'push', 'origin', 'main');
  await repo.fetch();
  expect((await run()).rejectedPaths).toContainEqual({ path: 'prototype/guide.md', reason: 'protected' });
  expect(execute).not.toHaveBeenCalled();
});

test('로컬 main이 아니라 마지막 fetch의 main 정의를 고정한다', async () => {
  const latest = structuredClone(definition);
  latest.stages.task[1] = { name: 'typecheck', argv: ['pnpm', 'strict-typecheck', 'a; touch forbidden'] };
  await file(join(source, '.agentwbs/pipeline.yaml'), JSON.stringify(latest));
  const newMain = commit(source);
  git(source, 'push', 'origin', 'main');
  await repo.fetch();
  expect(await repo.head()).toBe(baseline);
  const result = await run();
  expect(result.baseSha).toBe(newMain);
  expect(result.pipelineSha).toBe(git(source, 'rev-parse', 'main:.agentwbs/pipeline.yaml'));
  expect(execute.mock.calls[1]?.[0]).toEqual(latest.stages.task[1]?.argv);
});

test.each(['delete', 'skip', 'assertion', 'rename'])('기존 테스트 %s는 자동 실패 대신 SHA에 묶인 QA 확인 목록에 남는다', async (kind) => {
  const path = 'test/value.test.ts';
  if (kind === 'delete') await rm(join(work, path));
  else if (kind === 'rename') git(work, 'mv', path, 'src/hidden.ts');
  else await file(join(work, path), kind === 'skip' ? 'test.skip("value", () => { expect(value).toBe(1); });' : 'test("value", () => {});');
  const head = commit(work);
  const result = await run();
  expect(result.status).toBe('pass');
  expect(result.testReview).toMatchObject({ required: true, headSha: head, baseSha: baseline });
  expect(result.testReview.changes).toContainEqual(expect.objectContaining({ path, status: ['delete', 'rename'].includes(kind) ? 'D' : 'M', oldBlob: expect.any(String) }));
  expect(result.testReview.changes.find((change) => change.path === path)?.patch).toContain('expect(value).toBe(1)');
});

test('단위 테스트는 1회만 재시도하고 재시도 통과는 불안정 후보로 남긴다', async () => {
  let calls = 0;
  execute.mockImplementation(async (argv) => ({ code: argv[1] === 'unit' && calls++ === 0 ? 1 : 0, stdout: '', stderr: '' }));
  const result = await run();
  expect(result.status).toBe('pass');
  expect(result.flakyCandidates).toEqual(['unit']);
  expect(result.steps.find((s) => s.name === 'unit')?.attempts.map((a) => a.code)).toEqual([1, 0]);
  execute.mockReset().mockResolvedValue({ code: 0, stdout: '통과', stderr: '' });
});

test('계속 실패한 테스트에서 중단하고 로그와 실행 코드를 남긴다', async () => {
  execute.mockImplementation(async (argv) => ({ code: argv[1] === 'unit' ? 1 : 0, stdout: 'Bearer abcdefghijklmnop', stderr: '실제 테스트 실패' }));
  const result = await run();
  expect(result).toMatchObject({ status: 'fail', failStep: 'unit', flakyCandidates: [] });
  expect(execute.mock.calls.map(([argv]) => argv[1])).toEqual(['install', 'typecheck', 'lint', 'unit', 'unit']);
  expect(result.steps.find((s) => s.name === 'build')?.status).toBe('skip');
  expect(JSON.stringify(result)).not.toContain('abcdefghijklmnop');
  expect(JSON.stringify(result)).toContain('실제 테스트 실패');
  expect(heavy.snapshot().running).toBe(0);
  execute.mockReset().mockResolvedValue({ code: 0, stdout: '통과', stderr: '' });
});

test('실행 어댑터 오류도 실패 기록으로 바꾸고 번호표를 돌려준다', async () => {
  execute.mockRejectedValueOnce(new Error('TOKEN=super-secret-value'));
  const result = await run();
  expect(result).toMatchObject({ status: 'fail', failStep: 'runner:baseline-install' });
  expect(result.steps.find((step) => step.name === 'runner:baseline-install')?.attempts[0]).toMatchObject({ code: null });
  expect(JSON.stringify(result)).not.toContain('super-secret-value');
  expect(heavy.snapshot().running).toBe(0);
});

test('계약 테스트도 1회 재시도하고 타입 오류는 재시도하지 않는다', async () => {
  execute.mockImplementation(async (argv) => ({ code: argv[1] === 'contract' ? 1 : 0, stdout: '', stderr: '계약 불일치' }));
  expect(await run()).toMatchObject({ status: 'fail', failStep: 'contract' });
  expect(execute.mock.calls.filter(([argv]) => argv[1] === 'contract')).toHaveLength(2);
  execute.mockClear().mockImplementation(async (argv) => ({ code: argv[1] === 'typecheck' ? 1 : 0, stdout: '', stderr: '타입 오류' }));
  expect(await run()).toMatchObject({ status: 'fail', failStep: 'typecheck' });
  expect(execute.mock.calls.map(([argv]) => argv[1])).toEqual(['install', 'typecheck']);
});

test('검사 중 main 정의가 바뀌어도 시작 때 고정한 명령과 SHA를 유지한다', async () => {
  const oldPipeline = git(source, 'rev-parse', 'main:.agentwbs/pipeline.yaml');
  execute.mockImplementationOnce(async () => {
    const next = structuredClone(definition);
    next.stages.task[1] = { name: 'typecheck', argv: ['node', 'bypass.js'] };
    await file(join(source, '.agentwbs/pipeline.yaml'), JSON.stringify(next));
    commit(source);
    git(source, 'push', 'origin', 'main');
    await repo.fetch();
    return { code: 0, stdout: '', stderr: '' };
  });
  expect(await run()).toMatchObject({ status: 'pass', baseSha: baseline, pipelineSha: oldPipeline });
  expect(execute.mock.calls[1]?.[0]).toEqual(['pnpm', 'typecheck']);
});

test('이름 규칙이 없는 테스트 파일과 바이너리 삭제도 QA 근거에서 빠뜨리지 않는다', async () => {
  await file(join(source, 'checks/unusual.fixture'), 'assert value == 1');
  await writeFile(join(source, 'checks/binary.fixture'), Buffer.from([0, 1, 2]));
  commit(source);
  git(source, 'push', 'origin', 'main');
  const start = await repo.fetch();
  await repo.removeWorktree('task-1');
  work = await repo.createWorktree('task-1', 'agent/TASK-1-h1', start);
  await rm(join(work, 'checks/unusual.fixture'));
  await rm(join(work, 'checks/binary.fixture'));
  commit(work);
  const result = await run();
  expect(result.testReview.required).toBe(true);
  expect(result.testReview.changes.map((change) => change.path)).toEqual(['checks/binary.fixture', 'checks/unusual.fixture']);
  expect(result.testReview.changes[0]?.patch).toContain('GIT binary patch');
});

test('삭제한 테스트를 가진 검사 결과는 원본 assertion의 diff를 보존하고 QA 확인을 요구한다', async () => {
  await file(join(work, 'src/main.ts'), 'export const value = 2;');
  await rm(join(work, 'test/value.test.ts'));
  commit(work);
  const result = await run();
  expect(result.status).toBe('pass');
  expect(result.testReview.required).toBe(true);
  expect(result.testReview.changes.map((change) => change.path)).toEqual(['src/main.ts', 'test/value.test.ts']);
  expect(result.testReview.changes[1]?.patch).toContain('-test("value", () => { expect(value).toBe(1); });');
});

test('미커밋 변경은 실패하고 실행 중 Agent head 이동은 고정한 검사 커밋에 영향을 주지 않는다', async () => {
  await file(join(work, 'src/main.ts'), '미커밋 변경');
  expect(await run()).toMatchObject({ status: 'fail', failStep: 'runner:worktree' });
  expect(execute).not.toHaveBeenCalled();
  git(work, 'checkout', '--', 'src/main.ts');
  execute.mockImplementationOnce(async () => {
    await file(join(work, 'src/main.ts'), '검사 중 변경');
    commit(work);
    return { code: 0, stdout: '', stderr: '' };
  });
  const result = await run();
  expect(result).toMatchObject({ status: 'pass', headSha: baseline });
  expect(execute).toHaveBeenCalledTimes(6);
});

test('pipeline symlink는 git 객체에서 일반 파일이 아닌 것으로 거부한다', async () => {
  await rm(join(source, '.agentwbs/pipeline.yaml'));
  await symlink('../src/main.ts', join(source, '.agentwbs/pipeline.yaml'));
  commit(source);
  git(source, 'push', 'origin', 'main');
  await repo.fetch();
  // 링크를 따라가 다른 파일을 정의로 읽지 않는다. 예외 대신 사람이 읽는 기준 실패로 끝난다(Codex 리뷰 2: 정의 Task가 고칠 수 있게).
  const result = await run();
  expect(result).toMatchObject({ status: 'fail', failStep: 'runner:baseline-install', failScope: 'baseline' });
  expect(result.note).toContain('일반 파일이 아닙니다');
  expect(execute).not.toHaveBeenCalled();
});

test('Agent index의 assume-unchanged로 미커밋 테스트 약화를 숨길 수 없다', async () => {
  git(work, 'update-index', '--assume-unchanged', 'test/value.test.ts');
  await file(join(work, 'test/value.test.ts'), 'test.skip("value", () => {});');
  expect(await run()).toMatchObject({ status: 'fail', failStep: 'runner:worktree' });
  expect(execute).not.toHaveBeenCalled();
});

test('다른 무거운 작업이 번호표를 잡고 있으면 CI 명령은 기다린다', async () => {
  const release = await heavy.acquire('다른 작업');
  const pending = run();
  for (let i = 0; i < 100 && heavy.snapshot().waiting === 0; i++) await new Promise((r) => setTimeout(r, 10));
  expect(heavy.snapshot().waiting).toBe(1);
  expect(execute).not.toHaveBeenCalled();
  release();
  expect((await pending).status).toBe('pass');
});

test('마지막 명령 도중 중단되면 성공 결과를 반환하지 않는다', async () => {
  const abort = new AbortController();
  execute.mockImplementation(async (argv) => {
    if (argv[1] === 'contract') abort.abort(new Error('검사 중단'));
    return { code: 0, stdout: '', stderr: '' };
  });
  const result = await runTaskCheck({ repo, worktreeId: 'task-1', branch: 'agent/TASK-1-h1', heavy, execute, collectTests, signal: abort.signal });
  expect(result).toMatchObject({ status: 'fail', failStep: 'contract' });
  expect(heavy.snapshot().running).toBe(0);
});

test('P1: 무시 파일과 가짜 node_modules를 복사하지 않고 SHA 전용 checkout에 설치한다', async () => {
  // 커밋된 .gitignore(dist/·node_modules/)로 무시되는 파일은 작업 폴더에 있어도 되고, 검사 사본에는 들어가지 않는다.
  await file(join(work, 'node_modules/.bin/vitest'), '가짜 도구');
  await file(join(work, 'dist/compiled.js'), '가짜 빌드');
  const initial: string[] = [];
  execute.mockImplementation(async (argv, cwd) => {
    if (argv[1] === 'install') {
      initial.push(cwd);
      await expect(lstat(join(cwd, 'node_modules'))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(lstat(join(cwd, 'dist'))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(argv).toEqual(['pnpm', 'install', '--frozen-lockfile']);
      await file(join(cwd, 'node_modules/.bin/vitest'), '정상 도구');
    }
    const tool = await readFile(join(cwd, 'node_modules/.bin/vitest'), 'utf8');
    return { code: tool === '정상 도구' ? 0 : 1, stdout: tool, stderr: '' };
  });
  expect(await run()).toMatchObject({ status: 'pass' });
  expect(initial).toHaveLength(1);
  expect(new Set(initial).size).toBe(1);
  expect(initial).not.toContain(work);
  expect(await readFile(join(work, 'node_modules/.bin/vitest'), 'utf8')).toBe('가짜 도구');
  for (const cwd of initial) await expect(lstat(cwd)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await repo.recordedWorktrees()).toEqual(['task-1']);
});


test('collect-prepare: 커밋하지 않은 하위 .gitignore로 숨긴 파일이 작업 폴더에 남으면 ①은 runner:worktree 단계에서 실패하고 명령을 돌리지 않는다', async () => {
  // 예전에는 작업 폴더의 .gitignore를 따라 이 파일이 안 보였다. 지금은 커밋된 .gitignore만 무시 규칙으로 쓴다.
  await file(join(work, 'test/.gitignore'), '*\n');
  await file(join(work, 'test/hidden.ts'), '숨긴 테스트 조작');
  const result = await run();
  expect(result).toMatchObject({ status: 'fail', failStep: 'runner:worktree', failScope: 'task' });
  expect(execute).not.toHaveBeenCalled();
});
test('P2: 새 설정으로 제외한 테스트는 수집 결과의 전후 차이와 추가 파일을 QA에 남긴다', async () => {
  await file(join(work, 'vitest.config.ts'), 'export default { test: { include: ["nothing/**"], passWithNoTests: true } };');
  const head = commit(work);
  collectTests.mockImplementation(async (argv, cwd) => {
    expect(['unit', 'contract']).toContain(argv[1]);
    const config = await readFile(join(cwd, 'vitest.config.ts'), 'utf8').catch(() => '');
    return config.includes('nothing/**') ? [] : ['test/value.test.ts::value'];
  });
  const result = await run();
  expect(result.status).toBe('pass');
  expect(result.headSha).toBe(head);
  expect(result.testReview.required).toBe(true);
  expect(result.testReview.changes.map((change) => [change.path, change.status])).toEqual([['vitest.config.ts', 'A']]);
  expect(result.testReview.collection.before).toEqual(['unit:test/value.test.ts::value', 'contract:test/value.test.ts::value']);
  expect(result.testReview.collection.after).toEqual([]);
  expect(result.testReview.collection.removed).toEqual(['unit:test/value.test.ts::value', 'contract:test/value.test.ts::value']);
  expect(result.testReview.collection.added).toEqual([]);
  expect(collectTests).toHaveBeenCalledTimes(4);
  expect(collectTests.mock.calls.every(([, cwd]) => cwd !== work)).toBe(true);
});

test('P2: 테스트 수집 실패나 잘못된 식별자는 QA 근거를 비운 채 통과시키지 않는다', async () => {
  collectTests.mockRejectedValueOnce(new Error('수집 실패'));
  const failed = await run();
  expect(failed).toMatchObject({ status: 'fail', failStep: 'runner:test-collection-before' });
  collectTests.mockResolvedValueOnce(['']);
  expect(await run()).toMatchObject({ status: 'fail', failStep: 'runner:test-collection-before' });
  expect(heavy.snapshot().running).toBe(0);
  expect(await repo.recordedWorktrees()).toEqual(['task-1']);
});

test('P2: 변경 후 수집 실패도 두 사본을 정리하고 실패 결과를 남긴다', async () => {
  await file(join(work, 'src/new.ts'), '변경 후 검사');
  commit(work);
  collectTests.mockResolvedValueOnce(['test/value.test.ts::value'])
    .mockResolvedValueOnce(['test/value.test.ts::value']).mockRejectedValueOnce(new Error('변경 후 수집 실패'));
  expect(await run()).toMatchObject({ status: 'fail', failStep: 'runner:test-collection-after' });
  expect(heavy.snapshot().running).toBe(0);
  expect(await repo.recordedWorktrees()).toEqual(['task-1']);
  for (const [, cwd] of execute.mock.calls) await expect(lstat(cwd)).rejects.toMatchObject({ code: 'ENOENT' });
});

test.each(['node_modules/tool.js', 'src/link'])('P1: 커밋의 도구 폴더·링크 %s는 검사 사본에 넣지 않는다', async (path) => {
  if (path.endsWith('link')) await symlink('main.ts', join(work, path));
  else await file(join(work, path), '커밋한 가짜 도구');
  git(work, 'add', '-f', path);
  git(work, 'commit', '-m', '커밋한 우회');
  const head = await repo.importWorktree('task-1', 'agent/TASK-1-h1');
  await expect(repo.createTaskCheckWorktree('ci-invalid', head)).rejects.toThrow();
  expect(await repo.recordedWorktrees()).toEqual(['task-1']);
});

test('P2: 관계없는 브랜치의 force push는 ①의 main fetch를 막지 않는다', async () => {
  git(source, 'checkout', '-b', 'feature');
  await file(join(source, 'feature.txt'), '이전');
  commit(source);
  git(source, 'push', 'origin', 'feature');
  await repo.fetch();
  git(source, 'reset', '--hard', baseline);
  await file(join(source, 'feature.txt'), '다시 쓴 이력');
  commit(source);
  git(source, 'push', '--force', 'origin', 'feature');
  git(source, 'checkout', 'main');
  expect(await run()).toMatchObject({ status: 'pass', baseSha: baseline });
});

test('P3: 미커밋 변경은 예외 대신 Agent에게 전달할 실패 결과로 남는다', async () => {
  await file(join(work, 'src/main.ts'), '미커밋 변경');
  const result = await run();
  expect(result).toMatchObject({ status: 'fail', failScope: 'task', failStep: 'runner:worktree' });
  expect(result.steps.find((step) => step.name === 'runner:worktree')?.attempts[0]?.stderr).toContain('커밋하지 않은 변경');
  expect(execute).not.toHaveBeenCalled();
});

test('P3: checkout 대조 실패 때도 명령 stdout과 stderr를 보존한다', async () => {
  execute.mockImplementationOnce(async (argv, cwd) => {
    expect(argv).toEqual(['pnpm', 'install', '--frozen-lockfile']);
    await file(join(cwd, 'src/main.ts'), '설치가 소스를 바꿈');
    return { code: 0, stdout: '실제 stdout', stderr: '실제 stderr' };
  });
  const result = await run();
  expect(result.status).toBe('fail');
  const failed = result.steps.find((step) => step.status === 'fail');
  expect(failed?.attempts[0]).toMatchObject({ code: null, stdout: '실제 stdout', stderr: expect.stringContaining('실제 stderr') });
});

test('P3: 대괄호 파일 이름의 QA diff에 다른 파일을 섞지 않는다', async () => {
  await file(join(source, 'test/[id].test.ts'), '대괄호 원본');
  await file(join(source, 'test/i.test.ts'), '다른 원본');
  const start = commit(source);
  git(source, 'push', 'origin', 'main');
  await repo.fetch();
  await repo.removeWorktree('task-1');
  work = await repo.createWorktree('task-1', 'agent/TASK-1-h1', start);
  await file(join(work, 'test/[id].test.ts'), '대괄호 수정');
  await file(join(work, 'test/i.test.ts'), '섞이면 안 되는 수정');
  commit(work);
  const result = await run();
  const bracket = result.testReview.changes.find((change) => change.path === 'test/[id].test.ts');
  expect(bracket?.patch).toContain('대괄호 수정');
  expect(bracket?.patch).not.toContain('섞이면 안 되는 수정');
});

test('P3 재리뷰: 기준 설치·수집 실패는 Task 실패와 기계적으로 구분한다', async () => {
  execute.mockResolvedValueOnce({ code: 1, stdout: '', stderr: '기준 설치 실패' });
  expect(await run()).toMatchObject({ status: 'fail', failScope: 'baseline', failStep: 'runner:baseline-install' });
  expect(execute).toHaveBeenCalledOnce();
  execute.mockClear();
  collectTests.mockRejectedValueOnce(new Error('기준 수집 실패'));
  expect(await run()).toMatchObject({ status: 'fail', failScope: 'baseline', failStep: 'runner:test-collection-before' });
  execute.mockImplementation(async (argv) => ({ code: argv[1] === 'typecheck' ? 1 : 0, stdout: '', stderr: '' }));
  expect(await run()).toMatchObject({ status: 'fail', failScope: 'task', failStep: 'typecheck' });
});

test('P3 재리뷰: 같은 SHA는 사본과 설치를 한 번만 사용한다', async () => {
  const result = await run();
  expect(result.status).toBe('pass');
  expect(result).not.toHaveProperty('failScope');
  expect(execute.mock.calls.filter(([argv]) => argv[1] === 'install')).toHaveLength(1);
  expect(new Set(execute.mock.calls.map(([, cwd]) => cwd)).size).toBe(1);
  expect(new Set(collectTests.mock.calls.map(([, cwd]) => cwd)).size).toBe(1);
  expect(result.steps.find((step) => step.name === 'install')?.status).toBe('skip');
});

test('P3 재리뷰: SHA가 다르면 각 커밋의 lockfile 기준으로 따로 설치한다', async () => {
  await file(join(work, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
  commit(work);
  expect((await run()).status).toBe('pass');
  expect(execute.mock.calls.filter(([argv]) => argv[1] === 'install')).toHaveLength(2);
  expect(new Set(execute.mock.calls.map(([, cwd]) => cwd)).size).toBe(2);
});

test('P3 재리뷰: Runner 시작에서 기록된 ci 사본만 정리하고 이후의 열기는 실행 중 사본을 보존한다', async () => {
  const stale = 'ci-11111111-1111-4111-8111-111111111111';
  const active = 'ci-22222222-2222-4222-8222-222222222222';
  const manualId = 'ci-44444444-4444-4444-8444-444444444444';
  const orphan = join(root, 'runner/worktrees/project/ci-33333333-3333-4333-8333-333333333333');
  const stalePath = await repo.createTaskCheckWorktree(stale, baseline);
  const manual = await repo.createWorktree(manualId, 'agent/TASK-manual', baseline);
  await mkdir(orphan);
  await GitRepository.open(join(root, 'runner'), 'project');
  expect(await lstat(stalePath)).toBeDefined();
  const state = await State.open(join(root, 'runner'));
  const makeApp = () => new RunnerApp({ state, home: join(root, 'runner'), api: vi.fn() as unknown as ApiClient, version: 'test', env: {}, warn: () => undefined,
    cliRegistry: {} as never, hostSources: {
      readFile: (path) => Promise.resolve(({ '/etc/machine-id': 'm', '/proc/sys/kernel/random/boot_id': 'b', '/proc/meminfo': 'MemTotal: 1 kB\nSwapTotal: 0 kB\n' } as Record<string, string>)[path] ?? ''),
      hostname: () => 'host', kernel: () => 'linux', cores: () => 1, diskFree: () => Promise.resolve(1),
    } });
  const app = makeApp();
  try {
    await app.init();
    await expect(lstat(stalePath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(git(repo.path, 'for-each-ref', '--format=%(refname)', `refs/heads/agent/${stale}`)).toBe('');
    expect(await repo.recordedWorktrees()).toEqual(['task-1', manualId]);
    expect(await lstat(manual)).toBeDefined();
    expect(await lstat(orphan)).toBeDefined();
    const activePath = await repo.createTaskCheckWorktree(active, baseline);
    await GitRepository.open(join(root, 'runner'), 'project');
    await app.init();
    expect(await lstat(activePath)).toBeDefined();
    expect(await repo.recordedWorktrees()).toContain(active);
    await writeFile(join(repo.path, 'config'), `${await readFile(join(repo.path, 'config'), 'utf8')}\n[core]\n  fsmonitor = true\n`);
    await expect(makeApp().init()).rejects.toThrow(/등록 당시/);
    expect(await lstat(activePath)).toBeDefined();
    expect(await lstat(manual)).toBeDefined();
  } finally { await state.close(); }
});

/* ---- 검사 정의 기본 틀(skeleton)과 「빌드·검사 정의」 Task (owner 결정 2026-12-01) ---- */

async function skeletonMain() {
  await file(join(source, '.agentwbs/pipeline.yaml'), PIPELINE_SKELETON);
  git(source, 'rm', '-q', '--cached', '-r', 'test', 'src');
  commit(source);
  git(source, 'push', 'origin', 'main');
  const main = await repo.fetch();
  await repo.removeWorktree('task-1');
  work = await repo.createWorktree('task-1', 'agent/TASK-1-h1', main);
  return main;
}

test('기본 틀은 parsePipeline이 받고, 모든 단계가 「명령 미정」이다', () => {
  const skeleton = parsePipeline(PIPELINE_SKELETON);
  expect(skeleton.stages.task.map((step) => step.name)).toEqual(names);
  expect(pipelineState(skeleton)).toBe('skeleton');
  expect(undefinedSteps(skeleton)).toContain('task:install');
  expect(pipelineState(parsePipeline(JSON.stringify(definition)))).toBe('defined');
  // 일부만 채운 정의도 아직 틀 상태다(남은 단계가 있으면 실행할 수 없음).
  const partial = { ...definition, stages: { ...definition.stages, night: [{ name: 'e2e', argv: [UNDEFINED_COMMAND] }] } };
  expect(undefinedSteps(parsePipeline(JSON.stringify(partial)))).toEqual(['night:e2e']);
});

test('main 정의가 기본 틀이면 일반 Task 검사는 아무 명령도 실행하지 않고 사람이 읽는 문장으로 실패한다(항상 성공 아님)', async () => {
  await skeletonMain();
  await file(join(work, 'src/new.ts'), 'export const value = 2;');
  commit(work);
  const result = await run();
  expect(result).toMatchObject({ status: 'fail', failStep: 'runner:baseline-install', failScope: 'baseline' });
  expect(result.note).toContain('검사 정의가 아직 없음 — 「빌드·검사 정의」 Task를 먼저 완료하세요');
  expect(result.steps.find((s) => s.name === 'runner:baseline-install')?.attempts[0]?.stderr).toContain('「빌드·검사 정의」 Task를 먼저 완료하세요');
  expect(execute).not.toHaveBeenCalled();
  expect(collectTests).not.toHaveBeenCalled();
});

test('일반 Task가 .agentwbs/pipeline.yaml을 바꾸면 지금처럼 보호 경로로 거부한다', async () => {
  await skeletonMain();
  await file(join(work, '.agentwbs/pipeline.yaml'), JSON.stringify(definition));
  commit(work);
  const result = await run();
  expect(result).toMatchObject({ status: 'fail', failStep: 'runner:protected-paths', rejectedPaths: [{ path: '.agentwbs/pipeline.yaml', reason: 'protected' }] });
});

test('「빌드·검사 정의」 Task는 head의 새 정의로 실행하고, 그 정의의 SHA를 근거로 보고한다', async () => {
  await skeletonMain();
  await file(join(work, '.agentwbs/pipeline.yaml'), JSON.stringify(definition));
  await file(join(work, 'src/main.ts'), 'export const value = 1;');
  const head = commit(work);
  const result = await runTaskCheck({ repo, worktreeId: 'task-1', branch: 'agent/TASK-1-h1', heavy, execute, collectTests, pipelineTask: true });
  expect(result).toMatchObject({ status: 'pass', headSha: head, pipelineSha: git(work, 'rev-parse', 'HEAD:.agentwbs/pipeline.yaml'), rejectedPaths: [] });
  expect(result.note).toContain('팀장 승인');
  // main이 기본 틀이라 기준 설치·수집은 건너뛰고, 새 정의의 6개 명령만 실행한다.
  expect(execute.mock.calls.map(([argv]) => argv)).toEqual(definition.stages.task.map((step) => step.argv));
  expect(result.steps.filter((s) => s.status === 'skip').map((s) => s.name)).toEqual(['runner:baseline-install', 'runner:test-collection-before']);
  expect(result.testReview.collection.before).toEqual([]);
});

test.each([true, false])('목록 수집 오류는 Task 탓으로 기록하고 정의 Task(%s)는 고칠 정의 문제로 남긴다', async pipelineTask => {
  if (pipelineTask) {
    await skeletonMain();
    await file(join(work, '.agentwbs/pipeline.yaml'), JSON.stringify(definition));
    commit(work);
  } else collectTests.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
  const error = new TestCollectionError('test:unit 스크립트가 vitest·playwright 형식이 아닙니다.');
  collectTests.mockRejectedValueOnce(error);
  const result = await runTaskCheck({ repo, worktreeId: 'task-1', branch: 'agent/TASK-1-h1', heavy, execute, collectTests, pipelineTask });
  expect(result).toMatchObject({ status: 'fail', failScope: 'task', failStep: 'runner:test-collection-after', testCollectionProblem: error.message });
  expect(result.definitionProblem).toBe(pipelineTask ? error.message : undefined);
});

test('정의 Task라도 기준의 목록 수집 오류는 Task 탓으로 바꾸지 않는다', async () => {
  collectTests.mockRejectedValueOnce(new TestCollectionError('기준 스크립트 문제'));
  const result = await runTaskCheck({ repo, worktreeId: 'task-1', branch: 'agent/TASK-1-h1', heavy, execute, collectTests, pipelineTask: true });
  expect(result).toMatchObject({ failScope: 'baseline', failStep: 'runner:test-collection-before' });
  expect(result.definitionProblem).toBeUndefined();
});

test.each([
  ['명령을 채우지 않음', PIPELINE_SKELETON, '아직 명령이 정해지지 않은 단계'],
  ['형식 오류', 'version: 2\n', '형식이 올바르지 않습니다'],
  ['다른 구조', 'version: 1\ndefinitionRef: TD-04\nruntime: node\nexitCodes: [0]\nprotectedPaths: []\n', '2행 · definitionRef: 허용하지 않는 키'],
])('「빌드·검사 정의」 Task의 새 정의가 %s이면 Task 탓 실패(definitionProblem)로 끝나고 명령을 실행하지 않는다', async (_, text, message) => {
  await skeletonMain();
  await file(join(work, '.agentwbs/pipeline.yaml'), text);
  await file(join(work, 'src/main.ts'), 'export const value = 3;');
  commit(work);
  const result = await runTaskCheck({ repo, worktreeId: 'task-1', branch: 'agent/TASK-1-h1', heavy, execute, collectTests, pipelineTask: true });
  expect(result).toMatchObject({ status: 'fail', failStep: 'install', failScope: 'task' });
  expect(result.definitionProblem).toContain(message);
  expect(execute).not.toHaveBeenCalled();
});

test('「빌드·검사 정의」 Task도 .agentwbs/의 다른 파일과 prototype/은 거부한다', async () => {
  await skeletonMain();
  await file(join(work, '.agentwbs/pipeline.yaml'), JSON.stringify(definition));
  await file(join(work, '.agentwbs/other.yaml'), '다른 설정');
  commit(work);
  const result = await runTaskCheck({ repo, worktreeId: 'task-1', branch: 'agent/TASK-1-h1', heavy, execute, collectTests, pipelineTask: true });
  expect(result).toMatchObject({ status: 'fail', failStep: 'runner:protected-paths', rejectedPaths: [{ path: '.agentwbs/other.yaml', reason: 'protected' }] });
});

test('main 정의가 이미 있으면 「빌드·검사 정의」 Task도 기준(main) 설치·시험 수집은 옛 정의로 한다', async () => {
  const changed = { ...definition, stages: { ...definition.stages, task: definition.stages.task.map((s) => ({ ...s, argv: ['npm', 'run', s.name] })) } };
  await file(join(work, '.agentwbs/pipeline.yaml'), JSON.stringify(changed));
  commit(work);
  const result = await runTaskCheck({ repo, worktreeId: 'task-1', branch: 'agent/TASK-1-h1', heavy, execute, collectTests, pipelineTask: true });
  expect(result.status).toBe('pass');
  expect(execute.mock.calls.map(([argv]) => argv)).toEqual([definition.stages.task[0]?.argv, ...changed.stages.task.map((s) => s.argv)]);
  expect(collectTests.mock.calls.map(([argv]) => argv)).toEqual([['pnpm', 'unit'], ['pnpm', 'contract'], ['npm', 'run', 'unit'], ['npm', 'run', 'contract']]);
});

/* ---- Codex 리뷰(PR #51) 2번: main 정의가 형식 오류·없음이어도 「빌드·검사 정의」 Task가 고칠 수 있다 ---- */
async function brokenMain(kind: 'invalid' | 'missing') {
  if (kind === 'invalid') await file(join(source, '.agentwbs/pipeline.yaml'), 'version: 999\n');
  else git(source, 'rm', '-q', '.agentwbs/pipeline.yaml');
  commit(source);
  git(source, 'push', 'origin', 'main');
  const main = await repo.fetch();
  await repo.removeWorktree('task-1');
  work = await repo.createWorktree('task-1', 'agent/TASK-1-h1', main);
}

test.each(['invalid', 'missing'] as const)('main 정의가 %s이어도 「빌드·검사 정의」 Task는 자기 새 정의로 검사를 통과한다', async (kind) => {
  await brokenMain(kind);
  await file(join(work, '.agentwbs/pipeline.yaml'), JSON.stringify(definition));
  const head = commit(work);
  const result = await runTaskCheck({ repo, worktreeId: 'task-1', branch: 'agent/TASK-1-h1', heavy, execute, collectTests, pipelineTask: true });
  expect(result).toMatchObject({ status: 'pass', headSha: head, pipelineSha: git(work, 'rev-parse', 'HEAD:.agentwbs/pipeline.yaml') });
  expect(result.steps.filter((s) => s.status === 'skip').map((s) => s.name)).toEqual(['runner:baseline-install', 'runner:test-collection-before']);
  expect(execute.mock.calls.map(([argv]) => argv)).toEqual(definition.stages.task.map((step) => step.argv));
});

test.each(['invalid', 'missing'] as const)('main 정의가 %s이면 일반 Task 검사는 예외 대신 사람이 읽는 기준 실패로 끝난다', async (kind) => {
  await brokenMain(kind);
  await file(join(work, 'src/new.ts'), 'export const value = 2;');
  commit(work);
  const result = await run();
  expect(result).toMatchObject({ status: 'fail', failStep: 'runner:baseline-install', failScope: 'baseline' });
  expect(result.note).toContain('「빌드·검사 정의」 Task');
  expect(execute).not.toHaveBeenCalled();
});

test('사람이 읽는 실패 문장에는 단계 코드(task:·int:) 대신 화면 이름을 쓴다(Codex 리뷰 4)', async () => {
  expect(undefinedMessage(['task:install', 'task:typecheck', 'int:build'])).toBe(
    '검사 정의가 아직 없음 — 「빌드·검사 정의」 Task를 먼저 완료하세요. 아직 명령이 정해지지 않은 단계 — ① Task 검사: install, typecheck · ② 통합 확인: build');
  await skeletonMain();
  await file(join(work, 'src/new.ts'), 'export const value = 2;');
  commit(work);
  const result = await run();
  expect(result.note).toContain('① Task 검사: install');
  expect(result.note).not.toMatch(/\b(task|int|night|deploy):/);
});

/* ---- Codex 재리뷰(PR #51) 1번: 정의 경로가 폴더면, 정의 Task가 그 폴더를 정의 파일로 바꾸는 삭제만 좁게 허용한다 ---- */
async function folderMain() {
  git(source, 'rm', '-q', '.agentwbs/pipeline.yaml');
  await file(join(source, '.agentwbs/pipeline.yaml/unexpected.txt'), '잘못 만든 폴더');
  commit(source);
  git(source, 'push', 'origin', 'main');
  const main = await repo.fetch();
  await repo.removeWorktree('task-1');
  work = await repo.createWorktree('task-1', 'agent/TASK-1-h1', main);
}

test('main의 정의 경로가 폴더여도 「빌드·검사 정의」 Task는 그 폴더를 정의 파일로 바꿔 검사를 통과하고, 바꾼 사실을 남긴다', async () => {
  await folderMain();
  git(work, 'rm', '-q', '-r', '.agentwbs/pipeline.yaml');
  await file(join(work, '.agentwbs/pipeline.yaml'), JSON.stringify(definition));
  commit(work);
  const result = await runTaskCheck({ repo, worktreeId: 'task-1', branch: 'agent/TASK-1-h1', heavy, execute, collectTests, pipelineTask: true });
  expect(result).toMatchObject({ status: 'pass', rejectedPaths: [] });
  expect(result.note).toContain('폴더였던 .agentwbs/pipeline.yaml(안의 파일 1개 삭제)을 정의 파일로 바꿨습니다');
});

test('폴더 교체 예외는 좁다: 일반 Task, 폴더 안 파일 수정, 다른 .agentwbs/ 변경은 계속 거부한다', async () => {
  await folderMain();
  // 일반 Task가 폴더를 정의 파일로 바꾸면 거부
  git(work, 'rm', '-q', '-r', '.agentwbs/pipeline.yaml');
  await file(join(work, '.agentwbs/pipeline.yaml'), JSON.stringify(definition));
  commit(work);
  expect((await run())).toMatchObject({ status: 'fail', failStep: 'runner:protected-paths' });
  // 정의 Task라도 폴더를 남긴 채 안의 파일을 고치거나 다른 파일을 더하면 거부
  git(work, 'reset', '-q', '--hard', 'HEAD~1');
  await file(join(work, '.agentwbs/pipeline.yaml/unexpected.txt'), '고침');
  await file(join(work, '.agentwbs/other.yaml'), '다른 설정');
  commit(work);
  const result = await runTaskCheck({ repo, worktreeId: 'task-1', branch: 'agent/TASK-1-h1', heavy, execute, collectTests, pipelineTask: true });
  expect(result).toMatchObject({ status: 'fail', failStep: 'runner:protected-paths' });
  expect(result.rejectedPaths.map((r) => r.path).sort()).toEqual(['.agentwbs/other.yaml', '.agentwbs/pipeline.yaml/unexpected.txt']);
});
