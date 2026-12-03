import { TEST_PIN } from './pin-fixture.ts';
import { createPool, recreateTestDatabase, runMigrations, seedSystem } from '@awbs/db';
import { OPERATIONS } from '@awbs/shared/api';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { afterAll, beforeAll, describe, expect, inject, test } from 'vitest';
import { buildApp } from './pin-fixture.ts';
import { issueRunnerToken } from '../src/platform/credentials.ts';
import { subjectHash, type JudgedSource } from '../src/tasks/hash.ts';

/*
 * M2-07의 나머지 Planning API: 추정·재조정(D-10, owner 가정 가동률 60%·임계값 1일), 분할 요청·예외(G§5.2-1),
 * Planning의 Task 판단 보고(contracts §3.3 /plan), Planning 세션·교차 검토와 팀장 Planning 화면 API(G§4.5).
 */

const origin = 'http://127.0.0.1:3100';
const dbUrl = new URL(inject('testDatabaseUrl'));
dbUrl.pathname += '_planning_api';
const ownerPool = createPool(dbUrl.href, { max: 4, onError: () => undefined });
const appUrl = new URL(dbUrl);
appUrl.searchParams.set('options', '-c role=awbs_app');
const pool = createPool(appUrl.href, { max: 12, onError: () => undefined });
const app = buildApp(pool, false, { origin, lan: false });

const shared = createRequire(new URL('../../../packages/shared/package.json', import.meta.url));
const { Ajv } = shared('ajv') as { Ajv: new (options: object) => { validate: (schema: unknown, data: unknown) => boolean; errorsText: () => string } };
const ajv = new Ajv({ strict: false });
function expectShape(id: string, status: number, body: unknown) {
  const op = OPERATIONS.find((item) => item.id === id);
  if (!op) throw new Error(id);
  expect(ajv.validate(op.responses[status], body), `${id} ${String(status)}: ${ajv.errorsText()}`).toBe(true);
}

let cookie = '';
let csrf = '';
let bearer = '';
let epoch = 1;
let projectId = '';
let wp = '';

const call = (method: 'GET' | 'POST', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: { cookie, origin, 'x-csrf-token': csrf }, ...(payload === undefined ? {} : { payload: payload as object }) });
const runner = (url: string, payload: unknown) =>
  app.inject({ method: 'POST', url, headers: { authorization: `Bearer ${bearer}`, 'x-project-epoch': String(epoch), 'idempotency-key': randomUUID() }, payload: payload as object });
const errorOf = (response: { json: <T>() => T }) => response.json<{ error: { code: string; errors: { path: string; rule: string }[]; details?: unknown } }>().error;

async function task(body: Record<string, unknown> = {}): Promise<string> {
  const response = await call('POST', `/api/projects/${projectId}/tasks`, { title: '작업', wbsNodeId: wp, workType: 'Implementation', primaryDomain: 'BE', ...body });
  expect(response.statusCode, response.body).toBe(201);
  return response.json<{ taskKey: string }>().taskKey;
}
interface Detail { id: string; updatedAt: string; title: string; spec: { overview: JudgedSource['overview']; spec: Record<string, string[]>; ac: JudgedSource['ac'] }; outputs: JudgedSource['outputs']; designs: JudgedSource['designs']; conflictGroup: string | null; split: { exceptions: { rule: string; why: string }[]; judgedRules: unknown } | null; grades: { dev: { modelId: string } | null } }
const detail = async (key: string) => (await call('GET', `/api/tasks/${key}`)).json<Detail>();
const sourceOf = (d: Detail): JudgedSource => ({ title: d.title, overview: d.spec.overview, spec: d.spec.spec, ac: d.spec.ac, outputs: d.outputs, designs: d.designs, conflictGroup: d.conflictGroup });
const idOf = async (key: string) => (await ownerPool.query<{ id: string }>('select id from tasks where task_key=$1', [key])).rows[0]?.id ?? '';
async function job(kind = 'planning') {
  return (await ownerPool.query<{ id: string }>(
    "insert into runner_jobs(project_id,kind,payload,state,fence,epoch,dedup_key,lease_owner,lease_until) values($1,$2,'{}','leased',1,$3,$4,'r',now()+interval '1 minute') returning id",
    [projectId, kind, epoch, `test:${randomUUID()}`])).rows[0]?.id ?? '';
}
const estimateItem = (taskKey: string, est: number) => ({ taskKey, estHours: est, loHours: est, hiHours: est, confidence: '중', basis: '근거', agreedBy: ['Claude', 'Codex'] });

