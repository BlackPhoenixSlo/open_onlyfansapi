import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { eventReplay, eventReplayQuery, type EventReplay } from '../../contracts.js';
import { assertTeamLinked } from '../../lib/team-link.js';
import { sandboxEvents } from '../proxy/sandbox.js';
import { scopedAccounts } from '../stats/scope.js';

import { replayEvents } from './replay.js';

export { REPLAY_PAGE_BYTES } from './replay.js';

/**
 * `GET /v1/events`: the retained events (payload not yet expired) after a `seq` cursor, of accounts the workspace owned
 * at ingest and still owns, within the key's allowlist. Keys and the owner only. Mounted under /v1.
 */
export default async function eventsRoutes(app: FastifyInstance) {
  app.withTypeProvider<ZodTypeProvider>().get(
    '/events',
    { config: { logBodies: false, sandbox: true }, schema: { tags: ['gateway'], querystring: eventReplayQuery, response: { 200: eventReplay } } },
    async (request): Promise<EventReplay> => {
      const { actor, query } = request;
      const { after, limit } = query;
      await assertTeamLinked(actor.teamId);
      if (actor.sandbox) return sandboxEvents(actor, query);
      return replayEvents({ teamId: actor.teamId, readable: actor.accountIds, listed: await scopedAccounts(actor, query.accountId) }, after, limit);
    },
  );
}
