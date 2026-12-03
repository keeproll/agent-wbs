/**
 * UI-02B 초기 분석 진행(P L749–758) + UI-02C 기술 결정 확정(P L760–773) + UI-02D WBS 초안·최초 승인(P L774–786).
 *
 * - 단계는 Runner 보고(GET /api/project의 bootstrap.steps)만 보여 준다. 화면이 시간 경과로 단계를 넘기지 않는다(UAT-PROJECT-04).
 * - 진행 표시(bootstrap.progress): 실행 중이면 그 단계 카드에 스피너·경과 시간·몇 번째 유료 호출인지, 대기 중이면 단계 표 위 노란 배너에
 *   이유와 할 일, 실패면 단계 카드에 사람이 읽는 원인과 다음 할 일을 보인다(progress.ts). 실행·대기 중에는 5초마다 다시 읽는다
 *   — Runner 생존 보고 끊김·한도 도달은 변경 이벤트가 없기 때문이다.
 *   원본의 「일시정지 (Mock)」 버튼은 Mock 전용이라 만들지 않는다.
 * - 기술 결정 승인·반려는 결정 id(안정 키)로 모아 두었다가 「기술 결정 확정」 한 번에 보낸다(confirmTech).
 *   반려를 고르면 「팀장 대안」(선택, 한 줄)을 적을 수 있다. 원본 결정 행(P L764–769)의 「조건 · 근거 · 대안」 줄과 같은 모양의 한 줄만 더한다.
 *   이미 반려한 결정은 초안 승인 대기·분석 실패 때 대안을 적거나 고친다(setTechAlternative). 재분석 때 Planning에 지시로 전달된다.
 * - 승인·재분석은 화면이 본 초안 revision을 보낸다. 그사이 새 초안이 왔으면 409 충돌이고, 본 적 없는 새 초안을 자동으로 승인하지 않는다(UAT-PROJECT-07).
 */
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useState } from 'react';
import { floorFailureLines, readableRunnerLog, RUN_FAILURE_COPY, type RunFailureKind } from '@awbs/shared';
import { Link, useNavigate } from 'react-router';
import { useApi } from '../../shared/api/ApiProvider.tsx';
import { estimateComparison } from '../../shared/estimate-comparison.ts';
import type { ResponseOf } from '../../shared/api/contract.ts';
import { invalidateTopics, useApiQuery } from '../../shared/api/queries.ts';
import { formatDateTime } from '../../shared/format.ts';
import { useDocumentTitle } from '../../shared/layout/Page.tsx';
import { useEditGuard } from '../../shared/state/useEditGuard.ts';
import { useSave } from '../../shared/state/useSave.tsx';
import { useSessionDraft } from '../../shared/state/useSessionDraft.tsx';
import { BusyButton } from '../../shared/ui/BusyButton.tsx';
import { useNotice } from '../../shared/ui/feedback.tsx';
import { BOOT_STEPS, fmtH, STEP_CHIP, TECH_AUTH, TECH_LV, TECH_ST, TYPE_LABEL, shortSha, type BootProject, type Decision, type StepStatus } from './labels.ts';
import { CleanupBanner } from './ResetHistory.tsx';
import { useProjectReload } from './reload.ts';
import { ResetModal } from './ResetModal.tsx';
import { LINK } from '../../shared/links.ts';
import { staleTargetError } from '../../shared/api/client.ts';
import { RESULT_COPY } from '../../shared/ui/errors.ts';
import { disagreementItems, draftHoldItems, leadDecisionLines, type DisagreementItem } from './draftHolds.ts';
import { ExternalRaw } from '../../shared/ui/ExternalRaw.tsx';
import { failureCopy, formatElapsed, runningLine, sinceOf, waitCopy, } from './progress.ts';

/**
 * 경과 시간(1초마다 갱신). 서버 시각(progress.at) 기준 「since부터 응답 시각까지」에 「응답을 받은 뒤 흐른 시간」을 더한다.
 * PC 시계가 서버와 달라도 틀리지 않게 하려는 것이다. 새 응답마다 key(progress.at)로 다시 시작한다.
 */
function Elapsed({ since, serverAt }: { since: string; serverAt: string }) {
  const [received] = useState(() => Date.now());
  const [now, setNow] = useState(received);
  useEffect(() => {
    const timer = setInterval(() => { setNow(Date.now()); }, 1000);
    return () => { clearInterval(timer); };
  }, []);
  return <>{formatElapsed(Date.parse(serverAt) - Date.parse(since) + (now - received))}</>;
}

type Pick = 'approve' | 'reject';
type Draft = NonNullable<BootProject['bootstrap']['draft']>;

/** 초안을 Phase → Work Package → Task 트리 행으로 편다(P setupVM tree). 번호는 화면 표시용이다. */
/** 화면 표시용 Task 번호(1.2.3). Phase → Work Package → Task 순서다. 초안 참조 이름(ref)은 화면에 쓰지 않는다. */
export function draftNumbers(draft: Draft): Map<string, string> {
  const num = new Map<string, string>();
  draft.phases.forEach((ph, i) => { draft.wps.filter((w) => w.phaseRef === ph.ref).forEach((w, j) => { draft.tasks.filter((t) => t.wpRef === w.ref).forEach((t, k) => { num.set(t.ref, `${String(i + 1)}.${String(j + 1)}.${String(k + 1)}`); }); }); });
  return num;
}

export function draftTree(draft: Draft) {
  const wpsOf = (phase: string) => draft.wps.filter((w) => w.phaseRef === phase);
  const tasksOf = (wp: string) => draft.tasks.filter((t) => t.wpRef === wp);
  // 1단계: 선행 표시에 쓸 번호(1.2.3)를 먼저 모두 매긴다. 선행이 뒤쪽 Task일 수도 있기 때문이다.
  const num = draftNumbers(draft);
  // 2단계: 트리 행을 차례로 만든다.
  const rows: { key: string; cls: string; l: string; meta: string }[] = [];
  draft.phases.forEach((ph, i) => {
    rows.push({ key: ph.ref, cls: 'dr-ph', l: `${String(i + 1)}. ${ph.title}`, meta: '' });
    wpsOf(ph.ref).forEach((w, j) => {
      rows.push({ key: w.ref, cls: 'dr-wp', l: `${String(i + 1)}.${String(j + 1)} ${w.title}`, meta: '' });
      for (const t of tasksOf(w.ref)) {
        const e = t.estimate;
        const preds = draft.deps.filter((d) => d.succRef === t.ref).map((d) => num.get(d.predRef) ?? d.predRef);
        rows.push({ key: t.ref, cls: 'dr-t', l: `${num.get(t.ref) ?? ''} ${t.title}`,
          meta: `${TYPE_LABEL[t.workType] ?? t.workType} / ${t.primaryDomain} · ${t.assigneeAgent} 개발 · ${t.verifierAgent} 검증 · ${fmtH(e.estHours)} (${fmtH(e.loHours)}~${fmtH(e.hiHours)})${preds.length ? ` · 선행 ${preds.join(', ')}` : ''} · ${estimateComparison(e)}` });
      }
    });
  });
  const est = draft.tasks.reduce((a, t) => a + t.estimate.estHours, 0);
  const sum = `Phase ${String(draft.phases.length)} · Work Package ${String(draft.wps.length)} · Task ${String(draft.tasks.length)} · 의존성 ${String(draft.deps.length)} · 예상 작업량 ${fmtH(est)} (Agent 실행 시간)`;
  return { rows, sum };
}

