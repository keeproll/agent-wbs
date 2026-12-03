import type { Pool } from '@awbs/db';
import { AGENTS, type Agent } from '@awbs/shared';
import { ApiError } from '../changes/http.ts';
import { pendingDisallowed, rejudgeCalls, rejudgeDisallowed, rejudgeTaskCount, replaceDisallowedModel, type ReplaceModelResult } from '../policy/service.ts';
import { floorNames } from '../policy/floor-check.ts';
import { inEpoch } from './transaction.ts';
import { JobsError } from './jobs.ts';

/**
 * Task 실행 등급 관리 명령: `task-grades replace-model` — 허용 해제 모델의 1회 일괄 대체(owner 결정 2026-12-03, reverify-stuck).
 * api 컨테이너 `awbs-entrypoint auth task-grades …` → 이 모듈. (`grades`는 CLI 관측 등급 명령이라 이름을 나눈다.)
 *
 * 순서가 중요하다: 새 서버는 기동하자마자 허용 밖 등급을 Planning 재판단(유료)에 맡긴다(startup-rejudge.ts).
 * 그래서 이 명령은 새 서버를 띄우기 전에, 새 이미지로 1회용 컨테이너를 띄워(`compose run --rm --no-deps`) 실행한다.
 * 기본은 dry-run이다. 같은 트랜잭션 경로를 끝까지 실행한 뒤 되돌려 영향 행 수만 보여 준다. 실제 적용은 --apply.
 * 앞으로의 허용 해제에는 쓰지 않는다. 그때는 가이드 G§7.2 경로(Planning 재판단)를 그대로 쓴다.
 */

const USAGE = [
  '명령: task-grades replace-model --agent <Claude|Codex> --from <허용 해제 모델> --to <허용 모델> --keep-effort --reason <사유> [--raise-to-floor] [--apply]',
  '      허용 해제 모델을 쓰는 Task 등급을 같은 Agent의 허용 모델로, Effort 그대로 바꿉니다(팀장 고정 등급은 건너뜀). 기본은 dry-run(바꾸지 않음).',
  '      --raise-to-floor: 최저선 아래가 되는 등급만 최저선까지 Effort를 올립니다(없으면 그런 등급이 하나라도 있을 때 전체 거부).',
  '      task-grades rejudge-disallowed [--apply]',
  '      대량이라 보류된 자동 재판단을 팀장 결정으로 맡깁니다(유료). 기본은 dry-run(예상 호출 수만 보임).',
].join('\n');

interface Parsed { agent: Agent; from: string; to: string; reason: string; apply: boolean; raiseToFloor: boolean }

function value(flag: string, raw: string | undefined, max: number): string {
  // eslint-disable-next-line no-control-regex
  if (raw === undefined || !raw || raw !== raw.trim() || raw.length > max || /[\u0000-\u001f\u007f]/.test(raw)) {
    throw new JobsError(`${flag} 값이 올바르지 않습니다(비어 있지 않고 앞뒤 공백·제어 문자 없이 ${String(max)}자 이하).`);
  }
  return raw;
}

/** 인수만 검사한다. DB에는 접근하지 않는다. */
export function parseTaskGrades(args: readonly string[]): Parsed {
  const [command, ...flags] = args;
  if (command !== 'replace-model') throw new JobsError(USAGE);
  const out: Partial<Parsed> & { keep?: boolean } = { apply: false };
  const seen = new Set<string>();
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i] ?? '';
    if (seen.has(flag)) throw new JobsError('같은 옵션을 두 번 지정할 수 없습니다.');
    seen.add(flag);
    switch (flag) {
      case '--apply': out.apply = true; break;
      case '--keep-effort': out.keep = true; break;
      case '--raise-to-floor': out.raiseToFloor = true; break;
      case '--agent': {
        const agent = flags[++i] ?? '';
        if (!(AGENTS as readonly string[]).includes(agent)) throw new JobsError(`--agent는 ${AGENTS.join('·')} 중 하나여야 합니다.`);
        out.agent = agent as Agent;
        break;
      }
      case '--from': out.from = value(flag, flags[++i], 200); break;
      case '--to': out.to = value(flag, flags[++i], 200); break;
      case '--reason': out.reason = value(flag, flags[++i], 500); break;
      default: throw new JobsError(`알 수 없는 task-grades 옵션입니다: ${flag}\n${USAGE}`);
    }
  }
  if (!out.agent || !out.from || !out.to || !out.reason) throw new JobsError(`--agent·--from·--to·--reason을 모두 지정하세요.\n${USAGE}`);
  // Effort를 바꾸는 대체는 하지 않는다. 그 뜻을 명령에 드러내도록 --keep-effort를 요구한다.
  if (!out.keep) throw new JobsError(`Effort는 그대로 둡니다. --keep-effort를 지정하세요.\n${USAGE}`);
  return { agent: out.agent, from: out.from, to: out.to, reason: out.reason, apply: out.apply ?? false, raiseToFloor: out.raiseToFloor ?? false };
}

const ROLE = { dev: '개발', qa: '검증' } as const;

