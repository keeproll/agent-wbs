import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from 'vitest';

const exec = promisify(execFile);

async function fixture(run: (root: string, env: NodeJS.ProcessEnv) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'awbs-W1-backup-'));
  try {
    await mkdir(join(root, 'deploy/sql'), { recursive: true });
    await mkdir(join(root, 'backup'));
    for (const file of ['backup.sh', 'restore.sh', 'build.sh', 'compose.prod.yaml', 'sql/fingerprint.sql']) {
      await cp(new URL(`../../deploy/${file}`, import.meta.url), join(root, 'deploy', file));
    }
    const hashes: string[] = [];
    for (const file of ['db.dump', 'roles.sql', 'data.tar', 'fingerprint.tsv']) {
      const body = file === 'roles.sql' ? 'CREATE ROLE awbs_app;\n' : 'fixture\n';
      await writeFile(join(root, 'backup', file), body);
      hashes.push(`sha256 ${createHash('sha256').update(body).digest('hex')}  ${file}`);
    }
    await writeFile(join(root, 'backup/manifest.txt'), `database=awbs_test_backup\nxid_epoch=0\nxid_at_backup=1000\nimage_tag=fixture\n${hashes.join('\n')}\n`);
    // 모든 docker 호출은 가짜 실행 파일만 받는다. 알 수 없는 호출은 즉시 실패한다.
    await writeFile(join(root, 'docker'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2), line = args.join(' '), fail = process.env.FAKE_FAIL;
fs.appendFileSync(process.env.FAKE_LOG, line + '\\n');
const stop = (code, message) => { console.error(message); process.exit(code); };
if (args[0] === 'compose') {
  if ((args.includes('ps') || args.includes('config')) && !process.env.AWBS_SECRET_GID && !process.env.FAKE_LEGACY) stop(42, 'AWBS_SECRET_GID가 빠졌습니다');
  if (args.includes('ps')) { if (fail === 'ps') stop(43, 'compose ps 실패'); console.log('api\\nworker\\nweb'); }
  else if (args.includes('start')) { if (fail === 'start' || process.env.FAKE_RESTART_FAIL) stop(44, 'compose start 실패'); }
  else if (args.includes('stop')) { if (fail === 'stop') stop(45, 'compose stop 실패'); }
  else if (!args.includes('config') && !args.includes('up') && !args.includes('run')) stop(99, '예상하지 않은 compose 호출');
} else if (args[0] === 'inspect') {
  console.log(line.includes('State.Running') ? 'true' : 'awbs-' + (line.endsWith('-web') ? 'web' : 'app') + ':fixture sha256:' + 'a'.repeat(64));
} else if (args[0] === 'image') { if (fail === 'image') stop(50, '이미지 조회 실패'); console.log(line.includes('Labels') ? 'fixture-commit' : 'sha256:' + 'a'.repeat(64)); }
else if (args[0] === 'volume') { if (fail === 'volume') stop(46, 'docker volume ls 실패'); }
else if (args[0] === 'run') console.log('fixture');
else if (args[0] === 'exec') {
  if (args.includes('pg_dump') && fail === 'dump') stop(47, 'pg_dump 실패');
  if (line.includes('to_regprocedure')) console.log('f');
  else if (line.includes('to_regclass')) console.log(process.env.FAKE_NO_HISTORY ? 'f' : 't');
  else if (line.includes('greatest(')) { if (fail === 'history') stop(48, '이력 번호 SQL 실패'); console.log('t'); }
  else if (line.includes('show server_version')) { if (fail === 'metadata') stop(49, 'DB 버전 조회 실패'); console.log('16'); }
  else if (line.includes('show track_commit_timestamp')) console.log('on');
  else if (line.includes('pg_current_xact_id')) console.log('1000');
  else console.log('fixture');
} else stop(99, '예상하지 않은 docker 호출');
`);
    await chmod(join(root, 'docker'), 0o755);
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${root}:${process.env.PATH ?? ''}`, AWBS_STACK: 'awbs-W1-script',
      AWBS_PROD_HOME: join(root, 'etc'), AWBS_BACKUP_DIR: join(root, 'out'), AWBS_IMAGE_TAG: 'fixture',
      AWBS_DB_NAME: 'awbs_test_backup', AWBS_SECRET_GID: '4242', FAKE_LOG: join(root, 'calls') };
    await run(root, env);
  } finally { await rm(root, { recursive: true, force: true }); }
}