/** 카드의 편집 여부를 화면(BootView)에 알린다. 카드가 사라지면 편집 없음으로 돌린다. */
function useReportDirty(dirty: boolean, onDirty: (dirty: boolean) => void) {
  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);
  useEffect(() => () => { onDirty(false); }, [onDirty]);
}

export function BootView({ project }: { project: BootProject }) {
  useDocumentTitle('초기 분석');
  const b = project.bootstrap;
  const runner = useApiQuery('getRunnerState', {}, { topics: ['runner'] });
  const online = runner.data?.connection.online;
  const stepOf = (key: string) => b.steps.find((s) => s.key === key)?.status as StepStatus | undefined;
  const failed = b.steps.find((s) => s.status === 'fail');
  const waitRunner = online === false || project.cleanup !== 'none';
  const progress = b.progress;
  const live = progress.state === 'running' || progress.state === 'waiting';
  // 실행·대기 중에는 5초마다 다시 읽는다(Shell과 같은 query라 화면 전체가 같은 값을 본다).
  useApiQuery('getProject', {}, { topics: ['project', 'planning', 'design', 'task'], refetchInterval: live ? 5_000 : false });
  const since = live ? sinceOf(progress) : null;
  const elapsed = since ? <Elapsed key={progress.at} since={since} serverAt={progress.at} /> : null;
  const wait = progress.state === 'waiting' && progress.wait ? waitCopy(progress.wait) : null;
  /** 대기 표시를 붙일 단계: 진행 중 단계, 없으면 아직 시작하지 않은 첫 단계 */
  const waitStep = wait ? (progress.step?.key ?? b.steps.find((s) => s.status === 'wait')?.key) : undefined;
  const earlier = progress.state === 'waiting' && progress.failure && !progress.failure.current ? progress.failure : null;
  const input = project.inputs.find((i) => i.v === 1) ?? project.inputs[0];
  const [resetOpen, setResetOpen] = useState(false);
  /**
   * 편집 보호는 화면에 하나만 둔다(리뷰 M3-04 P1). React Router의 useBlocker는 한 번에 보호기 하나만 지원해,
   * 기술 결정 카드와 초안 카드가 각각 보호기를 두면 뒤의 dirty=false가 앞의 선택을 덮어 묻지 않고 이동했다.
   * 그래서 두 카드는 편집 여부만 알리고, 여기서 합쳐 한 번만 등록한다.
   */
  const [techDirty, setTechDirty] = useState(false);
  const [draftDirty, setDraftDirty] = useState(false);
  // 팀장 대안 편집기는 여러 행에서 동시에 열 수 있어 결정 id별로 모은다. 한 행을 닫아도 다른 행의 보호가 풀리지 않는다(PR #52 리뷰 P2-2).
  const [altDirty, setAltDirty] = useState<Record<string, boolean>>({});
  const onAltDirty = useCallback((id: string, dirty: boolean) => {
    setAltDirty((cur) => (Boolean(cur[id]) === dirty ? cur : { ...cur, [id]: dirty }));
  }, []);
  useEditGuard(techDirty || draftDirty || Object.values(altDirty).some(Boolean));

  return (
    <div className="page scroll">
      <CleanupBanner project={project} />
      <div className="page-h">
        <div>
          <h1>초기 분석 <span className="mono muted" style={{ fontSize: 15 }}>PL-000</span> {b.runNo > 1 && <span className="tag">재분석 {b.runNo - 1}회</span>}</h1>
          <p className="page-sub">입력 prototype/ (uiux · docs) (md {input?.mdList.length ?? 0}개) @ {shortSha(input?.commit)} · 저장소 {project.repo.owner}/{project.repo.name} ({project.repo.branch} @ {shortSha(project.repo.baseCommit)})</p>
        </div>
        <button type="button" className="btn ghost" onClick={() => { setResetOpen(true); }}>등록 취소 (초기화)</button>
      </div>
      {wait && progress.wait ? (
        // 원본 waitRunner 배너(P L751)와 같은 자리·모양. 이유마다 무슨 일과 할 일을 보인다.
        <div className="banner warn" role="status" data-testid="boot-wait" data-reason={progress.wait.reason}>
          <div className="banner-b">
            <div>{wait.what}</div>
            {wait.next && <div style={{ marginTop: 4 }}>{wait.next}{['paid_limit', 'pending', 'resources', 'github', 'lease_expired'].includes(progress.wait.reason) && <> <Link to={LINK.settings('runner')}>Runner 준비 점검 보기</Link></>}</div>}
            {(elapsed ?? earlier) && (
              <div className="muted" style={{ marginTop: 4, fontSize: 12 }}>
                {elapsed && <>기다린 시간 {elapsed}</>}{elapsed && earlier && ' · '}
                {earlier && `직전 실행은 ${formatDateTime(earlier.at)}에 멈췄습니다 — ${RUN_FAILURE_COPY[earlier.kind].what}`}
              </div>
            )}
          </div>
        </div>
      ) : waitRunner && <div className="banner warn" role="status"><div className="banner-b">{project.cleanup !== 'none' ? '이전 초기화의 Runner 정리가 끝나야 진행됩니다 — Runner를 연결하세요.' : 'Runner 연결이 끊겨 초기 분석이 멈춰 있습니다 — 다시 연결되면 이어서 진행합니다.'}</div></div>}
      {b.fail && <BootFailure project={project} kind={progress.failure?.kind ?? 'unknown'} stepLabel={failed ? BOOT_STEPS[String(failed.key)]?.[0] ?? String(failed.key) : '초기 분석'} onCancel={() => { setResetOpen(true); }} />}
      <div className="cmp" style={{ gridTemplateColumns: 'minmax(0,1fr) minmax(0,1.4fr)' }}>
        <section className="card" aria-labelledby="bs-h">
          <div className="dp-h"><h2 id="bs-h">진행 단계</h2><span className="fhint">Runner 보고에 따라 진행됩니다</span></div>
          <ol className="bsteps" style={{ listStyle: 'none', margin: 0, padding: 0 }} aria-label="초기 분석 단계">
            {b.steps.map((s, i) => {
              const [l, d] = BOOT_STEPS[String(s.key)] ?? [String(s.key), ''];
              const st = s.status as StepStatus;
              const [c, sl] = STEP_CHIP[st];
              const runningHere = progress.state === 'running' && progress.step?.key === s.key;
              // 「다시 판단」 실패는 초기 분석 실패가 아니다(초안은 그대로, 승인 대기로 돌아감). 서버 메모와 다음 할 일을 그대로 보인다.
              // 「부분 수정」 실패도 같다(2026-12-02 owner 결정).
              const copy = st === 'fail' ? (s.key === 'rejudge' ? { what: readableRunnerLog(s.note), next: '초안의 「다시 판단」을 다시 누르세요. 이미 받은 답은 다시 사지 않습니다.' }
                : s.key === 'revise' ? { what: readableRunnerLog(s.note), next: '초안의 「부분 수정」에서 같은 Task·같은 지시로 다시 요청하세요. 이미 받은 답은 다시 사지 않습니다.' } : failureCopy(progress)) : null;
              return (
                <li key={String(s.key)} className={`bs bs-${st}`} data-step={s.key}>
                  <span className="bs-n">{i + 1}</span>
                  <div><b>{l}</b> <span className={c}>{s.key === 'approve' && st === 'run' ? '팀장 확인 대기' : sl}</span>
                    <div className="muted" style={{ fontSize: 12 }}>{d}</div>
                    {runningHere && (
                      <div data-testid="boot-live">
                        <div className="bs-live"><span className="bspin" aria-hidden="true" /><span>{runningLine(progress)}</span></div>
                        {elapsed && <div className="muted" style={{ fontSize: 12 }}>시작 뒤 {elapsed} · 화면은 5초마다 새로 읽습니다</div>}
                      </div>
                    )}
                    {wait && waitStep === s.key && <div className="bs-live" data-testid="boot-step-wait"><span className="sc sc-warn">{st === 'run' ? '멈춤' : '시작 대기'}</span> {wait.short} — 위 안내를 확인하세요.</div>}
                    {/* 실패 단계는 Runner 원문(코드값이 섞일 수 있음) 대신 원인과 다음 할 일을 보인다. 원문은 실패 배너의 「외부 응답 원문」 */}
                    {copy ? (
                      <div data-testid="boot-step-fail" style={{ fontSize: 12 }}><div>{copy.what}</div><div className="muted">다음 할 일: {copy.next}</div></div>
                    ) : s.note && <div style={{ fontSize: 12 }}>{readableRunnerLog(s.note)}</div>}
                  </div>
                </li>
              );
            })}
          </ol>
          <h3 className="h4l">팀장 지시</h3><p style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{project.instruction || '(지시 없음)'}</p>
          <h3 className="h4l">Runner 보고</h3>
          {b.logs.length === 0 && <p className="muted" style={{ margin: 0 }}>아직 Runner 보고가 없습니다. Runner가 단계를 시작하면 여기에 보입니다.</p>}
          {[...b.logs].reverse().slice(0, 8).map((l, i) => <div key={`${l.at}-${String(i)}`} className="rpt-li"><span className="mono muted">{formatDateTime(l.at)}</span><span>{readableRunnerLog(l.text)}</span></div>)}
        </section>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 0 }}>
          {b.decisions.length > 0 && <TechPanel project={project} techStep={stepOf('tech')} onDirty={setTechDirty} onAltDirty={onAltDirty} />}
          <DraftPanel project={project} onDirty={setDraftDirty} />
        </div>
      </div>
      {resetOpen && <ResetModal project={project} onClose={() => { setResetOpen(false); }} />}
    </div>
  );
}


