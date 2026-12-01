import { parseDocument } from 'yaml';

export const TASK_STEPS = ['install', 'typecheck', 'lint', 'unit', 'build', 'contract'] as const;
const STAGES = ['task', 'int', 'night', 'deploy'] as const;
export interface PipelineStep {
  name: string; argv: [string, ...string[]];
  /** ③ night 단계에만 쓰는 선택 필드. 주요 API 이름 → p95 기준(ms). main에 고정된 정의에서만 읽는다. */
  budgetsMs?: Record<string, number>;
  /**
   * ③ night 단계에만 쓰는 선택 필드. 화면 이름 → 기준 화면을 여는 방법(조정자 결정 8·13).
   * page: main의 `prototype/uiux/` 아래 HTML, route: 화면을 여는 `#조각`(선택), steps: 화면까지 가는 제한된 조작(선택),
   * ready: 화면 준비가 끝났음을 알리는 CSS 선택자(필수).
   */
  screens?: Record<string, ScreenTarget>;
}
const MAX_BUDGET_MS = 600_000;
/** 기준 화면까지 가는 제한된 조작. 이 세 가지만 허용한다. 임의 JS 실행은 받지 않는다(결정 13 보완). */
export type ScreenStep = { click: string } | { waitFor: string } | { setViewport: { width: number; height: number } };
export interface ScreenTarget { page: string; route?: string; ready: string; steps?: ScreenStep[] }
const MAX_SCREEN_STEPS = 20;
const selector = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '' && value.length <= 200 && !/[\0\r\n]/.test(value);
function screenStep(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 1) return false;
  const [[kind, arg]] = Object.entries(value) as [[string, unknown]];
  if (kind === 'click' || kind === 'waitFor') return selector(arg);
  if (kind !== 'setViewport' || !arg || typeof arg !== 'object' || Array.isArray(arg) || Object.keys(arg).length !== 2) return false;
  const { width, height } = arg as Record<string, unknown>;
  return Number.isSafeInteger(width) && Number.isSafeInteger(height) && (width as number) >= 320 && (width as number) <= 3840 && (height as number) >= 240 && (height as number) <= 2160;
}
export interface Pipeline { version: 1; stages: Record<typeof STAGES[number], PipelineStep[]> }

function invalid(): never { throw new TypeError('pipeline.yaml 스키마가 올바르지 않습니다.'); }
function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid();
  if (Object.keys(value).length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) return invalid();
  return value as Record<string, unknown>;
}

