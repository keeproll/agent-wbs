// 입력 PR 표시(D1=C): prototype/만 바꾼 owner PR에 Runner가 무료 검사 뒤 agentwbs/int를 붙인다.
// 로컬 git 원격(bare)과 가짜 GitHub 서버만 쓴다. 실제 GitHub·유료 호출·명령 실행이 없다.
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { GitRepository } from '../../src/git/repository.ts';
import { createGitHubClient, type WriteOperation } from '../../src/github/client.ts';
import { failureDescription, INPUT_PR_LIMITS, INPUT_PR_SUCCESS, InputPrChecker, judgeInputPr } from '../../src/ci/integration/input-pr.ts';
import { Secret } from '../../src/security/secret.ts';
import { startFakeGitHub, type FakeGitHub } from '../fakes/github/server.ts';
import { commit, file, git } from './int-fixture.ts';

interface Pull { number: number; branch: string; fork?: boolean; base?: string; listedHead?: string }
let root: string, source: string, remote: string, repo: GitRepository, fake: FakeGitHub;
let pulls: Pull[];
let statuses: Map<string, { context: string; state: string; description: string | null }[]>;
let posted: { sha: string; state: string; description: string }[];
let guardCalls: number, guardReject: Error | null, writeOps: WriteOperation[];

const ref = (name: string) => git(remote, 'rev-parse', name);
/** source의 브랜치를 원격에 올리고, GitHub처럼 `refs/pull/<n>/head`도 맞춘다. */
function publish(pr: Pull) {
  git(source, 'push', '-f', remote, `${pr.branch}:refs/heads/${pr.branch}`);
  git(remote, 'update-ref', `refs/pull/${String(pr.number)}/head`, ref(`refs/heads/${pr.branch}`));
}
async function branch(pr: Pull, files: Record<string, string>, from = 'main') {
  git(source, 'checkout', '-B', pr.branch, from);
  for (const [path, value] of Object.entries(files)) await file(join(source, path), value);
  const sha = commit(source); git(source, 'checkout', 'main'); pulls.push(pr); publish(pr); return sha;
}
function checker() {
  const client = createGitHubClient({ repo: { owner: 'o', repo: 'r' }, token: async () => new Secret('FAKE'), baseUrl: fake.url,
    beforeWrite: async (op) => { writeOps.push(op); } });
  return new InputPrChecker({ github: client, repo, guard: async () => { guardCalls += 1; if (guardReject) throw guardReject; } });
}

beforeEach(async () => {
  root = await mkdtemp(join(process.env.AWBS_TEST_TMP ?? tmpdir(), 'ci-input-pr-'));
  source = join(root, 'source'); remote = join(root, 'remote.git'); await mkdir(source);
  git(source, 'init', '-b', 'main');
  await file(join(source, 'prototype/docs/guide.md'), '# 안내\n비밀번호 password: 설명 문장은 비밀이 아니다\n');
  await file(join(source, 'src/app.ts'), 'export {};\n');
  commit(source);
  git(source, 'clone', '--bare', source, remote);
  repo = await GitRepository.clone(join(root, 'runner'), 'project', remote);
  pulls = []; statuses = new Map(); posted = []; guardCalls = 0; guardReject = null; writeOps = [];
  fake = await startFakeGitHub('FAKE');
  fake.on('GET /repos/o/r/pulls', (req) => {
    expect(req.query).toMatchObject({ state: 'open', base: 'main' });
    return { body: pulls.map((p) => ({ number: p.number, state: 'open', merge_commit_sha: null, html_url: null,
      head: { ref: p.branch, sha: p.listedHead ?? ref(`refs/pull/${String(p.number)}/head`), repo: { full_name: p.fork ? 'someone/r' : 'o/r' } },
      base: { ref: p.base ?? 'main', sha: ref('refs/heads/main') } })) };
  });
  fake.on('GET /repos/o/r/commits/:sha/statuses', (req) => ({ body: (statuses.get(req.params?.sha ?? '') ?? []).map((s) => ({ ...s, target_url: null })) }));
  fake.on('POST /repos/o/r/statuses/:sha', (req) => {
    const sha = req.params?.sha ?? '', body = req.body as { context: string; state: string; description: string };
    posted.push({ sha, state: body.state, description: body.description });
    statuses.set(sha, [{ context: body.context, state: body.state, description: body.description }, ...(statuses.get(sha) ?? [])]);
    return { status: 201 };
  });
});
afterEach(async () => { fake.assertNoUnexpected(); await fake.close(); await rm(root, { recursive: true, force: true }); });

