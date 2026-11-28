import { existsSync } from 'node:fs';

/** 개발 예외는 저장소의 명시적 실행 인자만 받는다. 서비스·배포 사본은 항상 엄격하다. */
export function requiresSecureRunner(env: NodeJS.ProcessEnv, development = false): boolean {
  return !development || !['', 'development', 'test'].includes(env.NODE_ENV ?? '') ||
    env.CREDENTIALS_DIRECTORY !== undefined || env.INVOCATION_ID !== undefined ||
    !existsSync(new URL('../../../.git', import.meta.url));
}
