import { createPool, recreateTestDatabase, runMigrations, seedSystem } from '@awbs/db';
import { afterAll, beforeAll, beforeEach, expect, inject, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import { buildApp, TEST_DEVICE_KEY, TEST_PIN, TEST_PIN_TAG } from './pin-fixture.ts';
import { deviceTokenHash, hashLoginPin } from '../src/platform/login-pin.ts';
import { loggerOptions } from '../src/log.ts';

const origin = 'https://127.0.0.1:8443';
const url = new URL(inject('testDatabaseUrl'));
url.pathname += '_remembered';
const owner = createPool(url.href, { onError: () => undefined });
const appUrl = new URL(url);
appUrl.searchParams.set('options', '-c role=awbs_app');
const pool = createPool(appUrl.href, { max: 8, onError: () => undefined });
let now = Date.now(), logs = '';
const app = buildApp(pool, loggerOptions('info', { write: line => { logs += line; } }), { origin, lan: false, now: () => now });
beforeAll(async () => { await recreateTestDatabase(url.href); await runMigrations(owner); await seedSystem(owner); });
beforeEach(async () => {
  await pool.query('delete from lead_sessions');
  await pool.query('delete from remembered_devices');
  await pool.query('delete from login_guards');
  now = Date.now(); logs = '';
});
afterAll(async () => { await app.close(); await pool.end(); await owner.end(); });

const login = (cookie = '', pin = TEST_PIN, address = '192.0.2.1', server = app) => server.inject({
  method: 'POST', url: '/api/auth/session', remoteAddress: address, headers: { origin, cookie }, payload: { method: 'pin', pin },
});
function marker(response: { headers: { 'set-cookie'?: string | string[] | undefined } }): string {
  const header = response.headers['set-cookie'];
  return (Array.isArray(header) ? header : [header]).find(value => value?.startsWith('__Host-awbs_device='))?.split(';')[0] ?? '';
}
const raw = (cookie: string) => cookie.slice('__Host-awbs_device='.length);
async function attack() {
  for (let i = 1; i <= 5; i++) expect((await login('', '000000', `198.51.100.${String(i)}`)).statusCode).toBe(401);
}
const cli = (...args: string[]) => spawnSync(process.execPath, ['--conditions=awbs-source',
  new URL('../src/platform/auth-cli.ts', import.meta.url).pathname, ...args], { env: { DATABASE_URL: appUrl.href }, encoding: 'utf8' });

test('HTTPS 표식은 256비트 난수·90일 Secure 쿠키이고 DB·목록·로그에는 원문이 없다', async () => {
  const response = await login();
  expect(response.statusCode).toBe(204);
  expect(response.headers['set-cookie']).toHaveLength(2);
  const cookie = marker(response);
  expect(raw(cookie)).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect((response.headers['set-cookie'] as string[])[1]).toBe(`${cookie}; Path=/; Max-Age=7776000; HttpOnly; SameSite=Strict; Secure`);
  const rows = (await pool.query('select * from remembered_devices')).rows;
  expect(rows).toHaveLength(1);
  expect(rows[0]?.token_hmac).toBe(deviceTokenHash(raw(cookie), TEST_DEVICE_KEY));
  expect(rows[0]?.pin_tag).toBe(TEST_PIN_TAG);
  expect(Number(rows[0]?.expires_at)).toBe(now + 90 * 86_400_000);
  expect(JSON.stringify(rows)).not.toContain(raw(cookie));
  expect(logs).not.toContain(raw(cookie));
  const list = cli('devices', 'list');
  expect(list.status, list.stderr).toBe(0);
  expect(JSON.parse(list.stdout)).toEqual([{ id: rows[0]?.id, createdAt: expect.any(String), lastUsedAt: expect.any(String), expiresAt: expect.any(String) }]);
  expect(list.stdout).not.toContain(raw(cookie));
  expect(list.stdout).not.toContain(rows[0]?.token_hmac as string);
});

test('공격 중 기억된 기기는 PIN으로 로그인하고 새 기기는 잠기며 표식만으로는 세션이 생기지 않는다', async () => {
  const cookie = marker(await login());
  await attack();
  const before = (await pool.query("select failures,blocked_until from login_guards where key='*'")).rows[0];
  expect((await app.inject({ url: '/api/session', headers: { cookie } })).statusCode).toBe(401);
  expect((await login('', TEST_PIN, '203.0.113.1')).statusCode).toBe(429);
  expect((await login(cookie, '739285')).statusCode).toBe(401);
  const success = await login(cookie);
  expect(success.statusCode).toBe(204);
  expect(marker(success)).not.toBe(cookie);
  expect((await pool.query("select failures,blocked_until from login_guards where key='*'")).rows[0]).toEqual(before);
  expect((await login('', TEST_PIN, '203.0.113.2')).statusCode).toBe(429);
});

test('위조·중복·회전 전 표식은 전체 잠금을 건너뛰지 못한다', async () => {
  const cookie = marker(await login());
  const renewed = await login(cookie);
  expect(renewed.statusCode).toBe(204);
  await attack();
  const stored = (await pool.query('select token_hmac from remembered_devices')).rows[0]?.token_hmac as string;
  const copiedDatabaseHmac = `__Host-awbs_device=${Buffer.from(stored, 'hex').toString('base64url')}`;
  for (const input of [cookie, '__Host-awbs_device=bad', `__Host-awbs_device=${'a'.repeat(43)}`, copiedDatabaseHmac, `${marker(renewed)}; ${marker(renewed)}`]) {
    expect((await login(input, TEST_PIN, '203.0.113.1')).statusCode).toBe(429);
  }
  expect((await login(marker(renewed))).statusCode).toBe(204);
});

test('다른 브라우저로 복사한 표식은 PIN이 있어야 쓰며 한 번 성공하면 원본 사본도 폐기된다', async () => {
  const original = marker(await login());
  await attack();
  expect((await login(original, '739285', '203.0.113.1')).statusCode).toBe(401);
  const copiedBrowser = await login(original, TEST_PIN, '203.0.113.1');
  expect(copiedBrowser.statusCode).toBe(204);
  expect((await login(original)).statusCode).toBe(429);
  expect((await pool.query('select count(*)::int n from remembered_devices')).rows[0]?.n).toBe(1);
});

test('기억된 기기는 주소를 바꿔도 기기별 5회 제한을 피하지 못한다', async () => {
  const cookie = marker(await login());
  await attack();
  for (let i = 1; i <= 5; i++) expect((await login(cookie, '000000', `203.0.113.${String(i)}`)).statusCode).toBe(401);
  const limited = await login(cookie, TEST_PIN, '203.0.113.200');
  expect(limited.statusCode).toBe(429);
  expect(limited.headers['retry-after']).toBe('905');
});

test('프록시 뒤 같은 주소가 잠겨도 기억된 기기는 기기 카운터만 적용하고 주소 잠금을 풀지 않는다', async () => {
  const cookie = marker(await login());
  for (let i = 1; i <= 5; i++) expect((await login('', '000000')).statusCode).toBe(401);
  const before = (await pool.query("select * from login_guards where key like 'ip:%'")).rows;
  expect((await login(cookie)).statusCode).toBe(204);
  expect((await pool.query("select * from login_guards where key like 'ip:%'")).rows).toEqual(before);
  expect((await login('', TEST_PIN)).statusCode).toBe(429);
});

test('두 API 인스턴스의 동시 이중 로그인은 기기 하나만 유지하고 이전 표식은 면제하지 않는다', async () => {
  const cookie = marker(await login());
  await pool.query("update login_guards set failures=2 where key='*'");
  const other = buildApp(pool, false, { origin, lan: false, now: () => now });
  try {
    const results = await Promise.all([login(cookie), login(cookie, TEST_PIN, '192.0.2.1', other)]);
    expect(results.map(result => result.statusCode).sort()).toEqual([204, 429]);
    expect(results.find(result => result.statusCode === 429)?.headers['set-cookie']).toBeUndefined();
    expect((await pool.query('select count(*)::int n from remembered_devices')).rows[0]?.n).toBe(1);
    expect((await pool.query("select failures from login_guards where key='*'")).rows[0]?.failures).toBe(2);
    now += 20_000;
    await pool.query("update login_guards set blocked_until=$1 where key='*'", [now + 10_000]);
    expect((await login(cookie)).statusCode).toBe(429);
  } finally { await other.close(); }
});

test('만료 전후 5초와 PIN 변경에서 서버가 표식의 유효성을 다시 확인한다', async () => {
  const cookie = marker(await login());
  const expires = now + 90 * 86_400_000;
  await attack();
  const changed = buildApp(pool, false, { origin, lan: false, now: () => now, loginPinHash: hashLoginPin('593827') });
  try { expect((await login(cookie, '593827', '192.0.2.2', changed)).statusCode).toBe(429); }
  finally { await changed.close(); }
  now = expires - 5_000;
  await pool.query("update login_guards set blocked_until=$1,seen_at=$2 where key='*'", [now + 10_000, now]);
  expect((await login(cookie, '739285')).statusCode).toBe(401);
  now = expires + 5_000;
  await pool.query("update login_guards set blocked_until=$1,seen_at=$2 where key='*'", [now + 10_000, now]);
  expect((await login(cookie)).statusCode).toBe(429);
});

test('PIN 성공 때 90일을 갱신하고 10개를 넘으면 가장 오래 PIN으로 쓴 기기를 제거한다', async () => {
  const first = marker(await login());
  for (let i = 0; i < 10; i++) { now += 6_000; expect((await login()).statusCode).toBe(204); }
  expect((await pool.query('select count(*)::int n from remembered_devices')).rows[0]?.n).toBe(10);
  expect((await pool.query('select id from remembered_devices where token_hmac=$1', [deviceTokenHash(raw(first), TEST_DEVICE_KEY)])).rows).toEqual([]);
  const fresh = marker(await login());
  now += 6_000;
  const renewed = marker(await login(fresh));
  const row = (await pool.query('select expires_at from remembered_devices where token_hmac=$1', [deviceTokenHash(raw(renewed), TEST_DEVICE_KEY)])).rows[0];
  expect(Number(row?.expires_at)).toBe(now + 90 * 86_400_000);
});

test('CLI에서 개별·전체 폐기하고 잠금 해제는 기본 보존, --forget-devices일 때 전체 폐기한다', async () => {
  const response = await login();
  const first = marker(response);
  const session = (response.headers['set-cookie'] as string[])[0]?.split(';')[0] ?? '';
  const second = marker(await login('', TEST_PIN, '192.0.2.2'));
  const id = (await pool.query('select id from remembered_devices where token_hmac=$1', [deviceTokenHash(raw(first), TEST_DEVICE_KEY)])).rows[0]?.id as string;
  expect(cli('devices', 'revoke', id).status).toBe(0);
  await attack();
  expect((await login(first)).statusCode).toBe(429);
  expect(cli('unlock-login').status).toBe(0);
  expect((await pool.query('select count(*)::int n from remembered_devices')).rows[0]?.n).toBe(1);
  expect(cli('unlock-login', '--unknown').status).toBe(1);
  expect(cli('unlock-login', '--forget-devices').status).toBe(0);
  expect((await pool.query('select count(*)::int n from remembered_devices')).rows[0]?.n).toBe(0);
  expect((await app.inject({ url: '/api/session', headers: { cookie: session } })).statusCode).toBe(200);
  expect((await login()).statusCode).toBe(204);
  expect(cli('devices', 'revoke', 'all').status).toBe(0);
  expect((await pool.query('select count(*)::int n from remembered_devices')).rows[0]?.n).toBe(0);
  await attack();
  expect((await login(second, TEST_PIN, '192.0.2.2')).statusCode).toBe(429);
});

test('개발 HTTP에서는 장기 표식을 발급하지 않는다', async () => {
  const httpsCookie = marker(await login());
  await attack();
  const local = buildApp(pool);
  try {
    const response = await local.inject({ method: 'POST', url: '/api/auth/session', headers: { origin: 'http://127.0.0.1:3100', cookie: httpsCookie }, payload: { method: 'pin', pin: TEST_PIN } });
    expect(response.statusCode).toBe(429);
    await pool.query('delete from login_guards');
    const fresh = await local.inject({ method: 'POST', url: '/api/auth/session', headers: { origin: 'http://127.0.0.1:3100' }, payload: { method: 'pin', pin: TEST_PIN } });
    expect(fresh.statusCode).toBe(204);
    expect(marker(fresh)).toBe('');
  } finally { await local.close(); }
});
