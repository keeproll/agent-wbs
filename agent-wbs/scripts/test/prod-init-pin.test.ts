// prod-init.sh의 로그인 PIN 만들기: 서버 규칙(validateLoginPin)과 같은지, 설치판처럼 deploy/만 있고 node가 없어도 되는지.
// 왜: 설치판 releases/<판>/에는 deploy/만 있다. 예전 판은 저장소의 apps/api/src/platform/login-pin.ts를 node로 불러 설치판 rehearsal이 멈췄다.
import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { validateLoginPin } from '../../apps/api/src/platform/login-pin.ts';

const deploy = resolve(import.meta.dirname, '../../deploy');
let root = '';
beforeAll(async () => { root = await mkdtemp(join(tmpdir(), 'awbs-prodinit-pin-')); });
afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }); });

const serverOk = (pin: string) => { try { validateLoginPin(pin); return true; } catch { return false; } };

test('pin_ok는 서버 validateLoginPin과 같다: 서버가 거부하는 모든 6자리 + 무작위 3000개', async () => {
  const script = await readFile(join(deploy, 'prod-init.sh'), 'utf8');
  const fn = /^pin_ok\(\) \{\n[\s\S]*?\n\}\n/m.exec(script)?.[0];
  expect(fn).toBeDefined();
  const all = Array.from({ length: 1_000_000 }, (_, i) => String(i).padStart(6, '0'));
  const weak = all.filter(p => !serverOk(p));
  expect(weak.length).toBeGreaterThan(1000);
  const sample = Array.from({ length: 3000 }, () => all[Math.floor(Math.random() * all.length)] ?? '000000');
  const pins = [...weak, ...sample, '12345', '1234567', 'abcdef'];
  const out = execFileSync('bash', ['-c', `${fn ?? ''}\nwhile IFS= read -r p; do if pin_ok "$p"; then echo 1; else echo 0; fi; done`], { input: `${pins.join('\n')}\n` }).toString().trim().split('\n');
  expect(out).toHaveLength(pins.length);
  const mismatch = pins.filter((p, i) => (out[i] === '1') !== serverOk(p));
  expect(mismatch).toEqual([]);
}, 120_000);

test('deploy/만 있고 node가 없는 PATH에서도 prod-init.sh가 서버가 받는 PIN 파일(0600)을 만들고, 있으면 그대로 둔다', async () => {
  const release = join(root, 'release');
  await cp(deploy, join(release, 'deploy'), { recursive: true });
  const home = join(root, 'home');
  const env = { PATH: '/usr/bin:/bin', HOME: root, LANG: 'C.UTF-8', AWBS_PROD_HOME: home };
  const out = execFileSync('bash', [join(release, 'deploy/prod-init.sh')], { env }).toString();
  const pinFile = join(home, 'secrets/login-pin');
  const pin = await readFile(pinFile, 'utf8');
  expect(pin).toMatch(/^[0-9]{6}\n$/);
  expect(serverOk(pin.trim())).toBe(true);
  expect(((await stat(pinFile)).mode & 0o777).toString(8)).toBe('600');
  expect(out).not.toContain(pin.trim());
  execFileSync('bash', [join(release, 'deploy/prod-init.sh')], { env });
  expect(await readFile(pinFile, 'utf8')).toBe(pin);
}, 60_000);