beforeAll(async () => {
  await recreateTestDatabase(dbUrl.href);
  await runMigrations(ownerPool);
  await seedSystem(ownerPool);
  epoch = (await ownerPool.query<{ epoch: number }>('select epoch from system_state where id=1')).rows[0]?.epoch ?? 1;
  projectId = (await ownerPool.query<{ id: string }>(
    "insert into projects(name,repo_url,repo_owner,repo_name,lead_instruction,phase) values('테스트','https://github.com/o/r','o','r','','active') returning id")).rows[0]?.id ?? '';
  const phase = (await ownerPool.query<{ id: string }>("insert into wbs_nodes(project_id,node_key,kind,parent_id,title,sort_order) values($1,'p1','phase',null,'p1',0) returning id", [projectId])).rows[0]?.id;
  wp = (await ownerPool.query<{ id: string }>("insert into wbs_nodes(project_id,node_key,kind,parent_id,title,sort_order) values($1,'wp1','work_package',$2,'wp1',0) returning id", [projectId, phase])).rows[0]?.id ?? '';
  const token = TEST_PIN;
  const login = await app.inject({ method: 'POST', url: '/api/auth/session', headers: { origin }, payload: { method: 'pin', pin: token } });
  cookie = String(login.headers['set-cookie']).split(';')[0] ?? '';
  csrf = (await app.inject({ url: '/api/session', headers: { cookie } })).json<{ csrfToken: string }>().csrfToken;
  bearer = await issueRunnerToken(pool, 'planning-api-runner', 'fake');
  // Task 판단 보고는 허용 모델 밖 등급을 저장하지 않고, 허용 모델이 없으면 막는다(Codex 리뷰 P2). 시험 등급의 모델을 허용해 둔다.
  const efforts = ['low', 'medium', 'high', 'xhigh', 'max'];
  await ownerPool.query(`insert into agent_models(agent,model_id,rank,allowed,report) values('Claude','claude-sonnet-5-5',1,true,$1),('Codex','gpt-5.5',1,true,$2)
    on conflict (agent,model_id) do update set allowed=true,report=excluded.report`, [{ id: 'claude-sonnet-5-5', label: '시험', efforts }, { id: 'gpt-5.5', label: '시험', efforts }]);
});
afterAll(async () => { await app.close(); await pool.end(); await ownerPool.end(); });

describe('planning 추정·재조정', () => {
  test('두 Agent의 원래 추정은 저장·조회되고 뒤집힌 원본 범위는 거부한다', async () => {
    const key = await task();
    const independentEstimates = {
      Claude: { loHours: 1, estHours: 1.5, hiHours: 2.5, confidence: '상', basis: '구현과 검증' },
      Codex: { loHours: 2, estHours: 3, hiHours: 5, confidence: '상', basis: '관련 시험 포함' },
    };
    const response = await runner('/api/planning/estimates', { jobId: await job('estimate'), fence: 1,
      items: [{ ...estimateItem(key, 2.3), loHours: 1, hiHours: 5, independentEstimates }] });
    expect(response.statusCode, response.body).toBe(200);
    const got = await call('GET', `/api/tasks/${key}`);
    expectShape('getTask', 200, got.json());
    expect(got.json<{ estimate: { independentEstimates: unknown } }>().estimate.independentEstimates).toEqual(independentEstimates);
    const bad = await runner('/api/planning/estimates', { jobId: await job('estimate'), fence: 1,
      items: [{ ...estimateItem(key, 2.3), independentEstimates: { ...independentEstimates, Codex: { ...independentEstimates.Codex, estHours: 6 } } }] });
    expect(bad.statusCode).toBe(400);
    expect((await ownerPool.query('select 1 from task_estimates where task=$1', [await idOf(key)])).rowCount).toBe(1);
  });

  test('추정은 추가 전용으로 쌓이고 이력을 남기며, 기준이 없으면 재조정을 같은 요청에서 기록한다(자동 재조정 끔 = pending)', async () => {
    const a = await task();
    const response = await runner('/api/planning/estimates', { jobId: await job('estimate'), fence: 1, items: [estimateItem(a, 3)] });
    expect(response.statusCode, response.body).toBe(200);
    expectShape('submitEstimates', 200, response.json());
    const { replan } = response.json<{ replan?: { replanId: string; baselineVersion: number | null; moved: { taskKey: string; kind: string }[] } }>();
    expect(replan?.baselineVersion).toBeNull();
    expect(replan?.moved.find((m) => m.taskKey === a)?.kind).toBe('new');
    const status = (await ownerPool.query<{ status: string }>('select status from replans where rp_key=$1', [replan?.replanId])).rows[0]?.status;
    expect(status).toBe('pending');
    const again = await runner('/api/planning/estimates', { jobId: await job('estimate'), fence: 1, items: [estimateItem(a, 4)] });
    expect(again.statusCode).toBe(200);
    expect((await ownerPool.query('select 1 from task_estimates where task=$1', [await idOf(a)])).rowCount).toBe(2);
    expect((await ownerPool.query("select 1 from task_history h where h.task=$1 and h.kind='추정'", [await idOf(a)])).rowCount).toBe(2);
  });

  test('완료 Task 추정은 409, 없는 Task 404, 낙관>예상은 400', async () => {
    const done = await task();
    await ownerPool.query("update tasks set status='done',act_start=now()-interval '1 hour',act_end=now() where task_key=$1", [done]);
    expect(errorOf(await runner('/api/planning/estimates', { jobId: await job('estimate'), fence: 1, items: [estimateItem(done, 2)] })).code).toBe('INVALID_TRANSITION');
    expect(errorOf(await runner('/api/planning/estimates', { jobId: await job('estimate'), fence: 1, items: [estimateItem('TASK-9999', 2)] })).code).toBe('TASK_NOT_FOUND');
    const bad = await runner('/api/planning/estimates', { jobId: await job('estimate'), fence: 1, items: [{ ...estimateItem(done, 2), loHours: 5 }] });
    expect(errorOf(bad).errors.map((e) => e.rule)).toEqual(['estimateBounds']);
  });

  test('재조정 요청: 자동 재조정이 꺼지면 202 pending(기준 없음), 켜지면 201과 새 기준 버전. 팀장 재조정 실행은 항상 201 확정', async () => {
    const off = await runner('/api/planning/replans', { jobId: await job(), fence: 1, trigger: '입력 변경', capacity: { rate: 0.9, concurrency: 1, subRatio: 0 } });
    expect(off.statusCode, off.body).toBe(202);
    expectShape('requestReplan', 202, off.json());
    expect(off.json<{ baselineVersion: number | null }>().baselineVersion).toBeNull();
    await ownerPool.query('update schedule_policy set auto_replan=true');
    try {
      const on = await runner('/api/planning/replans', { jobId: await job(), fence: 1, trigger: '입력 변경', capacity: { rate: 0.9, concurrency: 1, subRatio: 0 } });
      expect(on.statusCode, on.body).toBe(201);
      const v = on.json<{ baselineVersion: number }>().baselineVersion;
      expect(v).toBeGreaterThan(0);
      // 제출 용량은 참고값이다. 서버는 저장된 정책(owner 가정 가동률 60%)으로 계산한다.
      expect(Number((await ownerPool.query<{ rate: string }>('select applied_rate as rate from schedule_baselines where v=$1', [v])).rows[0]?.rate)).toBe(0.6);
    } finally { await ownerPool.query('update schedule_policy set auto_replan=null'); }
    const manual = await call('POST', '/api/replans/run');
    expect(manual.statusCode, manual.body).toBe(201);
    expectShape('runReplan', 201, manual.json());
    expect(manual.json<{ baselineVersion: number | null }>().baselineVersion).toBeGreaterThan(1);
    const list = await call('GET', '/api/replans?limit=2');
    expect(list.statusCode).toBe(200);
    expectShape('listReplans', 200, list.json());
    const page = list.json<{ items: { status: string; actor: string }[]; nextCursor: string | null }>();
    expect(page.items[0]).toMatchObject({ status: 'applied', actor: '팀장' });
    expect(page.nextCursor).not.toBeNull();
    const next = (await call('GET', `/api/replans?limit=2&cursor=${page.nextCursor ?? ''}`)).json<{ items: unknown[] }>();
    expect(next.items.length).toBeGreaterThan(0);
  });

  test('기준과 어긋남이 임계값(1일) 미만이면 재추정해도 재조정을 기록하지 않는다', async () => {
    const a = await task();
    expect((await call('POST', '/api/replans/run')).statusCode).toBe(201);
    const before = Number((await ownerPool.query<{ n: string }>('select count(*) as n from replans')).rows[0]?.n);
    const response = await runner('/api/planning/estimates', { jobId: await job('estimate'), fence: 1, items: [estimateItem(a, 0)] });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json<{ replan?: unknown }>().replan).toBeUndefined();
    expect(Number((await ownerPool.query<{ n: string }>('select count(*) as n from replans')).rows[0]?.n)).toBe(before);
  });

  test('낡은 fence의 Planning 보고는 409 LEASE_LOST', async () => {
    const response = await runner('/api/planning/replans', { jobId: await job(), fence: 7, trigger: 't', capacity: { rate: 0.5, concurrency: 1, subRatio: 0 } });
    expect(errorOf(response).code).toBe('LEASE_LOST');
  });
});

