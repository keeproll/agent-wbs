import { expect, test } from 'vitest';
import { DEFAULT_SUBAGENTS_ENABLED, RUNNER_BLOCKS_SUBAGENTS } from '../src/policy/subagents-enabled.ts';
// Runner 쪽 실제 코드(FIX-S 리뷰 1). 시험 안에서만 가져와 서버 값과 대조한다.
import { SUBAGENT_BLOCK_REASON } from '../../../../agent-runner/src/cli/args.ts';

test('서버의 「Runner가 하위 Agent를 막음」 값은 Runner의 차단 사유 목록과 같다', () => {
  const blocked = Object.keys(SUBAGENT_BLOCK_REASON);
  expect(RUNNER_BLOCKS_SUBAGENTS).toBe(blocked.length > 0);
  if (RUNNER_BLOCKS_SUBAGENTS) expect(blocked.sort()).toEqual(['Claude', 'Codex']);
});

test('전역 하위 Agent 사용의 서버 기본값은 꺼짐이다(Runner 기본 꺼짐과 같다)', () => {
  expect(DEFAULT_SUBAGENTS_ENABLED).toBe(false);
});
