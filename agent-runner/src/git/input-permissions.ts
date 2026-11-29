import { chown, chmod, lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { assertRunnerGroup } from '../security/permissions.ts';

/** Runner 소유 입력만 다룬다. Agent가 바꿀 수 있는 작업 폴더에는 쓰지 않는다. */
export async function inputPermissions(path: string, gid: number | null, seal = false): Promise<void> {
  if (seal && gid !== null) assertRunnerGroup(gid);
  const info = await lstat(path);
  if (info.uid !== process.getuid?.() || (!info.isDirectory() && !info.isFile())) {
    throw new Error('입력 자료는 Runner 소유 일반 파일·폴더여야 합니다.');
  }
  if (info.isDirectory()) for (const name of await readdir(path)) await inputPermissions(join(path, name), gid, seal);
  const mode = info.isDirectory() ? (gid === null ? 0o555 : 0o2550) : (gid === null ? 0o444 : 0o440);
  if (seal) {
    if (gid !== null && info.gid !== gid) await chown(path, -1, gid);
    // 생성 시 mode는 umask의 영향을 받으므로 공개 전에 반드시 chmod한다.
    await chmod(path, mode);
  } else if ((info.mode & 0o777) !== (mode & 0o777) || (gid !== null && info.gid !== gid)) {
    throw new Error('입력 자료 권한 오류: Agent 그룹 읽기 전용(파일 0440·폴더 0550)이 필요합니다.');
  }
}
