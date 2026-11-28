/**
 * 실제 API로 로그인 화면을 시험한다(UAT-AUTH-01~03의 「API+E2E」).
 *
 *   pnpm --filter @awbs/web e2e:api
 *
 * 하는 일(끝나면 모두 지운다):
 * 1. 이 시험 전용 PostgreSQL 컨테이너(m301-e2e-pg-…)를 빈 포트에 띄운다. 개발용 awbs-postgres는 건드리지 않는다.
 * 2. migration → system seed → 비밀 PIN 설정 → HTTPS API 기동.
 *    LAN 모드는 127.0.0.1이 아닌 주소에서만 켜지므로 API는 127.0.0.2(같은 PC의 다른 loopback 주소)에 띄운다.
 *    화면(preview 서버 127.0.0.1)이 API로 요청을 넘기므로 API가 보는 접속 주소는 127.0.0.1(loopback)이다.
 * 3. Playwright `api-auth` 시험을 실행한다.
 */
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, X509Certificate } from 'node:crypto';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';

const ROOT = resolve(import.meta.dirname, '../../..');
// M6 통합: compose.yaml과 같은 Debian postgres:16(정렬 규칙을 맞춘다, M5·M7 통합 결정)과 track_commit_timestamp=on(M6-01 보고서 상태 이력 필수).
const IMAGE = 'postgres:16@sha256:07abc3f43c9395b0bdbbab36bc25ddb0e8d83cd4fcafb5fb7d6abe14ff156dd8';
const name = `m301-e2e-pg-${randomBytes(3).toString('hex')}`;
const dbPassword = randomBytes(18).toString('base64url');

const freePort = () => new Promise<number>((done, fail) => {
  const server = createServer();
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    server.close(() => { if (address && typeof address === 'object') done(address.port); else fail(new Error('포트 없음')); });
  });
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let api: ChildProcess | undefined;
let exitCode = 1;
const certDir = mkdtempSync(resolve(tmpdir(), 'awbs-pin-https-'));
const certFile = resolve(certDir, 'cert.pem');
const keyFile = resolve(certDir, 'key.pem');
try {
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=awbs-pin-test',
    '-addext', 'subjectAltName=IP:127.0.0.1,IP:127.0.0.2', '-keyout', keyFile, '-out', certFile], { stdio: 'ignore' });
  const spki = createHash('sha256').update(new X509Certificate(readFileSync(certFile)).publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
  execFileSync('docker', ['run', '-d', '--rm', '--name', name, '-e', 'POSTGRES_USER=awbs_owner', '-e', `POSTGRES_PASSWORD=${dbPassword}`,
    '-e', 'POSTGRES_DB=awbs_e2e', '-e', 'LANG=C.UTF-8', '-p', '127.0.0.1::5432', IMAGE, '-c', 'track_commit_timestamp=on'], { stdio: ['ignore', 'ignore', 'inherit'] });
  const dbPort = execFileSync('docker', ['port', name, '5432/tcp'], { encoding: 'utf8' }).trim().split(':').at(-1);
  for (let i = 0; i < 60; i++) {
    if (spawnSync('docker', ['exec', name, 'pg_isready', '-h', '127.0.0.1', '-U', 'awbs_owner', '-d', 'awbs_e2e']).status === 0) break;
    await sleep(500);
  }
  const apiPort = await freePort();
  const webPort = await freePort();
  const env = {
    ...process.env, AWBS_LOGIN_PIN_FILE: undefined,
    DATABASE_URL: `postgres://awbs_owner:${dbPassword}@127.0.0.1:${String(dbPort)}/awbs_e2e`,
    AWBS_HOST: '127.0.0.2', AWBS_PORT: String(apiPort), AWBS_ALLOW_LAN: 'true', AWBS_LOGIN_PIN: '739284', AWBS_SECRET_KEY: 'a'.repeat(64),
    AWBS_ORIGIN: `https://127.0.0.1:${String(webPort)}`, LOG_LEVEL: 'warn',
    AWBS_TLS_CERT_FILE: certFile, AWBS_TLS_KEY_FILE: keyFile, NODE_EXTRA_CA_CERTS: certFile,
    AWBS_TRUST_PROXY: '127.0.0.1',
  };
  const node = (args: string[]) => execFileSync('node', ['--conditions=awbs-source', ...args], { cwd: ROOT, env, encoding: 'utf8' });
  node(['packages/db/src/migrate-cli.ts']);
  node(['packages/db/src/seed-cli.ts', 'system']);
  api = spawn('node', ['--conditions=awbs-source', 'apps/api/src/main.ts'], { cwd: ROOT, env, stdio: ['ignore', 'inherit', 'inherit'] });
  for (let i = 0; i < 60; i++) {
    if (spawnSync('curl', ['--cacert', certFile, '-fsS', `https://127.0.0.2:${String(apiPort)}/health`]).status === 0) break;
    await sleep(250);
  }
  const result = spawnSync('node', ['scripts/playwright.ts', 'api-auth', ...process.argv.slice(2).filter((a) => a !== '--')], {
    stdio: 'inherit',
    env: {
      ...process.env,
      AWBS_E2E_PORT: String(webPort),
      AWBS_E2E_API: `https://127.0.0.2:${String(apiPort)}`,
      AWBS_E2E_HTTPS: 'true', AWBS_E2E_TLS_SPKI: spki,
      AWBS_E2E_TLS_CERT: certFile, AWBS_E2E_TLS_KEY: keyFile, NODE_EXTRA_CA_CERTS: certFile,
    },
  });
  exitCode = result.status ?? 1;
} finally {
  api?.kill('SIGTERM');
  spawnSync('docker', ['rm', '-f', '-v', name], { stdio: 'ignore' }); // -v: 익명 볼륨까지 지운다(M6 통합, docker 규칙)
  rmSync(certDir, { recursive: true, force: true });
  process.exitCode = exitCode;
}
