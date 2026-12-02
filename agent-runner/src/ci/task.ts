import { randomUUID } from 'node:crypto';
import type { GitRepository, RejectedPath, TaskReviewChange } from '../git/repository.ts';
import type { CommandResult } from '../readiness/command.ts';
import type { HeavySemaphore } from '../resources/heavy.ts';
import { createRedactor, type Redact } from '../security/redact.ts';
import { TestCollectionError } from './collect-tests.ts';
import { parsePipeline, PIPELINE_PATH, stepList, TASK_STEPS, undefinedMessage, undefinedSteps, unreadableMessage, type Pipeline } from './pipeline.ts';

export interface TaskCheckStep {
  name: string;
  status: 'pass' | 'fail' | 'skip';
  durationMs: number;
  attempts: CommandResult[];
}
export interface TaskCheckResult {
  stage: 'task';
  status: 'pass' | 'fail';
  baseSha: string;
  headSha: string;
  pipelineSha: string;
  steps: TaskCheckStep[];
  failStep: string | null;
  failScope?: 'baseline' | 'task';
  /**
   * 사람이 읽는 설명(실행 기록의 메모). 검사 정의가 기본 틀이라 실행하지 못했거나, 「빌드·검사 정의」 Task가 새 정의로 실행했을 때 남긴다.
   */
  note?: string;
  /** 「빌드·검사 정의」 Task의 새 정의가 쓸 수 없는 상태(해석 실패·명령 미정)다. Task 탓 실패라 Agent가 같은 흐름에서 고친다. */
  definitionProblem?: string;
  /** 수집기의 형식·목록 오류다. 실행 환경 예외와 구분해 Task 재작업으로 보고한다. */
  testCollectionProblem?: string;
  rejectedPaths: RejectedPath[];
  flakyCandidates: string[];
  testReview: {
    required: boolean; baseSha: string; headSha: string; changes: TaskReviewChange[];
    collection: { baselineSha: string; before: string[]; after: string[]; removed: string[]; added: string[] };
  };
}
export interface TaskCheckOptions {
  repo: GitRepository;
  worktreeId: string;
  branch: string;
  heavy: HeavySemaphore;
  /** Q-08 확정 전에는 fake만 전달한다. 프로세스 등록·중단·자손 종료 확인 뒤 반환해야 한다. */
  execute: (argv: readonly string[], cwd: string, signal?: AbortSignal) => Promise<CommandResult>;
  /** main의 테스트 명령에 해당하는 실제 수집 결과다. cwd 상대 경로와 테스트 이름으로 안정적인 식별자를 만든다. */
  collectTests: (argv: readonly string[], cwd: string, signal?: AbortSignal) => Promise<readonly string[]>;
  /** ②가 고정한 main A의 정의다. 생략하면 ①이 직접 main을 고정한다. */
  basis?: Awaited<ReturnType<GitRepository['mainPipeline']>>;
  /**
   * 「빌드·검사 정의」 Task인가(서버가 attempt·integrate·ci_retry payload의 pipelineTask로 알린다).
   * 참이면 `.agentwbs/pipeline.yaml` 변경을 허용하고, main 정의 대신 검사할 커밋(head)의 새 정의로 실행한다.
   * 왜: main 정의가 기본 틀이면 실행할 명령이 없다. 새 정의로 실제로 실행해 통과를 보이고, 그 정의를 팀장이 승인해야 병합된다(G 4.13).
   */
  pipelineTask?: boolean;
  redact?: Redact;
  signal?: AbortSignal;
}

interface Snapshot { id: string; path: string; sha: string }
const message = (error: unknown) => error instanceof Error ? error.message : '검사를 실행하지 못했습니다.';

/** 마지막 실패 시도의 stderr만 비밀값을 가린 뒤 끝 4000자까지 보고한다. */
export function taskFailureExcerpt(result: Pick<TaskCheckResult, 'steps' | 'failStep'>): string {
  const stderr = result.steps.find(step => step.name === result.failStep)?.attempts.at(-1)?.stderr ?? '';
  return createRedactor()(stderr).slice(-4000);
}

