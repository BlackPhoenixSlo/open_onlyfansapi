import type { FastifyBaseLogger } from 'fastify';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { webhookEventType } from '../../contracts.js';
import { db } from '../../db/index.js';
import { event } from '../../db/schema.js';
import { cause } from '../../lib/errors.js';
import { needsNumericSource, parseLossless } from '../../lib/lossless-json.js';
import { publish } from '../../lib/event-bus.js';
import { newId } from '../../lib/ids.js';
import { applyLiveEvent } from '../analytics/live.js';
import { accountOwner, lockEventSeq } from '../accounts/ownership.js';
import { emit } from '../webhooks/service.js';

/** Frames waiting for ingest; more are dropped. */
const QUEUE_MAX = 1000;
/** At most one "frames dropped" warning per window. */
const DROP_REPORT_MS = 60_000;
/** Waits before each retry of a frame whose ingest failed; then the frame is given up (`onLost`). */
const INGEST_RETRY_MS = [1000, 5000, 15000];

/** Catalogue types an upstream frame may carry verbatim (`webhook.test` is gateway-only); all are stored. */
const STORED = new Set<string>(webhookEventType.options.filter((t) => t !== 'webhook.test' && t !== 'upstream.*'));
/** The upstream `/ws` frame (plan-v4 §2.2 plus `amount_cents`, plan-v5 §2.4). The payload is never parsed. */
const eventFrame = z.object({
  /** Stable per (type, account, OF object), or null; becomes `event.dedup_key`. */
  id: z.string().min(1).nullable(),
  type: z.string().min(1),
  account_id: z.int32().positive(),
  ts: z.iso.datetime({ offset: true }),
  payload: z.unknown().refine((v) => v !== undefined),
  /** OF's gross amount in cents, or null; fills the ledger's `amount_cents`. Anything but an int32 becomes null. */
  amount_cents: z.int32().nullish().catch(null),
  /** The upstream's frame number within its process `epoch` (`?sequenced=1`); not the ledger `seq`. */
  seq: z.int().nonnegative().optional().catch(undefined),
  epoch: z.string().min(1).max(64).optional().catch(undefined),
});
const heartbeat = z.object({ type: z.literal('heartbeat'), ts: z.string() });
/** Frames the upstream no longer holds or never sent after `after`: everything up to `seq` in `epoch` may be missing. */
const gapFrame = z.object({
  type: z.literal('gap'),
  reason: z.string(),
  epoch: z.string().min(1).max(64),
  after: z.int().nonnegative(),
  seq: z.int().nonnegative(),
});
export type GapFrame = z.infer<typeof gapFrame>;
/** First frame of a fresh sequenced socket: the upstream's position, to resume from even before any event. */
const cursorFrame = z.object({ type: z.literal('cursor'), epoch: z.string().min(1).max(64), seq: z.int().nonnegative() });
export type CursorFrame = z.infer<typeof cursorFrame>;
/** `payloadJson`: the payload's JSON text when numeric literals may have lost precision. */
export type EventFrame = z.infer<typeof eventFrame> & { payloadJson?: string };
/** `bad_amount` is counted, not dropped: the frame is kept with `amount_cents` null. */
export type DropReason = 'malformed' | 'unknown_type' | 'queue_full' | 'bad_amount';

/**
 * Parses one text frame: an event frame, `'heartbeat'`, or why it is dropped. `onBadAmount` is called for a kept
 * frame whose `amount_cents` was present but not an int32.
 */
export function parseFrame(
  raw: string,
  onBadAmount?: () => void,
): EventFrame | GapFrame | CursorFrame | 'heartbeat' | Exclude<DropReason, 'queue_full' | 'bad_amount'> {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return 'malformed';
  }
  if (heartbeat.safeParse(json).success) return 'heartbeat';
  const gap = gapFrame.safeParse(json);
  if (gap.success) return gap.data;
  const cursor = cursorFrame.safeParse(json);
  if (cursor.success) return cursor.data;
  const parsed = eventFrame.safeParse(json);
  if (!parsed.success) return 'malformed';
  const { type } = parsed.data;
  if (!STORED.has(type) && !(type.startsWith('upstream.') && type.length > 'upstream.'.length)) return 'unknown_type';
  if (parsed.data.amount_cents === null && (json as { amount_cents?: unknown }).amount_cents != null) onBadAmount?.();
  try {
    if (needsNumericSource(raw)) {
      return { ...parsed.data, payloadJson: JSON.stringify((parseLossless(raw) as { payload: unknown }).payload) };
    }
    JSON.stringify(parsed.data.payload);
    return parsed.data;
  } catch {
    return 'malformed';
  }
}

/** The frame's `id`, else its upstream position (`upstream:<epoch>:<seq>`) when sequenced, else null (no dedup). */
function dedupKey(frame: EventFrame): string | null {
  if (frame.id !== null) return frame.id;
  return frame.epoch !== undefined && frame.seq !== undefined ? `upstream:${frame.epoch}:${frame.seq}` : null;
}

/** Accounts already warned about as owned by no workspace (one warning per account per process). */
const unowned = new Set<number>();

/**
 * One event: a stored type goes into the ledger first (a duplicate `id` stops here), with the payload and workspace of
 * the account's owner at commit (its ownership row is locked meanwhile). Then, for that workspace, the bus, and together a webhook `emit()` (when the workspace
 * is linked) and the analytics store's live update (`applyLiveEvent`, which never throws). An event of an account no
 * workspace owns stays in the ledger only, without payload (one warning per account). Its `evt_` id is the ledger id,
 * the bus id and the deliveries' idempotency key. A failed ledger insert throws, before anything is sent.
 */
