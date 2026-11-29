// 재리뷰(Codex 2026-11-29) P1: 초기화 정리의 외부 쓰기 관문(checkCleanupWrite) 규칙. 명령의 권한 세대와 「지금」 권한·host·boot를 대조한다.
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, inject, test } from 'vitest';
import { createPool, recreateTestDatabase, runMigrations, seedSystem } from '@awbs/db';
import { buildApp, TEST_PIN } from './pin-fixture.ts';
import { issueRunnerToken } from '../src/platform/credentials.ts';
import { installRunner } from '../src/runner/routes.ts';

const dbUrl = new URL(inject('testDatabaseUrl')); dbUrl.pathname += '_cleanup_gate';
const owner = createPool(dbUrl.href, { max: 4, onError: () => undefined });
const appUrl = new URL(dbUrl); appUrl.searchParams.set('options', '-c role=awbs_app');
const pool = createPool(appUrl.href, { max: 8, onError: () => undefined });
const origin = 'http://127.0.0.1:3100';
const filesRoot = await mkdtemp(join(tmpdir(), 'awbs-cleanup-gate-'));
const app = buildApp(pool, false, { origin, lan: false }, { dataRoot: filesRoot });
installRunner(app, pool);
let bearer = '', cookie = '', csrf = '';
const gate = (id: string, epoch: number, q = { hostId: 'pc-new', bootId: 'boot-1' }) => app.inject({ method: 'GET',
  url: `/api/runner/commands/${id}/external-write?hostId=${q.hostId}&bootId=${q.bootId}`, headers: { authorization: `Bearer ${bearer}`, 'x-project-epoch': String(epoch) } });
const code = async (r: Awaited<ReturnType<typeof gate>>) => r.statusCode === 204 ? 204 : `${String(r.statusCode)} ${r.json<{ error: { code: string } }>().error.code}`;

beforeAll(async () => {
  await recreateTestDatabase(dbUrl.href); await runMigrations(owner); await seedSystem(owner);
  bearer = await issueRunnerToken(pool, 'gate-runner', 'fake');
  const login = await app.inject({ method: 'POST', url: '/api/auth/session', headers: { origin }, payload: { method: 'pin', pin: TEST_PIN } });
  cookie = String(login.headers['set-cookie']).split(';')[0] ?? '';
  csrf = (await app.inject({ url: '/api/session', headers: { cookie } })).json<{ csrfToken: string }>().csrfToken;
  await owner.query("insert into runner_hosts(host_id,boot_id,cpu,cores,mem_gb,swap_gb,disk_gb,os,samples,seen_at) values('pc-new','boot-1','cpu',8,32,0,100,'linux',1,now())");
  await owner.query("insert into external_write_authority(host_id,generation,state) values('pc-new',1,'granted')");
  await owner.query("insert into github_settings(mode,status,scopes) values('gh','ok',$1) on conflict(singleton) do update set mode='gh',status='ok',scopes=excluded.scopes",
    [{ contents: 'verified', pulls: 'verified', statuses: 'verified', metadata: 'verified' }]);
  await owner.query("insert into projects(name,repo_url,repo_owner,repo_name,base_commit,lead_instruction,phase) values('관문 시험','https://github.com/o/r','o','r',$1,'','active')", ['a'.repeat(40)]);
  const reset = await app.inject({ method: 'POST', url: '/api/project/reset', headers: { cookie, origin, 'x-csrf-token': csrf, 'idempotency-key': randomUUID() }, payload: { epoch: 1, confirmName: '관문 시험', keepSettings: true } });
  expect(reset.statusCode, reset.body).toBe(200);
}, 60_000);
afterAll(async () => { await app.close(); await pool.end(); await owner.end(); await rm(filesRoot, { recursive: true, force: true }); });

test('명령 세대 = 지금 세대, 권한 granted, 현재 host·boot일 때만 204. 그 밖은 409 EXTERNAL_WRITE_BLOCKED', async () => {
  const id = (await owner.query<{ id: string }>("select id from runner_commands")).rows[0]?.id ?? '';
  expect((await owner.query("select payload->'generation' g from runner_commands")).rows).toEqual([{ g: 1 }]);
  expect(await code(await gate(id, 1))).toBe(204);
  // 요청 epoch는 그 명령의 epoch여야 한다(정리 결과 보고와 같은 규칙).
  expect(await code(await gate(id, 2))).toBe('409 EPOCH_MISMATCH');
  expect(await code(await gate(id, 0))).toBe('409 EPOCH_MISMATCH');
  // 서버가 아는 현재 host·boot가 아니면 막는다.
  expect(await code(await gate(id, 1, { hostId: 'pc-old', bootId: 'boot-1' }))).toBe('409 EXTERNAL_WRITE_BLOCKED');
  expect(await code(await gate(id, 1, { hostId: 'pc-new', bootId: 'boot-0' }))).toBe('409 EXTERNAL_WRITE_BLOCKED');
  // 상태는 바꾸지 않는다(읽기 관문).
  expect((await owner.query('select status,attempts from runner_commands')).rows).toEqual([{ status: 'pending', attempts: 0 }]);
  // PC 변경: 권한이 세대 2·blocked가 되면 세대 1 명령은 막힌다. 재승인(granted)돼도 세대가 다르면 막힌다.
  await owner.query("update external_write_authority set host_id='pc-new2',generation=2,state='blocked',reconciled_at=null");
  await owner.query("insert into runner_hosts(host_id,boot_id,cpu,cores,mem_gb,swap_gb,disk_gb,os,samples,seen_at) values('pc-new2','boot-2','cpu',8,32,0,100,'linux',1,now())");
  const now = { hostId: 'pc-new2', bootId: 'boot-2' };
  expect(await code(await gate(id, 1, now))).toBe('409 EXTERNAL_WRITE_BLOCKED');
  await owner.query("update external_write_authority set state='granted',reconciled_at=now()");
  expect(await code(await gate(id, 1, now))).toBe('409 EXTERNAL_WRITE_BLOCKED');
  // 대조·재승인 함수가 남은 정리 명령을 새 세대로 다시 기록하면 통과한다. 승인되지 않은 세대로는 다시 기록할 수 없다.
  await expect(owner.query('select public.adopt_cleanup_generation(3)')).rejects.toThrow(/reconciled granted authority/);
  expect((await pool.query<{ n: number }>('select public.adopt_cleanup_generation(2) n')).rows[0]?.n).toBe(1);
  expect(await code(await gate(id, 1, now))).toBe(204);
  // 끝난 명령으로는 더 쓰지 않는다.
  await owner.query("update runner_commands set status='done'");
  expect(await code(await gate(id, 1, now))).toBe('409 EXTERNAL_WRITE_BLOCKED');
  expect(await code(await gate(randomUUID(), 1, now))).toMatch(/^404/);
});
