import { isObject, num, str, type CliEvent, type Json, type TaskOp, taskEvent } from './events.ts';

/** 서버 Timestamp의 끝(10000-01-01T00:00:00Z, 이 시각은 포함하지 않음) */
const MAX_TIMESTAMP_MS = Date.UTC(10000, 0, 1);
/** 하위 Agent를 띄우는 도구 이름. 예전 이름 `Task`도 받는다. */
const AGENT_TOOLS = new Set(['Agent', 'Task']);
/** 알고 있지만 관측 이벤트로 옮길 것이 없는 system subtype */
const QUIET_SYSTEM = new Set(['task_progress', 'compact_boundary', 'informational', 'api_retry', 'status']);
const KNOWN_BLOCKS = new Set(['text', 'thinking', 'redacted_thinking', 'tool_use', 'tool_result', 'image', 'server_tool_use', 'web_search_tool_result']);

/**
 * Claude Code `-p --output-format stream-json --verbose` 해석기. **상태가 없다** — 한 줄을 이벤트로 옮기기만 한다.
 * run·Agent 연결은 `reduce.ts`가 한다. 형식 출처: 공식 Agent SDK 메시지 형식(SDKMessage). 실제 기록으로 검증한 형식이 아니다 — 관측 등급 「미검증」.
 * 이 줄 하나만 보고도 알 수 있는 형식 결함(id 없는 Agent 호출, task_id·task_type 없는 task 메시지)은 여기서 `subagent_unlinked`로 낸다.
 */
