import { formatDateTime } from '../src/shared/format.ts';
import { describe, expect, it } from 'vitest';
import {
  attemptCounters, deliveryView, flowOf, flowSteps, nextStep, pickAttempt, runnerReason, sortAttempts, sortVerifications, type ExecAttempt, type ExecVerification,
} from '../src/features/exec/model.ts';

const at = (key: string, kind: ExecAttempt['kind'], status: ExecAttempt['status'], startedAt: string, extra: Partial<ExecAttempt> = {}): ExecAttempt => ({
  // 시도 번호(attemptNo)는 키 끝 숫자(A-3 → 3). 서버도 attemptKey의 끝 번호와 attempt_no를 같은 값으로 매긴다.
  id: `id-${key}`, attemptKey: key, attemptNo: Number(key.split('-').at(-1)), taskKey: 'TASK-0007', kind, agent: kind === 'qa' || kind === 'reverify' ? 'Codex' : 'Claude', status,
  startedAt, endedAt: status === 'running' ? null : startedAt, modelId: 'opus', effort: 'high', gradeAdjust: null, summary: null, failure: null, failureCause: null, autoRetry: status === 'failed' ? 'scheduled' : null,
  tokens: null, resumedFrom: null, baseSha: null, headSha: null, changedFiles: [], updatedAt: startedAt,
  subagents: { designated: [], used: null, observed: null }, ...extra,
});
const vf = (attempt: ExecAttempt, result: ExecVerification['result']): ExecVerification => ({
  // 저장 순번(seq)은 기본으로 그 시도 번호(검증은 시도 하나에 하나, 시도 순서대로 저장된다). 시험마다 덮어쓸 수 있다.
  id: `v-${attempt.attemptKey}`, seq: attempt.attemptNo, taskKey: attempt.taskKey, attemptId: attempt.id, result, headSha: 'a'.repeat(40), specRevision: 1, cmd: 'pnpm test',
  expected: '', actual: '', defects: [], invalidated: false, at: attempt.startedAt,
});
const T = { lifecycleStatus: 'ready', assigneeAgent: 'Claude', verifierAgent: 'Codex', blocked: false } as const;

describe('실행 단계 판정(P Sel.flow L4348 → 제품 데이터)', () => {
  it('시도가 없으면 개발 단계', () => {
    expect(flowOf(T, [], []).stage).toBe('dev');
  });
  it('실행 중 시도가 있으면 그 시도의 종류가 단계', () => {
    const f = flowOf({ ...T, lifecycleStatus: 'qa' }, [at('A-1', 'dev', 'completed', '2026-11-01T00:00:00Z'), at('A-2', 'qa', 'running', '2026-11-01T01:00:00Z')], []);
    expect(f.stage).toBe('qa');
    expect(f.running?.attemptKey).toBe('A-2');
  });
  it('개발 완료 뒤 검증 전이면 QA, QA FAIL이면 재작업, 재작업 완료면 재검증, PASS면 Gate', () => {
    const dev = at('A-1', 'dev', 'completed', '2026-11-01T00:00:00Z');
    const qa = at('A-2', 'qa', 'completed', '2026-11-01T01:00:00Z');
    const rw = at('A-3', 'rework', 'completed', '2026-11-01T02:00:00Z');
    const rv = at('A-4', 'reverify', 'completed', '2026-11-01T03:00:00Z');
    expect(flowOf(T, [dev], []).stage).toBe('qa');
    expect(flowOf(T, [dev, qa], [vf(qa, 'FAIL')]).stage).toBe('rework');
    expect(flowOf(T, [dev, qa], [vf(qa, 'BLOCKED')]).stage).toBe('qa');
    expect(flowOf(T, [dev, qa, rw], [vf(qa, 'FAIL')]).stage).toBe('reverify');
    const f = flowOf(T, [dev, qa, rw, rv], [vf(qa, 'FAIL'), vf(rv, 'PASS')]);
    expect(f.stage).toBe('gate');
    expect(f.hadRework).toBe(true);
    expect(f.firstFail).toBe(true);
  });
  it('마지막 시도가 중단이면 그 종류 단계의 재개 대기(paused)', () => {
    const f = flowOf({ ...T, lifecycleStatus: 'paused' }, [at('A-1', 'dev', 'interrupted', '2026-11-01T00:00:00Z')], []);
    expect(f).toMatchObject({ stage: 'dev', paused: true });
  });
  it('Task가 완료면 완료 단계', () => {
    expect(flowOf({ ...T, lifecycleStatus: 'done' }, [at('A-1', 'dev', 'completed', '2026-11-01T00:00:00Z')], []).stage).toBe('done');
  });
  it('시도는 서버 시도 번호(attemptNo) 순으로 정렬한다(서버 목록 순서·시각에 기대지 않음)', () => {
    const a = at('A-2', 'qa', 'completed', '2026-11-01T01:00:00Z');
    const b = at('A-1', 'dev', 'completed', '2026-11-01T00:00:00Z');
    expect(sortAttempts([a, b]).map((x) => x.attemptKey)).toEqual(['A-1', 'A-2']);
  });
  it('시계가 뒤로 가 새 시도의 시작 시각이 더 일러도 최신 시도는 번호가 큰 시도다', () => {
    // A-3이 나중 시도(번호 3)지만 PC 시계가 뒤로 가서 시작 시각은 A-2보다 2.3초 이르다.
    const qa = at('A-2', 'qa', 'completed', '2026-11-01T01:00:00.000Z');
    const rw = at('A-3', 'rework', 'running', '2026-11-01T00:59:57.700Z');
    expect(sortAttempts([rw, qa]).map((x) => x.attemptKey)).toEqual(['A-2', 'A-3']);
    const f = flowOf({ ...T, lifecycleStatus: 'rework' }, [rw, qa], [vf(qa, 'FAIL')]);
    expect(f.last?.attemptKey).toBe('A-3');
    expect(f.stage).toBe('rework');
    expect(pickAttempt([qa, rw], null).attempt?.attemptKey).toBe('A-3');
    // 시도 번호가 10 이상이어도 숫자로 비교한다(문자열 비교면 A-10이 A-9보다 앞선다).
    const nine = at('A-9', 'qa', 'completed', '2026-11-01T02:00:00Z');
    const ten = at('A-10', 'rework', 'completed', '2026-11-01T01:59:59Z');
    expect(sortAttempts([ten, nine]).at(-1)?.attemptKey).toBe('A-10');
  });
});

