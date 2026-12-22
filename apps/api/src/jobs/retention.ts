import { sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { SANDBOX_RETENTION_HOURS } from '../modules/proxy/sandbox.js';

const BATCH = 10_000;

/**
 * Rows retention keeps whatever their age: pending deliveries wait for their (paused) endpoint; replayable events (a
 * late frame's old `created_at`) until `nullExpiredPayloads`, so `GET /v1/events` still sees the gap they leave.
 */
const KEEP = {
  request_log: sql``,
  webhook_delivery: sql`and status <> 'pending'`,
  event: sql`and payload is null`,
};

/** Deletes rows of `table` older than `days`, 10k rows per statement so no single delete holds locks for long. */
export async function deleteExpired(table: keyof typeof KEEP, days: number): Promise<number> {
  const t = sql.identifier(table);
  let deleted = 0;
  for (;;) {
    const res = await db.execute(sql`
      delete from ${t} where id in (
        select id from ${t} where created_at < now() - make_interval(days => ${days}) ${KEEP[table]} limit ${BATCH}
      )`);
    deleted += res.rowCount ?? 0;
    if ((res.rowCount ?? 0) < BATCH) return deleted;
  }
}

/** Nulls `event` payloads ingested over `days` ago (the replay window of `GET /v1/events`), 10k rows per statement. */
export async function nullExpiredPayloads(days: number): Promise<number> {
  let nulled = 0;
  for (;;) {
    const res = await db.execute(sql`
      update event set payload = null where id in (
        select id from event where payload is not null and ingested_at < now() - make_interval(days => ${days}) limit ${BATCH}
      )`);
    nulled += res.rowCount ?? 0;
    if ((res.rowCount ?? 0) < BATCH) return nulled;
  }
}

/** Deletes sandbox sends older than `SANDBOX_RETENTION_HOURS` (their keys and events go with them), 10k per statement. */
export async function deleteExpiredSandbox(): Promise<number> {
  let deleted = 0;
  for (;;) {
    const res = await db.execute(sql`
      delete from sandbox_message where seq in (
        select seq from sandbox_message where created_at < now() - make_interval(hours => ${SANDBOX_RETENTION_HOURS}) limit ${BATCH}
      )`);
    deleted += res.rowCount ?? 0;
    if ((res.rowCount ?? 0) < BATCH) return deleted;
  }
}
