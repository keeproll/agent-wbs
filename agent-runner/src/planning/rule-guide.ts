import type { SplitRule } from './agents.ts';

/*
 * 분할 규칙 판단(judgeRules) 요청에 붙이는 규칙 정의(`ruleGuide`).
 *
 * 왜: 규칙 키 이름(revert·contract·refactor)만 넘기자 두 Agent가 「되돌리는 작업인가?」처럼 질문을 뒤집어 읽고
 * 모두 not_met이라고 답했다(2026-11-30 운영 초안 r1, 초기 WBS 승인 보류). 키는 식별자일 뿐이라는 것과
 * met = 「이 Task가 그 기준을 지킨다」를 요청 본문에 못 박는다.
 * 문구는 설계 가이드 §5.2-1 「규칙 10개」 표의 기준·위반 예 열과, 원본 화면 SPLIT_RULES(P L3514·3516·3518)의 설명을
 * 그대로 쓴다(test/planning/judge-rules-guide.test.ts가 대조).
 */
const RULES: Readonly<Record<SplitRule, { no: number; criterion: string; definition: string; violation: string }>> = {
  revert: { no: 5, criterion: '혼자 되돌릴 수 있음', definition: '커밋 하나로 되돌려도 다른 Task가 깨지지 않음', violation: '공통 코드와 사용처를 같이 수정 → 공통 부분 선행 Task' },
  contract: { no: 7, criterion: '공유 계약 변경은 따로', definition: '공통 타입 · DB 스키마 · API 계약 변경은 그것만 하는 선행 Task로', violation: '구현하며 API 응답 형식 변경 → 계약 변경 Task 선행' },
  refactor: { no: 9, criterion: '정리와 기능 변경은 따로', definition: '리팩터링은 선행 Task로 분리', violation: '기능 추가하며 구조 정리 → 정리 Task 선행' },
};

/**
 * 판단 근거(basis)를 쓰는 방식. 화면은 근거 속 규칙 키(revert 등)를 일반 영어 단어·명령 이름(git revert)과
 * 문맥 없이 구분할 수 없어 바꾸지 않는다(Codex 재리뷰 2). 그래서 근거를 처음부터 화면 이름으로 쓰게 한다.
 * 요청 본문(ruleGuide.basisStyle)과 출력 계약 basis 칸 설명 양쪽에 같은 글을 넣는다.
 */
export const BASIS_STYLE = 'basis에는 규칙 키(revert·contract·refactor)나 met·not_met 같은 코드값 대신 화면의 규칙 이름(예: 「혼자 되돌릴 수 있음」)과 「충족」「불충족」을 쓰세요. 명령 이름(git revert 등)과 파일 경로는 그대로 써도 됩니다.';

/** 출력 계약 result 칸의 설명. 질문 방향을 계약에도 적는다. */
export const RULE_RESULT_MEANING = 'met = 이 Task가 그 기준을 지킨다(나눌 필요 없음). not_met = 지키지 않는다(나눠야 한다).';

/** 물은 규칙(켜진 규칙)만의 정의. 모르는 키는 정의 없이 두지 않고 멈춘다. */
export function ruleGuide(rules: readonly SplitRule[]) {
  return {
    question: '각 Task가 아래 분할 기준을 지키는지 판단하세요. 규칙 이름(revert·contract·refactor)은 식별자일 뿐이며, 「되돌리는 작업인가」「계약을 바꾸는 작업인가」「리팩터링 작업인가」라는 질문이 아닙니다.',
    basisStyle: BASIS_STYLE,
    relations: 'subjects의 relations.tasks에는 상대 Task의 target 참조가 있습니다. relationTasks 공통 표에서 target을 찾으세요. contentRef가 있으면 그 값과 target이 같은 subjects의 content를 읽고, content가 있으면 그 본문을 읽으세요. 작업 묶음·유형·상태도 공통 표에서 확인하세요. 관계 정보가 없는 옛 요청은 관계가 없다고 단정하지 마세요.',
    result: {
      met: '이 Task가 그 기준을 지킨다 — 나눌 필요가 없다',
      not_met: '이 Task가 그 기준을 지키지 않는다 — 「위반 예 → 나누는 방법」처럼 나눠야 한다',
    },
    rules: rules.map((rule) => {
      const def = RULES[rule] as (typeof RULES)[SplitRule] | undefined;
      if (!def) throw new Error(`분할 규칙 ${String(rule)}의 정의가 없습니다.`);
      return { rule, ...def, ...(rule === 'revert' && {
        application: '이 Task를 완료하고 후행 사용처 변경은 아직 적용하지 않은 시점에, 이 Task의 변경 범위만 커밋 하나로 되돌릴 때 평가하세요. 이미 별도 Task로 분리한 선행 공통 코드·타입·DB 스키마·API 계약은 유지한 상태에서 이 Task의 사용처 변경을 되돌립니다. 이미 존재하는 다른 Task를 깨뜨리면 안 됩니다. 선행·후행 관계가 있다는 사실만으로 불충족은 아닙니다. 공통 부분과 사용처를 이 Task가 함께 바꿔 다른 Task를 깨뜨리는지, 제공된 관계와 상대 Task의 계약·명세로 판단하세요. 후행 사용처가 있다는 이유만으로 분리된 선행 계약 Task를 불충족으로 단정하지 마세요. 관계 정보가 부족하면 부족한 전제를 근거에 명시하고 충족을 지어내지 마세요.',
      }) };
    }),
  };
}
