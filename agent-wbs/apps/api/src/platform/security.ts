import { timingSafeEqual } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import assert from 'node:assert/strict';
import type { Pool, PoolClient } from '@awbs/db';
import { OPERATIONS, type Operation } from '@awbs/shared/api';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { deviceTokenHash, verifyLoginPin } from './login-pin.ts';
import { randomToken, tokenHash } from './credentials.ts';
import { installErrors, PlatformError } from './errors.ts';
import { loginAdmission } from './login-admission.ts';
import { dropChanges, flushChanges } from '../changes/events.ts';
import { changedRunnerReference, redactRunnerInput, redactText } from './redact.ts';

export interface SecurityOptions { origin: string; lan: boolean; port?: number; loginPinHash?: string; loginPinTag?: string; loginDeviceKey?: string; trustProxy?: string[]; now?: () => number }
interface Session { token_hash: string; expires_at: Date; csrf: string }
interface StoredResponse { status: number; payload: string | null; headers: Record<string, string> }
interface Context {
  operation: Operation | undefined;
  principal: string;
  currentEpoch: number;
  epoch: number;
  session?: Session;
  client?: PoolClient;
  idempotency?: { key: string; hash: string; project: string | null };
  /** 오류 응답이어도 트랜잭션을 커밋한다. 업무 처리기가 「보류 판정과 함께 남길 기록(판단 job)」만 쓴 뒤 켠다. 500은 언제나 롤백. */
  commitOnError?: boolean;
  /** 보고서 생성(createReport)의 기준점(M6-01): 트랜잭션을 열기 전에 잡은 커밋 시계 값 */
  reportAnchor?: string;
  /** 보고서 생성 직렬화 잠금(세션 잠금)을 잡았는지. finish가 커밋·되돌림 뒤에 푼다. */
  reportLock?: boolean;
}
declare module 'fastify' { interface FastifyRequest { platform: Context | null } }

const write = (request: FastifyRequest) => !['GET', 'HEAD', 'OPTIONS'].includes(request.method);
const cookieToken = (request: FastifyRequest, name: string): string => {
  const cookies = request.headers.cookie?.split(';').map((part) => part.trim()).filter((part) => part.startsWith(`${name}=`)) ?? [];
  return cookies.length === 1 ? (cookies[0]?.slice(name.length + 1) ?? '') : '';
};
const equal = (a: string, b: string) => Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
};

/**
 * 기간 지정 보고서 생성을 한 번에 하나씩 처리하는 세션 잠금(M6-01 재리뷰 3 문제 2).
 * 왜: 보고서 요청은 반복 읽기로 열려 읽기 시점이 첫 조회 때 정해진다. 같은 멱등 키 요청이나 번호 발급을 그 뒤에 기다리면,
 * 앞 요청이 저장한 응답·번호를 보지 못한다. 그래서 **읽기 시점을 정하기 전에** 이 잠금으로 차례를 세운다.
 */
const REPORT_CREATE_LOCK = 'awbs:report-create';

async function finish(request: FastifyRequest, commit: boolean): Promise<void> {
  const context = request.platform;
  const client = context?.client;
  if (!client || !context) return;
  delete context.client;
  try {
    // 트랜잭션 중간에 모아 둔 변경 이벤트는 모든 업무 잠금 뒤, 커밋 직전에 쓴다(changes/events.ts deferChange).
    if (commit) await flushChanges(client); else dropChanges(client);
    await client.query(commit ? 'commit' : 'rollback');
    if (context.reportLock) { await client.query(`select pg_advisory_unlock(hashtextextended('${REPORT_CREATE_LOCK}',0))`); delete context.reportLock; }
  } catch (error) { dropChanges(client); client.release(true); throw error; }
  client.release();
}