export async function ingestFrame(frame: EventFrame, log: FastifyBaseLogger): Promise<void> {
  const { type, account_id: accountId } = frame;
  const data = frame.payload;
  const createdAt = new Date(frame.ts);
  const id = newId('evt');
  const text = frame.payloadJson ?? JSON.stringify(data);
  let owner: Awaited<ReturnType<typeof accountOwner>>;
  let seq: number | undefined;
  if (STORED.has(type)) {
    const stored = await db.transaction(async (tx) => {
      await lockEventSeq(tx);
      const current = await accountOwner(accountId, tx, true);
      const rows = await tx
        .insert(event)
        .values({
          id,
          accountId,
          type,
          amountCents: frame.amount_cents ?? null,
          dedupKey: dedupKey(frame),
          createdAt,
          teamId: current?.teamId ?? null,
          payload: current ? sql`to_jsonb(${text}::text)` : null,
          payloadBytes: current ? Buffer.byteLength(text) : null,
        })
        .onConflictDoNothing({ target: event.dedupKey, where: sql`${event.dedupKey} is not null` })
        .returning({ seq: event.seq });
      return rows[0] ? { owner: current, seq: rows[0].seq } : null;
    });
    if (!stored) return; // duplicate
    ({ owner, seq } = stored);
  } else {
    owner = await accountOwner(accountId);
  }
  if (!owner) {
    if (!unowned.has(accountId)) {
      unowned.add(accountId);
      log.warn({ accountId }, 'events of an account no workspace owns are not sent (analytics:claim assigns it)');
    }
    return;
  }
  const { teamId } = owner;
  const { payloadJson } = frame;
  publish({ id, type, accountId, ts: frame.ts, data, teamId, seq, ...(payloadJson !== undefined && { payloadJson }) });
  const tasks: Promise<unknown>[] = [applyLiveEvent(id, type, accountId, teamId, data, log)];
  if (owner.linked) {
    tasks.push(emit(teamId, id, type, accountId, data).catch((err) => log.error({ err: cause(err), type, teamId }, 'webhook emit failed')));
  }
  await Promise.all(tasks);
}

/**
 * Sequential ingest with a bounded queue. A frame whose ingest fails is retried after each of `retryMs` before the
 * next one starts, then given up: logged and passed to `onLost`. A pushed frame's `onSettled` runs once it is stored,
 * a duplicate or given up. Dropped frames are counted and reported in one warning when the queue empties, at most
 * once per minute. `clear()` discards the waiting frames and ends a retry wait; `idle()` resolves once none is in flight.
 */
export function createIngestQueue(
  log: FastifyBaseLogger,
  opts: { retryMs?: readonly number[]; onLost?: (frame: EventFrame) => void } = {},
) {
  const retryMs = opts.retryMs ?? INGEST_RETRY_MS;
  const pending: { frame: EventFrame; onSettled?: () => void }[] = [];
  let cleared = false;
  let wake: (() => void) | null = null;
  let running: Promise<void> | null = null;
  const dropped: Record<DropReason, number> = { malformed: 0, unknown_type: 0, queue_full: 0, bad_amount: 0 };
  let lastReport = 0;
  let reportTimer: NodeJS.Timeout | undefined;

  function report() {
    if (reportTimer || !Object.values(dropped).some((n) => n > 0)) return;
    const wait = lastReport + DROP_REPORT_MS - Date.now();
    if (wait > 0) {
      reportTimer = setTimeout(() => {
        reportTimer = undefined;
        report();
      }, wait).unref();
      return;
    }
    log.warn({ dropped: { ...dropped } }, 'upstream event frames dropped');
    lastReport = Date.now();
    for (const reason of Object.keys(dropped) as DropReason[]) dropped[reason] = 0;
  }

  function pause(ms: number) {
    return new Promise<void>((resolve) => {
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        wake = null;
        resolve();
      }
      wake = done;
    });
  }

  async function drain() {
    while (pending.length > 0) {
      const { frame, onSettled } = pending.shift()!;
      for (let attempt = 0; ; attempt++) {
        try {
          await ingestFrame(frame, log);
          break;
        } catch (err) {
          if (attempt >= retryMs.length || cleared) {
            log.error({ err: cause(err), type: frame.type, attempts: attempt + 1 }, 'event ingest failed; event lost');
            opts.onLost?.(frame);
            break;
          }
          log.warn({ err: cause(err), type: frame.type, attempt: attempt + 1 }, 'event ingest failed; retrying');
          await pause(retryMs[attempt]!);
        }
      }
      onSettled?.();
    }
    running = null;
    report();
  }

  return {
    /** False when the queue is full; the frame is then counted as dropped unless `count` is false. */
    push(frame: EventFrame, { count = true, onSettled }: { count?: boolean; onSettled?: () => void } = {}): boolean {
      if (pending.length >= QUEUE_MAX) {
        if (count) dropped.queue_full++;
        return false;
      }
      pending.push({ frame, onSettled });
      running ??= drain();
      return true;
    },
    drop(reason: DropReason) {
      dropped[reason]++;
      if (!running) report();
    },
    /** Discards waiting frames and reports pending drop counts now. */
    clear() {
      pending.length = 0;
      cleared = true;
      wake?.();
      clearTimeout(reportTimer);
      reportTimer = undefined;
      lastReport = 0;
      report();
    },
    idle: () => running ?? Promise.resolve(),
  };
}
