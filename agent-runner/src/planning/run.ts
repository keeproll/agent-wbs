import type { ApiClient } from '../api/client.ts';
import type { ClaimedJob } from '../api/generated/client.ts';
import type { InputDiff } from '../git/inputs.ts';
import { createRedactor, type Redact } from '../security/redact.ts';
import { ANALYSIS_ORDER, type AgentName, type PlanningAgent, type PlanningAgents } from './agents.ts';
import type { PlanningCheckpoint, PlanningCheckpoints } from './checkpoint.ts';
import { PlanningReporter, PlanningStopped } from './reporter.ts';
import { fingerprint } from './binding.ts';
import { usageExhaustedIn, type UsageExhaustedError } from '../cli/usage-limit.ts';

/**
 * 준비 단계가 쓰는 로컬 작업 공간 포트. 실제 구현은 Git 안전 계층(src/git)과 GitHub 어댑터(src/github)를 묶어 연결한다.
 * - fixCommit: GitHub 접근을 확인하고 payload의 커밋이 원격에 있는지 확인한다(check).
 * - checkoutInput: 그 커밋의 `prototype/`만 읽기 전용 사본으로 꺼낸다. 안의 스크립트·설치 명령은 실행하지 않는다(unzip).
 * - prepareWork: 로컬 clone, 없는 `src/`·`contracts/`·`.agentwbs/` 생성 커밋, 기준 커밋 기록(repo). 원격 쓰기가 있는 단계다.
 * - diff: 이전 입력 커밋과 새 커밋의 `prototype/` 차이(diff).
 * 같은 인자로 다시 불러도 결과가 같아야 한다(다시 시도·다른 job에서 반복 호출된다).
 */
export interface PlanningWorkspace {
  fixCommit(commit: string): Promise<{ note: string }>;
  checkoutInput(name: string, commit: string): Promise<{ path: string; note: string }>;
  prepareWork(commit: string): Promise<{ note: string }>;
  diff(previousCommit: string, commit: string): Promise<InputDiff[]>;
}

export interface PlanningContext {
  api: ApiClient;
  epoch: number;
  runnerId: string;
  checkpoints: PlanningCheckpoints;
  workspace: PlanningWorkspace;
  agents: PlanningAgents;
  /** 작성(교차 검토 합의안·초안·CP·분할안·등급)을 맡는 Agent. 기본 Claude(보고서의 결정 참고) */
  author?: AgentName;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
  /** 이미 아는 비밀값(토큰 등). 실패 메모에서 가린다. */
  secrets?: readonly string[];
  maxAttempts?: number;
}

export type PlanningOutcome =
  | { status: 'done'; result: Record<string, unknown> }
  | { status: 'failed'; error: { code: string; message: string } }
  /** 임대 상실·초기화 번호 변경·인증 거부. job 종료 보고도 받아 주지 않으므로 호출자는 finish를 보내지 않는다. */
  | { status: 'lost'; code: PlanningStopped['code']; message: string };

/** Agent 호출이 실패했다. 어느 Agent의 어떤 질문인지 남긴다. */
export class PlanningAgentFailed extends Error {
  override name = 'PlanningAgentFailed';
  readonly agent: AgentName | 'Runner';
  constructor(agent: AgentName | 'Runner', question: string, message: string) { super(`${agent} ${question}: ${message}`); this.agent = agent; }
}

const MAX_NOTE = 300;

export class JobRun<J extends ClaimedJob = ClaimedJob> {
  readonly reporter: PlanningReporter;
  readonly redact: Redact;
  private readonly clock: () => number;
  readonly job: J;
  readonly ctx: PlanningContext;
  readonly checkpoint: PlanningCheckpoint;
  /** 입력 인자 없는 호출의 순번(Agent·질문별). call()의 저장 키에 쓴다. */
  readonly #asked = new Map<string, number>();

  constructor(job: J, ctx: PlanningContext, checkpoint: PlanningCheckpoint) {
    this.job = job;
    this.ctx = ctx;
    this.checkpoint = checkpoint;
    this.clock = ctx.now ?? Date.now;
    this.redact = createRedactor(ctx.secrets ?? []);
    this.reporter = new PlanningReporter({
      api: ctx.api, epoch: ctx.epoch, runnerId: ctx.runnerId, jobId: job.id, fence: job.fence, scope: `${job.id}@${String(job.fence)}`, checkpoint, now: this.clock,
      ...(ctx.sleep && { sleep: ctx.sleep }), ...(ctx.signal && { signal: ctx.signal }), ...(ctx.maxAttempts && { maxAttempts: ctx.maxAttempts }),
    });
  }

