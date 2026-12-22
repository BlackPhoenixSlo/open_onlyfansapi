import { and, asc, count, desc, eq, gt, gte, inArray, lte, max, not, sql } from 'drizzle-orm';
import type { EventReplay } from '../../contracts.js';
import { db } from '../../db/index.js';
import { sandboxMessage } from '../../db/schema.js';
import { AppError } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import type { Actor } from '../../plugins/actor.js';

/** The accounts and fans every sandbox workspace sees; sandbox keys reach nothing else. */
export const SANDBOX_ACCOUNT_IDS = [900000001, 900000002] as const;
export const SANDBOX_FAN_IDS = [910000001, 910000002] as const;

/** Rows, idempotency keys and replayable events live this long; `jobs/retention.ts` deletes older rows hourly. */
export const SANDBOX_RETENTION_HOURS = 24;
const MAX_SENDS = 1000;
const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,255}$/;
/** The class half of the two-key advisory lock taken per workspace around a send ('sand'). */
const SANDBOX_LOCK = 0x73616e64;

type Message = { id: number; text: string; price: number; lockedText: boolean; createdAt: string; fromUser: { id: number }; toUser: { id: number } };
type Row = typeof sandboxMessage.$inferSelect;

const retained = () => gte(sandboxMessage.createdAt, sql`now() - make_interval(hours => ${SANDBOX_RETENTION_HOURS})`);
const toMessage = (r: Row): Message => ({
  id: r.seq,
  text: r.text,
  price: r.price,
  lockedText: r.lockedText,
  createdAt: r.createdAt.toISOString(),
  fromUser: { id: r.accountId },
  toUser: { id: r.fanId },
});

const unsupported = (status = 403) => new AppError(status, 'sandbox_unsupported', 'The sandbox does not fake this request');
const notAllowed = (accountId: number) => new AppError(403, 'account_not_allowed', `Account ${accountId} is not a sandbox account of this key`);

const isSandboxAccount = (id: number) => (SANDBOX_ACCOUNT_IDS as readonly number[]).includes(id);

/** A sandbox key's allowlist may name sandbox accounts only. */
export function assertSandboxAllowlist(ids: number[]): void {
  const foreign = ids.find((id) => !isSandboxAccount(id));
  if (foreign !== undefined) throw new AppError(403, 'account_not_allowed', `Account ${foreign} is not a sandbox account`);
}

function assertSandboxAccount(actor: Actor, accountId: number): void {
  if (!isSandboxAccount(accountId) || (actor.accountIds && !actor.accountIds.includes(accountId))) throw notAllowed(accountId);
}

