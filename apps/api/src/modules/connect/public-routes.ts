import { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  browserLoginInputBody,
  browserLoginOtpBody,
  browserLoginRetryBody,
  connectSessionPreview,
  connectSessionStartBody,
} from '../../contracts.js';
import { AppError } from '../../lib/errors.js';
import { assertTeamLinked } from '../../lib/team-link.js';
import { passThrough } from '../../lib/upstream.js';
import { assertCsrf } from '../../plugins/csrf.js';
import { claimAccount } from '../accounts/ownership.js';
import { getConnectSecrets } from './secrets.js';
import {
  completeConnectSession,
  previewConnectSession,
  requireConnectSession,
  requireLiveJobConnectSession,
  requirePendingConnectSession,
} from './service.js';

type JobRecord = { sessionId: string; teamId: string; streamToken: string; at: number };

const JOB_TTL_MS = 11 * 60_000;

/**
 * Public routes for the hosted/embedded creator login page (`/connect/:token`), mounted at `/api/connect`.
 * Outside `/v1`, so passwords, 2FA codes, and live cookies never enter `request_log`. Writes require the
 * dashboard CSRF headers (the hosted page is served from `APP_URL`, so even inside a CRM iframe its Origin matches).
 */
export default async function connectPublicRoutes(app: FastifyInstance) {
  const jobs = new Map<string, JobRecord>();
  const prune = () => {
    const cutoff = Date.now() - JOB_TTL_MS;
    for (const [id, rec] of jobs) if (rec.at < cutoff) jobs.delete(id);
  };
  const owned = (jobId: string, sessionId: string): JobRecord => {
    prune();
    const rec = jobs.get(jobId);
    if (!rec) throw new AppError(404, 'job_not_found', 'No such login job');
    if (rec.sessionId !== sessionId) throw new AppError(403, 'job_forbidden', 'This login belongs to another connect session');
    return rec;
  };

  const r = app.withTypeProvider<ZodTypeProvider>();
  const tags = ['dashboard'];
  const tokenParams = z.object({ token: z.string().min(1).max(100) });
  const jobParams = z.object({ token: z.string().min(1).max(100), jobId: z.string().min(1).max(128) });

  r.get(
    '/:token',
    { schema: { tags, params: tokenParams, response: { 200: connectSessionPreview } } },
    async (request) => previewConnectSession(request.params.token),
  );

  // SSE screencast + state (EventSource cannot set custom headers, authenticated by session token + per-job streamToken).
  r.get(
    '/:token/jobs/:jobId/stream',
    {
      schema: {
        tags,
        params: jobParams,
        querystring: z.object({ streamToken: z.string().min(1) }),
      },
    },
    async (request, reply) => {
      const session = await requireConnectSession(request.params.token);
      const rec = owned(request.params.jobId, session.id);
      if (rec.streamToken !== request.query.streamToken) throw new AppError(404, 'job_not_found', 'No such login job');
      const res = await app.upstream.browserLoginStream(request.params.jobId, request.query.streamToken);
      if (!res.ok || !res.body) throw new AppError(502, 'upstream_error', 'The upstream would not stream the login');
      reply.raw.setHeader('content-type', 'text/event-stream');
      reply.raw.setHeader('cache-control', 'no-cache');
      reply.raw.setHeader('x-accel-buffering', 'no');
      return reply.send(Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]));
    },
  );

  r.post(
    '/:token/start',
    {
      schema: { tags, params: tokenParams, body: connectSessionStartBody },
      preHandler: async (request) => assertCsrf(request),
    },
    async (request, reply) => {
      const session = await requirePendingConnectSession(request.params.token);
      await assertTeamLinked(session.teamId);
      const secrets = getConnectSecrets(session.id);
      const { email, password, proxy } = request.body;
      const upstreamPayload: Record<string, unknown> = {
        email,
        password,
        backend: session.backend,
      };
      if (session.backend === 'browserbase') {
        if (!secrets?.browserbaseApiKey || !secrets?.browserbaseProjectId) {
          throw new AppError(410, 'connect_session_expired', 'This connect link has expired. Ask your app for a new link.');
        }
        upstreamPayload.browserbase_api_key = secrets.browserbaseApiKey;
        upstreamPayload.browserbase_project_id = secrets.browserbaseProjectId;
      }
      if (session.proxyLabel) upstreamPayload.proxy_label = session.proxyLabel;
      else if (secrets?.proxy) upstreamPayload.proxy = secrets.proxy;
      else if (session.backend === 'local' && proxy) upstreamPayload.proxy = proxy;

      const res = await app.upstream.startBrowserLogin(JSON.stringify(upstreamPayload), session.teamId, request.id);
      if (!res.ok) return passThrough(reply, res);
      let body: { jobId?: unknown; streamToken?: unknown };
      try {
        body = JSON.parse(res.body.toString());
      } catch {
        throw new AppError(502, 'upstream_error', 'The upstream started a login but answered an unreadable job');
      }
      if (typeof body.jobId !== 'string' || typeof body.streamToken !== 'string') {
        throw new AppError(502, 'upstream_error', 'The upstream started a login but answered no job id');
      }
      prune();
      jobs.set(body.jobId, { sessionId: session.id, teamId: session.teamId, streamToken: body.streamToken, at: Date.now() });
      return reply.send(body);
    },
  );

  r.get(
    '/:token/jobs/:jobId',
    { schema: { tags, params: jobParams } },
    async (request, reply) => {
      const session = await requireConnectSession(request.params.token);
      owned(request.params.jobId, session.id);
      const res = await app.upstream.browserLoginStatus(request.params.jobId, session.teamId, request.id);
      if (!res.ok) return passThrough(reply, res);
      const snap = JSON.parse(res.body.toString()) as { state?: string; accountId?: number | null; username?: string | null };
      if (typeof snap.accountId === 'number') {
        try {
          await claimAccount(session.teamId, snap.accountId);
        } catch (e) {
          if (!(e instanceof AppError) || e.statusCode !== 409) throw e;
          request.log.warn({ jobId: request.params.jobId, code: e.code }, 'hosted connect account not claimed');
          return reply.send({ ...snap, state: 'error', error: `Signed in, but the account was not added: ${e.message}` });
        }
        if (snap.state === 'done') {
          await completeConnectSession(session.id, snap.accountId, snap.username ?? null);
        }
      }
      return reply.send(snap);
    },
  );

  r.post(
    '/:token/jobs/:jobId/input',
    {
      schema: { tags, params: jobParams, body: browserLoginInputBody },
      preHandler: async (request) => assertCsrf(request),
    },
    async (request, reply) => {
      const session = await requireLiveJobConnectSession(request.params.token);
      owned(request.params.jobId, session.id);
      return passThrough(
        reply,
        await app.upstream.browserLoginInput(request.params.jobId, JSON.stringify(request.body), session.teamId, request.id),
      );
    },
  );

  r.post(
    '/:token/jobs/:jobId/otp',
    {
      schema: { tags, params: jobParams, body: browserLoginOtpBody },
      preHandler: async (request) => assertCsrf(request),
    },
    async (request, reply) => {
      const session = await requireLiveJobConnectSession(request.params.token);
      owned(request.params.jobId, session.id);
      return passThrough(
        reply,
        await app.upstream.browserLoginOtp(request.params.jobId, JSON.stringify(request.body), session.teamId, request.id),
      );
    },
  );

  r.post(
    '/:token/jobs/:jobId/retry',
    {
      schema: { tags, params: jobParams, body: browserLoginRetryBody },
      preHandler: async (request) => assertCsrf(request),
    },
    async (request, reply) => {
      const session = await requireLiveJobConnectSession(request.params.token);
      owned(request.params.jobId, session.id);
      return passThrough(
        reply,
        await app.upstream.browserLoginRetry(request.params.jobId, JSON.stringify(request.body), session.teamId, request.id),
      );
    },
  );

  r.post(
    '/:token/jobs/:jobId/cancel',
    {
      schema: { tags, params: jobParams },
      preHandler: async (request) => assertCsrf(request),
    },
    async (request, reply) => {
      const session = await requireConnectSession(request.params.token);
      owned(request.params.jobId, session.id);
      return passThrough(reply, await app.upstream.cancelBrowserLogin(request.params.jobId, session.teamId, request.id));
    },
  );
}
