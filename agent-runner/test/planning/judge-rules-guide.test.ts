import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { planningAgents } from '../../src/planning/cli.ts';

/*
 * 분할 규칙 판단(judgeRules) 질문 방향 고정(2026-11-30 운영 초안 r1 사고).
 * 규칙 키 이름(revert·contract·refactor)만 넘기자 두 Agent가 「되돌리는 작업인가?」처럼 뒤집어 읽고
 * 모두 not_met이라고 답해 초기 WBS 승인이 보류됐다. 요청 본문에 가이드 §5.2-1 규칙 표 문구와 met/not_met의 뜻을 넣는다.
 */
const reply = (text: string) => ({ code: 0, stderr: '', stdout: `${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text })}\n` });

async function ask(rules: string[]) {
  const prompts: string[] = [];
  const agents = planningAgents(async (_agent, prompt) => {
    prompts.push(prompt);
    return reply(JSON.stringify(rules.map((rule) => ({ target: 'T1', rule, result: 'met', basis: '근거' }))));
  });
  await agents.Claude.judgeRules({ jobId: 'job-1', rules: rules as never, subjects: [{ target: 'T1', content: { title: '작업' } }] });
  const prompt = prompts[0] ?? '';
  const at = prompt.lastIndexOf('\n요청: ');
  const schemaAt = prompt.indexOf('출력 계약: ');
  return {
    prompt,
    request: JSON.parse(prompt.slice(at + '\n요청: '.length)) as Record<string, unknown>,
    schema: JSON.parse(prompt.slice(schemaAt + '출력 계약: '.length, at)) as { items: { properties: { result: { description?: string; enum: string[] }; basis: { description?: string } } } },
  };
}

const GUIDE = {
  question: '각 Task가 아래 분할 기준을 지키는지 판단하세요. 규칙 이름(revert·contract·refactor)은 식별자일 뿐이며, 「되돌리는 작업인가」「계약을 바꾸는 작업인가」「리팩터링 작업인가」라는 질문이 아닙니다.',
  basisStyle: 'basis에는 규칙 키(revert·contract·refactor)나 met·not_met 같은 코드값 대신 화면의 규칙 이름(예: 「혼자 되돌릴 수 있음」)과 「충족」「불충족」을 쓰세요. 명령 이름(git revert 등)과 파일 경로는 그대로 써도 됩니다.',
  relations: 'subjects의 relations.tasks에는 상대 Task의 target 참조가 있습니다. relationTasks 공통 표에서 target을 찾으세요. contentRef가 있으면 그 값과 target이 같은 subjects의 content를 읽고, content가 있으면 그 본문을 읽으세요. 작업 묶음·유형·상태도 공통 표에서 확인하세요. 관계 정보가 없는 옛 요청은 관계가 없다고 단정하지 마세요.',
  result: {
    met: '이 Task가 그 기준을 지킨다 — 나눌 필요가 없다',
    not_met: '이 Task가 그 기준을 지키지 않는다 — 「위반 예 → 나누는 방법」처럼 나눠야 한다',
  },
  rules: [
    { rule: 'revert', no: 5, criterion: '혼자 되돌릴 수 있음', definition: '커밋 하나로 되돌려도 다른 Task가 깨지지 않음', violation: '공통 코드와 사용처를 같이 수정 → 공통 부분 선행 Task' },
    { rule: 'contract', no: 7, criterion: '공유 계약 변경은 따로', definition: '공통 타입 · DB 스키마 · API 계약 변경은 그것만 하는 선행 Task로', violation: '구현하며 API 응답 형식 변경 → 계약 변경 Task 선행' },
    { rule: 'refactor', no: 9, criterion: '정리와 기능 변경은 따로', definition: '리팩터링은 선행 Task로 분리', violation: '기능 추가하며 구조 정리 → 정리 Task 선행' },
  ],
};

test('judgeRules 요청 본문에 규칙 5·7·9 정의와 met/not_met의 뜻이 그대로 들어간다(스냅샷)', async () => {
  const { request, prompt } = await ask(['revert', 'contract', 'refactor']);
  expect(request).toEqual({
    jobId: 'job-1', rules: ['revert', 'contract', 'refactor'], subjects: [{ target: 'T1', content: { title: '작업' } }],
    ruleGuide: { ...GUIDE, rules: [expect.objectContaining(GUIDE.rules[0] ?? {}), ...GUIDE.rules.slice(1)] },
  });
  expect(prompt).toContain('ruleGuide가 있으면 그 정의대로 판단하세요');
  expect(JSON.stringify(request)).toContain('선행·후행 관계가 있다는 사실만으로 불충족은 아닙니다');
});

test('출력 계약의 result에도 met = 기준을 지킨다는 뜻을 적는다', async () => {
  const { schema } = await ask(['revert']);
  expect(schema.items.properties.result.enum).toEqual(['met', 'not_met']);
  expect(schema.items.properties.result.description).toBe('met = 이 Task가 그 기준을 지킨다(나눌 필요 없음). not_met = 지키지 않는다(나눠야 한다).');
  // Codex 재리뷰: 화면은 근거 속 규칙 키를 일반 단어와 구분할 수 없어 바꾸지 않는다. 근거를 처음부터 화면 이름으로 쓰게 한다.
  expect(schema.items.properties.basis.description).toBe('basis에는 규칙 키(revert·contract·refactor)나 met·not_met 같은 코드값 대신 화면의 규칙 이름(예: 「혼자 되돌릴 수 있음」)과 「충족」「불충족」을 쓰세요. 명령 이름(git revert 등)과 파일 경로는 그대로 써도 됩니다.');
});

test('켜진 규칙만 물으면 그 규칙의 정의만 넣는다', async () => {
  const { request } = await ask(['contract']);
  expect((request.ruleGuide as typeof GUIDE).rules.map((r) => r.rule)).toEqual(['contract']);
});

test('정의 문구는 설계 가이드 §5.2-1 규칙 표·원본 화면 SPLIT_RULES의 줄과 같다', () => {
  const doc = readFileSync(new URL('../../../prototype/docs/Agent-WBS-설계의도-및-구현가이드.md', import.meta.url), 'utf8');
  for (const r of GUIDE.rules) expect(doc).toContain(`| ${String(r.no)} | ${r.criterion} | Planning Agent 판단 기록 | ${r.violation} |`);
  const screen = readFileSync(new URL('../../../prototype/uiux/Main.dc.html', import.meta.url), 'utf8');
  for (const r of GUIDE.rules) expect(screen).toContain(`['${r.rule}','${r.criterion}','${r.definition}','judge']`);
});

test('분할 규칙 판단이 아닌 질문에는 ruleGuide를 붙이지 않는다', async () => {
  const prompts: string[] = [];
  const agents = planningAgents(async (_agent, prompt) => { prompts.push(prompt); return reply(JSON.stringify({ summary: 's', items: [] })); });
  await agents.Claude.analyze({ jobId: 'j' } as never);
  expect(prompts[0]).not.toContain('"ruleGuide"');
});
