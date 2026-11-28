/**
 * 파일 내려받기 링크(Evidence 원본·데이터 내보내기 등). 모든 서버 파일 링크는 이것을 쓴다.
 *
 * 왜: `<a href="/api/…" download>`로 바로 이동하면 서버가 오류(JSON)를 줄 때 브라우저가 앱 대신
 * `{"error":{"code":"NOT_FOUND",…}}` 본문을 그대로 보이거나 오류 본문을 파일로 저장한다(Codex 리뷰 error-copy 3).
 * 그래서 누르면 downloadFile()로 먼저 받아 보고, 실패하면 공통 오류 막대(문구 표)로 알린다. 성공하면 파일로 저장한다.
 * href는 주소 복사용으로 남기고, 클릭(보조 키 클릭 포함)은 모두 가로챈다 — 새 탭으로 열어도 오류 본문이 보이기 때문이다.
 */
import { useState, type MouseEvent, type ReactNode } from 'react';
import { ApiError, apiUrl, downloadFile } from '../api/client.ts';
import type { FileOperationId } from '../api/contract.ts';
import { useErrorBar } from './feedback.tsx';

/** 받은 파일을 브라우저 저장으로 넘긴다(ReportPage PDF와 공용). */
export function saveBlob(file: { blob: Blob; fileName: string | null }, fallbackName: string): void {
  const url = URL.createObjectURL(file.blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = file.fileName ?? fallbackName;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => { URL.revokeObjectURL(url); }, 10_000);
}

export function FileLink<Id extends FileOperationId>({ id, args, fileName, target, className, children }: {
  id: Id;
  args: Parameters<typeof apiUrl<Id>>[1];
  /** 서버가 파일 이름을 주지 않을 때 쓸 이름 */
  fileName: string;
  /** 오류 막대의 「대상」. 예: 「Evidence 원본 내려받기 (log.txt)」 */
  target: string;
  className?: string;
  children: ReactNode;
}) {
  const errorBar = useErrorBar();
  const [owner] = useState(() => Symbol('file-link'));
  const [busy, setBusy] = useState(false);
  const fetchFile = async () => {
    setBusy(true);
    errorBar.clear(owner);
    try {
      saveBlob(await downloadFile(id, args), fileName);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      errorBar.show({ owner, error, target, failTitle: '파일을 받지 못했습니다', retry: () => { void fetchFile(); } });
    } finally {
      setBusy(false);
    }
  };
  const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault();
    if (!busy) void fetchFile();
  };
  return <a className={className} href={apiUrl(id, args)} download aria-busy={busy || undefined} onClick={onClick} onAuxClick={onClick}>{children}</a>;
}