  iso(): string { return new Date(this.clock()).toISOString(); }

  /** 보낸 요청 기록의 범위: 이 job의 이번 임대(fence). reporter와 같은 값이다. */
  get sendScope(): string { return `${this.job.id}@${String(this.job.fence)}`; }

  get author(): PlanningAgent { return this.ctx.agents[this.ctx.author ?? 'Claude']; }

  /** 작성자 한 Agent에게 묻는다. */
  async ask<T>(question: string, call: (agent: PlanningAgent) => Promise<T>, input?: unknown): Promise<T> {
    return this.call(this.author, question, call, input);
  }

  /** 두 Agent에게 각각 묻는다(독립 판단). 순서는 원본 분석 순서(Codex → Claude)이고 서로의 답을 넘기지 않는다. */
  async both<T>(question: string, call: (agent: PlanningAgent) => Promise<T>, input?: unknown): Promise<Record<AgentName, T>> {
    const answers = {} as Record<AgentName, T>;
    for (const name of ANALYSIS_ORDER) answers[name] = await this.call(this.ctx.agents[name], question, call, input);
    return answers;
  }

  async call<T>(agent: PlanningAgent, question: string, call: (agent: PlanningAgent) => Promise<T>, input?: unknown): Promise<T> {
    this.ctx.signal?.throwIfAborted();
    // 재시도의 job ID·resumeStep·usageResumeOf만 달라진 경우에도 같은 입력의 성공한 호출은 다시 사지 않는다.
    const payload = { ...this.job.payload, resumeStep: undefined, usageResumeOf: undefined };
    // 입력 인자가 없는 호출(추정·Planning·분할 경로)도 성공한 답을 Agent별로 곧바로 저장한다(Codex 리뷰 PR #50 P1).
    // 왜: 두 번째 Agent가 사용량 소진으로 멈추면, 묶음 저장 전이라 첫 Agent의 성공한 답이 남지 않아 이어 할 때 다시 샀다.
    // 키는 job 내용(payload) + Agent + 질문 + 이 job에서 그 질문을 몇 번째로 했는지다. 앞 답은 저장된 값을 다시 쓰므로 이어 할 때도 순서가 같다.
    // 진행 기록 파일은 job 단위(사용량 재개는 처음 job)라 다른 job의 답과 섞이지 않는다.
    const ordinal = this.#asked.get(`${agent.name}:${question}`) ?? 0;
    this.#asked.set(`${agent.name}:${question}`, ordinal + 1);
    const key = input === undefined
      ? `call:${agent.name}:${question}:#${String(ordinal)}:${fingerprint({ payload })}`
      : `call:${agent.name}:${question}:${fingerprint({ payload, input })}`;
    const guard = (v: unknown): v is { value: T; hash: string } => {
      if (!v || typeof v !== 'object' || !('value' in v) || !('hash' in v)) return false;
      try { return v.hash === fingerprint(v.value); } catch { return false; }
    };
    const saved = key && this.checkpoint.output(key, guard);
    if (saved) return structuredClone(saved.value);
    try {
      const value = await call(agent);
      if (key) await this.checkpoint.saveOutput(key, { value, hash: fingerprint(value) }, guard);
      return value;
    }
    catch (error) {
      if (error instanceof PlanningStopped) throw error;
      // 구독 사용량 소진은 Agent 답의 실패가 아니다. 형식 수정 요청도 하지 않고 그대로 올린다(job은 USAGE_EXHAUSTED로 끝난다).
      if (usageExhaustedIn(error)) throw usageExhaustedIn(error) as UsageExhaustedError;
      throw new PlanningAgentFailed(agent.name, question, error instanceof Error ? error.message : String(error));
    }
  }

  /** 단계 메모·오류 메시지. 비밀값을 가리고 길이를 줄인다. */
  note(text: string): string {
    const clean = this.redact(text).replaceAll(/\s+/g, ' ').trim();
    return clean.length > MAX_NOTE ? `${clean.slice(0, MAX_NOTE - 1)}…` : clean;
  }
}
