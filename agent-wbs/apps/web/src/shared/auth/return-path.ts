export const DEFAULT_PATH = '/dashboard';

/**
 * 로그인 뒤 돌아갈 주소. 같은 앱 안의 경로만 허용한다.
 * 왜: `?next=//다른사이트`처럼 바깥 주소로 보내는 공격(open redirect)을 막는다.
 */
export function safeReturnPath(path: string | null | undefined): string {
  if (!path?.startsWith('/') || path.startsWith('//') || path.startsWith('/\\')) return DEFAULT_PATH;
  if (path === '/login' || path.startsWith('/login?')) return DEFAULT_PATH;
  return path;
}
