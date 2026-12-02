import { SPLIT_RULES } from '../settings/labels.ts';
import type { BootProject } from './labels.ts';

type Draft = NonNullable<BootProject['bootstrap']['draft']>;

/*
 * 초기 WBS 승인이 분할 판단으로 보류됐을 때(409 SPLIT_JUDGEMENT_REQUIRED) 오류 막대에 보일 항목·다음 할 일.
 *
 * 왜: 같은 코드에 「판단 기록 없음」과 「판단 결과가 불충족」이 섞여 있는데 화면은 늘 「기록이 없어」라고만 보여,
 * 기록이 있는 초안(2026-11-30 운영 r1)을 두고 원인을 잘못 짚었다.
 *
 * 쓰는 값: 서버 details.items의 구조화 값(ref·rule·code·opinions)만 모양을 확인해 쓰고, 서버 message·reason 자유 글은 쓰지 않는다.
 * Task 제목과 판단 근거(basis)는 이 화면이 이미 보여 주는 초안 내용에서 가져온다. 코드값(revert·JUDGEMENT_NOT_MET 등)은 화면에 쓰지 않는다.
 */
const RULE_NO = new Map<string, { no: number; label: string }>(SPLIT_RULES.map((rule, i) => [rule.key, { no: i + 1, label: rule.label }]));
const JUDGED = new Set(['revert', 'contract', 'refactor']);

/**
 * 근거는 Agent의 자유 글이라 판단 결과·내부 코드가 섞일 수 있다(Codex 교차 리뷰 P2-2: 「… not_met입니다」).
 * 바꾸는 것은 뜻이 하나뿐인 토큰만이다: not_met → 불충족, met → 충족, 대문자_밑줄 내부 코드 → 「내부 코드」.
 * 규칙 키(revert·contract·refactor)는 일반 영어 단어·명령 이름(git revert, API contract)과 문맥 없이 구분할 수 없어 바꾸지 않는다
 * (Codex 재리뷰 2). 대신 Planning 요청이 basis를 화면 이름으로 쓰게 한다(agent-runner rule-guide.ts basisStyle).
 *
 * 경계: 앞뒤가 공백·한글·구두점·괄호·따옴표면 바꾸고(「not_met.」「(met)」), 영숫자·`_`·`/`·`-`이거나
 * 점 뒤에 확장자가 이어지면(met.json, src/not_met.ts) 파일 이름이라 그대로 둔다(Codex 재리뷰 1).
 * met은 「The team met yesterday」처럼 영어 문장 속 동사일 수 있어, 바로 앞이나 뒤에 영어 단어가 붙어 있으면 바꾸지 않는다.
 */
const NOT_NAME_BEFORE = '(?<![A-Za-z0-9_/.\\-])';
const NOT_NAME_AFTER = '(?![A-Za-z0-9_/\\-])(?!\\.[A-Za-z0-9])';
const token = (body: string, flags = 'g') => new RegExp(`${NOT_NAME_BEFORE}${body}${NOT_NAME_AFTER}`, flags);
const NOT_MET = token('not_met');
const MET = token('(?<![A-Za-z]+ +)met(?! +[A-Za-z])');
const INTERNAL_CODE = token('[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+');
function screenText(text: string): string {
  return text.replace(INTERNAL_CODE, '내부 코드').replace(NOT_MET, '불충족').replace(MET, '충족');
}

/** 판단 근거의 첫 문장. 두 Agent 근거가 「Claude: …\nCodex: …」로 이어 붙어 있어 첫 Agent의 첫 문장만 보인다. */
export function basisSummary(basis: string): string {
  const first = basis.split('\n').map((line) => line.replace(/^\s*(?:Claude|Codex)\s*:\s*/, '').trim()).find(Boolean) ?? '';
  const sentence = screenText(/^.*?[.!?](?=\s|$)/.exec(first)?.[0] ?? first);
  return sentence.length > 140 ? `${sentence.slice(0, 139)}…` : sentence;
}

type Result = 'met' | 'not_met';
const RESULT_WORD: Record<Result, string> = { met: '지킴', not_met: '지키지 않음' };
const isResult = (value: unknown): value is Result => value === 'met' || value === 'not_met';
/** 두 Agent의 결론이 실제로 다를 때만 「Claude는 …, Codex는 …」. 모양이 틀리거나 같은 결론이면 null(의견 다름으로 보이지 않는다). */
function opinionText(value: unknown): string | null {
  const { Claude, Codex } = (value ?? {}) as { Claude?: unknown; Codex?: unknown };
  if (!isResult(Claude) || !isResult(Codex) || Claude === Codex) return null;
  return `Claude는 ${RESULT_WORD[Claude]}, Codex는 ${RESULT_WORD[Codex]}`;
}

export interface DisagreementItem { target: string; rule: 'revert' | 'contract' | 'refactor'; text: string; rejudged: boolean }

/**
 * 초안 화면에 보일 「서로 의견 다름」 줄(2026-12-02 실사용 r1, 조사 7-1). 두 Agent 결론이 갈려 판단 기록에 넣지 않은 항목이다.
 * 기록이 없으니 승인은 보류된다. 이 줄은 그 이유가 「잘림·답 없음」이 아니라 의견 차이임을 알려 준다.
 * rejudged: 「다시 판단」을 거치고도 갈린 항목(서버 rejudgedAt). 이 항목에만 팀장 결정을 받는다(2026-12-02 owner 결정).
 */
