import { lstat, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { AGENT_USER } from '../cli/dedicated-user.ts';
import { inputPermissions } from '../git/input-permissions.ts';
import type { ReadinessItem } from './checks.ts';
import type { RunCommand } from './command.ts';

/** POSIX는 owner → 소속 그룹 → other 순으로 한 칸만 적용한다. */
export function agentMode(info: { uid: number; gid: number; mode: number }, uid: number, groups: readonly number[]): number {
  return (info.mode >> (info.uid === uid ? 6 : groups.includes(info.gid) ? 3 : 0)) & 7;
}

/** sudo 없이 계정·권한 비트를 확인한다. ACL·실제 접근은 래퍼 check가 별도로 확인한다. */
export async function checkInputAccess(root: string | null, run: RunCommand): Promise<Omit<ReadinessItem, 'key'>> {
  if (!root) return { status: 'ok', detail: '전용 Agent 입력 영역을 사용하지 않음' };
  try {
    const inputs = join(root, 'inputs');
    const group = (await lstat(inputs)).gid;
    if (process.getgid?.() !== group && !process.getgroups?.().includes(group)) throw new Error('Runner가 입력 그룹 소속이 아닙니다. 그룹 추가 후 사용자 서비스 관리자를 다시 시작하세요.');
    const uidResult = await run('id', ['-u', AGENT_USER]);
    const groupsResult = await run('id', ['-G', AGENT_USER]);
    if (uidResult.code !== 0 || groupsResult.code !== 0 || !/^\d+\s*$/.test(uidResult.stdout) || !/^\d+(?:\s+\d+)*\s*$/.test(groupsResult.stdout)) throw new Error('Agent 계정 UID·그룹을 확인하지 못했습니다.');
    const uid = Number(uidResult.stdout), groups = groupsResult.stdout.trim().split(/\s+/).map(Number);
    if (!groups.includes(group)) throw new Error('입력 그룹이 Agent 계정의 그룹과 다릅니다.');
    const collection = async (path: string) => {
      const info = await lstat(path);
      if (!info.isDirectory() || info.uid !== process.getuid?.() || info.gid !== group || agentMode(info, uid, groups) !== 5) throw new Error('입력 모음 폴더의 Runner 소유·Agent 읽기/통과 권한을 확인하세요.');
    };
    await collection(dirname(inputs));
    await collection(inputs);
    if (!((await lstat(inputs)).mode & 0o2000)) throw new Error('inputs 모음에 setgid가 필요합니다.');
    for (const repo of await readdir(inputs)) {
      if (repo.startsWith('.')) continue;
      const path = join(inputs, repo);
      await collection(path);
      for (const input of await readdir(path)) if (!input.startsWith('.')) await inputPermissions(join(path, input), group);
    }
    return { status: 'ok', detail: '입력 자료: Runner 소유 · Agent 그룹 읽기 전용 · 그룹 상속 확인됨' };
  } catch (error) {
    return { status: 'fail', detail: `입력 자료를 Agent가 읽을 수 없음: ${error instanceof Error ? error.message : String(error)}`,
      fix: 'Agent 설치의 Runner 그룹 소속과 입력 소유권·0440/0550 권한을 확인하세요. 기존 입력은 owner가 복구해야 합니다.' };
  }
}
