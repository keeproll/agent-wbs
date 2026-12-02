import { expect, test } from 'vitest';
import { withRelations } from '../../src/planning/relations.ts';
import { content } from './harness.ts';

test('같은 작업 묶음의 86개 Task도 각 본문은 요청 전체에 한 번만 전달한다', () => {
  const tasks = Array.from({ length: 86 }, (_, i) => ({
    target: `T${String(i)}`, wp: '공통 작업 묶음', workType: 'Implementation',
    content: { ...content(`본문-${String(i)}-끝`), spec: { ...content().spec, work: ['명세 '.repeat(300)] } },
  }));
  const subjects = tasks.map(({ target, content }) => ({ target, content }));
  const request = withRelations(subjects, tasks, []);
  const json = JSON.stringify(request);
  expect(Buffer.byteLength(json)).toBeLessThan(Buffer.byteLength(JSON.stringify(subjects)) * 3);
  for (const task of tasks) expect(json.split(task.content.title)).toHaveLength(2);
  expect(request.relationTasks).toHaveLength(tasks.length);
  expect(request.relationTasks.every(row => 'contentRef' in row && !('content' in row))).toBe(true);
});

test('판단 대상 밖의 상대 본문도 한 번만 넣고 공통 표의 참조로 원래 정보를 모두 읽을 수 있다', () => {
  const tasks = Array.from({ length: 5 }, (_, i) => ({
    target: `T${String(i)}`, wp: '공통 작업 묶음', workType: 'Design', status: 'ready', content: content(`상대 본문 ${String(i)}`),
  }));
  const subjects = tasks.slice(0, 2).map(({ target, content }) => ({ target, content }));
  const request = withRelations(subjects, tasks, []);
  const json = JSON.stringify(request);
  for (const task of tasks) expect(json.split(task.content.title)).toHaveLength(2);
  for (const subject of request.subjects) {
    const originals = tasks.filter(t => t.target !== subject.target);
    const restored = subject.relations.tasks.map(target => {
      const row = request.relationTasks.find(t => t.target === target);
      if (!row) throw new Error('상대 정보 누락');
      if ('content' in row) return row;
      const { contentRef, ...meta } = row;
      return { ...meta, content: request.subjects.find(s => s.target === contentRef)?.content };
    });
    expect(restored).toEqual(originals);
  }
});