describe('prototype만 바꾼 PR', () => {
  test('무료 검사를 통과하면 head SHA에 agentwbs/int=success를 붙인다(서버 관문 → M4 관문)', async () => {
    const head = await branch({ number: 7, branch: 'input/guide' }, { 'prototype/docs/guide.md': '# 새 안내\n', 'prototype/uiux/a.html': '<p>a</p>' });
    const outcomes = await checker().run();
    expect(outcomes).toEqual([{ pr: 7, kind: 'marked', headSha: head, state: 'success', description: INPUT_PR_SUCCESS }]);
    expect(posted).toEqual([{ sha: head, state: 'success', description: INPUT_PR_SUCCESS }]);
    expect(guardCalls).toBe(1);
    expect(writeOps).toEqual([{ kind: 'status', sha: head, context: 'agentwbs/int' }]);
  });

  test('멱등: 같은 head는 다시 쓰지 않는다(같은 실행은 status도 읽지 않고, 재시작 뒤에는 최신 status를 보고 넘어간다)', async () => {
    const head = await branch({ number: 7, branch: 'input/guide' }, { 'prototype/docs/guide.md': '# 새 안내\n' });
    const first = checker();
    await first.run();
    const before = fake.requests.length;
    expect(await first.run()).toEqual([{ pr: 7, kind: 'skipped', reason: 'seen', headSha: head }]);
    expect(fake.requests.slice(before).map((r) => `${r.method} ${r.path}`)).toEqual(['GET /repos/o/r/pulls']);
    expect(await checker().run()).toEqual([{ pr: 7, kind: 'unchanged', headSha: head, state: 'success', description: INPUT_PR_SUCCESS }]);
    expect(posted).toHaveLength(1);
    expect(guardCalls).toBe(1);
  });

  test('owner가 손으로 붙인 표시(A안)가 최신이어도 설명이 다르면 Runner 판정을 새로 붙인다', async () => {
    const head = await branch({ number: 7, branch: 'input/guide' }, { 'prototype/docs/guide.md': '# 새 안내\n' });
    statuses.set(head, [{ context: 'agentwbs/int', state: 'success', description: 'owner 수동 확인: 설정·입력 PR' }]);
    await checker().run();
    expect(posted).toEqual([{ sha: head, state: 'success', description: INPUT_PR_SUCCESS }]);
  });

  test('커밋이 바뀌면 새 head SHA를 다시 판정한다(이전 SHA의 표시는 건드리지 않는다)', async () => {
    const pr = { number: 7, branch: 'input/guide' };
    const first = await branch(pr, { 'prototype/docs/guide.md': '# 1\n' });
    const c = checker();
    await c.run();
    git(source, 'checkout', pr.branch);
    await file(join(source, 'prototype/docs/guide.md'), `# 2\n${'ghp_'}${'a'.repeat(36)}\n`);
    const second = commit(source); git(source, 'checkout', 'main'); publish(pr);
    const outcomes = await c.run();
    expect(outcomes).toEqual([{ pr: 7, kind: 'marked', headSha: second, state: 'failure', description: failureDescription(['비밀 패턴(GitHub 토큰)(prototype/docs/guide.md)']) }]);
    expect(posted.map((p) => [p.sha, p.state])).toEqual([[first, 'success'], [second, 'failure']]);
  });

  test('검사 실패: 금지 파일·symlink는 failure와 이유를 붙인다', async () => {
    git(source, 'checkout', '-B', 'input/bad', 'main');
    await file(join(source, 'prototype/.env'), 'A=1\n');
    await symlink('../src/app.ts', join(source, 'prototype/link.ts'));
    const head = commit(source); git(source, 'checkout', 'main');
    pulls.push({ number: 8, branch: 'input/bad' }); publish({ number: 8, branch: 'input/bad' });
    const [outcome] = await checker().run();
    expect(outcome).toMatchObject({ kind: 'marked', headSha: head, state: 'failure' });
    const description = (outcome as { description: string }).description;
    expect(description).toContain('입력 PR 검사 실패: ');
    expect(description).toContain('symlink 금지(prototype/link.ts)');
    expect(description).toContain('금지 파일(prototype/.env)');
  });
});

