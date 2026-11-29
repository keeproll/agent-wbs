import type { Pool } from '@awbs/db';
import { expect, test } from 'vitest';
import { gradesCommand, parseGrades } from '../src/platform/grades-cli.ts';

// B-2: 관측 등급 관리 명령의 인수 검사. DB에 접근하기 전에 끝난다.
const unusedPool = {} as Pool;
const OPTIONS = '-p --output-format stream-json --verbose --disallowedTools Agent,Task';
const full = ['--cli', 'Claude', '--version', '3.2.1', '--model', 'claude-opus-5-5', '--options', OPTIONS];

test.each([
  [], ['show'], ['list', '--grade', 'verified'], ['set'], ['set', '--grade', 'verified'],
  ['set', '--current', 'Claude'], ['set', '--current', 'claude', '--grade', 'verified'],
  ['set', '--current', 'Claude', '--grade', 'ok'], ['set', '--current', 'Claude', ...full.slice(0, 2), '--grade', 'verified'],
  ['set', ...full.slice(0, 6), '--grade', 'verified'], ['set', ...full, '--grade', 'verified', '--grade', 'partial'],
  ['set', ...full, '--grade'], ['set', '--cli', 'Claude', '--version', ' 3.2.1', '--model', 'm', '--options', 'o', '--grade', 'verified'],
  ['set', '--cli', 'Claude', '--version', '3\n2', '--model', 'm', '--options', 'o', '--grade', 'verified'],
  ['set', '--cli', 'Claude', '--version', '', '--model', 'm', '--options', 'o', '--grade', 'verified'],
  ['unset', ...full, '--grade', 'verified'], ['unset', ...full, '--notes', 'x'], ['set', ...full, '--grade', 'verified', '--unknown', 'x'],
].map(args => ({ args })))('잘못된 인수 $args는 DB에 접근하기 전에 거부한다', async ({ args }) => {
  await expect(gradesCommand(unusedPool, args, () => undefined)).rejects.toThrow();
});

test('옵션 문자열은 -로 시작해도 다음 인수 하나를 그대로 받는다', () => {
  expect(parseGrades(['set', ...full, '--grade', 'partial', '--notes', 'M8-04 꺼짐 조합'])).toEqual({
    command: 'set', grade: 'partial', notes: 'M8-04 꺼짐 조합', key: { cli: 'Claude', version: '3.2.1', model: 'claude-opus-5-5', options: OPTIONS },
  });
  expect(parseGrades(['unset', '--current', 'Codex'])).toEqual({ command: 'unset', current: 'Codex', notes: '' });
  expect(parseGrades(['list'])).toEqual({ command: 'list', notes: '' });
});