export function createClaudeParser(): (event: Json) => CliEvent[] {
  const unlinked = (out: CliEvent[], reason: string) => out.push({ type: 'subagent_unlinked', reason });

  const blocks = (e: Json, out: CliEvent[], kind: 'assistant' | 'user') => {
    const message = isObject(e.message) ? e.message : {};
    const content = Array.isArray(message.content) ? message.content : [];
    // null = 주 Agent, 문자열 = 하위 Agent. 필드가 없으면 어느 쪽인지 모른다 — 주 Agent로 채우지 않는다(재리뷰 5).
    const parent = e.parent_tool_use_id === null ? null : str(e.parent_tool_use_id);
    content.forEach((b: unknown, i) => {
      if (!isObject(b) || !KNOWN_BLOCKS.has(str(b.type) ?? '')) {
        out.push({ type: 'unknown', raw: isObject(b) ? b : { value: b }, path: `message.content[${String(i)}]` });
        return;
      }
      if (b.type === 'text' && kind === 'assistant' && typeof b.text === 'string') {
        if (parent === null) out.push({ type: 'message', text: b.text });
        else if (parent === undefined) out.push({ type: 'unknown', raw: b, path: `message.content[${String(i)}](parent_tool_use_id 없음)` });
      }
      if (b.type === 'tool_use' && AGENT_TOOLS.has(str(b.name) ?? '')) {
        const id = str(b.id);
        // 부른 하위 Agent 이름(실제 사용 보고 재료). 비었거나 없으면 모른다 — 기본 이름(general-purpose)으로 채우지 않는다.
        const agentType = isObject(b.input) ? str(b.input.subagent_type) : undefined;
        if (id === undefined || id === '') unlinked(out, 'Agent 도구 호출에 id 없음');
        else out.push({ type: 'agent_call', id, ...(parent !== undefined && { parentId: parent }), ...(agentType && { agentType }) });
      }
      const toolUseId = b.type === 'tool_result' ? str(b.tool_use_id) : undefined;
      if (toolUseId) out.push({ type: 'tool_result', toolUseId });
    });
  };

  const task = (e: Json, out: CliEvent[], op: TaskOp) => {
    const taskId = str(e.task_id);
    if (taskId === undefined || taskId === '') return void unlinked(out, `task 메시지(${op})에 task_id 없음`);
    if (op === 'started') {
      const taskType = str(e.task_type);
      // 하위 Agent인지 알 수 없다. 추측하지 않는다(리뷰 3 A).
      if (taskType === undefined) return void unlinked(out, 'task_started에 task_type 없음');
      out.push(taskEvent({ type: 'task', op, taskId, taskType, toolUseId: str(e.tool_use_id), runId: str(e.run_id), background: typeof e.is_backgrounded === 'boolean' ? e.is_backgrounded : undefined }));
      return;
    }
    if (op === 'updated') {
      const patch = isObject(e.patch) ? e.patch : {};
      const background = typeof patch.is_backgrounded === 'boolean' ? patch.is_backgrounded : undefined;
      out.push(taskEvent({ type: 'task', op, taskId, runId: str(e.run_id), background, status: str(patch.status) }));
      return;
    }
    out.push(taskEvent({ type: 'task', op, taskId, toolUseId: str(e.tool_use_id), runId: str(e.run_id), status: str(e.status) ?? '' }));
  };

  const system = (e: Json, out: CliEvent[]) => {
    const subtype = str(e.subtype);
    if (subtype === 'init') {
      const sessionId = str(e.session_id);
      if (sessionId === undefined) return out.push({ type: 'unknown', raw: e });
      const model = str(e.model);
      return out.push(model === undefined ? { type: 'session', sessionId } : { type: 'session', sessionId, model });
    }
    if (subtype === 'task_started') return task(e, out, 'started');
    if (subtype === 'task_updated') return task(e, out, 'updated');
    if (subtype === 'task_notification') return task(e, out, 'notification');
    if (QUIET_SYSTEM.has(subtype ?? '')) return 0;
    return out.push({ type: 'unknown', raw: e });
  };

  /**
   * 남은 사용량(G §6.2 「Agent 자체 조회 → Runner 보고」). 실제 기록(Claude Code 2.1.332)의 모양:
   * `{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","resetsAt":1796558400,"unifiedWindows":{"seven_day":{"utilization":0.02,"resetsAt":1796558400,"status":"allowed"}}}}`
   * - `utilization`은 0~1의 사용 비율이다. 남은 사용량 = (1 − 사용 비율) × 100.
   * - 창(5시간·7일 등)이 여럿이면 가장 많이 쓴 창(가장 낮은 남은 %)을 쓴다. 왜: 어느 창이든 다 쓰면 실행할 수 없다.
   * - 그 %인 창이 여럿이면 그중 가장 늦은 리셋 시각을 쓴다. 하나라도 리셋을 모르면 리셋은 모름이다. 창 순서와 무관하다.
   * - 한도에 걸린 창(`status: rejected`)은 0%다.
   * - 알 수 없으면 사용량 이벤트를 내지 않는다(모름). 원문은 unknown으로 보존한다. 리셋 시각은 가장 낮은 %인 창들의 값만 쓴다.
   */
  const rateLimit = (e: Json, out: CliEvent[]) => {
    const info = isObject(e.rate_limit_info) ? e.rate_limit_info : null;
    if (!info) return out.push({ type: 'unknown', raw: e });
    // 서버 Timestamp가 받는 범위(1970~9999년)의 시각만 쓴다. 범위 밖이면 리셋 시각만 뺀다(모름).
    // 왜: 날짜로 나타낼 수 없는 큰 값(예: 1e13초)은 toISOString에서 RangeError가 나 실행 전체가 실패했다(Codex 교차 리뷰 2).
    //   9999년 뒤 값은 서버가 400으로 거부해 보고가 매분 재시도만 된다.
    const seconds = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 && v * 1000 < MAX_TIMESTAMP_MS ? new Date(v * 1000).toISOString() : undefined);
    let best: { remainPct: number; resetAt: string | undefined; unknownReset: boolean } | undefined;
    const windows = isObject(info.unifiedWindows) ? Object.values(info.unifiedWindows) : [];
    for (const w of windows) {
      if (!isObject(w)) continue;
      const u = w.utilization;
      const remainPct = w.status === 'rejected' ? 0
        : typeof u === 'number' && Number.isFinite(u) && u >= 0 && u <= 1 ? Math.round((1 - u) * 1e6) / 1e4 : undefined;
      if (remainPct === undefined) continue;
      const resetAt = seconds(w.resetsAt);
      if (!best || remainPct < best.remainPct) best = { remainPct, resetAt, unknownReset: resetAt === undefined };
      else if (remainPct === best.remainPct) {
        // 같은 비율의 창이 또 있으면 가장 늦은 리셋까지 그 비율이 유지된다. 하나라도 리셋을 모르면 합친 값도 모른다.
        // 왜: 먼저 나온 창의 리셋만 남기면 그 시각이 지난 뒤 서버가 보고를 만료로 보고, 아직 0%인 다른 창이 있어도 실행을 받았다(Codex 재리뷰).
        if (resetAt === undefined) best.unknownReset = true;
        else if (best.resetAt === undefined || resetAt > best.resetAt) best.resetAt = resetAt;
      }
    }
    if (best?.unknownReset) best.resetAt = undefined;
    if (!best && info.status === 'rejected') best = { remainPct: 0, resetAt: seconds(info.resetsAt), unknownReset: false };
    // 남은 사용량을 끌어낼 수 없는 모양(예: 사용률 없는 옛 형식)은 지금까지처럼 원문을 unknown으로 보존한다.
    if (!best) return out.push({ type: 'unknown', raw: e });
    return out.push(best.resetAt === undefined ? { type: 'rate_limit', remainPct: best.remainPct } : { type: 'rate_limit', remainPct: best.remainPct, resetAt: best.resetAt });
  };

  const result = (e: Json, out: CliEvent[]) => {
    const usage = isObject(e.usage) ? e.usage : null;
    if (usage) out.push({ type: 'usage', inputTokens: num(usage.input_tokens), cachedInputTokens: num(usage.cache_read_input_tokens), outputTokens: num(usage.output_tokens) });
    const subtype = str(e.subtype) ?? 'unknown';
    const ok = subtype === 'success' && e.is_error === false;
    const errors = Array.isArray(e.errors) ? e.errors.filter((x): x is string => typeof x === 'string') : [];
    const text = str(e.result) ?? (errors.length ? errors.join('\n') : undefined);
    // subtype이 success인데 is_error면 API 오류 등으로 끝난 것이다. 원인은 terminal_reason에 있다.
    const reason = subtype === 'success' && !ok ? (str(e.terminal_reason) ?? 'error') : subtype;
    out.push(text === undefined ? { type: 'result', ok, reason } : { type: 'result', ok, reason, text });
  };

  return (e) => {
    const out: CliEvent[] = [];
    switch (e.type) {
      case 'rate_limit_event': rateLimit(e, out); break;
      case 'system': system(e, out); break;
      case 'assistant': blocks(e, out, 'assistant'); break;
      case 'user': blocks(e, out, 'user'); break;
      case 'result': result(e, out); break;
      default: out.push({ type: 'unknown', raw: e });
    }
    return out;
  };
}
