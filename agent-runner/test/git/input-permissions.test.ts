import { execFileSync } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { inputPermissions } from '../../src/git/input-permissions.ts';
import { agentMode, checkInputAccess } from '../../src/readiness/inputs.ts';
import type { RunCommand } from '../../src/readiness/command.ts';

let root: string;
const uid = process.getuid?.() ?? 1000, gid = process.getgid?.() ?? 1000;
const agentUid = uid + 1;
const run: RunCommand = (_file, args) => Promise.resolve({ code: 0, stdout: String(args[0] === '-u' ? agentUid : gid), stderr: '' });
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'input-permissions-')); });
afterEach(async () => {
  vi.restoreAllMocks();
  execFileSync('chmod', ['-R', 'u+rwX', root]);
  await rm(root, { recursive: true, force: true });
});

test.each([0o000, 0o027, 0o077])('입력 봉인: umask %s에도 Runner 소유·Agent 그룹 읽기 전용, 실행 비트 없음', async mask => {
  const input = join(root, 'input');
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { mkdir, writeFile } from 'node:fs/promises';
    import { inputPermissions } from ${JSON.stringify(new URL('../../src/git/input-permissions.ts', import.meta.url).href)};
    process.umask(${mask});
    await mkdir(${JSON.stringify(join(input, 'prototype/docs'))}, { recursive: true, mode: 0o700 });
    await writeFile(${JSON.stringify(join(input, 'prototype/docs/guide.md'))}, 'input', { mode: 0o444 });
    await inputPermissions(${JSON.stringify(input)}, ${gid}, true);
  `]);
  for (const path of [input, join(input, 'prototype'), join(input, 'prototype/docs'), join(input, 'prototype/docs/guide.md')]) {
    const info = await lstat(path);
    expect(info.uid).toBe(uid);
    expect(info.gid).toBe(gid);
    expect(info.mode & 0o7777).toBe(info.isDirectory() ? 0o2550 : 0o440);
    expect(agentMode(info, agentUid, [gid])).toBe(info.isDirectory() ? 5 : 4);
    expect(agentMode(info, agentUid, [gid]) & 2).toBe(0);
    expect(agentMode(info, agentUid, [gid + 1])).toBe(0);
  }
  await expect(inputPermissions(input, gid)).resolves.toBeUndefined();
});

test('POSIX owner 우선·주/보조 그룹·other 계산: 운영 0400은 Agent가 못 읽는다', () => {
  const info = { uid, gid, mode: 0o400 };
  expect(agentMode(info, agentUid, [gid])).toBe(0);
  expect(agentMode({ ...info, mode: 0o040 }, uid, [gid])).toBe(0);
  expect(agentMode({ ...info, mode: 0o440 }, agentUid, [9, gid])).toBe(4);
  expect(agentMode({ ...info, mode: 0o444 }, agentUid, [gid + 1])).toBe(4);
});

test('상속이 끊긴 기존 gid도 Agent 그룹으로 맞춘다', async () => {
  const group = process.getgroups?.().find(value => value !== gid);
  if (group === undefined) return;
  const input = join(root, 'input'), file = join(input, 'guide.md');
  await mkdir(input); await writeFile(file, 'input');
  await inputPermissions(input, group, true);
  expect((await lstat(file)).gid).toBe(group);
  expect((await lstat(input)).gid).toBe(group);
});

test('심볼릭 링크를 따라가 봉인하거나 허용하지 않는다', async () => {
  const outside = join(root, 'outside'), input = join(root, 'input');
  await writeFile(outside, 'secret'); await mkdir(input); await symlink(outside, join(input, 'link'));
  await expect(inputPermissions(input, gid, true)).rejects.toThrow('일반 파일');
  expect((await lstat(outside)).mode & 0o200).toBe(0o200);
});

test('준비 점검은 기존 0400 입력·쓰기 가능 입력·누락된 Runner 그룹을 실패시킨다', async () => {
  const input = join(root, 'inputs/repo/v1');
  await mkdir(input, { recursive: true });
  await chmod(root, 0o750); await chmod(join(root, 'inputs'), 0o2750); await chmod(join(root, 'inputs/repo'), 0o2750);
  const file = join(input, 'guide.md'); await writeFile(file, 'input'); await inputPermissions(input, gid, true);
  expect(await checkInputAccess(root, run)).toMatchObject({ status: 'ok' });
  await chmod(file, 0o400);
  expect(await checkInputAccess(root, run)).toMatchObject({ status: 'fail' });
  await chmod(file, 0o460);
  expect(await checkInputAccess(root, run)).toMatchObject({ status: 'fail' });
  await chmod(file, 0o440);
  await chmod(join(root, 'inputs'), 0o750);
  expect(await checkInputAccess(root, run)).toMatchObject({ status: 'fail', detail: expect.stringContaining('setgid') });
  await chmod(join(root, 'inputs'), 0o2750);
  vi.spyOn(process, 'getgroups').mockReturnValue([]);
  vi.spyOn(process, 'getgid').mockReturnValue(gid + 1);
  expect(await checkInputAccess(root, run)).toMatchObject({ status: 'fail', detail: expect.stringContaining('그룹 갱신 필요') });
});

test('mode가 0440이어도 gid만 틀린 입력은 재사용 검증을 거부한다', async () => {
  const file = join(root, 'guide.md');
  await writeFile(file, 'input'); await chmod(file, 0o440);
  await expect(inputPermissions(file, gid + 99999)).rejects.toThrow('입력 자료 권한 오류');
});

test('그룹 갱신 전 봉인은 chmod·chgrp 전에 거부하고 metadata를 보존한다', async () => {
  const file = join(root, 'guide.md'); await writeFile(file, 'input');
  const before = await lstat(file, { bigint: true });
  vi.spyOn(process, 'getgid').mockReturnValue(gid + 1);
  vi.spyOn(process, 'getgroups').mockReturnValue([]);
  await expect(inputPermissions(file, gid, true)).rejects.toThrow('그룹 갱신 필요');
  const after = await lstat(file, { bigint: true });
  expect([after.mode, after.gid, after.ctimeNs]).toEqual([before.mode, before.gid, before.ctimeNs]);
});
