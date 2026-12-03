/**
 * 화면 오류 문구(shared/ui/errors.ts) — 코드값·상태 숫자를 화면에 쓰지 않고, 무엇이 안 됐는지와 할 일을 쓴다(owner 2026-11-28).
 */
import { describe, expect, it, vi } from 'vitest';
import { ERROR_CODES } from '@awbs/shared/api';
import { ApiError, type ErrorKind } from '../src/shared/api/client.ts';
import type { ErrorBody } from '../src/shared/api/contract.ts';
import { causeMessage, causeTitle, ERROR_COPY, fieldText, loadFailMessage, objectParticle, reasonOf, reportError, RESULT_COPY, withObject } from '../src/shared/ui/errors.ts';
import { maskSecrets } from '../src/shared/ui/ExternalRaw.tsx';
import { staleTargetError } from '../src/shared/api/client.ts';

const CODE = /[A-Z]{3,}_[A-Z_]+/;
const STATUS = /(?<![\d.:/-])(?:4\d\d|5\d\d)(?![\d.:/-])/;
const body = (code: string, message: string, fix = '') =>
  ({ error: { code, message, action: '', fix, errors: [], details: {}, requestId: 'req-1' } }) as unknown as ErrorBody;
const err = (kind: ErrorKind, status: number | null, code: ApiError['code'], b: ErrorBody | null = null) => new ApiError(kind, status, code, b);

describe('코드별 문구 표', () => {
  it('계약의 모든 오류 코드(+ 연결 실패·응답 없음)에 문구가 있고, 문구에 코드·상태 숫자가 없다', () => {
    for (const code of [...ERROR_CODES, 'NETWORK_ERROR', 'TIMEOUT'] as const) {
      const copy = ERROR_COPY[code];
      expect(copy, code).toBeDefined();
      for (const text of [copy.title, copy.what, copy.todo]) {
        expect(text, code).not.toMatch(CODE);
        expect(text, code).not.toMatch(STATUS);
        expect(text, code).not.toContain('을(를)');
      }
    }
  });

  it('PROJECT_NOT_FOUND: 프로젝트를 먼저 등록하라고 안내한다(owner 화면 캡처의 상황)', () => {
    const e = err('notFound', 404, 'PROJECT_NOT_FOUND', body('PROJECT_NOT_FOUND', '프로젝트를 찾을 수 없습니다.'));
    expect(loadFailMessage(e)).toBe('아직 등록된 프로젝트가 없습니다. 프로젝트 메뉴에서 먼저 프로젝트를 등록하세요.');
    expect(causeTitle(e)).toBe('등록된 프로젝트 없음');
  });

  it('표에 없는 코드는 오류 갈래별 일반 문구', () => {
    const e = new ApiError('rejected', 409, 'SOMETHING_NEW' as ApiError['code'], body('SOMETHING_NEW', ''));
    expect(causeTitle(e)).toBe('지금 상태에서는 할 수 없음');
    expect(causeMessage(e, false)).toBe('지금 상태에서는 이 작업을 할 수 없습니다. 화면을 새로 불러와 최신 상태를 확인한 뒤 다시 하세요.');
  });
});

