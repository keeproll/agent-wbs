// W1 스냅샷과 전용 임시 DB로 실제 운영 진입점을 시험한다. 유료 CLI는 호출하지 않는다.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout } from 'node:timers/promises';
import { createApiClient } from '../src/api/client.ts';
import { createPinnedFetch } from '../src/api/https.ts';
import { loadConfig } from '../src/config.ts';
import { State } from '../src/state/state.ts';
import { tlsFixture } from '../test/helpers/tls.ts';

const root = process.env.AWBS_W1_ROOT;
assert(root, 'AWBS_W1_ROOT에 W1 서버 코드의 고정 스냅샷을 지정하세요.');
assert.equal(process.env.AWBS_CALL_LIMIT, '0');
const source = (file: string) => pathToFileURL(resolve(root, 'agent-wbs', file)).href;
const { createPool, recreateTestDatabase, runMigrations, seedSystem } = await import(source('packages/db/src/index.ts'));
const { buildApp } = await import(source('apps/api/src/app.ts'));
const { installRunner } = await import(source('apps/api/src/runner/routes.ts'));
const { issueRunnerToken } = await import(source('apps/api/src/platform/credentials.ts'));
const url = await recreateTestDatabase(process.env.TEST_DATABASE_URL);
const pool = createPool(url, { onError: () => undefined });
const tls = tlsFixture();
const home = join(tls.root, 'home');
let state: State | undefined;
const app = buildApp(pool, false, { origin: 'https://127.0.0.1', lan: false }, {}, {}, { ...tls.server(), minVersion: 'TLSv1.3' });
let child: ReturnType<typeof spawn> | undefined;
try {
  await runMigrations(pool); await seedSystem(pool);
  installRunner(app, pool);
  const baseUrl: string = await app.listen({ port: 0, host: '127.0.0.1' });
  state = await State.open(home);
  const runnerId = state.snapshot.runnerId;
  await state.close(); state = undefined;
  const token: string = await issueRunnerToken(pool, runnerId, 'awbs-w4-test-public-key');
  const tokenFile = join(tls.root, 'runner-token');
  writeFileSync(tokenFile, token + '\n', { mode: 0o600 });
  const env = { PATH: process.env.PATH, NODE_ENV: 'production', AWBS_URL: baseUrl, AWBS_HOME: home,
    AWBS_CA_FILE: join(tls.root, 'ca.crt'), AWBS_RUNNER_TOKEN_FILE: tokenFile, AWBS_CALL_LIMIT: '0', AWBS_CLI_UPDATE: '0', LOG_LEVEL: 'info' };
  const config = loadConfig(env);
  assert(config.ca);
  const api = createApiClient({ baseUrl, token: config.token, fetch: createPinnedFetch(config.ca) });
  assert.equal((await api('heartbeat', { epoch: 0, body: { runnerId, version: 'w4', epoch: 0 } })).status, 204);
  await assert.rejects(createApiClient({ baseUrl, token: config.token })('heartbeat', { epoch: 0, body: { runnerId, version: 'w4', epoch: 0 } }));
  console.log('W1 HTTPS + 실제 createApiClient: heartbeat 204, CA 미지정 거부');
  child = spawn(process.execPath, [new URL('../src/main.ts', import.meta.url).pathname], { env });
  const closed = once(child, 'close');
  let output = '';
  child.stdout?.on('data', data => { output += String(data); });
  child.stderr?.on('data', data => { output += String(data); });
  const deadline = Date.now() + 90_000;
  let connected = false;
  while (Date.now() < deadline && child.exitCode === null) {
    const result = await pool.query("select 1 from runner_sessions where runner_id=$1 and ended_at is null and last_heartbeat_at>=started_at+interval '5 seconds'", [runnerId]);
    if (result.rowCount > 0) { connected = true; break; }
    await setTimeout(50);
  }
  assert(connected, 'Runner가 세션 시작과 heartbeat를 마치지 못했습니다.');
  child.kill('SIGTERM');
  const [code] = await closed;
  assert.equal(code, 0);
  assert(!output.includes(token), '로그에 토큰이 노출되었습니다.');
  const stopped = await pool.query('select end_reason from runner_sessions where runner_id=$1', [runnerId]);
  assert.equal(stopped.rows[0]?.end_reason, 'manual');
  console.log('운영 main + 파일 토큰 + 고정 CA: 세션 시작·heartbeat·SIGTERM 세션 종료 통과, 토큰 노출 0');
} finally {
  if (child && child.exitCode === null) { const closed = once(child, 'close'); child.kill('SIGKILL'); await closed; }
  await state?.close(); await app.close(); await pool.end();
  rmSync(tls.root, { recursive: true, force: true });
}
