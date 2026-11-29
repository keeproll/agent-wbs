// M8 실행 전 서버 쪽 막힘·위험 고치기(FIX-S): B-2 관측 등급 관리 명령, B-4 하위 Agent 사용 끄기, B-5 최대 Effort 상한 — 실제 PostgreSQL.
import { spawn, spawnSync } from 'node:child_process';
import { gradeLockKey } from '../src/platform/grades-cli.ts';
import { afterAll, beforeAll, describe, expect, inject, test } from 'vitest';
import { judgedTasks } from '../src/policy/judged.ts';
import { applyRegrade } from '../src/policy/service.ts';
import { installRunner } from '../src/runner/routes.ts';
import { harness, projectWith, type Harness, type ProjectFixture } from './m208-fixture.ts';

const NAME = 'fix_s';
let h: Harness;
let f: ProjectFixture;
const appUrl = (() => {
  const url = new URL(inject('testDatabaseUrl'));
  url.pathname += `_${NAME}`;
  url.searchParams.set('options', '-c role=awbs_app');
  return url.href;
})();
/** 설치판과 같은 진입점(auth-cli)을 앱 로그인 권한으로 실행한다. */
const cli = (...args: string[]) => spawnSync(process.execPath, ['--conditions=awbs-source',
  new URL('../src/platform/auth-cli.ts', import.meta.url).pathname, 'grades', ...args], { env: { DATABASE_URL: appUrl }, encoding: 'utf8' });
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const CODEX_OPTIONS = 'exec --json --skip-git-repo-check -c features.multi_agent=false';

async function job(tasks: string[]) {
  const client = await h.owner.connect();
  try {
    const snapshot = await judgedTasks(client, tasks.map((key) => f.tasks[key] ?? ''));
    return (await h.owner.query<{ id: string }>(`insert into runner_jobs(project_id,kind,payload,state,epoch,fence,dedup_key)
      values($1,'estimate',$2,'leased',1,1,gen_random_uuid()::text) returning id`, [f.project, { tasks: snapshot, policy: {} }])).rows[0]?.id ?? '';
  } finally { client.release(); }
}
const gradeOf = async (task: string, role = 'dev') => (await h.owner.query<{ model_id: string; effort: string; reason: string }>(
  'select model_id,effort,reason from task_grades where task=$1 and role=$2', [f.tasks[task], role])).rows[0];