/** Codex 재리뷰 2의 우회 입력 + 임의 문자열. 어떤 것도 화면 문장에 나오면 안 된다. */
const HOSTILE = [
  '오류 project_not_found', '실패 internal', '실패 Timeout', '오류 ERR2_FAILED', '오류 E2E_FAILED', '오류 2FA_REQUIRED',
  'failed with ENOENT 오류', '실패 HTTP 404.', '실패 HTTP/404', '실패 status:404', 'request failed 한', 'INTERNAL', 'TIMEOUT',
  '완료 조건은 비워 둘 수 없습니다.', 'SENTINEL-9f3a 서버 문장', 'getaddrinfo ENOTFOUND smtp.invalid',
];
const KINDS: [ErrorKind, number | null, ApiError['code']][] = [
  ['validation', 400, 'VALIDATION_FAILED'], ['rejected', 409, 'INVALID_TRANSITION'], ['rejected', 409, 'CLAIM_REJECTED'],
  ['conflict', 409, 'VERSION_CONFLICT'], ['notFound', 404, 'PROJECT_NOT_FOUND'], ['server', 500, 'INTERNAL'], ['rejected', 409, 'DECISIONS_PENDING'],
  ['rejected', 409, 'BRAND_NEW' as ApiError['code']],
];
function hostileError(kind: ErrorKind, status: number | null, code: ApiError['code'], text: string): ApiError {
  return new ApiError(kind, status, code, { error: { code, message: text, fix: text, action: text, requestId: text,
    errors: [{ path: 'title', rule: 'required', message: text }, { path: 'x', rule: text, message: text }],
    details: { reasons: [text], pending: [text, 'TD-06'], path: [text, 'TASK-0001'], items: [text] } } } as unknown as ErrorBody);
}

