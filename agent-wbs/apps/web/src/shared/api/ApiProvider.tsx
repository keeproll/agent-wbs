/**
 * 앱 전체가 쓰는 API 연결·세션·서버 데이터 캐시를 한곳에서 제공한다.
 *
 * - `useApi()` → `{ client, session, lastSuccessAt }`.
 * - 세션은 `GET /api/session`으로 확인한다. 401이면 로그인 안 된 상태(null)다.
 * - 어떤 요청이든 401을 받으면 세션을 비워 로그인 화면으로 보낸다(RequireAuth).
 */
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query';
import { createContext, use, useEffect, useMemo, useState, type ReactNode } from 'react';
import { announceLogout, browserStorage, browserTabId, mayPersistDrafts, persistRegisteredDrafts } from '../state/sessionDrafts.ts';
import { ApiError, createApiClient, type ApiClient } from './client.ts';
import type { ResponseOf } from './contract.ts';

export type Session = ResponseOf<'getSession'>;

interface ApiContextValue {
  client: ApiClient;
  /** undefined = 아직 확인 중, null = 로그인 안 됨 */
  session: Session | null | undefined;
  /** 세션 확인 자체가 실패했을 때(서버 응답 없음 등) */
  sessionError: ApiError | null;
  /** 마지막으로 서버 응답을 성공적으로 받은 시각(ms). 「마지막으로 불러온 시각」 표시에 쓴다. */
  lastSuccessAt: number | null;
  refreshSession: () => Promise<unknown>;
  /** 로그아웃 성공 뒤 화면의 세션을 비운다(로그인 화면으로 이동하게 된다). */
  clearSession: () => void;
}

const ApiContext = createContext<ApiContextValue | null>(null);

export function useApi(): ApiContextValue {
  const value = use(ApiContext);
  if (!value) throw new Error('ApiProvider 안에서만 쓸 수 있습니다.');
  return value;
}

export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      // 실패를 자동으로 되풀이하지 않는다. 화면이 원인을 보여 주고 사용자가 「다시 시도」를 누른다(G§0.3).
      queries: { retry: false, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
}

export function ApiProvider({ children, queryClient }: { children: ReactNode; queryClient?: QueryClient }) {
  const [client] = useState(() => queryClient ?? createQueryClient());
  return (
    <QueryClientProvider client={client}>
      <SessionProvider>{children}</SessionProvider>
    </QueryClientProvider>
  );
}

class CsrfStore {
  #value: string | null = null;
  get(): string | null { return this.#value; }
  set(value: string | null): void { this.#value = value; }
}

function SessionProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  // CSRF 값 보관함. 화면 그리기와 상관없는 값이라 state로 두지 않는다.
  const [csrf] = useState(() => new CsrfStore());
  const [lastSuccessAt, setLastSuccessAt] = useState<number | null>(null);

  const client = useMemo<ApiClient>(() => {
    const inner = createApiClient({
      csrfToken: () => csrf.get(),
      onUnauthorized: () => {
        // 로그인된 상태에서 세션이 끊겼으면, 로그인 화면으로 가기 전에 편집 중 초안을 남긴다(조정자 결정).
        // 로그아웃 뒤(이 탭·다른 탭)에는 새 로그인 전까지 보관하지 않는다.
        if (queryClient.getQueryData(['getSession', {}]) && mayPersistDrafts()) {
          const storage = browserStorage();
          const tabId = browserTabId();
          if (storage && tabId) persistRegisteredDrafts(storage, tabId);
        }
        queryClient.setQueryData(['getSession', {}], null);
      },
    });
    return {
      call: async (id, args) => {
        const result = await inner.call(id, args);
        setLastSuccessAt(Date.now());
        return result;
      },
    };
  }, [csrf, queryClient]);

  const sessionQuery = useQuery<Session | null, ApiError>({
    queryKey: ['getSession', {}],
    queryFn: async ({ signal }) => {
      try {
        return await client.call('getSession', { signal });
      } catch (error) {
        if (error instanceof ApiError && error.kind === 'unauthorized') return null;
        throw error;
      }
    },
  });
  useEffect(() => { csrf.set(sessionQuery.data?.csrfToken ?? null); }, [csrf, sessionQuery.data]);

  const value = useMemo<ApiContextValue>(() => ({
    client,
    session: sessionQuery.data,
    sessionError: sessionQuery.error,
    lastSuccessAt,
    refreshSession: () => sessionQuery.refetch(),
    clearSession: () => {
      // 사용자가 직접 로그아웃했다: 보관 초안을 바로 지운다. 다음 로그인(다음 사람일 수 있음)에 넘기지 않는다.
      // 다른 탭에도 알리고, 로그아웃 시각을 남겨 알림을 못 받은 탭도 그 이전 초안을 버리게 한다.
      announceLogout();
      queryClient.setQueryData(['getSession', {}], null); queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== 'getSession' });
    },
  }), [client, sessionQuery, lastSuccessAt, queryClient]);

  return <ApiContext value={value}>{children}</ApiContext>;
}
