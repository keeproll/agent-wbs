import { execFileSync } from 'node:child_process';
import { chmodSync, fstatSync, mkdirSync, openSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, expect, test, vi } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { tlsFixture } from './helpers/tls.ts';

vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, fstatSync: vi.fn(fs.fstatSync), openSync: vi.fn(fs.openSync), realpathSync: vi.fn(fs.realpathSync) };
});
const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
const tls = tlsFixture();
const root = tls.root;
const credentials = join(root, 'credentials');
mkdirSync(credentials);
const file = join(credentials, 'runner-token');
// 실제 /run/credentials는 건드리지 않고 이 시험 파일에서만 경로를 임시 폴더로 연결한다.
const runtimeRoot = '/run/credentials/awbs-w4-unit';
const runtime = (path: string) => path.startsWith(root) ? runtimeRoot + path.slice(root.length) : path;
const physical = (path: string) => path.startsWith(runtimeRoot) ? root + path.slice(runtimeRoot.length) : path;
vi.mocked(openSync).mockImplementation((path, flags, mode) => fs.openSync(physical(String(path)), flags, mode));
vi.mocked(realpathSync).mockImplementation(path => runtime(fs.realpathSync(physical(String(path)))));
const token = 'awbs-w4-credential-token-0123456789abcdef';
writeFileSync(file, token, { mode: 0o600 });
const env = { CREDENTIALS_DIRECTORY: runtime(credentials), AWBS_URL: 'https://127.0.0.1:8443', AWBS_CA_FILE: join(root, 'ca.crt'), AWBS_HOME: join(root, 'home'), AWBS_RUNNER_TOKEN_FILE: runtime(file) };
afterEach(() => vi.mocked(fstatSync).mockImplementation(fs.fstatSync));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function rootOwner() {
  vi.mocked(fstatSync).mockImplementation((fd, options) => {
    const stat = fs.fstatSync(fd, options);
    stat.uid = typeof stat.uid === 'bigint' ? 0n : 0;
    stat.gid = typeof stat.gid === 'bigint' ? 0n : 0;
    return stat;
  });
}
function read(fields: NodeJS.ProcessEnv = {}) {
  const values = { ...env, ...fields };
  for (const key of ['CREDENTIALS_DIRECTORY', 'AWBS_RUNNER_TOKEN_FILE'] as const) if (values[key]) values[key] = runtime(values[key]);
  return loadConfig(values, true).token.reveal();
}
function acl() {
  chmodSync(file, 0o400);
  execFileSync('setfacl', ['-b', file]);
  execFileSync('setfacl', ['-m', `u:${String(process.getuid?.())}:r--`, file]);
  expect(statSync(file).mode & 0o7777).toBe(0o440);
  rootOwner();
}

test('systemd의 root 소유 0440 + 실제 읽기 ACL을 자격 증명 경로에서만 받는다', () => {
  acl();
  expect(read()).toBe(token);
  expect(read({ AWBS_RUNNER_TOKEN_FILE: '' })).toBe(token);
  expect(() => read({ CREDENTIALS_DIRECTORY: '' })).toThrow('CREDENTIALS_DIRECTORY');
  expect(() => read({ CREDENTIALS_DIRECTORY: root })).toThrow('일반 파일');
  expect(() => read({ CREDENTIALS_DIRECTORY: credentials + '-other' })).toThrow('일반 파일');
  const other = join(root, 'other-token'); writeFileSync(other, token, { mode: 0o440 });
  expect(() => read({ AWBS_RUNNER_TOKEN_FILE: other })).toThrow('일반 파일');
});

test('자격 증명 디렉토리·중간 폴더·파일 링크는 root 예외를 열지 않는다', () => {
  acl();
  const link = join(root, 'credentials-link'); symlinkSync(credentials, link);
  expect(() => read({ CREDENTIALS_DIRECTORY: link, AWBS_RUNNER_TOKEN_FILE: join(link, 'runner-token') })).toThrow('일반 파일');
  const linkedFile = join(credentials, 'linked-token'); symlinkSync(file, linkedFile);
  expect(() => read({ AWBS_RUNNER_TOKEN_FILE: linkedFile })).toThrow('일반 파일');
  const parent = join(root, 'parent-link'); symlinkSync(root, parent);
  const nested = join(parent, 'credentials');
  expect(() => read({ CREDENTIALS_DIRECTORY: nested, AWBS_RUNNER_TOKEN_FILE: join(nested, 'runner-token') })).toThrow('일반 파일');
});

test('root:1000 0440은 /run/credentials 안에서도 거부한다', () => {
  acl();
  vi.mocked(fstatSync).mockImplementation((fd, options) => {
    const stat = fs.fstatSync(fd, options);
    stat.uid = typeof stat.uid === 'bigint' ? 0n : 0;
    stat.gid = typeof stat.gid === 'bigint' ? 1000n : 1000;
    return stat;
  });
  expect(() => read()).toThrow('root:root');
});

test('/run/credentials 밖의 root:root 0440과 다른 사용자 읽기 ACL은 거부한다', () => {
  acl();
  const outside = () => loadConfig({ ...env, CREDENTIALS_DIRECTORY: credentials, AWBS_RUNNER_TOKEN_FILE: file });
  expect(() => outside()).toThrow('/run/credentials/');
  execFileSync('setfacl', ['-m', 'u:65534:r--', file]);
  expect(statSync(file).mode & 0o7777).toBe(0o440);
  expect(() => outside()).toThrow('/run/credentials/');
  expect(() => read({ CREDENTIALS_DIRECTORY: '/run/credentials-other/awbs-w4-unit' })).toThrow('/run/credentials/');
});

test('그룹·기타·ACL 쓰기와 특별 권한, root의 일반 토큰 권한은 계속 거부한다', () => {
  acl();
  for (const mode of [0o460, 0o442, 0o444, 0o600, 0o450, 0o4440]) {
    chmodSync(file, mode);
    expect(() => read()).toThrow('일반 파일');
  }
  chmodSync(file, 0o400);
  execFileSync('setfacl', ['-m', `u:${String(process.getuid?.())}:rw-`, file]);
  expect(statSync(file).mode & 0o020).toBe(0o020);
  expect(() => read()).toThrow('일반 파일');
  vi.mocked(fstatSync).mockImplementation((fd, options) => {
    const stat = fs.fstatSync(fd, options);
    stat.uid = typeof stat.uid === 'bigint' ? 12345n : 12345;
    return stat;
  });
  chmodSync(file, 0o440);
  expect(() => read()).toThrow('일반 파일');
  vi.mocked(fstatSync).mockImplementation(fs.fstatSync);
  expect(() => read()).toThrow('일반 파일');
});