export function installSecurity(app: FastifyInstance, pool: Pool, options: SecurityOptions): void {
  installErrors(app, pool);
  app.decorateRequest('platform', null);
  const originUrl = new URL(options.origin);
  const secure = originUrl.protocol === 'https:';
  const cookieName = secure ? '__Host-awbs_session' : 'awbs_session';
  const clock = options.now ?? (() => performance.timeOrigin + performance.now());
  const admission = loginAdmission(Math.max(1, Math.min(2, (pool.options.max ?? 10) - 1)));
  const admitted = new WeakSet<FastifyRequest>();
  const releaseAdmission = (request: FastifyRequest) => { if (admitted.delete(request)) admission.leave(); };
  app.addHook('preValidation', async (request, reply) => {
    if (request.method !== 'POST' || request.routeOptions.url !== '/api/auth/session') return;
    if (!admission.enter()) {
      reply.header('Retry-After', '5');
      throw new PlatformError('RATE_LIMITED');
    }
    admitted.add(request);
  });
  app.addHook('onResponse', async request => { releaseAdmission(request); });
  app.addHook('onRoute', (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const method of methods) {
      if (!OPERATIONS.some((op) => op.path === route.url && (op.method === method || method === 'HEAD' && op.method === 'GET'))) {
        throw new Error(`경로에 권한 선언이 없습니다: ${method} ${route.url}`);
      }
    }
  });

  app.addHook('preValidation', async (request) => {
    const operation = OPERATIONS.find((op) => op.path === request.routeOptions.url && (op.method === request.method || request.method === 'HEAD' && op.method === 'GET'));
    // 미등록 요청은 404 처리기로 간다. 등록 경로는 onRoute에서 권한 선언을 확인한다.
    const principal = operation?.principal ?? 'none';
    const context: Context = { operation, principal, currentEpoch: 0, epoch: 0 };
    request.platform = context;
    if (principal === 'none' && operation?.id !== 'login') return;
    if (principal === 'runner' || principal === 'lead' && request.headers.authorization !== undefined) {
      const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(request.headers.authorization ?? '')?.[1];
      const token = bearer ? (await pool.query<{ runner_id: string }>('select runner_id from runner_tokens where token_hash=$1 and revoked_at is null', [tokenHash(bearer)])).rows[0] : undefined;
      if (!token) throw new PlatformError(principal === 'runner' ? 'RUNNER_UNAUTHORIZED' : 'LEAD_UNAUTHORIZED');
      if (principal !== 'runner') throw new PlatformError('FORBIDDEN_PRINCIPAL');
      context.principal = `runner:${token.runner_id}`;
      const epoch = request.headers['x-project-epoch'];
      if (typeof epoch !== 'string' || !/^(0|[1-9]\d*)$/.test(epoch)) {
        throw new PlatformError('VALIDATION_FAILED', {}, [{ path: 'x-project-epoch', rule: 'pattern', message: '세대 번호 헤더는 0 이상의 정수 형식이어야 합니다.' }]);
      }
      if (Number(epoch) > 2_147_483_647) {
        throw new PlatformError('VALIDATION_FAILED', {}, [{ path: 'x-project-epoch', rule: 'maximum', message: '세대 번호는 2147483647 이하여야 합니다.' }]);
      }
      context.epoch = Number(epoch);
      const body = request.body as { runnerId?: unknown } | undefined;
      if (body?.runnerId !== undefined && body.runnerId !== token.runner_id) throw new PlatformError('FORBIDDEN_PRINCIPAL');
    } else if (principal === 'lead') {
      const token = cookieToken(request, cookieName);
      const session = token ? (await pool.query<Session>('select token_hash,expires_at,csrf from lead_sessions where token_hash=$1 and expires_at>now() and pin_hash=$2', [tokenHash(token), options.loginPinTag ?? ''])).rows[0] : undefined;
      if (!session) throw new PlatformError('LEAD_UNAUTHORIZED');
      context.session = session;
    }
    if (write(request) && principal !== 'runner') {
      const csrf = request.headers['x-csrf-token'];
      const origin = request.headers.origin;
      const originAllowed = origin === options.origin;
      if (!originAllowed || principal === 'lead' && (typeof csrf !== 'string' || !equal(csrf, context.session?.csrf ?? ''))) throw new PlatformError('FORBIDDEN_PRINCIPAL');
    }
    const state = (await pool.query<{ epoch: number }>('select epoch from system_state where id=1')).rows[0];
    assert(state, '시스템 초기값이 필요합니다.');
    context.currentEpoch = state.epoch;
    if (principal !== 'runner') context.epoch = context.currentEpoch;
    if (principal === 'runner' && (context.epoch > context.currentEpoch || !operation?.staleEpoch && context.epoch !== context.currentEpoch)) throw new PlatformError('EPOCH_MISMATCH', { currentEpoch: context.currentEpoch });
  });

  app.addHook('preHandler', async (request, reply) => {
    const context = request.platform;
    assert(context);
    const operation = context.operation;
    if (operation?.principal === 'none' && operation.id !== 'login') return;
    if (!write(request) && operation?.principal !== 'runner') return;
    if (!operation) return;
    const key = request.headers['idempotency-key'];
    if (operation?.idempotency === 'required' && key === undefined) throw new PlatformError('IDEMPOTENCY_KEY_REQUIRED');
    if (key !== undefined && (typeof key !== 'string' || key.length === 0 || key.length > 255 || /[^\x21-\x7e]/.test(key))) throw new PlatformError('VALIDATION_FAILED');
    const client = await pool.connect();
    context.client = client;
    if (operation?.id === 'createReport') {
      // M6-01 보고서: ① 생성 차례 잠금 ② 기준점(자동 커밋) ③ 반복 읽기. 스냅샷과 저장이 한 연결·한 시점이 된다(reports/service.ts).
      await client.query(`select pg_advisory_lock(hashtextextended('${REPORT_CREATE_LOCK}',0))`);
      context.reportLock = true;
      const anchor = (await client.query<{ at: string }>(`select to_char(public.awbs_report_anchor() at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') at`)).rows[0]?.at;
      if (anchor) context.reportAnchor = anchor;
      await client.query('begin isolation level repeatable read');
    } else await client.query('begin');
    if (operation?.id === 'resetProject') {
      const state = (await client.query<{ epoch: number }>('select public.lock_epoch_exclusive() as epoch')).rows[0];
      assert(state);
      const current = state.epoch;
      const expected = (request.body as { epoch?: unknown } | undefined)?.epoch;
      if (typeof expected !== 'number' || !Number.isInteger(expected) || expected < 0 || expected > 2_147_483_647) {
        const rule = typeof expected !== 'number' || !Number.isInteger(expected) ? 'type' : expected < 0 ? 'minimum' : 'maximum';
        throw new PlatformError('VALIDATION_FAILED', {}, [{ path: 'epoch', rule, message: '세대 번호는 0~2147483647의 정수여야 합니다.' }]);
      }
      context.currentEpoch = current;
      context.epoch = expected;
    } else if (operation?.staleEpoch) {
      // 정리 완료 함수는 감사 행과 시스템 상태를 함께 바꾸므로 처음부터 배타적으로 잠근다.
      const state = (await client.query<{ epoch: number }>(operation.id === 'reportCommandResult'
        ? 'select public.lock_epoch_exclusive() as epoch' : 'select public.lock_current_epoch() as epoch')).rows[0];
      assert(state);
      context.currentEpoch = state.epoch;
    } else await client.query('select public.lock_epoch($1)', [context.epoch]);
    if (operation?.id === 'reportCommandResult' || operation?.id === 'checkCleanupWrite') {
      const command = (await client.query<{ epoch: number }>('select epoch from runner_commands where id::text=$1', [(request.params as { id: string }).id])).rows[0];
      if (!command) throw new PlatformError('NOT_FOUND', { resource: 'runner_command' });
      if (command.epoch !== context.epoch) throw new PlatformError('EPOCH_MISMATCH', { currentEpoch: context.currentEpoch });
    }
    const checkResetEpoch = () => {
      if (operation?.id === 'resetProject' && context.epoch !== context.currentEpoch) throw new PlatformError('EPOCH_MISMATCH', { currentEpoch: context.currentEpoch });
    };
    if (typeof key !== 'string' || !operation || operation.idempotency === 'none') { checkResetEpoch(); return; }
    // 초기화는 프로젝트 행을 지우고, 등록은 프로젝트 행을 만든다. 처리 전후로 프로젝트 범위가 바뀌므로
    // 두 요청의 재전송 응답은 바뀌지 않는 전역 범위(epoch·주체·키)에 저장한다.
    const project = operation.id === 'resetProject' || operation.id === 'createProject' ? null : (await client.query<{ id: string }>('select id from projects')).rows[0]?.id ?? null;
    const hash = tokenHash(`${request.method}\n${request.url}\n${canonical(request.body)}`);
    const scope = canonical([project, context.epoch, context.principal, key]);
    await client.query('select pg_advisory_xact_lock(hashtextextended($1,0))', [scope]);
    const existing = (await client.query<{ request_hash: string; response: StoredResponse }>(
      'select request_hash,response from idempotency_keys where project_id is not distinct from $1::uuid and epoch=$2 and principal=$3 and key=$4', [project, context.epoch, context.principal, key],
    )).rows[0];
    if (existing) {
      if (existing.request_hash !== hash) throw new PlatformError('IDEMPOTENCY_CONFLICT');
      reply.code(existing.response.status).headers(existing.response.headers).header('Idempotency-Replayed', 'true');
      return reply.send(existing.response.payload);
    }
    checkResetEpoch();
    context.idempotency = { key, hash, project };
  });

  app.addHook('preHandler', async (request) => {
    if (request.platform?.operation?.principal !== 'runner') return;
    const file = (request.body as { file?: unknown } | undefined)?.file;
    // 파일을 고치면 보고한 지문이 달라진다. 텍스트에 비밀이 남았으면 저장 전에 거부한다.
    if (Buffer.isBuffer(file) && isUtf8(file) && redactText(file.toString('utf8')) !== file.toString('utf8')) {
      throw new PlatformError('VALIDATION_FAILED', {}, [{ path: 'file', rule: 'secret', message: '증거 파일의 비밀값을 먼저 가린 뒤 다시 보내세요.' }]);
    }
    // 원문으로 멱등 키를 대조한 뒤, 모든 Runner 자유 글을 저장 입구 한 곳에서 가린다.
    const clean = redactRunnerInput(request.body);
    if (changedRunnerReference(request.body, clean)) {
      throw new PlatformError('VALIDATION_FAILED', {}, [{ path: 'body', rule: 'secret', message: '식별자나 파일 경로의 비밀값을 먼저 제거한 뒤 다시 보고하세요.' }]);
    }
    // 커밋·트리 지문에 묶인 원문은 바꿔 저장하지 않는다. 비밀이 있으면 원본부터 고쳐야 한다.
    const anchored = request.platform.operation.id === 'reportDesignSnapshot' ? ['files', 'items', 'components']
      : request.platform.operation.id === 'reportInputChanges' ? ['changes', 'pipelineObservation'] : [];
    if (anchored.some(key => JSON.stringify((request.body as Record<string, unknown>)[key]) !== JSON.stringify((clean as Record<string, unknown>)[key]))) {
      throw new PlatformError('VALIDATION_FAILED', {}, [{ path: 'body', rule: 'secret', message: '커밋에 묶인 원문의 비밀값을 먼저 제거한 뒤 다시 보고하세요.' }]);
    }
    request.body = clean;
  });

  app.addHook('onSend', async (request, reply, payload) => {
    const context = request.platform;
    if (context?.operation?.id === 'heartbeat') reply.header('X-Current-Epoch', context.currentEpoch);
    const commit = reply.statusCode < 400 || (context?.commitOnError === true && reply.statusCode < 500);
    // 기록을 커밋하는 4xx도 응답을 저장해야 재전송으로 같은 이력을 다시 쓰지 않는다.
    if (context?.client && commit && context.idempotency) {
      if (payload != null && typeof payload !== 'string') throw new Error('멱등 응답은 JSON 문자열이어야 합니다.');
      const headers: Record<string, string> = {};
      for (const name of ['content-type', 'etag', 'location', 'content-disposition', 'x-current-epoch']) {
        const value = reply.getHeader(name);
        if (value !== undefined) headers[name] = String(value);
      }
      const saved: StoredResponse = { status: reply.statusCode, payload: payload ?? null, headers };
      const { project, key, hash } = context.idempotency;
      await context.client.query('insert into idempotency_keys(project_id,epoch,principal,key,request_hash,response) values($1,$2,$3,$4,$5,$6)', [project, context.epoch, context.principal, key, hash, saved]);
    }
    await finish(request, commit);
    return payload;
  });
  // onError는 onSend보다 먼저 실행된다. 보류 기록을 커밋하기로 한 요청은 onSend에서 커밋 여부를 정한다.
  app.addHook('onError', async (request) => { if (!request.platform?.commitOnError) await finish(request, false); });
  app.addHook('onRequestAbort', async (request) => { try { await finish(request, false); } finally { releaseAdmission(request); } });
  app.addHook('onTimeout', async (request) => { try { await finish(request, false); } finally { releaseAdmission(request); } });

  const cookie = (token: string, maxAge: number) => `${cookieName}=${token}; Path=/; Max-Age=${String(maxAge)}; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`;
  const login = OPERATIONS.find((op) => op.id === 'login');
  assert(login?.body);
  app.post('/api/auth/session', { bodyLimit: 256, schema: { body: login.body } }, async (request, reply) => {
    const client = request.platform?.client;
    assert(client);
    const input = request.body as { method: 'pin'; pin: string };
    // 한 전역 행을 먼저 잠가 여러 요청·프로세스에서도 실패 횟수를 잃지 않는다.
    await client.query("insert into login_guards(key) values('*') on conflict do nothing");
    const global = (await client.query<{ failures: number; blocked_until: string; seen_at: string }>("select * from login_guards where key='*' for update")).rows[0];
    assert(global);
    const now = Math.max(Math.floor(clock()), Number(global.seen_at));
    const deviceToken = cookieToken(request, '__Host-awbs_device');
    const deviceHash = secure && options.loginDeviceKey && /^[A-Za-z0-9_-]{43}$/.test(deviceToken)
      ? deviceTokenHash(deviceToken, options.loginDeviceKey) : undefined;
    // 교체된 옛 표식은 면제하지 않으며 동시 이중 로그인만 짧게 거부한다.
    if (deviceHash && (await client.query('select key from login_guards where key=$1 and blocked_until>$2', [`rotated-device:${deviceHash}`, now])).rowCount) {
      reply.header('Retry-After', '5');
      throw new PlatformError('RATE_LIMITED');
    }
    const remembered = deviceHash ? (await client.query<{ id: string }>(
      'select id from remembered_devices where token_hmac=$1 and pin_tag=$2 and expires_at>$3',
      [deviceHash, options.loginPinTag, now],
    )).rows[0] : undefined;
    const address = `ip:${tokenHash(request.ip.replace(/^::ffff:/, ''))}`;
    const guardKeys = remembered && deviceHash ? [`device:${deviceHash}`] : [address];
    await client.query('insert into login_guards(key) select unnest($1::text[]) on conflict do nothing', [guardKeys]);
    const guards = (await client.query<{ key: string; failures: number; blocked_until: string }>(
      'select key,failures,blocked_until from login_guards where key=any($1::text[]) order by key for update', [guardKeys],
    )).rows;
    const blockedUntil = Math.max(remembered ? 0 : Number(global.blocked_until), ...guards.map(guard => Number(guard.blocked_until)));
    if (blockedUntil > now) {
      reply.header('Retry-After', Math.max(1, Math.ceil((blockedUntil - now) / 1000)));
      throw new PlatformError('RATE_LIMITED');
    }
    const valid = verifyLoginPin(input.pin, options.loginPinHash ?? '');
    // 잠금에 5초를 더해 약 2.3초의 벽시계 역행에도 최소 대기 시간을 지킨다.
    if (!remembered) {
      const failures = valid ? 0 : global.failures + 1;
      const delay = failures < 5 ? 0 : Math.min(3_600_000, 5_000 * 2 ** Math.min(10, failures - 5)) + 5_000;
      await client.query("update login_guards set failures=$1,blocked_until=$2,seen_at=$3 where key='*'", [failures, delay ? now + delay : 0, now]);
    } else {
      // 기억된 기기의 성공은 전체 실패를 지우지 않아 공격자가 짧은 대기를 다시 얻지 못한다.
      await client.query("update login_guards set seen_at=$1 where key='*'", [now]);
    }
    for (const guard of guards) {
      const failures = valid ? 0 : guard.failures + 1;
      const delay = failures < 5 ? 0 : Math.min(86_400_000, 900_000 * 2 ** Math.min(7, failures - 5)) + 5_000;
      await client.query('update login_guards set failures=$2,blocked_until=$3,seen_at=$4 where key=$1', [guard.key, failures, delay ? now + delay : 0, now]);
    }
    await client.query("delete from login_guards where key<>'*' and key<>$1 and seen_at<$2 and blocked_until<$3", [address, now - 7 * 86_400_000, now]);
    if (!valid) {
      assert(request.platform);
      request.platform.commitOnError = true;
      throw new PlatformError('LOGIN_FAILED');
    }
    const old = cookieToken(request, cookieName);
    if (old) await client.query('delete from lead_sessions where token_hash=$1', [tokenHash(old)]);
    const token = randomToken();
    const csrf = randomToken();
    await client.query("insert into lead_sessions(token_hash,expires_at,csrf,pin_hash) values($1,now()+interval '12 hours',$2,$3)", [tokenHash(token), csrf, options.loginPinTag]);
    const cookies = [cookie(token, 43_200)];
    if (secure && options.loginDeviceKey) {
      await client.query('delete from remembered_devices where expires_at<=$1 or pin_tag<>$2', [now, options.loginPinTag]);
      const nextDeviceToken = randomToken();
      const nextHash = deviceTokenHash(nextDeviceToken, options.loginDeviceKey);
      const expires = now + 90 * 86_400_000;
      if (remembered) {
        assert(deviceHash);
        await client.query('insert into login_guards(key,blocked_until,seen_at) values($1,$2,$3) on conflict(key) do update set blocked_until=$2,seen_at=$3', [`rotated-device:${deviceHash}`, now + 15_000, now]);
        await client.query('update remembered_devices set token_hmac=$1,last_used_at=$2,expires_at=$3 where id=$4', [nextHash, now, expires, remembered.id]);
      } else {
        // 이번 기기는 남기고 마지막 PIN 인증이 오래된 기기부터 지운다.
        await client.query('delete from remembered_devices where id in (select id from remembered_devices order by last_used_at desc,created_at desc,id desc offset 9)');
        await client.query('insert into remembered_devices(token_hmac,pin_tag,last_used_at,expires_at) values($1,$2,$3,$4)', [nextHash, options.loginPinTag, now, expires]);
      }
      cookies.push(`__Host-awbs_device=${nextDeviceToken}; Path=/; Max-Age=7776000; HttpOnly; SameSite=Strict; Secure`);
    }
    return reply.header('Cache-Control', 'no-store').header('Set-Cookie', cookies.length === 1 ? cookies[0] : cookies).code(204).send();
  });
  app.get('/api/session', (request, reply) => {
    const session = request.platform?.session;
    assert(session);
    return reply.header('Cache-Control', 'no-store').send({ principal: 'lead', method: 'pin', expiresAt: session.expires_at.toISOString(), csrfToken: session.csrf });
  });
  app.delete('/api/auth/session', async (request, reply) => {
    const context = request.platform;
    assert(context?.client && context.session);
    await context.client.query('delete from lead_sessions where token_hash=$1', [context.session.token_hash]);
    return reply.header('Set-Cookie', cookie('', 0)).code(204).send();
  });
}