describe('서버 자유 글은 화면 문장에 절대 나오지 않는다(Codex 재리뷰 2 — 구조로 막기)', () => {
  it('어떤 서버 문자열을 보내도 화면 문장(제목·본문·조회 실패·입력 칸·message)에 그 문자열이 없다', () => {
    for (const [kind, status, code] of KINDS) for (const text of HOSTILE) {
      const e = hostileError(kind, status, code, text);
      const screen = [causeTitle(e), causeMessage(e), causeMessage(e, false), loadFailMessage(e), e.message, ...e.fieldErrors.map((f) => f.message)];
      for (const line of screen) expect(line, `${code} ← ${text}`).not.toContain(text);
      // 원문은 개발자용 body에만 있다
      expect(e.body?.error.message).toBe(text);
    }
  });

  it('입력 칸 안내는 path·rule로만 만든다', () => {
    expect(fieldText({ path: 'title', rule: 'required' })).toBe('제목을 입력하세요.');
    expect(fieldText({ path: '/body/email', rule: 'format' })).toBe('이메일 형식이 올바르지 않습니다 — 예: name@example.com');
    expect(fieldText({ path: 'x', rule: 'maxLength' })).toBe('너무 깁니다. 줄여서 입력하세요.');
    expect(fieldText({ path: 'x', rule: 'ENOENT' })).toBe('이 항목을 확인하세요.');
  });

  // 2026-12-03 Codex 리뷰 floor-review 결함 2: 최저선 400이 「입력 항목 — 이 항목을 확인하세요.」로만 보였다.
  it('최저선·허용 모델 거부는 칸 이름과 안내를 사람 문장으로 보인다', async () => {
    const { fieldLabel } = await import('../src/shared/ui/errors.ts');
    expect(`${fieldLabel('tasks.0.grades.qa.effort')} — ${fieldText({ path: 'tasks.0.grades.qa.effort', rule: 'floor' })}`)
      .toBe('실행 등급 Effort — 최저선(설정의 Effort 하한) 아래입니다. 최저선 이상의 Effort를 고르세요.');
    expect(`${fieldLabel('grades.dev.modelId')} — ${fieldText({ path: 'grades.dev.modelId', rule: 'allowedModel' })}`)
      .toBe('실행 등급 모델 — 허용 모델이 아닙니다. 설정 → 허용 모델에 있는 모델을 고르세요.');
  });

  it('Runner가 옮긴 최저선 거부 실패는 초기 분석 실패 배너에서 종류 문장과 항목 문장으로 보인다', async () => {
    const { floorFailureLines, runFailureKind, RUN_FAILURE_COPY } = await import('@awbs/shared');
    // agent-runner test/planning/floor-failure.test.ts가 실제 PlanningReporter로 만든 단계 실패 메시지와 같은 글자
    const reason = 'WBS 초안 작성 실패: submitDraft GRADE_BELOW_FLOOR(1): draft:1/qa/gpt-6.2-sol/medium/DB_HIGH';
    const kind = runFailureKind('STEP_FAILED', reason);
    expect(kind).toBe('grade_floor');
    expect(RUN_FAILURE_COPY[kind].what).toBe('Planning Agent가 고른 실행 등급이 최저선(설정의 Effort 하한) 아래라 서버가 저장하지 않았습니다.');
    expect(floorFailureLines(reason)).toEqual(['초안 1번째 Task 검증 등급 gpt-6.2-sol · medium — 최저선(DB·Migration 작업 높음 이상) 아래']);
  });

  it('400·409의 이유는 구조화 값(details의 키 목록)으로 만들고, 모양이 맞는 값만 쓴다', () => {
    const b = body('DECISIONS_PENDING', '아무 문장');
    (b.error as { details: unknown }).details = { pending: ['TD-06', 'TD-07', 'td_x ENOENT'] };
    const e = new ApiError('rejected', 409, 'DECISIONS_PENDING', b);
    expect(reasonOf(e)).toBe('정하지 않은 결정이 있습니다: TD-06, TD-07');
    expect(causeMessage(e, false)).toBe('아직 승인하지 않은 기술 결정이 있습니다. 정하지 않은 결정이 있습니다: TD-06, TD-07 기술 결정을 먼저 승인하세요.');
    // 구조화 값이 없으면 코드별 일반 문구만
    expect(reasonOf(err('rejected', 409, 'CLAIM_REJECTED', body('CLAIM_REJECTED', 'Codex 사용량 한도로 새 실행을 보류합니다.')))).toBe('');
  });

  it('화면이 직접 만든 이유(staleTargetError)는 보인다 — 서버 글이 아니다', () => {
    const e = staleTargetError('제외하려던 항목이 최신 변경 제안에 없습니다.', '다른 곳에서 먼저 제외했습니다.', '항목 제외');
    expect(causeMessage(e, false)).toContain('제외하려던 항목이 최신 변경 제안에 없습니다.');
  });

  it('서버 오류(500)·연결 실패는 원본 문구(P L6847–6848)에서 코드만 뺀 문장', () => {
    expect(causeMessage(err('server', 500, 'INTERNAL'))).toBe('서버에서 요청을 처리하지 못했습니다. 입력한 내용은 화면에 그대로 남아 있습니다. 잠시 후 다시 시도하세요. 계속 실패하면 서버 로그를 확인해야 합니다.');
    expect(causeMessage(err('network', null, 'NETWORK_ERROR'))).toBe('Agent WBS 서버에 연결할 수 없습니다(응답 없음). 입력한 내용은 화면에 그대로 남아 있습니다. 연결이 복구되면 다시 시도하세요.');
    expect(causeTitle(err('timeout', null, 'TIMEOUT'))).toBe('서버에 연결할 수 없음');
  });
});

describe('외부 응답 원문(ExternalRaw)은 비밀을 가린다', () => {
  it.each([
    ['token ghp_abcdefghijklmnopqrstuvwxyz0123', 'ghp_'],
    ['github_pat_11ABCDEFG0123456789_abcdefghijklmnop', 'github_pat_'],
    ['bot 1234567890:AAEhBP0av18SAMPLESAMPLESAMPLESAMPLExx', 'AAEhBP0'],
    ['password=hunter2 login failed', 'hunter2'],
    ['smtp://user:s3cret@mail.example.com', 's3cret'],
    ['Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload', 'eyJhbGci'],
  ])('%s', (text, secret) => {
    expect(maskSecrets(text)).not.toContain(secret);
  });
  it('비밀이 아닌 원문은 그대로 둔다', () => {
    expect(maskSecrets('SMTP 서버 연결 실패 — getaddrinfo ENOTFOUND smtp.invalid')).toBe('SMTP 서버 연결 실패 — getaddrinfo ENOTFOUND smtp.invalid');
  });
});

