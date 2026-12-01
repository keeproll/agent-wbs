/**
 * 「빌드·검사 정의」 Task의 검사 정의 변경 팀장 승인(owner 결정 2026-12-01, G L228 「.agentwbs/ 변경 시 팀장 승인」, 4.13).
 *
 * 원본에는 이 승인 화면이 없다. 착수 승인 띠(ApprovalBar)와 같은 원본 띠(`.banner`)·버튼(`.btn`)만 조합해 상세 머리에 둔다.
 * - 검사 정의 Task가 아니면 아무것도 보이지 않는다.
 * - 새 정의로 실행한 Task 검사가 통과하면 「승인」 버튼이 생긴다. 승인 전에는 병합하지 않는다(서버 Gate).
 * - 승인 대상은 「지금 통과한 정의」 하나다. 정의를 다시 바꾸면 새로 승인해야 한다.
 */
import { useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router';
import { useApi } from '../../shared/api/ApiProvider.tsx';
import { useApiQuery } from '../../shared/api/queries.ts';
import { formatDateTime } from '../../shared/format.ts';
import { LINK } from '../../shared/links.ts';
import { useSave } from '../../shared/state/useSave.tsx';
import { BusyButton } from '../../shared/ui/BusyButton.tsx';

const FILE = '.agentwbs/pipeline.yaml';
const short = (sha: string | null) => (sha ? sha.slice(0, 7) : '');

export function PipelineApprovalBar({ taskKey }: { taskKey: string }) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  const state = useApiQuery('getPipelineApproval', { params: { taskKey } }, { topics: ['task', 'ci'] });
  const view = state.data;
  const approve = useSave<unknown, { pipelineSha: string }>({
    target: `${taskKey} 검사 정의 변경 승인`,
    failTitle: '검사 정의 변경을 승인하지 못했습니다',
    request: () => ({ pipelineSha: view?.pipelineSha ?? '' }),
    run: ({ payload, idempotencyKey }) => client.call('approvePipelineDefinition', { params: { taskKey }, body: payload, idempotencyKey }),
    onSuccess: () => { void queryClient.invalidateQueries({ predicate: (q) => q.queryKey.includes('getPipelineApproval') }); },
    successNotice: `${taskKey} 검사 정의 변경을 승인했습니다. 이 정의로 통합 확인을 거쳐 병합합니다.`,
  });
  if (!view || view.state === 'not_required') return null;
  const run = view.ciRunId
    ? <Link className="reflink mono" to={LINK.ci(view.ciRunId)}>{view.ciRunKey ?? 'Task 검사'}</Link>
    : null;
  if (view.state === 'waiting_check') {
    return (
      <div className="banner info appr-bar" role="status">
        <div className="banner-b"><b>「빌드·검사 정의」 Task</b> — 이 Task는 검사 정의({FILE})의 명령을 채웁니다. 새 정의로 실행한 Task 검사가 통과하면 팀장이 그 정의를 승인해야 병합됩니다. 아직 통과한 검사가 없습니다.</div>
      </div>
    );
  }
  if (view.state === 'approved') {
    return (
      <div className="banner info appr-bar" role="status">
        <div className="banner-b"><b>검사 정의 변경 승인됨</b> — 정의 <span className="mono">{short(view.pipelineSha)}</span>{view.approvedAt ? ` · ${formatDateTime(view.approvedAt)}` : ''}. 병합 대기열에서 이 정의로 통합 확인을 한 뒤 병합합니다. 정의를 다시 바꾸면 새로 승인해야 합니다.</div>
      </div>
    );
  }
  return (
    <div className="banner warn appr-bar">
      <div className="banner-b">
        <b>검사 정의 변경 승인 대기</b> — 새 정의(<span className="mono">{short(view.pipelineSha)}</span>)로 실행한 Task 검사 {run}가 통과했습니다.
        {view.pr ? ` PR #${String(view.pr)}` : ' PR'}에서 {FILE}의 명령을 확인한 뒤 승인하세요. 승인 전에는 병합하지 않습니다.
      </div>
      <span className="appr-acts">
        <BusyButton small busy={approve.busy} busyLabel="승인 중…" disabled={!view.pipelineSha} onClick={() => { void approve.save(); }}>정의 승인</BusyButton>
      </span>
      {approve.conflictModal}
    </div>
  );
}