describe('리뷰 FIX-C 수정(git)', () => {
  test('F1 prototype/을 통째로 지우는 PR은 failure(입력 사본이 거부할 입력)', async () => {
    git(source, 'checkout', '-B', 'input/wipe', 'main');
    git(source, 'rm', '-rq', 'prototype');
    const head = commit(source); git(source, 'checkout', 'main');
    pulls.push({ number: 20, branch: 'input/wipe' }); publish({ number: 20, branch: 'input/wipe' });
    expect(await checker().run()).toEqual([{ pr: 20, kind: 'marked', headSha: head, state: 'failure', description: failureDescription(['prototype 입력 없음(prototype/)']) }]);
  });

  test('F5 중간 커밋에 넣었다가 지운 비밀도 잡는다', async () => {
    git(source, 'checkout', '-B', 'input/hist', 'main');
    await file(join(source, 'prototype/docs/guide.md'), `# 실수\nxoxb-${'1'.repeat(20)}\n`); commit(source);
    await file(join(source, 'prototype/docs/guide.md'), '# 고침\n'); const head = commit(source);
    git(source, 'checkout', 'main');
    pulls.push({ number: 21, branch: 'input/hist' }); publish({ number: 21, branch: 'input/hist' });
    expect(await checker().run()).toEqual([{ pr: 21, kind: 'marked', headSha: head, state: 'failure',
      description: failureDescription(['중간 커밋 비밀 패턴(Slack 토큰)(prototype/docs/guide.md)']) }]);
  });

  test('F3 main이 앞으로 가면 같은 head도 다시 판정한다(섞임 → prototype만)', async () => {
    // main 후보 A(src 변경) 위에서 prototype만 바꾼 PR. main이 A 전이면 섞임, A로 오면 prototype만이다.
    git(source, 'checkout', '-B', 'next', 'main');
    await file(join(source, 'src/future.ts'), 'export {};\n'); const a = commit(source);
    const pr = { number: 22, branch: 'input/ahead' };
    await branch(pr, { 'prototype/a.md': 'a' }, 'next');
    const c = checker();
    expect(await c.run()).toMatchObject([{ pr: 22, kind: 'skipped', reason: 'not_input' }]);
    expect(await c.run()).toMatchObject([{ pr: 22, kind: 'skipped', reason: 'seen' }]);
    git(remote, 'update-ref', 'refs/heads/main', a);
    expect(await c.run()).toMatchObject([{ pr: 22, kind: 'marked', state: 'success' }]);
  });

  test('F4 가린 설명도 재시작 뒤 멱등(같은 failure를 다시 쓰지 않는다)', async () => {
    const head = await branch({ number: 23, branch: 'input/masked' }, { 'prototype/password=hunter2.key': 'x' });
    const [first] = await checker().run();
    expect(first).toMatchObject({ kind: 'marked', state: 'failure' });
    expect(posted[0]?.description).not.toContain('hunter2');
    expect(await checker().run()).toMatchObject([{ pr: 23, kind: 'unchanged', headSha: head }]);
    expect(await checker().run()).toMatchObject([{ pr: 23, kind: 'unchanged' }]);
    expect(posted).toHaveLength(1);
  });
});