function BootFailure({ project, kind, stepLabel, onCancel }: { project: BootProject; kind: RunFailureKind; stepLabel: string; onCancel: () => void }) {
  const paid = project.bootstrap.progress.paid;
  const { client } = useApi();
  const queryClient = useQueryClient();
  const b = project.bootstrap;
  const refresh = () => { void invalidateTopics(queryClient, ['project']); };
  const reloadProject = useProjectReload();
  type RetryBody = { revision: number } | { revision: null; runNo: number };
  const retry = useSave<unknown, RetryBody>({
    target: '초기 분석 다시 시도',
    failTitle: '다시 시도를 요청하지 못했습니다',
    request: () => (b.revision !== null ? { revision: b.revision } : { revision: null, runNo: b.runNo }),
    run: ({ payload, idempotencyKey }) => client.call('retryBootstrap', { body: payload, idempotencyKey }),
    onSuccess: refresh,
    successNotice: '실패한 단계부터 다시 시도합니다.',
    onRejected: refresh,
    onConflictReload: async ({ signal }) => { await reloadProject(signal); },
    // 회차가 바뀌었으면 새 상태를 보고 팀장이 다시 누른다(자동 재시도하지 않음).
    onConflictReapply: async ({ signal }) => { await reloadProject(signal); },
  });
  return (
    <div className="banner danger" data-testid="boot-fail">
      <div className="banner-b"><b>{stepLabel} 실패</b> — {kind === 'unknown' ? RESULT_COPY.stepFailed : `${RUN_FAILURE_COPY[kind].what} ${RUN_FAILURE_COPY[kind].next}`}
        {/* 최저선 거부(Codex 리뷰 floor-review 결함 2): Runner가 옮긴 구조화 항목만 문장으로 보인다(서버 자유 글 아님). */}
        {kind === 'grade_floor' && (
          <ul data-testid="boot-fail-floor" style={{ margin: '4px 0 0', paddingLeft: 18 }}>
            {floorFailureLines(b.fail?.reason).map((line) => <li key={line}>{line}</li>)}
          </ul>
        )}
        {/* 한도에 닿은 채로 「다시 시도」하면 job만 생기고 Runner가 가져가지 않는다(2026-11-30 재분석 멈춤 조사 §5). 누르기 전에 알린다. */}
        {paid?.reached && (
          <div data-testid="boot-fail-paid" style={{ marginTop: 4 }}>
            지금 유료 AI 호출 한도에 도달해 있습니다{paid.used !== null && paid.limit !== null ? ` (${String(paid.used)}/${String(paid.limit)}회 사용)` : ''}. 「다시 시도」를 눌러도 한도가 늘기 전에는 시작하지 않고 대기합니다. <Link to={LINK.settings('runner')}>Runner 준비 점검 보기</Link>
          </div>
        )}
        {/* 원본 P L752(failMsg·failHint) 자리: Runner가 보고한 원문은 「외부 응답 원문」으로 따로, 비밀 가림 뒤에 */}
        <ExternalRaw text={[b.fail?.reason, b.fail?.fix].filter(Boolean).join(' — ')} />
        <div className="msg-acts" style={{ marginTop: 6 }}>
          <BusyButton small busy={retry.busy} busyLabel="요청 중…" onClick={() => { void retry.save(); }}>다시 시도</BusyButton>
          <button type="button" className="btn ghost sm" onClick={onCancel}>등록 취소 (초기화)</button>
        </div>
      </div>
      {retry.conflictModal}
    </div>
  );
}