describe('6단계 표시(P flowSteps L5942)', () => {
  it('현재 단계는 cur, 지난 단계는 done, 재작업이 없었으면 재작업·재검증은 skip', () => {
    const dev = at('A-1', 'dev', 'completed', '2026-11-01T00:00:00Z');
    const qa = at('A-2', 'qa', 'completed', '2026-11-01T01:00:00Z');
    const steps = flowSteps(T, flowOf(T, [dev, qa], [vf(qa, 'PASS')]));
    expect(steps.map((s) => s.label)).toEqual(['Claude 개발', 'Codex QA', 'Claude 재작업', 'Codex 재검증', 'Completion Gate', 'Task 완료']);
    expect(steps.map((s) => s.cls)).toEqual(['done', 'done', 'skip', 'skip', 'cur', '']);
  });
  it('첫 QA가 FAIL이면 QA 칸은 fail', () => {
    const dev = at('A-1', 'dev', 'completed', '2026-11-01T00:00:00Z');
    const qa = at('A-2', 'qa', 'completed', '2026-11-01T01:00:00Z');
    expect(flowSteps(T, flowOf(T, [dev, qa], [vf(qa, 'FAIL')])).map((s) => s.cls)).toEqual(['done', 'fail', 'cur', '', '', '']);
  });
  it('완료 단계는 마지막 칸이 done', () => {
    const f = flowOf({ ...T, lifecycleStatus: 'done' }, [], []);
    expect(flowSteps(T, f).at(-1)?.cls).toBe('done');
  });
});

describe('자동 진행 카운터(contracts §3.5)', () => {
  it('재작업 횟수는 QA·재검증 FAIL 수, 실행 실패는 같은 종류의 연속 실패만 센다(중단은 건너뜀)', () => {
    const dev1 = at('A-1', 'dev', 'failed', '2026-11-01T00:00:00Z');
    const dev2 = at('A-2', 'dev', 'interrupted', '2026-11-01T00:10:00Z');
    const dev3 = at('A-3', 'dev', 'failed', '2026-11-01T00:20:00Z');
    expect(attemptCounters([dev1, dev2, dev3], [])).toEqual({ reworks: 0, failKind: 'dev', consecutiveFails: 2 });
    const ok = at('A-4', 'dev', 'completed', '2026-11-01T00:30:00Z');
    const qa = at('A-5', 'qa', 'completed', '2026-11-01T01:00:00Z');
    expect(attemptCounters([dev1, dev3, ok, qa], [vf(qa, 'FAIL')])).toEqual({ reworks: 1, failKind: null, consecutiveFails: 0 });
  });
  it('무효가 된 검증 FAIL도 재작업 1회로 센다(이미 재작업을 했으므로)', () => {
    const qa = at('A-5', 'qa', 'completed', '2026-11-01T01:00:00Z');
    expect(attemptCounters([qa], [{ ...vf(qa, 'FAIL'), invalidated: true }]).reworks).toBe(1);
  });
});

type Runner = Parameters<typeof runnerReason>[0];
const runner = (patch: Partial<Runner> = {}): Runner => ({
  connection: { online: true }, readiness: null, usage: [], sessions: [], unconfirmedHolds: [],
  concurrency: { limit: 4, used: { total: 1, Claude: 1, Codex: 0 }, conflictWaits: [] }, ...patch,
});

