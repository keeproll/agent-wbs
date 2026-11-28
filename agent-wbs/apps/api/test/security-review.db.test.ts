import { TEST_PIN, TEST_PIN_HASH } from './pin-fixture.ts';
import { createPool, recreateTestDatabase, runMigrations, seedSystem } from '@awbs/db';
import { afterAll, beforeAll, beforeEach, expect, inject, test, vi } from 'vitest';
import { buildApp } from './pin-fixture.ts';
import { loggerOptions } from '../src/log.ts';
import { issueRunnerToken } from '../src/platform/credentials.ts';
import { hashLoginPin } from '../src/platform/login-pin.ts';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';

const localOrigin = 'http://127.0.0.1:3100';
const lanOrigin = 'http://192.168.1.20:9100';
const dbUrl = new URL(inject('testDatabaseUrl'));
dbUrl.pathname += '_review';
const owner = createPool(dbUrl.href, { onError: () => undefined });
const appUrl = new URL(dbUrl);
appUrl.searchParams.set('options', '-c role=awbs_app');
const pool = createPool(appUrl.href, { max: 8, onError: () => undefined });
const app = buildApp(pool, false, { origin: lanOrigin, lan: true, port: 3100 });
let effects = 0;
app.post('/api/runner/usage', (request) => ({ count: ++effects, principal: request.platform?.principal }));
beforeAll(async () => {
  await recreateTestDatabase(dbUrl.href);
  await runMigrations(owner);
  await seedSystem(owner);
});
afterAll(async () => { await app.close(); await pool.end(); await owner.end(); });
beforeEach(async () => { await owner.query('delete from login_guards'); });

test('PIN 성공·실패·형식·Origin·로그 비노출과 폐지 경로', async () => {
  let logs = '';
  const local = buildApp(pool, loggerOptions('info', { write: line => { logs += line; } }), { origin: localOrigin, lan: false });
  try {
    for (const [pin, status] of [[TEST_PIN, 204], ['739285', 401], ['73928x', 400], ['73928', 400], ['7392847', 400]] as const) {
      const result = await local.inject({ method: 'POST', url: '/api/auth/session', headers: { origin: localOrigin }, payload: { method: 'pin', pin } });
      expect(result.statusCode, result.body).toBe(status);
      expect(result.body).not.toContain(pin);
      expect(logs).not.toContain(pin);
    }
    expect((await local.inject({ method: 'POST', url: '/api/auth/session', headers: { origin: 'http://evil.test' }, payload: { method: 'pin', pin: TEST_PIN } })).statusCode).toBe(403);
    expect((await local.inject({ method: 'POST', url: '/api/auth/session', headers: { origin: localOrigin }, payload: { method: 'link', token: 'obsolete' } })).statusCode).toBe(400);
    expect((await local.inject('/api/auth/options')).statusCode).toBe(404);
  } finally { await local.close(); }
});

test('분산·동시 실패도 전체 기준으로 잠그고 재시작·시계 역행 뒤에도 점증하며 상한이 있다', async () => {
  let now = Date.now();
  const options = { origin: localOrigin, lan: false, now: () => now };
  const local = buildApp(pool, false, options);
  const login = (server = local, address = '192.0.2.1', pin = '000000') => server.inject({ method: 'POST', url: '/api/auth/session', remoteAddress: address, headers: { origin: localOrigin }, payload: { method: 'pin', pin } });
  try {
    const responses = await Promise.all(Array.from({ length: 20 }, (_, index) => login(local, `192.0.2.${String(index + 1)}`)));
    expect(responses.filter(result => result.statusCode === 401)).toHaveLength(5);
    expect(responses.filter(result => result.statusCode === 429)).toHaveLength(15);
    const restarted = buildApp(pool, false, options);
    try {
      now -= 2_300;
      const limited = await login(restarted, '198.51.100.1', TEST_PIN);
      expect(limited.statusCode).toBe(429);
      expect(Number(limited.headers['retry-after'])).toBeGreaterThanOrEqual(10);
      now += 12_300;
      let previous = 10;
      for (let i = 0; i < 11; i++) {
        expect((await login(restarted, `198.51.100.${String(i + 2)}`)).statusCode).toBe(401);
        const blocked = await login(restarted, '203.0.113.1', TEST_PIN);
        expect(blocked.statusCode).toBe(429);
        const seconds = Number(blocked.headers['retry-after']);
        expect(seconds).toBeGreaterThanOrEqual(previous);
        expect(seconds).toBeLessThanOrEqual(905);
        previous = seconds;
        now += seconds * 1000;
      }
      expect(previous).toBe(905);
      expect((await login(restarted, '203.0.113.1', TEST_PIN)).statusCode).toBe(204);
      expect((await pool.query("select failures from login_guards where key='*'")).rows[0]?.failures).toBe(0);
    } finally { await restarted.close(); }
  } finally { await local.close(); }
});

