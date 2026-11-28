import { createPool } from '@awbs/db';
import { expect, inject, test } from 'vitest';
import { buildApp } from './pin-fixture.ts';
import { loggerOptions } from '../src/log.ts';

test('GET /health/db는 실제 DB에서 200과 지연 시간을 준다', async () => {
  const pool = createPool(inject('testDatabaseUrl'), { onError: () => undefined });
  const app = buildApp(pool);
  try {
    const response = await app.inject('/health/db');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ db: 'ok', latencyMs: expect.any(Number) as number });
  } finally {
    await app.close();
    await pool.end();
  }
});

test.each([false, true])('신뢰 프록시 없는 공개 준비 점검은 경고하고 전달 헤더 감지는 %s다', async header => {
  const pool = createPool(inject('testDatabaseUrl'), { onError: () => undefined });
  let logs = '';
  const app = buildApp(pool, loggerOptions('info', { write: line => { logs += line; } }), { origin: 'https://public.example', lan: true });
  try {
    expect(logs).toContain('신뢰 프록시 설정이 없습니다');
    const response = await app.inject({ url: '/health/db', headers: header ? { 'x-forwarded-for': '203.0.113.9' } : {} });
    expect(response.statusCode).toBe(200);
    expect(response.json().warnings).toEqual([expect.stringContaining('AWBS_TRUST_PROXY')]);
    if (header) {
      expect(logs).toContain('신뢰하지 않는 프록시 헤더를 받았습니다');
      expect(response.json().warnings[0]).toContain('무시');
      logs = '';
      await app.inject({ url: '/health', headers: { forwarded: 'unknown' } });
      expect(logs).not.toContain('신뢰하지 않는 프록시 헤더');
    }
  } finally { await app.close(); await pool.end(); }
});

test('신뢰 프록시를 지정한 공개 준비 점검은 경고하지 않는다', async () => {
  const pool = createPool(inject('testDatabaseUrl'), { onError: () => undefined });
  let logs = '';
  const app = buildApp(pool, loggerOptions('info', { write: line => { logs += line; } }), { origin: 'https://public.example', lan: true, trustProxy: ['127.0.0.1'] });
  try {
    const response = await app.inject({ url: '/health/db', headers: { 'x-forwarded-for': '203.0.113.9' } });
    expect(response.json().warnings).toBeUndefined();
    expect(logs).not.toContain('AWBS_TRUST_PROXY');
    expect(logs).not.toContain('신뢰하지 않는 프록시');
  } finally { await app.close(); await pool.end(); }
});