/** 역할·Effort별 개수 한 줄. 예: 「검증 104개(high 101 · medium 3)」 */
function summary(rows: ReplaceModelResult['changed']): string {
  if (!rows.length) return '0개';
  return (['dev', 'qa'] as const).flatMap((role) => {
    const mine = rows.filter((r) => r.role === role);
    if (!mine.length) return [];
    const efforts = [...new Set(mine.map((r) => r.effort))].sort().map((e) => `${e} ${String(mine.filter((r) => r.effort === e).length)}`);
    return [`${ROLE[role]} ${String(mine.length)}개(${efforts.join(' · ')})`];
  }).join(', ');
}

/**
 * `task-grades rejudge-disallowed [--apply]`: 대량이라 자동으로 맡기지 않은(보류한) 허용 해제 모델 재판단을 팀장 결정으로 맡긴다(Codex 재리뷰).
 * 기본은 dry-run(대상 수·예상 유료 호출 수만). --apply면 상한 없이 job 하나에 모두 싣는다(rejudgeDisallowed force).
 */
async function rejudgeCommand(pool: Pool, args: readonly string[], write: (text: string) => void): Promise<void> {
  if (args.length > 1 || (args.length === 1 && args[0] !== '--apply')) throw new JobsError(USAGE);
  const apply = args[0] === '--apply';
  const state = (await pool.query<{ epoch: number; cleanup_status: string }>('select epoch,cleanup_status from system_state where id=1')).rows[0];
  if (!state) throw new JobsError('system_state가 없습니다. 서버 초기화(seed)를 먼저 하세요.');
  if (state.cleanup_status !== 'none') throw new JobsError('프로젝트 초기화 정리 중입니다. 정리가 끝난 뒤 다시 실행하세요.');
  const result = await inEpoch(pool, state.epoch, async (client) => {
    const pending = await pendingDisallowed(client);
    const done = apply && pending.length ? await rejudgeDisallowed(client, { why: '팀장 결정(관리 명령) — 대량 자동 재판단 보류를 풀고 재판단', force: true }) : null;
    return { grades: pending.length, tasks: rejudgeTaskCount(pending), done };
  }, apply);
  const calls = rejudgeCalls(result.tasks);
  write(`허용 해제된 모델 등급 중 재판단을 맡기지 않은 것: ${String(result.grades)}건(Task ${String(result.tasks)}개)\n`);
  if (!result.grades) { write('맡길 등급이 없습니다.\n'); return; }
  write(`재판단하면 Planning 재판단 job 1개, 유료 호출 약 ${String(calls.min)}~${String(calls.max)}회(추정 2회 + Task마다 등급 판단 1회, 형식 수정 시 최대 2배)\n`);
  if (result.done) write(`맡겼습니다: Planning 재판단 job 1개(등급 ${String(result.done.targets)}건).\n`);
  else write('dry-run: 맡기지 않았습니다. 맡기려면 같은 명령 끝에 --apply를 붙이세요.\n');
}

export async function taskGradesCommand(pool: Pool, args: readonly string[], write: (text: string) => void): Promise<ReplaceModelResult | undefined> {
  if (args[0] === 'rejudge-disallowed') { await rejudgeCommand(pool, args.slice(1), write); return undefined; }
  const parsed = parseTaskGrades(args);
  const state = (await pool.query<{ epoch: number; cleanup_status: string }>('select epoch,cleanup_status from system_state where id=1')).rows[0];
  if (!state) throw new JobsError('system_state가 없습니다. 서버 초기화(seed)를 먼저 하세요.');
  if (state.cleanup_status !== 'none') throw new JobsError('프로젝트 초기화 정리 중입니다. 정리가 끝난 뒤 다시 실행하세요.');
  let result: ReplaceModelResult;
  try {
    // dry-run도 같은 경로(잠금·검사·쓰기)를 끝까지 실행하고 마지막에 되돌린다. 그래서 보이는 수가 실제 적용과 같다.
    result = await inEpoch(pool, state.epoch, (client) => replaceDisallowedModel(client, parsed), parsed.apply);
  } catch (error) {
    if (error instanceof ApiError) throw new JobsError(`거부: ${error.message}`);
    throw error;
  }
  const tasks = new Set(result.changed.map((r) => r.taskKey)).size;
  write(`대상: ${parsed.agent} 등급 모델 ${parsed.from} → ${parsed.to} (Effort 그대로${parsed.raiseToFloor ? ', 최저선 아래면 최저선까지 올림' : ''})\n`);
  write(`바꿀 등급: ${String(result.changed.length)}개 — ${summary(result.changed)} · Task ${String(tasks)}개\n`);
  for (const r of result.raised) write(`최저선 맞춤: ${r.taskKey} ${ROLE[r.role]} ${r.from} → ${r.to} (${floorNames(r.reasons)})\n`);
  write(`건너뜀(팀장 고정): ${String(result.skippedLocked.length)}개${result.skippedLocked.length ? ` — ${result.skippedLocked.map((r) => `${r.taskKey} ${ROLE[r.role]}`).join(', ')}` : ''}\n`);
  write('재판단·재추정 job: 만들지 않음(유료 호출 0회)\n');
  if (!result.changed.length) write('바꿀 등급이 없습니다.\n');
  else if (parsed.apply) write(`적용했습니다: 등급 ${String(result.changed.length)}행 변경, Task 이력 ${String(result.changed.length)}줄 + 설정 이력 1줄(행위자 시스템(owner 결정)).\n`);
  else write('dry-run: 바꾸지 않았습니다. 적용하려면 같은 명령 끝에 --apply를 붙이세요.\n');
  return result;
}
