import type { ServerResponse } from 'node:http';
import { and, desc, eq, inArray } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { DashboardFrame, GatewayEvent } from '../../contracts.js';
import { db } from '../../db/index.js';
import { accountWorkspace, event } from '../../db/schema.js';
import { subscribe, subscribeDeliveries } from '../../lib/event-bus.js';
import { newId } from '../../lib/ids.js';
import { parseLossless } from '../../lib/lossless-json.js';
import { isTeamLinked } from '../../lib/team-link.js';
import { owned } from '../analytics/facts.js';
import { newestSeq, replayEvents } from '../events/replay.js';

export type StreamOptions = {
  /** Keepalive comment interval. */
  heartbeatMs?: number;
  /**
   * Each stream's lifetime, checked on the keepalive tick: EventSource then reconnects through requireOwner, which
   * re-checks the session, and the workspace link is checked again.
   */
  maxMs?: number;
};

/** How many ledger rows `GET /api/webhooks/stream/recent` returns: the Live events card keeps as many. */
const RECENT_EVENTS = 50;
/** Events per replay query of a resuming stream. */
const REPLAY_LIMIT = 100;
/** Frames a resuming stream holds while its replay runs; more ends it, and EventSource resumes from its last id. */
const BACKLOG_MAX = 1000;
const BACKLOG_BYTES = 1024 * 1024;

/** `accountId`: the upstream account whose event the frame carries; null = a workspace frame (a delivery, a test). */
type Pending = { chunk: string; bytes: number; seq: number | undefined; accountId: number | null };

type Listener = {
  teamId: string;
  /** The workspace link as of connect: only linked workspaces get upstream events (of the accounts they own). */
  linked: boolean;
  res: ServerResponse;
  heartbeat: NodeJS.Timeout;
  /** Frames held while the `Last-Event-ID` replay runs, written after it; null once live. */
  backlog: Pending[] | null;
  backlogBytes: number;
  /** Resuming: the highest `seq` replayed or written (at least the replay's ceiling), and a live event at or below it is dropped; null = not resuming. */
  sentSeq: number | null;
  /** Set by `drop`: ends a paced write that waits on a peer which stopped reading. */
  dropped: AbortController;
};

/** A `Last-Event-ID` the gateway could have set (a `seq`); anything else is ignored. */
function parseLastEventId(value: string | string[] | undefined): number | undefined {
  if (typeof value !== 'string' || !/^\d{1,16}$/.test(value)) return undefined;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : undefined;
}

/** One SSE frame; `id` (an event's `seq`) becomes the client's `Last-Event-ID`. */
const chunkOf = (frame: DashboardFrame, id?: number) =>
  `${id === undefined ? '' : `id: ${id}\n`}event: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n`;

/**
 * `GET /api/webhooks/stream`: Server-Sent Events of the session workspace's webhook deliveries and upstream events,
 * fed by the event bus; a stored event's frame has its `seq` as `id`, and a `Last-Event-ID` replays the retained
 * events after it first. `GET /api/webhooks/stream/recent` returns the newest ledger events instead, without
 * payloads, so the Live events card opens with history. `POST /api/webhooks/stream/test` pushes one synthetic
 * `webhook.test` event to the caller's workspace. The open streams live in this plugin's closure: one registry per app.
 */