describe('planning 분할 요청·예외 사유', () => {
  test('설정의 분할 점검과 Runner 분할 입력은 같은 원래 추정 판정을 쓴다', async () => {
    const key = await task();
    const independentEstimates = {
      Claude: { loHours: 1, estHours: 1.5, hiHours: 2.5, confidence: '상', basis: '구현과 검증' },
      Codex: { loHours: 2, estHours: 3, hiHours: 5, confidence: '상', basis: '관련 시험 포함' },
    };
    const submit = async (originals: boolean) => {
      const response = await runner('/api/planning/estimates', { jobId: await job('estimate'), fence: 1,
        items: [{ ...estimateItem(key, 2.3), loHours: 1, hiHours: 5, ...(originals && { independentEstimates }) }] });
      expect(response.statusCode, response.body).toBe(200);
    };
    const split = async () => {
      const response = await call('POST', `/api/tasks/${key}/split`, { updatedAt: (await detail(key)).updatedAt });
      expect(response.statusCode, response.body).toBe(202);
      return response.json<{ jobId: string }>().jobId;
    };
    await submit(true);
    const current = await split();
    const payload = (await ownerPool.query<{ payload: { policy: { uncertainty: { uncertain: boolean; basis: string } } } }>('select payload from runner_jobs where id=$1', [current])).rows[0]?.payload;
    expect(payload?.policy.uncertainty).toMatchObject({ uncertain: false, basis: expect.stringContaining('모두 불확실 조건에 해당하지 않음') });
    const checks = (await call('GET', '/api/settings/split/violations')).json<{ items: { taskKey: string; items: { rule: string; status: string; detail: string }[] }[] }>();
    expect(checks.items.some(t => t.taskKey === key)).toBe(false);
    await submit(false);
    const legacy = await split();
    expect(legacy).not.toBe(current);
    const legacyPayload = (await ownerPool.query<{ payload: { policy: { uncertainty: { uncertain: boolean; basis: string } } } }>('select payload from runner_jobs where id=$1', [legacy])).rows[0]?.payload;
    expect(legacyPayload?.policy.uncertainty).toMatchObject({ uncertain: true, basis: expect.stringContaining('원래 추정 기록 없음 — 기존 방식으로 판정') });
    const legacyChecks = (await call('GET', '/api/settings/split/violations')).json<typeof checks>();
    expect(legacyChecks.items.find(t => t.taskKey === key)?.items.find(i => i.rule === 'unknown')).toMatchObject({ status: '위반', detail: `${legacyPayload?.policy.uncertainty.basis ?? ''} — 선행 분석 Task 없음` });
  });

  test.each(['Implementation', 'Analysis'])('%s Task의 분할 요청은 workType·내용·hash를 실은 split job을 하나 만든다', async (workType) => {
    const key = await task({ title: '분할할 작업', workType });
    const d = await detail(key);
    const response = await call('POST', `/api/tasks/${key}/split`, { updatedAt: d.updatedAt });
    expect(response.statusCode, response.body).toBe(202);
    expectShape('splitTask', 202, response.json());
    const { jobId } = response.json<{ jobId: string }>();
    const stored = (await ownerPool.query<{ kind: string; payload: { tasks: { taskKey: string; workType: string; subjectHash: string; content: { title: string } }[]; wbs: { tasks: { taskKey: string; workType: string }[] } } }>('select kind,payload from runner_jobs where id=$1', [jobId])).rows[0];
    expect(stored?.kind).toBe('split');
    expect(stored?.payload.tasks).toEqual([expect.objectContaining({ taskKey: key, workType, subjectHash: subjectHash(sourceOf(d)), content: expect.objectContaining({ title: '분할할 작업' }) })]);
    expect(stored?.payload.wbs.tasks.find((task) => task.taskKey === key)?.workType).toBe(workType);
    expect(stored?.payload.tasks[0]?.content).not.toHaveProperty('workType');
    const again = await call('POST', `/api/tasks/${key}/split`, { updatedAt: (await detail(key)).updatedAt });
    expect(again.json<{ jobId: string }>().jobId).toBe(jobId);
    expect(errorOf(await call('POST', `/api/tasks/${key}/split`, { updatedAt: '2020-01-01T00:00:00Z' })).code).toBe('VERSION_CONFLICT');
  });

  test('시작한 Task는 분할 요청 409, 위반·의심 기준만 예외 사유로 기록한다', async () => {
    const key = await task({ title: '조회 및 수정' });
    await ownerPool.query("update tasks set status='running' where task_key=$1", [key]);
    expect(errorOf(await call('POST', `/api/tasks/${key}/split`, { updatedAt: (await detail(key)).updatedAt })).code).toBe('INVALID_TRANSITION');
    const ok = await call('POST', `/api/tasks/${key}/split-exceptions`, { updatedAt: (await detail(key)).updatedAt, rule: 'one', why: '같은 화면 흐름이라 함께 검증' });
    expect(ok.statusCode, ok.body).toBe(201);
    expectShape('addSplitException', 201, ok.json());
    expect((await detail(key)).split?.exceptions).toEqual([expect.objectContaining({ rule: 'one', why: '같은 화면 흐름이라 함께 검증' })]);
    const notFlagged = await call('POST', `/api/tasks/${key}/split-exceptions`, { updatedAt: (await detail(key)).updatedAt, rule: 'cg', why: 'x' });
    expect(errorOf(notFlagged).code).toBe('VALIDATION_FAILED');
    const fresh = await task({ title: '시작 전 및 작업' });
    expect(errorOf(await call('POST', `/api/tasks/${fresh}/split-exceptions`, { updatedAt: (await detail(fresh)).updatedAt, rule: 'one', why: 'x' })).code).toBe('INVALID_TRANSITION');
  });
});