test.each(['missing-gid', 'ps'])('백업 %s 실패는 쓰기 중단·덤프·출력 폴더 생성 전에 멈춘다', async failure => fixture(async (root, env) => {
  if (failure === 'missing-gid') delete env.AWBS_SECRET_GID;
  else env.FAKE_FAIL = failure;
  await expect(exec('bash', [join(root, 'deploy/backup.sh')], { env })).rejects.toMatchObject({ code: failure === 'ps' ? 43 : 42,
    stderr: expect.stringContaining(failure === 'ps' ? 'compose ps 실패' : 'AWBS_SECRET_GID') });
  const calls = await readFile(join(root, 'calls'), 'utf8');
  expect(calls).not.toMatch(/compose .* (stop|start) |pg_dump| exec /);
  expect(await readdir(root)).not.toContain('out');
}));

test.each([['start', 44], ['stop', 45], ['dump', 47], ['metadata', 49]] as const)('백업 %s 필수 명령 실패는 성공으로 숨기지 않는다', async (failure, code) => fixture(async (root, env) => {
  env.FAKE_FAIL = failure;
  await expect(exec('bash', [join(root, 'deploy/backup.sh')], { env })).rejects.toMatchObject({ code });
  expect(await readFile(join(root, 'calls'), 'utf8')).toContain('start api worker');
}));

test('덤프와 재시작이 모두 실패하면 원래 덤프 실패 코드를 유지한다', async () => fixture(async (root, env) => {
  env.FAKE_FAIL = 'dump'; env.FAKE_RESTART_FAIL = '1';
  await expect(exec('bash', [join(root, 'deploy/backup.sh')], { env })).rejects.toMatchObject({ code: 47 });
}));

test('명시한 옛 HTTP compose와 백업 폴더를 사용하고 api·worker를 멈춘 뒤 다시 켠다', async () => fixture(async (root, env) => {
  delete env.AWBS_SECRET_GID; env.FAKE_LEGACY = '1';
  env.AWBS_COMPOSE_FILE = join(root, 'old-http-compose.yaml');
  const result = await exec('bash', [join(root, 'deploy/backup.sh')], { env });
  expect(result.stdout.trim()).toMatch(new RegExp(`^${root}/out/`));
  const calls = await readFile(join(root, 'calls'), 'utf8');
  expect(calls).toContain(`-f ${env.AWBS_COMPOSE_FILE} ps`);
  expect(calls.indexOf('stop api worker')).toBeLessThan(calls.indexOf('pg_dump '));
  expect(calls.lastIndexOf('start api worker')).toBeGreaterThan(calls.indexOf('pg_dump '));
}));

test.each(['missing-gid', 'volume', 'history'])('복원 %s 실패도 다음 쓰기로 진행하지 않는다', async failure => fixture(async (root, env) => {
  if (failure === 'missing-gid') delete env.AWBS_SECRET_GID;
  else env.FAKE_FAIL = failure;
  await expect(exec('bash', [join(root, 'deploy/restore.sh'), join(root, 'backup')], { env })).rejects.toMatchObject({ code: failure === 'missing-gid' ? 42 : failure === 'volume' ? 46 : 48 });
  const calls = await readFile(join(root, 'calls'), 'utf8');
  if (failure !== 'history') expect(calls).not.toContain('up -d');
  expect(calls).not.toContain('--entrypoint tar');
}));

test('복원에서 이력 표가 실제로 없는 경우만 번호 확인을 건너뛴다', async () => fixture(async (root, env) => {
  env.FAKE_NO_HISTORY = '1';
  const result = await exec('bash', [join(root, 'deploy/restore.sh'), join(root, 'backup')], { env });
  expect(result.stderr).toContain('보고서 이력 표가 없어');
  expect(result.stderr).toContain('복원 완료');
}));


test('복원 이미지 조회 실패는 원래 리허설 계약인 코드 6과 오류 원인을 유지한다', async () => fixture(async (root, env) => {
  env.FAKE_FAIL = 'image';
  await expect(exec('bash', [join(root, 'deploy/restore.sh'), join(root, 'backup')], { env })).rejects.toMatchObject({ code: 6,
    stderr: expect.stringContaining('이미지 조회 실패') });
  expect(await readFile(join(root, 'calls'), 'utf8')).not.toContain('up -d');
}));

test('빌드의 git 상태 확인 실패도 Docker 실행 전에 전파한다', async () => fixture(async (root, env) => {
  await writeFile(join(root, 'git'), '#!/bin/sh\necho "git 상태 확인 실패" >&2\nexit 51\n');
  await chmod(join(root, 'git'), 0o755);
  await expect(exec('bash', [join(root, 'deploy/build.sh')], { env })).rejects.toMatchObject({ code: 51,
    stderr: expect.stringContaining('git 상태 확인 실패') });
  expect(await readdir(root)).not.toContain('calls');
}));
