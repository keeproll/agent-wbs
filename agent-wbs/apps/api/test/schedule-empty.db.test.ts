/**
 * 프로젝트 등록 전 GET /api/schedule(error-copy).
 * 설정 화면은 등록 전에도 열리고 「가용 용량 — 관측값」 카드가 이 API를 읽는다. 계약(getSchedule)은 404를 선언하지 않는데
 * 서버가 404 PROJECT_NOT_FOUND를 줘서 화면에 오류 카드가 떴다. 등록 전에는 Task 없는 일정과 실제 Runner 관측값을 준다.
 */
import { afterAll, beforeAll, expect, test } from 'vitest';
import { createRequire } from 'node:module';
import { OPERATIONS } from '@awbs/shared/api';
import { harness, type Harness } from './m208-fixture.ts';

let h: Harness;
const shared = createRequire(new URL('../../../packages/shared/package.json', import.meta.url));
const { Ajv } = shared('ajv') as { Ajv: new (options: object) => { validate: (schema: unknown, data: unknown) => boolean; errorsText: () => string } };
const ajv = new Ajv({ strict: false });

beforeAll(async () => { h = await harness('schedule_empty'); });
afterAll(async () => { await h?.close(); });

test('프로젝트가 없으면 Task 없는 일정과 가용 용량을 200으로 준다(계약 모양 그대로)', async () => {
  expect((await h.owner.query<{ n: number }>('select count(*)::int as n from projects')).rows[0]?.n).toBe(0);
  const res = await h.lead('GET', '/api/schedule');
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const op = OPERATIONS.find((x) => x.id === 'getSchedule');
  expect(ajv.validate(op?.responses[200], res.body), ajv.errorsText()).toBe(true);
  expect(res.body.tasks).toEqual([]);
  expect(res.body.project).toMatchObject({ taskCount: 0, doneCount: 0, totalHours: 0, baselineVersion: 0, baselineEnd: null, target: null });
  // 관측 기록이 없으면 정책 가정값으로 계산했다고 알린다(화면 「기록 부족 — 정책 가정값 사용」).
  expect(res.body.capacity.enough).toBe(false);
  expect(res.body.capacity.days).toHaveLength(7);
  expect(res.body.blackouts).toEqual([]);
});

test('등록 전 작업 불가일도 일정에 그대로 보인다', async () => {
  const blackout = (await h.lead('GET', '/api/settings/blackouts')).body;
  const days = [{ date: '2030-01-01', note: '휴무' }];
  expect((await h.lead('PUT', '/api/settings/blackouts', { ...blackout, days })).status).toBe(200);
  expect((await h.lead('GET', '/api/schedule')).body.blackouts).toEqual(days);
});
