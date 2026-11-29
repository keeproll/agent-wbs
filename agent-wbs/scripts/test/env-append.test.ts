import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';

/*
 * FIX-S 리뷰 2차: 마지막 줄바꿈이 없는 설정 파일에 줄을 덧붙이면 기존 마지막 값이 바뀌던 결함의 회귀 시험.
 * install.sh의 append_env_lines와 관리 래퍼(bin/agent-wbs)의 set_env_value를 실제 함수 정의 그대로 꺼내 시험 폴더의 파일에만 실행한다.
 * 실제 설치 설정(/opt/agent-wbs/etc 등)은 읽지도 쓰지도 않는다.
 */
const ROOT = resolve(import.meta.dirname, '../..');
const installSh = resolve(ROOT, '../install.sh');
const wrapper = resolve(ROOT, 'deploy/install/agent-wbs');
let dir = '';
beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), 'awbs-env-append-')); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

const DIE = 'die() { printf "실패: %s\\n" "$1" >&2; exit 1; }';
function run(source: string, from: string, call: string, env: Record<string, string> = {}) {
  // 시험 대상 함수만 원본 스크립트에서 잘라 쓴다(복사한 구현을 시험하지 않는다).
  const script = `set -euo pipefail\n${DIE}\nsource <(sed -n '/^${from}()/,/^}/p' ${JSON.stringify(source)})\n${call}`;
  return spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', ...env } });
}
const pairs = (text: string) => text.split('\n').filter((l) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(l));

const CASES: [string, string][] = [
  ['마지막 줄바꿈 없음', 'AWBS_STACK=awbs-prod\nAWBS_DB_NAME=awbs'],
  ['마지막 줄바꿈 있음', 'AWBS_STACK=awbs-prod\nAWBS_DB_NAME=awbs\n'],
  ['빈 파일', ''],
  ['CRLF(마지막 CRLF 있음)', 'AWBS_STACK=awbs-prod\r\nAWBS_DB_NAME=awbs\r\n'],
  ['CRLF(마지막 줄바꿈 없음)', 'AWBS_STACK=awbs-prod\r\nAWBS_DB_NAME=awbs\r'],
];

describe('install.sh append_env_lines', () => {
  test.each(CASES)('%s: 기존 바이트는 앞부분 그대로, 새 줄은 따로, 기존 KEY=VALUE 값은 그대로', async (name, original) => {
    const file = join(dir, `install-${name}.env`);
    await writeFile(file, original);
    // ends_without_newline·env_pairs·append_env_lines를 차례로 정의하는 구간을 꺼낸다.
    const r = run(installSh, 'ends_without_newline', `append_env_lines ${JSON.stringify(file)} '# 최대 Effort 상한' 'AWBS_AGENT_MAX_EFFORT=high'`);
    expect(r.status, r.stderr).toBe(0);
    const after = await readFile(file, 'utf8');
    expect(after.startsWith(original)).toBe(true);
    expect(after.split('\n')).toContain('AWBS_AGENT_MAX_EFFORT=high');
    expect(after.split('\n')).toContain('# 최대 Effort 상한');
    expect(pairs(after).filter((l) => !l.startsWith('AWBS_AGENT_MAX_EFFORT='))).toEqual(pairs(original));
    expect(after.endsWith('AWBS_AGENT_MAX_EFFORT=high\n')).toBe(true);
    expect(await readdirBackups()).toEqual([]);
  });
});

test('줄바꿈 넣기가 빠져 기존 값이 바뀌면 원본으로 되돌리고 실패한다(확인 단계)', async () => {
  const file = join(dir, 'install-guard.env');
  const original = 'AWBS_STACK=awbs-prod\nAWBS_DB_NAME=awbs';
  await writeFile(file, original);
  // 옛 결함을 그대로 재현: 끝 줄바꿈 검사를 무력화한 채 덧붙인다.
  const r = run(installSh, 'ends_without_newline', `ends_without_newline() { false; }\nappend_env_lines ${JSON.stringify(file)} '# 주석' 'AWBS_AGENT_MAX_EFFORT=high'`);
  expect(r.status).toBe(1);
  expect(r.stderr).toContain('원본으로 되돌렸습니다');
  expect(await readFile(file, 'utf8')).toBe(original);
  expect(await readdirBackups()).toEqual([]);
});

describe('관리 래퍼 set_env_value(키가 없을 때 덧붙임)', () => {
  test.each(CASES)('%s: 다른 값은 그대로이고 새 키는 한 줄', async (name, original) => {
    const file = join(dir, `wrapper-${name}.env`);
    await writeFile(file, original);
    const r = run(wrapper, 'env_pairs', `source <(sed -n '/^set_env_value()/,/^}/p' ${JSON.stringify(wrapper)})\nset_env_value AWBS_IMAGE_TAG abc123`, { ENV_FILE: file });
    expect(r.status, r.stderr).toBe(0);
    const after = await readFile(file, 'utf8');
    expect(after.startsWith(original)).toBe(true);
    expect(after.split('\n').filter((l) => l === 'AWBS_IMAGE_TAG=abc123')).toHaveLength(1);
    expect(pairs(after).filter((l) => !l.startsWith('AWBS_IMAGE_TAG='))).toEqual(pairs(original));
  });

  test('키가 있으면 그 줄만 바꾼다', async () => {
    const file = join(dir, 'wrapper-replace.env');
    await writeFile(file, 'AWBS_IMAGE_TAG=old\nAWBS_DB_NAME=awbs');
    const r = run(wrapper, 'env_pairs', `source <(sed -n '/^set_env_value()/,/^}/p' ${JSON.stringify(wrapper)})\nset_env_value AWBS_IMAGE_TAG new`, { ENV_FILE: file });
    expect(r.status, r.stderr).toBe(0);
    expect(await readFile(file, 'utf8')).toBe('AWBS_IMAGE_TAG=new\nAWBS_DB_NAME=awbs');
  });
});

async function readdirBackups() {
  const { readdir } = await import('node:fs/promises');
  return (await readdir(dir)).filter((n) => n.includes('.bak.'));
}
