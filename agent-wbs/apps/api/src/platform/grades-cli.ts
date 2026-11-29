import { fromDb, OBSERVATION_GRADE, type Pool } from '@awbs/db';
import { AGENTS, type Agent } from '@awbs/shared';
import { emitChange } from '../changes/events.ts';
import { JobsError } from './jobs.ts';

/**
 * 관측 등급 관리 명령(B-2): `agent-wbs grades list | set | unset`.
 * 설치판 bin/agent-wbs → api 컨테이너 `awbs-entrypoint auth grades …` → 이 모듈. 앱 로그인(awbs_app) 권한으로만 쓴다.
 *
 * 키는 Runner가 쓰는 것과 같은 네 개다: CLI(Agent 이름)·CLI 버전·모델·옵션 문자열(agent-runner `sessionOptions`, `src/cli/args.ts`).
 * 옵션 문자열을 손으로 옮기다 틀리지 않게 `--current <Agent>`로 Runner가 마지막으로 보고한 조합(agent_models.report.cli)을 그대로 쓸 수 있다.
 * 변경마다 설정 이력(task_history kind='설정', Task 없음)을 같은 트랜잭션에 남긴다. 임의 SQL 없이 이 명령만으로 등록한다.
 */

const USAGE = [
  '명령: grades list',
  '      grades set (--current <Claude|Codex> | --cli <Claude|Codex> --version <버전> --model <모델> --options <옵션 문자열>) --grade <verified|partial|unverified> [--notes <메모>]',
  '      grades unset (--current <Claude|Codex> | --cli <Claude|Codex> --version <버전> --model <모델> --options <옵션 문자열>)',
].join('\n');

/** 이력 화면의 행위자. 화면 저장(팀장)과 구별해 관리 명령으로 바꾼 것임을 남긴다. */
export const GRADES_ACTOR = '팀장(관리 명령)';
const GRADES = Object.keys(OBSERVATION_GRADE) as (keyof typeof OBSERVATION_GRADE)[];
const LIMITS = { version: 100, model: 200, options: 2000, notes: 1000 } as const;

export interface GradeKey { cli: Agent; version: string; model: string; options: string }
interface Parsed { command: 'list' | 'set' | 'unset'; current?: Agent; key?: Partial<GradeKey>; grade?: keyof typeof OBSERVATION_GRADE; notes: string }

function text(name: keyof typeof LIMITS, value: string, allowEmpty = false): string {
  // 제어 문자는 이력·표 출력과 다른 조합을 만들 수 있으므로 받지 않는다. 앞뒤 공백도 Runner 값과 달라지므로 거부한다.
  // eslint-disable-next-line no-control-regex
  if ((!allowEmpty && !value) || value.length > LIMITS[name] || /[\u0000-\u001f\u007f]/.test(value) || value !== value.trim()) {
    throw new JobsError(`--${name} 값이 올바르지 않습니다(${allowEmpty ? '' : '비어 있지 않고 '}앞뒤 공백·제어 문자 없이 ${String(LIMITS[name])}자 이하).`);
  }
  return value;
}

const agent = (flag: string, value: string): Agent => {
  if (!(AGENTS as readonly string[]).includes(value)) throw new JobsError(`${flag}는 ${AGENTS.join('·')} 중 하나여야 합니다.`);
  return value as Agent;
};

/** 인수만 검사한다. DB에는 접근하지 않는다. */
export function parseGrades(args: readonly string[]): Parsed {
  const [command, ...flags] = args;
  if (command !== 'list' && command !== 'set' && command !== 'unset') throw new JobsError(USAGE);
  const out: Parsed = { command, notes: '' };
  const key: Partial<GradeKey> = {};
  const seen = new Set<string>();
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i] ?? '';
    if (seen.has(flag)) throw new JobsError('같은 옵션을 두 번 지정할 수 없습니다.');
    seen.add(flag);
    // 옵션 문자열은 「-p --output-format …」처럼 -로 시작하므로 값은 다음 인수를 그대로 받는다.
    const value = flags[++i];
    if (value === undefined) throw new JobsError(`${flag} 값이 필요합니다.`);
    switch (command === 'list' ? '' : flag) {
      case '--current': out.current = agent(flag, value); break;
      case '--cli': key.cli = agent(flag, value); break;
      case '--version': key.version = text('version', value); break;
      case '--model': key.model = text('model', value); break;
      case '--options': key.options = text('options', value); break;
      case '--grade':
        if (command !== 'set' || !(GRADES as string[]).includes(value)) throw new JobsError(`--grade는 set에서만 ${GRADES.join('·')} 중 하나로 씁니다.`);
        out.grade = value as keyof typeof OBSERVATION_GRADE;
        break;
      case '--notes':
        if (command !== 'set') throw new JobsError('--notes는 set에서만 씁니다.');
        out.notes = text('notes', value, true);
        break;
      default: throw new JobsError(`알 수 없는 grades 옵션입니다: ${flag}\n${USAGE}`);
    }
  }
  if (command === 'list') return out;
  const explicit = Object.keys(key).length;
  if (out.current ? explicit > 0 : explicit !== 4) throw new JobsError(`--current 하나 또는 --cli·--version·--model·--options 네 개를 모두 지정하세요.\n${USAGE}`);
  if (command === 'set' && !out.grade) throw new JobsError('--grade가 필요합니다.');
  if (!out.current) out.key = key;
  return out;
}

/** 같은 관측 키(CLI·버전·모델·옵션)의 관리 명령을 줄 세우는 잠금 이름. */
export const gradeLockKey = (key: GradeKey) => `obs-grade:${JSON.stringify([key.cli, key.version, key.model, key.options])}`;

