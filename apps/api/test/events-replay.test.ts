import type { FastifyBaseLogger } from 'fastify';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { pool } from '../src/db/index.js';
import { env } from '../src/env.js';
import { deleteExpired, nullExpiredPayloads } from '../src/jobs/retention.js';
import { claimAccount, EVENT_SEQ_LOCK } from '../src/modules/accounts/ownership.js';
import { ingestFrame, parseFrame, type EventFrame } from '../src/modules/events/ingest.js';
import { REPLAY_PAGE_BYTES } from '../src/modules/events/routes.js';
import { bearer, cookieOf, createKey, dashboard, linkTeam, ORIGIN, ownAccounts, resetDb, signUp, waitForLogs } from './helpers.js';

const app = await buildApp({ logger: false });
const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } as unknown as FastifyBaseLogger;

/** A owns 1001 and 1002, B owns 2002; 4004 is no workspace's. */
const keys = { a: '', a1002: '', b: '' };
const teams = { a: '', b: '' };
let ownerCookie = '';
let n = 0;
const DAY_MS = 86_400_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

const frame = (over: Partial<EventFrame> = {}): EventFrame => ({
  id: `f${++n}`,
  type: 'messages.received',
  account_id: 1001,
  ts: ago(60_000),
  payload: { n },
  amount_cents: null,
  ...over,
});

type Page = { events: { seq: number; id: string; ts: string; event: string; account_id: string; payload: unknown }[]; gap: boolean; next: number };
async function list(key: string, query = '') {
  const res = await app.inject({ method: 'GET', url: `/v1/events${query}`, headers: bearer(key) });
  return { status: res.statusCode, body: res.json() as Page };
}
const payloads = (p: Page) => p.events.map((e) => e.payload);
const seqOf = async (payload: string) =>
  Number((await pool.query(`SELECT seq FROM event WHERE payload #>> '{}' = to_json($1::text)::text`, [payload])).rows[0].seq);