describe('실행할 수 없는 이유(P capReason L6097, 보고값 기반)', () => {
  it('정상이면 빈 문자열', () => {
    expect(runnerReason(runner(), 'Claude', 'TASK-0006')).toBe('');
  });
  it('Runner 끊김이 가장 먼저', () => {
    expect(runnerReason(runner({ connection: { online: false } }), 'Claude', 'TASK-0006')).toBe('Runner 연결 끊김 — 재연결 후 실행합니다.');
  });
  it('Agent 준비 실패', () => {
    // Runner의 detail·fix 원문(예: spawn … ENOENT)은 쓰지 않고 key별 문구 표(error-copy, Codex 3차 리뷰 2)
    const r = runner({ readiness: { items: [{ key: 'codex', status: 'fail', detail: 'codex 실행 불가: spawn codex ENOENT', fix: 'codex login 실행' }] } });
    expect(runnerReason(r, 'Codex', 'T')).toBe('Codex 실행 준비 안 됨 — Codex CLI를 실행하지 못했거나 로그인되어 있지 않습니다. Runner PC에서 `codex --version`으로 설치를, `codex login`으로 로그인을 확인하세요.');
    expect(runnerReason(r, 'Claude', 'T')).toBe('');
  });
  it('사용량 0%', () => {
    expect(runnerReason(runner({ usage: [{ agent: 'Claude', remainPct: 0, resetAt: '2026-11-05T12:00:00.000Z' }] }), 'Claude', 'T'))
      .toBe('Claude 사용량 한도 — 2026-11-05 21:00 리셋 후 실행합니다.');
  });
  it('Codex 교차 리뷰 1: 0% 보고의 리셋 시각이 지났으면 막지 않는다(서버도 만료된 보고를 모름으로 판정한다)', () => {
    const r = runner({ usage: [{ agent: 'Claude', remainPct: 0, resetAt: '2026-11-05T12:00:00.000Z' }] });
    const reset = Date.parse('2026-11-05T12:00:00.000Z');
    expect(runnerReason(r, 'Claude', 'T', reset - 1)).toBe('Claude 사용량 한도 — 2026-11-05 21:00 리셋 후 실행합니다.');
    expect(runnerReason(r, 'Claude', 'T', reset)).toBe('');
    // 리셋 시각을 모르면 지났는지 알 수 없어 계속 막는다(서버와 같다).
    expect(runnerReason(runner({ usage: [{ agent: 'Claude', remainPct: 0, resetAt: null }] }), 'Claude', 'T', reset)).toContain('리셋 시각 미보고');
    // 서버가 소진 대기를 판정했으면 그 문장(2026-12-01 owner): 갱신 뒤 자동으로 실행한다.
    expect(runnerReason(runner({ usage: [{ agent: 'Codex', remainPct: 0, resetAt: null, wait: { resetAt: null, recheckAt: '2026-11-05T13:00:00.000Z' } }] }), 'Codex', 'T'))
      .toBe(`사용량 소진 — Codex 갱신 시각 모름(${formatDateTime('2026-11-05T13:00:00.000Z')}에 다시 확인) — 갱신되면 자동으로 실행합니다.`);
  });
  it('이 Task의 보유가 미확인이면 종료 확인 전까지 보류', () => {
    expect(runnerReason(runner({ unconfirmedHolds: [{ taskKey: 'T' }] }), 'Claude', 'T'))
      .toBe('Runner 연결이 끊겨 이전 실행의 프로세스 종료를 확인하지 못했습니다 — 종료가 확인될 때까지 새 실행 · 재개를 보류합니다.');
  });
  it('관측 미확인 세션', () => {
    expect(runnerReason(runner({ sessions: [{ taskKey: 'TASK-0004', state: 'unconfirmed' }] }), 'Claude', 'T'))
      .toContain('하위 Agent 관측 미확인 세션 TASK-0004');
  });
  it('동시 실행 한도', () => {
    expect(runnerReason(runner({ concurrency: { limit: 2, used: { total: 2, Claude: 1, Codex: 1 }, conflictWaits: [] } }), 'Claude', 'T'))
      .toBe('동시 실행 한도 2개(하위 Agent 포함) 모두 사용 중 — 자리가 나면 실행합니다.');
  });
  it('충돌 묶음 대기', () => {
    expect(runnerReason(runner({ concurrency: { limit: 4, used: { total: 1, Claude: 1, Codex: 0 }, conflictWaits: [{ taskKey: 'T', conflictGroup: 'wbs-ui', by: 'TASK-0005' }] } }), 'Claude', 'T'))
      .toBe('충돌 묶음 「wbs-ui」을(를) TASK-0005가 실행 중 — 같은 모듈을 동시에 수정하지 않도록 끝난 뒤 실행합니다.');
  });
});

