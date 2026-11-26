import { MenuScreen } from '../shared/layout/MenuScreen.tsx';
import { Page } from '../shared/layout/Page.tsx';
import { EmptyState } from '../shared/ui/EmptyState.tsx';
import { menuLabel, type MenuKey } from '../shared/layout/menu.ts';

/**
 * 아직 만들지 않은 메뉴가 어느 단계에서 만들어지는지(docs/plan/milestones.md M3-04~08, M6·M7).
 * 왜: 확인용 화면을 여는 사람이 「고장」이 아니라 「구현 중」임을 바로 알게 하려고.
 */
const PENDING_IN: Partial<Record<MenuKey, string>> = {
  dashboard: 'M3-07', project: 'M3-04', design: 'M6-07', planning: 'M3-05', exec: 'M3-06',
  verify: 'M3-07', ci: 'M7-05', change: 'M3-05', history: 'M3-07', report: 'M6-01~03', settings: 'M3-08',
};

/**
 * 아직 만들지 않은 메뉴 화면(G§9.7-3). M3-04~08 등이 각 메뉴의 본문으로 바꾼다.
 * 바깥 틀(MenuScreen)은 그대로 써서 로딩·실패·잠금 처리를 공통으로 받는다.
 * 새 디자인 없이 공통 빈 상태(EmptyState)로 「구현 중」과 만들 단계를 보인다.
 */
export function PendingPage({ menu }: { menu: MenuKey }) {
  const stage = PENDING_IN[menu];
  return (
    <MenuScreen menu={menu}>
      {() => (
        <Page title={menuLabel(menu)}>
          <EmptyState
            kind="none"
            message="이 화면은 아직 구현되지 않았습니다."
            hint={`구현 중 — ${stage ? `${stage}에서 만듭니다. ` : ''}메뉴 이름과 위치는 원본과 같습니다.`}
          />
        </Page>
      )}
    </MenuScreen>
  );
}

/** 알 수 없는 주소(UAT-SHELL-05, MM-26). 원본의 「제작 예정」 대체 화면(UI-13)은 만들지 않는다. */
export function NotFoundPage() {
  return (
    <Page title="페이지를 찾을 수 없습니다">
      <div className="card">
        <p style={{ margin: 0 }}>주소를 확인하거나 왼쪽 메뉴에서 화면을 선택하세요. (404)</p>
      </div>
    </Page>
  );
}
