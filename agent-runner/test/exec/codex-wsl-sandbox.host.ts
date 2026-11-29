// bwrap 2026-11-29: Agent 계정의 Codex sandbox가 「bwrap: Can't mkdir parents for /mnt/wslg/distro: Permission denied」로 시작부터 실패한 원인 재현과 수정 확인.
//
// 유료 호출 없음(`codex sandbox`만 쓴다. 모델·로그인을 쓰지 않는다). sudo 없음. Runner 계정 그대로 돈다.
// - 원인: Codex(0.172.0)는 WSL에서 `/mnt/wslg/distro`(배포판 루트의 중복 보기)를 `--tmpfs`로 가린다. bwrap은 그 자리를 찾으려고 `/mnt`를 지나가야 한다.
//   격리 설치는 Agent 계정에게 `/mnt` 접근을 막아 두었다(ACL u:awbs-agent:---). 그래서 Agent 계정에서는 bwrap이 그 자리를 찾지 못해 끝난다.
// - 재현: 바깥 bwrap으로 `/mnt` 자리에 「이 계정이 지나갈 수 없는 폴더」(root 0700 `/root`)를 덮는다. Agent 계정이 보는 `/mnt`와 같은 조건이다.
// - 수정: 권한 프로필로 `/mnt`를 읽기 금지하면 Codex가 `/mnt` 전체를 `--tmpfs`로 가리고 WSLg 마스크는 만들지 않는다(조상이 이미 가려짐).
// 실제 Agent 계정 확인은 dedicated-scope.host.ts의 「작업 폴더 삭제」 시험(입력 sandbox 단계)이 한다.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, expect, test } from 'vitest';
import { AGENT_ROOT, DEDICATED_FLAGS, DEDICATED_READ_ONLY_FLAGS } from '../../src/cli/dedicated-user.ts';
import { hostArchive } from './host-evidence.ts';

const CODEX = join(AGENT_ROOT, 'cli', 'codex', 'current', 'bin', 'codex');
const BWRAP = '/usr/bin/bwrap';
const WSLG_DISTRO = '/mnt/wslg/distro';
/** WSLg 중복 루트: `/mnt/wslg/distro`가 `/`와 같은 파일 시스템 루트다(Codex `wslg::is_duplicate_root`와 같은 판정). */
const duplicateRoot = (() => {
  try {
    const a = statSync(WSLG_DISTRO), b = statSync('/');
    return a.isDirectory() && a.dev === b.dev && a.ino === b.ino;
  } catch { return false; }
})();
/** 이 계정이 지나갈 수 없는 폴더(root 소유 0700). Agent 계정이 보는 `/mnt` 자리에 덮는다. */
const BLOCKED = '/root';
const blockedForMe = (() => { try { statSync(join(BLOCKED, '.')); return spawnSync('ls', [BLOCKED]).status !== 0; } catch { return true; } })();
const ready = existsSync(CODEX) && existsSync(BWRAP) && duplicateRoot && process.getuid?.() !== 0 && blockedForMe;
const facts: Record<string, unknown> = { at: new Date().toISOString(), ready, duplicateRoot, paidCalls: 0 };
const archive = await hostArchive();
afterAll(async () => { await writeFile(join(archive, 'codex-wsl-sandbox-facts.json'), JSON.stringify(facts, null, 2) + '\n'); });

/** Runner가 실제로 넘기는 Codex 권한 옵션(전용 계정 계층). 시험이 따로 적지 않고 같은 출처에서 가져온다. */
const workspaceFlags = [...DEDICATED_FLAGS.Codex];
// 읽기 전용 실행의 실제 옵션 순서(args.ts `codexReadOnly`): 계층 옵션 → sandbox_mode="read-only" → 읽기 전용 프로필. 순서는 단위 시험이 본다.
const readOnlyFlags = [...workspaceFlags, '-c', 'sandbox_mode="read-only"', ...DEDICATED_READ_ONLY_FLAGS.Codex];
/** 안쪽 명령: 입력 읽기 + Windows 드라이브·WSLg 중복 루트·Windows 실행 통로가 안 보이는지 표시를 찍는다. */
const PROBE = [
  'cat input.txt',
  'ls /mnt/c >/dev/null 2>&1 && echo MNT_C_OPEN || echo MNT_C_DENIED',
  `ls ${WSLG_DISTRO} >/dev/null 2>&1 && echo WSLG_OPEN || echo WSLG_DENIED`,
  'test -e /mnt/c/Windows/System32/cmd.exe && echo CMD_EXE_VISIBLE || echo CMD_EXE_HIDDEN',
  'echo "WSL_SOCKETS=$(ls -A /run/WSL 2>/dev/null | wc -l)"',
].join('; ');

interface Outcome { code: number | null; stdout: string; stderr: string; bwrapArgs: string[] }
/**
 * `codex sandbox`를 띄우고, 도는 동안 Codex가 만든 bwrap 프로세스의 인자를 /proc에서 읽는다(같은 계정이라 읽힌다).
 * `cover`면 바깥 bwrap으로 `/mnt` 자리를 지나갈 수 없는 폴더로 덮는다.
 */
