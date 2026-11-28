/**
 * 화면 오류 문구(shared/ui/errors.ts) — 코드값·상태 숫자를 화면에 쓰지 않고, 무엇이 안 됐는지와 할 일을 쓴다(owner 2026-11-28).
 */
import { describe, expect, it, vi } from 'vitest';
import { ERROR_CODES } from '@awbs/shared/api';
import { ApiError, type ErrorKind } from '../src/shared/api/client.ts';
import type { ErrorBody } from '../src/shared/api/contract.ts';
import { causeMessage, causeTitle, cleanServerText, ERROR_COPY, loadFailMessage, objectParticle, reportError, withObject } from '../src/shared/ui/errors.ts';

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

describe('서버 문장', () => {
  it('입력 오류·상태 거부는 서버의 구체적인 이유를 쓰고, 입력 유지 안내를 붙인다', () => {
    const e = err('validation', 400, 'VALIDATION_FAILED', body('VALIDATION_FAILED', '완료 조건은 비워 둘 수 없습니다.', '완료 조건을 입력하세요.'));
    expect(causeMessage(e)).toBe('완료 조건은 비워 둘 수 없습니다. 완료 조건을 입력하세요. 입력한 내용은 화면에 그대로 남아 있습니다.');
  });

  it('서버 문장에 코드·상태 숫자가 섞이면 쓰지 않고 표 문구를 쓴다', () => {
    const e = err('rejected', 409, 'CLAIM_REJECTED', body('CLAIM_REJECTED', 'CLAIM_REJECTED: lease held'));
    const text = causeMessage(e, false);
    expect(text).toBe('다른 실행이 이미 이 작업을 맡았거나 지금은 맡을 수 없습니다. 화면을 새로 불러와 최신 상태를 확인한 뒤 다시 하세요.');
    expect(cleanServerText('요청 실패 (404)')).toBeNull();
    expect(cleanServerText('2026-11-28 07:00에 다시 생성합니다.')).toBe('2026-11-28 07:00에 다시 생성합니다.');
  });

  it('서버 오류(500)·응답 없음·연결 실패는 원본 문구(P L6847–6848)에서 코드만 뺀 문장', () => {
    expect(causeMessage(err('server', 500, 'INTERNAL'))).toBe('서버에서 요청을 처리하지 못했습니다. 입력한 내용은 화면에 그대로 남아 있습니다. 잠시 후 다시 시도하세요. 계속 실패하면 서버 로그를 확인해야 합니다.');
    expect(causeMessage(err('network', null, 'NETWORK_ERROR'))).toBe('Agent WBS 서버에 연결할 수 없습니다(응답 없음). 입력한 내용은 화면에 그대로 남아 있습니다. 연결이 복구되면 다시 시도하세요.');
    expect(causeTitle(err('timeout', null, 'TIMEOUT'))).toBe('서버에 연결할 수 없음');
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
