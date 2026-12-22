import type { FastifyBaseLogger } from 'fastify';
import { get, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { pool } from '../src/db/index.js';
import { env } from '../src/env.js';
import { publish } from '../src/lib/event-bus.js';
import { envelope } from '../src/lib/signature.js';
import { WebSocket as WsClient } from 'ws';
import { ingestFrame, parseFrame, type EventFrame } from '../src/modules/events/ingest.js';
import { replayEvents } from '../src/modules/events/replay.js';
import { createKey, linkTeam, ownAccounts, resetDb, signUp } from './helpers.js';

/** Runs between a replay page's query and its delivery (null = none), so a test can act mid-replay. */
const hooks = vi.hoisted(() => ({ afterPage: null as null | ((call: number) => Promise<void>), calls: 0 }));
vi.mock('../src/modules/events/replay.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/modules/events/replay.js')>();
  return {
    ...real,
    replayEvents: async (...args: Parameters<typeof real.replayEvents>) => {
      const page = await real.replayEvents(...args);
      const call = ++hooks.calls;
      await hooks.afterPage?.(call);
      return page;
    },
  };
});

const app = await buildApp({ logger: false });
const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } as unknown as FastifyBaseLogger;
const saved = { RUN_JOBS: env.RUN_JOBS, UPSTREAM_WS_URL: env.UPSTREAM_WS_URL };
/** A owns 1001 and 1002, B owns 2002. */
const keys = { a: '', a1001: '', b: '' };
const owners = { a: { teamId: '', cookie: '' }, b: { teamId: '', cookie: '' } };
let port: number;
let n = 0;

beforeAll(async () => {
  await resetDb();
  for (const name of ['a', 'b'] as const) {
    const user = await signUp(app, `resume-${name}@example.test`);
    owners[name] = { teamId: user.teamId, cookie: user.cookie };
    await linkTeam(user.teamId);
    await (name === 'a' ? ownAccounts(user.teamId, 1001, 1002) : ownAccounts(user.teamId, 2002));
    keys[name] = (await createKey(app, user.cookie)).secret;
  }
  keys.a1001 = (await createKey(app, owners.a.cookie, { allowedAccountIds: [1001] })).secret;
  await app.listen({ port: 0, host: '127.0.0.1' });
  port = (app.server.address() as AddressInfo).port;
  env.RUN_JOBS = true;
  env.UPSTREAM_WS_URL = 'ws://127.0.0.1:9/ws';
});
beforeEach(async () => {
  await pool.query('TRUNCATE event');
  hooks.afterPage = null;
  hooks.calls = 0;
});
afterAll(async () => {
  Object.assign(env, saved);
  await app.close();
  await pool.end();
});

