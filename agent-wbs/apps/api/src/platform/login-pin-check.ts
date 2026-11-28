// 설치기도 API와 같은 형식·쉬운 PIN 검증을 사용한다. 입력은 명령 인수가 아닌 표준 입력으로만 받는다.
import { readFileSync } from 'node:fs';
import { parseLoginPinFile } from './login-pin.ts';

try { parseLoginPinFile(readFileSync(0, 'utf8')); }
catch {
  process.stderr.write('PIN은 숫자 6자리여야 하며 반복·연속 숫자는 사용할 수 없습니다. 파일의 마지막 줄바꿈은 하나만 허용합니다.\n');
  process.exitCode = 1;
}
