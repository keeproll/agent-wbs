import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { AGENT_EXEC, AGENT_ROOT, AGENT_USER, agentControl, selectIsolation } from '../src/cli/dedicated-user.ts';
import { clearScope, scopeCgroup, scopeCgroupPath, scopeEmpty } from '../src/exec/scope.ts';
import { createRunCommand, probeEnv } from '../src/readiness/command.ts';

/*
 * T-1(설계 8장): 시스템 서비스(system.slice, User=<Runner 계정>) 안에서 Agent 격리가 그대로 되는지 Runner 코드 그대로 확인한다.
 * owner가 agent-runner/deploy/install/t1-system-scope-check.sh 로 sudo systemd-run(임시 시스템 서비스) 안에서 부른다. 유료 호출 없음.
 *
 *   node scripts/service-scope-probe.ts start  <상태 파일>   격리 선택(래퍼 check + 사용자 scope 시험) → Agent 가짜 명령 하나를 scope에 띄우고 끝낸다
 *   node scripts/service-scope-probe.ts finish <상태 파일>   (Runner 재시작 흉내: 다른 서비스 실행) scope가 남아 있는지 대조 → cgroup.kill → 비었는지
 *
 * 출력은 「키=값」 줄이다. 판정은 셸 스크립트가 한다. 비밀은 다루지 않는다.
 *
 * 정리 기록(T1_LEDGER, T1_TAG): 만든 「직후」(scope는 띄우기 「전」) 정확한 이름을 이번 실행 전용 기록 파일에 한 줄씩 적는다.
 * 셸 스크립트의 정리는 이 기록에 있는 것만 지운다(시작 이후 새로 생긴 것 전부 같은 차집합·패턴 삭제는 하지 않는다).
 */
const ledger = process.env.T1_LEDGER;
const tag = process.env.T1_TAG ?? '';
const record = (kind: 'dir' | 'scope', value: string) => { if (ledger) appendFileSync(ledger, `${kind} ${value}\n`); };
const [phase, stateFile] = process.argv.slice(2);
const out = (key: string, value: unknown) => process.stdout.write(`${key}=${String(value)}\n`);
const run = createRunCommand({ env: probeEnv(process.env), timeoutMs: 30_000 });
const cfg = { user: AGENT_USER, root: AGENT_ROOT, exec: AGENT_EXEC };

async function uidOf(pid: number): Promise<number | null> {
  try { const m = /^Uid:\s+(\d+)/m.exec(await readFile(`/proc/${String(pid)}/status`, 'utf8')); return m ? Number(m[1]) : null; }
  catch { return null; }
}
async function procs(unit: string): Promise<number[]> {
  try { return (await readFile(join(scopeCgroup(unit), 'cgroup.procs'), 'utf8')).trim().split('\n').filter(Boolean).map(Number); }
  catch { return []; }
}

if (!stateFile || !['start', 'finish'].includes(phase ?? '')) {
  process.stderr.write('사용법: node scripts/service-scope-probe.ts start|finish <상태 파일>\n');
  process.exit(2);
}
out('self_cgroup', (await readFile('/proc/self/cgroup', 'utf8')).trim().replace(/^0::/, ''));
out('runner_uid', process.getuid?.());

if (phase === 'start') {
  const choice = await selectIsolation({ AWBS_AGENT_USER: AGENT_USER }, run);
  out('isolation', choice.isolation.name);
  out('isolation_reason', choice.reason ?? 'none');
  if (choice.reason || !choice.isolation.command) process.exit(1);
  // 실제 작업 폴더처럼 Agent 작업 영역 안에 만든다(isolation.md §6). ci-run은 실행마다 새 HOME(.awbs-home)을 요구한다.
  if (!/^awbs-w3-t1-[0-9]+$/.test(tag)) { process.stderr.write('T1_TAG(awbs-w3-t1-<번호>)가 필요합니다.\n'); process.exit(2); }
  const dir = await mkdtemp(join(AGENT_ROOT, 'worktrees', `${tag}-`));
  record('dir', dir);
  await chmod(dir, 0o770);
  await mkdir(join(dir, '.awbs-home'), { mode: 0o770 }); await chmod(join(dir, '.awbs-home'), 0o770);
  const launch = choice.isolation.command({ file: 'sh', args: ['-c', 'id -u; exec sleep 600'], env: { LANG: 'C.UTF-8', CI: '1' }, cwd: dir, stdin: '' });
  const unit = launch.scope ?? '';
  out('launch_file', launch.file);
  out('scope_unit', unit);
  record('scope', unit);
  const child = spawn(launch.file, launch.args, { cwd: launch.cwd, env: launch.env, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  const agentUid = await new Promise<string>((resolve) => {
    let text = '';
    const timer = setTimeout(() => resolve(''), 20_000);
    child.stdout.on('data', (b: Buffer) => { text += b.toString('utf8'); if (text.includes('\n')) { clearTimeout(timer); resolve(text.trim()); } });
    child.once('exit', () => { clearTimeout(timer); resolve(text.trim()); });
  });
  child.stdout.destroy(); child.unref();
  const members = await procs(unit);
  const uids = await Promise.all(members.map(uidOf));
  out('agent_uid_reported', agentUid || 'none');
  out('scope_path_expected', scopeCgroupPath(unit));
  out('scope_members', members.length);
  out('scope_member_uids', [...new Set(uids)].join(',') || 'none');
  await writeFile(stateFile, JSON.stringify({ unit, dir, members }) + '\n', { mode: 0o600 });
  // 일부러 정리하지 않고 끝낸다. 다음 실행(finish)이 「Runner 재시작 뒤 대조」를 한다.
} else {
  const { unit, dir, members } = JSON.parse(await readFile(stateFile, 'utf8')) as { unit: string; dir: string; members: number[] };
  const still = await procs(unit);
  out('scope_unit', unit);
  out('scope_survived_restart', still.length > 0 && members.every(pid => still.includes(pid)));
  out('scope_empty_before_kill', await scopeEmpty(unit));
  out('clear_scope', await clearScope(unit, 5_000));
  out('scope_empty_after_kill', await scopeEmpty(unit));
  const alive = (await Promise.all(members.map(uidOf))).filter(u => u !== null).length;
  out('members_alive_after_kill', alive);
  const control = agentControl(cfg, { kind: 'fix-perms', path: dir });
  const fixed = await run(control.file, control.args);
  await rm(dir, { recursive: true, force: true });
  out('workdir_removed', fixed.stdout.trim() === 'fixed');
  await rm(stateFile, { force: true });
}
