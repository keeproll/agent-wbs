import { expect, test } from 'vitest';
import { cleanupLabel } from '../src/features/project/ResetHistory.tsx';

// 2026-11-29 운영: 「정리 실패 — 다시 연결되면 재시도」만 보여 Runner가 연결돼 있는데도 무엇을 고쳐야 할지 알 수 없었다.
test('정리 실패는 Runner가 보고한 이유·시도 횟수와 자동 재시도를 함께 보여 준다', () => {
  expect(cleanupLabel({ runnerCleanupStatus: 'failed', finishedAt: null, cleanupAttempts: 72,
    cleanupFailure: 'cleanup: git fetch 실패(종료 코드 128): 원격 저장소 인증 실패 — GitHub 연결·토큰과 저장소 접근 권한을 확인하세요.' }))
    .toBe('정리 실패(72회 시도) — 이유: cleanup: git fetch 실패(종료 코드 128): 원격 저장소 인증 실패 — GitHub 연결·토큰과 저장소 접근 권한을 확인하세요. · Runner가 자동으로 다시 시도합니다');
  expect(cleanupLabel({ runnerCleanupStatus: 'failed', finishedAt: null, cleanupAttempts: 0, cleanupFailure: null })).toBe('정리 실패 — Runner가 자동으로 다시 시도합니다');
  expect(cleanupLabel({ runnerCleanupStatus: 'pending', finishedAt: null })).toBe('정리 대기 — 다시 연결되면 실행');
});
