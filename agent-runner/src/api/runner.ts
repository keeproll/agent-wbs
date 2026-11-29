import { setTimeout as sleep } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { ApiError, type ApiClient, type ApiRequest, type ApiResponse } from './client.ts';
import { Outbox, authenticationFailed, retryable, retryDelay, type OutboxOptions } from './outbox.ts';
import { State, validEpoch, type Message } from '../state/state.ts';

type Command = ApiResponse<'getCommands'>['body']['commands'][number];
type CommandResult = ApiRequest<'reportCommandResult'>['body'];
export interface RunnerOptions {
  state: State;
  api: ApiClient;
  version: string;
  /** M4-03이 실제 프로세스·파일 정리와 보유 해제 증거를 제공한다. */
  cleanup?: (command: Command) => Promise<CommandResult>;
  /**
   * 정리 결과가 영속 outbox에 기록된 **뒤** 부른다. 「이미 알림」 같은 기록은 여기서 남긴다.
   * 왜: 결과를 저장하기 전에 남기면, 저장 전에 죽었을 때 보내지 않은 경고를 보낸 것으로 착각한다(재리뷰 N5).
   */
  onCleanupQueued?: (command: Command, result: CommandResult) => Promise<void>;
  now?: () => number;
  monotonic?: () => number;
  onRejected?: OutboxOptions['onRejected'];
  warn?: (message: string) => void;
  /** 정리 실패 n회째 뒤 다음 재시도까지 기다릴 ms. 기본 10초부터 두 배씩, 최대 5분. */
  cleanupRetry?: (failures: number) => number;
}

/** 정리 실패 재시도 간격: 10초·20초·40초…최대 5분. */
export const cleanupRetryDelay = (failures: number): number => Math.min(300_000, 10_000 * 2 ** Math.max(0, failures - 1));

/** 실패한 정리 결과에서 사람이 읽을 이유(ok:false 항목, 수동 대조 경고 제외). */
export function cleanupFailureReason(result: CommandResult): string {
  const reasons = result.items.filter((item) => !item.ok && item.name !== 'warn:manual-reconcile').map((item) => `${item.name}: ${item.detail}`);
  return (reasons.length ? reasons.join('; ') : '이유가 보고되지 않음').slice(0, 500);
}

export class Runner {
  readonly outbox: Outbox;
  heartbeatSeconds = 60;
  policy: ApiResponse<'getRunnerPolicy'>['body'] | undefined;
  private readonly state: State;
  private readonly api: ApiClient;
  private readonly version: string;
  private readonly cleanup: RunnerOptions['cleanup'];
  private readonly onCleanupQueued: RunnerOptions['onCleanupQueued'];
  private readonly now: () => number;
  private readonly warn: (message: string) => void;
  private etag: string | undefined;
  private policyEpoch: number | undefined;
  private polling: Promise<void> | undefined;
  private beating: Promise<void> | undefined;
  private started = false;
  private sessionEpoch: number | undefined;
  private synchronized = false;
  private readonly monotonic: () => number;
  private readonly commandDeadlines = new Map<string, { revision: string; at: number }>();
  /**
   * 실패로 보고한 정리 명령의 다음 재시도 시각(단조 시계). 서버는 failed 명령도 계속 내려 주므로(status<>'done'),
   * Runner가 간격을 두지 않으면 5초마다 같은 실패를 되풀이한다(2026-11-29 운영: 5분에 72회).
   * 메모리에만 둔다. Runner 재시작은 곧바로 다시 시도한다(owner가 원인을 고친 뒤 재시작하는 절차).
   */
  private readonly cleanupFailures = new Map<string, { count: number; at: number }>();
  private readonly cleanupRetry: (failures: number) => number;
  private readonly loggedAlerts = new Map<string, number>();

