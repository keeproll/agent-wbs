// 입력 PR 표시(D1=C)의 서버 관문: job 임대가 없는 Runner 외부 쓰기도 assertExternal 하나를 지난다.
// GET /api/runner/external-write?hostId&bootId → 204 허용, 409 EXTERNAL_WRITE_BLOCKED 거부. 상태를 바꾸지 않는다.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, test } from 'vitest';
import { createPool, recreateTestDatabase, runMigrations, seedSystem } from '@awbs/db';
import { buildApp } from './pin-fixture.ts';
import { issueRunnerToken } from '../src/platform/credentials.ts';
import { installRunner } from '../src/runner/routes.ts';

describe('checkExternalWrite(입력 PR 표시 관문)', () => {
  const dbUrl = new URL(inject('testDatabaseUrl'));
  dbUrl.pathname += '_extwrite';
  const url = dbUrl.href;
  const owner = createPool(url, { onError: () => undefined });
  const appUrl = new URL(url);
  appUrl.searchParams.set('options', '-c role=awbs_app');
  const pool = createPool(appUrl.href, { onError: () => undefined });
  const app = buildApp(pool);
  installRunner(app, pool);
  let bearer: string;
  const headers = () => ({ authorization: `Bearer ${bearer}`, 'x-project-epoch': '1', 'idempotency-key': randomUUID() });
  const host = (hostId: string, bootId: string) => app.inject({ method: 'POST', url: '/api/runner/host', headers: headers(),
    payload: { hostId, bootId, cpu: 'fake', cores: 8, memGB: 16, swapGB: 0, diskFreeGB: 100, os: 'fake' } });
  const check = (hostId: string, bootId: string, auth = true) => app.inject({ url: `/api/runner/external-write?hostId=${hostId}&bootId=${bootId}`,
    headers: auth ? headers() : { 'x-project-epoch': '1' } });
  const github = (status: string, scopes: Record<string, string>, expiresAt: string | null = null) => owner.query(
    "insert into github_settings(mode,status,scopes,expires_at) values('gh',$1,$2,$3) on conflict(singleton) do update set status=excluded.status,scopes=excluded.scopes,expires_at=excluded.expires_at",
    [status, scopes, expiresAt]);
  const ok = { contents: 'verified', pulls: 'verified', statuses: 'verified', metadata: 'verified' };

  beforeAll(async () => {
    await recreateTestDatabase(url);
    await runMigrations(owner);
    await seedSystem(owner);
    bearer = await issueRunnerToken(pool, 'runner-test', 'fake');
  });
  beforeEach(async () => {
    await owner.query('set session_replication_role=replica');
    await owner.query('truncate runner_hosts, idempotency_keys, external_write_authority cascade');
    await owner.query('set session_replication_role=origin');
    await github('ok', ok);
    expect((await host('host-a', 'boot-a')).statusCode).toBe(200);
  });
  afterAll(async () => { await app.close(); await pool.end(); await owner.end(); });

  test('현재 host·boot이고 외부 쓰기 권한 granted, GitHub 연결 정상이면 204', async () => {
    const r = await check('host-a', 'boot-a');
    expect(r.statusCode, r.body).toBe(204);
  });

  test('다른 boot·host(재시작·PC 변경 뒤 남은 낡은 Runner)는 409 EXTERNAL_WRITE_BLOCKED', async () => {
    for (const [h, b] of [['host-a', 'boot-old'], ['host-x', 'boot-a']] as const) {
      const r = await check(h, b);
      expect(r.statusCode, r.body).toBe(409);
      expect(r.json()).toMatchObject({ error: { code: 'EXTERNAL_WRITE_BLOCKED' } });
    }
  });

  test('PC가 바뀌면 권한이 blocked라 새 host여도 대조 전에는 거부한다', async () => {
    expect((await host('host-b', 'boot-b')).statusCode).toBe(200);
    const r = await check('host-b', 'boot-b');
    expect(r.statusCode, r.body).toBe(409);
    expect(r.json()).toMatchObject({ error: { code: 'EXTERNAL_WRITE_BLOCKED' } });
  });

  test.each([
    ['연결 실패', 'error', ok, null],
    ['권한 부족', 'ok', { ...ok, statuses: 'missing' }, null],
    ['자격 만료', 'ok', ok, '2000-01-01T00:00:00Z'],
  ])('GitHub 연결 차단 규칙(%s)이면 거부한다', async (_name, status, scopes, expires) => {
    await github(status, scopes, expires);
    const r = await check('host-a', 'boot-a');
    expect(r.statusCode, r.body).toBe(409);
    expect(r.json()).toMatchObject({ error: { code: 'EXTERNAL_WRITE_BLOCKED' } });
  });

  test('초기화 정리가 남아 있으면 409 CLEANUP_PENDING(job claim과 같다)', async () => {
    await owner.query("update system_state set cleanup_status='pending' where id=1");
    try {
      const r = await check('host-a', 'boot-a');
      expect(r.statusCode, r.body).toBe(409);
      expect(r.json()).toMatchObject({ error: { code: 'CLEANUP_PENDING' } });
    } finally { await owner.query("update system_state set cleanup_status='none' where id=1"); }
    expect((await check('host-a', 'boot-a')).statusCode).toBe(204);
  });

  test('Runner 토큰이 없으면 401이고, 확인은 상태를 바꾸지 않는다', async () => {
    expect((await check('host-a', 'boot-a', false)).statusCode).toBe(401);
    const before = (await owner.query('select * from external_write_authority')).rows;
    await check('host-a', 'boot-old');
    expect((await owner.query('select * from external_write_authority')).rows).toEqual(before);
  });
});