describe('다음 작업(P exVM L6033 → owner Q-04 자동 진행)', () => {
  const base = { task: T, alerts: [], reason: '', limits: { retry: 3, rework: 3 } };
  it('시도가 없고 ready면 팀장 첫 시작 버튼', () => {
    const n = nextStep({ ...base, flow: flowOf(T, [], []), attempts: [], verifications: [] });
    expect(n.text).toContain('Claude 개발 실행을 Runner에 요청합니다');
    expect(n.action).toEqual({ op: 'run', kind: 'dev', label: 'Claude 개발 실행 요청' });
    expect(n.disabled).toBe(false);
  });
  it('선행 차단이면 버튼을 막고 사유', () => {
    const task = { ...T, blocked: true };
    const n = nextStep({ ...base, task, flow: flowOf(task, [], []), attempts: [], verifications: [] });
    expect(n.disabled).toBe(true);
    expect(n.reason).toBe('선행 Task 차단 — 선행 조건이 충족되어야 실행할 수 있습니다.');
  });
  it('계획 중이면 버튼을 막고 상태 사유', () => {
    const task = { ...T, lifecycleStatus: 'planning' } as const;
    const n = nextStep({ ...base, task, flow: flowOf(task, [], []), attempts: [], verifications: [] });
    expect(n.reason).toBe('계획 중 상태 — 승인 · 실행 대기 상태가 되어야 실행할 수 있습니다.');
  });
  it('Runner 끊김이면 버튼을 막는다', () => {
    const n = nextStep({ ...base, reason: 'Runner 연결 끊김 — 재연결 후 실행합니다.', flow: flowOf(T, [], []), attempts: [], verifications: [] });
    expect(n.disabled).toBe(true);
  });
  it('실행 중이면 결과 보고 대기와 중단 버튼', () => {
    const a = at('ATT-0005-1', 'dev', 'running', '2026-11-03T10:58:00Z');
    const task = { ...T, lifecycleStatus: 'running' } as const;
    const n = nextStep({ ...base, task, flow: flowOf(task, [a], []), attempts: [a], verifications: [] });
    expect(n.text).toBe('ATT-0005-1 개발 실행 중 — Runner 결과 보고를 기다립니다.');
    expect(n.action).toEqual({ op: 'stop', attempt: a, label: '실행 중단' });
  });
  it('중단(paused)이면 같은 단계 재개 버튼', () => {
    const a = at('ATT-0005-1', 'dev', 'interrupted', '2026-11-03T10:58:00Z', { failure: 'Runner 수동 중지' });
    const task = { ...T, lifecycleStatus: 'paused' } as const;
    const n = nextStep({ ...base, task, flow: flowOf(task, [a], []), attempts: [a], verifications: [] });
    expect(n.text).toBe('ATT-0005-1 개발 중단 — 실행이 끊겼습니다. 같은 작업을 새 실행 시도로 이어서 진행합니다 (기존 시도 기록 보존).');
    expect(n.action).toEqual({ op: 'resume', attempt: a, label: 'Claude 개발 재개 요청' });
  });
  // 2026-12-03 reverify-stuck: 재검증 job이 허용 해제 모델 등급으로 끝없이 거절돼도 화면은 「Runner 실행을 기다립니다」만 보였다.
  it('재검증 대기 중 시작 대기 경고(claim-wait)가 있으면 그 사유를 대기 문구에 붙인다', () => {
    const dev = at('A-1', 'dev', 'completed', '2026-11-01T00:00:00Z');
    const qa = at('A-2', 'qa', 'completed', '2026-11-01T01:00:00Z');
    const rw = at('A-3', 'rework', 'completed', '2026-11-01T02:00:00Z');
    const task = { ...T, lifecycleStatus: 'verifying' } as const;
    const why = '팀장 확인 필요 — TASK-0007 재검증 실행을 시작하지 못합니다. 검증 등급 gpt-6.1-sol · high: 등급의 모델이 허용 모델 목록에 없습니다.';
    const n = nextStep({ ...base, alerts: [{ key: 'claim-wait:j1', text: why }], task, flow: flowOf(task, [dev, qa, rw], [vf(qa, 'FAIL')]), attempts: [dev, qa, rw], verifications: [vf(qa, 'FAIL')] });
    expect(n.text).toBe(`재작업 완료 — 서버가 Codex 재검증를 자동으로 요청합니다. 아직 시작하지 못했습니다 — ${why}`);
    expect(n.action).toBeNull();
  });
  it('QA 대기는 서버 자동 — 버튼 없음', () => {
    const dev = at('A-1', 'dev', 'completed', '2026-11-01T00:00:00Z');
    const task = { ...T, lifecycleStatus: 'qa' } as const;
    const n = nextStep({ ...base, task, flow: flowOf(task, [dev], []), attempts: [dev], verifications: [] });
    expect(n.text).toBe('개발 완료 — 서버가 Codex QA를 자동으로 요청합니다. Runner 실행을 기다립니다.');
    expect(n.action).toBeNull();
  });
  it('BLOCKED는 자동 반복하지 않으므로 팀장 QA 요청 버튼', () => {
    const dev = at('A-1', 'dev', 'completed', '2026-11-01T00:00:00Z');
    const qa = at('A-2', 'qa', 'completed', '2026-11-01T01:00:00Z');
    const v = vf(qa, 'BLOCKED');
    const n = nextStep({ ...base, flow: flowOf(T, [dev, qa], [v]), attempts: [dev, qa], verifications: [v] });
    expect(n.text).toBe('v-A-2 BLOCKED — 차단 원인을 해결한 뒤 Codex QA를 요청합니다. BLOCKED는 자동으로 반복하지 않습니다.');
    expect(n.action).toEqual({ op: 'run', kind: 'qa', label: 'Codex QA 요청' });
  });
  it('QA FAIL 뒤 서버가 재작업을 넣었으면(scheduled) 자동(카운터 표시)', () => {
    const dev = at('A-1', 'dev', 'completed', '2026-11-01T00:00:00Z');
    const qa = at('A-2', 'qa', 'completed', '2026-11-01T01:00:00Z', { autoRetry: 'scheduled' });
    const v = vf(qa, 'FAIL');
    const n = nextStep({ ...base, flow: flowOf(T, [dev, qa], [v]), attempts: [dev, qa], verifications: [v] });
    expect(n.text).toBe('v-A-2 FAIL — 서버가 실패 항목을 Claude에게 전달하고 재작업을 새 시도로 자동 실행합니다 (자동 재작업 1/3회). 기존 검증 결과는 그대로 보존됩니다.');
    expect(n.action).toBeNull();
  });
  it('재작업 한도에 닿아 서버가 멈췄으면(stopped) 재작업 지시 작성 버튼(1회)', () => {
    const dev = at('A-1', 'dev', 'completed', '2026-11-01T00:00:00Z');
    const qa = at('A-2', 'qa', 'completed', '2026-11-01T01:00:00Z', { autoRetry: 'stopped' });
    const v = vf(qa, 'FAIL');
    const alerts = [{ key: 'rework-limit:uuid', text: '자동 재작업 한도를 넘었습니다.' }];
    const n = nextStep({ ...base, alerts, flow: flowOf(T, [dev, qa], [v]), attempts: [dev, qa], verifications: [v] });
    expect(n.action).toEqual({ op: 'rework', label: '재작업 지시 작성' });
    expect(n.text).toContain('자동 재작업 한도(3회)를 넘었습니다');
  });
  it('운영 재현(2026-12-03 TASK-0001): QA FAIL 뒤 서버가 멈췄으면(stopped) 경고를 확인해도 재작업 지시 버튼, 「자동 실행」 문구 없음', () => {
    const dev = at('A-1', 'dev', 'completed', '2026-11-01T00:00:00Z');
    const step = (autoRetry: ExecAttempt['autoRetry'], rework = 0) => {
      const qa = at('A-2', 'qa', 'completed', '2026-11-01T01:00:00Z', { autoRetry });
      const v = vf(qa, 'FAIL');
      return nextStep({ ...base, limits: { retry: 1, rework }, flow: flowOf(T, [dev, qa], [v]), attempts: [dev, qa], verifications: [v] });
    };
    // 경고는 확인되어 목록(alerts)에 없다.
    const off = step('stopped');
    expect(off.action).toEqual({ op: 'rework', label: '재작업 지시 작성' });
    expect(off.text).toBe('v-A-2 FAIL — 자동 재작업이 꺼져 있어(설정 0회) 서버가 재작업을 자동으로 실행하지 않습니다. 실패 항목을 Claude에게 지시하고 재작업을 1회 실행할 수 있습니다. 기존 검증 결과는 그대로 보존됩니다.');
    expect(step('stopped', 2).text).toContain('자동 재작업 한도(2회)를 넘었습니다.');
    // 팀장 요청 대기 중이면 버튼 없음, 서버가 자동 재작업을 넣었으면 자동 문구.
    expect(step('requested')).toMatchObject({ action: null, text: 'v-A-2 FAIL — 재작업 요청이 접수되어 Runner 배정을 기다립니다. 기존 검증 결과는 그대로 보존됩니다.' });
    expect(step('scheduled', 3)).toMatchObject({ action: null, text: expect.stringContaining('자동 실행합니다 (자동 재작업 1/3회)') });
  });
  it('Codex 리뷰(PR #62): 무효 FAIL은 서버가 재작업을 만들지 않아 autoRetry가 없다 — 한도 0·경고 유무와 상관없이 재작업 버튼·자동 실행 문구 없음', () => {
    // 서버는 무효 FAIL에서 Task를 QA·재검증 단계에 두고 재작업 요청(kind rework)을 거부한다. 화면이 FAIL 수·한도·경고로 짐작해 버튼을 만들면 안 된다.
    const dev = at('A-1', 'dev', 'completed', '2026-11-01T00:00:00Z');
    const qa = at('A-2', 'qa', 'completed', '2026-11-01T01:00:00Z', { autoRetry: null });
    const v = { ...vf(qa, 'FAIL'), invalidated: true };
    for (const alerts of [[], [{ key: 'rework-limit:uuid', text: '자동 재작업 한도를 넘었습니다.' }]]) {
      const n = nextStep({ ...base, alerts, limits: { retry: 1, rework: 0 }, flow: flowOf(T, [dev, qa], [v]), attempts: [dev, qa], verifications: [v] });
      expect(n.action).toBeNull();
      expect(n.text).not.toContain('자동 실행합니다');
    }
  });
  it('실행 실패: 서버가 자동 재시도를 넣었으면(scheduled) 버튼 없음, 멈췄으면(stopped) 재실행 버튼', () => {
    const d1 = at('A-1', 'dev', 'failed', '2026-11-01T00:00:00Z', { failure: 'CLI 종료 코드 1' });
    const running = nextStep({ ...base, flow: flowOf(T, [d1], []), attempts: [d1], verifications: [] });
    expect(running.text).toBe('A-1 개발 실패 — 실행 기록의 실패 사유를 확인하세요. 서버가 자동으로 다시 시도합니다 (연속 실패 1/3회).');
    expect(running.action).toBeNull();
    const task = { ...T, lifecycleStatus: 'failed' } as const;
    const stopped = { ...d1, autoRetry: 'stopped' as const };
    const n = nextStep({ ...base, task, flow: flowOf(task, [stopped], []), attempts: [stopped], verifications: [] });
    expect(n.text).toBe('A-1 개발 실패 — 실행 기록의 실패 사유를 확인하세요. 자동 재시도 한도(총 3회)를 넘어 서버가 자동으로 다시 시도하지 않습니다. 필요하면 재실행 지시를 적어 재실행을 요청하세요. 재실행은 같은 단계의 새 시도로 이어집니다.');
    expect(n.action).toEqual({ op: 'rerun', kind: 'dev', attempt: stopped, label: '개발 재실행 요청' });
    // 경고 종류와 무관하다: 경고가 없어도 서버가 멈췄으면 버튼, 경고가 있어도 서버가 예약했으면 버튼 없음.
    expect(nextStep({ ...base, flow: flowOf(T, [stopped], []), attempts: [stopped], verifications: [] }).action?.op).toBe('rerun');
    expect(nextStep({ ...base, alerts: [{ key: 'retry:id-A-1' }], flow: flowOf(T, [d1], []), attempts: [d1], verifications: [] }).action).toBeNull();
  });
  it('운영 재현: ① Task 검사 실패 뒤 자동 재작업 한도 0이면 재실행 요청 버튼이 있어야 한다', () => {
    // TASK-0001 ATT-0001-1: 개발 시도 failed, Task는 rework, 경고 rework-limit, 자동 재시도·재작업 0. 서버는 새 시도를 넣지 않았다(stopped).
    const d1 = at('A-1', 'dev', 'failed', '2026-11-01T00:00:00Z', { failure: '① Task 검사 실패', autoRetry: 'stopped' });
    const task = { ...T, lifecycleStatus: 'rework' } as const;
    const n = nextStep({ ...base, task, limits: { retry: 1, rework: 0 }, alerts: [{ key: 'rework-limit:uuid-task' }], flow: flowOf(task, [d1], []), attempts: [d1], verifications: [] });
    expect(n.text).not.toContain('자동으로 다시 시도합니다');
    expect(n.text).toBe('A-1 개발 실패 — 실행 기록의 실패 사유를 확인하세요. 자동 재작업이 꺼져 있어(설정 0회) 서버가 자동으로 다시 시도하지 않습니다. 필요하면 재실행 지시를 적어 재실행을 요청하세요. 재실행은 Task 검사 실패를 고치는 재작업 시도로 이어집니다.');
    // Task가 「재작업 필요」라 서버는 재작업 시도만 받는다(CLAIM_KINDS). 그래서 요청 종류는 rework.
    expect(n.action).toEqual({ op: 'rerun', kind: 'rework', attempt: d1, label: '개발 재실행 요청' });
    // 자동 재시도 0(총 1회)인 실행 실패도 같은 버튼과 「꺼져 있어」 문장
    const f = { ...T, lifecycleStatus: 'failed' } as const;
    const plain = { ...d1, failure: 'CLI 종료 코드 1' };
    const off = nextStep({ ...base, task: f, limits: { retry: 1, rework: 0 }, flow: flowOf(f, [plain], []), attempts: [plain], verifications: [] });
    expect(off.text).toContain('자동 재시도가 꺼져 있어(설정 0회) 서버가 자동으로 다시 시도하지 않습니다.');
    expect(off.action).toMatchObject({ op: 'rerun', kind: 'dev' });
  });
  it('f 리뷰 1: 재시도가 남았는데 재작업 한도에 막혀 멈춘 재작업 실패는 재작업 한도를 이유로 적는다', () => {
    // 자동 재시도 2회(총 3회) · 자동 재작업 0회, 수동 재작업 A-2가 실행 실패 → 서버는 재작업 한도에 막혀 멈췄다(stopped).
    const d1 = at('A-1', 'dev', 'failed', '2026-11-01T00:00:00Z', { autoRetry: 'stopped' });
    const r2 = at('A-2', 'rework', 'failed', '2026-11-01T01:00:00Z', { autoRetry: 'stopped' });
    const task = { ...T, lifecycleStatus: 'failed' } as const;
    const n = nextStep({ ...base, task, limits: { retry: 3, rework: 0 }, flow: flowOf(task, [d1, r2], []), attempts: [d1, r2], verifications: [] });
    expect(n.text).toBe('A-2 재작업 실패 — 실행 기록의 실패 사유를 확인하세요. 자동 재작업이 꺼져 있어(설정 0회) 서버가 자동으로 다시 시도하지 않습니다. 필요하면 재실행 지시를 적어 재실행을 요청하세요. 재실행은 같은 단계의 새 시도로 이어집니다.');
    expect(n.action).toMatchObject({ op: 'rerun', kind: 'rework', label: '재작업 재실행 요청' });
    // 재시도 한도까지 실패한 재작업은 재시도 한도가 이유다.
    const r3 = at('A-3', 'rework', 'failed', '2026-11-01T02:00:00Z', { autoRetry: 'stopped' });
    const r4 = at('A-4', 'rework', 'failed', '2026-11-01T03:00:00Z', { autoRetry: 'stopped' });
    const all = [d1, r2, r3, r4];
    expect(nextStep({ ...base, task, limits: { retry: 3, rework: 0 }, flow: flowOf(task, all, []), attempts: all, verifications: [] }).text).toContain('자동 재시도 한도(총 3회)를 넘어');
  });
  it('실패 뒤 서버가 자동 재작업을 넣었거나(scheduled)·팀장 요청이 대기 중이거나·아직 판정 전이면 버튼 없음', () => {
    const task = { ...T, lifecycleStatus: 'rework' } as const;
    const step = (autoRetry: ExecAttempt['autoRetry']) => {
      const d1 = at('A-1', 'dev', 'failed', '2026-11-01T00:00:00Z', { autoRetry });
      return nextStep({ ...base, task, flow: flowOf(task, [d1], []), attempts: [d1], verifications: [] });
    };
    expect(step('scheduled')).toMatchObject({ action: null, text: 'A-1 개발 실패 — 실행 기록의 실패 사유를 확인하세요. 서버가 Task 검사 실패 내용을 Claude에게 전달하고 재작업을 새 시도로 자동 실행합니다. Runner 배정을 기다립니다.' });
    expect(step('requested')).toMatchObject({ action: null, text: 'A-1 개발 실패 — 실행 기록의 실패 사유를 확인하세요. 재실행 요청이 접수되어 Runner 배정을 기다립니다.' });
    expect(step('deciding')).toMatchObject({ action: null, text: 'A-1 개발 실패 — 실행 기록의 실패 사유를 확인하세요. 서버가 실행 정리를 마친 뒤 자동으로 다시 시도할지 정합니다.' });
  });
  it('Gate 단계는 서버 자동 완료 안내', () => {
    const dev = at('A-1', 'dev', 'completed', '2026-11-01T00:00:00Z');
    const qa = at('A-2', 'qa', 'completed', '2026-11-01T01:00:00Z');
    const v = vf(qa, 'PASS');
    const n = nextStep({ ...base, flow: flowOf(T, [dev, qa], [v]), attempts: [dev, qa], verifications: [v] });
    expect(n.text).toBe('Verification PASS — Completion Gate 조건을 확인합니다. 조건이 모두 충족되면 서버가 통합 확인 · 병합 뒤 자동으로 완료합니다.');
    expect(n.action).toBeNull();
  });
});