describe('모르는 원인은 단정하지 않는다(Codex 리뷰 5)', () => {
  it('PDF 실패는 시간 초과라고 쓰지 않는다', () => {
    const e = err('unavailable', 503, 'PDF_FAILED', body('PDF_FAILED', 'PDF를 만들지 못했습니다. 화면의 보고서는 계속 볼 수 있습니다.'));
    const text = causeMessage(e, false);
    expect(text).toBe('PDF를 만들지 못했습니다. 화면의 보고서는 계속 볼 수 있습니다. 다시 시도하세요. 계속 실패하면 기간을 나눠 생성해 보세요.');
    expect(text).not.toMatch(/시간|초과/);
    expect(causeTitle(e)).toBe('PDF 생성 실패');
  });
  it('표의 어떤 문장도 시간 초과를 TIMEOUT 외 코드의 원인으로 쓰지 않는다', () => {
    for (const [code, copy] of Object.entries(ERROR_COPY)) {
      if (code === 'TIMEOUT') continue;
      expect(`${copy.what} ${copy.todo}`, code).not.toMatch(/시간 안에|초과/);
    }
  });
  it('저장소 확인 실패 결과는 원문 대신 할 일 문구', () => {
    expect(RESULT_COPY.repoCheck).toBe('저장소에 접근하지 못했습니다. 주소와 GitHub 연결 권한을 확인한 뒤 다시 확인하세요.');
    expect(RESULT_COPY.repoCheck).not.toMatch(/\d{3}|[A-Z]{3,}/);
  });
});

describe('개발자용 기록', () => {
  it('코드·상태·요청 번호는 콘솔에 한 번만 남긴다', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const e = err('notFound', 404, 'PROJECT_NOT_FOUND', body('PROJECT_NOT_FOUND', 'x'));
    reportError(e, '가용 용량 불러오기');
    reportError(e, '가용 용량 불러오기');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[1]).toMatchObject({ status: 404, code: 'PROJECT_NOT_FOUND', requestId: 'req-1' });
    warn.mockRestore();
  });
});

describe('조사 을/를', () => {
  it.each([
    ['가용 용량', '을'], ['검증 결과', '를'], ['이력', '을'], ['Evidence', '를'], ['GitHub 연결', '을'],
    ['TASK-0007', '을'], ['TASK-0002', '를'], ['CP-003', '을'], ['실행 기록', '을'], ['Runner 연결', '을'],
  ])('%s → %s', (word, particle) => {
    expect(objectParticle(word)).toBe(particle);
  });
  it('withObject는 조사를 붙인다', () => {
    expect(withObject('가용 용량')).toBe('가용 용량을');
    expect(withObject('작업 목록')).toBe('작업 목록을');
  });
});

/* ---------------- Codex 3차 리뷰 ---------------- */
import { errorCopy, fieldLabel, lookup, readinessText, taskKeysOf } from '../src/shared/ui/errors.ts';

it.each(['claude', 'codex', 'inputs'])('준비 점검 %s의 그룹 갱신 실패는 고정 안내로 표시한다', key => {
  const detail = `${key === 'inputs' ? '입력 자료를 Agent가 읽을 수 없음: ' : ''}Runner 그룹 갱신 필요: secret-token`;
  const shown = readinessText({ key, status: 'fail', detail });
  expect(shown.result).toBe('Runner 그룹 갱신이 필요합니다.');
  expect(shown.fix).toContain('사용자 서비스 관리자 재시작');
  expect(JSON.stringify(shown)).not.toContain('secret-token');
});

