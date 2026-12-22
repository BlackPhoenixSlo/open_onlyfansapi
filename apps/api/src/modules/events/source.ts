import type { FastifyBaseLogger } from 'fastify';
// `ws`, not the global WebSocket (deviates from plan-v4 §1.2): only `ws` can terminate() a peer that never answers close.
import WebSocket from 'ws';
import { env } from '../../env.js';
import { createIngestQueue, parseFrame, type EventFrame, type GapFrame } from './ingest.js';

/** Reconnect backoff, the no-frame window and the ingest retry waits; overridable for tests only. */
export type SourceTimings = { backoffMinMs: number; backoffMaxMs: number; staleMs: number; ingestRetryMs?: readonly number[] };
const TIMINGS: SourceTimings = { backoffMinMs: 1000, backoffMaxMs: 60_000, staleMs: 90_000 };

type Cursor = { epoch: string; seq: number };
/** What `/healthz` shows of the running source: no account, epoch or event data. */
export type SourceHealth = { connected: boolean; gaps: number; lastGap: { reason: string; at: string } | null };

let current: { stop: () => Promise<void> } | null = null;
let health: SourceHealth | null = null;

/** The event source running in this process, or null. */
export function eventSourceHealth(): SourceHealth | null {
  return health && { ...health };
}

/**
 * The single upstream event socket (`UPSTREAM_WS_URL`; unset = nothing opened). Reconnects with jittered backoff
 * (reset by every frame) and when no frame (heartbeats included) arrives within the stale window.
 * It asks for sequenced frames. A reconnect resumes (`after` + `epoch`) from the last position before which every
 * frame is stored or given up (the `cursor` frame before any event), so it gets the frames it missed and never skips
 * one still waiting in or failing in the ingest queue; frames already taken are skipped. A full ingest queue
 * closes the socket and reconnects once it has drained instead of dropping the frame. A `gap` frame, a jump in `seq`,
 * a new `epoch`, a socket lost before its `cursor` frame or a frame given up after its ingest retries is logged as
 * `upstream event gap: events may be missing` and counted in `/healthz`
 * (`eventSourceHealth`). An upstream that sends no `seq` works as before (no resume).
 * `stop()` closes the socket, clears every timer, discards queued frames and waits for the one in flight.
 */
