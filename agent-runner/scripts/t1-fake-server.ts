import { createServer } from 'node:https';
import { readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';

/*
 * T-1 ③용 가짜 서버(시험 전용). 시험 CA로 서명한 127.0.0.1 인증서로 https만 듣고, Runner의 첫 heartbeat를 받으면 표시 파일을 만든다.
 * 응답 모양은 W4 시험(test/api/https.test.ts 「첫 heartbeat」)과 같다. 토큰은 읽거나 남기지 않는다.
 *   node scripts/t1-fake-server.ts <key> <cert> <포트 파일> <heartbeat 표시 파일>
 */
const [key, cert, portFile, beatFile] = process.argv.slice(2);
if (!key || !cert || !portFile || !beatFile) { process.stderr.write('사용법: t1-fake-server.ts <key> <cert> <포트 파일> <표시 파일>\n'); process.exit(2); }
const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, async (req, res) => {
  for await (const chunk of req) void chunk;
  if (req.url === '/api/runner/heartbeat') { writeFileSync(beatFile, 'heartbeat\n'); res.writeHead(204, { 'x-current-epoch': '0' }).end(); }
  else if (req.url === '/api/runner/sessions') res.writeHead(204).end();
  else res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(req.url === '/api/runner/commands' ? { currentEpoch: 0, commands: [] }
    : req.url === '/api/runner/policy' ? { heartbeatSeconds: 60 } : { messages: [], nextCursor: null }));
});
server.listen(0, '127.0.0.1', () => { writeFileSync(portFile, `${String((server.address() as AddressInfo).port)}\n`); });
setTimeout(() => { server.close(); process.exit(0); }, 120_000).unref();
process.on('SIGTERM', () => { server.close(); process.exit(0); });