it('준비 점검 입력 오류는 외부 경로를 노출하지 않고 읽기 권한 안내를 표시한다', () => {
  const shown = readinessText({ key: 'inputs', status: 'fail', detail: 'EACCES /private/input.md' });
  expect(shown.result).toBe('입력 자료의 Agent 읽기 권한을 확인하지 못했습니다.');
  expect(JSON.stringify(shown)).not.toContain('/private');
});
import { holdReasonText, issueText } from '../src/features/change/model.ts';
import { deliveryError } from '../src/features/settings/notify/NotifyTab.tsx';
import { errorText } from '../src/features/settings/notify/Connection.tsx';
import { redactText } from '../../api/src/platform/redact.ts';

const PROTO_KEYS = ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf'];

describe('3차 4: 문구 표 조회는 자기 키만(프로토타입 키로 객체·함수가 나오지 않음)', () => {
  it.each(PROTO_KEYS)('%s', (key) => {
    const str = (v: unknown) => { expect(typeof v).toBe('string'); return v as string; };
    expect(lookup({ a: 'x' }, key)).toBeUndefined();
    str(fieldText({ path: 'title', rule: key }));
    str(fieldText({ path: key, rule: key }));
    str(fieldLabel(key));
    str(errorCopy({ code: key as ApiError['code'], kind: 'validation' }).what);
    str(errorCopy({ code: key as ApiError['code'], kind: key as ErrorKind }).what);
    str(readinessText({ key, status: 'fail', detail: 'x' }).result);
    str(issueText({ code: key }));
    str(holdReasonText({ code: key, rule: key, message: '' }));
    str(deliveryError(`${key}:x`));
    str(errorText(key));
    const e = new ApiError('validation', 400, 'VALIDATION_FAILED', { error: { code: 'VALIDATION_FAILED', message: '', fix: '', action: '', requestId: '', details: {}, errors: [{ path: key, rule: key, message: '' }] } } as unknown as ErrorBody);
    str(e.fieldErrors[0]?.message);
    expect(fieldText({ path: 'title', rule: key })).toBe('이 항목을 확인하세요.');
  });
});

describe('3차 1: 필드 경로·의존성 경로의 서버 문자열은 화면에 쓰지 않는다', () => {
  const S = 'q7-sentinel 오류 PROJECT_NOT_FOUND HTTP 404';
  it('필드 이름은 알려진 칸만, 나머지는 「입력 항목」', () => {
    expect(fieldLabel('title')).toBe('제목');
    expect(fieldLabel('/body/overview.doneCond')).toBe('완료 조건');
    expect(fieldLabel(S)).toBe('입력 항목');
    expect(fieldLabel(`ops.0.${S}`)).toBe('입력 항목');
  });
  it('의존성 경로는 Task 키 모양만', () => {
    expect(taskKeysOf(['TASK-0010', S, 'TASK-0011', 7, null])).toEqual(['TASK-0010', 'TASK-0011']);
    expect(taskKeysOf(S)).toEqual([]);
  });
});

describe('3차 2: 준비 점검 warn·fail은 key별 문구 표(원문 ENOENT 등은 화면에 없음)', () => {
  it('실제 Runner 문장 모양 그대로 넣어도 결과·조치는 표 문구', () => {
    const r = readinessText({ key: 'claude', status: 'fail', detail: 'Claude Code CLI 실행 불가: spawn /tmp/x ENOENT', fix: '설치하세요' });
    expect(r).toEqual({ result: 'Claude Code CLI를 실행하지 못했거나 로그인되어 있지 않습니다.', fix: 'Runner PC에서 `claude --version`으로 설치를, `claude auth login`으로 로그인을 확인하세요.' });
    expect(readinessText({ key: 'pg', status: 'warn', detail: 'pg_isready를 실행하지 못함: spawn pg_isready ENOENT' }).result).not.toContain('ENOENT');
    expect(readinessText({ key: 'disk', status: 'fail', detail: '점검 중 오류: EACCES' }).result).toBe('worktree 디스크 여유 공간이 부족하거나 확인하지 못했습니다.');
    expect(readinessText({ key: 'unknown_key', status: 'fail', detail: 'ENOENT' }).result).toBe('점검을 통과하지 못했습니다.');
  });
  it('정상(ok)의 버전·여유 공간, 고정 문장만 만드는 경고(disk·paid_calls)는 그대로', () => {
    expect(readinessText({ key: 'claude', status: 'ok', detail: '버전 2.1.3 · 로그인됨' }).result).toBe('버전 2.1.3 · 로그인됨');
    expect(readinessText({ key: 'disk', status: 'warn', detail: '/home/a 여유 30.0GB', fix: '50GB 이상 확보를 권장합니다.' })).toEqual({ result: '/home/a 여유 30.0GB', fix: '50GB 이상 확보를 권장합니다.' });
  });
});