describe('planning Task 판단 보고(/plan)', () => {
  const plan = (key: string, body: Record<string, unknown>) => job().then((jobId) => runner(`/api/planning/tasks/${key}/plan`, {
    jobId, fence: 1, grades: { dev: { modelId: 'claude-sonnet-5-5', effort: 'high', reason: '구현' }, qa: { modelId: 'gpt-5.5', effort: 'high', reason: '검증' } },
    subagents: { dev: [], qa: [], basis: '' }, conflictGroup: null, ...body,
  }));
  const judged = (hash: string) => ({ schemaVersion: 1, items: ['revert', 'contract', 'refactor'].map((rule) => ({ rule, result: 'met', agreedBy: ['Claude', 'Codex'], basis: '근거', judgedAt: '2026-11-26T00:00:00Z', sourceRef: `sha256:${hash}`, subjectHash: hash })) });

  test('옛 입력 판단은 새 hash를 보내도 409이고 같은 변경 후 입력의 판단만 그대로 저장한다', async () => {
    const key = await task();
    const before = await detail(key);
    const hash = subjectHash(sourceOf(before));
    const afterHash = subjectHash({ ...sourceOf(before), conflictGroup: 'orders' });
    const stale = await plan(key, { judgedRules: judged('e'.repeat(64)) });
    expect(errorOf(stale).code).toBe('VERSION_CONFLICT');
    const oldInput = judged(afterHash);
    oldInput.items.forEach((item) => { item.sourceRef = `sha256:${hash}`; });
    const rejected = await plan(key, { judgedRules: oldInput, conflictGroup: { name: 'orders', reason: '같은 테이블' } });
    expect(rejected.statusCode, rejected.body).toBe(409);
    expect(rejected.json<{ error: { details: { subjectHash: string } } }>().error.details.subjectHash).toBe(afterHash);
    expect((await detail(key)).conflictGroup).toBeNull();
    expect((await detail(key)).split?.judgedRules ?? null).toBeNull();
    const correct = judged(afterHash);
    const ok = await plan(key, { judgedRules: correct, conflictGroup: { name: 'orders', reason: '같은 테이블' } });
    expect(ok.statusCode, ok.body).toBe(204);
    const d = await detail(key);
    expect(d.conflictGroup).toBe('orders');
    expect(d.grades.dev?.modelId).toBe('claude-sonnet-5-5');
    // 서버가 새 지문을 찍지 않고 Runner가 보낸 판단을 그대로 보관한다.
    expect(subjectHash(sourceOf(d))).not.toBe(hash);
    expect(d.split?.judgedRules).toEqual(correct);
    const kinds = (await ownerPool.query<{ kind: string }>('select kind from task_history where task=$1 order by at', [await idOf(key)])).rows.map((r) => r.kind);
    expect(kinds).toEqual(expect.arrayContaining(['분할 판단', '충돌 묶음', '등급']));
  });

  test('등급 재판단 작업(policy.rejudge)의 대상 역할은 M2-08 applyRegrade로 검사·저장한다(M2 통합)', async () => {
    const key = await task({ assigneeAgent: 'Claude' });
    await ownerPool.query(`insert into agent_models(agent,model_id,rank,allowed,report) values('Claude','claude-sonnet-5-5',1,true,$1)
      on conflict (agent,model_id) do update set allowed=true,report=excluded.report`, [{ id: 'claude-sonnet-5-5', label: '시험', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] }]);
    const rejudgeJob = async () => (await ownerPool.query<{ id: string }>(
      "insert into runner_jobs(project_id,kind,payload,state,fence,epoch,dedup_key,lease_owner,lease_until) values($1,'estimate',$2,'leased',1,$3,$4,'r',now()+interval '1 minute') returning id",
      [projectId, { tasks: [], policy: { rejudge: { reason: 'model_disallowed', trigger: '시험', targets: [{ taskKey: key, roles: ['dev'] }] } } }, epoch, `test:${randomUUID()}`])).rows[0]?.id ?? '';
    const send = async (dev: Record<string, unknown>) => runner(`/api/planning/tasks/${key}/plan`, {
      jobId: await rejudgeJob(), fence: 1, grades: { dev, qa: { modelId: 'gpt-5.5', effort: 'medium', reason: '검증' } }, subagents: { dev: [], qa: [], basis: '' }, conflictGroup: null,
    });
    // 허용 목록에 없는 모델은 재판단 결과로 저장하지 않는다(applyRegrade의 허용·매핑 검사).
    const bad = await send({ modelId: 'claude-unknown-9', effort: 'high', reason: '시험' });
    expect(bad.statusCode, bad.body).toBe(400);
    expect(errorOf(bad).errors.map((e) => e.path)).toEqual(['modelId']);
    const ok = await send({ modelId: 'claude-sonnet-5-5', effort: 'high', reason: '허용 모델 중 차상위' });
    expect(ok.statusCode, ok.body).toBe(204);
    expect((await detail(key)).grades.dev?.modelId).toBe('claude-sonnet-5-5');
    const rows = (await ownerPool.query<{ kind: string; actor: string; ref: { role?: string; field?: string } }>('select kind,actor,ref from task_history where task=$1 order by at', [await idOf(key)])).rows;
    expect(rows).toContainEqual(expect.objectContaining({ kind: '실행 등급', actor: 'Planning Agent', ref: expect.objectContaining({ role: 'dev' }) }));
    // 재판단 대상이 아닌 역할(qa)의 답은 저장하지 않는다(Codex 리뷰 P1: 역할을 지정한 재판단 job은 그 역할만 바꾼다).
    expect(rows).not.toContainEqual(expect.objectContaining({ ref: expect.objectContaining({ field: 'grades.qa' }) }));
    expect((await detail(key)).grades).toMatchObject({ qa: null });
  });

  /*
   * Codex 리뷰 P1(PR #60): 허용 밖 등급의 근거만 바꾸는 답이 effective_from을 새로 찍어, 이미 맡긴 재판단 이력이 옛 것이 되고
   * 다음 서버 기동 점검이 같은 Task·역할·모델·Effort를 다시 유료 재판단에 맡겼다. 다른 역할 재판단 job의 답도 같은 일을 했다.
   */
  describe('허용 밖 등급의 근거 갱신 뒤 재판단을 다시 맡기지 않는다(Codex 리뷰 P1)', () => {
    const efforts = ['high', 'xhigh'];
    const rejudgeCount = async () => Number((await ownerPool.query<{ n: string }>(
      "select count(*) n from runner_jobs where kind='estimate' and payload->'policy'->'rejudge'->>'reason'='model_disallowed'")).rows[0]?.n);
    async function stuckTask() {
      await ownerPool.query(`insert into agent_models(agent,model_id,rank,allowed,report) values('Codex','gpt-6.1-sol',2,true,$1),('Codex','gpt-6.2-sol',3,true,$2)
        on conflict (agent,model_id) do update set allowed=true,report=excluded.report`, [{ id: 'gpt-6.1-sol', label: '6.1', efforts }, { id: 'gpt-6.2-sol', label: '6.2', efforts }]);
      const key = await task({ assigneeAgent: 'Codex', verifierAgent: 'Codex' });
      const id = await idOf(key);
      for (const role of ['dev', 'qa']) {
        await ownerPool.query("insert into task_grades(project_id,task,role,model_id,effort,reason,locked,effective_from) values($1,$2,$3,'gpt-6.1-sol','high','설계 문서 예시',false,now()-interval '1 hour')",
          [projectId, id, role]);
      }
      await ownerPool.query("update agent_models set allowed=false where model_id='gpt-6.1-sol'");
      return { key, id };
    }
    const grades = async (id: string) => (await ownerPool.query('select role::text,model_id,effort,reason,effective_from from task_grades where task=$1 order by role', [id])).rows;
    afterAll(async () => { await ownerPool.query("update agent_models set allowed=false where model_id in ('gpt-6.1-sol','gpt-6.2-sol')"); });

    test('일반 Task 판단이 근거만 바꾸면 effective_from을 두고, 기동 점검을 되풀이해도 재판단 job은 처음 하나뿐이다', async () => {
      const { key, id } = await stuckTask();
      const { startupRejudge } = await import('../src/policy/startup-rejudge.ts');
      const first = rejudgeCount();
      expect(await startupRejudge(pool)).toMatchObject({ targets: 2 });
      expect(await rejudgeCount()).toBe(await first + 1);
      const before = await grades(id);
      const same = { modelId: 'gpt-6.1-sol', effort: 'high' };
      const ok = await plan(key, { grades: { dev: { ...same, reason: '새 근거 1' }, qa: { ...same, reason: '새 근거 2' } } });
      expect(ok.statusCode, ok.body).toBe(204);
      const after = await grades(id);
      expect(after.map((g) => g.reason)).toEqual(['새 근거 1', '새 근거 2']);
      expect(after.map((g) => g.effective_from)).toEqual(before.map((g) => g.effective_from));
      expect(await startupRejudge(pool)).toEqual({ jobId: null, targets: 0 });
      expect(await rejudgeCount()).toBe(await first + 1);
      // 허용 밖 모델을 그대로 두고 Effort만 바꾸는 답은 받지 않는다(같은 모델 예외를 좁힘).
      const effort = await plan(key, { grades: { dev: { modelId: 'gpt-6.1-sol', effort: 'medium', reason: 'r' }, qa: { ...same, reason: '새 근거 2' } } });
      expect(effort.statusCode, effort.body).toBe(400);
      expect(errorOf(effort).errors).toEqual([expect.objectContaining({ path: 'grades.dev.modelId', rule: 'allowedModel' })]);
    });

    // Codex 리뷰 P2: 허용 모델이 하나도 없으면(보고된 모델이 모두 미허용) 검사가 풀려 미보고 모델까지 저장했다.
    test('그 Agent에 허용 모델이 하나도 없으면 Task 판단 등급을 저장하지 않는다', async () => {
      const key = await task({ assigneeAgent: 'Claude', verifierAgent: 'Codex' });
      const allowed = (await ownerPool.query<{ model_id: string }>("select model_id from agent_models where agent='Codex' and allowed")).rows.map((r) => r.model_id);
      await ownerPool.query("update agent_models set allowed=false where agent='Codex'");
      try {
        const rejected = await plan(key, { grades: { dev: { modelId: 'claude-sonnet-5-5', effort: 'high', reason: 'r' }, qa: { modelId: 'unreported-model', effort: 'high', reason: 'r' } } });
        expect(rejected.statusCode, rejected.body).toBe(400);
        expect(errorOf(rejected).errors).toEqual([expect.objectContaining({ path: 'grades.qa.modelId', rule: 'allowedModel',
          message: '검증 등급 — Codex의 허용 모델이 없습니다. 설정 → 허용 모델에서 Codex의 허용 모델을 먼저 설정하세요.' })]);
        expect((await ownerPool.query('select 1 from task_grades where task=$1', [await idOf(key)])).rowCount).toBe(0);
      } finally {
        await ownerPool.query('update agent_models set allowed=true where model_id=any($1)', [allowed]);
      }
    });

    test('Task 판단의 새 등급이 최저선 아래면 저장하지 않는다(2026-12-03 운영 TASK-0004)', async () => {
      const key = await task({ assigneeAgent: 'Claude', verifierAgent: 'Codex', primaryDomain: 'DB' });
      const rejected = await plan(key, { grades: { dev: { modelId: 'claude-sonnet-5-5', effort: 'high', reason: 'r' }, qa: { modelId: 'gpt-5.5', effort: 'medium', reason: 'r' } } });
      expect(rejected.statusCode, rejected.body).toBe(400);
      expect(errorOf(rejected).errors).toEqual([expect.objectContaining({ path: 'grades.qa.effort', rule: 'floor',
        message: '검증 등급 — gpt-5.5 · medium은(는) 최저선(DB·Migration 작업 높음 이상) 아래입니다. 최저선 이상으로 고르세요.' })]);
      expect((await ownerPool.query('select 1 from task_grades where task=$1', [await idOf(key)])).rowCount).toBe(0);
      // 서버 문장 없이도 화면·Runner가 사유를 만들 수 있게 구조화 값을 함께 보낸다(Codex 리뷰 결함 2).
      expect(errorOf(rejected).details).toEqual({ floor: [{ task: key, role: 'qa', modelId: 'gpt-5.5', effort: 'medium', floors: ['DB_HIGH'] }] });
    });

    // Codex 리뷰 결함 1: 검증 최저선은 개발 등급에 따라 바뀐다. 개발만 높이면 그대로인 검증 등급이 새 위반이 된다.
    test.each([['검증 근거만 바뀜', '새 근거'], ['검증 그대로', 'r']])('개발 등급만 높여 검증이 「검증 ≥ 개발」 아래가 되면 저장하지 않는다(%s)', async (_name, qaReason) => {
      const key = await task({ assigneeAgent: 'Claude', verifierAgent: 'Codex' });
      const id = await idOf(key);
      const first = await plan(key, { grades: { dev: { modelId: 'claude-sonnet-5-5', effort: 'medium', reason: 'r' }, qa: { modelId: 'gpt-5.5', effort: 'medium', reason: 'r' } } });
      expect(first.statusCode, first.body).toBe(204);
      const rejected = await plan(key, { grades: { dev: { modelId: 'claude-sonnet-5-5', effort: 'high', reason: 'r2' }, qa: { modelId: 'gpt-5.5', effort: 'medium', reason: qaReason } } });
      expect(rejected.statusCode, rejected.body).toBe(400);
      expect(errorOf(rejected).errors).toEqual([expect.objectContaining({ path: 'grades.qa.effort', rule: 'floor',
        message: '검증 등급 — gpt-5.5 · medium은(는) 최저선(검증 ≥ 개발) 아래입니다. 최저선 이상으로 고르세요.' })]);
      expect((await grades(id)).map((g) => `${String(g.role)} ${String(g.effort)} ${String(g.reason)}`)).toEqual(['dev medium r', 'qa medium r']);
      // 팀장이 고정한 검증 등급은 Planning 판단이 바꾸지 않으므로 개발만 바꾸는 것을 막지 않는다(실행 판정이 다시 본다).
      await ownerPool.query("update task_grades set locked=true where task=$1 and role='qa'", [id]);
      const locked = await plan(key, { grades: { dev: { modelId: 'claude-sonnet-5-5', effort: 'high', reason: 'r2' }, qa: { modelId: 'gpt-5.5', effort: 'medium', reason: qaReason } } });
      expect(locked.statusCode, locked.body).toBe(204);
    });

    test('다른 역할만 다시 묻는 재판단 job의 답은 대상이 아닌 역할을 저장하지 않아 그 역할의 재판단을 다시 맡기지 않는다', async () => {
      const { key, id } = await stuckTask();
      const { startupRejudge } = await import('../src/policy/startup-rejudge.ts');
      expect(await startupRejudge(pool)).toMatchObject({ targets: 2 });
      const count = await rejudgeCount();
      const before = await grades(id);
      const devOnly = (await ownerPool.query<{ id: string }>(
        "insert into runner_jobs(project_id,kind,payload,state,fence,epoch,dedup_key,lease_owner,lease_until) values($1,'estimate',$2,'leased',1,$3,$4,'r',now()+interval '1 minute') returning id",
        [projectId, { tasks: [], policy: { rejudge: { reason: 'floor_changed', trigger: '시험', targets: [{ taskKey: key, roles: ['dev'] }] } } }, epoch, `test:${randomUUID()}`])).rows[0]?.id;
      const ok = await runner(`/api/planning/tasks/${key}/plan`, { jobId: devOnly, fence: 1, subagents: { dev: [], qa: [], basis: '' }, conflictGroup: null,
        grades: { dev: { modelId: 'gpt-6.2-sol', effort: 'high', reason: '허용 모델' }, qa: { modelId: 'gpt-6.1-sol', effort: 'high', reason: '근거만 바꿈' } } });
      expect(ok.statusCode, ok.body).toBe(204);
      const after = await grades(id);
      expect(after[0]).toMatchObject({ role: 'dev', model_id: 'gpt-6.2-sol' });
      expect(after[1]).toEqual(before[1]);
      expect(await startupRejudge(pool)).toEqual({ jobId: null, targets: 0 });
      expect(await rejudgeCount()).toBe(count);
    });
  });

  test('고정된 등급은 Planning 판단으로 바꾸지 않는다', async () => {
    const key = await task();
    await ownerPool.query("insert into task_grades(project_id,task,role,model_id,effort,reason,locked,locked_by,effective_from) values($1,$2,'dev','claude-opus-5-5','high','고정',true,'팀장',now())", [projectId, await idOf(key)]);
    expect((await plan(key, {})).statusCode).toBe(204);
    expect((await detail(key)).grades.dev?.modelId).toBe('claude-opus-5-5');
  });
});