test('기본 로그인 시계는 실행 중 벽시계가 역행해도 단조 증가한다', async () => {
  const before = performance.timeOrigin + performance.now();
  const wall = vi.spyOn(Date, 'now').mockReturnValue(0);
  const local = buildApp(pool, false, { origin: localOrigin, lan: false });
  try {
    expect((await local.inject({ method: 'POST', url: '/api/auth/session', headers: { origin: localOrigin }, payload: { method: 'pin', pin: TEST_PIN } })).statusCode).toBe(204);
    expect(Number((await pool.query("select seen_at from login_guards where key='*'")).rows[0]?.seen_at)).toBeGreaterThanOrEqual(Math.floor(before));
  } finally { wall.mockRestore(); await local.close(); }
});

test('주소별 5회 실패 제한은 다른 주소의 성공으로 풀리지 않고 성공한 주소만 초기화한다', async () => {
  let now = Date.now();
  const local = buildApp(pool, false, { origin: localOrigin, lan: false, now: () => now });
  const login = (address: string, pin: string) => local.inject({ method: 'POST', url: '/api/auth/session', remoteAddress: address, headers: { origin: localOrigin }, payload: { method: 'pin', pin } });
  try {
    for (let i = 0; i < 5; i++) {
      expect((await login('192.0.2.1', '000000')).statusCode).toBe(401);
      expect((await login('192.0.2.2', TEST_PIN)).statusCode).toBe(204);
    }
    const limited = await login('192.0.2.1', TEST_PIN);
    expect(limited.statusCode).toBe(429);
    expect(Number(limited.headers['retry-after'])).toBe(65);
    now += 65_000;
    expect((await login('192.0.2.1', TEST_PIN)).statusCode).toBe(204);
    for (let i = 0; i < 4; i++) {
      expect((await login('192.0.2.1', '000000')).statusCode).toBe(401);
      expect((await login('192.0.2.2', TEST_PIN)).statusCode).toBe(204);
    }
    expect((await login('192.0.2.1', TEST_PIN)).statusCode).toBe(204);
  } finally { await local.close(); }
});

test.each([undefined, ['127.0.0.1']])('XFF는 지정한 프록시에서 온 경우에만 사용한다 (%j)', async trustProxy => {
  const local = buildApp(pool, false, { origin: localOrigin, lan: false, ...(trustProxy ? { trustProxy } : {}) });
  try {
    for (const remoteAddress of ['127.0.0.1', '192.0.2.10']) {
      for (let i = 0; i < 5; i++) {
        const response = await local.inject({ method: 'POST', url: '/api/auth/session', remoteAddress, headers: { origin: localOrigin, 'x-forwarded-for': `203.0.113.${String(i + 1)}` }, payload: { method: 'pin', pin: TEST_PIN } });
        expect(response.statusCode).toBe(204);
      }
    }
    expect((await pool.query("select count(*)::int n from login_guards where key<>'*'")).rows[0]?.n).toBe(trustProxy ? 6 : 2);
  } finally { await local.close(); }
});

test('HTTPS 쿠키·CSRF·Origin·12시간 고정 만료와 PIN 변경 세션 폐기', async () => {
  const origin = 'https://127.0.0.1:8443';
  const local = buildApp(pool, false, { origin, lan: false });
  const changed = buildApp(pool, false, { origin, lan: false, loginPinHash: hashLoginPin('593827') });
  const same = buildApp(pool, false, { origin, lan: false, loginPinHash: TEST_PIN_HASH });
  try {
    const login = await local.inject({ method: 'POST', url: '/api/auth/session', headers: { origin }, payload: { method: 'pin', pin: TEST_PIN } });
    expect(login.statusCode).toBe(204);
    expect(login.headers['set-cookie']).toMatch(/^__Host-awbs_session=.+; Path=\/; Max-Age=43200; HttpOnly; SameSite=Strict; Secure$/);
    expect(login.headers['set-cookie']).not.toContain('Domain=');
    let cookie = String(login.headers['set-cookie']).split(';')[0] ?? '';
    let session = await local.inject({ url: '/api/session', headers: { cookie } });
    expect(session.json().method).toBe('pin');
    expect(Date.parse(session.json().expiresAt) - Date.now()).toBeGreaterThan(43_190_000);
    expect((await same.inject({ url: '/api/session', headers: { cookie } })).statusCode).toBe(200);
    expect((await changed.inject({ url: '/api/session', headers: { cookie } })).statusCode).toBe(401);
    const replacement = await local.inject({ method: 'POST', url: '/api/auth/session', headers: { origin, cookie }, payload: { method: 'pin', pin: TEST_PIN } });
    expect(replacement.statusCode).toBe(204);
    expect((await local.inject({ url: '/api/session', headers: { cookie } })).statusCode).toBe(401);
    cookie = String(replacement.headers['set-cookie']).split(';')[0] ?? '';
    session = await local.inject({ url: '/api/session', headers: { cookie } });
    expect((await local.inject({ url: '/api/session', headers: { cookie: cookie.replace('__Host-', '') } })).statusCode).toBe(401);
    expect((await local.inject({ url: '/api/session', headers: { cookie: `${cookie}; ${cookie}` } })).statusCode).toBe(401);
    expect((await local.inject({ method: 'DELETE', url: '/api/auth/session', headers: { origin, cookie } })).statusCode).toBe(403);
    const logout = await local.inject({ method: 'DELETE', url: '/api/auth/session', headers: { origin, cookie, 'x-csrf-token': session.json().csrfToken } });
    expect(logout.statusCode).toBe(204);
    expect(logout.headers['set-cookie']).toBe('__Host-awbs_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict; Secure');
    expect((await local.inject({ url: '/api/session', headers: { cookie } })).statusCode).toBe(401);
  } finally { await Promise.all([local.close(), same.close(), changed.close()]); }
});

