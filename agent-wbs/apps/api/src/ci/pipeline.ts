import type { PoolClient } from '@awbs/db';
import { PlatformError } from '../platform/errors.ts';
import { deferChange } from '../changes/events.ts';
import { approvedPipelineSha, isPipelineTask } from '../execution/pipeline-approval.ts';

export interface PipelineDefinition {
  serviceConfig?: { path:string;commit:string;status:'ok'|'missing'|'error';raw:string|null;error:string|null };
  path: '.agentwbs/pipeline.yaml'; commit: string | null; status: 'ok' | 'error' | 'missing'; error: string | null; raw: string | null;
  stages: { stage: 'task' | 'int' | 'night' | 'deploy'; when: string; gate: string; steps: string[] }[] | null;
  /** 명령이 아직 정해지지 않은 단계(`단계:이름`). 비어 있지 않으면 기본 틀 상태다. */
  pending?: string[];
}
export interface PipelineObservation { baseSha: string; pipelineSha: string | null; definition: PipelineDefinition }

/**
 * CI 보고와 별도로 저장한 main A의 첫 정의를 찾는다.
 * taskId가 「빌드·검사 정의」 Task면 main 정의 대신 팀장이 승인한 새 정의를 기준으로 쓴다(그 정의로 ①·②를 실행했다).
 * 승인한 정의로 실행한 ① 기록이 없으면 null이다(근거 없음).
 */
export async function resolveBasePipelineSha(client: PoolClient, baseSha: string, projectId: string, taskId?: string): Promise<string | null> {
  if (taskId && await isPipelineTask(client,taskId)) {
    const approved = await approvedPipelineSha(client,taskId);
    return approved && (await client.query('select 1 from ci_runs where project_id=$1 and task=$2 and stage=1 and pipeline_sha=$3 and job is not null and status in (\'run\',\'pass\') limit 1',
      [projectId,taskId,approved])).rowCount ? approved : null;
  }
  return (await client.query<{ pipeline_sha: string }>(`select p.pipeline_observations->$1->>'pipelineSha' pipeline_sha from projects p where p.id=$2
    and p.pipeline_observations->$1->'definition'->>'status'='ok' and exists(select 1 from ci_runs c
      where c.project_id=p.id and c.base_sha=$1 and c.job is not null and c.status in ('run','pass')
      and c.pipeline_sha=p.pipeline_observations->$1->>'pipelineSha')`,[baseSha,projectId])).rows[0]?.pipeline_sha ?? null;
}

/** 같은 Runner의 별도 main 관측을 믿되, CI 실행 보고가 첫 관측을 덮어쓰지 못하게 한다. */
export async function observePipeline(client: Pick<PoolClient,'query'>, project: string, head: string, observation: PipelineObservation) {
  if (observation.baseSha !== head || observation.definition.commit !== head || observation.definition.status === 'ok' && (!observation.pipelineSha || observation.definition.raw === null || observation.definition.stages === null)) throw new PlatformError('VALIDATION_FAILED');
  if (observation.definition.serviceConfig && (observation.definition.serviceConfig.commit !== head || observation.definition.serviceConfig.status === 'ok' && observation.definition.serviceConfig.raw === null)) throw new PlatformError('VALIDATION_FAILED');
  if (observation.definition.status !== 'ok') return;
  // shortcut: 프로젝트 JSON에 첫 관측을 보관한다, 관측 이력이 커지면 별도 원장 표로 옮긴다.
  const saved = await client.query(`update projects set pipeline_observations=jsonb_set(pipeline_observations,array[$2],$3::jsonb)
    where id=$1 and (not (pipeline_observations ? $2) or pipeline_observations->$2->'definition'->>'status' is distinct from 'ok')`,[project,head,JSON.stringify(observation)]);
  let changed = Boolean(saved.rowCount);
  if (!changed && observation.definition.serviceConfig) {
    // 구형 Runner의 빈 선택 칸만 보충한다. 같은 main의 첫 정의와 첫 서비스 구성은 고정한다.
    const enriched = await client.query(`update projects set pipeline_observations=jsonb_set(pipeline_observations,array[$2,'definition','serviceConfig'],$4::jsonb)
      where id=$1 and pipeline_observations->$2->>'pipelineSha'=$3 and pipeline_observations->$2->'definition'->'serviceConfig' is null`,
    [project,head,observation.pipelineSha,JSON.stringify(observation.definition.serviceConfig)]);
    changed = Boolean(enriched.rowCount);
  }
  if (changed) deferChange(client,project,'ci',{ key:'pipeline' });
}

export async function pipelineDefinition(client: PoolClient, project: string, head: string): Promise<PipelineDefinition> {
  const row = (await client.query<{ observation: PipelineObservation | null }>('select pipeline_observations->$2 observation from projects where id=$1',[project,head])).rows[0];
  return row?.observation?.definition ?? { path:'.agentwbs/pipeline.yaml',commit:head,status:'missing',error:null,raw:null,stages:null };
}

/** 수용한 main 원장의 조상→자손 순서다. 원장과 이어지지 않는 관측은 증거로 쓰지 않는다. */
export async function observedBases(client: PoolClient, project: string): Promise<string[]> {
  return (await client.query<{ sha: string }>(`with recursive history(sha,seq,path) as (
    select commit_sha,0::bigint,array[commit_sha] from input_versions where project_id=$1 and v=1
    union all
    select c.sha,(c.files->>'seq')::bigint,h.path||c.sha from history h join input_change_commits c
      on c.project_id=$1 and c.files->>'base'=h.sha where (c.files->>'seq')::bigint>h.seq and not c.sha=any(h.path)
  ) select o.key sha from projects p,jsonb_each(p.pipeline_observations) o,history h
    where p.id=$1 and o.key=h.sha and o.value->'definition'->>'status'='ok' order by h.seq`,[project])).rows.map(r => r.sha);
}