/** M7-06이 부를 ① 경로다. pass는 기계 검사 결과이며 QA의 명시적 확인을 대신하지 않는다. */
export async function runTaskCheck({ repo, worktreeId, branch, heavy, execute, collectTests, basis, pipelineTask = false, redact = createRedactor(), signal }: TaskCheckOptions): Promise<TaskCheckResult> {
  const { baseSha, pipelineSha, source } = basis ?? await repo.mainPipeline({ tolerant: true });
  // main 정의를 읽지 못하면(없음·일반 파일 아님·형식 오류) 예외로 멈추지 않는다. 기본 틀과 같은 길로 보낸다(Codex 리뷰 2):
  // 일반 Task는 사람이 읽는 기준 실패, 「빌드·검사 정의」 Task는 자기 새 정의로 실행해 정의를 고친다.
  const main = ((): Pipeline | null => { try { return parsePipeline(source); } catch { return null; } })();
  // 실행할 정의. 「빌드·검사 정의」 Task는 아래에서 head의 새 정의로 바꾼다. 단계 이름(task 단계)은 형식상 늘 같다(TASK_STEPS).
  let pipeline: Pipeline | null = main;
  // main 정의의 task 단계가 모두 정해졌는가. 아니면 기준(main) 설치·시험 수집을 할 수 없다.
  const mainUndefined = main ? undefinedSteps(main, ['task']) : [];
  const mainUsable = main !== null && mainUndefined.length === 0;
  const headSha = await repo.importWorktree(worktreeId, branch);
  const baselineSha = await repo.taskBase(baseSha, headSha);
  const changes = await repo.taskReviewChanges(baseSha, headSha);
  // Runner가 붙이는 단계에는 `runner:` 접두어를 붙인다(M7-03 결정 9). 정의 단계 이름(영소문자·숫자·-)에는 `:`이 없어 겹치지 않는다.
  const stages = ['runner:worktree', 'runner:protected-paths', 'runner:baseline-install', 'runner:test-collection-before', 'install', 'runner:test-collection-after',
    ...TASK_STEPS.slice(1)];
  const result: TaskCheckResult = {
    stage: 'task', status: 'fail', baseSha, headSha, pipelineSha,
    steps: stages.map((name) => ({ name, status: 'skip', durationMs: 0, attempts: [] })),
    failStep: null, rejectedPaths: [], flakyCandidates: [],
    testReview: { required: changes.length > 0, baseSha, headSha, changes,
      collection: { baselineSha, before: [], after: [], removed: [], added: [] } },
  };
  const step = (name: string): TaskCheckStep => {
    const found = result.steps.find((value) => value.name === name);
    if (!found) throw new Error('필수 검사 단계가 없습니다.');
    return found;
  };
  const fail = (name: string, error: unknown) => {
    const failed = step(name);
    failed.status = 'fail';
    failed.attempts.push(redact({ code: null, stdout: '', stderr: message(error) }));
    result.failStep = name;
    result.failScope = ['runner:baseline-install', 'runner:test-collection-before'].includes(name) ? 'baseline' : 'task';
    return redact(result);
  };
  try { await repo.taskCheckPath(worktreeId, headSha); step('runner:worktree').status = 'pass'; }
  catch (error) { return fail('runner:worktree', error); }
  const guardStarted = performance.now();
  result.rejectedPaths = await repo.checkTask(baseSha, headSha, pipelineTask ? [PIPELINE_PATH] : []);
  step('runner:protected-paths').durationMs = Math.max(0, Math.round(performance.now() - guardStarted));
  step('runner:protected-paths').status = result.rejectedPaths.length ? 'fail' : 'pass';
  if (result.rejectedPaths.length) { result.failStep = 'runner:protected-paths'; result.failScope = 'task'; return redact(result); }

  if (!pipelineTask && !main) {
    result.note = unreadableMessage(source);
    return fail('runner:baseline-install', new Error(result.note));
  }
  if (!pipelineTask && mainUndefined.length) {
    // main 정의가 기본 틀이다. 실행할 명령이 없으므로 「항상 성공」이 아니라 정해진 실패로 끝낸다.
    // 기준(main) 쪽 문제라 Task 탓이 아니다(baseline). WBS에서 「빌드·검사 정의」 Task가 다른 Task의 선행이라 보통 여기 오지 않는다.
    result.note = undefinedMessage(mainUndefined);
    return fail('runner:baseline-install', new Error(result.note));
  }
  if (pipelineTask) {
    // 새 정의는 검사할 커밋(head)의 Git 객체에서 읽는다. Agent 작업 폴더의 파일은 보지 않는다.
    const problem = (text: string) => {
      result.definitionProblem = text;
      result.note = text;
      return fail('install', new Error(text));
    };
    let next;
    try { next = await repo.definitionAt(headSha); }
    catch { return problem(`새 검사 정의 파일(${PIPELINE_PATH})이 일반 파일로 있어야 합니다.`); }
    result.pipelineSha = next.pipelineSha;
    try { pipeline = parsePipeline(next.source); }
    catch (error) { return problem(`새 검사 정의(${PIPELINE_PATH})의 형식이 올바르지 않습니다. ${message(error)}`); }
    const remaining = undefinedSteps(pipeline);
    if (remaining.length) return problem(`새 검사 정의에 아직 명령이 정해지지 않은 단계가 있습니다 — ${stepList(remaining)}`);
    const replaced = await repo.definitionFolderDeletes(baseSha, headSha);
    result.note = `「빌드·검사 정의」 Task — 새 검사 정의(${PIPELINE_PATH})로 실행했습니다. 이 정의는 팀장 승인을 받아야 병합됩니다.` +
      (replaced.length ? ` main에서 폴더였던 ${PIPELINE_PATH}(안의 파일 ${String(replaced.length)}개 삭제)을 정의 파일로 바꿨습니다.` : '') +
      (!main ? ' main 정의를 읽지 못해 기준(main) 설치·시험 수집은 건너뜁니다.'
        : mainUndefined.length ? ' main 정의가 기본 틀이라 기준(main) 설치·시험 수집은 건너뜁니다.' : '');
  }
  if (!pipeline) throw new Error('실행할 검사 정의가 없습니다.');
  const active: Pipeline = pipeline;

  const release = await heavy.acquire(`ci-task:${worktreeId}`, signal);
  const checkouts: string[] = [];
  const checkout = async (commit: string): Promise<Snapshot> => {
    const id = `ci-${randomUUID()}`;
    const path = await repo.createTaskCheckWorktree(id, commit);
    checkouts.push(id);
    return { id, path, sha: commit };
  };
  const command = async (name: string, argv: readonly string[], snapshot: Snapshot): Promise<boolean> => {
    const current = step(name);
    const started = performance.now();
    const tries = ['unit', 'contract'].includes(name) ? 2 : 1;
    for (let attempt = 0; attempt < tries; attempt++) {
      let output: CommandResult = { code: null, stdout: '', stderr: '' };
      try {
        signal?.throwIfAborted();
        await repo.taskCheckPath(snapshot.id, snapshot.sha);
        output = await execute(argv, snapshot.path, signal);
        signal?.throwIfAborted();
        await repo.taskCheckPath(snapshot.id, snapshot.sha);
      } catch (error) {
        output = { ...output, code: null, stderr: [output.stderr, message(error)].filter(Boolean).join('\n') };
      }
      current.attempts.push(redact(output));
      current.status = output.code === 0 ? 'pass' : 'fail';
      if (output.code === 0) {
        if (attempt > 0) result.flakyCandidates.push(name);
        break;
      }
      if (output.code === null) break;
    }
    current.durationMs = Math.max(0, Math.round(performance.now() - started));
    if (current.status === 'fail') {
      result.failStep = name;
      result.failScope = name === 'runner:baseline-install' ? 'baseline' : 'task';
    }
    return current.status === 'pass';
  };
  const collect = async (phase: 'before' | 'after', snapshot: Snapshot, definition: Pipeline = active): Promise<boolean> => {
    const current = step(`runner:test-collection-${phase}`);
    const started = performance.now();
    const identifiers: string[] = [];
    try {
      for (const test of definition.stages.task.filter((value) => ['unit', 'contract'].includes(value.name))) {
        signal?.throwIfAborted();
        await repo.taskCheckPath(snapshot.id, snapshot.sha);
        const collected = await collectTests(test.argv, snapshot.path, signal);
        signal?.throwIfAborted();
        await repo.taskCheckPath(snapshot.id, snapshot.sha);
        if (!Array.isArray(collected) || collected.some((value: unknown) => typeof value !== 'string' || value.trim() === '') ||
          new Set(collected).size !== collected.length) throw new Error('테스트 수집 식별자가 올바르지 않습니다.');
        identifiers.push(...collected.map((value) => `${test.name}:${value}`));
      }
      result.testReview.collection[phase] = identifiers;
      current.status = 'pass';
      current.attempts.push({ code: 0, stdout: JSON.stringify(identifiers), stderr: '' });
      return true;
    } catch (error) {
      if (error instanceof TestCollectionError && phase === 'after') {
        result.testCollectionProblem = message(error);
        if (pipelineTask) result.definitionProblem = message(error);
      }
      fail(current.name, error);
      return false;
    }
    finally { current.durationMs = Math.max(0, Math.round(performance.now() - started)); }
  };
  let preparing = 'runner:baseline-install';
  try {
    const install = active.stages.task[0];
    if (!install) throw new Error('설치 단계가 없습니다.');
    // 기준(main) 설치·시험 수집은 main 정의로 한다. 왜: 「빌드·검사 정의」 Task가 정의를 바꿔도 기존 시험의 삭제·약화는 옛 정의 기준으로 잡는다.
    // main이 기본 틀이면 기준에서 실행할 명령도, 그 전에 있던 시험도 없다. 두 단계를 건너뛰고(skip) 수집 전 목록은 비운다.
    let baseline: Snapshot | undefined;
    if (mainUsable && main) {
      const mainInstall = main.stages.task[0];
      if (!mainInstall) throw new Error('설치 단계가 없습니다.');
      baseline = await checkout(baselineSha);
      if (!await command('runner:baseline-install', mainInstall.argv, baseline) || !await collect('before', baseline, main)) return redact(result);
    }
    preparing = 'install';
    const target = baseline && baselineSha === headSha && active === main ? baseline : await checkout(headSha);
    if (target !== baseline && !await command('install', install.argv, target)) return redact(result);
    if (!await collect('after', target)) return redact(result);
    const collection = result.testReview.collection;
    const before = new Set(collection.before);
    const after = new Set(collection.after);
    collection.removed = collection.before.filter((value) => !after.has(value));
    collection.added = collection.after.filter((value) => !before.has(value));
    result.testReview.required ||= collection.removed.length > 0;
    for (const next of active.stages.task.slice(1)) {
      if (!await command(next.name, next.argv, target)) return redact(result);
    }
    result.status = 'pass';
    return redact(result);
  } catch (error) { return fail(preparing, error); }
  finally {
    try { for (const id of checkouts) await repo.removeWorktree(id); }
    finally { release(); }
  }
}
