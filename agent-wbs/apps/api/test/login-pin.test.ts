import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { deviceTokenHash, hashLoginPin, loadLoginPin, pinSessionTag, validateLoginPin, verifyLoginPin } from '../src/platform/login-pin.ts';
import { redact } from '../src/platform/redact.ts';
import { spawnSync } from 'node:child_process';

test('비밀 PIN은 해시하고 올바른 값만 상수 시간 대조한다', () => {
  const hash = hashLoginPin('739284');
  expect(hash).not.toContain('739284');
  expect(verifyLoginPin('739284', hash)).toBe(true);
  expect(verifyLoginPin('739285', hash)).toBe(false);
  expect(verifyLoginPin('73928x', hash)).toBe(false);
});
test('세션에는 서버 비밀 키의 HMAC만 쓰고 키가 바뀌면 표시도 바뀐다', () => {
  const hash = hashLoginPin('739284');
  const tag = pinSessionTag(hash, 'a'.repeat(64));
  expect(tag).not.toBe(hash);
  expect(tag).not.toBe(pinSessionTag(hash, 'b'.repeat(64)));
  expect(() => pinSessionTag(hash, undefined)).toThrow('AWBS_SECRET_KEY');
  expect(() => pinSessionTag(hash, 'not-a-key')).toThrow('AWBS_SECRET_KEY');
});
test('기기 표식은 키별 HMAC으로 저장하고 쿠키 단독 원문도 가린다', () => {
  const token = 'device-canary-do-not-store';
  expect(deviceTokenHash(token, 'a'.repeat(64))).toMatch(/^[a-f0-9]{64}$/);
  expect(deviceTokenHash(token, 'a'.repeat(64))).not.toBe(deviceTokenHash(token, 'b'.repeat(64)));
  expect(JSON.stringify(redact({ '__Host-awbs_device': token, loginDeviceKey: token,
    text: `__Host-awbs_device=${token} loginDeviceKey=${token}` }))).not.toContain(token);
});
test.each(['739284', '739284\n', '111111', '123456', '739284\n\n', '739284\r\n', '73928'])('설치기 공용 검증 CLI: 입력을 출력하지 않고 API와 같은 규칙을 적용한다', input => {
  const result = spawnSync(process.execPath, [new URL('../src/platform/login-pin-check.ts', import.meta.url).pathname], { input, encoding: 'utf8' });
  expect(result.status).toBe(['739284', '739284\n'].includes(input) ? 0 : 1);
  expect(result.stdout).toBe('');
  expect(result.stderr).not.toContain(input.trim());
});
test.each(['', '12345', '1234567', '１２３４５６', '739284\n', ' 739284'])('잘못된 형식은 값 노출 없이 거부한다 (%s)', pin => {
  expect(() => validateLoginPin(pin)).toThrow('숫자 6자리');
});
test.each(['000000', '111111', '999999', '123456', '654321', '012345', '789012', '210987', '121212', '123123', '112233', '123321'])('쉬운 PIN을 거부한다 (%s)', pin => {
  expect(() => validateLoginPin(pin)).toThrow('추측하기 쉬운');
});
test('환경 변수·0600 파일과 기동 거부: 오류에 PIN·파일 경로를 남기지 않는다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'awbs-pin-'));
  const file = join(dir, 'secret');
  try {
    writeFileSync(file, '739284\n', { mode: 0o600 });
    expect(loadLoginPin({ AWBS_LOGIN_PIN_FILE: file })).toBe(loadLoginPin({ AWBS_LOGIN_PIN: '739284', AWBS_SECRET_KEY: 'a'.repeat(64) }));
    expect(() => loadLoginPin({})).toThrow('설정이 필요');
    expect(() => loadLoginPin({ AWBS_LOGIN_PIN_FILE: file, AWBS_LOGIN_PIN: '739284', AWBS_SECRET_KEY: 'a'.repeat(64) })).toThrow('하나만');
    chmodSync(file, 0o644);
    expect(() => loadLoginPin({ AWBS_LOGIN_PIN_FILE: file })).toThrow('0600');
    chmodSync(file, 0o600);
    symlinkSync(file, join(dir, 'link'));
    expect(() => loadLoginPin({ AWBS_LOGIN_PIN_FILE: join(dir, 'link') })).toThrow('비밀 파일');
    writeFileSync(file, '73928x');
    expect(() => loadLoginPin({ AWBS_LOGIN_PIN_FILE: file })).toThrow('숫자 6자리');
    try { loadLoginPin({ AWBS_LOGIN_PIN_FILE: file }); } catch (error) {
      expect(String(error)).not.toMatch(/73928x|secret/);
    }
    writeFileSync(file, '111111');
    expect(() => loadLoginPin({ AWBS_LOGIN_PIN_FILE: file })).toThrow('추측하기 쉬운');
    const env = { DATABASE_URL: 'postgres://u:p@127.0.0.1:1/awbs_test_pin', NODE_ENV: 'production', AWBS_TLS_CERT_FILE: 'cert', AWBS_TLS_KEY_FILE: 'key' };
    expect(() => loadConfig(env)).toThrow('로그인 PIN');
    expect(() => loadConfig({ ...env, AWBS_LOGIN_PIN: '73928x' })).toThrow('숫자 6자리');
    expect(loadConfig({ ...env, AWBS_LOGIN_PIN: '739284', AWBS_SECRET_KEY: 'a'.repeat(64) }).trustProxy).toBeUndefined();
    expect(loadConfig({ ...env, AWBS_LOGIN_PIN: '739284', AWBS_SECRET_KEY: 'a'.repeat(64), AWBS_TRUST_PROXY: '127.0.0.1,10.0.0.0/8' }).trustProxy).toEqual(['127.0.0.1', '10.0.0.0/8']);
    expect(() => loadConfig({ ...env, AWBS_LOGIN_PIN: '739284', AWBS_SECRET_KEY: 'a'.repeat(64), AWBS_TRUST_PROXY: 'true' })).toThrow('신뢰하는 프록시');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
