/*
 * 「빌드·검사 정의」 Task 규칙(owner 결정 2026-12-01, G L228·4.13).
 *
 * 첫 커밋은 검사 정의(.agentwbs/pipeline.yaml)를 「명령 미정」 기본 틀로 만든다. 그 상태에서는 어떤 Task 검사도 통과할 수 없다.
 * 그래서 초기 WBS 초안은 맨 앞에 검사 정의를 채우는 Task를 두고, 다른 모든 Task가 그 Task의 완료를 기다리게 한다.
 * - 이 Task는 산출물 이름 `.agentwbs/pipeline.yaml`로 알아본다. 서버는 이 산출물이 있는 Task만 그 파일 변경을 허용하고(①),
 *   변경한 정의는 팀장 승인을 받아야 병합한다(Gate).
 * - Runner의 초안 형식 검사(agent-runner src/planning/output-contract.ts `pipelineTaskProblem`)도 같은 규칙이다. 한쪽을 바꾸면 둘 다 바꾼다.
 */
export const PIPELINE_OUTPUT = '.agentwbs/pipeline.yaml';
export const PIPELINE_TASK_TITLE = '빌드·검사 정의';

interface DraftLike {
  tasks: readonly { ref: string; outputs: readonly { name: string }[] }[];
  deps: readonly { predRef: string; succRef: string; depType: string }[];
}

export const isPipelineTask = (task: { outputs: readonly { name: string }[] }): boolean => task.outputs.some((o) => o.name === PIPELINE_OUTPUT);

/** 검사 정의가 기본 틀일 때 초안이 지켜야 할 규칙. 어기면 사람이 읽는 이유, 지키면 null. */
export function pipelineTaskProblem(draft: DraftLike): string | null {
  const first = draft.tasks[0];
  if (!first || !isPipelineTask(first)) {
    return `검사 정의(${PIPELINE_OUTPUT})가 아직 명령이 정해지지 않은 기본 틀입니다. WBS 맨 앞(첫 Task)에 「${PIPELINE_TASK_TITLE}」 Task를 두고 산출물에 ${PIPELINE_OUTPUT}을 넣으세요.`;
  }
  const others = draft.tasks.slice(1).filter(isPipelineTask).map((t) => t.ref);
  if (others.length) return `${PIPELINE_OUTPUT}을 산출물로 갖는 Task는 맨 앞 「${PIPELINE_TASK_TITLE}」 Task 하나여야 합니다. 함께 가진 Task: ${others.join(', ')}`;
  // 완료 후 시작(FS) 관계로만 이어진 Task를 모은다. 동시 시작(SS)은 검사 정의가 병합되기 전에 시작할 수 있어 선행으로 치지 않는다.
  const reached = new Set([first.ref]);
  for (let grew = true; grew;) {
    grew = false;
    for (const d of draft.deps) {
      if (d.depType === 'FS' && reached.has(d.predRef) && !reached.has(d.succRef)) { reached.add(d.succRef); grew = true; }
    }
  }
  const missing = draft.tasks.filter((t) => !reached.has(t.ref)).map((t) => t.ref);
  return missing.length
    ? `「${PIPELINE_TASK_TITLE}」 Task(${first.ref})가 다른 모든 Task의 선행(완료 후 시작)이어야 합니다. 이 Task를 기다리지 않는 Task: ${missing.join(', ')}`
    : null;
}
