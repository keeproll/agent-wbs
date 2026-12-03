// 필수 산출물 자동 제출 대조(2026-12-03 owner 결정).
// 산출물 이름은 「src/apps/web 앱 골격」「contracts/api/openapi.yaml(인증 부분)」처럼 경로 뒤에 설명이 붙는다.
// 이름 앞의 경로 부분(첫 공백·여는 괄호 앞)만 떼어 시도의 변경 파일과 대조한다.
//  - `<…>` 자리 표시는 슬래시를 뺀 아무 글자(1자 이상)로 본다.
//  - `*`는 아무 글자(슬래시 포함)로 본다.
//  - 경로가 파일이면 같은 경로, 폴더(끝 `/` 또는 확장자 없는 경로)면 그 아래 파일이 바뀌었을 때 제출한다.
// 경로를 뽑을 수 없는 이름(「DB 계약 대조 스크립트」 등)은 null — 검증 PASS 때 제출로 기록한다(result.ts).

const PATH_TOKEN = /^[A-Za-z0-9._\-/*]+$/;

/** 이름 앞의 경로 부분. `<…>` 안의 공백·괄호는 경로를 끊지 않는다. 경로 꼴이 아니면 null. */
export function outputPathPart(name: string): string | null {
  const s = name.trim();
  let end = 0;
  while (end < s.length) {
    const c = s[end] ?? '';
    if (c === '<') {
      const close = s.indexOf('>', end);
      if (close < 0) return null;
      end = close + 1;
      continue;
    }
    if (/\s/.test(c) || c === '(' || c === '（') break;
    end++;
  }
  const token = s.slice(0, end).replace(/[,;:]+$/, '').replace(/^\.\//, '');
  const bare = token.replace(/<[^<>/]+>/g, 'x');
  if (!bare || !PATH_TOKEN.test(bare) || !/[A-Za-z0-9]/.test(bare)) return null;
  // 단어 하나(「API」「Dockerfile」)는 경로인지 이름인지 알 수 없으므로 경로 표시(/ . * <…>)가 있어야 경로로 본다.
  if (!/[/.*]/.test(bare) && !/<[^<>/]+>/.test(token)) return null;
  if (bare.startsWith('/') || bare.split('/').includes('..')) return null;
  return token;
}

/** 산출물 이름 → 변경 파일 경로 대조식. 경로를 뽑을 수 없으면 null. */
export function outputPathPattern(name: string): RegExp | null {
  const path = outputPathPart(name);
  if (path === null) return null;
  const body = path.split(/(<[^<>/]+>|\*)/).map(part =>
    part === '*' ? '.*' : /^<[^<>/]+>$/.test(part) ? '[^/]+' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('');
  return new RegExp(path.endsWith('/') ? `^${body}.+$` : `^${body}(?:/.+)?$`);
}

/** 이 변경 파일 목록으로 산출물이 제출된 것으로 볼지. 기존 규칙(이름 그대로·`*` 앞부분 접두)도 그대로 둔다. */
export function deliveredByFiles(name: string, changedFiles: readonly string[]): boolean {
  const pattern = outputPathPattern(name);
  return changedFiles.some(raw => {
    const path = raw.replace(/^\.\//, '');
    return raw === name || name.includes('*') && raw.startsWith(name.split('*')[0] ?? '') || pattern !== null && pattern.test(path);
  });
}
