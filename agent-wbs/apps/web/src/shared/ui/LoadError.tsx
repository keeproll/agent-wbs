/**
 * 화면 불러오기 실패(SYS-01 오류 카드) — 원본 P L692–700 모양.
 * 메뉴 제목·원인(코드)·확인할 것·마지막으로 불러온 시각·「다시 시도」를 보인다(UAT-STATE-04).
 * 원본은 「(503 SERVICE_UNAVAILABLE · 10초 초과)」처럼 코드를 보였지만 제품은 코드를 화면에 쓰지 않는다(owner 2026-11-28).
 * 원인·조치 문구는 shared/ui/errors.ts 표에서 오고, 코드는 개발자 콘솔에만 남는다(reportError).
 */
import type { ReactNode } from 'react';
import { useApi } from '../api/ApiProvider.tsx';
import type { ApiError } from '../api/client.ts';
import { formatDateTime } from '../format.ts';
import { Page } from '../layout/Page.tsx';
import { BusyButton } from './BusyButton.tsx';
import { loadFailMessage, reportError } from './errors.ts';

function reason(error: ApiError): string {
  // 서버 쪽 문제(응답 없음·연결 안 됨·503)는 원본 문장(P L696)에서 코드만 뺀 그대로 쓴다.
  if (error.kind === 'timeout' || error.kind === 'unavailable') {
    return 'Agent WBS 서버가 응답하지 않습니다. 서버가 실행 중인지, 같은 PC에서 돌고 있다면 PC가 켜져 있는지 확인하세요.';
  }
  if (error.kind === 'network') {
    return 'Agent WBS 서버에 연결할 수 없습니다. 서버가 실행 중인지, 같은 PC에서 돌고 있다면 PC가 켜져 있는지 확인하세요.';
  }
  return loadFailMessage(error);
}

/**
 * children: 오류 카드 아래에 함께 보일 내용. 본문 조회와 별개로 이미 받은 정보(예: 대시보드 경고)를 가리지 않기 위해 쓴다(M3-07 리뷰 2).
 */
export function LoadError({ title, error, onRetry, retrying, children }: { title: string; error: ApiError; onRetry: () => void; retrying: boolean; children?: ReactNode }) {
  const { lastSuccessAt } = useApi();
  reportError(error, `${title} 화면 불러오기`);
  const last = lastSuccessAt === null ? '마지막으로 불러온 시각 없음(이번 접속에서 아직 불러오지 못함)' : `마지막으로 불러온 시각 ${formatDateTime(lastSuccessAt)}`;
  return (
    <Page title={title}>
      <section className="card load-err" aria-labelledby="load-err-t">
        <h2 id="load-err-t" className="load-err-t">{title} 화면을 불러오지 못했습니다</h2>
        <p>{reason(error)}</p>
        <p className="fhint">{last} — 저장하지 않은 변경은 없습니다. Runner는 서버와 별개로 동작하며, 서버가 복구되면 밀린 보고를 다시 보냅니다.</p>
        <div className="form-acts" style={{ justifyContent: 'flex-start' }}>
          <BusyButton busy={retrying} busyLabel="다시 불러오는 중…" onClick={onRetry}>다시 시도</BusyButton>
        </div>
      </section>
      {children}
    </Page>
  );
}