/** UI-02C 기술 결정 확정 */
function TechPanel({ project, techStep, onDirty, onAltDirty }: { project: BootProject; techStep: StepStatus | undefined; onDirty: (dirty: boolean) => void; onAltDirty: (id: string, dirty: boolean) => void }) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  const b = project.bootstrap;
  const decisions = b.decisions;
  const waiting = techStep === 'run';
  // 이미 반려한 결정의 대안은 분석이 돌지 않을 때(초안 승인 대기·실패)만 고친다. 서버도 같은 조건으로 받는다.
  const altEditable = techStep === 'done' && (b.steps.some((s) => s.key === 'approve' && s.status === 'run') || b.status === 'failed');
  /** 결정 id → 고른 값. 위치가 아니라 id로 기억한다. */
  const [picks, setPicks] = useState<Record<string, Pick>>({});
  /** 결정 id → 반려하며 적은 팀장 대안(선택) */
  const [alts, setAlts] = useState<Record<string, string>>({});
  const [err, setErr] = useState('');
  const pending = decisions.filter((d) => d.status === 'pending');
  const chosen = Object.fromEntries(Object.entries(picks).filter(([id]) => pending.some((d) => d.id === id)));
  const left = pending.filter((d) => !chosen[d.id]).length;
  const altOf = (id: string, from: Record<string, string> = alts) => (from[id] ?? '').trim();
  const dirty = Object.keys(chosen).length > 0;
  useReportDirty(dirty, onDirty);
  // 이전 판은 선택만 {결정 id: 선택} 모양으로 보관했다. 그 기록도 복원한다(PR #52 리뷰 P2-1).
  const { restoreOffer } = useSessionDraft<{ picks: Record<string, Pick>; alts: Record<string, string> } | Record<string, Pick>>({
    id: `project:boot:tech:${b.jobId}`, label: '기술 결정 승인 · 반려 선택', value: dirty ? { picks: chosen, alts } : null,
    onRestore: (data) => {
      const current = 'picks' in data && typeof data.picks === 'object';
      setPicks(current ? (data as { picks: Record<string, Pick> }).picks : data as Record<string, Pick>);
      setAlts(current ? (data as { alts?: Record<string, string> }).alts ?? {} : {});
    },
  });
  const refresh = () => { void invalidateTopics(queryClient, ['project']); };

  interface Body { decisions: { id: string; choice: Pick; updatedAt: string; alternative?: string }[] }
  const build = (list: readonly Decision[], from: Record<string, Pick>, alt: Record<string, string> = alts): Body => ({
    decisions: list.filter((d) => d.status === 'pending' && from[d.id]).map((d) => {
      const alternative = from[d.id] === 'reject' ? altOf(d.id, alt) : '';
      return { id: d.id, choice: from[d.id] as Pick, updatedAt: d.updatedAt, ...(alternative && { alternative }) };
    }),
  });
  const reloadProject = useProjectReload();
  const confirm = useSave<ResponseOf<'confirmTech'>, Body>({
    target: '기술 결정 확정',
    failTitle: '확정하지 못했습니다',
    mine: `기술 결정 승인 ${String(Object.values(chosen).filter((v) => v === 'approve').length)} · 반려 ${String(Object.values(chosen).filter((v) => v === 'reject').length)}`,
    request: () => build(decisions, chosen),
    run: ({ payload, idempotencyKey }) => client.call('confirmTech', { params: { projectId: project.id }, body: payload, idempotencyKey }),
    onSuccess: (_, payload) => {
      // 보낸 선택과 지금 선택이 같을 때만 지운다(재시도 사이에 바꾼 선택은 남긴다).
      setPicks((cur) => (payload.decisions.every((d) => cur[d.id] === d.choice) ? {} : cur));
      setAlts((cur) => (payload.decisions.every((d) => altOf(d.id, cur) === (d.alternative ?? '')) ? {} : cur));
      refresh();
    },
    successNotice: '기술 결정을 확정했습니다. 이 결정을 기준으로 WBS 초안을 작성합니다.',
    onRejected: refresh,
    // 최신을 실제로 읽은 뒤에만 선택을 버린다. 읽기에 실패하면 공통 창이 이유를 보이고 선택은 남는다(재리뷰 P2-2).
    // signal: 창을 닫아 취소됐으면 reloadProject가 던져 아래 선택 지우기까지 가지 않는다(M3-08 재리뷰).
    onConflictReload: async ({ signal }) => { await reloadProject(signal); setPicks({}); setAlts({}); },
    // 다시 적용도 공통 useSave가 같은 run·결과 미확인 보관함으로 보낸다(재리뷰 P2-1).
    reapplyRequest: async ({ signal }) => {
      const latest = await reloadProject(signal);
      if (!('bootstrap' in latest)) throw staleTargetError('초기 분석 단계가 아닙니다.', '프로젝트 상태가 바뀌었습니다. 「최신 내용 불러오기」로 지금 상태를 확인하세요.', '초기 분석 다시 적용');
      return build(latest.bootstrap.decisions, chosen);
    },
  });
  const submit = () => {
    if (left > 0) { setErr('승인 · 반려를 정하지 않은 제안이 있습니다. 모든 「Agent 제안」 항목을 정한 뒤 확정하세요.'); return; }
    setErr('');
    void confirm.save();
  };

  const stL = waiting ? '팀장 확인 대기' : techStep === 'done' ? '확정됨' : '대기';
  return (
    <section className="card" aria-labelledby="tech-h">
      <div className="dp-h"><h2 id="tech-h">기술 결정 확정</h2><span className={waiting ? 'sc sc-warn' : 'sc sc-ok'}>{stL}</span></div>
      {restoreOffer}
      <p className="fhint" style={{ margin: '0 0 8px' }}>팀장 지정 제약은 그대로 확정되고, Agent 제안은 하나씩 승인 · 반려합니다. 확정해야 WBS 초안 작성이 시작됩니다 — 초기 WBS 승인과는 별도 단계입니다.{waiting && ' 반려할 때 원하는 방향을 「팀장 대안」에 적으면 초안 · 작업량 추정 · 분할 판단에 지시로 전달됩니다.'}</p>
      {decisions.map((x) => {
        const pick = chosen[x.id];
        const shown = pick ? (pick === 'approve' ? 'approved' : 'rejected') : x.status;
        const [auth, authC] = TECH_AUTH[x.authority] ?? ['—', 'sc sc-none'];
        const [stLabel, stC] = TECH_ST[shown] ?? ['—', 'vf v-none'];
        const canPick = waiting && x.status === 'pending';
        return (
          <div key={x.id} className={shown === 'rejected' ? 'dec-row off' : 'dec-row'} data-testid="decision" data-td={x.tdKey}>
            <div className="dec-h"><span className="mono muted">{x.tdKey}</span><b>{x.title}</b><span className="dec-c">{x.choice}</span><span className="sp" /><span className={authC}>{auth}{x.level ? ` · ${TECH_LV[x.level] ?? x.level}` : ''}</span><span className={stC}>{stLabel}</span></div>
            {x.condition && <p className="dec-p"><span className="muted">조건</span> {x.condition}</p>}
            <p className="dec-p"><span className="muted">근거</span> {x.reason}</p>
            {x.alternatives && <p className="dec-p"><span className="muted">대안</span> {x.alternatives}</p>}
            {canPick && pick === 'reject' && (
              <p className="dec-p"><label className="muted" htmlFor={`alt-${x.id}`}>팀장 대안</label>{' '}
                <input id={`alt-${x.id}`} className="inp" maxLength={300} style={{ width: 'calc(100% - 60px)' }} placeholder="(선택) 원하는 방향 — 예: Node 26 사용" value={alts[x.id] ?? ''}
                  onChange={(e) => { const v = e.target.value; setAlts((a) => ({ ...a, [x.id]: v })); }} /></p>
            )}
            {x.status === 'rejected' && <LeadAlternative project={project} decision={x} editable={altEditable} onDirty={onAltDirty} />}
            {canPick && (
              <div className="dec-f"><span className="sp" /><div className="seg" role="group" aria-label={`${x.tdKey} 승인 · 반려`}>
                <button type="button" aria-pressed={pick === 'reject'} onClick={() => { setPicks((p) => ({ ...p, [x.id]: 'reject' })); setErr(''); }}>반려</button>
                <button type="button" aria-pressed={pick === 'approve'} onClick={() => { setPicks((p) => ({ ...p, [x.id]: 'approve' })); setErr(''); }}>승인</button>
              </div></div>
            )}
          </div>
        );
      })}
      {err && <div className="banner danger" data-testid="tech-err" style={{ marginTop: 8 }}><div className="banner-b">{err}</div></div>}
      {waiting && (
        <div className="form-acts" style={{ marginTop: 10 }}>
          <span className="muted" style={{ marginRight: 'auto' }}>{left ? `아직 정하지 않은 Agent 제안 ${String(left)}건` : '모두 정했습니다 — 확정하면 WBS 초안 작성을 시작합니다.'}</span>
          <BusyButton busy={confirm.busy} busyLabel="확정 중…" onClick={submit}>기술 결정 확정</BusyButton>
        </div>
      )}
      {confirm.conflictModal}
    </section>
  );
}

