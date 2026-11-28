/**
 * 화면 오류 문구(shared/ui/errors.ts) — 코드값·상태 숫자를 화면에 쓰지 않고, 무엇이 안 됐는지와 할 일을 쓴다(owner 2026-11-28).
 */
import { describe, expect, it, vi } from 'vitest';
import { ERROR_CODES } from '@awbs/shared/api';
import { ApiError, type ErrorKind } from '../src/shared/api/client.ts';
import type { ErrorBody } from '../src/shared/api/contract.ts';
import { causeMessage, causeTitle, cleanServerText, ERROR_COPY, fieldText, hasCodeText, loadFailMessage, objectParticle, reportError, RESULT_COPY, withObject } from '../src/shared/ui/errors.ts';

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
        expect(hasCodeText(text), code).toBe(false);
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

describe('서버 오류 본문은 화면에 붙이지 않는다(Codex 리뷰 1·4)', () => {
  it('표 문장이 항상 바탕이고, 입력 오류·상태 거부의 서버 이유는 문구 규칙을 통과한 한글 문장만 덧붙인다', () => {
    const e = err('validation', 400, 'VALIDATION_FAILED', body('VALIDATION_FAILED', '완료 조건은 비워 둘 수 없습니다.', '완료 조건을 입력하세요.'));
    expect(causeMessage(e)).toBe('서버가 입력값을 받아들이지 않았습니다. 완료 조건은 비워 둘 수 없습니다. 완료 조건을 입력하세요. 입력한 내용은 화면에 그대로 남아 있습니다. 표시된 항목을 고친 뒤 다시 저장하세요.');
    // 404·5xx는 서버 문장을 쓰지 않는다
    expect(loadFailMessage(err('notFound', 404, 'PROJECT_NOT_FOUND', body('PROJECT_NOT_FOUND', '프로젝트를 찾을 수 없습니다.'))))
      .toBe('아직 등록된 프로젝트가 없습니다. 프로젝트 메뉴에서 먼저 프로젝트를 등록하세요.');
    expect(causeMessage(err('server', 500, 'INTERNAL', body('INTERNAL', '디스크가 가득 찼습니다.')), false)).not.toContain('디스크');
  });

  it('밑줄 없는 코드(INTERNAL·TIMEOUT)가 든 서버 문장도 화면에 나오지 않는다', () => {
    const e = err('rejected', 409, 'INVALID_TRANSITION', body('INVALID_TRANSITION', 'INTERNAL', 'TIMEOUT'));
    const text = causeMessage(e, false);
    expect(text).toBe('지금 상태에서는 이 작업을 할 수 없습니다. 화면을 새로 불러와 최신 상태를 확인한 뒤 다시 하세요.');
    expect(hasCodeText('INTERNAL TIMEOUT')).toBe(true);
    expect(hasCodeText('UNAVAILABLE')).toBe(true);
    expect(hasCodeText('서버 오류가 났습니다')).toBe(false);
  });

  it('cleanServerText: 코드·상태 숫자·알려진 코드 낱말·한글 아닌 문장은 버린다', () => {
    expect(cleanServerText('CLAIM_REJECTED: lease held')).toBeNull();
    expect(cleanServerText('요청 실패 (404)')).toBeNull();
    expect(cleanServerText('INTERNAL')).toBeNull();
    expect(cleanServerText('제목은 INTERNAL 오류')).toBeNull();
    expect(cleanServerText('lease held')).toBeNull();
    expect(cleanServerText('2026-11-28 07:00에 다시 생성합니다.')).toBe('2026-11-28 07:00에 다시 생성합니다.');
  });

  it('ApiError.message·fieldErrors는 이미 정리된 화면 문장이다(어디서 그려도 코드가 새지 않게)', () => {
    const e = err('validation', 400, 'VALIDATION_FAILED', {
      error: { code: 'VALIDATION_FAILED', message: 'VALIDATION_FAILED (400)', action: '', fix: '', requestId: 'r', details: {},
        errors: [
          { path: 'title', rule: 'required', message: 'VALIDATION_FAILED (400): 제목을 입력하세요.' },
          { path: 'email', rule: 'format', message: '이메일 형식이 아닙니다.' },
          { path: 'x', rule: 'custom', message: 'bad value' },
        ] },
    } as unknown as ErrorBody);
    expect(e.message).toBe('서버가 입력값을 받아들이지 않았습니다.');
    expect(e.fieldErrors.map((f) => f.message)).toEqual(['값을 입력하세요.', '이메일 형식이 아닙니다.', '이 항목을 확인하세요.']);
    expect(e.fieldErrors.map((f) => f.path)).toEqual(['title', 'email', 'x']);
    expect(fieldText({ rule: 'maxLength', message: 'TIMEOUT' })).toBe('너무 깁니다. 줄여서 입력하세요.');
  });

  it('서버 오류(500)·연결 실패는 원본 문구(P L6847–6848)에서 코드만 뺀 문장', () => {
    expect(causeMessage(err('server', 500, 'INTERNAL'))).toBe('서버에서 요청을 처리하지 못했습니다. 입력한 내용은 화면에 그대로 남아 있습니다. 잠시 후 다시 시도하세요. 계속 실패하면 서버 로그를 확인해야 합니다.');
    expect(causeMessage(err('network', null, 'NETWORK_ERROR'))).toBe('Agent WBS 서버에 연결할 수 없습니다(응답 없음). 입력한 내용은 화면에 그대로 남아 있습니다. 연결이 복구되면 다시 시도하세요.');
    expect(causeTitle(err('timeout', null, 'TIMEOUT'))).toBe('서버에 연결할 수 없음');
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
    expect(hasCodeText(RESULT_COPY.repoCheck)).toBe(false);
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
