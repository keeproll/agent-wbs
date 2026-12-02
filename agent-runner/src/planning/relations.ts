import type { JudgedContent } from '../api/generated/client.ts';
import type { ProposalOp, SplitProposalOp } from './agents.ts';
import type { WbsSnapshot } from './payload.ts';
import { applyContentChanges, effectiveGroup, judgedOfNewTask, type SplitContext } from './judged.ts';

export interface RelationTask { target: string; wp: string; workType: string; content: JudgedContent; status?: string }
export type RelationTaskRow = Omit<RelationTask, 'content'> & ({ content: JudgedContent } | { contentRef: string });
export interface RelationDep { pred: string; succ: string; type: 'FS' | 'SS' }

/** 관계는 판단 보조 정보다. 동일 묶음·파일이나 선행 관계만으로 불충족을 단정하지 않는다(G§5.2-1). */
export function withRelations(subjects: { target: string; content: JudgedContent }[], tasks: RelationTask[], deps: RelationDep[]) {
  const relatedTargets = new Set<string>();
  const relatedSubjects = subjects.map(subject => {
    const self = tasks.find(t => t.target === subject.target);
    const predecessors = deps.filter(d => d.succ === subject.target).map(d => ({ target: d.pred, depType: d.type }));
    const successors = deps.filter(d => d.pred === subject.target).map(d => ({ target: d.succ, depType: d.type }));
    const others = tasks.filter(t => t.target !== subject.target);
    const sameWp = others.filter(t => self && t.wp === self.wp).map(t => t.target);
    const sameConflictGroup = others.filter(t => subject.content.conflictGroup && t.content.conflictGroup === subject.content.conflictGroup).map(t => t.target);
    const sharedFiles = others.flatMap(t => {
      const files = t.content.spec.files.filter(file => subject.content.spec.files.includes(file));
      return files.length ? [{ target: t.target, files }] : [];
    });
    const related = new Set([...predecessors, ...successors, ...sharedFiles].map(t => t.target).concat(sameWp, sameConflictGroup));
    const refs = others.filter(t => related.has(t.target)).map(t => t.target);
    refs.forEach(target => relatedTargets.add(target));
    return { ...subject, relations: { available: self !== undefined, predecessors, successors, sameWp, sameConflictGroup, sharedFiles, tasks: refs } };
  });
  // 대상 본문은 subjects에서 참조하고, 대상 밖 본문도 공통 표에 한 번만 넣는다.
  const subjectTargets = new Set(subjects.map(s => s.target));
  const relationTasks: RelationTaskRow[] = tasks.filter(t => relatedTargets.has(t.target)).map(({ content, ...row }) =>
    subjectTargets.has(row.target) ? { ...row, contentRef: row.target } : { ...row, content });
  return { subjects: relatedSubjects, relationTasks };
}

/** CP 판단에는 변경 후 그래프를 쓴다. 취소·의존 관계 추가/삭제도 같은 입력에 반영한다. */
export function proposalRelations(subjects: { target: string; content: JudgedContent }[], wbs: WbsSnapshot, ops: readonly (ProposalOp | SplitProposalOp)[], split: SplitContext | null = null) {
  const tasks: RelationTask[] = wbs.tasks.filter(t => !ops.some(op => op.op === 'remove' && op.task === t.taskKey)).map(t => ({
    target: t.taskKey, wp: t.wp, workType: t.workType, status: t.status, content: applyContentChanges(t.content, ops.filter(op => op.op === 'modify' && op.task === t.taskKey)),
  }));
  let deps: RelationDep[] = [...wbs.dependencies];
  for (const op of ops) {
    if (op.op === 'add') {
      tasks.push({ target: op.ref, wp: op.t.wp, workType: op.t.type, content: judgedOfNewTask(op.t, effectiveGroup(op.t, split).group) });
      deps.push(...op.preds.map(p => ({ pred: p.pred, succ: op.ref, type: p.type })));
    } else if (op.op === 'dep-add') deps.push({ pred: op.pred, succ: op.succ, type: op.type });
    else if (op.op === 'dep-remove') deps = deps.filter(d => d.pred !== op.pred || d.succ !== op.succ);
  }
  const present = new Set(tasks.map(t => t.target));
  // 서버가 준 변경 후 내용에는 분할의 충돌 묶음 상속도 이미 반영되어 있다.
  const after = new Map(subjects.map(s => [s.target, s.content]));
  return withRelations(subjects, tasks.map(t => ({ ...t, content: after.get(t.target) ?? t.content })), deps.filter(d => present.has(d.pred) && present.has(d.succ)));
}