/**
 * 반려한 결정의 「팀장 대안」 줄. 원본 결정 행의 「근거 · 대안」 줄과 같은 모양(dec-p)이다.
 * 고칠 수 있을 때(초안 승인 대기·분석 실패)만 「대안 적기 · 고치기」를 보인다. 저장하면 지금 초안은 바뀌기 전 결정으로 만든 것이라
 * 승인되지 않고, 「재분석 요청」(또는 실패 시 「다시 시도」)이 대안을 실어 다시 분석한다.
 */
function LeadAlternative({ project, decision, editable, onDirty }: { project: BootProject; decision: Decision; editable: boolean; onDirty: (id: string, dirty: boolean) => void }) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  const [text, setText] = useState<string | null>(null);
  const current = decision.leadAlternative ?? '';
  const open = text !== null && editable;
  const reportDirty = useCallback((dirty: boolean) => { onDirty(decision.id, dirty); }, [onDirty, decision.id]);
  useReportDirty(open && text.trim() !== current, reportDirty);
  const refresh = () => { void invalidateTopics(queryClient, ['project']); };
  const reloadProject = useProjectReload();
  const save = useSave<ResponseOf<'setTechAlternative'>, { alternative: string; updatedAt: string }>({
    target: `${decision.tdKey} 팀장 대안`,
    failTitle: '팀장 대안을 저장하지 못했습니다',
    mine: `${decision.tdKey} 팀장 대안: ${text ?? ''}`,
    request: () => ({ alternative: (text ?? '').trim(), updatedAt: decision.updatedAt }),
    run: ({ payload, idempotencyKey }) => client.call('setTechAlternative', { params: { projectId: project.id, id: decision.id }, body: payload, idempotencyKey }),
    onSuccess: () => { setText(null); refresh(); },
    successNotice: '팀장 대안을 저장했습니다. 지금 초안은 바뀌기 전 결정으로 만든 것이라 승인할 수 없습니다 — 「재분석 요청」으로 새 초안을 받으세요.',
    onRejected: refresh,
    onConflictReload: async ({ signal }) => { await reloadProject(signal); },
    onConflictReapply: async ({ signal }) => { await reloadProject(signal); },
  });
  if (!open) {
    if (!current && !editable) return null;
    return (
      <p className="dec-p" data-testid="lead-alt"><span className="muted">팀장 대안</span> {current || <span className="muted">(없음)</span>}
        {editable && <> <button type="button" className="btn ghost sm" onClick={() => { setText(current); }}>{current ? '대안 고치기' : '대안 적기'}</button></>}</p>
    );
  }
  return (
    <div className="dec-p" data-testid="lead-alt-edit">
      <label className="muted" htmlFor={`alt-edit-${decision.id}`}>팀장 대안</label>{' '}
      <input id={`alt-edit-${decision.id}`} className="inp" maxLength={300} style={{ width: 'calc(100% - 60px)' }} placeholder="원하는 방향 — 비우고 저장하면 지웁니다" value={text}
        onChange={(e) => { setText(e.target.value); }} />
      <div className="dec-f"><span className="fhint">저장하면 지금 초안은 승인할 수 없고, 재분석 때 이 대안이 반영됩니다.</span><span className="sp" />
        <button type="button" className="btn ghost sm" disabled={save.busy} onClick={() => { setText(null); }}>취소</button>
        <BusyButton small busy={save.busy} busyLabel="저장 중…" disabled={text.trim() === current} onClick={() => { void save.save(); }}>저장</BusyButton>
      </div>
      {save.conflictModal}
    </div>
  );
}

