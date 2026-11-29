import { expect, test } from 'vitest';
import { cleanupLabel, failureCopy } from '../src/features/project/ResetHistory.tsx';

// 2026-11-29 운영: 「정리 실패 — 다시 연결되면 재시도」만 보여 무엇을 고쳐야 할지 알 수 없었다.
// 교차 리뷰 #3: 이유는 서버 원문이 아니라 갈래 → 문구 표로만 보인다(내부 코드·HTTP 숫자 금지).
test('정리 실패는 갈래별 문구·시도 횟수·자동 재시도를 보이고, 원문·코드는 보이지 않는다', () => {
  const label = cleanupLabel({ runnerCleanupStatus: 'failed', finishedAt: null, cleanupAttempts: 72, cleanupFailureKinds: ['github_auth'] });
  expect(label).toBe('정리 실패(72회 시도) — GitHub 저장소 인증에 실패했습니다. 설정의 GitHub 연결과 저장소 접근 권한을 확인하세요. Runner가 자동으로 다시 시도합니다.');
  const contact = cleanupLabel({ runnerCleanupStatus: 'failed', finishedAt: null, cleanupAttempts: 2, cleanupFailureKinds: ['wbs_contact'] });
  expect(contact).not.toMatch(/EPOCH_MISMATCH|409|registerGithubKey|[A-Z]{3,}_[A-Z]/);
  expect(cleanupLabel({ runnerCleanupStatus: 'failed', finishedAt: null, cleanupAttempts: 0, cleanupFailureKinds: [] })).toBe('정리 실패 — Runner가 자동으로 다시 시도합니다.');
  expect(cleanupLabel({ runnerCleanupStatus: 'pending', finishedAt: null })).toBe('정리 대기 — 다시 연결되면 실행');
});

test('모르는 갈래·상속 키는 일반 안내로 바꾸고 같은 문구를 겹치지 않는다', () => {
  expect(failureCopy(['__proto__', 'toString', 'NEW_KIND', 'unknown'])).toBe('원인을 분류하지 못했습니다. Runner 로그를 확인하세요.');
  expect(failureCopy(['network', 'network'])).toBe('원격 저장소에 연결하지 못했습니다. 이 PC의 네트워크를 확인하세요.');
});
