import { env } from '../src/env.js';
import { hashKey } from '../src/plugins/actor.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { pool } from '../src/db/index.js';
import http from 'node:http';
import { deleteExpiredSandbox } from '../src/jobs/retention.js';
import { SANDBOX_ACCOUNT_IDS, SANDBOX_FAN_IDS } from '../src/modules/proxy/sandbox.js';
import { bearer, createKey, dashboard, linkTeam, ownAccounts, resetDb, signUp, waitForLogs } from './helpers.js';
import { startFakeUpstream } from './fake-upstream.js';

const upstream = await startFakeUpstream(process.env.UPSTREAM_TOKEN!, [
  { id: 12, label: 'Main', ofUsername: 'alpha', ofDisplayName: 'Alpha', ofAvatarUrl: null, status: 'active', egressPort: 9000, agencyId: 3, createdByUserId: 1 },
]);
const app = await buildApp({ logger: false, upstreamUrl: upstream.url });
const [ACCT, ACCT2] = SANDBOX_ACCOUNT_IDS;
const [FAN, FAN2] = SANDBOX_FAN_IDS;

let cookie: string;
let sandbox: string;
let sandboxRead: string;
let live: string;
let otherSandbox: string;

const call = (secret: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object, headers: Record<string, string> = {}) =>
  app.inject({ method, url, headers: { ...bearer(secret), ...headers }, ...(payload && { payload }) });