async function until(check: () => boolean, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Ingests one event of `accountId` (published on the bus like the upstream's); returns its `seq`. */
async function ingest(accountId = 1001, over: Partial<EventFrame> = {}): Promise<number> {
  const ref = `r${++n}`;
  await ingestFrame(
    { id: ref, type: 'messages.received', account_id: accountId, ts: new Date().toISOString(), payload: { ref }, amount_cents: null, ...over },
    log,
  );
  return seqOf(ref);
}
const seqOf = async (ref: string) =>
  Number((await pool.query(`SELECT seq FROM event WHERE dedup_key = $1`, [ref])).rows[0].seq);
/** Moves `accountId` to `teamId` (the reassignment a claim makes). */
const move = (accountId: number, teamId: string) => pool.query('UPDATE account_workspace SET team_id = $1 WHERE account_id = $2', [teamId, accountId]);
/** Ingests a raw upstream frame whose payload holds an integer above 2^53; returns its `seq`. */
async function ingestBig(): Promise<number> {
  const ref = `r${++n}`;
  const raw = `{"id":"${ref}","type":"messages.received","account_id":1001,"ts":"${new Date().toISOString()}","payload":{"ref":"${ref}","big":12345678901234567891,"cents":1.10}}`;
  await ingestFrame(parseFrame(raw) as EventFrame, log);
  return seqOf(ref);
}
const BIG = '"big":12345678901234567891,"cents":1.10';
const expire = (...seqs: number[]) =>
  pool.query(`UPDATE event SET ingested_at = ingested_at - interval '8 days' WHERE seq = ANY($1::bigint[])`, [seqs]);

type WsFrame = { type?: string; seq?: number; after?: number; next?: number; event?: string; account_id?: string; payload?: { ref?: string } };

async function connect(secret: string, query = '') {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/ws${query}`, ['bearer', `bearer.${secret}`]);
  const frames: WsFrame[] = [];
  const raw: string[] = [];
  ws.addEventListener('message', (m) => {
    raw.push(String(m.data));
    frames.push(JSON.parse(String(m.data)) as WsFrame);
  });
  const closed = new Promise<CloseEvent>((resolve) => ws.addEventListener('close', resolve));
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve);
    ws.addEventListener('error', () => reject(new Error('socket refused')));
  });
  return { ws, frames, raw, closed, seqs: () => frames.filter((f) => f.event).map((f) => f.seq) };
}

describe('GET /v1/ws?lastEventId', () => {
  it('replays retained events after the cursor, then streams live, in seq order with seq on every frame', async () => {
    const s1 = await ingest();
    const s2 = await ingest();
    const s3 = await ingest(1002);
    const c = await connect(keys.a, `?lastEventId=${s1}`);
    await until(() => c.seqs().length === 2);
    const s4 = await ingest();
    await until(() => c.seqs().length === 3);
    expect(c.frames[0]).toEqual({ type: 'ready', accountIds: null });
    expect(c.seqs()).toEqual([s2, s3, s4]);
    expect(c.frames.some((f) => f.type === 'gap')).toBe(false);
    const replayed = JSON.parse(c.raw[1]!);
    expect(Object.keys(replayed)).toEqual(['seq', 'id', 'ts', 'event', 'account_id', 'payload']);
    expect(Object.keys(JSON.parse(c.raw[3]!))).toEqual(['seq', 'id', 'ts', 'event', 'account_id', 'payload']);
    expect(replayed).toMatchObject({ seq: s2, event: 'messages.received', account_id: '1001' });
    c.ws.close();
  });

  it('neither duplicates nor drops events committed while the replay runs', async () => {
    const start = await ingest();
    for (let i = 0; i < 30; i++) await ingest(1001 + (i % 2));
    const c = await connect(keys.a, `?lastEventId=${start}`);
    const live: number[] = [];
    for (let i = 0; i < 30; i++) live.push(await ingest(1001 + (i % 2)));
    const all = (await pool.query('SELECT seq FROM event WHERE seq > $1 ORDER BY seq', [start])).rows.map((r) => Number(r.seq));
    expect(all).toHaveLength(60);
    await until(() => c.seqs().length >= 60);
    await sleep(50);
    expect(c.seqs()).toEqual(all);
    c.ws.close();
  });

  it('sends a gap frame first when the cursor is past retention, then the retained events', async () => {
    const s1 = await ingest();
    const s2 = await ingest();
    const s3 = await ingest();
    await expire(s1, s2);
    const c = await connect(keys.a, `?lastEventId=${s1}`);
    await until(() => c.seqs().length === 1);
    expect(c.frames[1]).toEqual({ type: 'gap', after: s1, next: s3 - 1 });
    expect(c.seqs()).toEqual([s3]);
    c.ws.close();
  });

  it.each([0, 1000])('keeps the gap cursor below live events committed after the ceiling (offset %i)', async (offset) => {
    const through = await ingest();
    const queued = await ingest();
    const scope = { teamId: owners.a.teamId, readable: null, listed: null };
    const page = await replayEvents(scope, queued + offset, 100, through);
    expect(page).toEqual({ events: [], gap: true, next: through });
    const resumed = await replayEvents(scope, page.next, 100);
    expect(resumed.events.map((event) => event.seq)).toEqual([queued]);
  });

  it('sends a gap when the cursor is past the newest event, and continues live from there', async () => {
    const s1 = await ingest();
    const c = await connect(keys.a, `?lastEventId=${s1 + 1000}`);
    await until(() => c.frames.length === 2);
    expect(c.frames[1]).toEqual({ type: 'gap', after: s1 + 1000, next: s1 });
    const s2 = await ingest();
    await until(() => c.seqs().length === 1);
    expect(c.seqs()).toEqual([s2]);
    c.ws.close();
  });

  it("applies the key's allowlist, the accountId filter and the workspace to the replay", async () => {
    const s0 = await ingest();
    const a1 = await ingest(1001);
    await ingest(1002);
    await ingest(2002);
    const a2 = await ingest(1001);
    const narrow = await connect(keys.a1001, `?lastEventId=${s0}`);
    const filtered = await connect(keys.a, `?accountId=1001&lastEventId=${s0}`);
    const other = await connect(keys.b, '?lastEventId=0');
    await until(() => narrow.seqs().length === 2 && filtered.seqs().length === 2 && other.seqs().length === 1);
    await sleep(50);
    expect(narrow.seqs()).toEqual([a1, a2]);
    expect(filtered.seqs()).toEqual([a1, a2]);
    expect(other.frames.filter((f) => f.event).map((f) => f.account_id)).toEqual(['2002']);
    for (const c of [narrow, filtered, other]) c.ws.close();
  });

  it('replays nothing for an account that moved to another workspace (fails closed)', async () => {
    await ownAccounts(owners.a.teamId, 3003);
    const s0 = await ingest();
    await ingest(3003);
    await pool.query('UPDATE account_workspace SET team_id = $1 WHERE account_id = 3003', [owners.b.teamId]);
    const s2 = await ingest(1001);
    const a = await connect(keys.a, `?lastEventId=${s0}`);
    const b = await connect(keys.b, `?lastEventId=${s0}`);
    await until(() => a.seqs().length === 1);
    await sleep(100);
    expect(a.seqs()).toEqual([s2]);
    expect(b.seqs()).toEqual([]);
    a.ws.close();
    b.ws.close();
    await pool.query('DELETE FROM account_workspace WHERE account_id = 3003');
  });

  it('keeps the old frames and no replay without lastEventId', async () => {
    await ingest();
    const c = await connect(keys.a);
    await until(() => c.frames.length === 1);
    const e = { id: 'evt_plain', type: 'messages.received', accountId: 1001, ts: new Date().toISOString(), data: { ref: 'plain' }, teamId: owners.a.teamId };
    publish(e);
    await until(() => c.frames.length === 2);
    expect(c.raw[1]).toBe(envelope(e));
    c.ws.close();
  });

  it('a gap frame\'s next never skips the events after it', async () => {
    const s1 = await ingest();
    const s2 = await ingest();
    const s3 = await ingest();
    await expire(s1);
    const c = await connect(keys.a, `?lastEventId=${s1}`);
    await until(() => c.seqs().length === 2);
    const gap = c.frames.find((f) => f.type === 'gap')!;
    expect(gap).toEqual({ type: 'gap', after: s1, next: s2 - 1 });
    c.ws.close();
    const again = await connect(keys.a, `?lastEventId=${gap.next}`);
    await until(() => again.seqs().length === 2);
    expect(again.seqs()).toEqual([s2, s3]);
    again.ws.close();
  });

  it('hands off to live at the ceiling pinned at connect, while events keep arriving', async () => {
    const start = await ingest();
    const e1 = await ingest();
    const arrived: number[] = [];
    hooks.afterPage = async (call) => {
      if (call <= 20) arrived.push(await ingest());
    };
    const c = await connect(keys.a, `?lastEventId=${start}`);
    await until(() => c.seqs().length >= 2);
    hooks.afterPage = null;
    await until(() => c.seqs().length >= 1 + arrived.length);
    await sleep(100);
    expect(hooks.calls).toBeLessThanOrEqual(2);
    expect(c.seqs()).toEqual([e1, ...arrived]);
    c.ws.close();
  });

  it('drops the late live copy of an event the replay already sent, and keeps later live events', async () => {
    const start = await ingest();
    const s1 = await ingest();
    const c = await connect(keys.a, `?lastEventId=${start}`);
    await until(() => c.seqs().length === 1);
    const live = await ingest();
    await until(() => c.seqs().length === 2);
    await sleep(50);
    publish({ id: 'evt_late', type: 'messages.received', accountId: 1001, ts: new Date().toISOString(), data: {}, teamId: owners.a.teamId, seq: s1 });
    const s2 = await ingest();
    await until(() => c.seqs().length >= 3);
    await sleep(50);
    expect(c.seqs()).toEqual([s1, live, s2]);
    c.ws.close();
  });

  it("stops replaying and releasing held events of an account the key's allowlist drops mid-replay", async () => {
    const created = await createKey(app, owners.a.cookie);
    const start = await ingest();
    const r1 = await ingest(1001);
    await ingest(1002);
    const held: number[] = [];
    hooks.afterPage = async (call) => {
      if (call !== 1) return;
      await ingest(1002);
      held.push(await ingest(1001));
      await pool.query('UPDATE api_key SET allowed_account_ids = $1 WHERE id = $2', [[1001], created.key.id]);
    };
    const c = await connect(created.secret, `?lastEventId=${start}`);
    await until(() => c.seqs().length >= 2);
    await ingest(1002);
    const s = await ingest(1001);
    await until(() => c.seqs().includes(s));
    await sleep(50);
    expect(c.seqs()).toEqual([r1, ...held, s]);
    c.ws.close();
  });

  it('re-reads ownership before releasing fetched and held frames of an account moved mid-replay', async () => {
    await ownAccounts(owners.a.teamId, 3003);
    try {
      const start = await ingest();
      const r1 = await ingest(1001);
      await ingest(3003);
      const held: number[] = [];
      hooks.afterPage = async (call) => {
        if (call !== 1) return;
        await ingest(3003);
        held.push(await ingest(1001));
        await move(3003, owners.b.teamId);
      };
      const c = await connect(keys.a, `?lastEventId=${start}`);
      await until(() => c.seqs().length >= 2);
      const s = await ingest(1001);
      await until(() => c.seqs().includes(s));
      await sleep(50);
      expect(c.seqs()).toEqual([r1, ...held, s]);
      c.ws.close();
    } finally {
      await pool.query('DELETE FROM account_workspace WHERE account_id = 3003');
    }
  });

  it('re-reads ownership after a paced wait before releasing the rest of the page', async () => {
    await ownAccounts(owners.a.teamId, 3003);
    try {
      const start = await ingest();
      const blob = 'x'.repeat(1_000_000);
      for (let i = 0; i < 8; i++) await ingest(1001, { payload: { blob } });
      const moved = await ingest(3003);
      const ws = new WsClient(`ws://127.0.0.1:${port}/v1/ws?lastEventId=${start}`, ['bearer', `bearer.${keys.a}`]);
      const seqs: number[] = [];
      ws.on('message', (m) => {
        const f = JSON.parse(String(m)) as WsFrame;
        if (f.seq !== undefined) seqs.push(f.seq);
      });
      await new Promise((r) => ws.once('open', r));
      ws.pause();
      await sleep(300);
      await move(3003, owners.b.teamId);
      ws.resume();
      const s = await ingest(1001);
      await until(() => seqs.includes(s), 5000);
      expect(seqs).not.toContain(moved);
      expect(seqs).toHaveLength(9);
      ws.close();
    } finally {
      await pool.query('DELETE FROM account_workspace WHERE account_id = 3003');
    }
  });

  it('crosses replay pages while live events arrive, in seq order without duplicates', async () => {
    const start = await ingest();
    for (let i = 0; i < 250; i++) await ingest(1001 + (i % 2));
    hooks.afterPage = async (call) => {
      if (call <= 3) for (let i = 0; i < 3; i++) await ingest(1001 + (i % 2));
    };
    const c = await connect(keys.a, `?lastEventId=${start}`);
    await until(() => c.seqs().length >= 259, 8000);
    const s = await ingest();
    await until(() => c.seqs().includes(s));
    await sleep(50);
    const all = (await pool.query('SELECT seq FROM event WHERE seq > $1 ORDER BY seq', [start])).rows.map((r) => Number(r.seq));
    expect(all).toHaveLength(260);
    expect(hooks.calls).toBeGreaterThanOrEqual(3);
    expect(c.seqs()).toEqual(all);
    c.ws.close();
  });

  it('preserves numeric literals on an unsequenced raw event for resumed sockets only', async () => {
    const resumed = await connect(keys.a, '?lastEventId=0');
    const plain = await connect(keys.a);
    try {
      await until(() => resumed.frames.length === 1 && plain.frames.length === 1);
      const raw = `{"id":null,"type":"upstream.example","account_id":1001,"ts":"${new Date().toISOString()}","payload":{${BIG}}}`;
      await ingestFrame(parseFrame(raw) as EventFrame, log);
      await until(() => resumed.frames.length === 2 && plain.frames.length === 2);
      expect(resumed.raw[1]).toBe(`{"event":"upstream.example","account_id":"1001","payload":{${BIG}}}`);
      expect(plain.raw[1]).toBe(envelope({ type: 'upstream.example', accountId: 1001, data: JSON.parse(raw).payload }));
    } finally {
      resumed.ws.close();
      plain.ws.close();
    }
  });

  it('sends the exact numeric literals of a payload live and on replay, and the same frame both ways', async () => {
    const start = await ingest();
    const live = await connect(keys.a, `?lastEventId=${start}`);
    await until(() => live.frames.length === 1);
    await sleep(50);
    const seq = await ingestBig();
    await until(() => live.seqs().includes(seq));
    const replayed = await connect(keys.a, `?lastEventId=${start}`);
    await until(() => replayed.seqs().includes(seq));
    const frameOf = (c: { raw: string[] }) => c.raw.find((r) => r.startsWith(`{"seq":${seq},`))!;
    expect(frameOf(live)).toContain(BIG);
    expect(frameOf(replayed)).toBe(frameOf(live));
    live.ws.close();
    replayed.ws.close();
  });

  it('refuses a malformed lastEventId with 400', async () => {
    await expect(connect(keys.a, '?lastEventId=-1')).rejects.toThrow('socket refused');
    await expect(connect(keys.a, '?lastEventId=x')).rejects.toThrow('socket refused');
  });
});

