import { and, asc, desc, eq, gt, gte, isNotNull, lte, max, not, or, sql } from 'drizzle-orm';
import type { EventReplay } from '../../contracts.js';
import { db } from '../../db/index.js';
import { env } from '../../env.js';
import { accountWorkspace, event } from '../../db/schema.js';
import { parseLossless } from '../../lib/lossless-json.js';
import { owned } from '../analytics/facts.js';

/** A page stops before the payload that would take it past this many bytes; its first event is always listed. */
export const REPLAY_PAGE_BYTES = 16 * 1024 * 1024;

/** Whose events a replay reads: the workspace, the accounts its cursor spans (`readable`) and lists (`listed`); null = all. */
export type ReplayScope = { teamId: string; readable: number[] | null; listed: number[] | null };

/** The newest stored `seq`. `seq` order is commit order, so every event at or below it is already visible. */
export async function newestSeq(): Promise<number> {
  const [row] = await db.select({ top: max(event.seq) }).from(event);
  return row?.top == null ? 0 : Number(row.top);
}

/**
 * The retained events (payload not yet expired) after a `seq` cursor, of accounts the workspace owned at ingest and
 * still owns, within `scope`: the `GET /v1/events` page, also replayed by resuming `/v1/ws` and dashboard streams,
 * which pass `through` (a `newestSeq()`) so the replay ends there and live delivery takes over.
 */
export async function replayEvents(scope: ReplayScope, after: number, limit: number, through?: number): Promise<EventReplay> {
  const joined = eq(accountWorkspace.accountId, event.accountId);
  const team = eq(event.teamId, scope.teamId);
  // Cursor and watermark span every account the key reads, so a cursor from another `accountId` filter stays valid.
  const readable = and(team, owned(accountWorkspace, scope.teamId, scope.readable));
  const listed = and(team, owned(accountWorkspace, scope.teamId, scope.listed));

  const cutoff = sql`now() - make_interval(days => ${env.EVENT_PAYLOAD_RETENTION_DAYS})`;
  const retained = and(isNotNull(event.payload), gte(event.ingestedAt, cutoff))!;
  const ceiling = through === undefined ? undefined : lte(event.seq, through);

  // One snapshot, so an event committed between these reads can neither be skipped by `next` nor half-seen.
  return db.transaction(
    async (tx): Promise<EventReplay> => {
      const [watermark] = await tx
        .select({ seq: event.seq })
        .from(event)
        .innerJoin(accountWorkspace, joined)
        .where(and(readable, ceiling))
        .orderBy(desc(event.seq))
        .limit(1);
      const top = watermark?.seq ?? 0;
      if (after > top) return { events: [], gap: true, next: top };
      const [cursor] =
        after > 0
          ? await tx
              .select({ live: sql<boolean>`${retained}` })
              .from(event)
              .innerJoin(accountWorkspace, joined)
              .where(and(readable, eq(event.seq, after)))
          : [{ live: true }];
      const candidates = tx
        .select({ seq: event.seq, bytes: event.payloadBytes })
        .from(event)
        .innerJoin(accountWorkspace, joined)
        .where(and(listed, gt(event.seq, after), ceiling, retained))
        .orderBy(asc(event.seq))
        .limit(limit)
        .as('candidates');
      const sized = tx
        .select({
          seq: candidates.seq,
          upTo: sql<number>`sum(coalesce(${candidates.bytes}, 0)) over (order by ${candidates.seq})`.as('up_to'),
          rank: sql<number>`row_number() over (order by ${candidates.seq})`.as('rank'),
          total: sql<number>`count(*) over ()`.as('total'),
        })
        .from(candidates)
        .as('sized');
      // Payloads are read only for the events within the byte budget.
      const rows = await tx
        .select({
          seq: event.seq,
          id: event.id,
          createdAt: event.createdAt,
          type: event.type,
          accountId: event.accountId,
          payload: sql<string>`${event.payload} #>> '{}'`,
          total: sql<number>`${sized.total}::int`,
        })
        .from(sized)
        .innerJoin(event, eq(event.seq, sized.seq))
        .where(or(eq(sized.rank, 1), lte(sized.upTo, REPLAY_PAGE_BYTES)))
        .orderBy(asc(event.seq));
      const total = rows[0]?.total ?? 0;
      const full = total === limit || rows.length < total;
      const [skipped] = await tx
        .select({ top: max(event.seq) })
        .from(event)
        .innerJoin(accountWorkspace, joined)
        .where(and(listed, gt(event.seq, after), not(retained), full ? lte(event.seq, rows.at(-1)!.seq) : ceiling));
      const expiredTop = skipped?.top == null ? null : Number(skipped.top);
      // A cursor the key cannot read (gone, expired, another workspace's or account's) is always a gap.
      const gap = expiredTop !== null || !cursor?.live;
      const next = Math.max(rows.at(-1)?.seq ?? after, full ? 0 : (expiredTop ?? 0));
      return {
        events: rows.map((e) => ({
          seq: e.seq,
          id: e.id,
          ts: e.createdAt.toISOString(),
          event: e.type,
          account_id: String(e.accountId),
          payload: parseLossless(e.payload),
        })),
        gap,
        next,
      };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}