describe('선택 시도(안정 키)', () => {
  const a1 = at('ATT-1', 'dev', 'completed', '2026-11-01T00:00:00Z');
  const a2 = at('ATT-2', 'qa', 'running', '2026-11-01T01:00:00Z');
  it('주소의 attemptKey가 있으면 그 시도, 없으면 실행 중 또는 마지막', () => {
    expect(pickAttempt([a1, a2], 'ATT-1')).toEqual({ attempt: a1, explicit: true, missing: null });
    expect(pickAttempt([a1, a2], null)).toEqual({ attempt: a2, explicit: false, missing: null });
  });
  it('존재하지 않는 시도는 선택하지 않는다(UAT-EMPTY-03)', () => {
    expect(pickAttempt([a1], 'ATT-9')).toEqual({ attempt: a1, explicit: false, missing: 'ATT-9' });
    expect(pickAttempt([], 'ATT-9')).toEqual({ attempt: null, explicit: false, missing: 'ATT-9' });
  });
});

describe('메시지 전달 표시(P LBL.dlv L2931, G§4.10)', () => {
  it('보낸 메시지는 전달 상태 + 한글, 받은 응답은 Runner 응답', () => {
    expect(deliveryView({ dir: 'out', delivery: 'Acknowledged' })).toEqual({ label: 'Acknowledged · 수신 확인', cls: 'd-a' });
    expect(deliveryView({ dir: 'out', delivery: 'Failed' })).toEqual({ label: 'Failed · 전달 실패', cls: 'd-f' });
    expect(deliveryView({ dir: 'in', delivery: null })).toEqual({ label: 'Runner 응답', cls: 'd-r' });
  });
});