/** UI-02D WBS 초안·최초 승인 */
function DraftPanel({ project, onDirty }: { project: BootProject; onDirty: (dirty: boolean) => void }) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const notify = useNotice();
  const b = project.bootstrap;
  const waitApprove = b.steps.some((s) => s.key === 'approve' && s.status === 'run');
  // 「의견 다른 항목만 다시 판단」 중에도 초안은 그대로 보인다(내용이 바뀌지 않으므로). 승인·재분석은 끝날 때까지 막는다.
  const leadRequest = (key: string) => !waitApprove && b.steps.some((s) => s.key === 'draft' && s.status === 'done') && b.steps.some((s) => s.key === key && (s.status === 'wait' || s.status === 'run'));
  const rejudging = leadRequest('rejudge');
  // 「부분 수정」 중에도 고치기 전 초안을 그대로 보인다. 끝나면 고친 새 초안으로 바뀐다(2026-12-02 owner 결정).
  const revising = leadRequest('revise');
  const draft = b.draft && (waitApprove || rejudging || revising) ? b.draft : null;
  const [reInstr, setReInstr] = useState('');
  const [err, setErr] = useState('');
  const [decideDirty, setDecideDirty] = useState<Record<string, boolean>>({});
  const [reviseDirty, setReviseDirty] = useState(false);
  const [reviseBusy, setReviseBusy] = useState(false);
  const onDecideDirty = useCallback((id: string, d: boolean) => { setDecideDirty((cur) => (Boolean(cur[id]) === d ? cur : { ...cur, [id]: d })); }, []);
  const dirty = reInstr.trim() !== '';
  useReportDirty(dirty || reviseDirty || Object.values(decideDirty).some(Boolean), onDirty);
  const { restoreOffer } = useSessionDraft<{ reInstr: string }>({
    id: `project:boot:rerun:${b.jobId}`, label: '재분석 지시', value: dirty ? { reInstr } : null,
    onRestore: (data) => { setReInstr(data.reInstr); },
  });
  const refresh = () => { void invalidateTopics(queryClient, ['project']); };
  /** 충돌(그사이 새 초안 도착): 본 적 없는 초안을 자동으로 승인·재분석하지 않는다. 최신 초안을 다시 읽고 팀장이 다시 누른다. */
  const reloadProject = useProjectReload();
  const reloadOnly = async ({ signal }: { signal: AbortSignal }) => {
    await reloadProject(signal);
    notify('새 초안을 불러왔습니다. 새 초안을 확인한 뒤 다시 진행하세요.');
  };
  const reload = async ({ signal }: { signal: AbortSignal }) => { await reloadProject(signal); };

  const approve = useSave<ResponseOf<'approveBootstrap'>, { revision: number }>({
    target: '초기 WBS 승인',
    failTitle: '승인하지 못했습니다',
    // 분할 판단 보류는 「기록 없음」과 「불충족」을 나눠 Task·규칙·근거·다음 할 일로 보인다(draftHolds.ts).
    failureItems: (error) => (error.code === 'SPLIT_JUDGEMENT_REQUIRED' ? draftHoldItems(error.body?.error.details, draft) : null),
    mine: `초안 r${String(b.revision ?? 0)} 승인`,
    request: () => ({ revision: b.revision ?? 0 }),
    run: ({ payload, idempotencyKey }) => client.call('approveBootstrap', { body: payload, idempotencyKey }),
    onSuccess: (res) => {
      notify(`초기 WBS ${String(res.taskCount)}건을 승인했습니다. 기준 일정 v1이 만들어졌고, 선행 조건이 없는 Task부터 Runner가 실행할 수 있습니다.`);
      // 승인 뒤 첫 Task 상세로 이동한다(UAT-PROJECT-06 b, P L4547). 첫 Task = Task 키 순서의 첫 번째.
      void client.call('listTasks', { params: { projectId: project.id } }).then(
        (list) => {
          const first = list.tasks.map((t) => t.taskKey).sort()[0];
          void invalidateTopics(queryClient, 'all');
          void navigate(first ? LINK.task(first) : LINK.wbs());
        },
        () => { void invalidateTopics(queryClient, 'all'); void navigate('/wbs'); },
      );
    },
    onRejected: refresh,
    onConflictReload: reload,
    onConflictReapply: reloadOnly,
  });
  const rerun = useSave<ResponseOf<'rerunBootstrap'>, { revision: number; instruction: string }>({
    target: '재분석 요청',
    failTitle: '재분석을 요청하지 못했습니다',
    mine: `재분석 지시: ${reInstr}`,
    request: () => ({ revision: b.revision ?? 0, instruction: reInstr.trim() }),
    run: ({ payload, idempotencyKey }) => client.call('rerunBootstrap', { body: payload, idempotencyKey }),
    onSuccess: (_, payload) => { setReInstr((cur) => (cur.trim() === payload.instruction ? '' : cur)); refresh(); },
    successNotice: '재분석을 요청했습니다. Codex 독립 분석부터 다시 진행합니다.',
    onRejected: refresh,
    onConflictReload: reload,
    onConflictReapply: reloadOnly,
  });
  const rejudge = useSave<ResponseOf<'rejudgeBootstrap'>, { revision: number }>({
    target: '의견 다른 항목 다시 판단',
    failTitle: '다시 판단을 요청하지 못했습니다',
    mine: `초안 r${String(b.revision ?? 0)}의 의견 다른 항목 다시 판단`,
    request: () => ({ revision: b.revision ?? 0 }),
    run: ({ payload, idempotencyKey }) => client.call('rejudgeBootstrap', { body: payload, idempotencyKey }),
    onSuccess: refresh,
    successNotice: '의견이 다른 항목만 두 Agent에게 다시 묻습니다. 초안 내용은 그대로이고, 끝나면 판단만 바뀐 새 초안이 보입니다.',
    onRejected: refresh,
    onConflictReload: reload,
    onConflictReapply: reloadOnly,
  });
  const askRerun = () => {
    if (!reInstr.trim()) { setErr('재분석 지시를 적어 주세요. 무엇을 바꿀지 적어야 Planning Agent가 반영합니다.'); return; }
    setErr('');
    void rerun.save();
  };

  const tree = draft ? draftTree(draft) : null;
  const split = draft ? disagreementItems(draft) : [];
  const decided = draft ? leadDecisionLines(draft) : [];
  const busy = approve.busy || rerun.busy || rejudge.busy || rejudging || reviseBusy || revising;
  const sc = draft?.splitCheck;
  const splitC = sc ? (sc.violation ? 'sc sc-bad' : sc.suspect ? 'sc sc-warn' : 'sc sc-ok') : '';
  return (
    <section className="card" aria-labelledby="draft-h">
      <div className="dp-h"><h2 id="draft-h">WBS 초안</h2>{draft && <span className="mono muted">r{b.revision}</span>}</div>
      {draft && tree && sc ? (
        <>
          {restoreOffer}
          <p style={{ margin: '0 0 4px' }}><b>{tree.sum}</b></p>
          <p style={{ margin: '0 0 8px' }}><span className={splitC}>분할 점검 — 통과 {sc.pass} · 의심 {sc.suspect} · 위반 {sc.violation}</span> <span className="fhint">{sc.violation ? '위반 Task는 승인 후 Task 상세에서 「Planning Agent 분할 제안」으로 나눌 수 있습니다. 승인 전에 고치려면 재분석 지시에 적으세요 (예: 6시간 넘는 Task는 나눠줘).' : '모든 Task가 분할 기준을 지킵니다.'}</span></p>
          {split.length > 0 && (
            // 두 Agent 결론이 갈린 판단은 기록하지 않아 승인이 보류된다(합의로 위장하지 않음). 「기록 없음」과 구분해 미리 보인다.
            // 2026-12-02 owner 결정: 「다시 판단」은 이 항목만 다시 묻고, 다시 판단해도 갈린 항목은 「팀장 결정」으로 정할 수 있다.
            <div className="fhint" data-testid="draft-split-disagree" style={{ margin: '0 0 8px' }}>
              <div><span className="sc sc-warn">분할 판단 — 서로 의견 다름 {split.length}건</span> 합의가 없어 기록하지 않았고, 이대로는 승인할 수 없습니다. 「다시 판단」으로 이 항목만 두 Agent에게 다시 물어보세요.</div>
              <ul className="ds-ul" style={{ margin: '4px 0 0' }}>{split.map((item) => (
                <li key={`${item.target}:${item.rule}`}>{item.text}
                  {item.rejudged && <> <span className="tag">다시 판단 뒤에도 갈림</span></>}
                  {item.rejudged && !rejudging && <LeadDecide revision={b.revision ?? 0} item={item} disabled={busy} onDirty={onDecideDirty} />}
                </li>
              ))}</ul>
              {rejudging ? (
                <div className="bs-live" data-testid="draft-rejudging" style={{ marginTop: 6 }}><span className="bspin" aria-hidden="true" /><span>두 Agent가 다시 판단하고 있습니다 — 진행은 왼쪽 「의견 다른 항목 다시 판단」 단계에서 볼 수 있습니다.</span></div>
              ) : (
                <div className="dec-f" style={{ marginTop: 6 }}><span>의견이 갈린 {split.length}건만 두 Agent에게 상대 근거와 함께 다시 묻습니다(AI 호출 보통 2번, 답 형식이 틀리면 Agent마다 최대 1번 더. 초안 내용은 그대로).{split.some((item) => item.rejudged) && ' 다시 판단해도 갈린 항목은 「팀장 결정」으로 정할 수 있습니다.'}</span><span className="sp" />
                  <BusyButton small variant="default" busy={rejudge.busy} busyLabel="요청 중…" disabled={busy} onClick={() => { void rejudge.save(); }}>다시 판단</BusyButton></div>
              )}
            </div>
          )}
          {decided.length > 0 && (
            <div className="fhint" data-testid="draft-lead-decided" style={{ margin: '0 0 8px' }}>
              <div><span className="tag">팀장 결정 {decided.length}건</span> 두 Agent가 다시 판단해도 갈려 팀장이 정한 항목입니다. 승인할 때 이 결정을 판단 기록으로 씁니다.</div>
              <ul className="ds-ul" style={{ margin: '4px 0 0' }}>{decided.map((line) => <li key={line}>{line}</li>)}</ul>
            </div>
          )}
          {draft.revised && <RevisedLine draft={draft} revision={b.revision ?? 0} />}
          <div className="dr-tree" role="tree" aria-label="WBS 초안">{tree.rows.map((t) => <div key={t.key} className={t.cls} role="treeitem" aria-selected={false}><span>{t.l}</span>{t.meta && <span className="muted">{t.meta}</span>}</div>)}</div>
          <DraftRevise draft={draft} revision={b.revision ?? 0} jobId={b.jobId} revising={revising} disabled={busy} onDirty={setReviseDirty} onBusy={setReviseBusy} />
          <div className="form" style={{ marginTop: 12 }}>
            <div className="frow"><label className="flabel" htmlFor="re-instr">재분석 지시</label><div className="fctl"><textarea id="re-instr" className="inp" rows={2} placeholder="수정이 필요하면 적고 「재분석 요청」 — 예: 메시지 기능을 별도 Work Package로 분리해줘" value={reInstr} onChange={(e) => { setReInstr(e.target.value); setErr(''); }} /></div></div>
            {err && <div className="banner danger"><div className="banner-b">{err}</div></div>}
            <div className="form-acts"><span className="muted" style={{ marginRight: 'auto' }}>승인하면 이 초안이 WBS가 되고 기준 일정 v1이 만들어집니다. 이후 변경은 Change Proposal로 진행됩니다.</span>
              <BusyButton variant="default" busy={rerun.busy} busyLabel="요청 중…" disabled={busy && !rerun.busy} onClick={askRerun}>재분석 요청</BusyButton>
              <BusyButton busy={approve.busy} busyLabel="승인 · 기준 일정 계산 중…" disabled={busy && !approve.busy} onClick={() => { void approve.save(); }}>초기 WBS 승인</BusyButton>
            </div>
          </div>
        </>
      ) : <p className="muted" style={{ margin: 0 }}>분석이 끝나면 WBS 초안이 여기에 표시됩니다.</p>}
      {approve.conflictModal}{rerun.conflictModal}{rejudge.conflictModal}
    </section>
  );
}

