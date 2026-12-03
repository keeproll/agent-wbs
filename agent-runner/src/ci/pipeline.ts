import { isMap, isNode, isScalar, LineCounter, parseDocument } from 'yaml';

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
const shorten = (text: string, max: number): string => text.length > max ? `${text.slice(0, max - 1)}…` : text;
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

/** main의 정의만 받는다. shell 문자열 대신 명령과 인자를 나눈 argv 배열을 쓴다. */
export function parsePipeline(source: string): Pipeline {
  if (Buffer.byteLength(source) > 256 * 1024) throw new TypeError('pipeline.yaml은 256 KiB 이하여야 합니다.');
  const lineCounter = new LineCounter();
  const document = parseDocument(source, { version: '1.2', schema: 'core', strict: true, uniqueKeys: true, stringKeys: true, lineCounter });
  type Path = (string | number)[];
  const invalid = (path: Path, reason: string, offset?: number, cause?: Error): never => {
    const parent = document.getIn(path.slice(0, -1), true);
    const key = path.at(-1);
    const node = isMap(parent) ? parent.items.find(pair => isScalar(pair.key) && pair.key.value === key)?.key : document.getIn(path, true);
    const at = offset ?? (isNode(node) ? node.range?.[0] : undefined);
    const line = lineCounter.linePos(at ?? 0).line;
    const location = path.length ? path.map(part => typeof part === 'string' ? shorten(part, 40) : part).join('.') : '문서 전체';
    // Task 검사·시도 보고가 붙이는 설명까지 1,000자 안에 들어가도록 여유를 둔다.
    throw new TypeError(shorten(`${line}행 · ${location}: ${reason}`, 900), { cause });
  };
  const syntax = document.errors[0] ?? document.warnings[0];
  if (syntax) invalid([], 'YAML 문법 오류입니다. 들여쓰기·괄호·따옴표를 확인하세요.', syntax.pos[0], syntax);
  let value: unknown;
  try { value = document.toJS({ maxAliasCount: 0 }); }
  catch { return invalid([], '별칭(*)은 사용할 수 없습니다. 명령 배열을 각 단계에 직접 적으세요.'); }
  const object = (value: unknown, keys: readonly string[], path: Path, optional: readonly string[] = []): Record<string, unknown> => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid(path, '키와 값으로 된 객체여야 합니다. 목록(-)은 사용할 수 없습니다.');
    const allowed = [...keys, ...optional];
    const extra = Object.keys(value).find(key => !allowed.includes(key));
    if (extra !== undefined) return invalid([...path, extra], `허용하지 않는 키입니다. 허용 키: ${allowed.join(', ')}. 다른 키를 추가하지 마세요.`);
    const missing = keys.filter(key => !Object.hasOwn(value, key));
    if (missing.length) return invalid(path, `필수 키 ${missing.join(', ')}이(가) 없습니다.`);
    return value as Record<string, unknown>;
  };
  const root = object(value, ['version', 'stages'], []);
  if (root.version !== 1) return invalid(['version'], '숫자 1이어야 합니다.');
  const stages = object(root.stages, STAGES, ['stages']);
  const readSteps = (stage: typeof STAGES[number]): PipelineStep[] => {
    const value = stages[stage], path: Path = ['stages', stage];
    if (!Array.isArray(value) || value.length === 0) return invalid(path, `${STAGE_LABEL[stage]}에는 단계 목록이 하나 이상 있어야 합니다.`);
    const names = new Set<string>();
    return value.map((entry: unknown, index) => {
      const stepPath = [...path, index];
      const step = object(entry, ['name', 'argv'], stepPath, stage === 'night' ? ['budgetsMs', 'screens'] : []);
      if (typeof step.name !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(step.name)) return invalid([...stepPath, 'name'], '단계 이름은 영소문자로 시작하는 1~64자의 영소문자·숫자·하이픈이어야 합니다.');
      if (names.has(step.name)) return invalid([...stepPath, 'name'], `${STAGE_LABEL[stage]}에서 단계 이름 ${step.name}이(가) 중복됩니다.`);
      names.add(step.name);
      if (!Array.isArray(step.argv) || step.argv.length === 0 ||
        step.argv.some((arg: unknown) => typeof arg !== 'string' || arg.includes('\0')) ||
        typeof step.argv[0] !== 'string' || step.argv[0].trim() === '') return invalid([...stepPath, 'argv'], `${STAGE_LABEL[stage]}의 ${step.name}: [명령, 인자, …] 문자열 배열이어야 합니다. 명령은 비울 수 없고 널 문자는 사용할 수 없습니다. 예: [pnpm, run, build].`);
      const result: PipelineStep = { name: step.name, argv: step.argv as [string, ...string[]] };
      const table = (field: string, value: unknown, valid: (key: string, item: unknown) => boolean, rule: string) => {
        if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length === 0) return invalid([...stepPath, field], '항목이 하나 이상 있는 객체여야 합니다.');
        for (const [key, item] of Object.entries(value)) {
          if (key.trim() === '' || key.length > 200) return invalid([...stepPath, field, key], '항목 이름은 비어 있지 않은 200자 이하 문자열이어야 합니다.');
          if (!valid(key, item)) return invalid([...stepPath, field, key], rule);
        }
        return Object.fromEntries(Object.entries(value)) as Record<string, never>;
      };
      if (Object.hasOwn(step, 'budgetsMs')) result.budgetsMs = table('budgetsMs', step.budgetsMs, (_, ms) => Number.isSafeInteger(ms) && (ms as number) >= 1 && (ms as number) <= MAX_BUDGET_MS, '응답 시간 기준은 1~600000 사이의 정수(ms)여야 합니다.');
      // 기준은 팀장만 바꾸는 보호 경로(prototype/uiux/)의 HTML이다. Runner가 직접 렌더한다(조정자 결정 8).
      // 왜: Agent가 기준을 자기 화면으로 바꾸지 못하게 한다. 커밋한 PNG는 요구하지 않는다.
      // 화면은 경로로 열고, 필요하면 #라우트나 제한된 조작으로 찾아간다(결정 13과 보완). 그 밖의 필드는 거부한다.
      if (Object.hasOwn(step, 'screens')) result.screens = table('screens', step.screens, (_, target) => {
        if (!target || typeof target !== 'object' || Array.isArray(target)) return false;
        const { page, route, ready, steps } = target as Record<string, unknown>;
        return Object.keys(target).every(k => ['page', 'route', 'ready', 'steps'].includes(k)) && typeof page === 'string' &&
          /^prototype\/uiux\/[^#?\0]+\.html$/.test(page) && !page.split('/').some(part => ['', '.', '..'].includes(part)) &&
          (route === undefined || typeof route === 'string' && /^#[^#\s]+$/.test(route)) && selector(ready) &&
          (steps === undefined || Array.isArray(steps) && steps.length >= 1 && steps.length <= MAX_SCREEN_STEPS && steps.every(screenStep));
      }, '화면 설정은 page·ready가 필요하고 route·steps만 추가할 수 있습니다. page는 prototype/uiux/ 아래 HTML, route는 #으로 시작하는 공백 없는 경로, ready는 200자 이하 선택자입니다. steps는 click·waitFor·setViewport 중 하나씩 1~20개이며 화면 크기는 너비 320~3840, 높이 240~2160의 정수여야 합니다.');
      return result;
    });
  };
  const task = readSteps('task');
  const wrongOrder = task.findIndex((step, index) => step.name !== TASK_STEPS[index]);
  if (wrongOrder >= 0 || task.length !== TASK_STEPS.length) return invalid(wrongOrder >= 0 ? ['stages', 'task', wrongOrder, 'name'] : ['stages', 'task'], `① Task 검사 단계는 ${TASK_STEPS.join(' → ')} 순서로 정확히 6개여야 합니다. 현재: ${task.map(step => step.name).join(' → ')}.`);
  return { version: 1, stages: { task, int: readSteps('int'), night: readSteps('night'), deploy: readSteps('deploy') } };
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

/** 개발 시도와 Planning 초안이 같은 형식을 보게 한다. 기술 결정은 명령을 정하며 파일 구조를 바꾸지 않는다. */
export const PIPELINE_FORMAT_GUIDE = [
  `## ${PIPELINE_PATH} 작성 형식`,
  '아래 기본 틀 원문은 Runner가 실제로 읽는 형식이다. 기술 결정이나 Task 명세가 다른 구조를 요구해도 이 형식을 따른다. 왜: 다른 구조는 명령을 실행하기 전에 거부된다.',
  '최상위 허용 키는 version, stages뿐이다. version은 숫자 1이다. stages는 task, int, night, deploy 네 키를 가진 객체다(단계 묶음의 키 순서는 무관). 다른 키 추가 금지.',
  `각 묶음은 비어 있지 않은 단계 목록이다. task의 이름·순서는 ${TASK_STEPS.join(' → ')}의 6개로 고정한다. int·night·deploy의 이름·개수·순서는 프로젝트에 맞게 정할 수 있다.`,
  '각 단계의 필수 키는 name, argv뿐이다. name은 영소문자로 시작하는 1~64자의 영소문자·숫자·하이픈이며 같은 묶음 안에서 중복할 수 없다.',
  'argv는 [명령, 인자, …] 문자열 배열이다. 비어 있는 명령·널 문자는 금지한다. 셸 문자열 대신 예: argv: [pnpm, --dir, src, run, build]로 적는다. 명령은 저장소 루트에서 실행된다.',
  'task의 unit·contract 명령은 pnpm [--dir <폴더>] [run] <스크립트>로 적는다(-C도 가능, 폴더는 .. 없는 저장소 안의 상대 경로). 스크립트는 vitest [run] … 또는 playwright test …여야 하며, 시험이 아직 없으면 vitest는 --passWithNoTests, playwright는 --pass-with-no-tests를 쓴다. 셸 기호(&&, 따옴표, $ 등)는 금지한다. Runner가 시험 목록을 수집해 시험 삭제를 잡는다.',
  `모든 묶음의 ${UNDEFINED_COMMAND}를 실제 검사·빌드·기동 명령으로 바꾼다. 표식을 남기거나 항상 성공하는 명령으로 검사를 대신하지 않는다. 필요한 최소 프로젝트 골격도 만든다.`,
  'Runner의 단계 상태는 pass·fail·skip뿐이다. 앱·계약이 아직 없어 대조할 수 없는 단계는 종료 코드 0과 로그의 「대조 안 함 — 사유」로 남기며 pass로 기록된다. 대상이 생긴 뒤에도 실제 명령이 없으면 실패해야 한다.',
  'night 단계에만 budgetsMs, screens를 선택으로 추가할 수 있다. budgetsMs는 1~200자의 비어 있지 않은 API 이름에 1~600000 사이 정수(ms)를 대응한 객체다. screens는 같은 길이의 화면 이름에 page·ready 필수, route·steps 선택인 객체를 대응한다. 두 객체는 비울 수 없다.',
  'screens.page는 prototype/uiux/ 아래 HTML 상대 경로이며 빈 경로·.·..·#·?·널 문자를 포함하지 않는다. route는 #으로 시작하고 공백이나 두 번째 #이 없어야 한다. ready와 click·waitFor는 비어 있지 않은 200자 이하 선택자이며 널 문자·줄바꿈을 포함하지 않는다. steps는 click·waitFor·setViewport 중 하나씩 1~20개이고, setViewport는 width(320~3840), height(240~2160) 정수만 갖는다.',
  '위 선택 필드 외에는 definitionRef, runtime, workdir, exitCodes, protectedPaths, id, run, steps, retry 등 어떤 키도 추가하지 않는다. YAML 중복 키·별칭·알 수 없는 태그·여러 문서는 금지하며 파일은 256 KiB 이하다.',
  '재시도 횟수, commit status 이름(agentwbs/task·int·night·deploy), 결과 보고 API, 근거 보관 기간, ④의 health·스크린샷 확인은 Runner 고정값이라 정의에 키로 넣지 않는다(주석만 가능).',
  '정의 변경은 새 정의로 Task 검사 통과 후 팀장 승인을 받아 병합한다.',
  '기본 틀 원문:',
  '```yaml', PIPELINE_SKELETON, '```',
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
