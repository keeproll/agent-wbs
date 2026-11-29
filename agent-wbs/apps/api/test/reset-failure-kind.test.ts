import { expect, test } from 'vitest';
import { CLEANUP_FAILURE_KINDS, cleanupFailureKind } from '../src/reset/service.ts';
import { OPERATIONS } from '@awbs/shared/api';

// 교차 리뷰 2026-11-29 #3: 화면은 정리 실패 갈래만 문구 표로 보인다. 갈래는 Runner 결과 항목 이름(구조화 값)에서만 정한다.
test('Runner 정리 결과 항목 이름 → 실패 갈래(원문 detail은 보지 않는다)', () => {
  expect(cleanupFailureKind('external:blocked')).toBe('external_write_blocked');
  expect(['git:auth', 'git:network', 'wbs:api', 'hold:job-1', 'git:open', 'github:repo', 'github', 'git:push', 'git:cleanup', 'planning:local', 'payload', 'cleanup', '__proto__']
    .map(cleanupFailureKind)).toEqual(['github_auth', 'network', 'wbs_contact', 'process_running', 'repository_mismatch', 'repository_mismatch', 'github_setup', 'revert_push', 'local_files', 'local_files', 'invalid_command', 'unknown', 'unknown']);
});

test('응답 스키마의 갈래 목록이 서버 분류 목록과 같다', () => {
  const schema = OPERATIONS.find((op) => op.id === 'listResets')?.responses[200] as { properties: { items: { items: { properties: { cleanupFailureKinds: { items: { anyOf?: { const: string }[]; enum?: string[] } } } } } } };
  const kinds = schema.properties.items.items.properties.cleanupFailureKinds.items;
  expect(kinds.anyOf?.map((k) => k.const) ?? kinds.enum).toEqual([...CLEANUP_FAILURE_KINDS]);
});