test('실제 재시작은 같은 PIN 세션을 유지하고 변경 때 영구 폐기한다', async () => {
  const local = buildApp(pool, false, { origin: localOrigin, lan: false });
  const response = await local.inject({ method: 'POST', url: '/api/auth/session', headers: { origin: localOrigin }, payload: { method: 'pin', pin: TEST_PIN } });
  const cookie = String(response.headers['set-cookie']).split(';')[0] ?? '';
  try {
    for (const pin of [TEST_PIN, '593827']) {
      const server = createServer();
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('시험 포트 없음');
      server.close();
      await once(server, 'close');
      const child = spawn(process.execPath, ['--conditions=awbs-source', new URL('../src/main.ts', import.meta.url).pathname], {
        env: { DATABASE_URL: appUrl.href, AWBS_LOGIN_PIN: pin, AWBS_PORT: String(address.port) },
      });
      let output = '';
      child.stdout.on('data', chunk => { output += String(chunk); });
      child.stderr.on('data', chunk => { output += String(chunk); });
      const closed = once(child, 'close');
      try {
        while (!output.includes('Server listening')) {
          await Promise.race([once(child.stdout, 'data'), closed]);
          if (child.exitCode !== null) throw new Error('시험 API 기동 실패');
        }
        expect(output).not.toContain(pin);
        expect((await local.inject({ url: '/api/session', headers: { cookie } })).statusCode).toBe(pin === TEST_PIN ? 200 : 401);
      } finally { child.kill('SIGTERM'); await closed; }
    }
    expect((await pool.query('select count(*)::int n from lead_sessions where pin_hash=$1', [TEST_PIN_HASH])).rows[0]?.n).toBe(0);
  } finally { await local.close(); }
});

test('L3: Runner 토큰으로 팀장 GET을 호출하면 403이다', async () => {
  const token = await issueRunnerToken(pool, 'runner-read', 'fake');
  expect((await app.inject({ url: '/api/settings/app-url', headers: { authorization: `Bearer ${token}`, 'x-project-epoch': '1' } })).statusCode).toBe(403);
});

test('L3: 본문 Runner ID 위조는 업무 처리 전에 거부한다', async () => {
  const token = await issueRunnerToken(pool, 'runner-identity', 'fake');
  const before = effects;
  const response = await app.inject({ method: 'POST', url: '/api/runner/usage',
    headers: { authorization: `Bearer ${token}`, 'x-project-epoch': '1', 'idempotency-key': crypto.randomUUID() }, payload: { runnerId: 'other-runner' } });
  expect(response.statusCode).toBe(403);
  expect(effects).toBe(before);
});

test('L3: 서로 다른 Runner의 같은 멱등 키는 각각 처리하고 각자의 응답만 재생한다', async () => {
  const tokens = await Promise.all(['scope-a', 'scope-b'].map((id) => issueRunnerToken(pool, id, 'fake')));
  const key = crypto.randomUUID();
  const request = (token: string) => app.inject({ method: 'POST', url: '/api/runner/usage',
    headers: { authorization: `Bearer ${token}`, 'x-project-epoch': '1', 'idempotency-key': key }, payload: { value: 'same' } });
  const first = await Promise.all(tokens.map(request));
  expect(first.map((response) => response.statusCode)).toEqual([200, 200]);
  expect(first.map((response) => response.headers['idempotency-replayed'])).toEqual([undefined, undefined]);
  expect(first.map((response) => response.json<{ principal: string }>().principal)).toEqual(['runner:scope-a', 'runner:scope-b']);
  const replay = await Promise.all(tokens.map(request));
  expect(replay.map((response) => response.body)).toEqual(first.map((response) => response.body));
  expect(replay.map((response) => response.headers['idempotency-replayed'])).toEqual(['true', 'true']);
});