export default async function webhookStreamRoutes(app: FastifyInstance, opts: StreamOptions) {
  const { heartbeatMs = 25_000, maxMs = 10 * 60_000 } = opts;
  const listeners = new Set<Listener>();

  function write(l: Listener, chunk: string) {
    if (!l.res.writableEnded && !l.res.destroyed) l.res.write(chunk);
  }

  function drop(l: Listener) {
    clearInterval(l.heartbeat);
    l.dropped.abort();
    listeners.delete(l);
    if (!l.res.writableEnded) l.res.end();
  }

  /** Sends one frame to the open streams that `to` accepts; a replaying stream holds it. */
  function send(frame: DashboardFrame, to: (l: Listener) => boolean, seq?: number, accountId: number | null = null) {
    const chunk = chunkOf(frame, seq);
    for (const l of listeners) {
      if (!to(l)) continue;
      if (!l.backlog) {
        if (seq === undefined || l.sentSeq === null) write(l, chunk);
        else if (seq > l.sentSeq) {
          // Ingest publishes in `seq` order (one queue, commit order), so a lower `seq` here is a late copy of a replayed event.
          l.sentSeq = seq;
          write(l, chunk);
        }
        continue;
      }
      const bytes = Buffer.byteLength(chunk);
      l.backlog.push({ chunk, bytes, seq, accountId });
      l.backlogBytes += bytes;
      if (l.backlog.length > BACKLOG_MAX || l.backlogBytes > BACKLOG_BYTES) drop(l);
    }
  }

  /** Writes `chunk`, waiting for the response to drain (or the stream to end) when its buffer is full; true if it waited. */
  async function writePaced(l: Listener, chunk: string): Promise<boolean> {
    if (l.res.writableEnded || l.res.destroyed || l.dropped.signal.aborted) return false;
    if (l.res.write(chunk)) return false;
    await new Promise<void>((resolve) => {
      const settle = () => {
        l.res.off('drain', settle);
        l.res.off('close', settle);
        l.dropped.signal.removeEventListener('abort', settle);
        resolve();
      };
      l.res.on('drain', settle);
      l.res.on('close', settle);
      l.dropped.signal.addEventListener('abort', settle);
    });
    return true;
  }

  /** Which of `accounts` the workspace owns now; null (the stream ended) once it is no longer linked. */
  async function currentScope(l: Listener, accounts: number[]): Promise<Set<number> | null> {
    const [linked, owned] = await Promise.all([
      isTeamLinked(l.teamId),
      accounts.length === 0
        ? []
        : db
            .select({ id: accountWorkspace.accountId })
            .from(accountWorkspace)
            .where(and(eq(accountWorkspace.teamId, l.teamId), inArray(accountWorkspace.accountId, accounts))),
    ]);
    if (!listeners.has(l)) return null;
    if (!linked) {
      drop(l);
      return null;
    }
    return new Set(owned.map((r) => r.id));
  }

  /**
   * Writes `queue`'s frames in order (the queue may grow meanwhile): an account's only if the workspace owns it as read
   * after the last wait, and an event at or below `sentSeq` not at all.
   */
  async function release(l: Listener, queue: Pending[], held: boolean) {
    let scope: Set<number> | null = null;
    let read: Set<number | null> = new Set();
    while (queue.length > 0 && listeners.has(l)) {
      const p = queue[0]!;
      if (!read.has(p.accountId)) {
        read = new Set(queue.map((q) => q.accountId));
        scope = await currentScope(l, [...read].filter((a) => a !== null));
        if (!scope) return;
      }
      queue.shift();
      if (held) l.backlogBytes -= p.bytes;
      if (p.accountId !== null && !scope!.has(p.accountId)) continue;
      if (p.seq !== undefined) {
        if (p.seq <= l.sentSeq!) continue;
        l.sentSeq = p.seq;
      }
      if (await writePaced(l, p.chunk)) read = new Set();
    }
  }

  /**
   * As `/v1/ws` resumes: retained events after `after` up to the newest `seq` at start (a `gap` frame first when a
   * page has one), then the frames held meanwhile, above that ceiling, each released only to the current scope.
   */
  async function replay(l: Listener, after: number) {
    const live = () => listeners.has(l);
    try {
      const ceiling = await newestSeq();
      let cursor = after;
      do {
        const page = await replayEvents({ teamId: l.teamId, readable: null, listed: null }, cursor, REPLAY_LIMIT, ceiling);
        if (!live()) return;
        // The gap's id must not pass an event that follows, or a reconnect after the gap would skip it.
        const next = page.events[0] ? page.events[0].seq - 1 : page.next;
        if (page.gap) await writePaced(l, `id: ${next}\nevent: gap\ndata: ${JSON.stringify({ after: cursor, next })}\n\n`);
        const frames = page.events.map((e) => {
          const accountId = Number(e.account_id);
          const data = { id: e.id, type: e.event, accountId, ts: e.ts, data: e.payload };
          return { chunk: chunkOf({ event: 'event', data }, e.seq), bytes: 0, seq: e.seq, accountId };
        });
        await release(l, frames, false);
        cursor = page.next;
        if (page.events.length === 0) break;
      } while (cursor < ceiling && live());
      l.sentSeq = Math.max(l.sentSeq!, ceiling);
      await release(l, l.backlog!, true);
      if (live()) l.backlog = null;
    } catch (err) {
      if (!live()) return;
      app.log.error({ err }, 'dashboard stream replay failed');
      drop(l);
    }
  }

  const unsubscribe = [
    subscribe(({ teamId, seq, payloadJson, ...e }) => {
      const data = payloadJson === undefined ? e : { ...e, data: parseLossless(payloadJson) };
      send({ event: 'event', data }, (l) => l.linked && l.teamId === teamId, seq, e.accountId);
    }),
    // The worker claims deliveries of enabled endpoints, and emit() queues only for endpoints whose events filter
    // matches, so a delivery needs no filter beyond its workspace.
    subscribeDeliveries((d) => send({ event: 'delivery', data: d.notice }, (l) => l.teamId === d.teamId)),
  ];

  app.addHook('preClose', async () => {
    for (const off of unsubscribe) off();
    for (const l of [...listeners]) drop(l);
  });

  app.get('/webhooks/stream', { preHandler: app.requireOwner }, async (request, reply) => {
    const { teamId } = request.session;
    const linked = await isTeamLinked(teamId);
    const lastEventId = linked ? parseLastEventId(request.headers['last-event-id']) : undefined;
    reply.hijack();
    if (request.socket.destroyed) return; // gone during the link check
    const res = reply.raw;
    res.on('error', () => {}); // a write racing a dropped connection must not become an uncaught exception
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' });
    res.write(': ready\n\n');
    const closeAt = Date.now() + maxMs;
    const listener: Listener = {
      teamId,
      linked,
      res,
      heartbeat: setInterval(() => (Date.now() >= closeAt ? drop(listener) : write(listener, ': ping\n\n')), heartbeatMs),
      backlog: lastEventId === undefined ? null : [],
      backlogBytes: 0,
      sentSeq: lastEventId === undefined ? null : 0,
      dropped: new AbortController(),
    };
    listeners.add(listener);
    res.on('close', () => drop(listener));
    if (lastEventId !== undefined) void replay(listener, lastEventId);
  });

  // The ledger has no team id; like the stream, a linked workspace sees the events of the accounts it owns.
  app.get('/webhooks/stream/recent', { preHandler: app.requireOwner }, async (request) => {
    const { teamId } = request.session;
    if (!(await isTeamLinked(teamId))) return { events: [] };
    const rows = await db
      .select({ id: event.id, type: event.type, accountId: event.accountId, createdAt: event.createdAt })
      .from(event)
      .innerJoin(accountWorkspace, eq(accountWorkspace.accountId, event.accountId))
      .where(owned(accountWorkspace, teamId, null))
      .orderBy(desc(event.createdAt), desc(event.id))
      .limit(RECENT_EVENTS);
    const events: GatewayEvent[] = rows.map((r) => ({
      id: r.id,
      type: r.type,
      accountId: r.accountId,
      ts: r.createdAt.toISOString(),
      data: null,
    }));
    return { events };
  });

  app.post('/webhooks/stream/test', { preHandler: app.requireOwner }, async (request, reply) => {
    const e: GatewayEvent = {
      id: newId('evt'),
      type: 'webhook.test',
      accountId: null,
      ts: new Date().toISOString(),
      data: { message: 'Test event from the gateway' },
    };
    send({ event: 'event', data: e }, (l) => l.teamId === request.session.teamId);
    return reply.status(202).send({ event: e });
  });
}
