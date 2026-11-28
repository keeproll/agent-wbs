import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import { createServer as httpServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, afterEach, expect, test, vi } from 'vitest';
import { ApiTransportError, createApiClient, type OperationId } from '../../src/api/client.ts';
import { createPinnedFetch } from '../../src/api/https.ts';
import { loadConfig } from '../../src/config.ts';
import { createGitHubClient } from '../../src/github/client.ts';
import { Secret } from '../../src/security/secret.ts';
import { tlsFixture } from '../helpers/tls.ts';

const tls = tlsFixture();
const token = new Secret('awbs-w4-test-token-0123456789abcdef');
writeFileSync(join(tls.root, 'runner-token'), token.reveal() + '\n', { mode: 0o600 });
const production = { NODE_ENV: 'production', AWBS_URL: 'https://127.0.0.1:8443', AWBS_CA_FILE: join(tls.root, 'ca.crt'), AWBS_RUNNER_TOKEN_FILE: join(tls.root, 'runner-token'), AWBS_HOME: join(tls.root, 'home'), AWBS_CALL_LIMIT: '0', AWBS_CLI_UPDATE: '0' };
const servers: (Server | ReturnType<typeof httpServer>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); })));
});
afterAll(() => rmSync(tls.root, { recursive: true, force: true }));
async function listen(handler: RequestListener, name = 'good', plain = false) {
  const server = plain ? httpServer(handler) : createServer(tls.server(name), handler);
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return `${plain ? 'http' : 'https'}://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
}
const client = (baseUrl: string, ca = tls.ca, send = createPinnedFetch(ca)) => createApiClient({ baseUrl, token, fetch: send });
const beat = { epoch: 2, body: { runnerId: 'r', version: '0', epoch: 2 } };

test('운영: 파일 토큰·CA를 읽고 systemd 자격 증명과 명시 파일의 우선순위를 지킨다', () => {
  expect(loadConfig(production).token.reveal()).toBe(token.reveal());
  expect(loadConfig(production).ca).toBe(tls.ca);
  expect(loadConfig({ ...production, AWBS_RUNNER_TOKEN_FILE: '', CREDENTIALS_DIRECTORY: tls.root }).token.reveal()).toBe(token.reveal());
  expect(() => loadConfig({ ...production, AWBS_RUNNER_TOKEN: '무시' })).toThrow('AWBS_RUNNER_TOKEN 환경 변수');
  expect(() => loadConfig({ ...production, AWBS_RUNNER_TOKEN_FILE: '', AWBS_RUNNER_TOKEN: token.reveal() })).toThrow('AWBS_RUNNER_TOKEN_FILE');
});

test.each([
  ['http', { AWBS_URL: 'http://127.0.0.1' }],
  ['CA 없음', { AWBS_CA_FILE: '' }],
  ['CA 읽기 실패', { AWBS_CA_FILE: join(tls.root, 'missing') }],
  ['상대 CA 경로', { AWBS_CA_FILE: 'ca.crt' }],
  ['CA가 아닌 인증서', { AWBS_CA_FILE: join(tls.root, 'good.crt') }],
  ['토큰 읽기 실패', { AWBS_RUNNER_TOKEN_FILE: join(tls.root, 'missing'), AWBS_RUNNER_TOKEN: token.reveal() }],
  ['상대 토큰 경로', { AWBS_RUNNER_TOKEN_FILE: 'runner-token' }],
  ['검증 환경 0', { NODE_TLS_REJECT_UNAUTHORIZED: '0' }],
  ['검증 환경 1', { NODE_TLS_REJECT_UNAUTHORIZED: '1' }],
  ['빈 검증 환경', { NODE_TLS_REJECT_UNAUTHORIZED: '' }],
  ['전역 CA', { NODE_EXTRA_CA_CERTS: join(tls.root, 'ca.crt') }],
  ['빈 전역 CA', { NODE_EXTRA_CA_CERTS: '' }],
])('운영 시작 거부: %s, 비밀·경로를 출력하지 않는다', (_label, env) => {
  expect(() => loadConfig({ ...production, ...env })).toThrow();
  try { loadConfig({ ...production, ...env }); } catch (error) {
    expect(String(error)).not.toContain(token.reveal());
    expect(String(error)).not.toContain(tls.root);
  }
});

test('PEM 오류·파일 권한 오류·잘못된 토큰은 fallback 없이 거부한다', () => {
  const bad = join(tls.root, 'bad');
  for (const text of ['not a pem', '-----BEGIN CERTIFICATE-----\nYQ==\n-----END CERTIFICATE-----']) {
    writeFileSync(bad, text);
    expect(() => loadConfig({ ...production, AWBS_CA_FILE: bad })).toThrow('AWBS_CA_FILE');
  }
  writeFileSync(bad, tls.ca); chmodSync(bad, 0);
  try { expect(() => loadConfig({ ...production, AWBS_CA_FILE: bad })).toThrow('AWBS_CA_FILE'); }
  finally { chmodSync(bad, 0o600); }
  for (const text of ['', 'short', token.reveal() + '\nsecond-line']) {
    writeFileSync(bad, text);
    expect(() => loadConfig({ ...production, AWBS_RUNNER_TOKEN_FILE: bad, AWBS_RUNNER_TOKEN: token.reveal() })).toThrow('AWBS_RUNNER_TOKEN');
  }
});

test('토큰은 실행 사용자 소유의 작은 일반 파일 0600/0400만 받는다', () => {
  const file = join(tls.root, 'checked-token');
  writeFileSync(file, token.reveal(), { mode: 0o600 });
  for (const mode of [0o644, 0o640, 0o660, 0o700]) {
    chmodSync(file, mode);
    expect(() => loadConfig({ ...production, AWBS_RUNNER_TOKEN_FILE: file })).toThrow('0600');
  }
  for (const mode of [0o600, 0o400]) {
    chmodSync(file, mode);
    expect(loadConfig({ ...production, AWBS_RUNNER_TOKEN_FILE: file }).token.reveal()).toBe(token.reveal());
  }
  const uid = process.getuid?.() ?? -1;
  const getuid = vi.spyOn(process, 'getuid').mockReturnValue(uid + 1);
  try { expect(() => loadConfig({ ...production, AWBS_RUNNER_TOKEN_FILE: file })).toThrow('실행 사용자 소유'); }
  finally { getuid.mockRestore(); }
  const link = join(tls.root, 'token-link'); symlinkSync(file, link);
  const directory = join(tls.root, 'token-directory'); mkdirSync(directory);
  for (const path of [link, directory, '/dev/zero']) expect(() => loadConfig({ ...production, AWBS_RUNNER_TOKEN_FILE: path })).toThrow('일반 파일');
  chmodSync(file, 0o600); writeFileSync(file, 'x'.repeat(4097));
  expect(() => loadConfig({ ...production, AWBS_RUNNER_TOKEN_FILE: file })).toThrow('4 KiB');
  expect(() => loadConfig({ ...production, AWBS_RUNNER_TOKEN_FILE: '', CREDENTIALS_DIRECTORY: join(tls.root, 'missing') })).toThrow('CREDENTIALS_DIRECTORY/runner-token');
  expect(() => loadConfig({ ...production, AWBS_RUNNER_TOKEN: '' })).toThrow('AWBS_RUNNER_TOKEN 환경 변수');
});

test('FIFO 토큰을 읽으며 멈추지 않는다', { timeout: 15_000 }, () => {
  const fifo = join(tls.root, 'token-fifo'); execFileSync('mkfifo', ['-m', '600', fifo]);
  const code = `import assert from 'node:assert/strict'; import {loadConfig} from ${JSON.stringify(new URL('../../src/config.ts', import.meta.url).href)};
    assert.throws(() => loadConfig(${JSON.stringify({ ...production, AWBS_RUNNER_TOKEN_FILE: fifo })}), /일반 파일/);`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env: {}, encoding: 'utf8', timeout: 10_000 });
  expect(result.status, result.stderr).toBe(0);
});

test.each(['good', 'wrong-name', 'expired', 'other-ca', 'plain'])('실제 API TLS: %s', async name => {
  let received = 0;
  const url = await listen((_req, res) => { received++; res.writeHead(204, { 'x-current-epoch': '3' }).end(); }, ['wrong-name', 'expired'].includes(name) ? name : 'good', name === 'plain');
  const api = client(url.replace('http:', 'https:'), name === 'other-ca' ? tls.read('other.crt') : tls.ca);
  if (name === 'good') {
    const result = await api('heartbeat', beat);
    expect(result.status).toBe(204); expect(result.headers.get('x-current-epoch')).toBe('3');
    expect(received).toBe(1);
  } else { await expect(api('heartbeat', beat)).rejects.toBeInstanceOf(ApiTransportError); expect(received).toBe(0); }
});

const fixtures = JSON.parse(readFileSync(new URL('../../../agent-wbs/contracts/fixtures/runner.json', import.meta.url), 'utf8')) as { id: OperationId; params?: Record<string, string>; query?: Record<string, string>; body?: Record<string, unknown>; status: number; response?: unknown }[];
test('계약의 모든 API: JSON·FormData·Response를 실제 CA 고정 어댑터로 처리한다', async () => {
  let fixture = fixtures[0] as (typeof fixtures)[number];
  const url = await listen(async (req, res) => {
    expect(req.headers.authorization).toBe(`Bearer ${token.reveal()}`);
    expect(req.headers['x-project-epoch']).toBe('2');
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    if (fixture.id === 'uploadEvidence') {
      const form = await new Response(body, { headers: { 'content-type': req.headers['content-type'] ?? '' } }).formData();
      expect(await (form.get('file') as File).text()).toBe(String(fixture.body?.file));
      expect(form.get('fence')).toBe(String(fixture.body?.fence));
    } else if (fixture.body) expect(JSON.parse(body.toString())).toEqual(fixture.body);
    res.writeHead(fixture.status, { 'content-type': 'application/json' }).end(fixture.response === undefined ? '' : JSON.stringify(fixture.response));
  });
  const api = client(url);
  for (const next of fixtures) {
    fixture = next;
    const request = { ...next, epoch: 2, idempotencyKey: 'w4', ...(next.body && { body: next.id === 'uploadEvidence' ? { ...next.body, file: new Blob([String(next.body.file)]) } : next.body }) };
    const call = api as unknown as (id: OperationId, request: unknown) => Promise<{ status: number; body: unknown }>;
    expect(await call(next.id, request)).toMatchObject({ status: next.status, body: next.response });
  }
});

test('다른 주소로 redirect하지 않아 토큰이 새지 않는다', async () => {
  let leaked = 0;
  const target = await listen((_req, res) => { leaked++; res.writeHead(204).end(); });
  const url = await listen((_req, res) => res.writeHead(307, { location: target }).end());
  await expect(client(url)('heartbeat', beat)).rejects.toMatchObject({ status: 307 });
  expect(leaked).toBe(0);
});

test('304·오류 응답·Retry-After를 바꾸지 않고 전달한다', async () => {
  let status = 304;
  const url = await listen((_req, res) => res.writeHead(status, { 'retry-after': '7', etag: '"w4"' }).end(status === 304 ? '' : '<html>'));
  const api = client(url);
  expect(await api('getRunnerPolicy', { epoch: 2, ifNoneMatch: '"w4"' })).toMatchObject({ status: 304, body: undefined });
  status = 502;
  await expect(api('heartbeat', beat)).rejects.toMatchObject({ name: 'ApiError', status: 502, retryAfter: '7' });
});

test('API timeout·이미 중단된 신호·응답 본문 도중 중단을 지킨다', async () => {
  let abort: (() => void) | undefined;
  const url = await listen((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.flushHeaders(); res.write('{'); abort?.(); });
  const controller = new AbortController(); controller.abort();
  await expect(createPinnedFetch(tls.ca)(url, { redirect: 'manual', signal: controller.signal })).rejects.toThrow();
  const body = new AbortController();
  const response = await createPinnedFetch(tls.ca)(url, { redirect: 'manual', signal: body.signal });
  body.abort();
  await expect(response.text()).rejects.toThrow();
  let expected = 10_000;
  const called = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
    expect(ms).toBe(expected);
    const timeout = new AbortController();
    abort = () => timeout.abort(new DOMException('시험 timeout', 'TimeoutError'));
    return timeout.signal;
  });
  await expect(client(url)('getCommands', { epoch: 2 })).rejects.toBeInstanceOf(ApiTransportError);
  expect(called).toHaveBeenCalledOnce();
  expected = 120_000;
  await expect(client(url)('uploadEvidence', { params: { attemptId: 'a' }, epoch: 2, idempotencyKey: 'w4',
    body: { file: new Blob(['log']), kind: 'log', sha256: 'c'.repeat(64), size: 3, fence: 1 } })).rejects.toBeInstanceOf(ApiTransportError);
});

test('서버만 사설 CA를 믿고 GitHub 기본 fetch는 같은 인증서를 거부한다', async () => {
  let received = 0;
  const url = await listen((_req, res) => { received++; res.writeHead(204).end(); });
  await client(url)('heartbeat', beat);
  const github = createGitHubClient({ repo: { owner: 'o', repo: 'r' }, token: async () => token, baseUrl: url });
  expect((await github.checkConnection('token')).ok).toBe(false);
  await expect(fetch(url)).rejects.toThrow();
  expect(received).toBe(1);
});

test.each(['NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_EXTRA_CA_CERTS'])('T-9: %s가 있으면 실제 Runner가 요청 0건으로 종료한다', async name => {
  let received = 0;
  const url = await listen((_req, res) => { received++; res.writeHead(204).end(); });
  const child = spawn(process.execPath, [new URL('../../src/main.ts', import.meta.url).pathname], { env: { ...production, AWBS_URL: url, [name]: name === 'NODE_EXTRA_CA_CERTS' ? production.AWBS_CA_FILE : '0' } });
  let output = ''; child.stdout.on('data', data => { output += String(data); }); child.stderr.on('data', data => { output += String(data); });
  try {
    expect((await once(child, 'close'))[0]).toBe(2);
    expect(output).toContain(name); expect(output).not.toContain(token.reveal()); expect(received).toBe(0);
  } finally { if (child.exitCode === null) child.kill('SIGKILL'); }
});

test('main은 NODE_ENV가 development여도 서비스에서는 CA 고정 fetch로 첫 heartbeat를 보낸다', { timeout: 20_000 }, async () => {
  let heartbeat = false;
  const url = await listen(async (req, res) => {
    for await (const chunk of req) void chunk;
    if (req.url === '/api/runner/heartbeat') { heartbeat = true; res.writeHead(204, { 'x-current-epoch': '0' }).end(); }
    else if (req.url === '/api/runner/sessions') res.writeHead(204).end();
    else res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(req.url === '/api/runner/commands' ? { currentEpoch: 0, commands: [] }
      : req.url === '/api/runner/policy' ? { heartbeatSeconds: 60 } : { messages: [], nextCursor: null }));
  });
  const child = spawn(process.execPath, [new URL('../../src/main.ts', import.meta.url).pathname, '--development'], { env: { ...production,
    PATH: process.env.PATH, NODE_ENV: 'development', AWBS_HOME: join(tls.root, 'main-home'), AWBS_URL: url, CREDENTIALS_DIRECTORY: tls.root } });
  const closed = once(child, 'close');
  let output = ''; child.stdout.on('data', data => { output += String(data); }); child.stderr.on('data', data => { output += String(data); });
  try {
    await vi.waitFor(() => { expect(heartbeat).toBe(true); }, { timeout: 10_000 });
    child.kill('SIGTERM');
    expect((await closed)[0]).toBe(0);
    expect(output).not.toContain(token.reveal());
  } finally { if (child.exitCode === null) { child.kill('SIGKILL'); await closed; } }
});

test.each(['', 'development', 'test', 'prod', 'Production'])('실제 서비스에서 개발 인자·NODE_ENV=%s로 TLS 거부를 끌 수 없다', async NODE_ENV => {
  let received = 0;
  const url = await listen((_req, res) => { received++; res.writeHead(204).end(); });
  const child = spawn(process.execPath, [new URL('../../src/main.ts', import.meta.url).pathname, '--development'], { env: {
    ...production, NODE_ENV, CREDENTIALS_DIRECTORY: '', AWBS_URL: url, NODE_TLS_REJECT_UNAUTHORIZED: '0', NODE_EXTRA_CA_CERTS: production.AWBS_CA_FILE,
  } });
  let output = ''; child.stderr.on('data', data => { output += String(data); });
  try {
    expect((await once(child, 'close'))[0]).toBe(2);
    expect(output).toContain('NODE_EXTRA_CA_CERTS'); expect(received).toBe(0);
    expect(output).not.toContain(token.reveal());
  } finally { if (child.exitCode === null) child.kill('SIGKILL'); }
});
