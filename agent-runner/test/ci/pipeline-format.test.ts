import { expect, test } from 'vitest';
import assert from 'node:assert/strict';
import { parsePipeline, PIPELINE_FORMAT_GUIDE, PIPELINE_SKELETON } from '../../src/ci/pipeline.ts';

test('문법 오류 문장에는 줄 번호와 우리 안내만 남기고 원문·영어·캐럿 줄을 넣지 않는다', () => {
  const secret = 'ghp_FAKE_PIPELINE_SYNTAX_SECRET';
  assert.throws(() => parsePipeline(`version: 1\nstages:\n  secret: "${secret}" trailing\n`), (error: unknown) => {
    assert(error instanceof Error);
    expect(error.message).toBe('3행 · 문서 전체: YAML 문법 오류입니다. 들여쓰기·괄호·따옴표를 확인하세요.');
    expect(error.message).not.toMatch(/ghp_|\n|\^|Unexpected/);
    assert(error.cause instanceof Error);
    expect(error.cause.message).toContain(secret);
    return true;
  });
});

test('허용하지 않는 긴 키는 40자로 줄이고 전체 오류 문장은 900자 이내로 제한한다', () => {
  const key = 'x'.repeat(100_000);
  assert.throws(() => parsePipeline(`version: 1\n? ${key}\n: true\n`), (error: unknown) => {
    assert(error instanceof Error);
    expect(error.message.length).toBeLessThanOrEqual(900);
    expect(error.message).toContain(`2행 · ${'x'.repeat(39)}…: 허용하지 않는 키`);
    expect(error.message).not.toContain('x'.repeat(40));
    return true;
  });
  const definition = parsePipeline(PIPELINE_SKELETON);
  definition.stages.task.push(...Array.from({ length: 100 }, (_, i) => ({ name: `extra-${i}`, argv: ['true'] as [string] })));
  assert.throws(() => parsePipeline(JSON.stringify(definition)), (error: unknown) => {
    assert(error instanceof Error);
    expect(error.message.length).toBeLessThanOrEqual(900);
    expect(error.message).toContain('정확히 6개여야 합니다');
    expect(error.message).toMatch(/…$/);
    return true;
  });
});

test.each([
  ['다른 최상위 키', 'version: 1\ndefinitionRef: main\n', /2행 · definitionRef: 허용하지 않는 키.*version, stages/],
  ['필수 키 없음', 'version: 1\n', /문서 전체: 필수 키 stages/],
  ['버전', PIPELINE_SKELETON.replace('version: 1', 'version: 2'), /version: 숫자 1/],
  ['단계 묶음이 목록', 'version: 1\nstages:\n  - id: task\n', /2행.*stages:.*객체/],
  ['다른 단계 키', PIPELINE_SKELETON.replace('  task:', '  tasks:'), /stages.tasks: 허용하지 않는 키/],
  ['단계 순서', PIPELINE_SKELETON.replace('name: install', 'name: custom'), /stages.task.0.name: ① Task 검사.*install → typecheck.*현재: custom/],
  ['중복 단계', PIPELINE_SKELETON.replace('name: typecheck', 'name: install'), /stages.task.1.name:.*install.*중복/],
  ['셸 문자열', PIPELINE_SKELETON.replace('argv: ["agentwbs:undefined"]', 'argv: pnpm install'), /stages.task.0.argv: ① Task 검사의 install:.*문자열 배열/],
  ['빈 명령', PIPELINE_SKELETON.replace('argv: ["agentwbs:undefined"]', 'argv: [""]'), /stages.task.0.argv:.*명령은 비울 수 없고/],
  ['문자열 아닌 인자', PIPELINE_SKELETON.replace('argv: ["agentwbs:undefined"]', 'argv: [pnpm, 1]'), /stages.task.0.argv:.*문자열 배열/],
  ['다른 단계 필드', PIPELINE_SKELETON.replace('name: install', 'name: install\n      retry: true'), /stages.task.0.retry: 허용하지 않는 키/],
  ['선택 필드 위치', PIPELINE_SKELETON.replace('name: install', 'name: install\n      budgetsMs: {api: 100}'), /stages.task.0.budgetsMs: 허용하지 않는 키/],
  ['문법 오류', 'version: 1\nstages: [\n', /\d+행 · 문서 전체: YAML 문법/],
  ['중복 키', 'version: 1\nversion: 1\n', /2행 · 문서 전체: YAML 문법/],
  ['별칭', PIPELINE_SKELETON.replace('version: 1', 'version: &v 1').replace('name: install', 'name: *v'), /별칭\(\*\)은 사용할 수 없습니다/],
])('%s의 위치와 수정 이유를 알려 준다', (_, source, message) => {
  expect(() => parsePipeline(source)).toThrow(message);
});

test('야간 선택 필드의 잘못된 항목을 정확히 알려 주고, 다른 단계의 자유로운 이름·순서는 유지한다', () => {
  const definition = parsePipeline(PIPELINE_SKELETON);
  const night = definition.stages.night[0];
  assert(night);
  night.budgetsMs = { 'GET /api/tasks': 0 };
  expect(() => parsePipeline(JSON.stringify(definition))).toThrow(/stages.night.0.budgetsMs.GET \/api\/tasks:.*1~600000/);
  delete night.budgetsMs;
  night.screens = { home: { page: 'src/home.html', ready: '#home' } };
  expect(() => parsePipeline(JSON.stringify(definition))).toThrow(/stages.night.0.screens.home:.*prototype\/uiux/);
  assert(night.screens.home);
  night.screens.home.page = 'prototype/uiux/home.html';
  definition.stages.int = [{ name: 'smoke', argv: ['node', 'smoke.js'] }];
  expect(parsePipeline(JSON.stringify(definition))).toEqual(definition);
});

// 2026-12-03 TASK-0001 QA FAIL: Planning 명세가 형식 밖 요구(「대조 안 함은 통과 아님」·재시도·commit status를 키로 기입)를 만들었다.
// Planning 초안·개발·QA가 함께 받는 형식 안내에 Runner의 단계 상태와 고정값을 적는다.
test('형식 안내는 단계 상태(pass·fail·skip)와 「대조 안 함」 기록, Runner 고정값을 알린다', () => {
  expect(PIPELINE_FORMAT_GUIDE).toContain('Runner의 단계 상태는 pass·fail·skip뿐이다. 앱·계약이 아직 없어 대조할 수 없는 단계는 종료 코드 0과 로그의 「대조 안 함 — 사유」로 남기며 pass로 기록된다. 대상이 생긴 뒤에도 실제 명령이 없으면 실패해야 한다.');
  expect(PIPELINE_FORMAT_GUIDE).toContain('재시도 횟수, commit status 이름(agentwbs/task·int·night·deploy), 결과 보고 API, 근거 보관 기간, ④의 health·스크린샷 확인은 Runner 고정값이라 정의에 키로 넣지 않는다(주석만 가능).');
});