export function startEventSource(log: FastifyBaseLogger, timings: SourceTimings = TIMINGS): { stop: () => Promise<void> } {
  const url = env.UPSTREAM_WS_URL;
  if (!url) return { stop: async () => {} };
  if (current) {
    log.warn('upstream event source already running; not starting another');
    return current;
  }
  const protocols = ['bearer', `bearer.${env.UPSTREAM_TOKEN}`];
  const state: SourceHealth = { connected: false, gaps: 0, lastGap: null };
  health = state;
  const queue = createIngestQueue(log, {
    retryMs: timings.ingestRetryMs,
    onLost: (f) =>
      gap(f.seq === undefined || f.epoch === undefined ? { reason: 'ingest_failed' } : { reason: 'ingest_failed', epoch: f.epoch, after: f.seq - 1, seq: f.seq }),
  });
  let socket: WebSocket | null = null;
  let stopped = false;
  let backoff = timings.backoffMinMs;
  /** The last frame or gap taken: a replayed one at or before it is skipped. */
  let taken: Cursor | null = null;
  /** Every frame up to it is stored or given up: where a reconnect resumes. */
  let durable: Cursor | null = null;
  /** The position each queued sequenced frame settles `durable` to, in queue order (at most the queue's size). */
  const outstanding: Cursor[] = [];
  let skippedThrough = 0;
  /** A socket went down before any position was known: frames sent to it may be missing. */
  let blind = false;

  function gap(g: Partial<Omit<GapFrame, 'type'>> & { reason: string }) {
    log.warn(g, 'upstream event gap: events may be missing');
    state.gaps++;
    state.lastGap = { reason: g.reason, at: new Date().toISOString() };
  }

  /** Moves past a gap or the initial cursor: at once when nothing is queued, else once the last queued frame settles. */
  function mark(c: Cursor) {
    taken = { epoch: c.epoch, seq: c.seq };
    skippedThrough = taken.seq;
    if (outstanding.length === 0) durable = { ...taken };
    else Object.assign(outstanding.at(-1)!, taken);
  }

  /** Takes a sequenced frame unless it was already taken; false when the queue is full. */
  function take(frame: EventFrame & { seq: number; epoch: string }): boolean {
    if (taken && frame.epoch === taken.epoch && frame.seq <= taken.seq) return true;
    const pos: Cursor = { epoch: frame.epoch, seq: frame.seq };
    const onSettled = () => {
      outstanding.shift();
      durable = pos;
    };
    if (!queue.push(frame, { count: false, onSettled })) return false;
    if (!taken && blind) gap({ reason: 'no_cursor', epoch: frame.epoch, seq: frame.seq - 1 });
    else if (taken && frame.epoch !== taken.epoch) gap({ reason: 'restart', epoch: frame.epoch, after: taken.seq, seq: 0 });
    else if (taken && frame.seq > skippedThrough + 1) {
      gap({ reason: 'hole', epoch: frame.epoch, after: taken.seq, seq: frame.seq - 1 });
    }
    durable ??= { epoch: frame.epoch, seq: frame.seq - 1 };
    outstanding.push(pos);
    taken = { ...pos };
    skippedThrough = taken.seq;
    return true;
  }

  function skip(raw: unknown): boolean {
    let at: { seq?: unknown; epoch?: unknown } | null = null;
    try {
      at = typeof raw === 'string' ? JSON.parse(raw) : null;
    } catch {}
    const seq = at?.seq;
    if (!taken || at?.epoch !== taken.epoch || typeof seq !== 'number' || !Number.isSafeInteger(seq)) return true;
    if (seq <= skippedThrough) return false;
    if (seq === skippedThrough + 1) skippedThrough = seq;
    return true;
  }

  function socketUrl(): string {
    const u = new URL(url!);
    u.searchParams.set('sequenced', '1');
    if (durable) {
      u.searchParams.set('after', String(durable.seq));
      u.searchParams.set('epoch', durable.epoch);
    }
    return u.toString();
  }
  let reconnectTimer: NodeJS.Timeout | undefined;
  let staleTimer: NodeJS.Timeout | undefined;

  /**
   * Forgets the socket (its late events are ignored), drops its TCP connection and schedules the next connect,
   * once `ready` resolves when given.
   */
  function reconnect(sock: WebSocket, ready?: Promise<void>) {
    if (socket !== sock) return;
    socket = null;
    if (state.connected && !taken) blind = true;
    state.connected = false;
    clearTimeout(staleTimer);
    sock.terminate();
    if (stopped) return;
    const delay = backoff / 2 + Math.random() * (backoff / 2);
    backoff = Math.min(backoff * 2, timings.backoffMaxMs);
    const schedule = () => {
      if (!stopped) reconnectTimer = setTimeout(connect, delay);
    };
    if (ready) void ready.then(schedule);
    else schedule();
  }

  function armStale(sock: WebSocket) {
    clearTimeout(staleTimer);
    staleTimer = setTimeout(() => {
      log.warn({ staleMs: timings.staleMs }, 'upstream event socket silent; reconnecting');
      reconnect(sock);
    }, timings.staleMs);
  }

  function connect() {
    const sock = new WebSocket(socketUrl(), protocols);
    socket = sock;
    let opened = false;
    armStale(sock); // also bounds a handshake that never completes
    sock.onopen = () => {
      opened = true;
      state.connected = true;
      log.info('upstream event socket connected');
    };
    sock.onmessage = (ev) => {
      if (socket !== sock) return;
      armStale(sock);
      backoff = timings.backoffMinMs;
      const frame = typeof ev.data === 'string' ? parseFrame(ev.data, () => queue.drop('bad_amount')) : 'malformed';
      if (frame === 'heartbeat') return;
      if (typeof frame === 'string') {
        if (skip(ev.data)) queue.drop(frame);
      } else if (!('account_id' in frame)) {
        if (frame.type === 'cursor') {
          if (taken) return;
          if (blind) gap({ reason: 'no_cursor', epoch: frame.epoch, seq: frame.seq });
          mark(frame);
          return;
        }
        const { type: _, ...g } = frame;
        // A gap already taken comes again when the resume cursor is behind frames still being written.
        if (g.reason !== 'unknown_cursor' && taken && g.epoch === taken.epoch && g.seq <= taken.seq) return;
        gap(g);
        mark(g);
      } else if (frame.seq === undefined || frame.epoch === undefined) {
        queue.push(frame);
      } else if (!take({ ...frame, seq: frame.seq, epoch: frame.epoch })) {
        log.warn({ after: durable?.seq }, 'event ingest queue full; resuming from the upstream after it drains');
        reconnect(sock, queue.idle());
      }
    };
    // A refused handshake closes with 1006 before `open`: hence the hint.
    const down = (close: { code: number; reason: string }) => {
      if (socket !== sock) return;
      if (opened) log.warn(close, 'upstream event socket closed; reconnecting');
      else log.warn('upstream event socket refused or unreachable: check UPSTREAM_WS_URL / UPSTREAM_TOKEN; retrying');
      reconnect(sock);
    };
    sock.onclose = (ev) => down({ code: ev.code, reason: ev.reason });
    sock.onerror = () => {}; // ws always follows error with close; a listener is still required
  }

  connect();
  const handle = {
    stop: async () => {
      stopped = true;
      clearTimeout(reconnectTimer);
      if (socket) reconnect(socket);
      if (current === handle) current = null;
      if (health === state) health = null;
      queue.clear();
      await queue.idle();
    },
  };
  current = handle;
  return handle;
}