  constructor({ state, api, version, cleanup, onCleanupQueued, now = Date.now, monotonic, onRejected, warn = () => undefined, cleanupRetry = cleanupRetryDelay }: RunnerOptions) {
    this.cleanupRetry = cleanupRetry;
    this.onCleanupQueued = onCleanupQueued;
    this.state = state;
    this.api = api;
    this.version = version;
    this.cleanup = cleanup;
    this.now = now;
    this.warn = warn;
    this.monotonic = monotonic ?? (() => performance.now());
    this.outbox = new Outbox(state, api, { now, ...(monotonic && { monotonic }), onRejected: async (entry) => {
      warn(`${entry.operation}: ${entry.code ?? '보고 거부'} — 거부 기록을 확인하세요.`);
      this.reportRejectionAlerts();
      await onRejected?.(entry);
    } });
    this.reportRejectionAlerts();
  }

  private reportRejectionAlerts(): void {
    for (const alert of this.state.rejectionAlerts) {
      if (this.loggedAlerts.get(alert.code) === alert.revision) continue;
      this.warn(`${alert.level}: ${alert.detail}`);
      this.loggedAlerts.set(alert.code, alert.revision);
    }
  }

  get messages(): Message[] { return this.state.snapshot.inbox; }
  get retainedMessages(): Message[] { return this.state.snapshot.instructions?.map(i => i.message) ?? []; }
  get ready(): boolean { return this.synchronized && this.state.snapshot.pendingEpoch === null; }
  get readinessWarnings(): string[] {
    return [...this.outbox.readinessWarnings, ...(this.ready ? [] : ['초기화 정리가 끝나기를 기다립니다.'])];
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    await this.startSession();
  }

  private async startSession(): Promise<void> {
    const { epoch, pendingEpoch, runnerId } = this.state.snapshot;
    if (!this.started || pendingEpoch !== null || this.sessionEpoch === epoch) return;
    await this.outbox.enqueue('reportSession', { epoch, body: { runnerId, event: 'start', at: new Date(this.now()).toISOString() } });
    this.sessionEpoch = epoch;
  }

  async stop(reason: NonNullable<ApiRequest<'reportSession'>['body']['reason']>): Promise<void> {
    const { epoch, pendingEpoch, runnerId } = this.state.snapshot;
    if (!this.started) return;
    this.started = false;
    if (pendingEpoch === null && this.sessionEpoch === epoch) {
      await this.outbox.enqueue('reportSession', { epoch, body: { runnerId, event: 'stop', reason, at: new Date(this.now()).toISOString() } });
      if (this.synchronized) await this.outbox.flush();
    }
  }

  heartbeat(): Promise<void> {
    this.beating ??= this.beat().finally(() => { this.beating = undefined; });
    return this.beating;
  }

  private async beat(): Promise<void> {
    const { epoch, runnerId } = this.state.snapshot;
    const response = await this.api('heartbeat', { epoch, body: { runnerId, version: this.version, epoch } });
    const header = response.headers.get('x-current-epoch');
    if (header === null || !/^\d+$/.test(header) || !validEpoch(Number(header))) throw new Error('heartbeat 응답에 올바른 초기화 번호가 없습니다.');
    await this.state.observeEpoch(Number(header));
  }

  /**
   * 다른 반복(작업 수신·보고)이 409 EPOCH_MISMATCH를 받았을 때 부른다(contracts §1 epoch 전환).
   * 서버 epoch를 대기 epoch로 기록하고(이전 epoch outbox는 버린다) 곧바로 명령을 조회해 정리로 넘어간다.
   * 이미 같은 대기 epoch면 아무것도 버리지 않는다. 그래서 여러 반복이 동시에 409를 받아도 정리 결과 보고를 잃지 않는다.
   */
  async epochMismatch(currentEpoch: unknown): Promise<void> {
    this.synchronized = false;
    if (validEpoch(currentEpoch)) {
      const { epoch, pendingEpoch } = this.state.snapshot;
      if (currentEpoch > (pendingEpoch ?? epoch)) await this.state.observeEpoch(currentEpoch);
    }
    await this.poll();
  }

  poll(): Promise<void> {
    this.polling ??= this.pollOnce().catch(async (error: unknown) => {
      if (error instanceof ApiError && error.error?.code === 'EPOCH_MISMATCH') {
        await this.state.resetAfterMismatch(error.error.details?.currentEpoch);
        return;
      }
      throw error;
    }).finally(() => { this.polling = undefined; });
    return this.polling;
  }

