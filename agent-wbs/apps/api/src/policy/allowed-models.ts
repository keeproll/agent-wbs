import type { PoolClient } from '@awbs/db';
import type { Agent } from '@awbs/shared';

type Db = Pick<PoolClient, 'query'>;

/**
 * Agent별 허용 모델(설정 → 허용 모델, agent_models.allowed). 초안 요청(bootstrap payload)과 등급 저장 경계 검사가 같은 값을 쓴다.
 * 왜(2026-12-03 reverify-stuck): Planning Agent가 허용 목록을 모른 채 설계 문서 속 모델(gpt-6.1-sol)을 골랐고,
 * 서버는 허용 여부를 보지 않고 저장해 실행이 MODEL_NOT_ALLOWED로 끝없이 거절됐다.
 */
export async function allowedModels(db: Db): Promise<Record<Agent, string[]>> {
  const rows = (await db.query<{ agent: Agent; model_id: string }>('select agent,model_id from agent_models where allowed order by agent,model_id')).rows;
  return { Claude: rows.filter((r) => r.agent === 'Claude').map((r) => r.model_id), Codex: rows.filter((r) => r.agent === 'Codex').map((r) => r.model_id) };
}

/**
 * 등급 모델이 그 Agent의 허용 모델이 아니면 사람이 읽는 문장, 맞으면 null.
 * 그 Agent에 허용 모델이 하나도 없어도(아직 보고 전이거나 보고된 모델이 모두 미허용) 막는다(Codex 리뷰 P2).
 * 허용 모델 없이 저장한 등급은 실행에서 끝없이 거절되고, 미보고 모델이면 자동 재판단 대상(MODEL_NOT_ALLOWED)도 아니다(G§7.2 Agent마다 허용 모델 최소 1개).
 */
export function allowedModelProblem(allowed: Readonly<Record<Agent, readonly string[]>>, agent: Agent, modelId: string): string | null {
  const list = allowed[agent];
  if (!list.length) return `${agent}의 허용 모델이 없습니다. 설정 → 허용 모델에서 ${agent}의 허용 모델을 먼저 설정하세요.`;
  if (list.includes(modelId)) return null;
  return `${agent} 모델 ${modelId}은(는) 허용 모델이 아닙니다. 허용 모델(${list.join(', ')}) 중에서 고르세요.`;
}