export function disagreementItems(draft: Draft): DisagreementItem[] {
  const tasks = new Map(draft.tasks.map((task) => [task.ref, task]));
  return (draft.disagreements ?? []).flatMap((item) => {
    const task = tasks.get(item.target);
    const def = JUDGED.has(item.rule) ? RULE_NO.get(item.rule) : undefined;
    const opinion = opinionText(item.results);
    return task && def && opinion
      ? [{ target: item.target, rule: item.rule, text: `「${task.title}」 · 규칙 ${String(def.no)} 「${def.label}」 — ${opinion}`, rejudged: Boolean(item.rejudgedAt) }]
      : [];
  });
}
export function disagreementLines(draft: Draft): string[] {
  return disagreementItems(draft).map((item) => item.text);
}

const DECIDED_WORD: Record<Result, string> = { met: '충족', not_met: '불충족' };
/** 팀장 결정 줄: 「Task」 · 규칙 N 「이름」 — 팀장 결정: 충족 · 사유 (Claude는 …, Codex는 …) */
export function leadDecisionLines(draft: Draft): string[] {
  return draft.tasks.flatMap((task) => (task.judgedRules?.leadDecisions ?? []).flatMap((d) => {
    const def = JUDGED.has(d.rule) ? RULE_NO.get(d.rule) : undefined;
    if (!def || !isResult(d.result)) return [];
    const agents = isResult(d.agents.Claude.result) && isResult(d.agents.Codex.result)
      ? ` (Claude는 ${RESULT_WORD[d.agents.Claude.result]}, Codex는 ${RESULT_WORD[d.agents.Codex.result]})` : '';
    return [`「${task.title}」 · 규칙 ${String(def.no)} 「${def.label}」 — 팀장 결정: ${DECIDED_WORD[d.result]} · 사유: ${d.reason}${agents}`];
  }));
}

export function draftHoldItems(details: unknown, draft: Draft | null): { label: string; lines: string[]; next: string } | null {
  const raw = (details as { items?: unknown } | null)?.items;
  if (!Array.isArray(raw) || !raw.length) return null;
  const tasks = new Map((draft?.tasks ?? []).map((task) => [task.ref, task]));
  let notMet = 0;
  let missing = 0;
  let split = 0;
  const lines = raw.flatMap((item): string[] => {
    const { ref, rule, code, opinions } = (item ?? {}) as { ref?: unknown; rule?: unknown; code?: unknown; opinions?: unknown };
    const task = typeof ref === 'string' ? tasks.get(ref) : undefined;
    const def = typeof rule === 'string' && JUDGED.has(rule) ? RULE_NO.get(rule) : undefined;
    if (!task || !def || (code !== 'JUDGEMENT_NOT_MET' && code !== 'JUDGEMENT_MISSING')) return [];
    const head = `「${task.title}」 · 규칙 ${String(def.no)} 「${def.label}」`;
    const opinion = code === 'JUDGEMENT_MISSING' ? opinionText(opinions) : null;
    if (opinion) {
      split++;
      return [`${head} — 서로 의견 다름: ${opinion}으로 판단했습니다. 합의가 없어 기록하지 않았습니다.`];
    }
    if (code === 'JUDGEMENT_MISSING') {
      missing++;
      return [`${head} — 판단 기록이 없거나, 판단한 뒤 Task 내용이 바뀌었습니다.`];
    }
    notMet++;
    const basis = task.judgedRules?.items.find((x) => x.rule === rule)?.basis ?? '';
    const why = basisSummary(basis);
    return [`${head} — Planning 판단: 이 기준을 지키지 않음.${why ? ` 근거: ${why}` : ''}`];
  });
  const unknown = raw.length - lines.length;
  if (unknown) lines.push(`그 밖에 판단이 끝나지 않은 항목 ${String(unknown)}개`);
  const splitNext = split ? '의견이 갈린 항목은 초안의 「다시 판단」으로 그 항목만 두 Agent에게 다시 물으세요(초안 내용은 그대로). 다시 판단해도 갈리면 항목마다 「팀장 결정」으로 충족·불충족과 사유를 적을 수 있습니다. ' : '';
  const next = splitNext + (notMet
    // 2026-12-02 owner 결정: 승인 전 초안은 「부분 수정」으로 그 Task만 고칠 수 있다. 재분석은 WBS 전체를 다시 만들어 다른 곳에 새 문제가 생기기 쉽다.
    ? '판단이 맞다면 아래 「부분 수정」에서 그 Task를 고르고(처음부터 골라져 있습니다) 어떻게 고칠지 적어 요청하세요. 고른 Task와 바로 앞뒤 Task만 고치고 나머지는 그대로 둡니다. 근거가 기준을 잘못 읽은 것이면 그 점을 수정 지시에 적으세요. (분할 제안은 승인된 Task에만 쓸 수 있어, 초기 WBS 승인 전에는 부분 수정이나 재분석 지시로 고칩니다.)'
    : missing || !split ? '「재분석 요청」으로 Planning에게 분할 기준 판단을 다시 받으세요.' : '').trim();
  return { label: missing && !notMet && !split ? '판단 기록이 없는 항목' : '승인을 막은 판단', lines, next };
}