  private async pollOnce(): Promise<void> {
    await this.state.maintainRejections();
    this.reportRejectionAlerts();
    const response = await this.api('getCommands', { epoch: this.state.snapshot.epoch });
    await this.state.observeEpoch(response.body.currentEpoch);
    const activeCommands = new Set(response.body.commands.map((c) => JSON.stringify([c.epoch, c.id])));
    for (const key of this.commandDeadlines.keys()) if (!activeCommands.has(key)) this.commandDeadlines.delete(key);
    for (const key of this.cleanupFailures.keys()) if (!activeCommands.has(key)) this.cleanupFailures.delete(key);
    await this.state.syncCommands(response.body.commands);
    this.reportRejectionAlerts();
    if (response.body.commands.length > 0) {
      this.synchronized = false;
      for (const command of response.body.commands) {
        if (command.kind !== 'reset-cleanup' || !validEpoch(command.epoch)) throw new Error('알 수 없는 정리 명령입니다.');
        // 같은 epoch 명령도 새 작업보다 먼저 끝내야 한다.
        if (this.state.snapshot.pendingEpoch === null) {
          await this.state.update((draft) => { draft.pendingEpoch = draft.epoch; });
        }
        const queued = this.state.snapshot.outbox.find((e) => e.operation === 'reportCommandResult' && e.request.params?.id === command.id);
        if (queued) continue;
        const retry = this.state.commandDelay(command.epoch, command.id, this.now());
        const key = JSON.stringify([command.epoch, command.id]);
        let deadline = this.commandDeadlines.get(key);
        if (!deadline || deadline.revision !== retry.revision) {
          deadline = { revision: retry.revision, at: this.monotonic() + retry.delay };
          this.commandDeadlines.set(key, deadline);
        }
        if (deadline.at > this.monotonic()) continue;
        const failure = this.cleanupFailures.get(key);
        if (failure && failure.at > this.monotonic()) continue;
        if (!this.cleanup) { this.warn('정리 구현이 연결되지 않아 새 작업을 보류합니다.'); return; }
        const result = await this.cleanup(command);
        await this.outbox.enqueue('reportCommandResult', { epoch: command.epoch, params: { id: command.id }, body: result });
        await this.onCleanupQueued?.(command, result);
        if (result.status === 'failed') {
          const count = (failure?.count ?? 0) + 1, wait = this.cleanupRetry(count);
          this.cleanupFailures.set(key, { count, at: this.monotonic() + wait });
          this.warn(`초기화 정리 실패(초기화 번호 ${String(command.epoch)}→${String(response.body.currentEpoch)}, 이 실행에서 ${String(count)}회째, ${String(Math.round(wait / 1000))}초 뒤 다시 시도): ${cleanupFailureReason(result)}`);
        } else this.cleanupFailures.delete(key);
      }
      await this.outbox.flush(true);
      return;
    }
    // 빈 명령 목록은 서버가 정리 결과를 확정했다는 확인이다.
    await this.state.update((draft) => {
      if (draft.pendingEpoch === null) return;
      if (draft.pendingEpoch !== response.body.currentEpoch) return;
      draft.epoch = draft.pendingEpoch;
      draft.pendingEpoch = null;
      draft.cursor = null;
      draft.inbox = [];
      draft.instructions = [];
    });
    if (this.state.snapshot.pendingEpoch !== null) return;
    this.synchronized = true;
    await this.startSession();
    const epoch = this.state.snapshot.epoch;
    if (this.policyEpoch !== epoch) this.etag = undefined;
    const policy = await this.api('getRunnerPolicy', { epoch, ...(this.etag && { ifNoneMatch: this.etag }) });
    if (policy.status === 200) {
      if (!Number.isFinite(policy.body.heartbeatSeconds) || policy.body.heartbeatSeconds <= 0) throw new Error('heartbeat 주기가 올바르지 않습니다.');
      this.policy = policy.body;
      this.heartbeatSeconds = policy.body.heartbeatSeconds;
      this.etag = policy.headers.get('etag') ?? undefined;
      this.policyEpoch = epoch;
    }
    if (this.state.snapshot.epoch !== epoch || this.state.snapshot.pendingEpoch !== null) return;
    const { cursor } = this.state.snapshot;
    const messages = await this.api('pollMessages', { epoch, query: cursor === null ? {} : { cursor } });
    await this.state.update((draft) => {
      if (draft.epoch !== epoch || draft.pendingEpoch !== null) return;
      for (const message of messages.body.messages) {
        if (!draft.inbox.some((m) => m.id === message.id)) draft.inbox.push(message);
      }
      // null은 다음 페이지가 없다는 뜻이다. 마지막 커서를 잊으면 첫 페이지로 되돌아간다.
      if (messages.body.nextCursor !== null) draft.cursor = messages.body.nextCursor;
    });
    await this.outbox.flush();
  }