/**
 * 팀장 결정(2026-12-02 owner 결정, 설계 가이드 밖 규칙). 다시 판단해도 갈린 항목에만 보인다.
 * 충족·불충족 중 하나와 사유(필수)를 적어야 저장한다. 저장하면 판단만 바뀐 새 초안 revision이 된다.
 */
function LeadDecide({ revision, item, disabled, onDirty }: { revision: number; item: DisagreementItem; disabled: boolean; onDirty: (id: string, dirty: boolean) => void }) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  const reloadProject = useProjectReload();
  const id = `${item.target}:${item.rule}`;
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState<'met' | 'not_met' | null>(null);
  const [reason, setReason] = useState('');
  const [err, setErr] = useState('');
  const report = useCallback((d: boolean) => { onDirty(id, d); }, [onDirty, id]);
  useReportDirty(open && (result !== null || reason.trim() !== ''), report);
  const refresh = () => { void invalidateTopics(queryClient, ['project']); };
  const save = useSave<ResponseOf<'decideBootstrapJudgement'>, { revision: number; target: string; rule: DisagreementItem['rule']; result: 'met' | 'not_met'; reason: string }>({
    target: '팀장 결정',
    failTitle: '팀장 결정을 저장하지 못했습니다',
    mine: `팀장 결정: ${result === 'met' ? '충족' : '불충족'} — ${reason}`,
    request: () => ({ revision, target: item.target, rule: item.rule, result: result ?? 'met', reason: reason.trim() }),
    run: ({ payload, idempotencyKey }) => client.call('decideBootstrapJudgement', { body: payload, idempotencyKey }),
    onSuccess: () => { setOpen(false); setResult(null); setReason(''); refresh(); },
    successNotice: '팀장 결정을 기록했습니다. 판단만 바뀐 새 초안이 만들어졌습니다.',
    onRejected: refresh,
    onConflictReload: async ({ signal }) => { await reloadProject(signal); },
    onConflictReapply: async ({ signal }) => { await reloadProject(signal); },
  });
  const submit = () => {
    if (!result) { setErr('충족인지 불충족인지 고르세요.'); return; }
    if (!reason.trim()) { setErr('결정 사유를 적으세요. 사유는 판단 기록과 이력에 남습니다.'); return; }
    setErr('');
    void save.save();
  };
  if (!open) return <> <button type="button" className="btn ghost sm" disabled={disabled} onClick={() => { setOpen(true); }}>팀장 결정</button></>;
  return (
    <div className="addbox" data-testid="lead-decide" style={{ marginTop: 4 }}>
      <div className="dec-f"><span className="muted">이 Task가 그 기준을</span>
        <div className="seg" role="group" aria-label="팀장 결정">
          <button type="button" aria-pressed={result === 'met'} onClick={() => { setResult('met'); setErr(''); }}>충족</button>
          <button type="button" aria-pressed={result === 'not_met'} onClick={() => { setResult('not_met'); setErr(''); }}>불충족</button>
        </div></div>
      <label className="muted" htmlFor={`lead-why-${id}`}>결정 사유</label>{' '}
      <input id={`lead-why-${id}`} className="inp" maxLength={300} style={{ width: 'calc(100% - 70px)' }} placeholder="필수 — 예: 계약 변경은 앞 Task에서 이미 분리됨" value={reason}
        onChange={(e) => { setReason(e.target.value); setErr(''); }} />
      {err && <div className="banner danger" style={{ marginTop: 4 }}><div className="banner-b">{err}</div></div>}
      <div className="dec-f"><span className="fhint">{result === 'not_met' ? '불충족으로 정하면 이 초안은 승인할 수 없습니다 — 재분석 지시에 나누는 방법을 적으세요.' : '결정은 판단 기록과 이력에 남고, 이 Task 내용이 바뀌면 무효가 됩니다.'}</span><span className="sp" />
        <button type="button" className="btn ghost sm" disabled={save.busy} onClick={() => { setOpen(false); setResult(null); setReason(''); setErr(''); }}>취소</button>
        <BusyButton small busy={save.busy} busyLabel="저장 중…" disabled={disabled} onClick={submit}>결정</BusyButton>
      </div>
      {save.conflictModal}
    </div>
  );
}

/** 부분 수정으로 만든 초안이면 무엇이 바뀌었는지 한 줄로 보인다. 바뀌지 않은 Task는 앞 초안 그대로다. */
function RevisedLine({ draft, revision }: { draft: Draft; revision: number }) {
  const r = draft.revised;
  if (!r) return null;
  const num = draftNumbers(draft);
  const names = (refs: readonly string[]) => refs.map((ref) => {
    const t = draft.tasks.find((x) => x.ref === ref);
    return t ? `${num.get(ref) ?? ''} 「${t.title}」` : null;
  }).filter(Boolean).join(', ');
  return (
    <div className="fhint" data-testid="draft-revised" style={{ margin: '0 0 8px' }}>
      <span className="tag">부분 수정</span> 이 초안(r{revision})은 r{r.from}에서 고른 Task만 고친 초안입니다. 나머지 Task는 추정·판단까지 그대로입니다.
      <ul className="ds-ul" style={{ margin: '4px 0 0' }}>
        {r.changed.length > 0 && <li>내용이 바뀐 Task {r.changed.length}개 — {names(r.changed)} (추정·분할 판단을 다시 받음)</li>}
        {r.added.length > 0 && <li>새 Task {r.added.length}개 — {names(r.added)} (추정·분할 판단을 새로 받음)</li>}
        {r.relations.length > 0 && <li>선행 관계만 바뀐 Task {r.relations.length}개 — {names(r.relations)} (분할 판단만 다시 받음)</li>}
      </ul>
    </div>
  );
}

