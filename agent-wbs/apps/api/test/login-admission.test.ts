import { createPool } from '@awbs/db';
import { expect, test, vi } from 'vitest';
import { loginAdmission } from '../src/platform/login-admission.ts';
import { buildApp } from './pin-fixture.ts';

test('로그인 입장은 동시 연결과 초당 처리량을 DB 앞에서 제한하고 시계 역행으로 충전하지 않는다', () => {
  let now = 0;
  const limit = loginAdmission(2, () => now);
  expect(limit.enter()).toBe(true);
  expect(limit.enter()).toBe(true);
  expect(limit.enter()).toBe(false);
  limit.leave(); limit.leave();
  for (let i = 0; i < 38; i++) { expect(limit.enter()).toBe(true); limit.leave(); }
  expect(limit.enter()).toBe(false);
  now = -10_000;
  expect(limit.enter()).toBe(false);
  now = 6_000;
  expect(limit.enter()).toBe(true);
  limit.leave();
  for (let i = 0; i < 39; i++) { expect(limit.enter()).toBe(true); limit.leave(); }
  expect(limit.enter()).toBe(false);
});

test('연결을 기다리는 로그인은 두 개만 받고 초과·너무 큰 본문은 DB에 접근하지 않는다', async () => {
  const pool = createPool('postgres://u:p@127.0.0.1:1/awbs_test_admission', { onError: () => undefined });
  const app = buildApp(pool);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const query = vi.spyOn(pool, 'query').mockImplementation(async () => { await held; throw new Error('시험 DB 대기 종료'); });
  const request = () => app.inject({ method: 'POST', url: '/api/auth/session', headers: { origin: 'http://127.0.0.1:3100' }, payload: { method: 'pin', pin: '739284' } });
  try {
    const first = request().then(response => response);
    const second = request().then(response => response);
    await vi.waitFor(() => { expect(query).toHaveBeenCalledTimes(2); });
    const rejected = await request();
    expect(rejected.statusCode).toBe(429);
    expect(rejected.headers['retry-after']).toBe('5');
    expect(query).toHaveBeenCalledTimes(2);
    expect((await app.inject('/health')).statusCode).toBe(200);
    release();
    await Promise.all([first, second]);
    query.mockClear();
    const oversized = await app.inject({ method: 'POST', url: '/api/auth/session', payload: { pin: 'x'.repeat(257) } });
    expect(oversized.statusCode).toBe(400);
    expect(query).not.toHaveBeenCalled();
    await request();
    expect(query).toHaveBeenCalledTimes(1);
  } finally { release(); await app.close(); await pool.end(); }
});
