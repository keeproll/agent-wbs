/**
 * 저장 오류 막대(SYS-02) — 원본 `.errbar` 모양 그대로.
 * 제목·원인/조치·대상 동작·시각을 보이고(코드·상태 숫자는 화면에 쓰지 않고 콘솔에만 남긴다), 다시 보내도 되는 오류(500·네트워크·응답 없음·503)에만 「다시 시도」를 둔다.
 * 400은 「다시 시도」 없이 고칠 항목을 보인다(UAT-STATE-07).
 */
import type { ApiError } from '../api/client.ts';
import { formatDateTime } from '../format.ts';
import { causeMessage, causeTitle, fieldLabel, reportError } from './errors.ts';
import { ICON, Icon } from './Icon.tsx';

export interface ErrorBarState {
  error: ApiError;
  /** 하려던 동작. 예: 「Task 제목 저장」 */
  target: string;
  /** 제목 앞부분. 기본 「저장하지 못했습니다」 */
  failTitle?: string;
  at: number;
  /** 같은 요청을 다시 보낸다. 없으면 「다시 시도」를 보이지 않는다. */
  retry?: () => void;
  retrying?: boolean;
  /** 덧붙일 안내 한 줄(예: 이전 요청 결과를 모를 때) */
  extra?: string;
  /**
   * 이 요청만의 항목 목록(예: 초기 WBS 승인을 막은 Task·규칙과 그 이유)과 다음 할 일.
   * 문장은 화면 코드가 만든다(서버의 message·fix 자유 글은 쓰지 않는다).
   */
  items?: { label: string; lines: string[]; next?: string };
  /** 이 막대를 띄운 쪽. clear(owner)는 자기 막대만 닫는다. */
  owner?: symbol;
  /** 사용자가 「닫기」를 눌렀을 때 */
  onClose?: () => void;
}

export function ErrorBar({ state, onClose }: { state: ErrorBarState; onClose: () => void }) {
  const { error, target, at, retry, retrying = false } = state;
  const fields = error.kind === 'validation' ? error.fieldErrors : [];
  reportError(error, target);
  return (
    <div className="errbar" role="alert">
      <Icon d={ICON.warning} />
      <div className="errbar-b">
        <b>{state.failTitle ?? '저장하지 못했습니다'} — {causeTitle(error)}</b>
        <div>{causeMessage(error)}</div>
        {fields.length > 0 && (
          <ul className="errbar-fields" aria-label="고칠 항목">
            {fields.map((field) => <li key={`${field.path}:${field.rule}`}>{fieldLabel(field.path)} — {field.message}</li>)}
          </ul>
        )}
        {state.items && state.items.lines.length > 0 && (
          <ul className="errbar-fields" aria-label={state.items.label}>
            {state.items.lines.map((line, i) => <li key={i}>{line}</li>)}
          </ul>
        )}
        {state.items?.next && <div><b>다음 할 일:</b> {state.items.next}</div>}
        {error.kind === 'rateLimited' && error.retryAfterSec !== null && <div>{error.retryAfterSec}초 뒤에 다시 시도할 수 있습니다.</div>}
        {state.extra && <div><b>{state.extra}</b></div>}
        <div className="muted">대상: {target} · {formatDateTime(at)}</div>
      </div>
      <div className="errbar-a">
        {retry && (
          <button type="button" className="btn primary sm" onClick={retry} disabled={retrying}>
            {retrying ? <><span className="bspin" aria-hidden="true" />다시 시도 중…</> : '다시 시도'}
          </button>
        )}
        <button type="button" className="btn ghost sm" onClick={onClose}>닫기</button>
      </div>
    </div>
  );
}