describe('planning 세션·교차 검토와 팀장 Planning API', () => {
  test('팀장 Planning 시작 → Planning 분석·검토 보고 → 이견 선택 → 선택한 변경으로 CP 작성', async () => {
    const target = await task({ title: '검토 대상' });
    const started = await call('POST', '/api/plannings', { title: '알림 개편', scope: '알림 API' });
    expect(started.statusCode, started.body).toBe(202);
    expectShape('createPlanning', 202, started.json());
    const { id, jobId } = started.json<{ id: string; jobId: string }>();
    await ownerPool.query("update runner_jobs set state='leased',fence=1 where id=$1", [jobId]);
    for (const agent of ['Codex', 'Claude']) {
      const analysis = await runner(`/api/planning/sessions/${id}/analyses`, { jobId, fence: 1, agent, summary: `${agent} 요약`, items: ['항목'] });
      expect(analysis.statusCode, analysis.body).toBe(201);
    }
    const modify = (after: number) => ({ op: 'modify', task: target, field: 'priority', after });
    const reviews = await runner(`/api/planning/sessions/${id}/reviews`, { jobId, fence: 1, reviews: [
      { topic: '우선순위', kind: '이견', codex: '0으로', claude: '1로', codexOps: [modify(0)], claudeOps: [modify(1)] },
    ] });
    expect(reviews.statusCode, reviews.body).toBe(201);
    const list = await call('GET', '/api/plannings');
    expectShape('listPlannings', 200, list.json());
    const planning = list.json<{ items: { id: string; analyses: unknown[]; reviews: { id: string; updatedAt: string; choice: string | null }[] }[] }>().items.find((p) => p.id === id);
    expect(planning?.analyses).toHaveLength(2);
    const review = planning?.reviews[0];
    const chosen = await call('POST', `/api/plannings/${id}/reviews/${review?.id ?? ''}/choice`, { updatedAt: review?.updatedAt, choice: 'claude' });
    expect(chosen.statusCode, chosen.body).toBe(200);
    expectShape('choosePlanningReview', 200, chosen.json());
    const cp = await call('POST', `/api/plannings/${id}/proposals`, { title: '우선순위 조정', reason: '교차 검토 결과' });
    expect(cp.statusCode, cp.body).toBe(201);
    expectShape('createPlanningProposal', 201, cp.json());
    expect(cp.json<{ ops: unknown[]; source: { kind: string; id: string } }>()).toMatchObject({ ops: [modify(1)], source: { kind: 'planning', id } });
    const after = (await call('GET', '/api/plannings')).json<{ items: { id: string; proposalId: string | null }[] }>().items.find((p) => p.id === id);
    expect(after?.proposalId).toBe(cp.json<{ id: string }>().id);
  });

  test('Planning이 스스로 세션을 열 수 있고, 선택하지 않은 이견이 있으면 CP 작성은 400', async () => {
    const session = await runner('/api/planning/sessions', { jobId: await job(), fence: 1, title: '입력 변경 분석', scope: 'v2' });
    expect(session.statusCode, session.body).toBe(201);
    const { id } = session.json<{ id: string }>();
    const jobId = await job();
    const target = await task();
    const common = [{ op: 'modify', task: target, field: 'priority', after: 3 }];
    const reviews = await runner(`/api/planning/sessions/${id}/reviews`, { jobId, fence: 1, reviews: [{ topic: 't', kind: '이견', codex: 'a', claude: 'b', ops: common, codexOps: [], claudeOps: [] }] });
    expect(reviews.statusCode, reviews.body).toBe(201);
    const cp = await call('POST', `/api/plannings/${id}/proposals`, { title: 't', reason: 'r' });
    expect(errorOf(cp).code).toBe('VALIDATION_FAILED');
    expect(errorOf(cp).errors.map((e) => e.path)).toEqual(['reviews.0.choice']);
  });
});