  /** 실행 계층이 실제로 지시문을 전달한 뒤 호출한다. 수신만으로는 ack하지 않는다. */
  async ackMessage(messageId: string, attemptId?: string): Promise<void> {
    const { inbox, instructions = [], epoch } = this.state.snapshot;
    const message = inbox.find(m => m.id === messageId) ?? instructions.find(i => i.message.id === messageId)?.message;
    if (!message) throw new Error('수신함에 없는 메시지입니다.');
    if (attemptId) await this.state.update(draft => {
      if (draft.epoch !== epoch || draft.pendingEpoch !== null) throw new Error('초기화된 프로젝트의 지시는 보관하지 않습니다.');
      const responded = (draft.instructions ?? []).some(i => i.message.id === messageId && i.responded);
      draft.instructions = [...(draft.instructions ?? []).filter(i => i.message.id !== messageId), { message, attemptId, ...(responded && { responded: true as const }) }];
    });
    await this.outbox.enqueue('ackMessage', { epoch, params: { messageId } });
  }

  /** 이 지시에 업무 응답을 이미 보냈는가. 실패한 시도의 지시는 다음 시도에도 전달하지만 응답은 다시 보내지 않는다(M5-05 P3-3). */
  responded(messageId: string): boolean {
    return (this.state.snapshot.instructions ?? []).some(i => i.message.id === messageId && i.responded);
  }

  /** 업무 응답을 보낸(outbox에 넣은) 뒤 호출한다. */
  async markResponded(messageId: string): Promise<void> {
    await this.state.update(draft => {
      draft.instructions = (draft.instructions ?? []).map(i => i.message.id === messageId ? { ...i, responded: true as const } : i);
    });
  }

  async completeMessages(attemptId: string): Promise<void> {
    await this.state.update(draft => { draft.instructions = (draft.instructions ?? []).filter(i => i.attemptId !== attemptId); });
  }

  /** heartbeat는 보고 재전송·정리·메시지 조회에 가로막히지 않는 별도 반복으로 보낸다. */
  async run(signal: AbortSignal): Promise<void> {
    await this.start();
    const controller = new AbortController();
    const stop = () => controller.abort();
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    const loop = async (work: () => Promise<void>, interval: () => number) => {
      let failures = 0;
      while (!controller.signal.aborted) {
        let delay = interval();
        try { await work(); failures = 0; }
        catch (error) {
          if (authenticationFailed(error)) throw error;
          this.warn(error instanceof ApiError ? error.message : 'Runner 통신 또는 정리를 완료하지 못했습니다.');
          delay = retryable(error) ? retryDelay(failures++, error, this.now(), Math.random()) : 60_000;
        }
        try { await sleep(delay, undefined, { signal: controller.signal }); }
        catch { if (!controller.signal.aborted) throw new Error('대기 중 오류가 발생했습니다.'); }
      }
    };
    const loops = [loop(() => this.heartbeat(), () => this.heartbeatSeconds * 1000), loop(() => this.poll(), () => 5000)];
    try { await Promise.all(loops); }
    finally {
      stop();
      await Promise.allSettled(loops);
      signal.removeEventListener('abort', stop);
    }
  }
}