function sendBody(raw: unknown): { text: string; price: number; lockedText: boolean } {
  let body: unknown;
  try {
    body = typeof raw === 'string' && raw.length > 0 ? JSON.parse(raw) : undefined;
  } catch {
    throw new AppError(400, 'invalid_json', 'The body is not valid JSON');
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new AppError(422, 'validation_error', 'Send a JSON object with `text`');
  const { text, price = 0, lockedText = false, ...rest } = body as Record<string, unknown>;
  if (Object.keys(rest).length > 0) throw unsupported(422);
  if (typeof text !== 'string' || typeof price !== 'number' || (!Number.isFinite(price) || price < 0) || typeof lockedText !== 'boolean') {
    throw new AppError(422, 'validation_error', '`text` must be a string, `price` a number of 0 or more, `lockedText` a boolean');
  }
  if (text.includes('\0')) throw new AppError(422, 'validation_error', 'Sandbox text cannot contain NUL');
  if (Buffer.byteLength(text) > 4096) throw new AppError(422, 'validation_error', 'Sandbox text exceeds 4096 bytes');
  return { text, price, lockedText };
}

/**
 * One synthetic send under the workspace's lock: expired rows go, a stored key replays or conflicts, then the daily
 * cap applies, so a retry within 24 h never meets 429.
 */
async function send(teamId: string, accountId: number, fan: number, rawBody: unknown, idempotencyKey: string | undefined): Promise<Message> {
  if (idempotencyKey !== undefined && !IDEMPOTENCY_KEY.test(idempotencyKey)) {
    throw new AppError(400, 'invalid_idempotency_key', 'Idempotency-Key must be 1-255 visible ASCII characters');
  }
  const body = sendBody(rawBody);
  const team = eq(sandboxMessage.teamId, teamId);
  return db.transaction(async (tx) => {
    if (idempotencyKey !== undefined) {
      const identity = JSON.stringify([teamId, accountId, idempotencyKey]);
      const lock = await tx.execute(sql`select pg_try_advisory_xact_lock(hashtextextended(${identity}, 0)) as acquired`);
      if (!lock.rows[0]?.acquired) throw new AppError(409, 'idempotency_in_progress', 'A request with this Idempotency-Key is running');
    }
    await tx.execute(sql`select pg_advisory_xact_lock(${SANDBOX_LOCK}::int, hashtext(${teamId}))`);
    await tx.delete(sandboxMessage).where(and(team, not(retained())));
    if (idempotencyKey !== undefined) {
      const [stored] = await tx
        .select()
        .from(sandboxMessage)
        .where(and(team, eq(sandboxMessage.accountId, accountId), eq(sandboxMessage.idempotencyKey, idempotencyKey)));
      if (stored) {
        const same = stored.fanId === fan && stored.text === body.text && stored.price === body.price && stored.lockedText === body.lockedText;
        if (!same) throw new AppError(409, 'idempotency_conflict', 'this Idempotency-Key was used with another request');
        return toMessage(stored);
      }
    }
    const [sent] = await tx.select({ n: count() }).from(sandboxMessage).where(team);
    if (sent!.n >= MAX_SENDS) throw new AppError(429, 'sandbox_capacity', `The workspace sent ${MAX_SENDS} sandbox messages in 24 hours`);
    const [row] = await tx
      .insert(sandboxMessage)
      .values({ eventId: newId('evt'), teamId, accountId, fanId: fan, idempotencyKey: idempotencyKey ?? null, ...body })
      .returning();
    return toMessage(row!);
  });
}

const chatOf = (teamId: string, accountId: number, fan: number) =>
  and(eq(sandboxMessage.teamId, teamId), eq(sandboxMessage.accountId, accountId), eq(sandboxMessage.fanId, fan), retained());

/**
 * A proxied `/v1/{account}/<path>` request of a sandbox key, answered from synthetic data with the upstream's body
 * (the caller wraps it as a named route). Every other path or method is refused: 403 `sandbox_unsupported`.
 */
export async function sandboxRespond(
  actor: Actor,
  req: { accountId: number; method: string; path: string; body: unknown; idempotencyKey: string | undefined },
): Promise<unknown> {
  const { accountId, method } = req;
  assertSandboxAccount(actor, accountId);
  const { teamId } = actor;
  const pathname = req.path.split('?', 1)[0]!;
  if (method === 'GET' && pathname === '/me') return { id: accountId, username: `sandbox_${accountId}`, name: `Sandbox creator ${accountId}` };
  if (method === 'GET' && pathname === '/chats') {
    const list = await Promise.all(
      SANDBOX_FAN_IDS.map(async (fan) => {
        const [last] = await db
          .select({ id: sandboxMessage.seq, createdAt: sandboxMessage.createdAt })
          .from(sandboxMessage)
          .where(chatOf(teamId, accountId, fan))
          .orderBy(desc(sandboxMessage.seq))
          .limit(1);
        return {
          withUser: { id: fan, username: `sandbox_fan_${fan}`, name: `Sandbox fan ${fan}` },
          lastMessage: last ? { id: last.id, createdAt: last.createdAt.toISOString() } : null,
        };
      }),
    );
    return { list, hasMore: false };
  }
  const chat = /^\/chats\/(\d+)\/messages$/.exec(pathname);
  const fan = chat ? Number(chat[1]) : NaN;
  if (!(SANDBOX_FAN_IDS as readonly number[]).includes(fan)) throw unsupported();
  if (method === 'GET') {
    const rows = await db.select().from(sandboxMessage).where(chatOf(teamId, accountId, fan)).orderBy(desc(sandboxMessage.seq)).limit(MAX_SENDS);
    return { list: rows.map(toMessage), hasMore: false };
  }
  if (method === 'POST') return send(teamId, accountId, fan, req.body, req.idempotencyKey);
  throw unsupported();
}

/**
 * `GET /v1/events` for a sandbox key: its workspace's synthetic sends after `after`, with `events/replay.ts`'s cursor
 * rules (watermark and cursor over the accounts the key reads, expired or gone cursors are gaps) from one snapshot.
 * A page holds at most 500 sends of 4 KiB text, so it never nears the ledger's byte budget.
 */
export async function sandboxEvents(actor: Actor, query: { after: number; limit: number; accountId?: number }): Promise<EventReplay> {
  if (query.accountId !== undefined) assertSandboxAccount(actor, query.accountId);
  const { after, limit } = query;
  const { seq } = sandboxMessage;
  const readable = and(eq(sandboxMessage.teamId, actor.teamId), actor.accountIds ? inArray(sandboxMessage.accountId, actor.accountIds) : undefined);
  const listed = and(readable, query.accountId === undefined ? undefined : eq(sandboxMessage.accountId, query.accountId));
  return db.transaction(
    async (tx): Promise<EventReplay> => {
      const [watermark] = await tx.select({ top: max(seq) }).from(sandboxMessage).where(readable);
      const top = watermark?.top == null ? 0 : Number(watermark.top);
      if (after > top) return { events: [], gap: true, next: top };
      const [cursor] =
        after > 0
          ? await tx.select({ live: sql<boolean>`${retained()}` }).from(sandboxMessage).where(and(readable, eq(seq, after)))
          : [{ live: true }];
      const rows = await tx.select().from(sandboxMessage).where(and(listed, gt(seq, after), retained())).orderBy(asc(seq)).limit(limit);
      const full = rows.length === limit;
      const [skipped] = await tx
        .select({ top: max(seq) })
        .from(sandboxMessage)
        .where(and(listed, gt(seq, after), not(retained()), full ? lte(seq, rows.at(-1)!.seq) : undefined));
      const expiredTop = skipped?.top == null ? null : Number(skipped.top);
      return {
        events: rows.map((r) => ({ seq: r.seq, id: r.eventId, ts: r.createdAt.toISOString(), event: 'messages.sent', account_id: String(r.accountId), payload: toMessage(r) })),
        gap: expiredTop !== null || !cursor?.live,
        next: Math.max(rows.at(-1)?.seq ?? after, full ? 0 : (expiredTop ?? 0)),
      };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}