describe('planning Runner 경로의 공통 관문(security.db.test 대역에서 빠진 실제 경로)', () => {
  const planningOps = OPERATIONS.filter((op) => op.principal === 'runner' && op.path.startsWith('/api/planning/') && !op.path.includes('/bootstrap/'));
  test('Planning 보고 8종: 무토큰·팀장 쿠키 401, 낡은 세대 409, 멱등 키 없음 400(IDEMPOTENCY_KEY_REQUIRED)', async () => {
    expect(planningOps.map((op) => op.id).sort()).toEqual(['createPlanningSession', 'requestReplan', 'submitEstimates', 'submitPlanningAnalysis',
      'submitPlanningProposal', 'submitPlanningReviews', 'submitProposalJudgements', 'submitTaskPlan']);
    for (const op of planningOps) {
      const url = op.path.replace(':taskKey', 'TASK-0001').replace(':id', randomUUID());
      const base = { method: 'POST' as const, url, payload: {} };
      expect((await app.inject(base)).statusCode, op.id).toBe(401);
      expect((await app.inject({ ...base, headers: { cookie, origin, 'x-csrf-token': csrf } })).statusCode, op.id).toBe(401);
      const stale = await app.inject({ ...base, headers: { authorization: `Bearer ${bearer}`, 'x-project-epoch': String(epoch + 1), 'idempotency-key': randomUUID() } });
      expect(stale.statusCode, op.id).toBe(409);
    }
    // 형식 검사가 먼저이므로 올바른 본문으로 멱등 키 필수를 본다.
    const noKey = await app.inject({ method: 'POST', url: '/api/planning/replans', headers: { authorization: `Bearer ${bearer}`, 'x-project-epoch': String(epoch) },
      payload: { jobId: await job(), fence: 1, trigger: 't', capacity: { rate: 0.5, concurrency: 1, subRatio: 0 } } });
    expect(errorOf(noKey).code).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });
});
