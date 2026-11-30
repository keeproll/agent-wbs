import { describe, expect, it } from 'vitest';
import { INTERRUPT_CAUSES, interruptCopy } from '../../src/domain/attempt-interrupt.ts';

// 2026-11-30 운영: 화면에 「중단 사유 — error」만 보였다. 코드값 대신 원인·할 일 문장을 보인다.
describe('중단 사유 문장(interruptCopy)', () => {
  it('원인(GitHub 인증 실패)이 있으면 사유보다 원인 문장을 쓴다', () => {
    const copy = interruptCopy('error', 'github_auth');
    expect(copy.what).toContain('GitHub 인증에 실패');
    expect(copy.next).toContain('설정 → GitHub 연결');
  });

  it('원인이 없으면 사유 문장, 모르는 값이면 일반 문장을 쓰고 어떤 경우에도 코드값을 돌려주지 않는다', () => {
    expect(interruptCopy('reboot').what).toContain('재부팅');
    expect(interruptCopy('error', null).what).toContain('오류로 멈췄습니다');
    for (const value of ['error', 'reboot', 'power_off', 'usage_limit', 'host_changed', 'unknown', 'manual', 'weird_code', null, '__proto__']) {
      const copy = interruptCopy(value);
      expect(`${copy.what} ${copy.next}`).not.toMatch(/\b(error|reboot|power_off|usage_limit|host_changed|unknown|manual|weird_code|__proto__)\b/);
    }
    for (const cause of INTERRUPT_CAUSES) expect(`${interruptCopy('error', cause).what} ${interruptCopy('error', cause).next}`).not.toContain(cause);
  });

  it('PC가 바뀐 중단은 작업 폴더를 이어 쓴다고 약속하지 않는다(서로 다른 안내가 섞이지 않는다)', () => {
    const copy = interruptCopy('host_changed');
    expect(copy.next).toContain('이전 PC의 작업 폴더는 이어 쓰지 못합니다');
    expect(copy.next).not.toContain('그대로 이어 씁니다');
    expect(copy.next).toContain('유료 호출');
  });

  it('재개가 유료 호출로 Agent를 다시 실행한다는 사실을 할 일에 적는다(조사 결과)', () => {
    expect(interruptCopy('error', 'github_auth').next).toContain('유료 호출');
  });
});