/**
 * 「부분 수정」(가이드 밖 owner 결정 2026-12-02). 고칠 Task(기본: 지금 승인을 막는 Task)와 수정 지시를 적어 요청한다.
 * Planning이 고른 Task와 직접 연결된 Task만 고치고, 바뀐 Task만 두 Agent의 추정·분할 판단을 다시 받는다. 결과는 새 초안 revision.
 * 고른 Task·지시는 같은 초안 revision인 동안 남겨 둔다. 실패한 뒤 같은 Task·같은 지시로 다시 요청하면 이미 받은 답을 다시 사지 않기 때문이다.
 */
function DraftRevise({ draft, revision, jobId, revising, disabled, onDirty, onBusy }: {
  draft: Draft; revision: number; jobId: string; revising: boolean; disabled: boolean; onDirty: (dirty: boolean) => void; onBusy: (busy: boolean) => void;
}) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  const reloadProject = useProjectReload();
  const notify = useNotice();
  const num = draftNumbers(draft);
  const blocking = [...new Set(draft.holds.map((h) => h.ref))];
  const [picked, setPicked] = useState<{ revision: number; refs: string[] } | null>(null);
  const [text, setText] = useState<{ revision: number; value: string; sent: boolean } | null>(null);
  const [err, setErr] = useState('');
  const refs = picked?.revision === revision ? picked.refs : blocking;
  const instruction = text?.revision === revision ? text.value : '';
  const sent = text?.revision === revision && text.sent;
  useReportDirty(instruction.trim() !== '' && !sent, onDirty);
  const { restoreOffer } = useSessionDraft<{ refs: string[]; instruction: string }>({
    id: `project:boot:revise:${jobId}:${String(revision)}`, label: '부분 수정 지시', value: instruction.trim() && !sent ? { refs, instruction } : null,
    onRestore: (data) => { setPicked({ revision, refs: data.refs.filter((ref) => num.has(ref)) }); setText({ revision, value: data.instruction, sent: false }); },
  });
  const toggle = (ref: string) => { setErr(''); setPicked({ revision, refs: refs.includes(ref) ? refs.filter((x) => x !== ref) : [...refs, ref] }); };
  const ordered = draft.tasks.map((t) => t.ref).filter((ref) => refs.includes(ref));
  const save = useSave<ResponseOf<'reviseBootstrap'>, { revision: number; targets: string[]; instruction: string }>({
    target: '초안 부분 수정',
    failTitle: '부분 수정을 요청하지 못했습니다',
    mine: `부분 수정 지시: ${instruction}`,
    request: () => ({ revision, targets: ordered, instruction: instruction.trim() }),
    run: ({ payload, idempotencyKey }) => client.call('reviseBootstrap', { body: payload, idempotencyKey }),
    onSuccess: () => { setText({ revision, value: instruction, sent: true }); void invalidateTopics(queryClient, ['project']); },
    successNotice: '고른 Task만 Planning에게 고치게 합니다. 끝나면 바뀐 Task만 다시 추정·판단한 새 초안이 보입니다.',
    onRejected: () => { void invalidateTopics(queryClient, ['project']); },
    onConflictReload: async ({ signal }) => { await reloadProject(signal); },
    onConflictReapply: async ({ signal }) => { await reloadProject(signal); notify('새 초안을 불러왔습니다. 새 초안을 확인한 뒤 다시 진행하세요.'); },
  });
  useEffect(() => { onBusy(save.busy); }, [save.busy, onBusy]);
  useEffect(() => () => { onBusy(false); }, [onBusy]);
  const submit = () => {
    if (!ordered.length) { setErr('고칠 Task를 하나 이상 고르세요.'); return; }
    if (ordered.length > 20) { setErr('한 번에 고칠 Task는 20개까지 고를 수 있습니다.'); return; }
    if (!instruction.trim()) { setErr('무엇을 어떻게 고칠지 수정 지시를 적으세요. 예: /health 응답 계약을 계약 Task에 넣고 서버 골격 Task의 선행으로 두세요.'); return; }
    setErr('');
    void save.save();
  };
  return (
    <div className="addbox" data-testid="draft-revise" style={{ marginTop: 12, marginBottom: 0 }}>
      {restoreOffer}
      <div><b>부분 수정</b> <span className="fhint">고른 Task만 Planning이 고칩니다. 재분석처럼 WBS 전체를 다시 만들지 않으므로, 고르지 않은 Task는 그대로입니다.</span></div>
      {revising ? (
        <div className="bs-live" data-testid="draft-revising" style={{ marginTop: 6 }}><span className="bspin" aria-hidden="true" /><span>Planning이 고른 Task를 고치고 있습니다 — 진행은 왼쪽 「부분 수정」 단계에서 볼 수 있습니다. 끝날 때까지 이 초안은 그대로입니다.</span></div>
      ) : (
        <>
          <div className="fhint" style={{ margin: '6px 0 4px' }}>고칠 Task {ordered.length}개 선택{blocking.length > 0 && ' — 처음에는 지금 승인을 막는 Task가 골라져 있습니다'}. 고른 Task와 바로 앞뒤로 연결된 Task는 범위·인수 조건까지 함께 고칠 수 있고, 필요하면 새 Task가 더해질 수 있습니다.</div>
          <div className="dr-tree" role="group" aria-label="고칠 Task" style={{ maxHeight: 200 }}>
            {draft.tasks.map((t) => (
              <label key={t.ref} className="bs-row" style={{ padding: '2px 0' }}>
                <input type="checkbox" className="chk" checked={refs.includes(t.ref)} disabled={disabled} onChange={() => { toggle(t.ref); }} />
                <span>{num.get(t.ref) ?? ''} {t.title}</span>
                {blocking.includes(t.ref) && <span className="tag">승인을 막음</span>}
              </label>
            ))}
          </div>
          <div className="frow" style={{ marginTop: 8 }}><label className="flabel" htmlFor="revise-instr">수정 지시</label><div className="fctl">
            <textarea id="revise-instr" className="inp" rows={2} maxLength={2000} disabled={disabled} placeholder="예: GET /health 응답 계약을 계약 Task에 넣고, 서버 골격 Task가 그 계약 Task를 기다리게 해줘"
              value={instruction} onChange={(e) => { setErr(''); setText({ revision, value: e.target.value, sent: false }); }} /></div></div>
          {err && <div className="banner danger"><div className="banner-b">{err}</div></div>}
          <div className="dec-f"><span className="fhint" data-testid="draft-revise-cost">AI 호출: 수정 1번 + 바뀐 Task 추정 2번(Agent마다 1번) + 분할 판단 2번 = 보통 5번입니다. 바뀐 Task가 여러 개여도 추정·판단은 한 번에 묻습니다. 답 형식이 틀리면 호출마다 1번 더 요청해 최대 10번입니다. 바뀐 Task가 없으면 추정은 묻지 않습니다.</span><span className="sp" />
            <BusyButton small variant="default" busy={save.busy} busyLabel="요청 중…" disabled={disabled && !save.busy} onClick={submit}>부분 수정 요청</BusyButton></div>
        </>
      )}
      {save.conflictModal}
    </div>
  );
}