type Sse = { text: string; close: () => void; ended: Promise<void>; res: IncomingMessage };
function openSse(cookie: string, lastEventId?: string, at = port): Promise<Sse> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { cookie };
    if (lastEventId !== undefined) headers['last-event-id'] = lastEventId;
    const req = get(`http://127.0.0.1:${at}/api/webhooks/stream`, { headers }, (res) => {
      const ended = new Promise<void>((r) => res.on('close', () => r()));
      const s: Sse = { text: '', close: () => req.destroy(), ended, res };
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        s.text += chunk;
        if (s.text.startsWith(': ready')) resolve(s);
      });
      res.on('end', () => reject(new Error(`stream ended: ${res.statusCode} ${s.text}`)));
      ended.then(() => reject(new Error(`stream closed: ${res.statusCode} ${s.text}`)));
    });
    req.on('error', reject);
  });
}
/** Each SSE frame as { id, event, data }. */
const sseFrames = (text: string) =>
  text
    .split('\n\n')
    .slice(0, -1)
    .filter((f) => f.includes('event: '))
    .map((f) => {
      const lines = Object.fromEntries(f.split('\n').map((l) => [l.slice(0, l.indexOf(': ')), l.slice(l.indexOf(': ') + 2)]));
      return { id: lines.id as string | undefined, event: lines.event as string, data: JSON.parse(lines.data as string) };
    });