/** Ingested 8 days ago: past EVENT_PAYLOAD_RETENTION_DAYS (default 7). */
const expire = (...payloads: string[]) =>
  pool.query(`UPDATE event SET ingested_at = ingested_at - interval '8 days' WHERE payload #>> '{}' = ANY(SELECT to_json(p)::text FROM unnest($1::text[]) p)`, [
    payloads,
  ]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  await resetDb();
  for (const name of ['a', 'b'] as const) {
    const user = await signUp(app, `replay-${name}@example.test`);
    teams[name] = user.teamId;
    await linkTeam(user.teamId);
    await (name === 'a' ? ownAccounts(teams.a, 1001, 1002) : ownAccounts(teams.b, 2002));
    keys[name] = (await createKey(app, user.cookie)).secret;
    if (name === 'a') ownerCookie = user.cookie;
    if (name === 'a') keys.a1002 = (await createKey(app, user.cookie, { allowedAccountIds: [1002] })).secret;
  }
});
beforeEach(async () => {
  await pool.query('TRUNCATE event');
  await pool.query('DELETE FROM account_workspace WHERE account_id IN (1001, 5005)');
  await ownAccounts(teams.a, 1001);
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

describe('event payload retention and replay', () => {
  it('stores the payload and the owning workspace on ingest', async () => {
    await ingestFrame(frame({ payload: { text: 'hé' } }), log);
    await ingestFrame(frame({ account_id: 4004 }), log);
    const rows = (await pool.query(`SELECT account_id, team_id, payload #>> '{}' AS payload, payload_bytes FROM event ORDER BY seq`)).rows;
    expect(rows).toEqual([
      { account_id: 1001, team_id: teams.a, payload: '{"text":"hé"}', payload_bytes: 14 },
      { account_id: 4004, team_id: null, payload: null, payload_bytes: null },
    ]);
  });

  it('keeps JSON null apart from no payload, and JSON-looking strings as strings', async () => {
    const values: unknown[] = [null, '123', 'null', 'true', '{"a":1}', '"q"', '', 123, false, [null], { a: null }];
    for (const payload of values) await ingestFrame(frame({ payload }), log);
    expect((await pool.query('SELECT count(*)::int AS n FROM event WHERE payload IS NULL')).rows).toEqual([{ n: 0 }]);
    const page = await list(keys.a);
    expect(page.body.gap).toBe(false);
    expect(payloads(page.body)).toEqual(values);
  });

  it('lists events after the cursor in ingest order, a late frame after the cursor', async () => {
    const ts = ago(2 * 3_600_000);
    await ingestFrame(frame({ payload: 'first', ts }), log);
    await ingestFrame(frame({ payload: 'second', ts: ago(3_600_000) }), log);
    const first = await list(keys.a, '?after=0');
    expect(first.status).toBe(200);
    expect(payloads(first.body)).toEqual(['first', 'second']);
    expect(first.body.gap).toBe(false);
    expect(first.body.events[0]).toMatchObject({ event: 'messages.received', account_id: '1001', ts });
    expect(first.body.events[0]!.id).toMatch(/^evt_/);

    await ingestFrame(frame({ payload: 'late', ts: ago(3 * DAY_MS) }), log);
    const after = await list(keys.a, `?after=${first.body.next}`);
    expect(payloads(after.body)).toEqual(['late']);
    expect(after.body.next).toBeGreaterThan(first.body.next);

    const paged = await list(keys.a, '?after=0&limit=1');
    expect(payloads(paged.body)).toEqual(['first']);
    expect(payloads((await list(keys.a, `?after=${paged.body.next}&limit=1`)).body)).toEqual(['second']);
  });

  it("never lists another workspace's, an unowned, a moved or an un-allowed account's events", async () => {
    await ingestFrame(frame({ payload: 'a-1001' }), log);
    await ingestFrame(frame({ account_id: 1002, payload: 'a-1002' }), log);
    await ingestFrame(frame({ account_id: 2002, payload: 'b-2002' }), log);
    await ingestFrame(frame({ account_id: 4004, payload: 'nobody' }), log);
    expect(payloads((await list(keys.a)).body)).toEqual(['a-1001', 'a-1002']);
    expect(payloads((await list(keys.b)).body)).toEqual(['b-2002']);
    expect(payloads((await list(keys.a1002)).body)).toEqual(['a-1002']);
    expect(payloads((await list(keys.a, '?accountId=1002')).body)).toEqual(['a-1002']);
    expect((await list(keys.a1002, '?accountId=1001')).status).toBe(403);
    expect((await list(keys.a, '?accountId=2002')).status).toBe(403);

    // 1001 moves to B: A no longer owns it, and B was not its workspace when the event came in.
    await pool.query('UPDATE account_workspace SET team_id = $1 WHERE account_id = 1001', [teams.b]);
    expect(payloads((await list(keys.a)).body)).toEqual(['a-1002']);
    expect(payloads((await list(keys.b)).body)).toEqual(['b-2002']);
    await ingestFrame(frame({ payload: 'b-1001' }), log);
    expect(payloads((await list(keys.b)).body)).toEqual(['b-2002', 'b-1001']);
  });

  it('gap:true for a cursor past the newest event or past payload retention', async () => {
    await ingestFrame(frame({ payload: 'old' }), log);
    await ingestFrame(frame({ payload: 'new' }), log);
    await expire('old');
    const all = await list(keys.a);
    expect(all.body.gap).toBe(true);

    const unknown = await list(keys.a, `?after=${all.body.next + 1000}`);
    expect(unknown.body).toEqual({ events: [], gap: true, next: all.body.next });

    expect(await nullExpiredPayloads(7)).toBe(1);
    expect((await pool.query('SELECT count(*)::int AS n FROM event WHERE payload IS NULL')).rows).toEqual([{ n: 1 }]);
    const expired = await list(keys.a, '?after=0');
    expect(expired.body.gap).toBe(true);
    expect(payloads(expired.body)).toEqual(['new']);
    expect((await list(keys.a, `?after=${expired.body.next}`)).body.gap).toBe(false);
    // Purged rows of an account the key does not see are no gap for it.
    expect((await list(keys.a1002, '?after=0')).body.gap).toBe(false);

    // A cursor whose own row was deleted (EVENT_RETENTION_DAYS) is a gap too.
    const firstSeq = Number((await pool.query('SELECT min(seq) AS s FROM event')).rows[0].s);
    await pool.query('DELETE FROM event WHERE seq <= $1', [firstSeq]);
    expect((await list(keys.a, `?after=${firstSeq}`)).body).toMatchObject({ gap: true, events: [{ payload: 'new' }] });
  });

  it('applies the payload retention on reads, before the cleanup job runs', async () => {
    await ingestFrame(frame({ payload: 'stale' }), log);
    await ingestFrame(frame({ payload: 'fresh' }), log);
    await expire('stale');
    expect((await pool.query('SELECT count(*)::int AS n FROM event WHERE payload IS NOT NULL')).rows).toEqual([{ n: 2 }]);
    const page = await list(keys.a, '?after=0');
    expect(page.body).toMatchObject({ gap: true, events: [{ payload: 'fresh' }] });
    expect(await list(keys.a, `?after=${page.body.next}`)).toMatchObject({ body: { gap: false, events: [] } });
  });

  it('gap:true for a missing or expired cursor row followed by retained events, then clears', async () => {
    for (const p of ['one', 'two', 'three']) await ingestFrame(frame({ payload: p }), log);
    const two = await seqOf('two');
    await pool.query('DELETE FROM event WHERE seq = $1', [two]);
    const missing = await list(keys.a, `?after=${two}`);
    expect(missing.body).toMatchObject({ gap: true, events: [{ payload: 'three' }] });
    expect((await list(keys.a, `?after=${missing.body.next}`)).body.gap).toBe(false);

    await pool.query('TRUNCATE event');
    await ingestFrame(frame({ payload: 'cursor' }), log);
    await ingestFrame(frame({ payload: 'later' }), log);
    await expire('cursor');
    const cursor = Number((await pool.query('SELECT min(seq) AS s FROM event')).rows[0].s);
    const expired = await list(keys.a, `?after=${cursor}`);
    expect(expired.body).toMatchObject({ gap: true, events: [{ payload: 'later' }] });
    expect((await list(keys.a, `?after=${expired.body.next}`)).body.gap).toBe(false);
    await nullExpiredPayloads(7);
    expect((await list(keys.a, `?after=${cursor}`)).body.gap).toBe(true);
    expect((await list(keys.a, `?after=${expired.body.next}`)).body).toEqual({ events: [], gap: false, next: expired.body.next });
  });

  it('gap:true for an expired or unknown cursor with nothing after it', async () => {
    await ingestFrame(frame({ payload: 'quiet' }), log);
    await expire('quiet');
    const quiet = await seqOf('quiet');
    expect((await list(keys.a, `?after=${quiet}`)).body).toEqual({ events: [], gap: true, next: quiet });
    await nullExpiredPayloads(7);
    expect((await list(keys.a, `?after=${quiet}`)).body).toEqual({ events: [], gap: true, next: quiet });

    for (const p of ['one', 'two']) await ingestFrame(frame({ payload: p }), log);
    await ingestFrame(frame({ account_id: 1002, payload: 'other' }), log);
    const two = await seqOf('two');
    await pool.query('DELETE FROM event WHERE seq = $1', [two]);
    expect((await list(keys.a, `?accountId=1001&after=${two}`)).body).toEqual({ events: [], gap: true, next: two });
  });

  it('moves next past expired events so following it clears the gap', async () => {
    await ingestFrame(frame({ payload: 'read' }), log);
    const read = (await list(keys.a)).body.next;
    await ingestFrame(frame({ payload: 'late' }), log);
    await ingestFrame(frame({ payload: 'late2' }), log);
    await expire('late', 'late2');
    const skipped = await list(keys.a, `?after=${read}`);
    expect(skipped.body).toEqual({ events: [], gap: true, next: await seqOf('late2') });
    await nullExpiredPayloads(7);
    expect((await list(keys.a, `?after=${read}`)).body).toEqual(skipped.body);
    await ingestFrame(frame({ payload: 'fresh' }), log);
    const resumed = await list(keys.a, `?after=${skipped.body.next}`);
    expect(resumed.body).toMatchObject({ gap: true, events: [{ payload: 'fresh' }] });
    expect((await list(keys.a, `?after=${resumed.body.next}`)).body).toEqual({ events: [], gap: false, next: resumed.body.next });
  });

  it('stores an event under the owner current when it commits, not a stale one', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('UPDATE account_workspace SET team_id = $1 WHERE account_id = 1001', [teams.b]);
      const ingest = ingestFrame(frame({ payload: 'moved' }), log);
      await new Promise((r) => setTimeout(r, 200));
      await client.query('COMMIT');
      await ingest;
    } finally {
      client.release();
    }
    expect((await pool.query('SELECT team_id FROM event')).rows).toEqual([{ team_id: teams.b }]);
    expect(payloads((await list(keys.b)).body)).toEqual(['moved']);
    expect(payloads((await list(keys.a)).body)).toEqual([]);
  });

  it('a row committed late never lands behind a cursor already handed out', async () => {
    await ingestFrame(frame({ payload: 'before' }), log);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [EVENT_SEQ_LOCK]);
      await client.query(`INSERT INTO event (id, account_id, type, team_id, payload, payload_bytes) VALUES ('evt_slow', 1001, 'messages.received', $1, to_jsonb('"slow"'::text), 6)`, [
        teams.a,
      ]);
      const fast = ingestFrame(frame({ payload: 'fast' }), log);
      await new Promise((r) => setTimeout(r, 200));
      const seen = await list(keys.a, '?after=0');
      expect(payloads(seen.body)).toEqual(['before']);
      await client.query('COMMIT');
      await fast;
      expect(payloads((await list(keys.a, `?after=${seen.body.next}`)).body)).toEqual(['slow', 'fast']);
    } finally {
      client.release();
    }
  });

  it("a cursor on another workspace's or an excluded account's event, with later readable events, is a gap", async () => {
    await ingestFrame(frame({ account_id: 2002, payload: 'b' }), log);
    await ingestFrame(frame({ account_id: 1002, payload: 'a-1002' }), log);
    await ingestFrame(frame({ payload: 'a-later' }), log);
    const foreign = await list(keys.a, `?after=${await seqOf('b')}`);
    expect(foreign.body).toMatchObject({ gap: true, events: [{ payload: 'a-1002' }, { payload: 'a-later' }] });

    await ingestFrame(frame({ account_id: 1002, payload: 'a-1002-later' }), log);
    const excluded = await list(keys.a1002, `?after=${await seqOf('a-later')}`);
    expect(excluded.body).toMatchObject({ gap: true, events: [{ payload: 'a-1002-later' }] });
    expect((await list(keys.a1002, `?after=${excluded.body.next}`)).body.gap).toBe(false);
  });

  it('measures an unknown cursor against the newest event the key can read, then recovers', async () => {
    await ingestFrame(frame({ payload: 'a' }), log);
    await ingestFrame(frame({ account_id: 2002, payload: 'b' }), log);
    const a = await seqOf('a');
    const b = await seqOf('b');
    const past = await list(keys.a, `?after=${b}`);
    expect(past.body).toEqual({ events: [], gap: true, next: a });
    expect((await list(keys.a, `?after=${past.body.next}`)).body).toEqual({ events: [], gap: false, next: a });
    await ingestFrame(frame({ payload: 'a2' }), log);
    expect((await list(keys.a, `?after=${a}`)).body).toMatchObject({ gap: false, events: [{ payload: 'a2' }] });
  });

  it("answers a quiet foreign or excluded cursor exactly like one that does not exist", async () => {
    await ingestFrame(frame({ account_id: 1002, payload: 'a-1002' }), log);
    await ingestFrame(frame({ payload: 'a-1001' }), log);
    await ingestFrame(frame({ account_id: 2002, payload: 'b' }), log);
    const b = await seqOf('b');
    const foreign = await list(keys.a, `?after=${b}`);
    expect(foreign.body).toEqual((await list(keys.a, `?after=${b + 1000}`)).body);
    expect(foreign.body).toEqual({ events: [], gap: true, next: await seqOf('a-1001') });

    const excluded = await list(keys.a1002, `?after=${await seqOf('a-1001')}`);
    expect(excluded.body).toEqual((await list(keys.a1002, `?after=${b + 1000}`)).body);
    expect(excluded.body).toEqual({ events: [], gap: true, next: await seqOf('a-1002') });
  });

  it("keeps a cursor from another accountId filter valid", async () => {
    await ingestFrame(frame({ payload: 'x' }), log);
    await ingestFrame(frame({ account_id: 1002, payload: 'y' }), log);
    const y = await seqOf('y');
    expect((await list(keys.a, `?accountId=1001&after=${y}`)).body).toEqual({ events: [], gap: false, next: y });
    const x = (await list(keys.a, '?accountId=1001')).body.next;
    expect((await list(keys.a, `?after=${x}`)).body).toMatchObject({ gap: false, events: [{ payload: 'y' }] });
    await ingestFrame(frame({ payload: 'z' }), log);
    expect((await list(keys.a, `?accountId=1001&after=${y}`)).body).toMatchObject({ gap: false, events: [{ payload: 'z' }] });
    expect((await list(keys.a1002, `?after=${y}`)).body).toEqual({ events: [], gap: false, next: y });
  });

  it('reads one snapshot: events committed mid-request never move next past an unseen fresh event', async () => {
    await ingestFrame(frame({ payload: 'read' }), log);
    const read = (await list(keys.a)).body.next;
    const original = pg.Client.prototype.query;
    let injected = false;
    const inject = async () => {
      await ingestFrame(frame({ payload: 'fresh' }), log);
      await ingestFrame(frame({ payload: 'late' }), log);
      await expire('late');
    };
    // Commits a fresh event, then one already past retention, right after the route's page select returns.
    const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: pg.Client, ...args: unknown[]) {
      const q = args[0] as string | { text?: string };
      const text = typeof q === 'string' ? q : (q?.text ?? '');
      const call = (...a: unknown[]) => (original as (...a: unknown[]) => unknown).apply(this, a);
      if (injected || !/from "event"/.test(text) || !/order by "event"."seq"(?! desc)/.test(text)) return call(...args);
      injected = true;
      const cb = args.at(-1) as ((err: unknown, res?: unknown) => void) | undefined;
      if (typeof cb === 'function') {
        return call(...args.slice(0, -1), (err: unknown, res: unknown) => void inject().then(() => cb(err, res), cb));
      }
      return (call(...args) as Promise<unknown>).then(async (res) => (await inject(), res));
    });
    let racing: Page;
    try {
      racing = (await list(keys.a, `?after=${read}`)).body;
    } finally {
      spy.mockRestore();
    }
    expect(injected).toBe(true);
    expect(racing).toEqual({ events: [], gap: false, next: read });
    const nextPoll = await list(keys.a, `?after=${racing.next}`);
    expect(nextPoll.body).toMatchObject({ gap: true, events: [{ payload: 'fresh' }], next: await seqOf('late') });
  });

  it('times payload retention from ingest: a frame older than both retentions replays, and its row outlives the ledger cleanup until its payload expires', async () => {
    await ingestFrame(frame({ payload: 'cursor' }), log);
    const cursor = (await list(keys.a)).body.next;
    await ingestFrame(frame({ payload: 'ancient', ts: ago(400 * DAY_MS) }), log);
    expect(await nullExpiredPayloads(7)).toBe(0);
    expect(await deleteExpired('event', 365)).toBe(0);
    expect((await list(keys.a, `?after=${cursor}`)).body).toMatchObject({ gap: false, events: [{ payload: 'ancient' }] });

    await expire('cursor', 'ancient');
    expect(await nullExpiredPayloads(7)).toBe(2);
    expect(await deleteExpired('event', 365)).toBe(1);
    expect((await list(keys.a, `?after=${cursor}`)).body.gap).toBe(true);
  });

  it('a first ownership claim waits for an ingest in flight, so no event commits unowned after the claim', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [EVENT_SEQ_LOCK]);
      let claimed = false;
      const claim = claimAccount(teams.a, 5005).then(() => (claimed = true));
      await sleep(200);
      expect(claimed).toBe(false);
      expect((await pool.query('SELECT count(*)::int AS n FROM account_workspace WHERE account_id = 5005')).rows).toEqual([{ n: 0 }]);
      await client.query('COMMIT');
      await claim;
    } finally {
      client.release();
    }
    await ingestFrame(frame({ account_id: 5005, payload: 'claimed' }), log);
    expect((await pool.query('SELECT team_id FROM event')).rows).toEqual([{ team_id: teams.a }]);
    expect(payloads((await list(keys.a)).body)).toEqual(['claimed']);
  });

  it('keeps payloads jsonb rejects (\\u0000, lone surrogates) and still records the event', async () => {
    const values: unknown[] = [{ text: 'a\u0000b' }, '\ud800', ['\u0000', { '\u0000k': 1 }]];
    for (const payload of values) await ingestFrame(frame({ payload }), log);
    expect((await pool.query('SELECT count(*)::int AS n FROM event WHERE payload IS NOT NULL')).rows).toEqual([{ n: 3 }]);
    expect(payloads((await list(keys.a)).body)).toEqual(values);
  });

  it('never copies replayed payloads into the request log, whatever LOG_BODIES', async () => {
    await ingestFrame(frame({ payload: 'private text' }), log);
    const before = env.LOG_BODIES;
    env.LOG_BODIES = 'all';
    const ids: string[] = [];
    try {
      for (const url of ['/v1/events', '/v1/events?limit=0']) {
        const res = await app.inject({ method: 'GET', url, headers: bearer(keys.a) });
        ids.push(res.headers['x-request-id'] as string);
      }
    } finally {
      env.LOG_BODIES = before;
    }
    await waitForLogs(ids);
    const { rows } = await pool.query('SELECT status_code, req_body, resp_body FROM request_log WHERE id = ANY($1) ORDER BY status_code', [ids]);
    expect(rows).toEqual([
      { status_code: 200, req_body: null, resp_body: null },
      { status_code: 400, req_body: null, resp_body: null },
    ]);
  });

  it('validates the query and needs a key or the owner', async () => {
    expect((await list(keys.a, '?after=-1')).status).toBe(400);
    expect((await list(keys.a, '?limit=0')).status).toBe(400);
    expect((await list(keys.a, '?limit=501')).status).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/v1/events' })).statusCode).toBe(401);
  });

  it("serves the owner's session, refuses members (owner_only) and unlinked workspaces (team_not_linked)", async () => {
    await ingestFrame(frame({ payload: 'mine' }), log);
    const owner = await app.inject({ method: 'GET', url: '/v1/events', headers: dashboard(ownerCookie) });
    expect([owner.statusCode, payloads(owner.json() as Page)]).toEqual([200, ['mine']]);

    const invite = await app.inject({
      method: 'POST',
      url: '/api/invites',
      headers: dashboard(ownerCookie),
      payload: { allowedAccountIds: null, features: ['stats', 'chats'] },
    });
    const token = (invite.json() as { url: string }).url.split('/invite/')[1]!;
    const credentials = { username: 'replay_member', password: 'pw-12345678' };
    const accepted = await app.inject({ method: 'POST', url: `/api/invites/${token}/accept`, headers: { origin: ORIGIN, 'x-dashboard': '1' }, payload: credentials });
    expect(accepted.statusCode).toBe(201);
    const signIn = await app.inject({
      method: 'POST',
      url: '/api/auth/sign-in/username',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      payload: credentials,
    });
    const asMember = await app.inject({ method: 'GET', url: '/v1/events', headers: dashboard(cookieOf(signIn)) });
    expect([asMember.statusCode, asMember.json().error?.code]).toEqual([403, 'owner_only']);

    const unlinked = await signUp(app, 'replay-unlinked@example.test');
    await ownAccounts(unlinked.teamId, 6006);
    const key = (await createKey(app, unlinked.cookie)).secret;
    for (const headers of [bearer(key), dashboard(unlinked.cookie)]) {
      const res = await app.inject({ method: 'GET', url: '/v1/events', headers });
      expect([res.statusCode, res.json().error?.code]).toEqual([409, 'team_not_linked']);
    }
  });

  it('keeps integers beyond 2^53 exact from the upstream frame to the HTTP body', async () => {
    const payload = '{"id":9007199254740993,"ids":[-12345678901234567890,1.5,2,9007199254740991],"s":"9007199254740993"}';
    const parsed = parseFrame(`{"id":"big","type":"messages.received","account_id":1001,"ts":"${ago(1000)}","payload":${payload},"amount_cents":null}`);
    expect(typeof parsed).toBe('object');
    await ingestFrame(parsed as EventFrame, log);
    expect((await pool.query(`SELECT payload #>> '{}' AS p FROM event`)).rows).toEqual([
      { p: '{"id":9007199254740993,"ids":[-12345678901234567890,1.5,2,9007199254740991],"s":"9007199254740993"}' },
    ]);
    const res = await app.inject({ method: 'GET', url: '/v1/events', headers: bearer(keys.a) });
    expect(res.body).toContain('"payload":{"id":9007199254740993,"ids":[-12345678901234567890,1.5,2,9007199254740991],"s":"9007199254740993"');
    expect(typeof (parsed as EventFrame).payload).toBe('object');
  });

  it.each(['9007199254740993.0', '1e400', '1e-400', '0.10000000000000001', '-0'])(
    'preserves the numeric literal %s through storage and replay',
    async (literal) => {
      const parsed = parseFrame(`{"id":"number","type":"messages.received","account_id":1001,"ts":"${ago(1000)}","payload":${literal}}`);
      expect(typeof parsed).toBe('object');
      await ingestFrame(parsed as EventFrame, log);
      const res = await app.inject({ method: 'GET', url: '/v1/events', headers: bearer(keys.a) });
      expect(res.body).toContain(`"payload":${literal}`);
    },
  );

  it('rejects excessively nested numeric frames without throwing in the socket handler', () => {
    const payload = '['.repeat(5000) + '9007199254740993' + ']'.repeat(5000);
    expect(parseFrame(`{"id":"deep","type":"messages.received","account_id":1001,"ts":"${ago(1000)}","payload":${payload}}`)).toBe('malformed');
  });

  it('bounds a page by payload bytes in the database, always lists one event and never skips one', async () => {
    for (const p of ['b1', 'b2', 'gone', 'b3', 'b4']) await ingestFrame(frame({ payload: p }), log);
    await expire('gone');
    const size = (p: string, bytes: number) =>
      pool.query(`UPDATE event SET payload_bytes = $2 WHERE payload #>> '{}' = to_json($1::text)::text`, [p, bytes]);
    await size('b1', REPLAY_PAGE_BYTES / 2 + 1);
    await size('b2', REPLAY_PAGE_BYTES / 2 + 1);
    await size('b3', REPLAY_PAGE_BYTES * 2);
    const pages: [unknown[], boolean][] = [];
    let after = 0;
    for (let i = 0; i < 5; i++) {
      const page = (await list(keys.a, `?after=${after}`)).body;
      pages.push([payloads(page), page.gap]);
      after = page.next;
    }
    expect(pages).toEqual([
      [['b1'], false],
      [['b2'], false],
      [['b3'], true],
      [['b4'], false],
      [[], false],
    ]);
  });

  it('requests only the newest readable sequence in descending order', async () => {
    await ingestFrame(frame({ payload: 'one' }), log);
    const original = pg.Client.prototype.query;
    let captured: { text: string; values: unknown[] } | undefined;
    const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: pg.Client, ...args: unknown[]) {
      const q = args[0] as string | { text?: string; values?: unknown[] };
      const text = typeof q === 'string' ? q : (q?.text ?? '');
      if (!captured && /from "event"/.test(text)) captured = { text, values: ((typeof q === 'object' && q.values) || args[1]) as unknown[] };
      return (original as (...a: unknown[]) => unknown).apply(this, args);
    });
    try {
      await list(keys.a);
    } finally {
      spy.mockRestore();
    }
    expect(captured?.text).toMatch(/order by (?:"event"\.)?"seq" desc limit \$\d+/i);
    expect(captured?.values.at(-1)).toBe(1);
    expect(captured?.text).not.toMatch(/\bmax\s*\(/i);
  });
});
