import { COMMAND_PAYLOAD_SQL, type PoolClient } from '@awbs/db';
import { ProjectError } from '../project/errors.ts';
import { iso } from '../project/db.ts';
import { redactText } from '../platform/redact.ts';
import { PlatformError } from '../platform/errors.ts';
import { RunnerRepository } from '../runner/repository.ts';
import { assertExternal } from '../runner/service.ts';

export async function previewReset(db: PoolClient) {
  const p = (await db.query<{ name: string; repo_url: string; repo_owner: string; repo_name: string; base_commit: string | null }>('select * from projects')).rows[0];
  if (!p) throw new ProjectError('PROJECT_NOT_FOUND');
  const count = async (table: string, where = '') => (await db.query<{ n: number }>(`select count(*)::int n from ${table} ${where}`)).rows[0]?.n ?? 0;
  const counts = {
    tasks: await count('tasks'), running: await count('task_attempts', "where status='running'"),
    subagents: await count('attempt_subagents', "s join task_attempts a on a.id=s.attempt where a.status='running'"),
    attempts: await count('task_attempts'), verifications: await count('verifications'), evidence: await count('evidence'),
    proposals: await count('change_proposals'), messages: await count('messages'), history: await count('task_history'),
    reports: await count('reports'), baselines: await count('schedule_baselines'), inputs: await count('input_versions'),
  };
  const branches = (await db.query<{ branch: string }>(`select distinct branch from (
    select branch from task_attempts union select ref from ci_runs union select ref from design_snapshots
    union select payload->>'branch' from runner_jobs union select payload->>'ref' from runner_jobs
  ) refs where branch like 'agent/%' order by branch`)).rows.map((r) => r.branch);
  // shortcut: 작업 폴더 수는 기록된 브랜치 수다. Runner가 실제 폴더 목록을 보고하면 그 값으로 바꾼다.
  return { epoch: (await db.query<{ epoch: number }>('select epoch from system_state')).rows[0]?.epoch,
    projectName: p.name, counts,
    sending: { mail: await count('mail_outbox', "where state='sending'"), notify: await count('notify_outbox', "where state='sending'") },
    runner: { branches, worktrees: branches.length, worktreesEstimated: true, mergedTasks: await count('tasks', "where status='done'") },
    repo: { url: p.repo_url, owner: p.repo_owner, name: p.repo_name, branch: 'main', baseCommit: p.base_commit } };
}

/** 사람이 대조해야 하는 PR 참조 경고(전역). 초기화가 경고 표를 비워도 처리 전이면 남긴다. */
const MANUAL_RECONCILE = 'reset:%:manual-reconcile';

export async function resetProject(db: PoolClient, input: { epoch: number; confirmName: string; keepSettings: boolean }, actor: string) {
  try {
    // M2-04 리뷰 P3-7: Runner는 한 번 알린 PR 참조를 다시 알리지 않는다. 처리 전 경고가 초기화로 사라지면 대조할 근거를 잃으므로
    // 같은 트랜잭션에서 미해결 경고를 읽어 두었다가 초기화 뒤 다시 넣는다(처리된 경고는 다른 경고처럼 지운다).
    const keep = (await db.query<{ key: string; severity: string; target: unknown; created_at: Date }>(
      'select key,severity,target,created_at from alerts where project_id is null and resolved_at is null and key like $1 order by created_at', [MANUAL_RECONCILE])).rows;
    const result = (await db.query<{ epoch: number }>('select public.reset_project($1,$2,$3,$4) as epoch', [input.epoch, input.confirmName, input.keepSettings, actor])).rows[0];
    for (const alert of keep) {
      await db.query('insert into alerts(key,severity,target,created_at) values($1,$2,$3,$4) on conflict do nothing', [alert.key, alert.severity, alert.target, alert.created_at]);
    }
    return result;
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === 'P0002') throw new ProjectError('PROJECT_NOT_FOUND');
    if (code === '22023') throw new ProjectError('VALIDATION_FAILED', { errors: [{ path: 'confirmName', rule: 'match', message: '프로젝트 이름을 정확히 입력하세요.' }] });
    throw error;
  }
}

/** 정리 실패 이유의 갈래. 화면은 이 값만 문구 표로 바꾼다(서버 자유 글·내부 코드는 화면에 쓰지 않는다, item 23). */
export const CLEANUP_FAILURE_KINDS = ['external_write_blocked', 'github_auth', 'network', 'wbs_contact', 'process_running', 'repository_mismatch', 'github_setup', 'revert_push', 'local_files', 'invalid_command', 'unknown'] as const;
export type CleanupFailureKind = typeof CLEANUP_FAILURE_KINDS[number];

/** Runner 정리 결과 항목 이름(구조화 값) → 실패 갈래. 이름만 본다. detail 원문은 분류에 쓰지 않는다. */
export function cleanupFailureKind(name: string): CleanupFailureKind {
  if (name === 'external:blocked') return 'external_write_blocked';
  if (name === 'git:auth') return 'github_auth';
  if (name === 'git:network') return 'network';
  if (name === 'wbs:api') return 'wbs_contact';
  if (name.startsWith('hold:')) return 'process_running';
  if (name === 'git:open' || name === 'github:repo') return 'repository_mismatch';
  if (name === 'github') return 'github_setup';
  if (name === 'git:push') return 'revert_push';
  if (name === 'git:cleanup' || name === 'planning:local') return 'local_files';
  if (name === 'payload') return 'invalid_command';
  return 'unknown';
}

