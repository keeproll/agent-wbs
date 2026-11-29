export class RunnerGroupError extends Error {
  constructor() { super('Runner 그룹 갱신 필요: Agent 그룹 추가 후 새 로그인과 사용자 서비스 관리자를 다시 시작하세요.'); }
}

/** Linux chmod는 호출자가 소속되지 않은 그룹의 setgid를 오류 없이 지울 수 있다. */
export function assertRunnerGroup(gid: number): void {
  if (process.getgid?.() !== gid && !process.getgroups?.().includes(gid)) throw new RunnerGroupError();
}