const ledgerRows = async () => (await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM event')).rows[0]!.n;
const deliveryRows = async () => (await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM webhook_delivery')).rows[0]!.n;

beforeAll(async () => {
  await resetDb();
  const user = await signUp(app, 'sandbox@example.test');
  cookie = user.cookie;
  await linkTeam(user.teamId);
  await ownAccounts(user.teamId, 12);
  sandbox = (await createKey(app, cookie, { scope: 'write', sandbox: true })).secret;
  sandboxRead = (await createKey(app, cookie, { scope: 'read', sandbox: true })).secret;
  live = (await createKey(app, cookie, { scope: 'write' })).secret;
  const other = await signUp(app, 'sandbox-other@example.test');
  await linkTeam(other.teamId);
  otherSandbox = (await createKey(app, other.cookie, { scope: 'write', sandbox: true })).secret;
});

afterAll(async () => {
  await app.close();
  await upstream.close();
  await pool.end();
});

describe('sandbox keys', () => {
  it('lists the key as sandbox; an edit cannot turn it live', async () => {
    const items = (await app.inject({ method: 'GET', url: '/api/keys', headers: { cookie } })).json().items as { id: string; sandbox: boolean; scope: string }[];
    expect(items.filter((k) => k.sandbox)).toHaveLength(2);
    expect(items.filter((k) => !k.sandbox)).toHaveLength(1);
    const key = items.find((k) => k.sandbox && k.scope === 'read')!;
    const patched = await app.inject({ method: 'PATCH', url: `/api/keys/${key.id}`, headers: dashboard(cookie), payload: { name: 'x', sandbox: false } });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().key.sandbox).toBe(true);
  });

  it('answers synthetic reads and writes and never calls the upstream', async () => {
    const before = upstream.requests.length;
    const ledger = await ledgerRows();
    const deliveries = await deliveryRows();

    const me = await call(sandbox, 'GET', `/v1/${ACCT}/me`);
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ data: { id: ACCT }, _meta: {} });

    const chats = await call(sandbox, 'GET', `/v1/${ACCT}/chats`);
    expect(chats.statusCode).toBe(200);
    expect(chats.json().data.list.map((c: { withUser: { id: number } }) => c.withUser.id)).toEqual([...SANDBOX_FAN_IDS]);

    const body = { text: 'hello sandbox', price: 0 };
    const sent = await call(sandbox, 'POST', `/v1/${ACCT}/chats/${FAN}/messages`, body, { 'idempotency-key': 'k1' });
    expect(sent.statusCode).toBe(200);
    const msg = sent.json().data;
    expect(msg).toMatchObject({ text: 'hello sandbox', price: 0, fromUser: { id: ACCT }, toUser: { id: FAN } });
    expect(msg.id).toBeGreaterThan(0);

    const replay = await call(sandbox, 'POST', `/v1/${ACCT}/chats/${FAN}/messages`, body, { 'idempotency-key': 'k1' });
    expect(replay.statusCode).toBe(200);
    expect(replay.json().data).toEqual(msg);
    const conflict = await call(sandbox, 'POST', `/v1/${ACCT}/chats/${FAN}/messages`, { text: 'other' }, { 'idempotency-key': 'k1' });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error.code).toBe('idempotency_conflict');
    const badKey = await call(sandbox, 'POST', `/v1/${ACCT}/chats/${FAN}/messages`, body, { 'idempotency-key': 'é' });
    expect(badKey.json().error.code).toBe('invalid_idempotency_key');
    const otherAccount = await call(sandbox, 'POST', `/v1/${ACCT2}/chats/${FAN}/messages`, body, { 'idempotency-key': 'k1' });
    expect(otherAccount.statusCode).toBe(200);
    expect(otherAccount.json().data.id).not.toBe(msg.id);

    const history = await call(sandbox, 'GET', `/v1/${ACCT}/chats/${FAN}/messages`);
    expect(history.json().data.list.map((m: { id: number }) => m.id)).toContain(msg.id);

    expect(upstream.requests.length).toBe(before);
    expect(await ledgerRows()).toBe(ledger);
    expect(await deliveryRows()).toBe(deliveries);
  });

  it('emits synthetic events to its own team only', async () => {
    await call(sandbox, 'POST', `/v1/${ACCT}/chats/${FAN}/messages`, { text: 'evented' });
    const mine = (await call(sandbox, 'GET', '/v1/events')).json();
    const sent = mine.events.filter((e: { event: string }) => e.event === 'messages.sent');
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.at(-1)).toMatchObject({ account_id: String(ACCT), payload: { text: 'evented', toUser: { id: FAN } } });
    expect(mine.next).toBe(sent.at(-1).seq);
    const after = (await call(sandbox, 'GET', `/v1/events?after=${mine.next}`)).json();
    expect(after.events).toEqual([]);

    expect((await call(otherSandbox, 'GET', '/v1/events')).json().events).toEqual([]);
    const liveEvents = await call(live, 'GET', '/v1/events');
    expect(liveEvents.statusCode).toBe(200);
    expect(liveEvents.json().events).toEqual([]);
  });

  it('keeps scope and account scoping', async () => {
    const before = upstream.requests.length;
    const readOnly = await call(sandboxRead, 'POST', `/v1/${ACCT}/chats/${FAN}/messages`, { text: 'no' });
    expect(readOnly.json().error.code).toBe('insufficient_scope');
    const real = await call(sandbox, 'GET', '/v1/12/me');
    expect(real.statusCode).toBe(403);
    expect(real.json().error.code).toBe('account_not_allowed');

    const limited = (await createKey(app, cookie, { scope: 'read', sandbox: true, allowedAccountIds: [ACCT] })).secret;
    expect((await call(limited, 'GET', `/v1/${ACCT}/me`)).statusCode).toBe(200);
    expect((await call(limited, 'GET', `/v1/${ACCT2}/me`)).json().error.code).toBe('account_not_allowed');
    const realAllowlist = await app.inject({ method: 'POST', url: '/api/keys', headers: dashboard(cookie), payload: { name: 'x', sandbox: true, allowedAccountIds: [12] } });
    expect(realAllowlist.statusCode).toBe(403);
    expect(upstream.requests.length).toBe(before);
  });

  it('fails closed on every route it does not fake', async () => {
    const before = upstream.requests.length;
    for (const [method, url] of [
      ['GET', '/v1/accounts'],
      ['GET', '/v1/stats'],
      ['GET', '/v1/stats/metrics'],
      ['GET', '/v1/webhooks'],
      ['POST', '/v1/webhooks'],
      ['GET', '/v1/ws'],
      ['GET', `/v1/${ACCT}/statistics/overview`],
      ['POST', `/v1/${ACCT}/mass-messaging`],
      ['GET', `/v1/${ACCT}/_of/api2/v2/users/me`],
      ['DELETE', `/v1/${ACCT}/chats/${FAN}/messages`],
      ['GET', `/v1/${ACCT}/chats/123/messages`],
    ] as const) {
      const res = await call(sandbox, method, url, method === 'GET' || method === 'DELETE' ? undefined : {});
      expect([method, url, res.statusCode, res.json().error?.code]).toEqual([method, url, 403, 'sandbox_unsupported']);
    }
    expect((await call(sandbox, 'GET', '/v1/nope')).statusCode).toBe(404);
    const upload = await app.inject({
      method: 'POST',
      url: `/v1/${ACCT}/media/upload`,
      headers: { ...bearer(sandbox), 'content-type': 'image/png' },
      payload: Buffer.alloc(1024),
    });
    expect([upload.statusCode, upload.json().error.code]).toEqual([403, 'sandbox_unsupported']);
    const media = await call(sandbox, 'POST', `/v1/${ACCT}/chats/${FAN}/messages`, { text: 'x', mediaFiles: [1] });
    expect([media.statusCode, media.json().error.code]).toEqual([422, 'sandbox_unsupported']);
    expect((await call(sandbox, 'GET', '/v1/whoami')).statusCode).toBe(200);
    expect(upstream.requests.length).toBe(before);
  });

  it('leaves live keys unaffected', async () => {
    const before = upstream.requests.length;
    const res = await call(live, 'GET', '/v1/12/me');
    expect(res.statusCode).toBe(200);
    expect(upstream.requests.length).toBe(before + 1);
    expect((await call(live, 'GET', `/v1/${ACCT}/me`)).json().error.code).toBe('account_not_allowed');
    expect((await call(live, 'GET', '/v1/accounts')).statusCode).toBe(200);
  });
});