describe('표시하지 않는 PR', () => {
  test('prototype 밖 파일이 하나라도 섞이면 표시하지 않는다(Task 흐름 소관)', async () => {
    await branch({ number: 9, branch: 'input/mixed' }, { 'prototype/docs/guide.md': '# x\n', 'src/app.ts': 'export const a = 1;\n' });
    expect(await checker().run()).toMatchObject([{ pr: 9, kind: 'skipped', reason: 'not_input' }]);
    expect(posted).toEqual([]); expect(guardCalls).toBe(0);
  });

  test('이름 변경으로 prototype 밖으로 옮겨도 섞인 것으로 본다', async () => {
    git(source, 'checkout', '-B', 'input/move', 'main');
    git(source, 'mv', 'src/app.ts', 'prototype/app.ts');
    commit(source); git(source, 'checkout', 'main');
    pulls.push({ number: 10, branch: 'input/move' }); publish({ number: 10, branch: 'input/move' });
    expect(await checker().run()).toMatchObject([{ pr: 10, kind: 'skipped', reason: 'not_input' }]);
    expect(posted).toEqual([]);
  });

  test('Task PR(agent/ 브랜치)·fork PR·main이 아닌 base는 건드리지 않는다', async () => {
    await branch({ number: 11, branch: 'agent/T-1' }, { 'prototype/a.md': 'a' });
    await branch({ number: 12, branch: 'input/fork', fork: true }, { 'prototype/b.md': 'b' });
    await branch({ number: 13, branch: 'input/dev', base: 'dev' }, { 'prototype/c.md': 'c' });
    expect((await checker().run()).map((o) => [o.pr, o.kind, 'reason' in o ? o.reason : null]))
      .toEqual([[11, 'skipped', 'agent_branch'], [12, 'skipped', 'fork'], [13, 'skipped', 'not_main']]);
    expect(posted).toEqual([]);
  });

  test('목록을 읽은 뒤 head가 움직였으면 이번에는 쓰지 않고 다음 주기에 본다', async () => {
    const pr: Pull = { number: 14, branch: 'input/race' };
    await branch(pr, { 'prototype/a.md': 'a' });
    pr.listedHead = 'f'.repeat(40);
    const c = checker();
    expect(await c.run()).toMatchObject([{ pr: 14, kind: 'skipped', reason: 'head_moved' }]);
    delete pr.listedHead;
    expect(await c.run()).toMatchObject([{ pr: 14, kind: 'marked', state: 'success' }]);
  });
});

describe('연결 실패·관문 거부', () => {
  test('PR 목록 조회가 실패하면 아무것도 쓰지 않고 던진다', async () => {
    await branch({ number: 7, branch: 'input/guide' }, { 'prototype/a.md': 'a' });
    fake.on('GET /repos/o/r/pulls', () => ({ status: 502, body: { message: 'bad gateway' } }));
    await expect(checker().run()).rejects.toThrow(/GET pulls/);
    expect(posted).toEqual([]); expect(guardCalls).toBe(0);
  });

  test('서버 관문(EXTERNAL_WRITE_BLOCKED)이 거부하면 status를 보내지 않고, 다음 주기에 다시 판정한다', async () => {
    const head = await branch({ number: 7, branch: 'input/guide' }, { 'prototype/a.md': 'a' });
    guardReject = new Error('EXTERNAL_WRITE_BLOCKED');
    const c = checker();
    await expect(c.run()).rejects.toThrow('EXTERNAL_WRITE_BLOCKED');
    expect(posted).toEqual([]);
    guardReject = null;
    expect(await c.run()).toMatchObject([{ pr: 7, kind: 'marked', headSha: head }]);
  });

  test('M4 쓰기 관문(배포 키 검사)이 거부해도 보내지 않는다', async () => {
    await branch({ number: 7, branch: 'input/guide' }, { 'prototype/a.md': 'a' });
    const client = createGitHubClient({ repo: { owner: 'o', repo: 'r' }, token: async () => new Secret('FAKE'), baseUrl: fake.url,
      beforeWrite: () => Promise.reject(new Error('deploy key 확인 불가')) });
    await expect(new InputPrChecker({ github: client, repo, guard: async () => { guardCalls += 1; } }).run()).rejects.toThrow('deploy key');
    expect(posted).toEqual([]);
  });

  test('PR head를 가져오지 못하면 그 PR은 오류로 남기고 쓰지 않는다', async () => {
    pulls.push({ number: 99, branch: 'input/gone', listedHead: 'e'.repeat(40) });
    expect(await checker().run()).toMatchObject([{ pr: 99, kind: 'error' }]);
    expect(posted).toEqual([]);
  });
});

