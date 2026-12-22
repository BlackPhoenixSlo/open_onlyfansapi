import type { FastifyBaseLogger } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { db, pool } from '../src/db/index.js';
import { env } from '../src/env.js';
import { subscribe, type BusEvent } from '../src/lib/event-bus.js';
import { parseFrame } from '../src/modules/events/ingest.js';
import { startEventSource, type SourceTimings } from '../src/modules/events/source.js';
import { eventFrame as frame, startFakeUpstream } from './fake-upstream.js';
import { bearer, createKey, linkTeam, ownAccounts, resetDb, signUp } from './helpers.js';

const app = await buildApp({ logger: false });
const fake = await startFakeUpstream(env.UPSTREAM_TOKEN);
const wsUrl = fake.url.replace(/^http/, 'ws') + '/ws';
const defaults = { ...env };

const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } as unknown as FastifyBaseLogger & {
  warn: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
};
const FAST: SourceTimings = { backoffMinMs: 20, backoffMaxMs: 100, staleMs: 5000, ingestRetryMs: [10, 10] };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(check: () => boolean | Promise<boolean>, what: string, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

/**
 * Workspace A: linked, endpoint on every event, owns account 1001 (the default frame's). B: linked, messages.received
 * only, owns 2002. C: not linked, endpoint on every event, owns 3003. Account 4004 is no workspace's.
 */
const teams: Record<'a' | 'b' | 'c', string> = { a: '', b: '', c: '' };
const seen: BusEvent[] = [];
const unsubscribe = subscribe((e) => seen.push(e));
let source: { stop: () => Promise<void> } | null = null;

beforeAll(async () => {
  await resetDb();
  for (const [name, events] of [['a', []], ['b', ['messages.received']], ['c', []]] as const) {
    const user = await signUp(app, `events-${name}@example.test`);
    teams[name] = user.teamId;
    const key = (await createKey(app, user.cookie, { scope: 'write' })).secret;
    const res = await app.inject({
      method: 'POST',
      url: '/v1/webhooks',
      headers: bearer(key),
      payload: { url: `https://${name}.example.test/hook`, events },
    });
    expect(res.statusCode).toBe(201);
  }
  await linkTeam(teams.a);
  await linkTeam(teams.b);
  await ownAccounts(teams.a, 1001);
  await ownAccounts(teams.b, 2002);
  await ownAccounts(teams.c, 3003);
});
beforeEach(async () => {
  await pool.query('TRUNCATE event, webhook_delivery');
  seen.length = 0;
  log.warn.mockClear();
  log.error.mockClear();
  fake.ws.connections = 0;
  fake.ws.maxOpen = 0;
  env.UPSTREAM_WS_URL = wsUrl;
});
afterEach(async () => {
  await source?.stop();
  source = null;
  await waitFor(() => fake.sockets.size === 0, 'the fake to see the socket close');
  Object.assign(env, defaults);
});
afterAll(async () => {
  unsubscribe();
  await app.close();
  await fake.close();
  await pool.end();
});

async function connected(timings = FAST) {
  source = startEventSource(log, timings);
  await waitFor(() => fake.sockets.size === 1, 'the source to connect');
}

const eventRows = async () =>
  (await pool.query('SELECT id, account_id, type, amount_cents, dedup_key, created_at FROM event ORDER BY created_at, type')).rows;
const deliveries = async () =>
  (await pool.query('SELECT team_id, event_id, event_type, account_id, payload, status FROM webhook_delivery ORDER BY team_id, event_type')).rows as {
    team_id: string;
    event_id: string;
    event_type: string;
    account_id: number;
    payload: unknown;
    status: string;
  }[];

describe('upstream event source', () => {
  it('the fake /ws needs bearer + bearer.<token> and selects bearer', async () => {
    const outcome = (protocols: string[]) =>
      new Promise<string>((resolve) => {
        const ws = new WebSocket(wsUrl, protocols);
        ws.onopen = () => {
          resolve(`open:${ws.protocol}`);
          ws.close();
        };
        ws.onerror = () => resolve('refused');
      });
    expect(await outcome(['bearer', `bearer.${env.UPSTREAM_TOKEN}`])).toBe('open:bearer');
    expect(await outcome(['bearer', 'bearer.wrong-token'])).toBe('refused');
    expect(await outcome([`bearer.${env.UPSTREAM_TOKEN}`])).toBe('refused');
  });

  it("one frame: one ledger row, one bus event with the account's workspace, one pending delivery to that workspace", async () => {
    await connected();
    fake.pushFrame(frame());
    await waitFor(async () => (await deliveries()).length === 1, 'one delivery');

    const rows = await eventRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      account_id: 1001,
      type: 'messages.received',
      amount_cents: null,
      // The v4-form frame id: a frame seen before and after the 2.0 upgrade still dedupes.
      dedup_key: 'message.received:1001:1002',
      created_at: new Date('2026-10-02T12:00:00.000Z'),
    });
    expect(rows[0].id).toMatch(/^evt_/);

    expect(seen).toEqual([
      { id: rows[0].id, type: 'messages.received', accountId: 1001, ts: frame().ts, data: frame().payload, teamId: teams.a, seq: expect.any(Number), payloadJson: JSON.stringify(frame().payload) },
    ]);
    const queued = await deliveries();
    // B's endpoint takes messages.received too, but 1001 is A's.
    expect(queued.map((d) => d.team_id)).toEqual([teams.a]);
    for (const d of queued) {
      // The ledger id is every delivery's idempotency key.
      expect(d).toMatchObject({ event_id: rows[0].id, event_type: 'messages.received', account_id: 1001, payload: frame().payload, status: 'pending' });
    }
  });

  it('accounts.disconnected: one sanitized delivery to the owning workspace, none elsewhere', async () => {
    await connected();
    const gone = (account: number) =>
      frame({ id: `accounts.disconnected:${account}:1760000000000`, type: 'accounts.disconnected', account_id: account, payload: { state: 'disconnected' } });
    for (const f of [gone(1001), gone(1001), gone(2002), gone(3003)]) fake.pushFrame(f);
    await waitFor(() => seen.length === 3, 'three bus events');
    await waitFor(async () => (await deliveries()).length === 1, "A's delivery");
    await sleep(100);
    // B subscribes to messages.received only; C is unlinked: neither gets a delivery.
    expect((await deliveries()).map((d) => [d.team_id, d.event_type, d.account_id, d.payload])).toEqual([
      [teams.a, 'accounts.disconnected', 1001, { state: 'disconnected' }],
    ]);
    expect(seen.map((e) => [e.type, e.accountId, e.teamId])).toEqual([
      ['accounts.disconnected', 1001, teams.a],
      ['accounts.disconnected', 2002, teams.b],
      ['accounts.disconnected', 3003, teams.c],
    ]);
  });

  it("an event reaches only its account's workspace (no webhook when unlinked); no workspace's account: stored only, warned once", async () => {
    await connected();
    const of = (account: number, n = 1) => frame({ id: `message.received:${account}:${n}`, account_id: account });
    for (const f of [of(3003), of(4004), of(4004, 2), of(2002)]) fake.pushFrame(f);
    await waitFor(() => seen.length === 2, 'two bus events');
    await waitFor(async () => (await deliveries()).length === 1, "B's delivery");
    await sleep(100);
    expect((await deliveries()).map((d) => [d.team_id, d.account_id])).toEqual([[teams.b, 2002]]);
    expect(seen.map((e) => [e.accountId, e.teamId])).toEqual([[3003, teams.c], [2002, teams.b]]);
    expect(await eventRows()).toHaveLength(4);
    expect(log.warn.mock.calls.filter((c) => c[0]?.accountId === 4004)).toHaveLength(1);
  });

  it('stores one outbound fact and webhook for an immediate send followed by the poller', async () => {
    await connected();
    const payload = {
      id: 5551235, text: '<p>hi</p>', createdAt: '2026-10-09T12:00:05+00:00', isFromQueue: false,
      fromUser: { id: 1001 }, toUser: { id: 1002 }, media: [], mediaCount: 0, price: 0, lockedText: false,
    };
    const sent = frame({ type: 'messages.sent', id: 'message.sent:1001:5551235', payload });
    fake.pushFrame(sent);
    fake.pushFrame({ ...sent, payload: { ...payload, toUser: { id: 1002, _view: 's' } } });
    fake.pushFrame(frame({ id: 'end:4004', account_id: 4004 }));
    await waitFor(async () => (await eventRows()).some((row) => row.dedup_key === 'end:4004'), 'poll processed');
    expect((await eventRows()).filter((row) => row.type === 'messages.sent')).toHaveLength(1);
    expect((await deliveries()).map((d) => [d.team_id, d.event_type, d.payload])).toEqual([[teams.a, 'messages.sent', payload]]);
    const facts = await pool.query('SELECT team_id, chat_id, direction FROM message_fact WHERE account_id=1001 AND message_id=5551235');
    expect(facts.rows).toEqual([{ team_id: teams.a, chat_id: '1002', direction: 'outbound' }]);
  });

  it("the same id twice: one row, one delivery; a null id is never deduplicated; the frame's amount_cents fills the ledger", async () => {
    await connected();
    // The payload's own amount fields are never read: only the frame's top-level amount_cents counts.
    const tip = frame({ id: 'tip.received:1001:1009', type: 'tips.received', amount_cents: 500, payload: { id: '1009', amountGross: 999 } });
    const post = frame({ id: null, type: 'posts.expired', ts: '2026-10-02T12:01:00.000Z', payload: { postId: 1007 } });
    fake.pushFrame(tip);
    fake.pushFrame(tip);
    fake.pushFrame(post);
    fake.pushFrame(post);
    await waitFor(() => seen.length === 3, 'three bus events');
    await waitFor(async () => (await deliveries()).length === 3, 'three deliveries');

    const rows = await eventRows();
    expect(rows.map((r) => [r.type, r.amount_cents, r.dedup_key])).toEqual([
      ['tips.received', 500, 'tip.received:1001:1009'],
      ['posts.expired', null, null],
      ['posts.expired', null, null],
    ]);
    expect(seen.map((e) => e.type)).toEqual(['tips.received', 'posts.expired', 'posts.expired']);
    // A subscribes to everything, B only to messages.received.
    expect((await deliveries()).map((d) => [d.team_id, d.event_type])).toEqual([
      [teams.a, 'posts.expired'],
      [teams.a, 'posts.expired'],
      [teams.a, 'tips.received'],
    ]);
  });

  it('chat_queue.updated as the mass poller sends it: one row and one delivery per new counts, only to the owner', async () => {
    await connected();
    const entry = (sentCount: number, viewedCount: number) => ({ id: 900, date: '2026-10-02T11:59:30+00:00', sentCount, viewedCount });
    const update = (sent: number, viewed: number) =>
      frame({ id: `chat_queue.updated:1001:900:${sent}:${viewed}`, type: 'chat_queue.updated', payload: entry(sent, viewed) });
    for (const f of [update(1293, 55), update(1293, 55), update(1293, 60)]) fake.pushFrame(f);
    await waitFor(() => seen.length === 2, 'two bus events');
    await waitFor(async () => (await deliveries()).length === 2, 'two deliveries');
    await sleep(100);
    expect((await eventRows()).map((r) => [r.type, r.dedup_key]).sort()).toEqual([
      ['chat_queue.updated', 'chat_queue.updated:1001:900:1293:55'],
      ['chat_queue.updated', 'chat_queue.updated:1001:900:1293:60'],
    ]);
    expect((await deliveries()).map((d) => [d.team_id, d.account_id, d.event_type, d.payload]).sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y)))).toEqual([
      [teams.a, 1001, 'chat_queue.updated', entry(1293, 55)],
      [teams.a, 1001, 'chat_queue.updated', entry(1293, 60)],
    ]);
  });

  it('parseFrame: a bad amount_cents keeps the frame with null and is counted; null or missing is not', () => {
    for (const [amount, counted] of [[2 ** 40, true], ['500', true], [1.5, true], [null, false], [undefined, false], [500, false]] as const) {
      const onBadAmount = vi.fn();
      const parsed = parseFrame(JSON.stringify(frame({ type: 'tips.received', amount_cents: amount })), onBadAmount);
      expect(parsed, String(amount)).toMatchObject({ type: 'tips.received' });
      expect((parsed as { amount_cents?: number | null }).amount_cents ?? null, String(amount)).toBe(amount === 500 ? 500 : null);
      expect(onBadAmount).toHaveBeenCalledTimes(counted ? 1 : 0);
    }
  });

  it('an amount outside int32 is stored as null', async () => {
    await connected();
    fake.pushFrame(frame({ id: 'tip.received:1001:1010', type: 'tips.received', amount_cents: 2 ** 40, payload: {} }));
    await waitFor(async () => (await deliveries()).length === 1, 'the tip delivery');
    expect((await eventRows()).map((r) => [r.type, r.amount_cents])).toEqual([['tips.received', null]]);
  });

  it('a failed ledger insert is retried in order before the next frame', async () => {
    const insert = vi.spyOn(db, 'transaction').mockImplementationOnce(() => {
      throw new Error('Failed query: insert … params: hi', { cause: new Error('connection refused') });
    });
    try {
      await connected();
      fake.pushFrame(frame({ id: 'first', payload: { n: 1 } }));
      fake.pushFrame(frame({ id: 'second', payload: { n: 2 } }));
      await waitFor(() => seen.length === 2, 'both events');
    } finally {
      insert.mockRestore();
    }
    expect(seen.map((e) => (e.data as { n: number }).n)).toEqual([1, 2]);
    expect((await pool.query('SELECT dedup_key FROM event ORDER BY seq')).rows.map((r) => r.dedup_key)).toEqual(['first', 'second']);
    expect(log.error).not.toHaveBeenCalled();
  });

  it('a frame whose insert keeps failing is surfaced as an ingest_failed gap (log and /healthz), then ingest goes on', async () => {
    const insert = vi.spyOn(db, 'transaction');
    for (let i = 0; i < 3; i++) {
      insert.mockImplementationOnce(() => {
        throw new Error('Failed query', { cause: new Error('connection refused') });
      });
    }
    try {
      await connected();
      fake.pushFrame(frame({ id: null, type: 'posts.expired', payload: { n: 1 }, seq: 1, epoch: 'e1' }));
      fake.pushFrame(frame({ id: null, type: 'posts.expired', payload: { n: 2 }, seq: 2, epoch: 'e1' }));
      await waitFor(() => seen.length === 1, 'the next event');
    } finally {
      insert.mockRestore();
    }
    expect(seen.map((e) => (e.data as { n: number }).n)).toEqual([2]);
    expect(log.error).toHaveBeenCalledOnce();
    expect(log.error.mock.calls[0]![0].err.message).toBe('connection refused');
    const gaps = log.warn.mock.calls.filter((c) => c[1] === 'upstream event gap: events may be missing').map((c) => c[0]);
    expect(gaps).toEqual([{ reason: 'ingest_failed', epoch: 'e1', after: 0, seq: 1 }]);
    const health = await app.inject({ method: 'GET', url: '/healthz' });
    expect(health.json()).toEqual({
      ok: true,
      upstreamEvents: { connected: true, gaps: 1, lastGap: { reason: 'ingest_failed', at: expect.any(String) } },
    });
    expect(health.body).not.toMatch(/1001|e1|posts/);
    fake.dropSockets();
    await waitFor(() => fake.ws.connections === 2 && fake.sockets.size === 1, 'the reconnect');
    expect(fake.requests.at(-1)!.url).toBe('/ws?sequenced=1&after=2&epoch=e1');
  });

  it('upstream.<name>: delivered and published with a fresh evt_ id, not stored', async () => {
    await connected();
    fake.pushFrame(frame({ id: 'upstream.chat_typing:1', type: 'upstream.chat_typing', payload: { raw: true } }));
    await waitFor(async () => (await deliveries()).length === 1, 'one delivery');

    expect(await eventRows()).toEqual([]);
    expect((await deliveries())[0]).toMatchObject({ team_id: teams.a, event_type: 'upstream.chat_typing', payload: { raw: true } });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.id).toMatch(/^evt_/);
    expect((await deliveries())[0]!.event_id).toBe(seen[0]!.id);
  });

  it('media_uploads.processing: stored, published and delivered like any catalogue event', async () => {
    await connected();
    const payload = { id: 'u-1', size: 31457280, content_type: 'video/mp4' };
    fake.pushFrame(frame({ id: 'media_uploads.processing:u-1', type: 'media_uploads.processing', payload }));
    await waitFor(async () => (await deliveries()).length === 1, 'one delivery');

    expect((await eventRows()).map((r) => r.type)).toEqual(['media_uploads.processing']);
    expect(seen).toMatchObject([{ type: 'media_uploads.processing', accountId: 1001, data: payload, teamId: teams.a }]);
    expect((await deliveries())[0]).toMatchObject({ team_id: teams.a, event_type: 'media_uploads.processing', payload });
  });

  it('a null payload reaches the bus and the deliveries as null, not {}', async () => {
    await connected();
    fake.pushFrame(frame({ payload: null }));
    await waitFor(async () => (await deliveries()).length === 1, 'one delivery');

    expect(seen.map((e) => e.data)).toEqual([null]);
    const { rows } = await pool.query('SELECT jsonb_typeof(payload) AS kind FROM webhook_delivery');
    expect(rows).toEqual([{ kind: 'null' }]);
  });

  it('drops malformed frames, unknown types and heartbeats; the socket stays up', async () => {
    await connected();
    fake.pushFrame('not json');
    fake.pushFrame({ type: 'messages.received', account_id: 1 }); // no ts
    fake.pushFrame(frame({ account_id: 'x' }));
    fake.pushFrame(frame({ ts: 'yesterday' }));
    fake.pushFrame(frame({ type: 'nope.thing' }));
    fake.pushFrame(frame({ type: 'webhook.test' }));
    fake.pushFrame(frame({ type: 'message.received' })); // a v4 name from a v1 upstream
    fake.pushFrame(frame({ id: undefined })); // id is required (null allowed)
    fake.pushFrame(frame({ payload: undefined })); // payload is required (null allowed)
    fake.pushFrame({ type: 'heartbeat', ts: '2026-10-02T12:00:30.000Z' });
    fake.pushFrame(frame());
    await waitFor(async () => (await deliveries()).length === 1, 'the valid frame');

    expect(seen.map((e) => e.type)).toEqual(['messages.received']);
    expect(await eventRows()).toHaveLength(1);
    expect(fake.ws.connections).toBe(1);
    expect(fake.sockets.size).toBe(1);

    // Drops are summarised (at most one warning a minute; the rest is flushed on stop), not logged per frame.
    await source!.stop();
    source = null;
    const reports = log.warn.mock.calls.filter((c) => c[1] === 'upstream event frames dropped');
    expect(reports.length).toBeLessThanOrEqual(2);
    const total = { malformed: 0, unknown_type: 0, queue_full: 0 };
    for (const [{ dropped }] of reports) for (const k of Object.keys(total) as (keyof typeof total)[]) total[k] += dropped[k];
    expect(total).toEqual({ malformed: 6, unknown_type: 3, queue_full: 0 });
  });

  it('dropSockets(): exactly one reconnect, never two sockets; a second start reuses the running source', async () => {
    await connected();
    expect(startEventSource(log, FAST)).toBe(source);
    fake.dropSockets();
    await waitFor(() => fake.ws.connections === 2 && fake.sockets.size === 1, 'the reconnect');
    await sleep(300); // several backoff periods
    expect(fake.ws.connections).toBe(2);
    expect(fake.ws.maxOpen).toBe(1);

    fake.pushFrame(frame());
    await waitFor(() => seen.length === 1, 'an event on the new socket');
  });

  it('stop() right after a drop does not reconnect', async () => {
    await connected();
    fake.dropSockets();
    await source!.stop();
    source = null;
    await sleep(200);
    expect(fake.ws.connections).toBe(1);
  });

  it('a refused handshake is retried with growing backoff and a hint', async () => {
    env.UPSTREAM_TOKEN = 'wrong-token-0123';
    source = startEventSource(log, { ...FAST, backoffMinMs: 20, backoffMaxMs: 1000 });
    const attempts = () => fake.requests.filter((r) => r.url.split('?')[0] === '/ws').length;
    const before = attempts();
    await sleep(600);
    expect(fake.ws.connections).toBe(0);
    expect(attempts() - before).toBeGreaterThanOrEqual(2);
    expect(attempts() - before).toBeLessThanOrEqual(6);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('refused or unreachable: check UPSTREAM_WS_URL / UPSTREAM_TOKEN'));
  });

  it('reconnects after the stale window when the upstream goes silent; heartbeats keep it open', async () => {
    await connected({ ...FAST, staleMs: 250 });
    const started = Date.now();
    for (let i = 0; i < 5; i++) {
      await sleep(100);
      fake.pushFrame({ type: 'heartbeat', ts: new Date().toISOString() });
    }
    expect(fake.ws.connections).toBe(1);

    await waitFor(() => fake.ws.connections === 2, 'the stale reconnect');
    expect(Date.now() - started).toBeGreaterThanOrEqual(500 + 250);
    await waitFor(() => fake.sockets.size === 1, 'one open socket');
    expect(fake.ws.maxOpen).toBe(1);
  });

  it('a stale socket whose upstream never answers the close is torn down, not left open', async () => {
    fake.state.ignoreClose = true;
    await connected({ ...FAST, staleMs: 250 });
    fake.state.ignoreClose = false;
    await waitFor(() => fake.ws.connections === 2, 'the stale reconnect');
    await waitFor(() => fake.sockets.size === 1, 'the unanswered socket to be closed', 2000);
  });

  it('opens no socket when UPSTREAM_WS_URL is unset', async () => {
    env.UPSTREAM_WS_URL = undefined;
    source = startEventSource(log, FAST);
    await sleep(100);
    expect(fake.ws.connections).toBe(0);
  });
});

