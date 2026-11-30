import { SPLIT_RULES } from '../settings/labels.ts';
import type { BootProject } from './labels.ts';

type Draft = NonNullable<BootProject['bootstrap']['draft']>;

/*
 * 초기 WBS 승인이 분할 판단으로 보류됐을 때(409 SPLIT_JUDGEMENT_REQUIRED) 오류 막대에 보일 항목·다음 할 일.
 *
 * 왜: 같은 코드에 「판단 기록 없음」과 「판단 결과가 불충족」이 섞여 있는데 화면은 늘 「기록이 없어」라고만 보여,
 * 기록이 있는 초안(2026-11-30 운영 r1)을 두고 원인을 잘못 짚었다.
 *
 * 쓰는 값: 서버 details.items의 구조화 값(ref·rule·code)만 모양을 확인해 쓰고, 서버 message·reason 자유 글은 쓰지 않는다.
 * Task 제목과 판단 근거(basis)는 이 화면이 이미 보여 주는 초안 내용에서 가져온다. 코드값(revert·JUDGEMENT_NOT_MET 등)은 화면에 쓰지 않는다.
 */
const RULE_NO = new Map<string, { no: number; label: string }>(SPLIT_RULES.map((rule, i) => [rule.key, { no: i + 1, label: rule.label }]));
const JUDGED = new Set(['revert', 'contract', 'refactor']);

/**
 * 근거는 Agent의 자유 글이라 규칙 키·판단 결과·내부 코드가 섞일 수 있다(Codex 교차 리뷰 P2-2: 「revert 기준은 not_met입니다」).
 * 화면에 코드값을 쓰지 않도록 알려진 값은 화면 이름으로, 대문자 내부 코드는 「내부 코드」로 바꾼다.
 * 경로·파일 이름 속 글자(tests/contract, contracts/)는 코드값이 아니므로 앞뒤가 `/`·`.`·`-`·영숫자이면 바꾸지 않는다.
 */
const SCREEN_WORD: readonly [string, string][] = [
  ...SPLIT_RULES.filter((rule) => JUDGED.has(rule.key)).map((rule): [string, string] => [rule.key, `「${rule.label}」`]),
  ['not_met', '불충족'], ['met', '충족'],
];
const plainWord = (word: string) => new RegExp(`(?<![\\w/.-])${word}(?![\\w/.-])`, 'g');
function screenText(text: string): string {
  const named = SCREEN_WORD.reduce((acc, [word, label]) => acc.replace(plainWord(word), label), text);
  return named.replace(/(?<![\w/.-])[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+(?![\w/.-])/g, '내부 코드');
}

/** 판단 근거의 첫 문장. 두 Agent 근거가 「Claude: …\nCodex: …」로 이어 붙어 있어 첫 Agent의 첫 문장만 보인다. */
export function basisSummary(basis: string): string {
  const first = basis.split('\n').map((line) => line.replace(/^\s*(?:Claude|Codex)\s*:\s*/, '').trim()).find(Boolean) ?? '';
  const sentence = screenText(/^.*?[.!?](?=\s|$)/.exec(first)?.[0] ?? first);
  return sentence.length > 140 ? `${sentence.slice(0, 139)}…` : sentence;
}

export function draftHoldItems(details: unknown, draft: Draft | null): { label: string; lines: string[]; next: string } | null {
  const raw = (details as { items?: unknown } | null)?.items;
  if (!Array.isArray(raw) || !raw.length) return null;
  const tasks = new Map((draft?.tasks ?? []).map((task) => [task.ref, task]));
  let notMet = 0;
  let missing = 0;
  const lines = raw.flatMap((item): string[] => {
    const { ref, rule, code } = (item ?? {}) as { ref?: unknown; rule?: unknown; code?: unknown };
    const task = typeof ref === 'string' ? tasks.get(ref) : undefined;
    const def = typeof rule === 'string' && JUDGED.has(rule) ? RULE_NO.get(rule) : undefined;
    if (!task || !def || (code !== 'JUDGEMENT_NOT_MET' && code !== 'JUDGEMENT_MISSING')) return [];
    const head = `「${task.title}」 · 규칙 ${String(def.no)} 「${def.label}」`;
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
  const next = notMet
    ? '판단이 맞다면 재분석 지시에 그 Task를 어떻게 나눌지 적고 「재분석 요청」을 누르세요. 근거가 기준을 잘못 읽은 것이면 그 점을 재분석 지시에 적어 다시 판단받으세요. (분할 제안은 승인된 Task에만 쓸 수 있어, 초기 WBS 승인 전에는 재분석으로 고칩니다.)'
    : '「재분석 요청」으로 Planning에게 분할 기준 판단을 다시 받으세요.';
  return { label: missing && !notMet ? '판단 기록이 없는 항목' : '승인을 막은 판단', lines, next };
}