it('bounds sandbox text by UTF-8 bytes', async () => {
  const text = 'é'.repeat(2048);
  const post = (value: string) => call(otherSandbox, 'POST', `/v1/${ACCT}/chats/${FAN}/messages`, { text: value });
  expect((await post(text)).statusCode).toBe(200);
  expect((await post(text + 'a')).statusCode).toBe(422);
});

describe('sandbox storage', () => {
  const sendUrl = `/v1/${ACCT}/chats/${FAN}/messages`;
  const sandboxRows = async (where = 'true', args: unknown[] = []) =>
    (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM sandbox_message WHERE ${where}`, args)).rows[0]!.n;
  const age = (seq: number, hours: number) => pool.query(`UPDATE sandbox_message SET created_at = now() - make_interval(hours => $2) WHERE seq = $1`, [seq, hours]);
  const fresh = async (email: string) => {
    const u = await signUp(app, email);
    await linkTeam(u.teamId);
    return { ...u, secret: (await createKey(app, u.cookie, { scope: 'write', sandbox: true })).secret };
  };

  it('keeps sandbox keys outside legacy live lookup', async () => {
    const lookup = (secret: string) => pool.query('SELECT 1 FROM api_key WHERE key_hash = $1', [hashKey(secret)]);
    expect((await lookup(live)).rowCount).toBe(1);
    expect((await lookup(sandbox)).rowCount).toBe(0);
  });

  it('never logs sandbox message bodies', async () => {
    const { secret } = await fresh('sandbox-log@example.test');
    const before = env.LOG_BODIES;
    try {
      env.LOG_BODIES = 'all';
      const r = await call(secret, 'POST', sendUrl, { text: 'synthetic' });
      const id = String(r.headers['x-request-id']);
      await waitForLogs([id]);
      expect((await pool.query('SELECT req_body, resp_body FROM request_log WHERE id = $1', [id])).rows)
        .toEqual([{ req_body: null, resp_body: null }]);
    } finally {
      env.LOG_BODIES = before;
    }
  });

  it('rejects NUL text before storage', async () => {
    expect((await call(sandbox, 'POST', sendUrl, { text: 'a\u0000b' })).statusCode).toBe(422);
  });

  it('rejects concurrent use of an in-progress key', async () => {
    const { teamId, secret } = await fresh('sandbox-progress@example.test');
    const conn = await pool.connect();
    try {
      await conn.query('BEGIN');
      await conn.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify([teamId, ACCT, 'busy'])]);
      const r = await call(secret, 'POST', sendUrl, { text: 'test' }, { 'idempotency-key': 'busy' });
      expect([r.statusCode, r.json().error?.code]).toEqual([409, 'idempotency_in_progress']);
      expect(await sandboxRows('team_id = $1', [teamId])).toBe(0);
    } finally {
      await conn.query('ROLLBACK');
      conn.release();
    }
  });

  it('replays and conflicts keyed sends durably across app instances, one row each', async () => {
    const second = await buildApp({ logger: false, upstreamUrl: upstream.url });
    try {
      const { teamId, secret } = await fresh('sandbox-durable@example.test');
      const body = { text: 'durable', price: 1.5, lockedText: true };
      const via = (a: typeof app, payload: object, key: string) =>
        a.inject({ method: 'POST', url: sendUrl, headers: { ...bearer(secret), 'idempotency-key': key }, payload });
      const first = await via(app, body, 'd1');
      expect(first.statusCode).toBe(200);
      const retried = await via(second, body, 'd1');
      expect([retried.statusCode, retried.json().data]).toEqual([200, first.json().data]);
      const conflict = await via(second, { ...body, text: 'changed' }, 'd1');
      expect([conflict.statusCode, conflict.json().error.code]).toEqual([409, 'idempotency_conflict']);
      const otherFan = await second.inject({ method: 'POST', url: `/v1/${ACCT}/chats/${FAN2}/messages`, headers: { ...bearer(secret), 'idempotency-key': 'd1' }, payload: body });
      expect(otherFan.json().error.code).toBe('idempotency_conflict');

      const racing = await Promise.all(Array.from({ length: 8 }, (_, i) => via(i % 2 ? app : second, body, 'race')));
      const completed = racing.filter((r) => r.statusCode === 200);
      for (const r of racing.filter((r) => r.statusCode !== 200)) {
        expect([r.statusCode, r.json().error.code]).toEqual([409, 'idempotency_in_progress']);
      }
      expect(new Set(completed.map((r) => r.json().data.id)).size).toBe(1);
      expect(await sandboxRows('team_id = $1', [teamId])).toBe(2);

      const events = (await call(secret, 'GET', '/v1/events')).json();
      expect(events.events.map((e: { seq: number }) => e.seq)).toEqual([first.json().data.id, completed[0]!.json().data.id]);
      expect(events.events[0].payload).toEqual(first.json().data);

      await age(first.json().data.id, 25);
      const reused = await via(second, { ...body, text: 'after expiry' }, 'd1');
      expect(reused.statusCode).toBe(200);
      expect(reused.json().data.id).toBeGreaterThan(completed[0]!.json().data.id);
    } finally {
      await second.close();
    }
  });

  it('caps a workspace at 1000 sends a day after replays and conflicts, leaving the ledger alone', async () => {
    const { teamId, secret } = await fresh('sandbox-capacity@example.test');
    const ledger = await ledgerRows();
    const deliveries = await deliveryRows();
    const before = upstream.requests.length;
    const send = (key: string | null, text = 'cap') =>
      app.inject({ method: 'POST', url: sendUrl, headers: { ...bearer(secret), ...(key && { 'idempotency-key': key }) }, payload: { text } });
    const kept = await send('keep');
    await pool.query(
      `INSERT INTO sandbox_message (event_id, team_id, account_id, fan_id, idempotency_key, text, price, locked_text)
       SELECT 'evt_bulk' || g, $1, $2, $3, 'bulk' || g, 'bulk', 0, false FROM generate_series(1, 998) g`,
      [teamId, ACCT, FAN],
    );
    expect((await send(null)).statusCode).toBe(200);
    const full = await send('one-more');
    expect([full.statusCode, full.json().error.code]).toEqual([429, 'sandbox_capacity']);
    expect((await send(null)).statusCode).toBe(429);
    expect((await send('keep')).json().data).toEqual(kept.json().data);
    expect((await send('keep', 'other')).statusCode).toBe(409);
    expect((await send('bulk7', 'other')).statusCode).toBe(409);
    expect(await sandboxRows('team_id = $1', [teamId])).toBe(1000);

    await age(kept.json().data.id, 25);
    expect((await send('one-more')).statusCode).toBe(200);
    expect(await sandboxRows('team_id = $1', [teamId])).toBe(1000);
    expect((await call(secret, 'GET', `/v1/${ACCT}/chats/${FAN}/messages`)).json().data.list).toHaveLength(1000);

    expect(await ledgerRows()).toBe(ledger);
    expect(await deliveryRows()).toBe(deliveries);
    expect(upstream.requests.length).toBe(before);
  });

  it('replays like the ledger: restricted, deleted and expired cursors are gaps', async () => {
    const { cookie: c, secret } = await fresh('sandbox-cursors@example.test');
    const only2 = (await createKey(app, c, { scope: 'read', sandbox: true, allowedAccountIds: [ACCT2] })).secret;
    const post = async (account: number, text: string) =>
      (await call(secret, 'POST', `/v1/${account}/chats/${FAN}/messages`, { text })).json().data.id as number;
    const events = async (key: string, after: number, extra = '') => (await call(key, 'GET', `/v1/events?after=${after}${extra}`)).json();

    const b1 = await post(ACCT2, 'b1');
    const a1 = await post(ACCT, 'a1');
    expect(await events(only2, a1)).toEqual({ events: [], gap: true, next: b1 });
    expect(await events(only2, 0)).toMatchObject({ gap: false, next: b1 });
    const b2 = await post(ACCT2, 'b2');
    const restricted = await events(only2, a1);
    expect([restricted.gap, restricted.events.map((e: { seq: number }) => e.seq)]).toEqual([true, [b2]]);
    expect(await events(secret, a1, `&accountId=${ACCT2}`)).toMatchObject({ gap: false, next: b2 });

    const a2 = await post(ACCT, 'a2');
    await pool.query('DELETE FROM sandbox_message WHERE seq = $1', [a2]);
    const a3 = await post(ACCT, 'a3');
    const deleted = await events(secret, a2);
    expect([deleted.gap, deleted.events.map((e: { seq: number }) => e.seq)]).toEqual([true, [a3]]);

    await age(b1, 25);
    await age(a1, 25);
    const expired = await events(secret, b1);
    expect([expired.gap, expired.events.map((e: { seq: number }) => e.seq)]).toEqual([true, [b2, a3]]);
    const start = await events(secret, 0);
    expect([start.gap, start.events.map((e: { seq: number }) => e.seq)]).toEqual([true, [b2, a3]]);
    const page = await events(secret, 0, '&limit=1');
    expect([page.gap, page.next]).toEqual([true, b2]);

    expect(await deleteExpiredSandbox()).toBeGreaterThanOrEqual(2);
    expect(await sandboxRows('seq = ANY($1)', [[a1, b1]])).toBe(0);
    expect(await events(secret, 0)).toMatchObject({ gap: false, next: a3 });
    expect((await events(secret, a1)).gap).toBe(true);
  });

  it('refuses a real /v1/ws upgrade carrying the key as a subprotocol', async () => {
    const base = new URL(await app.listen({ host: '127.0.0.1', port: 0 }));
    const res = await new Promise<{ status: number; upgraded: boolean; body: string }>((resolve, reject) => {
      const req = http.request({
        agent: false,
        host: '127.0.0.1',
        port: base.port,
        path: '/v1/ws',
        headers: {
          connection: 'Upgrade',
          upgrade: 'websocket',
          'sec-websocket-version': '13',
          'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
          'sec-websocket-protocol': `bearer, bearer.${sandbox}`,
        },
      });
      req.on('upgrade', (r, socket) => {
        socket.destroy();
        resolve({ status: r.statusCode!, upgraded: true, body: '' });
      });
      req.on('response', (r) => {
        let body = '';
        r.on('data', (c: Buffer) => (body += c.toString()));
        r.on('end', () => resolve({ status: r.statusCode!, upgraded: false, body }));
      });
      req.on('error', reject);
      req.end();
    });
    expect([res.status, res.upgraded, JSON.parse(res.body).error.code]).toEqual([403, false, 'sandbox_unsupported']);
  });
});