describe('GET /api/webhooks/stream with Last-Event-ID', () => {
  it('sets id to seq on event frames, replays after Last-Event-ID, then streams live without duplicates', async () => {
    const s1 = await ingest();
    const s2 = await ingest(1002);
    const s3 = await ingest(2002);
    const plain = await openSse(owners.a.cookie);
    const resumed = await openSse(owners.a.cookie, String(s1));
    await until(() => sseFrames(resumed.text).length === 1);
    const s4 = await ingest();
    await until(() => sseFrames(resumed.text).length === 2 && sseFrames(plain.text).length === 1);
    await sleep(50);
    expect(sseFrames(resumed.text).map((f) => [f.id, f.event, f.data.accountId])).toEqual([
      [String(s2), 'event', 1002],
      [String(s4), 'event', 1001],
    ]);
    expect(sseFrames(resumed.text)[0]!.data).toEqual({ id: expect.stringMatching(/^evt_/), type: 'messages.received', accountId: 1002, ts: expect.any(String), data: { ref: expect.any(String) } });
    expect(sseFrames(plain.text).map((f) => f.id)).toEqual([String(s4)]);
    expect(s3).toBeGreaterThan(s2);
    plain.close();
    resumed.close();
  });

  it('sends a gap frame first when Last-Event-ID is past retention', async () => {
    const s1 = await ingest();
    const s2 = await ingest();
    await expire(s1);
    const s = await openSse(owners.a.cookie, String(s1));
    await until(() => sseFrames(s.text).length === 2);
    expect(sseFrames(s.text)).toEqual([
      { id: String(s1), event: 'gap', data: { after: s1, next: s1 } },
      expect.objectContaining({ id: String(s2), event: 'event' }),
    ]);
    s.close();
  });
  it("a gap frame's id never skips the events after it", async () => {
    const s1 = await ingest();
    const s2 = await ingest();
    const s3 = await ingest();
    await expire(s1);
    const s = await openSse(owners.a.cookie, String(s1));
    await until(() => sseFrames(s.text).length === 3);
    const gap = sseFrames(s.text)[0]!;
    expect(gap.event).toBe('gap');
    s.close();
    const again = await openSse(owners.a.cookie, gap.id);
    await until(() => sseFrames(again.text).filter((f) => f.event === 'event').length === 2);
    expect(sseFrames(again.text).filter((f) => f.event === 'event').map((f) => f.id)).toEqual([String(s2), String(s3)]);
    again.close();
  });

  it('hands off at the pinned ceiling and drops a late live copy of a replayed event', async () => {
    const start = await ingest();
    const s1 = await ingest();
    const arrived: number[] = [];
    hooks.afterPage = async (call) => {
      if (call <= 20) arrived.push(await ingest());
    };
    const s = await openSse(owners.a.cookie, String(start));
    const ids = () => sseFrames(s.text).filter((f) => f.event === 'event').map((f) => Number(f.id));
    await until(() => ids().length >= 2);
    hooks.afterPage = null;
    publish({ id: 'evt_late', type: 'messages.received', accountId: 1001, ts: new Date().toISOString(), data: {}, teamId: owners.a.teamId, seq: s1 });
    const s2 = await ingest();
    await until(() => ids().includes(s2));
    await sleep(50);
    expect(hooks.calls).toBeLessThanOrEqual(2);
    expect(ids()).toEqual([s1, ...arrived, s2]);
    s.close();
  });

  it('re-reads ownership before releasing fetched and held frames of an account moved mid-replay', async () => {
    await ownAccounts(owners.a.teamId, 3003);
    try {
      const start = await ingest();
      const r1 = await ingest(1001);
      await ingest(3003);
      const held: number[] = [];
      hooks.afterPage = async (call) => {
        if (call !== 1) return;
        await ingest(3003);
        held.push(await ingest(1001));
        await move(3003, owners.b.teamId);
      };
      const s = await openSse(owners.a.cookie, String(start));
      const ids = () => sseFrames(s.text).filter((f) => f.event === 'event').map((f) => Number(f.id));
      await until(() => ids().length >= 2);
      const last = await ingest(1001);
      await until(() => ids().includes(last));
      await sleep(50);
      expect(ids()).toEqual([r1, ...held, last]);
      s.close();
    } finally {
      await pool.query('DELETE FROM account_workspace WHERE account_id = 3003');
    }
  });

  it('re-reads ownership after a paced wait before releasing the rest of the page', async () => {
    await ownAccounts(owners.a.teamId, 3003);
    try {
      const start = await ingest();
      const blob = 'x'.repeat(1_000_000);
      for (let i = 0; i < 8; i++) await ingest(1001, { payload: { blob } });
      const moved = await ingest(3003);
      const s = await openSse(owners.a.cookie, String(start));
      s.res.pause();
      await sleep(300);
      await move(3003, owners.b.teamId);
      s.res.resume();
      const last = await ingest(1001);
      const ids = () => sseFrames(s.text).filter((f) => f.event === 'event').map((f) => Number(f.id));
      await until(() => ids().includes(last), 5000);
      expect(ids()).not.toContain(moved);
      expect(ids()).toHaveLength(9);
      s.close();
    } finally {
      await pool.query('DELETE FROM account_workspace WHERE account_id = 3003');
    }
  });

  it('crosses replay pages while live events arrive, in seq order without duplicates', async () => {
    const start = await ingest();
    for (let i = 0; i < 250; i++) await ingest(1001 + (i % 2));
    hooks.afterPage = async (call) => {
      if (call <= 3) for (let i = 0; i < 3; i++) await ingest(1001 + (i % 2));
    };
    const s = await openSse(owners.a.cookie, String(start));
    const ids = () => sseFrames(s.text).filter((f) => f.event === 'event').map((f) => Number(f.id));
    await until(() => ids().length >= 259, 8000);
    const last = await ingest();
    await until(() => ids().includes(last));
    await sleep(50);
    const all = (await pool.query('SELECT seq FROM event WHERE seq > $1 ORDER BY seq', [start])).rows.map((r) => Number(r.seq));
    expect(all).toHaveLength(260);
    expect(hooks.calls).toBeGreaterThanOrEqual(3);
    expect(ids()).toEqual(all);
    s.close();
  });

  it('sends the exact numeric literals of a payload live and on replay, and the same frame both ways', async () => {
    const start = await ingest();
    const live = await openSse(owners.a.cookie, String(start));
    await sleep(100);
    const seq = await ingestBig();
    const frameOf = (s: Sse) => s.text.split('\n\n').find((f) => f.startsWith(`id: ${seq}\n`));
    await until(() => frameOf(live) !== undefined);
    const replayed = await openSse(owners.a.cookie, String(start));
    await until(() => frameOf(replayed) !== undefined);
    expect(frameOf(live)).toContain(BIG);
    expect(frameOf(replayed)).toBe(frameOf(live));
    live.close();
    replayed.close();
  });

  it('ends a resuming stream whose held frames pass 1 MiB in UTF-8 bytes', async () => {
    const start = await ingest();
    await ingest();
    const big = '\u20ac'.repeat(150_000);
    hooks.afterPage = async () => {
      for (let i = 0; i < 3; i++) {
        publish({ id: `evt_big${i}`, type: 'messages.received', accountId: 1001, ts: new Date().toISOString(), data: { big }, teamId: owners.a.teamId, seq: 1e12 + i });
      }
    };
    const s = await openSse(owners.a.cookie, String(start));
    const ended = await Promise.race([s.ended.then(() => true), sleep(2000).then(() => false)]);
    expect(ended).toBe(true);
  });

  it('leaves no listener behind for each paced write', async () => {
    const start = await ingest();
    const blob = 'x'.repeat(200_000);
    for (let i = 0; i < 20; i++) await ingest(1001, { payload: { blob } });
    const warnings: Error[] = [];
    const onWarning = (w: Error) => warnings.push(w);
    process.on('warning', onWarning);
    try {
      const s = await openSse(owners.a.cookie, String(start));
      await until(() => sseFrames(s.text).length === 20, 5000);
      await sleep(50);
      s.close();
    } finally {
      process.off('warning', onWarning);
    }
    expect(warnings.filter((w) => w.name === 'MaxListenersExceededWarning')).toEqual([]);
  });

  it('shuts down with a resuming stream stuck on a client that stopped reading', async () => {
    const start = await ingest();
    const blob = 'x'.repeat(1_000_000);
    for (let i = 0; i < 8; i++) await ingest(1001, { payload: { blob } });
    Object.assign(env, saved);
    const other = await buildApp({ logger: false });
    env.RUN_JOBS = true;
    env.UPSTREAM_WS_URL = 'ws://127.0.0.1:9/ws';
    await other.listen({ port: 0, host: '127.0.0.1' });
    const s = await openSse(owners.a.cookie, String(start), (other.server.address() as AddressInfo).port);
    s.res.pause();
    await sleep(200);
    const closed = await Promise.race([other.close().then(() => true), sleep(4000).then(() => false)]);
    s.close();
    expect(closed).toBe(true);
  });
});
