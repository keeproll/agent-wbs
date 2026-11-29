import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, test } from 'vitest';

// FIX-S 리뷰 2: 운영 compose가 서버 Effort 상한을 api·worker 둘 다에 넘기는지 본다. `config`만 실행하고 아무것도 띄우지 않는다.
const file = resolve(import.meta.dirname, '../../deploy/compose.prod.yaml');
const hasCompose = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' }).status === 0;

function settingOf(key: string, extra: Record<string, string>) {
  const env = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', AWBS_STACK: 'awbs-cfgtest', AWBS_IMAGE_TAG: 'cfgtest', AWBS_SECRET_GID: '1000', AWBS_PROD_HOME: '/nonexistent', ...extra };
  const r = spawnSync('docker', ['compose', '-p', 'awbs-cfgtest', '-f', file, 'config', '--format', 'json'], { env, encoding: 'utf8' });
  expect(r.status, r.stderr).toBe(0);
  const services = (JSON.parse(r.stdout) as { services: Record<string, { environment?: Record<string, string> }> }).services;
  return Object.fromEntries(['api', 'worker'].map((name) => [name, services[name]?.environment?.[key]]));
}

test.skipIf(!hasCompose)('api·worker는 같은 AWBS_AGENT_MAX_EFFORT를 받고 기본은 high다', () => {
  expect(settingOf('AWBS_AGENT_MAX_EFFORT', {})).toEqual({ api: 'high', worker: 'high' });
  expect(settingOf('AWBS_AGENT_MAX_EFFORT', { AWBS_AGENT_MAX_EFFORT: 'medium' })).toEqual({ api: 'medium', worker: 'medium' });
});

test.skipIf(!hasCompose).each([
  ['AWBS_SWAP_WINDOW_SECONDS', '180', '60'], ['AWBS_SWAP_GROWTH_MIB', '1', '2'],
])('api·worker는 %s 기본값·설정을 같은 값으로 받는다', (key, initial, changed) => {
  expect(settingOf(key, {})).toEqual({ api: initial, worker: initial });
  expect(settingOf(key, { [key]: changed })).toEqual({ api: changed, worker: changed });
});
