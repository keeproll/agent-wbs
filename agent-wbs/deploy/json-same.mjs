// 복원 리허설의 API 응답 대조(restore-rehearsal.sh 7단계).
//   node json-same.mjs <원본 파일> <복원본 파일>
// 종료 코드: 0 같음 / 1 다름(다른 줄 몇 개를 보여 줌) / 2 어느 한쪽이라도 JSON이 아님(같다고 세지 않는다)
// 왜 따로 두나: 셸의 [[ "$(…)" == "$(…)" ]] 안에서는 파싱 실패가 빈 문자열이 되어, 양쪽이 다 실패하면 「같음」으로 셌다.
// /api/schedule 응답은 「지금」 시각(at)과 지금 기준 계획 진척률(plannedPct)을 빼고 비교한다.
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';

function load(path) {
  const value = JSON.parse(readFileSync(path, 'utf8'));
  if (basename(path).endsWith('_api_schedule.json')) {
    const drop = (o) => {
      if (Array.isArray(o)) o.forEach(drop);
      else if (o && typeof o === 'object') { delete o.plannedPct; Object.values(o).forEach(drop); }
    };
    if (value && typeof value === 'object') delete value.at;
    drop(value);
  }
  return value;
}

const [a, b] = process.argv.slice(2);
if (!a || !b) { console.error('사용법: node json-same.mjs <원본> <복원본>'); process.exit(2); }
let left; let right;
try { left = load(a); } catch (error) { console.error(`JSON이 아님: ${a} (${error.message})`); process.exit(2); }
try { right = load(b); } catch (error) { console.error(`JSON이 아님: ${b} (${error.message})`); process.exit(2); }
const l = JSON.stringify(left, null, 1).split('\n');
const r = JSON.stringify(right, null, 1).split('\n');
if (l.join('\n') === r.join('\n')) process.exit(0);
let shown = 0;
for (let i = 0; i < Math.max(l.length, r.length) && shown < 20; i += 1) {
  if (l[i] !== r[i]) { console.error(`  ${i + 1}: 원본 ${l[i] ?? '(없음)'} / 복원본 ${r[i] ?? '(없음)'}`); shown += 1; }
}
process.exit(1);
