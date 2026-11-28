import type { ServerOptions } from 'node:https';
import { pingDatabase, type Pool } from '@awbs/db';
import { errorBody, type DbHealthResponse, type ErrorBody, type HealthResponse } from '@awbs/shared';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyServerOptions } from 'fastify';
import { randomUUID } from 'node:crypto';
import { platformErrorBody } from './platform/errors.ts';
import { installSecurity, type SecurityOptions } from './platform/security.ts';
import { buildValidator, validateTransport } from './platform/validation.ts';
import { registerPlanningRoutes } from './planning/routes.ts';
import { registerTaskRoutes } from './tasks/routes.ts';
import { installExecution, type ExecutionOptions } from './execution/routes.ts';
import { registerChangeRoutes } from './changes/routes.ts';
import { registerMessageRoutes } from './messages/routes.ts';
import { registerPolicyRoutes } from './policy/routes.ts';
import { registerSettingsRoutes } from './settings/routes.ts';
import { registerProjectRoutes } from './project/routes.ts';
import { DATA_ROOT } from './reset/files.ts';
import { registerResetRoutes } from './reset/routes.ts';
import { registerDesignRoutes } from './design/routes.ts';
import { registerReportRoutes } from './reports/routes.ts';
import { registerReportPdfRoutes, type PdfOptions } from './pdf/routes.ts';
import { registerMailRoutes } from './mail/routes.ts';
import { registerNotifyRoutes } from './notify/routes.ts';
import { registerCiRoutes } from './ci/routes.ts';
import { resolveBasePipelineSha } from './ci/service.ts';

export function buildApp(pool: Pool, logger: FastifyServerOptions['logger'] = false,
  security: SecurityOptions = { origin: 'http://127.0.0.1:3100', lan: false }, execution: ExecutionOptions = {}, pdf: PdfOptions = {}, https?: ServerOptions): FastifyInstance {
  const app = Fastify({
    trustProxy: security.trustProxy ?? false,
    ...(https ? { https } : {}),
    logger,
    schemaController: { compilersFactory: { buildValidator } },
    clientErrorHandler: (error, socket) => {
      app.log.warn({ err: error }, 'client error');
      if (!socket.writable) return;
      const body = JSON.stringify(platformErrorBody('VALIDATION_FAILED', randomUUID()));
      socket.end(`HTTP/1.1 400 Bad Request\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${String(Buffer.byteLength(body))}\r\nConnection: close\r\n\r\n${body}`);
    },
    frameworkErrors: (_error, request, reply: FastifyReply) => {
      void reply.code(400).send(platformErrorBody('VALIDATION_FAILED', request.id));
    },
  });
  const proxyMissing = (security.lan || security.origin.startsWith('https:')) && !security.trustProxy?.length;
  const proxyWarning = '신뢰 프록시 설정이 없습니다. 프록시를 쓰면 AWBS_TRUST_PROXY에 실제 프록시 IP/CIDR를 지정하고 클라이언트 주소가 구분되는지 확인하세요.';
  let forwardedWithoutTrust = false;
  if (proxyMissing) app.log.warn(proxyWarning);
  app.addHook('onRequest', async request => {
    if (proxyMissing && !forwardedWithoutTrust && ['forwarded', 'x-forwarded-for', 'x-real-ip'].some(header => request.headers[header] !== undefined)) {
      forwardedWithoutTrust = true;
      app.log.warn('신뢰하지 않는 프록시 헤더를 받았습니다. 전달 주소를 무시하므로 여러 사용자가 한 주소로 보일 수 있습니다. AWBS_TRUST_PROXY를 확인하세요.');
    }
  });
  app.addHook('preHandler', validateTransport);
  installSecurity(app, pool, security);
  registerTaskRoutes(app, pool);
  installExecution(app, pool, { resolveBasePipelineSha, ...execution });
  registerCiRoutes(app, pool);
  registerChangeRoutes(app, pool);
  registerMessageRoutes(app, pool);
  registerPolicyRoutes(app, pool);
  registerSettingsRoutes(app, pool);
  registerNotifyRoutes(app, pool);
  registerPlanningRoutes(app, pool);
  registerProjectRoutes(app, pool);
  registerDesignRoutes(app, pool);
  registerReportRoutes(app, pool); // M6-01
  registerMailRoutes(app, pool); // M6-03
  // Evidence 저장·내보내기·파일 삭제가 같은 루트를 쓴다(M2 통합: M2-06 evidenceRoot와 M2-04 dataRoot 통일).
  registerResetRoutes(app, pool, execution.dataRoot ?? DATA_ROOT);
  registerReportPdfRoutes(app, pool, execution.dataRoot ?? DATA_ROOT, pdf); // M6-02: PDF 파일도 같은 루트의 세대별 폴더에 둔다

  app.get('/health', (): HealthResponse => ({ status: 'ok' }));

  app.get('/health/db', async (request, reply): Promise<DbHealthResponse | ErrorBody> => {
    try {
      return { db: 'ok', latencyMs: await pingDatabase(pool), ...(proxyMissing ? { warnings: [forwardedWithoutTrust ? `프록시 헤더를 무시하고 있습니다. ${proxyWarning}` : proxyWarning] } : {}) };
    } catch (error) {
      request.log.error({ err: error }, 'DB 확인 실패');
      return reply.code(503).send(
        errorBody({
          code: 'UNAVAILABLE',
          message: 'DB에 연결할 수 없습니다.',
          action: 'DB 상태 확인',
          fix: 'PostgreSQL 컨테이너 상태를 확인하고 다시 시도하세요.',
          requestId: request.id,
        }),
      );
    }
  });

  return app;
}