const subagentSettings = async () => (await h.lead('GET', '/api/settings/subagents')).body as { updatedAt: string; enabled: boolean; defs: { id: string; agent: string; allowed: boolean }[] };
async function setSubagents(enabled: boolean) {
  const current = await subagentSettings();
  const res = await h.lead('PUT', '/api/settings/subagents', { updatedAt: current.updatedAt, enabled, allowed: current.defs.map((d) => ({ id: d.id, allowed: d.allowed })) });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

beforeAll(async () => {
  h = await harness(NAME, (app, pool) => { installRunner(app, pool); });
  f = await projectWith(h.owner, ['ready', 'ready', 'ready']);
  await h.owner.query("insert into agent_models(agent,model_id,allowed,is_new,rank,report) values('Claude','claude-opus-5-5',true,false,3,$1),('Claude','claude-sonnet-5-5',true,false,2,$1),('Codex','gpt-6.2-sol',true,false,1,$2)",
    [{ label: 'Opus', efforts: EFFORTS }, { label: 'Sol', efforts: EFFORTS, cli: { cli: 'Codex', version: '0.167.0', model: 'gpt-6.2-sol', options: CODEX_OPTIONS } }]);
  await h.owner.query("insert into runner_hosts(host_id,boot_id,cpu,cores,mem_gb,swap_gb,disk_gb,os,samples,seen_at) values('host-1','boot-1','cpu',8,32,0,500,'linux',1,now())");
  await h.owner.query("insert into agent_usage(agent,remain_pct,reset_at) values('Claude',80,now()+interval '1 day'),('Codex',80,now()+interval '1 day')");
}, 60_000);
afterAll(async () => { await h.close(); });

describe('B-2 관측 등급 관리 명령(agent-wbs grades → auth grades)', () => {
  test('set --current: Runner가 보고한 조합을 그대로 등록하고 이력·변경 이벤트를 남긴다', async () => {
    const set = cli('set', '--current', 'Codex', '--grade', 'verified', '--notes', 'M8-04 꺼짐 조합');
    expect(set.status, set.stderr).toBe(0);
    expect(set.stdout).toContain(`관측 등급 등록 — Codex 0.167.0 · gpt-6.2-sol · ${CODEX_OPTIONS}: verified`);
    expect((await h.owner.query('select cli,version,model,options,grade,notes,verified_at is not null as verified from cli_observation_grades')).rows)
      .toEqual([{ cli: 'Codex', version: '0.167.0', model: 'gpt-6.2-sol', options: CODEX_OPTIONS, grade: 'ok', notes: 'M8-04 꺼짐 조합', verified: true }]);
    const history = (await h.owner.query("select actor,kind,task,text,after->>'grade' as grade from task_history where ref->>'key'='obs-grades'")).rows;
    expect(history).toEqual([{ actor: '팀장(관리 명령)', kind: '설정', task: null, text: expect.stringContaining('관측 등급 등록 — Codex 0.167.0'), grade: 'verified' }]);
    expect((await h.owner.query("select topic from change_events where ref->>'key'='obs-grades' order by seq")).rows.map((r) => r.topic)).toEqual(['settings', 'runner']);
    // Runner가 읽는 정책(cliGrades)과 Runner 상태 화면에 바로 보인다.
    const policy = await h.runner('GET', '/api/runner/policy');
    expect(policy.status, JSON.stringify(policy.body)).toBe(200);
    expect(policy.body.cliGrades).toEqual([{ agent: 'Codex', version: '0.167.0', model: 'gpt-6.2-sol', options: CODEX_OPTIONS, grade: 'verified' }]);
  });

  test('list: 등록 목록과 Runner 현재 조합의 등급을 JSON으로 보인다', () => {
    const list = cli('list');
    expect(list.status, list.stderr).toBe(0);
    const out = JSON.parse(list.stdout) as { registered: { grade: string }[]; current: { cli: string; grade: string }[] };
    expect(out.registered).toEqual([expect.objectContaining({ cli: 'Codex', grade: 'verified', notes: 'M8-04 꺼짐 조합', verifiedAt: expect.any(String) })]);
    expect(out.current).toEqual([{ cli: 'Codex', version: '0.167.0', model: 'gpt-6.2-sol', options: CODEX_OPTIONS, grade: 'verified' }]);
  });

  test('네 키 직접 지정·변경·해제(-로 시작하는 옵션 문자열 포함), 없는 등급 해제는 실패', async () => {
    const key = ['--cli', 'Claude', '--version', '3.2.1', '--model', 'claude-opus-5-5', '--options', '-p --output-format stream-json --disallowedTools Agent,Task'];
    expect(cli('set', ...key, '--grade', 'partial').status).toBe(0);
    const changed = cli('set', ...key, '--grade', 'unverified');
    expect(changed.status, changed.stderr).toBe(0);
    expect(changed.stdout).toContain('partial → unverified');
    expect((await h.owner.query("select grade,verified_at from cli_observation_grades where cli='Claude'")).rows).toEqual([{ grade: 'unver', verified_at: null }]);
    const unset = cli('unset', ...key);
    expect(unset.status, unset.stderr).toBe(0);
    expect((await h.owner.query("select count(*)::int n from cli_observation_grades where cli='Claude'")).rows[0]?.n).toBe(0);
    expect((await h.owner.query("select count(*)::int n from task_history where text like '관측 등급 해제 — Claude 3.2.1%'")).rows[0]?.n).toBe(1);
    const again = cli('unset', ...key);
    expect(again.status).toBe(1);
    expect(again.stderr).toContain('등록된 관측 등급이 없습니다');
    const missing = cli('set', '--current', 'Claude', '--grade', 'verified');
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain('Runner가 보고한 Claude 실행 조합이 없습니다');
  });
});

test('보고 버전 unknown은 --current verified 등록을 거부하며 DB·이력에 쓰지 않는다', async () => {
  const before = (await h.owner.query("select report from agent_models where agent='Codex'")).rows[0]?.report;
  const history = (await h.owner.query('select count(*)::int n from task_history')).rows[0]?.n;
  try {
    expect((await h.runner('POST', '/api/runner/readiness', { at: new Date().toISOString(), items: [], cli: [{ agent: 'Codex', version: 'unknown', model: 'gpt-6.2-sol', options: CODEX_OPTIONS }] })).status).toBe(204);
    const result = cli('set', '--current', 'Codex', '--grade', 'verified');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('unknown 조합은 verified로 등록할 수 없습니다');
    expect((await h.owner.query("select count(*)::int n from cli_observation_grades where version='unknown'")).rows[0]?.n).toBe(0);
    expect((await h.owner.query('select count(*)::int n from task_history')).rows[0]?.n).toBe(history);
  } finally { await h.owner.query("update agent_models set report=$1 where agent='Codex'", [before]); }
});

describe('B-2 동시 최초 등록(FIX-S 리뷰 3)', () => {
  const run = (...args: string[]) => new Promise<{ status: number | null; stdout: string; stderr: string }>((done) => {
    const child = spawn(process.execPath, ['--conditions=awbs-source', new URL('../src/platform/auth-cli.ts', import.meta.url).pathname, 'grades', ...args],
      { env: { DATABASE_URL: appUrl } });
    let stdout = '', stderr = '';
    child.stdout.on('data', (b: Buffer) => { stdout += b.toString(); });
    child.stderr.on('data', (b: Buffer) => { stderr += b.toString(); });
    child.on('close', (status) => { done({ status, stdout, stderr }); });
  });

  test('같은 새 키를 두 명령이 동시에 등록하면 두 번째 이력의 변경 전 값은 첫 번째 등급이다', async () => {
    const key = { cli: 'Claude' as const, version: '9.9.9', model: 'claude-opus-5-5', options: '-p --race' };
    const args = ['--cli', key.cli, '--version', key.version, '--model', key.model, '--options', key.options];
    // 시험 연결이 같은 잠금을 먼저 잡아 두 명령이 모두 「변경 전 값 읽기」 앞에서 기다리게 한 뒤 놓는다.
    const holder = await h.owner.connect();
    try {
      await holder.query('begin');
      await holder.query('select pg_advisory_xact_lock(hashtextextended($1,0))', [gradeLockKey(key)]);
      const a = run('set', ...args, '--grade', 'verified');
      const b = run('set', ...args, '--grade', 'partial');
      const waiting = async () => (await h.owner.query<{ n: number }>("select count(*)::int n from pg_locks where locktype='advisory' and not granted")).rows[0]?.n ?? 0;
      for (let i = 0; i < 300 && await waiting() < 2; i++) await new Promise((r) => setTimeout(r, 50));
      expect(await waiting()).toBe(2);
      await holder.query('commit');
      const results = await Promise.all([a, b]);
      for (const r of results) expect(r.status, r.stderr).toBe(0);
    } finally { holder.release(); }
    const history = (await h.owner.query<{ before: { grade: string } | null; after: { grade: string } }>(
      "select before,after from task_history where ref->>'key'='obs-grades' and after->>'version'='9.9.9' order by at,id")).rows;
    expect(history).toHaveLength(2);
    expect(history[0]?.before).toBeNull();
    expect(history[1]?.before?.grade).toBe(history[0]?.after.grade);
    const final = (await h.owner.query<{ grade: string }>("select grade from cli_observation_grades where version='9.9.9'")).rows;
    expect(final).toHaveLength(1);
  });
});

describe('B-5 최대 Effort 상한(AWBS_AGENT_MAX_EFFORT, 기본 high)', () => {
  test('팀장 고정 등급은 상한을 넘으면 저장하지 않는다(400 EFFORT_LIMIT)', async () => {
    const view = (await h.lead('GET', '/api/tasks/TASK-0001')).body;
    const over = await h.lead('PUT', '/api/tasks/TASK-0001/grade', { updatedAt: view.updatedAt, role: 'dev', modelId: 'claude-opus-5-5', effort: 'xhigh' });
    expect(over.status, JSON.stringify(over.body)).toBe(400);
    expect(over.body.error.errors).toEqual([expect.objectContaining({ path: 'effort', rule: 'EFFORT_LIMIT' })]);
    const ok = await h.lead('PUT', '/api/tasks/TASK-0001/grade', { updatedAt: view.updatedAt, role: 'dev', modelId: 'claude-opus-5-5', effort: 'high' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  });

  test('Planning Task 판단의 상한 밖 등급은 상한으로 맞추고 근거에 이유를 남긴다', async () => {
    const jobId = await job(['TASK-0002']);
    const plan = await h.runner('POST', '/api/planning/tasks/TASK-0002/plan', {
      jobId, fence: 1, grades: { dev: { modelId: 'claude-opus-5-5', effort: 'max', reason: '어려운 구현' }, qa: { modelId: 'gpt-6.2-sol', effort: 'high', reason: '검증' } },
      subagents: { dev: [], qa: [], basis: '' }, conflictGroup: null,
    });
    expect(plan.status, JSON.stringify(plan.body)).toBe(204);
    expect(await gradeOf('TASK-0002')).toEqual({ model_id: 'claude-opus-5-5', effort: 'high', reason: '어려운 구현 · 최대 Effort 상한 high에 맞춤(제안 max)' });
    expect(await gradeOf('TASK-0002', 'qa')).toEqual({ model_id: 'gpt-6.2-sol', effort: 'high', reason: '검증' });
  });

  test('Planning 재판단(applyRegrade)도 같은 규칙', async () => {
    const client = await h.pool.connect();
    try {
      await client.query('begin');
      await applyRegrade(client, { taskKey: 'TASK-0003', role: 'dev', modelId: 'claude-sonnet-5-5', effort: 'xhigh', reason: '재판단' });
      await client.query('commit');
    } finally { client.release(); }
    expect(await gradeOf('TASK-0003')).toEqual({ model_id: 'claude-sonnet-5-5', effort: 'high', reason: '재판단 · 최대 Effort 상한 high에 맞춤(제안 xhigh)' });
  });

  test('실행 등급: 저장 등급이 상한 밖이면 Runner 차감 전에 CLAIM_REJECTED(EFFORT_LIMIT)', async () => {
    await h.owner.query("update task_grades set effort='max' where task=$1 and role='dev'", [f.tasks['TASK-0003']]);
    const res = await h.runner('GET', '/api/runner/tasks/TASK-0003/run-grade?role=dev');
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.error.code).toBe('CLAIM_REJECTED');
    expect(JSON.stringify(res.body.error.details)).toContain('EFFORT_LIMIT: 최대 Effort 상한(high)');
    await h.owner.query("update task_grades set effort='high' where task=$1 and role='dev'", [f.tasks['TASK-0003']]);
    const ok = await h.runner('GET', '/api/runner/tasks/TASK-0003/run-grade?role=dev');
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body).toMatchObject({ model: 'claude-sonnet-5-5', effort: 'high' });
  });
});

describe('B-4 하위 Agent 사용 끄기', () => {
  test('끄면 지정된 Task도 정의를 받지 않고(기본 Agent로 실행), 켜면 다시 받는다', async () => {
    const def = (await subagentSettings()).defs.find((d) => d.agent === 'Claude' && d.allowed);
    expect(def).toBeDefined();
    await h.owner.query("insert into task_subagents(project_id,task,role,subagent_id,basis) values($1,$2,'dev',$3,'시험')", [f.project, f.tasks['TASK-0001'], def?.id]);
    await setSubagents(false);
    const off = await h.runner('GET', '/api/runner/tasks/TASK-0001/subagents?role=dev');
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    expect(off.body).toEqual({ enabled: false, items: [] });
    await setSubagents(true);
    const on = await h.runner('GET', '/api/runner/tasks/TASK-0001/subagents?role=dev');
    expect(on.body).toMatchObject({ enabled: true, items: [expect.objectContaining({ id: def?.id })] });
    // 지정 기록은 끄고 켜는 동안 그대로다.
    expect((await h.owner.query('select count(*)::int n from task_subagents where task=$1', [f.tasks['TASK-0001']])).rows[0]?.n).toBe(1);
  });

  test('꺼져 있으면 Planning Task 판단의 하위 Agent 지정을 바꾸지 않고 이력에 남긴다', async () => {
    const def = (await subagentSettings()).defs.find((d) => d.agent === 'Claude' && d.allowed);
    await setSubagents(false);
    const jobId = await job(['TASK-0002']);
    const plan = await h.runner('POST', '/api/planning/tasks/TASK-0002/plan', {
      jobId, fence: 1, grades: { dev: { modelId: 'claude-opus-5-5', effort: 'high', reason: '구현' }, qa: { modelId: 'gpt-6.2-sol', effort: 'high', reason: '검증' } },
      subagents: { dev: [def?.id], qa: [], basis: '도움' }, conflictGroup: null,
    });
    expect(plan.status, JSON.stringify(plan.body)).toBe(204);
    expect((await h.owner.query('select count(*)::int n from task_subagents where task=$1', [f.tasks['TASK-0002']])).rows[0]?.n).toBe(0);
    expect((await h.owner.query("select kind,text from task_history where task=$1 and kind='하위 Agent'", [f.tasks['TASK-0002']])).rows)
      .toEqual([{ kind: '하위 Agent', text: expect.stringContaining('하위 Agent 사용이 꺼져 있거나 Runner가 하위 Agent를 막고 있어 지정하지 않음') }]);
    await setSubagents(true);
  });

  test('전역 사용을 켜도 Runner가 하위 Agent를 막는 동안에는 Task 판단의 지정을 바꾸지 않는다(FIX-S 리뷰 1)', async () => {
    const def = (await subagentSettings()).defs.find((d) => d.agent === 'Claude' && d.allowed);
    await setSubagents(true);
    expect((await subagentSettings()).enabled).toBe(true);
    const jobId = await job(['TASK-0003']);
    const plan = await h.runner('POST', '/api/planning/tasks/TASK-0003/plan', {
      jobId, fence: 1, grades: { dev: { modelId: 'claude-sonnet-5-5', effort: 'high', reason: '구현' }, qa: { modelId: 'gpt-6.2-sol', effort: 'high', reason: '검증' } },
      subagents: { dev: [def?.id], qa: [], basis: '도움' }, conflictGroup: null,
    });
    expect(plan.status, JSON.stringify(plan.body)).toBe(204);
    expect((await h.owner.query('select count(*)::int n from task_subagents where task=$1', [f.tasks['TASK-0003']])).rows[0]?.n).toBe(0);
    expect((await h.owner.query("select text from task_history where task=$1 and kind='하위 Agent'", [f.tasks['TASK-0003']])).rows)
      .toEqual([{ text: expect.stringContaining('Runner가 하위 Agent를 막고 있어 지정하지 않음') }]);
  });

  test('저장값이 없으면(빈 DB) 화면·Planning·실행 모두 꺼짐으로 읽는다', async () => {
    const previous = (await h.owner.query('select workflow from app_settings where singleton')).rows[0]?.workflow as unknown;
    try {
      await h.owner.query('update app_settings set workflow=null where singleton');
      expect((await subagentSettings()).enabled).toBe(false);
      expect((await h.runner('GET', '/api/runner/tasks/TASK-0001/subagents?role=dev')).body).toEqual({ enabled: false, items: [] });
    } finally { await h.owner.query('update app_settings set workflow=$1 where singleton', [previous]); }
  });
});
