/**
 * 로그인 화면(UI-AUTH) — owner Q-01로 추가한 화면 1개. 원본에는 없어서 원본의 시각 언어(카드·버튼·배너)로 만든다.
 *
 * - 접속 주소에 관계없이 owner의 비밀 PIN 6자리 입력.
 * - 실패는 구분 없이 LOGIN_FAILED로 온다(contracts §2.4). 그래서 화면도 원인을 짐작해 말하지 않는다.
 * - 429(횟수 제한)는 Retry-After 초만큼 버튼을 막는다(UAT-AUTH-03).
 */
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Navigate, useNavigate, useSearchParams } from 'react-router';
import { useApi } from '../../shared/api/ApiProvider.tsx';
import { ApiError } from '../../shared/api/client.ts';
import { safeReturnPath } from '../../shared/auth/return-path.ts';
import { useDocumentTitle } from '../../shared/layout/Page.tsx';
import { BusyButton } from '../../shared/ui/BusyButton.tsx';
import { reportError } from '../../shared/ui/errors.ts';
import { ICON, Icon } from '../../shared/ui/Icon.tsx';
import { markLoggedIn } from '../../shared/state/sessionDrafts.ts';


interface Problem { kind: 'failed' | 'limited' | 'other' }

function problemText(problem: Problem, wait: number): string {
  switch (problem.kind) {
    case 'failed': return '로그인하지 못했습니다. PIN 번호를 확인한 뒤 다시 입력하세요.';
    case 'limited': return wait > 0 ? `로그인 시도가 너무 많습니다. ${String(wait)}초 뒤에 다시 시도하세요.` : '이제 다시 시도할 수 있습니다.';
    default: return '서버가 로그인 요청을 처리하지 못했습니다. 서버가 실행 중인지 확인한 뒤 다시 시도하세요.';
  }
}

export function LoginPage() {
  useDocumentTitle('로그인');
  const { client, session, refreshSession } = useApi();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const next = safeReturnPath(params.get('next'));
  const [digits, setDigits] = useState<string[]>(Array<string>(6).fill(''));
  const inputs = useRef<(HTMLInputElement | null)[]>([]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [waitUntil, setWaitUntil] = useState(0);
  const [now, setNow] = useState(() => performance.now());
  const wait = Math.max(0, Math.ceil((waitUntil - now) / 1000));
  const hintId = useId();
  const errorId = useId();

  useEffect(() => {
    if (waitUntil <= performance.now()) return;
    const timer = setInterval(() => { setNow(performance.now()); }, 250);
    return () => { clearInterval(timer); };
  }, [waitUntil]);

  useEffect(() => {
    if (!busy && wait === 0 && problem) {
      inputs.current[0]?.focus();
      inputs.current[0]?.select();
    }
  }, [busy, problem, wait]);

  if (session) return <Navigate to={next} replace />;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || wait > 0 || digits.some(digit => digit === '')) return;
    setBusy(true);
    try {
      await client.call('login', { body: { method: 'pin', pin: digits.join('') } });
      markLoggedIn();
      setDigits(Array<string>(6).fill(''));
      await refreshSession();
      void navigate(next, { replace: true });
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      reportError(error, 'PIN 로그인');
      if (error.kind === 'rateLimited') {
        const until = performance.now() + (error.retryAfterSec ?? 60) * 1000;
        setWaitUntil(until);
        setNow(performance.now());
        setProblem({ kind: 'limited' });
      } else if (error.code === 'LOGIN_FAILED') {
        setProblem({ kind: 'failed' });
      } else {
        setProblem({ kind: 'other' });
      }
    } finally {
      setBusy(false);
    }
  };

  const enterDigits = (index: number, value: string) => {
    const numbers = value.normalize('NFKC').replace(/[^0-9]/g, '').slice(0, 6 - index);
    setDigits(previous => previous.map((digit, at) => at === index && numbers === '' ? '' : numbers[at - index] ?? digit));
    if (numbers) inputs.current[Math.min(5, index + numbers.length)]?.focus();
  };

  return (
    <div className="login">
      <main className="login-box" aria-labelledby="login-t">
        <div className="brand"><span className="logo" aria-hidden="true">AW</span><span>Agent WBS</span></div>
        <h1 id="login-t">로그인</h1>
        <p className="page-sub">관리자가 정한 비밀 PIN 번호를 입력하세요.</p>

        {problem && (
          <div className="banner danger" role="alert" id={errorId}>
            <Icon d={ICON.warning} />
            <div className="banner-b">
              {problemText(problem, wait)}
            </div>
          </div>
        )}

        <form className="card login-card" onSubmit={(event) => { void submit(event); }} noValidate>
          <h2 className="login-h">PIN 번호로 로그인</h2>
          <p className="fhint" id={hintId}>숫자 6자리를 입력하세요. PIN을 모르면 관리자에게 문의하세요.</p>
          <fieldset className="login-pin" disabled={busy || wait > 0} aria-describedby={`${hintId}${problem ? ` ${errorId}` : ''}`}>
            <legend className="fsel-l">PIN 번호</legend>
            {digits.map((digit, index) => (
              <input key={index} ref={element => { inputs.current[index] = element; }} className="inp mono"
                type="text" inputMode="numeric" pattern="[0-9]" required
                autoComplete={index === 0 ? 'one-time-code' : 'off'} aria-label={`PIN ${String(index + 1)}번째 숫자`}
                aria-invalid={problem?.kind === 'failed' || undefined} value={digit}
                onFocus={event => { event.target.select(); }}
                onInput={event => {
                  const input = event.nativeEvent as InputEvent;
                  if (!input.isComposing) enterDigits(index, input.data ?? event.currentTarget.value);
                }}
                onCompositionEnd={event => { enterDigits(index, event.data || event.currentTarget.value); }}
                onPaste={event => { event.preventDefault(); enterDigits(index, event.clipboardData.getData('text')); }}
                onKeyDown={event => {
                  if (event.nativeEvent.isComposing) return;
                  if (event.key === 'Backspace' && !digit && index > 0) {
                    event.preventDefault(); enterDigits(index - 1, ''); inputs.current[index - 1]?.focus();
                  }
                  if (event.key === 'ArrowLeft') inputs.current[index - 1]?.focus();
                  if (event.key === 'ArrowRight') inputs.current[index + 1]?.focus();
                }}
              />
            ))}
          </fieldset>
          <div className="form-acts">
            <BusyButton type="submit" busy={busy} busyLabel="로그인 중…" disabled={digits.some(digit => digit === '') || wait > 0}>
              {wait > 0 ? `${String(wait)}초 뒤 다시 시도` : '로그인'}
            </BusyButton>
          </div>
        </form>
      </main>
    </div>
  );
}