describe('3차 3: 외부 응답 원문 가림은 서버 redactText와 같은 규칙', () => {
  const REVIEW = [
    ['{"password":"review-secret"}', 'review-secret'], ['{"api_key":"review-key-123"}', 'review-key-123'],
    ['password="review alpha beta" failed', 'alpha beta'], ['--password review-cli-secret', 'review-cli-secret'],
    ['Cookie: session=review-cookie-secret', 'review-cookie-secret'], ['sk-review123456789012345678901', 'sk-review123456789012345678901'],
  ] as const;
  it.each(REVIEW)('%s', (text, secret) => { expect(maskSecrets(text)).not.toContain(secret); });

  it('서버가 가리는 값은 화면에서도 가린다(같은 입력 대조)', () => {
    const corpus = [
      ...REVIEW.map(([t]) => t), 'Authorization: Bearer abc.def.ghi', 'https://u:p4ss@host/x', 'GET /x?token=abc123&y=1', '/bot123456:AAAAAAAAAAAAAAAAAAAAAAAA/send',
      'AWBS_SECRET_KEY=zz9', "secret='quoted value'", 'ghp_abcdefghijklmnopqrstuvwxyz0123', '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----',
      'refresh_token: r-tok-1', 'db_password=pw1 ok', '"x-api-key": "k1"',
    ];
    for (const text of corpus) {
      const server = redactText(text);
      // 서버가 지운 원문 조각(토큰 단위)은 화면 가림 결과에도 없어야 한다
      const removed = text.split(/[\s"'=:&?,;{}/]+/).filter((tok) => tok.length >= 3 && !server.includes(tok));
      const ours = maskSecrets(text);
      for (const tok of removed) expect(ours, `${text} → ${tok}`).not.toContain(tok);
    }
  });
});

/* ---------------- Codex 4차: 준비 점검 key별 문구가 실제 생성 코드의 의미와 맞는가 ---------------- */
import { withRejectionWarnings } from '../../../../agent-runner/src/app.ts';
import { checkCliObservation } from '../../../../agent-runner/src/readiness/checks.ts';

describe('4차: reports는 「서버가 Runner 보고를 거부·보류함」(보고서 저장 공간이 아님)', () => {
  const base = { at: '2026-11-28T00:00:00.000Z', items: [] } as unknown as Parameters<typeof withRejectionWarnings>[0];
  it('실제 withRejectionWarnings 출력(보고 거부)', () => {
    const item = withRejectionWarnings(base, ['보고 거부 1건: 원문 1건, 요약 0건, 고정 0건.', 'warning: 거부 기록 3건을 요약했습니다.']).items.find((i) => i.key === 'reports');
    expect(item?.status).toBe('warn');
    const shown = readinessText(item ?? { key: 'reports', status: 'warn' });
    expect(shown).toEqual({ result: 'Runner 보고 중 서버가 거부하거나 보류한 것이 있습니다.', fix: 'Runner의 보고 보류·거부 기록을 확인하고 원인을 해결하세요.' });
    expect(`${shown.result} ${shown.fix}`).not.toMatch(/저장 공간|저장 폴더|warning/);
  });
  it('실제 withRejectionWarnings 출력(외부 쓰기 권한 대조 대기로 설계 보고 보류)', () => {
    const item = withRejectionWarnings(base, ['설계 보고 보류: 외부 쓰기 권한 대조를 기다립니다 (00000000-0000-4000-8000-000000000001).']).items.find((i) => i.key === 'reports');
    expect(readinessText(item ?? { key: 'reports', status: 'warn' }).result).toBe('Runner 보고 중 서버가 거부하거나 보류한 것이 있습니다.');
  });
  it('거부가 없으면 ok — 생성 문구 그대로', () => {
    const item = withRejectionWarnings(base, []).items.find((i) => i.key === 'reports');
    expect(readinessText(item ?? { key: 'reports', status: 'ok' })).toEqual({ result: '보고 거부 기록 없음', fix: '' });
  });
});

describe('4차: 다른 key의 경고 문구도 생성 코드 의미와 맞는다', () => {
  it('obs: 실제 checkCliObservation의 미검증 경고는 고정 문장이라 detail 그대로', () => {
    const c = checkCliObservation([{ agent: 'Claude', model: 'opus', options: 'high' }] as never, [], new Map([['Claude', '2.1.3']]) as never, '참고: x');
    expect(c.status).toBe('warn');
    expect(readinessText({ key: 'obs', ...c }).result).toBe(c.detail);
  });
  it('repo는 작업 폴더 잠금(/proc·flock) 점검 — 저장소 접근 문구가 아니다', () => {
    const r = readinessText({ key: 'repo', status: 'fail', detail: '/proc를 읽을 수 없어 작업 폴더 잠금을 확인할 수 없음' });
    expect(r.result).toContain('작업 폴더 잠금');
    expect(r.result).not.toContain('저장소');
  });
  it('pg warn은 연결 실패가 아니라 점검 불가(주소 미설정·pg_isready 없음)', () => {
    expect(readinessText({ key: 'pg', status: 'warn', detail: '점검할 PostgreSQL 주소가 설정되지 않음' }).result).toBe('PostgreSQL 연결을 점검하지 못했습니다.');
    expect(readinessText({ key: 'pg', status: 'fail', detail: 'x:5432 연결 불가: refused' }).result).toBe('PostgreSQL에 연결하지 못했습니다.');
  });
  it('gh·lfs warn은 「CLI 없음」, claude·codex warn은 「로그인 상태 확인 불가」', () => {
    expect(readinessText({ key: 'gh', status: 'warn', detail: 'GitHub CLI(gh) 없음: spawn gh ENOENT' }).result).toBe('GitHub CLI(gh)를 실행하지 못했습니다.');
    expect(readinessText({ key: 'lfs', status: 'warn', detail: 'git-lfs 없음: x' }).result).toBe('git-lfs를 실행하지 못했습니다.');
    expect(readinessText({ key: 'claude', status: 'warn', detail: '버전 2.1.3 · 로그인 상태를 읽지 못함: ENOENT' }).result).toBe('Claude Code CLI의 로그인 상태를 확인하지 못했습니다.');
    expect(readinessText({ key: 'codex', status: 'warn', detail: '버전 1 · 로그인 상태 확인 실패: x' }).result).toBe('Codex CLI의 로그인 상태를 확인하지 못했습니다.');
  });
  it('모든 key의 fail은 표 문구(runCheck 예외 원문 「점검 중 오류: …」가 나오지 않음)', () => {
    for (const key of ['claude', 'codex', 'git', 'node', 'pnpm', 'pg', 'repo', 'disk', 'subs', 'obs', 'gh', 'lfs', 'font', 'render', 'reports', 'paid_calls']) {
      const r = readinessText({ key, status: 'fail', detail: '점검 중 오류: spawn x ENOENT' });
      expect(`${r.result} ${r.fix}`, key).not.toContain('ENOENT');
      expect(r.result, key).not.toBe('점검을 통과하지 못했습니다.');
    }
  });
});
