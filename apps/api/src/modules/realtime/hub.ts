// The open `/v1/ws` sockets (plan-v4 Phase 2): one bus subscription fans each event out to them, and a sweep
// re-checks their keys against the database. One hub per app (its state lives in startHub's closure), so two apps in
// one process never share sockets.
import { and, eq, inArray } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import type { WebSocket } from 'ws';
import { db } from '../../db/index.js';
import { accountWorkspace, apiKey, requestLog, teamBackend } from '../../db/schema.js';
import { subscribe, type BusEvent } from '../../lib/event-bus.js';
import { parseLossless } from '../../lib/lossless-json.js';
import { envelope } from '../../lib/signature.js';
import { newestSeq, replayEvents } from '../events/replay.js';

export const MAX_SOCKETS_PER_KEY = 5;
const MAX_BUFFERED_BYTES = 1024 * 1024;
const SWEEP_MS = 15_000;
/** Events per replay query of a resuming socket. */
const REPLAY_LIMIT = 100;
/** Live frames a resuming socket holds while its replay runs; more closes it as a slow consumer. */
const BACKLOG_MAX = 1000;

type Pending = { frame: string; bytes: number; seq: number | undefined; accountId: number };

type Client = {
  socket: WebSocket;
  keyId: string;
  /** The key's workspace: only events of accounts it owns reach the socket. */
  teamId: string;
  /** The key's allowlist as of the last sweep or replay release; null = every account. */
  allowed: number[] | null;
  /** The `?accountId` filter; null = every allowed account. */
  accountId: number | null;
  /** Resuming (`?lastEventId`): event frames carry `seq`. */
  resume: boolean;
  /** Live frames held while the replay runs, sent after it; null once live. */
  backlog: Pending[] | null;
  /** Resuming: the highest `seq` replayed or sent (at least the replay's ceiling); a live event at or below it is dropped. */
  sentSeq: number;
  backlogBytes: number;
  /** Resolves on the socket's `close` event. */
  closed: Promise<void>;
  /** The session's request_log row and its insert (false if it failed), awaited before the closing update. */
  logId: string;
  logged: Promise<boolean>;
  bytesSent: number;
  /** False from a ping until its pong. */
  alive: boolean;
  done: boolean;
};

/** The socket's filter and its key's current allowlist take the account. */
function inScope(c: Client, accountId: number): boolean {
  if (c.accountId !== null && c.accountId !== accountId) return false;
  return c.allowed === null || c.allowed.includes(accountId);
}

/** The owning workspace's sockets whose filter and allowlist take the account. */
const admits = (c: Client, { accountId, teamId }: BusEvent) => teamId === c.teamId && inScope(c, accountId);

type KeyState = { revokedAt: Date | null; allowed: number[] | null; linked: string | null };

/** Why a socket must close given its key's current row (undefined = gone), or null when it stays open. */
function refusal(c: Client, key: KeyState | undefined): [number, string] | null {
  if (!key || key.revokedAt) return [4401, 'invalid_api_key'];
  if (!key.linked) return [4401, 'team_not_linked'];
  if (c.accountId !== null && key.allowed && !key.allowed.includes(c.accountId)) return [4403, 'account_not_allowed'];
  return null;
}

const keyState = { revokedAt: apiKey.revokedAt, allowed: apiKey.allowedAccountIds, linked: teamBackend.teamId };

export type Hub = {
  /** Registers an open socket: inserts its log row, sends `ready`, then events. */
  add(
    socket: WebSocket,
    session: { keyId: string; teamId: string; allowed: number[] | null; accountId: number | null },
    row: typeof requestLog.$inferInsert,
    /** `?lastEventId`: replay the retained events after it before going live; undefined = live only. */
    lastEventId?: number,
  ): void;
  /** Open sockets of one key (the per-key cap). */
  count(keyId: string): number;
  /**
   * Every 15 s: one query for every open socket's key. Revoked or deleted key or unlinked workspace → 4401; a filtered
   * socket whose account left the allowlist → 4403; otherwise the allowlist is updated in place. Then a ping each; a
   * socket that missed the previous ping's pong is terminated.
   */
  sweep(): Promise<void>;
  /** Closes every socket with 1001 (terminated after 1 s if the peer does not answer) and waits for the log writes. */
  stop(): Promise<void>;
};

const running = new Set<Hub>();

/** Sweeps every running hub now (for tests; the hubs also sweep on their own every 15 s). */
export async function sweep(): Promise<void> {
  await Promise.all([...running].map((h) => h.sweep()));
}

