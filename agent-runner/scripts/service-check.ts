import { ConfigError, loadConfig } from '../src/config.ts';

/*
 * 시스템 서비스 시작 전 설정 점검(`agent-wbs-runner preflight`가 부른다, 설계 4.3·5.5).
 * 실제 Runner(main.ts)와 같은 `loadConfig(env)`로 판정한다. `--development`는 받지 않는다(항상 엄격).
 * 출력은 「ok」 또는 설정 오류 문장뿐이다. 오류 문장에는 입력값이 들어가지 않는다(config.ts 규칙).
 */
if (process.argv.includes('--development')) {
  process.stderr.write('서비스 점검은 --development를 받지 않습니다.\n');
  process.exit(2);
}
try {
  const config = loadConfig(process.env);
  if (!config.ca) throw new ConfigError('서비스 Runner에는 AWBS_CA_FILE이 필요합니다.');
  process.stdout.write('ok\n');
} catch (error) {
  if (error instanceof ConfigError) {
    process.stderr.write(`설정 오류\n${error.message}\n`);
    process.exitCode = 2;
  } else {
    process.stderr.write('설정 점검 실패\n');
    process.exitCode = 1;
  }
}
