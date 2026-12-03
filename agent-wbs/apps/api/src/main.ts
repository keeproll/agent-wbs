import { readFileSync } from 'node:fs';
import { createPool, waitForDatabase } from '@awbs/db';
import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';
import { loggerOptions } from './log.ts';
import { installRunner } from './runner/routes.ts';
import { startChangePruner } from './changes/events.ts';
import { registerRunnerMessageRoutes } from './messages/routes.ts';
import { installProjectRunner } from './project/runner-routes.ts';
import { startNotifyWorker } from './notify/worker.ts';
import { installCiRunner } from './ci/routes.ts';
import { startCompletionRecheck } from './execution/recheck.ts';
import { startupRejudge } from './policy/startup-rejudge.ts';

const config = loadConfig(process.env);
const pool = createPool(config.databaseUrl, {
  max: config.poolMax,
  onError: (error) => {
    app.log.error({ err: error }, 'DB 유휴 연결 오류');
  },
});
const app = buildApp(pool, loggerOptions(config.logLevel), config, {}, {}, config.tls ? {
  cert: readFileSync(config.tls.certFile), key: readFileSync(config.tls.keyFile), minVersion: 'TLSv1.3',
} : undefined);
installRunner(app, pool);
registerRunnerMessageRoutes(app);
const stopPruner = startChangePruner(pool, (error) => { app.log.error({ err: error }, '변경 이벤트 보존 정리 실패'); });
installProjectRunner(app, pool);
const stopNotify = startNotifyWorker(pool, error => { app.log.error({ err: error }, 'Telegram 대기열 처리 실패'); });
installCiRunner(app);
const stopCompletionRecheck = startCompletionRecheck(pool,error => { app.log.error({ err:error },'병합 뒤 Gate 재평가 실패'); });

// 신호와 기동 실패가 겹쳐도 한 번만 종료한다(pool.end는 두 번 부를 수 없다).
let stopping: Promise<void> | undefined;
const shutdown = (): Promise<void> =>
  (stopping ??= (async () => {
    stopPruner();
    await stopNotify();
    await stopCompletionRecheck();
    await app.close();
    await pool.end();
  })());
// 신호 처리기가 바꾸므로 await 뒤에 다시 읽는다.
const isStopping = (): boolean => stopping !== undefined;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void shutdown();
  });
}

try {
  await waitForDatabase(pool, {
    onRetry: (attempt, error) => {
      app.log.warn({ attempt, err: error }, 'DB 연결 재시도');
    },
  });
  if (!isStopping()) await pool.query("delete from lead_sessions where pin_hash<>$1", [config.loginPinTag]);
  if (!isStopping()) await pool.query('delete from remembered_devices where pin_tag<>$1', [config.loginPinTag]);
  if (!isStopping() && config.lan && config.origin.startsWith('http:')) {
    app.log.warn('LAN 평문 HTTP에서는 같은 네트워크의 사용자가 PIN과 세션을 볼 수 있습니다. HTTPS를 사용하세요.');
  }
  // 허용 해제 뒤에 남은 허용 밖 등급을 Planning 재판단에 맡긴다(2026-12-03 reverify-stuck). 실패해도 서버는 계속 연다.
  // claim을 받기 전(listen 전)에 판단한다. 대량이면 job을 만들지 않고 팀장 경고로 보류한다(Codex 재리뷰).
  if (!isStopping()) {
    await startupRejudge(pool).then((result) => {
      if (result.targets) app.log.warn({ jobId: result.jobId, targets: result.targets }, '허용 모델이 아닌 등급을 Planning 재판단에 맡김');
      if (result.held) app.log.warn({ grades: result.held }, '허용 해제된 모델 등급이 많아 자동 재판단을 보류함 — 팀장 결정 필요');
    }, (error: unknown) => { app.log.error({ err: error }, '허용 밖 등급 재판단 요청 실패'); });
  }
  // 연결을 기다리는 동안 종료 신호를 받았으면 열지 않는다.
  if (!isStopping()) await app.listen({ host: config.host, port: config.port });
} catch (error) {
  // 종료 신호 때문에 중단된 것은 실패가 아니다.
  if (!isStopping()) {
    app.log.fatal({ err: error }, '기동 실패');
    process.exitCode = 1;
  }
  await shutdown();
}