/** Subscribes to the bus and starts the sweep timer. */
export function startHub(log: FastifyBaseLogger): Hub {
  const clients = new Set<Client>();
  const pending = new Set<Promise<void>>();
  /** Sockets the hub sent a close to, until their `close` event; out of `clients` already, so `stop()` needs them. */
  const closing = new Set<WebSocket>();
  let sweeping: Promise<void> | null = null;

  function track(p: Promise<unknown>) {
    const t: Promise<void> = p
      .then(
        () => {},
        (err) => log.error({ err }, 'realtime request log write failed'),
      )
      .finally(() => pending.delete(t));
    pending.add(t);
  }

  /** Ends the session's bookkeeping once: out of the hub, final `resp_bytes` and `error_code` on its log row. */
  function finish(c: Client, errorCode: string | null) {
    if (c.done) return;
    c.done = true;
    clients.delete(c);
    track(
      c.logged.then(async (ok) => {
        if (ok) await db.update(requestLog).set({ respBytes: c.bytesSent, errorCode }).where(eq(requestLog.id, c.logId));
      }),
    );
  }

  /** Server-side close; `reason` is also the log row's `error_code`. */
  function close(c: Client, code: number, reason: string) {
    finish(c, reason);
    closing.add(c.socket);
    c.socket.close(code, reason);
  }

  /** At-most-once: a frame for a socket that is not open is dropped. */
  function send(c: Client, frame: string, bytes: number) {
    if (c.done || c.socket.readyState !== c.socket.OPEN) return;
    if (c.socket.bufferedAmount > MAX_BUFFERED_BYTES) return close(c, 1013, 'slow_consumer');
    c.socket.send(frame);
    c.bytesSent += bytes;
  }

  /** A replay frame: sent once the socket's buffer drains below half the slow-consumer limit; true if it waited. */
  async function sendPaced(c: Client, frame: string): Promise<boolean> {
    if (c.done || c.socket.readyState !== c.socket.OPEN) return false;
    const flushed = new Promise<void>((resolve) => c.socket.send(frame, () => resolve()));
    c.bytesSent += Buffer.byteLength(frame);
    if (c.socket.bufferedAmount <= MAX_BUFFERED_BYTES / 2) return false;
    await Promise.race([flushed, c.closed]);
    return true;
  }

  /**
   * Which of `accounts` the socket may receive now: its key, workspace link and `?accountId` as the sweep checks them
   * (closing it likewise, then null), the key's allowlist (kept for live frames), and the workspace's ownership.
   */
  async function currentScope(c: Client, accounts: number[]): Promise<Set<number> | null> {
    const [[key], owned] = await Promise.all([
      db.select(keyState).from(apiKey).leftJoin(teamBackend, eq(teamBackend.teamId, apiKey.teamId)).where(eq(apiKey.id, c.keyId)),
      db
        .select({ id: accountWorkspace.accountId })
        .from(accountWorkspace)
        .where(and(eq(accountWorkspace.teamId, c.teamId), inArray(accountWorkspace.accountId, accounts))),
    ]);
    if (c.done) return null;
    const refused = refusal(c, key);
    if (refused) {
      close(c, ...refused);
      return null;
    }
    c.allowed = key!.allowed;
    return new Set(owned.map((r) => r.id).filter((id) => inScope(c, id)));
  }

  /**
   * Sends `queue`'s frames in order (the queue may grow meanwhile), each only if its account is in the scope read
   * after the last wait, and an event at or below `sentSeq` not at all.
   */
  async function release(c: Client, queue: Pending[], held: boolean) {
    let scope: Set<number> | null = null;
    let read = new Set<number>();
    while (queue.length > 0 && !c.done) {
      const p = queue[0]!;
      if (!read.has(p.accountId)) {
        read = new Set(queue.map((q) => q.accountId));
        scope = await currentScope(c, [...read]);
        if (!scope) return;
      }
      queue.shift();
      if (held) c.backlogBytes -= p.bytes;
      if (!scope!.has(p.accountId)) continue;
      if (p.seq !== undefined) {
        if (p.seq <= c.sentSeq) continue;
        c.sentSeq = p.seq;
      }
      if (await sendPaced(c, p.frame)) read = new Set();
    }
  }

  /**
   * Sends the retained events after `after` up to the newest `seq` at start (the ceiling) page by page (a `gap` frame
   * first for any page that reports one), then the live frames held meanwhile, above the ceiling. The client joined
   * the bus before the ceiling was read, so every later event is held. Frames are released only to the current scope
   * (`release`).
   */
  async function replay(c: Client, after: number) {
    try {
      const ceiling = await newestSeq();
      let cursor = after;
      do {
        const listed = c.accountId !== null ? [c.accountId] : c.allowed;
        const page = await replayEvents({ teamId: c.teamId, readable: c.allowed, listed }, cursor, REPLAY_LIMIT, ceiling);
        if (c.done) return;
        const first = page.events[0];
        // `next` must not pass an event that follows, or a client saving it before that event would skip it.
        if (page.gap) await sendPaced(c, JSON.stringify({ type: 'gap', after: cursor, next: first ? first.seq - 1 : page.next }));
        const frames = page.events.map((e) => ({ frame: JSON.stringify(e), bytes: 0, seq: e.seq, accountId: Number(e.account_id) }));
        await release(c, frames, false);
        cursor = page.next;
        if (page.events.length === 0) break;
      } while (cursor < ceiling && !c.done);
      c.sentSeq = Math.max(c.sentSeq, ceiling);
      await release(c, c.backlog!, true);
      if (!c.done) c.backlog = null;
    } catch (err) {
      if (c.done) return;
      log.error({ err }, 'realtime replay failed');
      close(c, 1011, 'replay_failed');
    }
  }

  function hold(c: Client, p: Pending) {
    c.backlog!.push(p);
    c.backlogBytes += p.bytes;
    if (c.backlog!.length > BACKLOG_MAX || c.backlogBytes > MAX_BUFFERED_BYTES) close(c, 1013, 'slow_consumer');
  }

  function broadcast(e: BusEvent) {
    if (clients.size === 0) return;
    const frame = envelope(e);
    const bytes = Buffer.byteLength(frame);
    let raw: string | undefined;
    let withSeq: string | undefined;
    for (const c of clients) {
      if (!admits(c, e)) continue;
      if (!c.resume || e.seq === undefined) {
        if (c.resume && e.payloadJson !== undefined) {
          raw ??= envelope({ ...e, data: parseLossless(e.payloadJson) });
        }
        const body = c.resume && raw !== undefined ? raw : frame;
        const size = body === frame ? bytes : Buffer.byteLength(body);
        if (c.backlog) hold(c, { frame: body, bytes: size, seq: undefined, accountId: e.accountId });
        else send(c, body, size);
        continue;
      }
      withSeq ??= JSON.stringify({
        seq: e.seq,
        id: e.id,
        ts: new Date(e.ts).toISOString(),
        event: e.type,
        account_id: String(e.accountId),
        payload: e.payloadJson === undefined ? e.data : parseLossless(e.payloadJson),
      });
      const p = { frame: withSeq, bytes: Buffer.byteLength(withSeq), seq: e.seq, accountId: e.accountId };
      if (c.backlog) hold(c, p);
      else if (e.seq > c.sentSeq) {
        // Ingest publishes in `seq` order (one queue, commit order), so a lower `seq` here is a late copy of a replayed event.
        c.sentSeq = e.seq;
        send(c, p.frame, p.bytes);
      }
    }
  }

  async function runSweep() {
    // Sockets opened while the query runs wait for the next sweep.
    const open = [...clients];
    if (open.length === 0) return;
    const rows = await db
      .select({ id: apiKey.id, ...keyState })
      .from(apiKey)
      .leftJoin(teamBackend, eq(teamBackend.teamId, apiKey.teamId))
      .where(inArray(apiKey.id, [...new Set(open.map((c) => c.keyId))]));
    const keys = new Map(rows.map((r) => [r.id, r]));
    for (const c of open) {
      if (c.done) continue;
      const key = keys.get(c.keyId);
      const refused = refusal(c, key);
      if (refused) close(c, ...refused);
      else if (!c.alive) {
        finish(c, 'pong_timeout');
        c.socket.terminate();
      } else {
        c.allowed = key!.allowed;
        c.alive = false;
        c.socket.ping();
      }
    }
  }

  const hub: Hub = {
    add(socket, session, row, lastEventId) {
      const logged = db
        .insert(requestLog)
        .values(row)
        .then(
          () => true,
          (err) => {
            log.error({ err }, 'realtime request log insert failed');
            return false;
          },
        );
      track(logged);
      const resume = lastEventId !== undefined;
      const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
      const c: Client = {
        ...session,
        resume,
        backlog: resume ? [] : null,
        sentSeq: 0,
        backlogBytes: 0,
        closed,
        socket,
        logId: row.id,
        logged,
        bytesSent: 0,
        alive: true,
        done: false,
      };
      clients.add(c);
      socket.on('pong', () => {
        c.alive = true;
      });
      // A client- or network-side close; after a server-side close this is a no-op.
      socket.on('close', (code) => {
        closing.delete(socket);
        finish(c, code === 1006 ? 'connection_lost' : null);
      });
      const ready = JSON.stringify({ type: 'ready', accountIds: c.accountId !== null ? [c.accountId] : c.allowed });
      send(c, ready, Buffer.byteLength(ready));
      if (resume) track(replay(c, lastEventId));
    },
    count(keyId) {
      let n = 0;
      for (const c of clients) if (c.keyId === keyId) n++;
      return n;
    },
    sweep() {
      sweeping ??= runSweep().finally(() => {
        sweeping = null;
      });
      return sweeping;
    },
    async stop() {
      running.delete(hub);
      clearInterval(timer);
      unsubscribe();
      await sweeping?.catch(() => {});
      for (const c of [...clients]) {
        finish(c, null);
        closing.add(c.socket);
        c.socket.close(1001, 'shutdown');
      }
      // A dead peer never answers the close; do not let it hold the shutdown (Docker's grace is 10 s).
      for (const socket of closing) setTimeout(() => socket.terminate(), 1000).unref();
      await Promise.allSettled(pending);
    },
  };

  const unsubscribe = subscribe(broadcast);
  const timer = setInterval(() => {
    hub.sweep().catch((err) => log.error({ err }, 'realtime sweep failed'));
  }, SWEEP_MS).unref();
  running.add(hub);
  return hub;
}
