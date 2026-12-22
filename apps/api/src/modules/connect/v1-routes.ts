import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { connectSession, createdConnectSession, createConnectSessionBody } from '../../contracts.js';
import { assertTeamLinked } from '../../lib/team-link.js';
import { assertWriteScope } from '../../plugins/actor.js';
import { assertProxyUsable } from '../proxies/service.js';
import { createConnectSession, getConnectSession, revokeConnectSession } from './service.js';

/**
 * Hosted/embedded creator-login sessions, mounted at `/v1`. Authenticated by API key or dashboard owner session;
 * sandbox keys and team members are refused by the `/v1` hooks.
 */
export default async function connectV1Routes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const tags = ['connect'];
  const params = z.object({ id: z.string().min(1).max(64) });

  r.post(
    '/connect-sessions',
    {
      config: { logBodies: false },
      schema: {
        tags,
        summary: 'Create a hosted creator login link',
        body: createConnectSessionBody,
        response: { 201: createdConnectSession },
      },
    },
    async (request, reply) => {
      assertWriteScope(request.actor, request.method);
      await assertTeamLinked(request.actor.teamId);
      if (request.body.proxyLabel) {
        await assertProxyUsable(app.upstream, request.actor.teamId, request.body.proxyLabel, request.id);
      }
      const created = await createConnectSession(request.actor.teamId, request.body);
      return reply.status(201).send(created);
    },
  );

  r.get(
    '/connect-sessions/:id',
    {
      schema: {
        tags,
        summary: 'Get hosted creator login session status',
        params,
        response: { 200: z.object({ session: connectSession }) },
      },
    },
    async (request) => ({ session: await getConnectSession(request.actor.teamId, request.params.id) }),
  );

  r.delete(
    '/connect-sessions/:id',
    {
      schema: {
        tags,
        summary: 'Revoke a pending connect session',
        params,
      },
    },
    async (request, reply) => {
      assertWriteScope(request.actor, request.method);
      await revokeConnectSession(request.actor.teamId, request.params.id);
      return reply.status(204).send();
    },
  );
}