describe('judgeInputPr 한도(git 없이)', () => {
  const blob = (path: string, size: number, oid = 'a'.repeat(40)) => ({ mode: '100644', type: 'blob', oid, size, path });
  const keep = blob('prototype/keep.md', 1, 'b'.repeat(40));
  type Entry = ReturnType<typeof blob>;
  const snap = (changed: string[], entries: Entry[], history: { path: string; oid: string; size: number }[] = []) => ({ changed, entries, history });
  const lfs = (size: number) => `version https://git-lfs.github.com/spec/v1\noid sha256:${'c'.repeat(64)}\nsize ${String(size)}\n`;
  test('파일 크기·합계 한도와 LFS 포인터 형식', async () => {
    const big = INPUT_PR_LIMITS.fileBytes + 1;
    expect(await judgeInputPr(snap(['prototype/big.bin'], [blob('prototype/big.bin', big)]), async () => Buffer.alloc(0)))
      .toEqual({ input: true, failures: ['파일 20MB 초과(prototype/big.bin)'] });
    const parts = Array.from({ length: 6 }, (_, i) => blob(`prototype/f${String(i)}.bin`, INPUT_PR_LIMITS.fileBytes));
    expect(await judgeInputPr(snap(parts.map((p) => p.path), parts), async () => Buffer.alloc(0))).toEqual({ input: true, failures: ['합계 100MB 초과(120MB)'] });
    const bad = 'version https://git-lfs.github.com/spec/v1\noid sha256:xyz\nsize 1\n';
    expect(await judgeInputPr(snap(['prototype/a.png'], [blob('prototype/a.png', bad.length)]), async () => Buffer.from(bad)))
      .toEqual({ input: true, failures: ['Git LFS 포인터 형식(prototype/a.png)'] });
  });
  test('F2 LFS 포인터는 선언한 실물 크기로 파일·합계 한도를 본다', async () => {
    const tera = lfs(1_000_000_000_000);
    expect(await judgeInputPr(snap(['prototype/a.png'], [blob('prototype/a.png', tera.length)]), async () => Buffer.from(tera)))
      .toEqual({ input: true, failures: ['파일 20MB 초과(prototype/a.png)', '합계 100MB 초과(953675MB)'] });
    const ok = lfs(1024);
    expect(await judgeInputPr(snap(['prototype/a.png'], [blob('prototype/a.png', ok.length)]), async () => Buffer.from(ok))).toEqual({ input: true, failures: [] });
    const near = lfs(INPUT_PR_LIMITS.fileBytes);
    const many = Array.from({ length: 6 }, (_, i) => blob(`prototype/p${String(i)}.png`, near.length));
    expect(await judgeInputPr(snap(many.map((m) => m.path), many), async () => Buffer.from(near))).toEqual({ input: true, failures: ['합계 100MB 초과(120MB)'] });
  });
  test('F5 비밀 검사는 NUL·UTF-16·큰 글·일반 sk- 키로 생략되지 않는다', async () => {
    const token = `ghp_${'a'.repeat(36)}`;
    const cases: [string, Buffer, string][] = [
      ['NUL 앞붙임', Buffer.concat([Buffer.from([0]), Buffer.from(token)]), 'GitHub 토큰'],
      ['UTF-16', Buffer.from(`\ufeff${token}`, 'utf16le'), 'GitHub 토큰'],
      ['2MB 넘는 글', Buffer.from(`${'x'.repeat(3 * 1024 * 1024)}\n${token}\n`), 'GitHub 토큰'],
      ['일반 sk-', Buffer.from(`key=sk-${'Z'.repeat(40)}`), 'API 키'],
    ];
    for (const [name, content, label] of cases) {
      expect(await judgeInputPr(snap(['prototype/f'], [blob('prototype/f', content.length)]), async () => content), name)
        .toEqual({ input: true, failures: [`비밀 패턴(${label})(prototype/f)`] });
    }
  });
  test('F5 중간 커밋이 넣었다 지운 blob도 비밀 패턴·크기 한도를 본다(head와 같은 blob은 한 번만)', async () => {
    const head = Buffer.from('ok');
    const old = Buffer.from(`AKIA${'A'.repeat(16)}`);
    const read = async (oid: string) => (oid === 'd'.repeat(40) ? old : head);
    expect(await judgeInputPr(snap(['prototype/a.md'], [blob('prototype/a.md', 2)], [
      { path: 'prototype/a.md', oid: 'a'.repeat(40), size: 2 },
      { path: 'prototype/a.md', oid: 'd'.repeat(40), size: old.length },
      { path: 'prototype/huge.bin', oid: 'e'.repeat(40), size: INPUT_PR_LIMITS.fileBytes + 1 },
    ]), read)).toEqual({ input: true, failures: ['중간 커밋 비밀 패턴(AWS 키)(prototype/a.md)', '중간 커밋 파일 20MB 초과(prototype/huge.bin)'] });
  });
  test('F1 prototype 전체 삭제는 실패, 일부 삭제는 입력 PR이고 통과', async () => {
    expect(await judgeInputPr(snap(['prototype/old.md'], []), async () => Buffer.alloc(0))).toEqual({ input: true, failures: ['prototype 입력 없음(prototype/)'] });
    expect(await judgeInputPr(snap(['prototype/old.md'], [keep]), async () => Buffer.alloc(0))).toEqual({ input: true, failures: [] });
    expect(await judgeInputPr(snap([], []), async () => Buffer.alloc(0))).toEqual({ input: false });
  });
  test('F8 경로의 .git은 대소문자와 관계없이 거부한다', async () => {
    for (const path of ['prototype/.GIT/config', 'prototype/a/.Git/x']) {
      expect(await judgeInputPr(snap([path], [blob(path, 1), keep]), async () => Buffer.from('x')), path).toEqual({ input: true, failures: [`경로 형식(${path})`] });
    }
  });
  test('바이너리 안의 짧은 ASCII는 비밀로 보지 않는다(실제 글꼴 오탐 없음은 보고서 참고)', async () => {
    const binary = Buffer.concat([Buffer.from([0, 1, 2, 0xff]), Buffer.from('woff2 glyph names abc')]);
    expect(await judgeInputPr(snap(['prototype/font.woff2'], [blob('prototype/font.woff2', binary.length)]), async () => binary)).toEqual({ input: true, failures: [] });
  });
  test('설명은 비밀값을 가린 뒤 140자로 잘라 클라이언트가 보내는 값과 같다', () => {
    const description = failureDescription(Array.from({ length: 30 }, (_, i) => `비밀 패턴(prototype/${String(i)}.md)`));
    expect(Array.from(description)).toHaveLength(140);
    expect(description.endsWith('…')).toBe(true);
    expect(failureDescription(['금지 파일(prototype/password=hunter2.key)'])).toBe('입력 PR 검사 실패: 금지 파일(prototype/password=[REDACTED]');
  });
});