async function sandbox(dir: string, flags: readonly string[], cover: boolean): Promise<Outcome> {
  const inner = [CODEX, '-c', 'check_for_update_on_startup=false', ...flags, 'sandbox', '--', 'sh', '-c', `${PROBE}; sleep 1`];
  const [file, ...args] = cover ? [BWRAP, '--dev-bind', '/', '/', '--bind', BLOCKED, '/mnt', '--', ...inner] : inner;
  const child = spawn(file ?? '', args, { cwd: dir, env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: dir, LANG: 'C.UTF-8' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const out: Buffer[] = [], err: Buffer[] = [];
  child.stdout.on('data', (b: Buffer) => out.push(b));
  child.stderr.on('data', (b: Buffer) => err.push(b));
  let bwrapArgs: string[] = [];
  const done = new Promise<number | null>((resolve) => child.on('close', resolve));
  // Codex가 띄운 bwrap(인자에 codex-linux-sandbox가 있는 것)을 찾는다. 시작 전에 끝나면(실패) 빈 목록이다.
  for (let i = 0; i < 100 && child.exitCode === null && bwrapArgs.length === 0; i++) {
    const pids = spawnSync('pgrep', ['-u', String(process.getuid?.()), '-f', 'codex-linux-sandbox'], { encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean);
    for (const pid of pids) {
      const argv = (await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '')).split('\0');
      if (argv.includes('--argv0') && argv.some((a) => a.includes(dir))) bwrapArgs = argv;
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  const code = await done;
  return { code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), bwrapArgs };
}

async function workdir(): Promise<string> {
  const dir = await mkdtemp(join(process.env.AWBS_TEST_TMP ?? tmpdir(), 'codex-wsl-'));
  await writeFile(join(dir, 'input.txt'), 'host input\n');
  return dir;
}

test.runIf(ready)('재현: /mnt를 지나갈 수 없으면 sandbox_mode만 쓴 옛 옵션은 운영과 같은 bwrap 오류로 시작하지 못한다', async () => {
  const dir = await workdir();
  try {
    const r = await sandbox(dir, ['-c', 'sandbox_mode="read-only"'], true);
    facts.oldFlagsCovered = { code: r.code, stderr: r.stderr };
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain(`Can't mkdir parents for ${WSLG_DISTRO}: Permission denied`);
    expect(r.stdout).not.toContain('host input');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test.runIf(ready)('수정: 같은 조건에서 Runner의 실제 권한 옵션(작업·읽기 전용)은 입력을 읽고, /mnt·Windows 실행 통로는 sandbox 안에서 보이지 않는다', async () => {
  for (const [name, flags] of [['workspace', workspaceFlags], ['read-only', readOnlyFlags]] as const) {
    const dir = await workdir();
    try {
      const r = await sandbox(dir, flags, true);
      facts[`newFlagsCovered:${name}`] = { code: r.code, stdout: r.stdout, stderr: r.stderr, bwrapMasks: masks(r.bwrapArgs) };
      // HOME이 임시 폴더라 Codex가 PATH 별칭을 못 만든다는 경고는 괜찮다. bwrap 오류만 없어야 한다.
      expect(r.stderr).not.toContain('bwrap:');
      expect(r.code).toBe(0);
      expect(r.stdout).toContain('host input');
      for (const mark of ['MNT_C_DENIED', 'WSLG_DENIED', 'CMD_EXE_HIDDEN', 'WSL_SOCKETS=0']) expect(r.stdout).toContain(mark);
      // bwrap은 /mnt 전체를 가리고 /mnt/wslg/distro 자리는 찾지 않는다.
      expect(r.bwrapArgs).not.toContain(WSLG_DISTRO);
      expect(masks(r.bwrapArgs)).toEqual(expect.arrayContaining(['/mnt', '/run/WSL']));
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
});

test.runIf(ready)('덮지 않은 Runner 계정(OS로는 /mnt/c를 읽을 수 있음)에서도 Codex sandbox 안에서는 /mnt/c가 막힌다: OS 권한과 별개인 두 번째 울타리', async () => {
  const dir = await workdir();
  try {
    expect(spawnSync('ls', ['/mnt/c'], { stdio: 'ignore' }).status).toBe(0);
    const r = await sandbox(dir, workspaceFlags, false);
    facts.newFlagsRunner = { code: r.code, stdout: r.stdout, stderr: r.stderr, bwrapMasks: masks(r.bwrapArgs) };
    expect(r.code).toBe(0);
    for (const mark of ['host input', 'MNT_C_DENIED', 'WSLG_DENIED', 'CMD_EXE_HIDDEN', 'WSL_SOCKETS=0']) expect(r.stdout).toContain(mark);
    expect(r.bwrapArgs).not.toContain(WSLG_DISTRO);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test.runIf(!ready)('WSLg·Codex 설치본·bwrap이 없는 PC: 시험을 건너뛰었음을 기록한다', () => {
  facts.skipped = { codex: existsSync(CODEX), bwrap: existsSync(BWRAP), duplicateRoot, blockedForMe };
  expect(ready).toBe(false);
});

/** bwrap 인자에서 `--tmpfs <경로>`로 가린 경로 목록 */
function masks(args: readonly string[]): string[] {
  return args.flatMap((a, i) => (a === '--tmpfs' && args[i + 1] ? [args[i + 1] ?? ''] : []));
}
