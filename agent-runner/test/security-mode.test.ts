import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { requiresSecureRunner } from '../src/security/mode.ts';

test.each([undefined, '', 'development', 'test', 'production', 'Production', 'prod'])('기본은 엄격: NODE_ENV=%s와 환경 변수로 끌 수 없다', NODE_ENV => {
  const env = { ...(NODE_ENV !== undefined && { NODE_ENV }), AWBS_RUNNER_TOKEN: 'x'.repeat(43), AWBS_URL: 'http://127.0.0.1:3100', AWBS_DEVELOPMENT: '1', NODE_TLS_REJECT_UNAUTHORIZED: '0', NODE_EXTRA_CA_CERTS: '' };
  expect(requiresSecureRunner(env)).toBe(true);
  expect(() => loadConfig(env)).toThrow('https');
  for (const marker of [{ CREDENTIALS_DIRECTORY: '' }, { CREDENTIALS_DIRECTORY: '/run/credentials/awbs-w4' }, { INVOCATION_ID: '' }, { INVOCATION_ID: 'awbs-w4' }]) {
    expect(requiresSecureRunner({ ...env, ...marker }, true)).toBe(true);
    expect(() => loadConfig({ ...env, ...marker }, true)).toThrow('NODE_EXTRA_CA_CERTS');
  }
});

test('저장소의 명시적 개발 요청만 허용하고 production·알 수 없는 값은 엄격하다', () => {
  for (const NODE_ENV of [undefined, '', 'development', 'test']) expect(requiresSecureRunner({ ...(NODE_ENV !== undefined && { NODE_ENV }) }, true)).toBe(false);
  for (const NODE_ENV of ['production', 'Production', 'prod']) expect(requiresSecureRunner({ NODE_ENV }, true)).toBe(true);
});

test('설치 사본에는 개발 인자를 줘도 환경 변수 조합과 관계없이 엄격하다', () => {
  const root = mkdtempSync(join(tmpdir(), 'awbs-w4-installed-'));
  const folder = join(root, 'agent-runner/src/security');
  mkdirSync(folder, { recursive: true });
  const target = join(folder, 'mode.ts');
  copyFileSync(new URL('../src/security/mode.ts', import.meta.url), target);
  try {
    const code = `import assert from 'node:assert/strict'; import { requiresSecureRunner } from ${JSON.stringify(pathToFileURL(target).href)};
      for (const NODE_ENV of [undefined, '', 'development', 'test', 'production', 'prod'])
        for (const marker of [{}, {CREDENTIALS_DIRECTORY:''}, {INVOCATION_ID:''}])
          assert(requiresSecureRunner({...marker, ...(NODE_ENV !== undefined && {NODE_ENV}), AWBS_DEVELOPMENT:'1'}, true));`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', env: {} });
    expect(result.status, result.stderr).toBe(0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