/** main의 정의만 받는다. shell 문자열 대신 명령과 인자를 나눈 argv 배열을 쓴다. */
export function parsePipeline(source: string): Pipeline {
  if (Buffer.byteLength(source) > 256 * 1024) return invalid();
  const document = parseDocument(source, { version: '1.2', schema: 'core', strict: true, uniqueKeys: true, stringKeys: true });
  if (document.errors.length || document.warnings.length) return invalid();
  const root = object(document.toJS({ maxAliasCount: 0 }) as unknown, ['version', 'stages']);
  if (root.version !== 1) return invalid();
  const stages = object(root.stages, STAGES);
  const readSteps = (value: unknown, budgets = false): PipelineStep[] => {
    if (!Array.isArray(value) || value.length === 0) return invalid();
    const names = new Set<string>();
    return value.map((entry: unknown) => {
      const extras = budgets && Boolean(entry) && typeof entry === 'object' ? ['budgetsMs', 'screens'].filter(k => Object.hasOwn(entry as object, k)) : [];
      const step = object(entry, ['name', 'argv', ...extras]);
      if (typeof step.name !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(step.name) || names.has(step.name)) return invalid();
      names.add(step.name);
      if (!Array.isArray(step.argv) || step.argv.length === 0 ||
        step.argv.some((arg: unknown) => typeof arg !== 'string' || arg.includes('\0')) ||
        typeof step.argv[0] !== 'string' || step.argv[0].trim() === '') return invalid();
      const result: PipelineStep = { name: step.name, argv: step.argv as [string, ...string[]] };
      const table = (value: unknown, valid: (key: string, item: unknown) => boolean) => {
        if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length === 0 ||
          Object.entries(value).some(([key, item]) => key.trim() === '' || key.length > 200 || !valid(key, item))) return invalid();
        return Object.fromEntries(Object.entries(value)) as Record<string, never>;
      };
      if (extras.includes('budgetsMs')) result.budgetsMs = table(step.budgetsMs, (_, ms) => Number.isSafeInteger(ms) && (ms as number) >= 1 && (ms as number) <= MAX_BUDGET_MS);
      // 기준은 팀장만 바꾸는 보호 경로(prototype/uiux/)의 HTML이다. Runner가 직접 렌더한다(조정자 결정 8).
      // 왜: Agent가 기준을 자기 화면으로 바꾸지 못하게 한다. 커밋한 PNG는 요구하지 않는다.
      // 화면은 경로로 열고, 필요하면 #라우트나 제한된 조작으로 찾아간다(결정 13과 보완). 그 밖의 필드는 거부한다.
      if (extras.includes('screens')) result.screens = table(step.screens, (_, target) => {
        if (!target || typeof target !== 'object' || Array.isArray(target)) return false;
        const { page, route, ready, steps } = target as Record<string, unknown>;
        return Object.keys(target).every(k => ['page', 'route', 'ready', 'steps'].includes(k)) && typeof page === 'string' &&
          /^prototype\/uiux\/[^#?\0]+\.html$/.test(page) && !page.split('/').some(part => ['', '.', '..'].includes(part)) &&
          (route === undefined || typeof route === 'string' && /^#[^#\s]+$/.test(route)) && selector(ready) &&
          (steps === undefined || Array.isArray(steps) && steps.length >= 1 && steps.length <= MAX_SCREEN_STEPS && steps.every(screenStep));
      });
      return result;
    });
  };
  const task = readSteps(stages.task);
  if (task.length !== TASK_STEPS.length || task.some((step, index) => step.name !== TASK_STEPS[index])) return invalid();
  return { version: 1, stages: { task, int: readSteps(stages.int), night: readSteps(stages.night, true), deploy: readSteps(stages.deploy) } };
}

/*
 * 기본 틀(skeleton) — 가이드 G L228 「.agentwbs/: 빌드 파이프라인 정의 pipeline.yaml · 없으면 첫 커밋에서 생성 · 변경 시 팀장 승인」.
 *
 * 초기 분석의 작업 준비(첫 커밋)는 기술 스택을 아직 모른다. 그래서 단계 이름만 있고 명령은 「아직 정하지 않음」 표식인 틀을 만든다.
 * - 틀도 parsePipeline이 받는 형식이다. 왜: 형식 오류로 실패하면 「정의가 깨졌다」와 「아직 안 정했다」를 구별할 수 없다.
 * - 표식 명령(UNDEFINED_COMMAND)은 실행하지 않는다. 표식이 남은 단계를 만나면 사람이 읽는 문장(PIPELINE_UNDEFINED)으로 실패한다.
 *   왜: 틀 상태에서 검사가 「항상 성공」하면 아무 검사 없이 병합된다. 표식을 실행하면 「명령 없음」 같은 알아보기 힘든 오류가 된다.
 * - 명령은 WBS 맨 앞 「빌드·검사 정의」 Task가 채우고, 그 변경은 팀장 승인을 거쳐 병합된다.
 */
export const UNDEFINED_COMMAND = 'agentwbs:undefined';
export const PIPELINE_PATH = '.agentwbs/pipeline.yaml';
export const PIPELINE_UNDEFINED = '검사 정의가 아직 없음 — 「빌드·검사 정의」 Task를 먼저 완료하세요';
const SKELETON_STAGES: Record<typeof STAGES[number], readonly string[]> = {
  task: TASK_STEPS, int: ['build', 'test', 'e2e'], night: ['e2e'], deploy: ['build', 'up'],
};
const STAGE_NOTE: Record<typeof STAGES[number], string> = {
  task: '① Task 검사 — 의존성 설치 → 타입 검사 → lint → 단위 테스트 → 빌드 → 계약 테스트(이름·순서 고정)',
  int: '② 통합 확인 — main + PR 병합본 전체 빌드 · 테스트 · E2E',
  night: '③ 야간 점검 — 전체 E2E',
  deploy: '④ 배포 확인 — 운영 빌드 · 기동',
};
export const PIPELINE_SKELETON = [
  '# Agent WBS 빌드 파이프라인 정의 — 기본 틀',
  '#',
  '# 이 파일은 Agent WBS가 첫 커밋에서 만든 「기본 틀」입니다. 단계는 있지만 명령은 아직 정해지지 않았습니다.',
  `# 명령 자리의 "${UNDEFINED_COMMAND}"는 「아직 정하지 않음」 표식이며, 실행하지 않습니다.`,
  '# 표식이 남아 있는 동안 검사는 통과하지 않습니다(항상 성공으로 넘어가지 않음).',
  '#',
  '# WBS 맨 앞의 「빌드·검사 정의」 Task가 기술 결정의 스택에 맞는 명령(install · typecheck · lint · unit · build 등)을 채웁니다.',
  '# 명령은 셸 문자열이 아니라 [명령, 인자, …] 배열로 적습니다. 예: argv: [pnpm, install, --frozen-lockfile]',
  '# 이 파일(.agentwbs/)의 변경은 팀장 승인을 거쳐야 병합됩니다.',
  'version: 1',
  'stages:',
  ...STAGES.flatMap(stage => [`  # ${STAGE_NOTE[stage]}`, `  ${stage}:`,
    ...SKELETON_STAGES[stage].flatMap(name => [`    - name: ${name}`, `      argv: ["${UNDEFINED_COMMAND}"]`])]),
  '',
].join('\n');

/** 「아직 정하지 않음」 표식만 있는 단계인가. */
export const undefinedStep = (step: PipelineStep): boolean => step.argv.length === 1 && step.argv[0] === UNDEFINED_COMMAND;
/** 표식이 남은 단계 이름(`단계:이름`). 비었으면 모든 명령이 정해진 정의다. */
export function undefinedSteps(pipeline: Pipeline, stages: readonly (typeof STAGES[number])[] = STAGES): string[] {
  return stages.flatMap(stage => pipeline.stages[stage].filter(undefinedStep).map(step => `${stage}:${step.name}`));
}
/** defined: 모든 명령이 정해짐. skeleton: 하나라도 표식이 남음(일부만 채운 경우 포함). */
export const pipelineState = (pipeline: Pipeline): 'defined' | 'skeleton' => undefinedSteps(pipeline).length ? 'skeleton' : 'defined';
/** 화면에 내는 단계 묶음 이름. 내부 코드(task·int…)를 문장에 넣지 않는다(Codex 리뷰 4). */
export const STAGE_LABEL: Record<typeof STAGES[number], string> = { task: '① Task 검사', int: '② 통합 확인', night: '③ 야간 점검', deploy: '④ 배포 확인' };
/** `task:install` 목록 → 「① Task 검사: install, typecheck · ② 통합 확인: build」. 단계 이름은 정의 파일에 적힌 그대로다. */
export function stepList(steps: readonly string[]): string {
  const groups = new Map<string, string[]>();
  for (const step of steps) {
    const at = step.indexOf(':');
    const stage = step.slice(0, at) as typeof STAGES[number];
    const label = STAGE_LABEL[stage] ?? '기타 단계';
    groups.set(label, [...(groups.get(label) ?? []), step.slice(at + 1)]);
  }
  return [...groups].map(([label, names]) => `${label}: ${names.join(', ')}`).join(' · ');
}
/** 표식이 남은 단계를 실행하려 할 때 남기는 사람이 읽는 문장. */
export function undefinedMessage(steps: readonly string[]): string {
  return `${PIPELINE_UNDEFINED}. 아직 명령이 정해지지 않은 단계 — ${stepList(steps)}`;
}
/** main 정의를 읽거나 해석하지 못했을 때(없음·일반 파일 아님·형식 오류) 남기는 사람이 읽는 문장. */
export function unreadableMessage(source: string): string {
  return `${source === '' ? `main에 검사 정의 파일(${PIPELINE_PATH})이 없거나 일반 파일이 아닙니다` : `main의 검사 정의(${PIPELINE_PATH}) 형식이 올바르지 않습니다`} — 「빌드·검사 정의」 Task로 정의를 고치세요`;
}
