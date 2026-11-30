import { expect, test } from 'vitest';
import { gitFailure } from '../../src/git/repository.ts';

// 2026-11-29 운영: 「git 작업이 실패했습니다」만 남아 초기화 정리 실패 원인(private 저장소 인증 누락)을 알 수 없었다.
test('git 실패 문구는 하위 명령·종료 코드·원인 분류만 담고 원문(URL·인증 정보)은 내보내지 않는다', () => {
  const auth = gitFailure(['fetch', '--prune', '--', 'https://x-access-token:SECRET@github.com/o/r'], 128,
    "fatal: could not read Username for 'https://github.com': terminal prompts disabled");
  expect(auth).toBe('git fetch 실패(종료 코드 128): 원격 저장소 인증 실패 — GitHub 연결·토큰과 저장소 접근 권한을 확인하세요.');
  expect(auth).not.toContain('SECRET');
  expect(gitFailure(['fetch'], 128, 'fatal: unable to access: Could not resolve host: github.com')).toContain('연결하지 못함');
  expect(gitFailure(['rev-parse', '--verify', 'x'], 1, 'fatal: Needed a single revision')).toBe('git rev-parse 실패(종료 코드 1). 저장소·커밋·도구 설치를 확인하세요.');
  expect(gitFailure(['--weird'], null, '')).toBe('git 실패(신호로 종료). 저장소·커밋·도구 설치를 확인하세요.');
});

// Codex 리뷰 P2-3: Git LFS의 인증 거절도 「인증 실패」로 분류하고, `-c 이름=값`으로 시작하는 명령도 이름을 바르게 적는다.
test('Git LFS 인증 거절 문구는 인증 실패이고 명령 이름은 git lfs다(원문은 내보내지 않는다)', () => {
  const text = gitFailure(['-c', 'remote.origin.url=https://github.com/o/r', 'lfs', 'fetch', 'origin', 'x'], 2,
    "batch response: Authentication required: Authorization error: https://github.com/o/r.git/info/lfs/objects/batch\nCheck that you have proper access to the repository");
  expect(text).toBe('git lfs 실패(종료 코드 2): 원격 저장소 인증 실패 — GitHub 연결·토큰과 저장소 접근 권한을 확인하세요.');
  expect(text).not.toContain('github.com/o/r');
});