/**
 * 초기화 기록. 정리가 실패했으면 Runner가 보고한 실패 갈래(`cleanupFailureKinds`)와 시도 횟수를 함께 준다.
 * 화면은 갈래만 문구 표로 보인다. `cleanupFailure`(가린 원문)는 개발자용이다(화면에 그리지 않는다).
 * 왜: 「정리 실패」만 보이면 owner가 무엇을 고쳐야 하는지 알 수 없다(2026-11-29 운영: private 저장소 인증 누락이 반복).
 */
export async function listResets(db: PoolClient) {
  const rows = (await db.query<{ failures: { name: string; detail: string }[] | null } & Record<string, unknown>>(`select r.epoch,${iso('r.at')} at,r.actor,deleted_task_count "deletedTaskCount",keep_settings "keepSettings",
    runner_cleanup_status "runnerCleanupStatus",${iso('finished_at')} "finishedAt",
    case when runner_cleanup_status not in ('pending','running') then null
      when exists(select from runner_commands c where c.epoch=r.epoch-1 and c.status<>'done' and c.payload ? 'baseCommit')
        and exists(select from external_write_authority where state='blocked') then 'external_write_blocked'
      else 'runner' end "cleanupWaitReason",
    (select coalesce(sum(c.attempts),0)::int from runner_commands c where c.epoch=r.epoch-1 and c.kind='reset-cleanup') "cleanupAttempts",
    case when runner_cleanup_status<>'failed' then null else
      (select coalesce(jsonb_agg(jsonb_build_object('name',coalesce(i->>'name',''),'detail',coalesce(i->>'detail','')) order by c.created_at, n),'[]'::jsonb)
        from runner_commands c cross join lateral jsonb_array_elements(coalesce(c.result->'items','[]'::jsonb)) with ordinality as x(i,n)
        where c.epoch=r.epoch-1 and c.kind='reset-cleanup' and c.status='failed'
          and (i->>'ok')::boolean is false and i->>'name'<>'warn:manual-reconcile') end failures
    from reset_log r order by r.epoch desc`)).rows;
  return { items: rows.map(({ failures, ...row }) => ({
    ...row,
    cleanupFailureKinds: failures === null ? [] : [...new Set(failures.length ? failures.map((f) => cleanupFailureKind(f.name)) : ['unknown' as const])],
    cleanupFailure: failures === null ? null : redactText(failures.map((f) => `${f.name}: ${f.detail}`).join('; ')).slice(0, 500) || null,
  })) };
}

export async function getCommands(db: PoolClient, epoch: number) {
  // 차단 중인 원격 명령은 원장에 남겨 둔다. 권한 복구 전에는 Runner가 쓰기 명령을 받지 않는다.
  const commands = (await db.query(`select id,kind,epoch,${COMMAND_PAYLOAD_SQL} as payload from runner_commands where status<>'done'
    and (not (payload ? 'baseCommit') or not exists(select from external_write_authority where state='blocked')) order by created_at,id`)).rows;
  return { currentEpoch: epoch, commands };
}

/**
 * 초기화 정리의 외부 쓰기 관문(contracts §3.2). 쓰기마다 바로 앞에서 Runner가 부른다.
 * 명령의 generation(초기화 때 기록된 외부 쓰기 권한 세대)과 **지금** 권한을 job 경로와 같은 assertExternal로 대조한다.
 * 세대가 바뀌었거나(PC 변경 등) blocked이거나, 요청 Runner가 서버가 아는 현재 host·boot가 아니면 409 EXTERNAL_WRITE_BLOCKED.
 */
export async function checkCleanupWrite(db: PoolClient, id: string, query: { hostId: string; bootId: string }) {
  const repo = new RunnerRepository(db);
  await repo.lock();
  const command = (await db.query<{ status: string; kind: string; generation: unknown }>("select status,kind,payload->'generation' generation from runner_commands where id::text=$1", [id])).rows[0];
  if (!command || command.kind !== 'reset-cleanup') throw new PlatformError('NOT_FOUND', { resource: 'runner_command' });
  const authority = await repo.authority();
  const blocked = () => new PlatformError('EXTERNAL_WRITE_BLOCKED', { generation: authority?.generation });
  // 이미 끝난 명령으로는 더 쓰지 않는다.
  if (command.status === 'done') throw blocked();
  const host = await repo.host();
  if (!host || host.host_id !== query.hostId || host.boot_id !== query.bootId) throw blocked();
  const generation = typeof command.generation === 'number' && Number.isSafeInteger(command.generation) ? command.generation : null;
  if (generation === null) throw blocked();
  await assertExternal(repo, { generation });
}

export interface CommandResult {
  status: 'done' | 'failed'; items: { name: string; ok: boolean; detail: string }[]; holds?: unknown[];
}
export async function reportCommandResult(db: PoolClient, id: string, epoch: number, result: CommandResult) {
  try { await db.query('select public.complete_cleanup($1,$2,$3,$4)', [id, epoch, result.status === 'done', JSON.stringify(result)]); }
  catch (error) {
    if ((error as { code?: string }).code === 'AW002') throw new ProjectError('VALIDATION_FAILED', { errors: [{ path: 'holds', rule: 'proof', message: '기록된 모든 실행의 종료 증거가 필요합니다.' }] });
    throw error;
  }
  for (const warning of result.items.filter((item) => item.name === 'warn:manual-reconcile' && !item.ok)) {
    await db.query(`insert into alerts(key,severity,target) values($1,'warn',$2) on conflict do nothing`,
      [`reset:${id}:manual-reconcile`, { commandId: id, epoch, message: redactText(warning.detail) }]);
  }
}
