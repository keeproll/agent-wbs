import { constants, closeSync, fstatSync, openSync, readFileSync } from 'node:fs';
import { scryptSync, timingSafeEqual } from 'node:crypto';

export function validateLoginPin(pin: string): void {
  if (!/^[0-9]{6}$/.test(pin)) throw new Error('로그인 PIN은 숫자 6자리여야 합니다.');
  if (/^(\d)\1{5}$/.test(pin) || /^(\d{2})\1{2}$/.test(pin) || /^(\d{3})\1$/.test(pin)
    || '012345678901234'.includes(pin) || '987654321098765'.includes(pin)
    || ['121212', '112233', '123123', '123321', '654321'].includes(pin)) {
    throw new Error('추측하기 쉬운 로그인 PIN입니다. 반복·연속 숫자를 피해 주세요.');
  }
}

export const hashLoginPin = (pin: string): string => scryptSync(pin, 'agent-wbs:owner-pin:v1', 32).toString('hex');

export function verifyLoginPin(pin: string, hash: string): boolean {
  return /^[0-9]{6}$/.test(pin) && /^[a-f0-9]{64}$/.test(hash)
    && timingSafeEqual(Buffer.from(hashLoginPin(pin), 'hex'), Buffer.from(hash, 'hex'));
}

export function loadLoginPin(env: NodeJS.ProcessEnv): string {
  if ((env.AWBS_LOGIN_PIN !== undefined) === (env.AWBS_LOGIN_PIN_FILE !== undefined)) {
    throw new Error('로그인 PIN 설정이 필요합니다. AWBS_LOGIN_PIN_FILE 또는 AWBS_LOGIN_PIN 중 하나만 지정하세요.');
  }
  let pin = env.AWBS_LOGIN_PIN ?? '';
  if (env.AWBS_LOGIN_PIN_FILE !== undefined) {
    let fd: number | undefined;
    try {
      fd = openSync(env.AWBS_LOGIN_PIN_FILE, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = fstatSync(fd);
      if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || stat.size > 7) throw new Error();
      pin = readFileSync(fd, 'utf8').replace(/\n$/, '');
    } catch {
      throw new Error('로그인 PIN 비밀 파일을 읽을 수 없습니다. 일반 파일·권한 0600·소유자·내용을 확인하세요.');
    } finally { if (fd !== undefined) closeSync(fd); }
  }
  validateLoginPin(pin);
  return hashLoginPin(pin);
}