describe('upstream resume (sequenced frames)', () => {
  const wsUrls = () => fake.requests.filter((r) => r.url.split('?')[0] === '/ws').map((r) => r.url);
  const seq = (n: number, over: Record<string, unknown> = {}) =>
    frame({ id: null, type: 'posts.expired', payload: { postId: n }, seq: n, epoch: 'e1', ...over });
  const gapWarnings = () => log.warn.mock.calls.filter((c) => c[1] === 'upstream event gap: events may be missing');
  let before = 0;
  beforeEach(() => {
    before = wsUrls().length;
  });
  const urlsSince = () => wsUrls().slice(before);

  it('asks for sequenced frames, reconnects after the last accepted frame and skips replayed ones', async () => {
    await connected();
    fake.pushFrame(seq(1));
    fake.pushFrame(seq(2));
    await waitFor(() => seen.length === 2, 'two events');
    fake.dropSockets();
    await waitFor(() => fake.ws.connections === 2 && fake.sockets.size === 1, 'the reconnect');
    expect(urlsSince()).toEqual(['/ws?sequenced=1', '/ws?sequenced=1&after=2&epoch=e1']);

    fake.pushFrame(seq(2)); // a replayed frame the source already took
    fake.pushFrame(seq(3));
    await waitFor(() => seen.length === 3, 'the missed event');
    await sleep(100);
    expect(seen.map((e) => (e.data as { postId: number }).postId)).toEqual([1, 2, 3]);
    expect((await eventRows()).map((r) => r.dedup_key)).toEqual(['upstream:e1:1', 'upstream:e1:2', 'upstream:e1:3']);
    expect(gapWarnings()).toEqual([]);
  });

  it('a null-id frame seen again by a fresh source is stored once (stable source identity)', async () => {
    await connected();
    fake.pushFrame(seq(5));
    await waitFor(() => seen.length === 1, 'the event');
    await source!.stop();
    source = null;
    await waitFor(() => fake.sockets.size === 0, 'the close');
    await connected();
    fake.pushFrame(seq(5));
    fake.pushFrame(seq(6));
    await waitFor(() => seen.length === 2, 'the next event');
    await sleep(100);
    expect((await eventRows()).map((r) => r.dedup_key)).toEqual(['upstream:e1:5', 'upstream:e1:6']);
    // An unsequenced null-id frame (an older upstream) is still never deduplicated.
    fake.pushFrame(frame({ id: null, type: 'posts.expired', payload: {} }));
    fake.pushFrame(frame({ id: null, type: 'posts.expired', payload: {} }));
    await waitFor(() => seen.length === 4, 'both unsequenced events');
  });

  it('an overflow gap is logged and moves the cursor to its seq; a restart gap switches epoch', async () => {
    await connected();
    fake.pushFrame(seq(1));
    fake.pushFrame({ type: 'gap', reason: 'overflow', epoch: 'e1', after: 1, seq: 7 });
    fake.pushFrame(seq(8));
    await waitFor(() => seen.length === 2, 'the events around the gap');
    expect(gapWarnings().map((c) => c[0])).toEqual([{ reason: 'overflow', epoch: 'e1', after: 1, seq: 7 }]);

    fake.pushFrame({ type: 'gap', reason: 'restart', epoch: 'e2', after: 8, seq: 0 });
    fake.pushFrame(seq(1, { epoch: 'e2' }));
    await waitFor(() => seen.length === 3, 'the event after the restart');
    await sleep(50); // published before its write settles the resume cursor
    fake.dropSockets();
    await waitFor(() => fake.ws.connections === 2 && fake.sockets.size === 1, 'the reconnect');
    expect(urlsSince().at(-1)).toBe('/ws?sequenced=1&after=1&epoch=e2');
    expect(gapWarnings()).toHaveLength(2);
    expect((await eventRows()).map((r) => r.dedup_key).sort()).toEqual(['upstream:e1:1', 'upstream:e1:8', 'upstream:e2:1']);
  });

  it('a jump in seq or epoch without a gap frame is logged as a gap, a dropped frame in between is not', async () => {
    await connected();
    fake.pushFrame(seq(1));
    fake.pushFrame(seq(3));
    fake.pushFrame(seq(4, { type: 'nope.thing' }));
    fake.pushFrame(seq(5));
    fake.pushFrame(seq(1, { epoch: 'e9' }));
    await waitFor(() => seen.length === 4, 'four events');
    expect(gapWarnings().map((c) => c[0])).toEqual([
      { reason: 'hole', epoch: 'e1', after: 1, seq: 2 },
      { reason: 'restart', epoch: 'e9', after: 5, seq: 0 },
    ]);
  });

  it('reports an unknown cursor and resumes from the reset position', async () => {
    await connected();
    fake.pushFrame(seq(5));
    await waitFor(() => seen.length === 1, 'first event');
    fake.pushFrame({ type: 'gap', reason: 'unknown_cursor', epoch: 'e1', after: 5, seq: 0 });
    for (let n = 1; n <= 6; n++) fake.pushFrame(seq(n));
    await waitFor(async () => (await eventRows()).some((r) => r.dedup_key === 'upstream:e1:6'), 'last event');
    expect(gapWarnings().map((c) => c[0].reason)).toEqual(['unknown_cursor']);
    expect(await eventRows()).toHaveLength(6);
  });

  it('one dropped frame cannot hide a larger hole', async () => {
    await connected();
    fake.pushFrame(seq(1));
    fake.pushFrame(seq(2, { type: 'nope.thing' }));
    fake.pushFrame(seq(10));
    await waitFor(() => seen.length === 2, 'both valid events');
    expect(gapWarnings().map((c) => c[0].reason)).toEqual(['hole']);
  });

  it('a full ingest queue waits for the queue to drain, then resumes after the stored frames instead of dropping', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const real = db.transaction.bind(db);
    const hold = vi.spyOn(db, 'transaction').mockImplementationOnce((async (...args: Parameters<typeof db.transaction>) => {
      await gate;
      return real(...args);
    }) as typeof db.transaction);
    try {
      await connected();
      for (let n = 1; n <= 1005; n++) fake.pushFrame(seq(n, { account_id: 4004 }));
      await waitFor(() => fake.sockets.size === 0, 'the backpressure close');
      await sleep(300); // many backoffs: no reconnect (and no replay) while the queue is still full
      expect(fake.ws.connections).toBe(1);
    } finally {
      release();
      hold.mockRestore();
    }
    await waitFor(() => fake.ws.connections === 2 && fake.sockets.size === 1, 'the reconnect once drained', 60000);
    // One frame in flight plus 1000 waiting were taken and stored; the next one found the queue full.
    expect(urlsSince().at(-1)).toBe('/ws?sequenced=1&after=1001&epoch=e1');
    const count = async () => (await pool.query('SELECT count(*)::int AS n FROM event')).rows[0].n;
    expect(await count()).toBe(1001);
    for (let n = 1002; n <= 1005; n++) fake.pushFrame(seq(n, { account_id: 4004 }));
    await waitFor(async () => (await count()) >= 1005, 'replayed tail', 10000);
    await source!.stop();
    source = null;
    const keys = (await eventRows()).map((r) => r.dedup_key);
    expect(keys).toHaveLength(1005);
    expect(new Set(keys)).toEqual(new Set(Array.from({ length: 1005 }, (_, i) => `upstream:e1:${i + 1}`)));
    const dropped = log.warn.mock.calls.filter((c) => c[1] === 'upstream event frames dropped');
    expect(dropped.every(([d]) => d.dropped.queue_full === 0)).toBe(true);
    expect(gapWarnings()).toEqual([]);
  }, 80000);

  it('a socket that drops before its cursor frame is reported as a gap at the next cursor', async () => {
    await connected();
    fake.dropSockets();
    await waitFor(() => fake.ws.connections === 2 && fake.sockets.size === 1, 'the reconnect');
    expect(urlsSince()).toEqual(['/ws?sequenced=1', '/ws?sequenced=1']);
    fake.pushFrame({ type: 'cursor', epoch: 'e1', seq: 7 });
    fake.pushFrame(seq(8));
    await waitFor(() => seen.length === 1, 'the next event');
    expect(gapWarnings().map((c) => c[0])).toEqual([{ reason: 'no_cursor', epoch: 'e1', seq: 7 }]);
  });

  it('a dropped frame replayed after a reconnect counts once, so it cannot hide a hole', async () => {
    await connected();
    fake.pushFrame(seq(1));
    fake.pushFrame(seq(2, { type: 'nope.thing' }));
    await waitFor(() => seen.length === 1, 'the first event');
    await sleep(50);
    fake.dropSockets();
    await waitFor(() => fake.ws.connections === 2 && fake.sockets.size === 1, 'the reconnect');
    expect(urlsSince().at(-1)).toBe('/ws?sequenced=1&after=1&epoch=e1');
    fake.pushFrame(seq(2, { type: 'nope.thing' })); // replayed: already skipped once
    fake.pushFrame(seq(4));
    await waitFor(() => seen.length === 2, 'the event after the hole');
    expect(gapWarnings().map((c) => c[0])).toEqual([{ reason: 'hole', epoch: 'e1', after: 1, seq: 3 }]);
  });

  it('malformed frames without positions cannot explain missing sequence numbers', async () => {
    await connected();
    fake.pushFrame(seq(1));
    fake.pushFrame('not json');
    fake.pushFrame('not json');
    fake.pushFrame(seq(4));
    await waitFor(() => seen.length === 2, 'the event after the hole');
    expect(gapWarnings().map((c) => c[0])).toEqual([{ reason: 'hole', epoch: 'e1', after: 1, seq: 3 }]);
  });

  it('tracks a long contiguous run of rejected positions without hiding a later hole', async () => {
    await connected();
    fake.pushFrame(seq(1));
    for (let n = 2; n <= 2001; n++) fake.pushFrame(seq(n, { type: 'nope.thing' }));
    fake.pushFrame(seq(2002));
    fake.pushFrame(seq(2004, { type: 'nope.thing' }));
    fake.pushFrame(seq(2005));
    await waitFor(() => seen.length === 3, 'events around the hole');
    expect(gapWarnings().map((c) => c[0])).toEqual([{ reason: 'hole', epoch: 'e1', after: 2002, seq: 2004 }]);
  });

  it('a drop before the first event resumes from the cursor frame', async () => {
    await connected();
    fake.pushFrame({ type: 'cursor', epoch: 'e1', seq: 7 });
    await sleep(50);
    fake.dropSockets();
    await waitFor(() => fake.ws.connections === 2 && fake.sockets.size === 1, 'the reconnect');
    expect(urlsSince()).toEqual(['/ws?sequenced=1', '/ws?sequenced=1&after=7&epoch=e1']);
    fake.pushFrame(seq(8));
    await waitFor(() => seen.length === 1, 'the missed event');
    expect(gapWarnings()).toEqual([]);
  });

  it('the resume cursor never passes a write in flight; replayed frames and gaps already taken are skipped', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const real = db.transaction.bind(db);
    const hold = vi.spyOn(db, 'transaction').mockImplementationOnce((async (...args: Parameters<typeof db.transaction>) => {
      await gate;
      return real(...args);
    }) as typeof db.transaction);
    try {
      await connected();
      fake.pushFrame({ type: 'cursor', epoch: 'e1', seq: 0 });
      fake.pushFrame(seq(1));
      fake.pushFrame({ type: 'gap', reason: 'overflow', epoch: 'e1', after: 1, seq: 4 });
      fake.pushFrame(seq(5));
      await sleep(50);
      fake.dropSockets();
      await waitFor(() => fake.ws.connections === 2 && fake.sockets.size === 1, 'the reconnect');
      expect(urlsSince().at(-1)).toBe('/ws?sequenced=1&after=0&epoch=e1');
      // What the upstream replays from that cursor: all of it already taken.
      fake.pushFrame({ type: 'gap', reason: 'overflow', epoch: 'e1', after: 0, seq: 4 });
      fake.pushFrame(seq(5));
      fake.pushFrame(seq(6));
    } finally {
      release();
      hold.mockRestore();
    }
    await waitFor(() => seen.length === 3, 'three events');
    await sleep(50);
    expect((await pool.query('SELECT dedup_key FROM event ORDER BY seq')).rows.map((r) => r.dedup_key)).toEqual([
      'upstream:e1:1',
      'upstream:e1:5',
      'upstream:e1:6',
    ]);
    expect(gapWarnings().map((c) => c[0].seq)).toEqual([4]);
    fake.dropSockets();
    await waitFor(() => fake.ws.connections === 3 && fake.sockets.size === 1, 'the next reconnect');
    expect(urlsSince().at(-1)).toBe('/ws?sequenced=1&after=6&epoch=e1');
  });

  it('/healthz reports the source and its gaps only while one runs here', async () => {
    expect((await app.inject({ method: 'GET', url: '/healthz' })).json()).toEqual({ ok: true });
    await connected();
    await waitFor(async () => (await app.inject({ method: 'GET', url: '/healthz' })).json().upstreamEvents?.connected === true, 'connected');
    fake.pushFrame({ type: 'gap', reason: 'overflow', epoch: 'e1', after: 1, seq: 7 });
    await waitFor(async () => (await app.inject({ method: 'GET', url: '/healthz' })).json().upstreamEvents.gaps === 1, 'the gap');
    const body = (await app.inject({ method: 'GET', url: '/healthz' })).json();
    expect(body).toEqual({ ok: true, upstreamEvents: { connected: true, gaps: 1, lastGap: { reason: 'overflow', at: expect.any(String) } } });
    await source!.stop();
    source = null;
    expect((await app.inject({ method: 'GET', url: '/healthz' })).json()).toEqual({ ok: true });
  });
});
