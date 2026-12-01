import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { loadConfig } from '../../src/config.ts';
import { PaidCalls, paidCallDetail, paidRoom } from '../../src/exec/paid-calls.ts';

const homes: string[] = [];
afterEach(async () => { await Promise.all(homes.splice(0).map(home => rm(home, { recursive: true, force: true }))); });
const home = async () => { const dir = await mkdtemp(join(tmpdir(), 'awbs-paid-')); homes.push(dir); return dir; };
const call = (n: number) => ({ job: { id: `job-${String(n)}`, fence: 1, epoch: 1 } as never, agent: 'Codex' as const, model: 'fake', effort: 'medium' });
const config = (value: string) => loadConfig({ AWBS_RUNNER_TOKEN: 'x'.repeat(43), AWBS_CALL_LIMIT: value }, true);

test('AWBS_CALL_LIMIT=unlimited는 한도 없음으로 받는다(정확한 값만)', () => {
  expect(config('unlimited').agentCallLimit).toBe('unlimited');
  for (const bad of ['Unlimited', 'UNLIMITED', ' unlimited', 'unlimited ', 'inf', 'Infinity', '-1', '']) expect(() => config(bad)).toThrow('AWBS_CALL_LIMIT');
});

test('숫자 한도는 30을 넘어도 0 이상 정수면 받는다(30은 M8 시험용 상한)', () => {
  expect(config('31').agentCallLimit).toBe(31);
  expect(config('1000').agentCallLimit).toBe(1000);
  expect(config('0').agentCallLimit).toBe(0);
  for (const bad of ['1.5', '1e3', '0x10', '99999999999999999999']) expect(() => config(bad)).toThrow('AWBS_CALL_LIMIT');
});

test('한도 없음: 횟수와 상관없이 실행하고 장부는 모든 호출을 기록·번호 매김한다', async () => {
  const dir = await home();
  const paid = new PaidCalls(dir, 'unlimited', 'medium');
  const numbers = [];
  for (let n = 1; n <= 40; n++) numbers.push(await paid.take(call(n)));
  expect(numbers).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
  await paid.finish(40, 'succeeded', 0);
  expect(await paid.available()).toBe(true);
  const ledger = JSON.parse(await readFile(join(dir, 'paid-calls.json'), 'utf8')) as { used: number; calls: { number: number; result: string }[] };
  expect(ledger.used).toBe(40);
  expect(ledger.calls).toHaveLength(40);
  expect(ledger.calls.at(-1)).toMatchObject({ number: 40, result: 'succeeded' });
  // Effort 상한은 그대로
  await expect(paid.take({ ...call(41), effort: 'high' })).rejects.toThrow('AGENT_EFFORT_LIMIT');
  const state = await paid.snapshot();
  expect(paidRoom(state)).toBe(true);
  const head = paidCallDetail(state).split('\n')[0];
  expect(head).toBe('AI 실행 예산 있음 · 한도 없음 · 40회 사용 · 최대 medium · 하위 Agent 꺼짐(안전 경계 미검증, 유효 상한 0)');
  expect(head).not.toContain('unlimited');
});

test('숫자 한도: 다 쓰면 멈추고 문장은 지금 그대로다', async () => {
  const paid = new PaidCalls(await home(), 2);
  await paid.take(call(1)); await paid.take(call(2));
  await expect(paid.take(call(3))).rejects.toThrow('AGENT_CALL_LIMIT');
  expect(await paid.available()).toBe(false);
  expect(paidCallDetail(await paid.snapshot()).split('\n')[0]).toBe('유료 호출 한도 도달: AI 실행 꺼짐 · 2/2회 사용 · 남은 0회 · 최대 high · 하위 Agent 꺼짐(안전 경계 미검증, 유효 상한 0)');
  const off = new PaidCalls(await home(), 0);
  expect(await off.available()).toBe(false);
  expect(paidCallDetail(await off.snapshot()).split('\n')[0]).toContain('유료 호출 한도 0: AI 실행 꺼짐 · 0/0회 사용');
});