describe('검증 순서(리뷰 #7: API는 id 순서라 서버 저장 순번 seq로 다시 정렬)', () => {
  it('lastV는 순번이 가장 큰 검증, firstFail은 순번이 가장 작은 검증 기준', () => {
    const qa = at('A-2', 'qa', 'completed', '2026-11-01T01:00:00Z');
    const rv = at('A-4', 'reverify', 'completed', '2026-11-04T00:00:00Z');
    const late = { ...vf(rv, 'FAIL'), id: 'v-a', at: '2026-11-04T01:00:00Z' };
    const early = { ...vf(qa, 'PASS'), id: 'v-z', at: '2026-11-01T02:00:00Z' };
    const f = flowOf(T, [qa, rv], [late, early]);
    expect(f.lastV?.id).toBe('v-a');
    expect(f.firstFail).toBe(false);
  });
  it('시계가 뒤로 가 새 검증의 시각이 더 일러도 최신 FAIL은 순번이 큰 검증이고, 재작업 지시는 그 검증의 시도에 연결된다', () => {
    // QA(A-2) FAIL → 재작업(A-3) → 재검증(A-4) FAIL. 재검증 결과는 나중에 저장됐지만(seq 2) PC 시계가 뒤로 가서 시각은 QA보다 이르다.
    const dev = at('A-1', 'dev', 'completed', '2026-11-01T00:00:00Z');
    const qa = at('A-2', 'qa', 'completed', '2026-11-01T01:00:00Z');
    const rw = at('A-3', 'rework', 'completed', '2026-11-01T02:00:00Z');
    const rv = at('A-4', 'reverify', 'completed', '2026-11-01T03:00:00Z', { autoRetry: 'stopped' });
    const old = { ...vf(qa, 'FAIL'), id: 'v-old', seq: 1, at: '2026-11-01T03:00:02.300Z' };
    const latest = { ...vf(rv, 'FAIL'), id: 'v-new', seq: 2, at: '2026-11-01T03:00:00.000Z' };
    const f = flowOf({ ...T, lifecycleStatus: 'rework' }, [rv, dev, rw, qa], [latest, old]);
    expect(f.stage).toBe('rework');
    expect(f.lastV?.id).toBe('v-new');
    // ExecCenter는 재작업 지시(ReworkEditor)의 attemptId로 flow.lastV.attemptId를 넘긴다. 옛 QA 시도(A-2)가 아니라 재검증 시도(A-4)여야 한다.
    expect(f.lastV?.attemptId).toBe(rv.id);
    expect(f.firstFail).toBe(true);
    const n = nextStep({ task: { ...T, lifecycleStatus: 'rework' }, flow: f, attempts: [rv, dev, rw, qa], verifications: [latest, old], alerts: [{ key: 'rework-limit:TASK-0007' }], reason: '', limits: { retry: 3, rework: 3 } });
    expect(n.action).toMatchObject({ op: 'rework' });
    expect(n.text.startsWith('v-new FAIL')).toBe(true);
  });
  it('sortVerifications는 시각이 아니라 seq로 정렬한다', () => {
    const qa = at('A-2', 'qa', 'completed', '2026-11-01T01:00:00Z');
    const rv = at('A-4', 'reverify', 'completed', '2026-11-01T03:00:00Z');
    const a = { ...vf(qa, 'FAIL'), id: 'v-a', seq: 7, at: '2026-11-01T09:00:00Z' };
    const b = { ...vf(rv, 'PASS'), id: 'v-b', seq: 12, at: '2026-11-01T08:00:00Z' };
    expect(sortVerifications([b, a]).map((x) => x.id)).toEqual(['v-a', 'v-b']);
  });
});