interface GradeRow { cli: string; version: string; model: string; options: string; grade: string; verified_at: Date | null; notes: string; updated_at: Date }
const view = (r: GradeRow) => ({ cli: r.cli, version: r.version, model: r.model, options: r.options, grade: fromDb(OBSERVATION_GRADE, r.grade),
  verifiedAt: r.verified_at?.toISOString() ?? null, notes: r.notes, updatedAt: r.updated_at.toISOString() });

/** Runner가 마지막으로 보고한 Agent별 실행 조합(서버 runnerState·policy와 같은 원본). */
async function currentKeys(pool: Pick<Pool, 'query'>): Promise<GradeKey[]> {
  const rows = (await pool.query<{ agent: Agent; cli: Partial<GradeKey> | null }>(
    "select distinct on (agent) agent,report->'cli' as cli from agent_models where report->'cli' is not null order by agent,updated_at desc")).rows;
  return rows.flatMap((r) => {
    const c = r.cli;
    return c && typeof c.version === 'string' && typeof c.model === 'string' && typeof c.options === 'string'
      ? [{ cli: r.agent, version: c.version, model: c.model, options: c.options }] : [];
  });
}

export async function gradesCommand(pool: Pool, args: readonly string[], write: (text: string) => void): Promise<void> {
  const parsed = parseGrades(args);
  if (parsed.command === 'list') {
    const registered = (await pool.query<GradeRow>('select cli,version,model,options,grade,verified_at,notes,updated_at from cli_observation_grades order by cli,version,model,options')).rows.map(view);
    const current = (await currentKeys(pool)).map((k) => ({ ...k,
      grade: registered.find((r) => r.cli === k.cli && r.version === k.version && r.model === k.model && r.options === k.options)?.grade ?? 'unverified' }));
    write(`${JSON.stringify({ registered, current }, null, 2)}\n`);
    return;
  }
  const key = parsed.key as GradeKey | undefined ?? (await currentKeys(pool)).find((k) => k.cli === parsed.current);
  if (!key) throw new JobsError(`Runner가 보고한 ${String(parsed.current)} 실행 조합이 없습니다. Runner 준비 점검 뒤 다시 하거나 네 키를 직접 지정하세요.`);
  if (parsed.command === 'set' && parsed.grade === 'verified' && key.version === 'unknown') throw new JobsError('CLI 버전을 확인하지 못한 unknown 조합은 verified로 등록할 수 없습니다. Runner의 버전 확인과 조합 보고를 먼저 완료하세요.');
  const client = await pool.connect();
  try {
    await client.query('begin');
    const where = 'cli=$1 and version=$2 and model=$3 and options=$4';
    const values = [key.cli, key.version, key.model, key.options];
    // 처음 등록하는 키는 잠글 행이 없다. 같은 네 키의 set·unset을 트랜잭션 잠금으로 줄 세운 뒤 변경 전 값을 읽는다(FIX-S 리뷰 3).
    await client.query('select pg_advisory_xact_lock(hashtextextended($1,0))', [gradeLockKey(key)]);
    const before = (await client.query<GradeRow>(`select cli,version,model,options,grade,verified_at,notes,updated_at from cli_observation_grades where ${where} for update`, values)).rows[0];
    let after: GradeRow | undefined;
    if (parsed.command === 'set') {
      const grade = OBSERVATION_GRADE[parsed.grade ?? 'unverified'];
      // 검증 시각은 등급을 등록·변경한 시각이다. 「미검증」은 검증된 적이 없다는 뜻이므로 비운다.
      after = (await client.query<GradeRow>(
        `insert into cli_observation_grades(cli,version,model,options,grade,verified_at,notes) values($1,$2,$3,$4,$5,case when $5='unver' then null else now() end,$6)
         on conflict (cli,version,model,options) do update set grade=excluded.grade,verified_at=excluded.verified_at,notes=excluded.notes
         returning cli,version,model,options,grade,verified_at,notes,updated_at`, [...values, grade, parsed.notes])).rows[0];
    } else if (!before) {
      throw new JobsError('등록된 관측 등급이 없습니다. grades list로 키를 확인하세요.');
    } else {
      await client.query(`delete from cli_observation_grades where ${where}`, values);
    }
    const label = `${key.cli} ${key.version} · ${key.model} · ${key.options}`;
    const text = parsed.command === 'set'
      ? `관측 등급 ${before ? '변경' : '등록'} — ${label}: ${before ? `${String(fromDb(OBSERVATION_GRADE, before.grade))} → ` : ''}${String(parsed.grade)}`
      : `관측 등급 해제 — ${label} (미검증으로 봄)`;
    const project = (await client.query<{ id: string }>('select id from projects')).rows[0]?.id ?? null;
    await client.query("insert into task_history(project_id,at,actor,task,kind,text,before,after,ref) values($1,clock_timestamp(),$2,null,'설정',$3,$4::jsonb,$5::jsonb,$6::jsonb)",
      [project, GRADES_ACTOR, text, before ? JSON.stringify(view(before)) : null, after ? JSON.stringify(view(after)) : null, JSON.stringify({ key: 'obs-grades' })]);
    await emitChange(client, project, 'settings', { key: 'obs-grades' });
    await emitChange(client, project, 'runner', { key: 'obs-grades' });
    await client.query('commit');
    write(`${text}\n`);
    if (after) write(`${JSON.stringify(view(after))}\n`);
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally { client.release(); }
}
