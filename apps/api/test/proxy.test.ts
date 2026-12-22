import { Agent, createServer as createHttpServer, request } from 'node:http';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { pool } from '../src/db/index.js';
import { env, parseTrustProxy } from '../src/env.js';
import { UPSTREAM_SEND_DEADLINE_MS } from '../src/lib/upstream.js';
import { isPassthrough } from '../src/modules/proxy/feature-gate.js';
import { overflowDrain, resolveUpstream } from '../src/modules/proxy/routes.js';
import { startFakeUpstream } from './fake-upstream.js';
import { bearer, createKey, dashboard, linkTeam, ownAccounts, resetDb, signUp, waitForLogs } from './helpers.js';

const TOKEN = process.env.UPSTREAM_TOKEN!;
const upstream = await startFakeUpstream(TOKEN, [
  { id: 12, label: 'Main', ofUsername: 'alpha', ofDisplayName: 'Alpha', ofAvatarUrl: null, status: 'active', egressPort: 9000, agencyId: 3, createdByUserId: 1 },
  { id: 13, label: null, ofUsername: 'beta', ofDisplayName: 'Beta', ofAvatarUrl: null, status: 'expired', egressPort: 9001, agencyId: 3, createdByUserId: 1 },
]);
const app = await buildApp({ logger: false, upstreamUrl: upstream.url });

let writeKey: string;
let readKey: string;
let limitedKey: string;
let cookie: string;
let userId: string;
let teamId: string;

beforeAll(async () => {
  await resetDb();
  const user = await signUp(app, 'proxy@example.test');
  cookie = user.cookie;
  userId = user.userId;
  teamId = user.teamId;
  await linkTeam(user.teamId);
  await ownAccounts(user.teamId, 12, 13, 1001);
  writeKey = (await createKey(app, cookie, { scope: 'write' })).secret;
  readKey = (await createKey(app, cookie, { scope: 'read' })).secret;
  limitedKey = (await createKey(app, cookie, { scope: 'write', allowedAccountIds: [12] })).secret;
});
afterAll(async () => {
  await app.close();
  await upstream.close();
  await pool.end();
});

const last = () => upstream.requests.at(-1)!;

describe('proxy', () => {
  it('forwards method, path, query, body and headers, authenticated with the upstream token', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/12/chats/1/messages?limit=5&a%20b=c',
      headers: { ...bearer(writeKey), 'content-type': 'application/json', 'x-of-cache': 'bypass' },
      payload: '{"text":"hi"}',
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ echo: true, method: 'POST', url: '/of/chats/1/messages?limit=5&a%20b=c' });
    expect(res.headers['x-of-cache']).toBe('MISS');
    expect(res.headers['x-ratelimit-remaining']).toBe('299');

    const r = last();
    expect(r.url).toBe('/of/chats/1/messages?limit=5&a%20b=c');
    expect(r.body).toBe('{"text":"hi"}');
    expect(r.headers['x-of-proxy-account-id']).toBe('12');
    expect(r.headers['x-of-cache']).toBe('bypass');
    expect(r.headers['content-type']).toBe('application/json');
    expect(r.headers['x-request-id']).toBe(res.headers['x-request-id']);
    expect(r.headers.cookie).toBeUndefined();
    // The upstream sees only the gateway's own credential: never the client's API key or session cookie.
    expect(r.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.stringify(r.headers)).not.toMatch(/gk_|better-auth/);
  });

  it('forwards upstream errors and Retry-After unchanged', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/12/rate-limited', headers: bearer(writeKey) });
    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toBe('42');
    expect(res.json()).toEqual({ error: 'RATE_LIMITED' });
  });

  it('works with the dashboard session', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/12/users/me', headers: { cookie, 'x-dashboard': '1' } });
    expect(res.statusCode).toBe(200);
    expect(last().url).toBe('/of/users/me');
    expect(last().headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(last().headers.cookie).toBeUndefined();
  });

  it('proxies a session write with the CSRF headers and logs it without a key (playground)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/12/chats/1/messages?draft=1',
      headers: { ...dashboard(cookie), 'content-type': 'application/json' },
      payload: '{"text":"hi"}',
    });
    expect(res.statusCode).toBe(200);
    expect(last()).toMatchObject({ method: 'POST', url: '/of/chats/1/messages?draft=1', body: '{"text":"hi"}' });
    expect(last().headers.cookie).toBeUndefined();

    const id = res.headers['x-request-id'] as string;
    await waitForLogs([id]);
    const log = await app.inject({ method: 'GET', url: `/api/logs/${id}`, headers: { cookie } });
    expect(log.json()).toMatchObject({
      keyId: null,
      keyName: null,
      userId,
      accountId: 12,
      method: 'POST',
      path: '/v1/12/chats/1/messages',
      query: 'draft=1',
      statusCode: 200,
    });
  });

  it.each(['/v1/12/chats/1/messages', '/v1/12/mass-messaging'])(
    'forwards Idempotency-Key on %s with the workspace as its scope; a client scope header never passes',
    async (url) => {
      const res = await app.inject({
        method: 'POST',
        url,
        headers: { ...bearer(writeKey), 'content-type': 'application/json', 'idempotency-key': 'retry-1', 'x-of-idempotency-scope': 'spoof' },
        payload: '{"text":"hi"}',
      });
      expect(res.statusCode).toBe(200);
      expect(last().headers['idempotency-key']).toBe('retry-1');
      expect(last().headers['x-of-idempotency-scope']).toBe(`team:${teamId}`);
    },
  );

  it('sends no idempotency headers upstream without a key', async () => {
    await app.inject({
      method: 'POST',
      url: '/v1/12/chats/1/messages',
      headers: { ...bearer(writeKey), 'content-type': 'application/json', 'x-of-idempotency-scope': 'spoof' },
      payload: '{"text":"hi"}',
    });
    expect(last().headers['idempotency-key']).toBeUndefined();
    expect(last().headers['x-of-idempotency-scope']).toBeUndefined();
  });

  it('read key cannot write', async () => {
    const before = upstream.requests.length;
    const res = await app.inject({ method: 'POST', url: '/v1/12/chats/1/mute', headers: bearer(readKey) });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('insufficient_scope');
    expect(upstream.requests.length).toBe(before);
    expect((await app.inject({ method: 'GET', url: '/v1/12/users/me', headers: bearer(readKey) })).statusCode).toBe(200);
  });

  it('enforces the account allowlist', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/13/users/me', headers: bearer(limitedKey) });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('account_not_allowed');
    expect((await app.inject({ method: 'GET', url: '/v1/12/users/me', headers: bearer(limitedKey) })).statusCode).toBe(200);
  });

  it('non-numeric account is 404', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/abc/users/me', headers: bearer(writeKey) });
    expect(res.statusCode).toBe(404);
  });

  it.each([
    '/v1/12/..%2fof-accounts',
    '/v1/12/users%2F..%2F..%2Fof-accounts',
    '/v1/12/users/..%5cof-accounts',
  ])('rejects path traversal %s with 400', async (url) => {
    const before = upstream.requests.length;
    const res = await app.inject({ method: 'GET', url, headers: bearer(writeKey) });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_path');
    expect(upstream.requests.length).toBe(before);
  });

  // inject() normalises literal dot segments before routing, so check the resolver on raw URLs directly.
  it.each(['/v1/12/../of-accounts', '/v1/12/%2e%2e/of-accounts', '/v1/12/users/%2E/me', '/v1/12/a\\..\\b'])(
    'resolver rejects raw %s',
    (raw) => {
      expect(() => resolveUpstream(raw)).toThrow(/disallowed segment/);
    },
  );

  it.each(['/_of/users/me', '/%5Fof/users/me'])('forwards the passthrough %s byte for byte', async (rest) => {
    const res = await app.inject({ method: 'GET', url: `/v1/12${rest}?limit=5&a%20b=c`, headers: bearer(writeKey) });
    const url = `/of${rest}?limit=5&a%20b=c`;
    expect(res.statusCode).toBe(200);
    expect(last().url).toBe(url);
    expect(res.rawPayload.equals(Buffer.from(JSON.stringify({ echo: true, method: 'GET', url })))).toBe(true);
    expect(res.headers['content-type']).toBe('application/json; charset=utf-8');
  });

  describe('response wrapper', () => {
    const shaped = (q: Record<string, string>) => `/v1/1001/shaped?${new URLSearchParams(q)}`;
    const get = (url: string) => app.inject({ method: 'GET', url, headers: bearer(writeKey) });

    it('wraps a 2xx JSON body as {data, _meta}: data is the upstream bytes, content-length matches', async () => {
      const body = '{"id":12345678901234567890,"name":"fan_1","nested":[1.50,{"a":null}]}';
      const res = await get(shaped({ type: 'application/json', body }));
      expect(res.statusCode).toBe(200);
      expect(res.body).toBe(`{"data":${body},"_meta":{}}`);
      expect(res.headers['content-length']).toBe(String(Buffer.byteLength(res.body)));
      expect(res.headers['content-type']).toBe('application/json');

      for (const [type, data] of [['application/json; charset=utf-8', '[]'], ['application/problem+json', 'null']] as const) {
        const r = await get(shaped({ type, body: data }));
        expect(r.body, type).toBe(`{"data":${data},"_meta":{}}`);
      }
      // A named route that echoes: the whole echo is the data.
      const echo = await get('/v1/1001/chats?limit=5');
      expect(echo.json()).toEqual({ data: { echo: true, method: 'GET', url: '/of/chats?limit=5' }, _meta: {} });
    });

    it('turns x-next-page into an absolute _pagination.next_page and never forwards x-next-page', async () => {
      const res = await get(shaped({ type: 'application/json', body: '[1]', next: '/chats?limit=10&offset=10' }));
      expect(res.body).toBe('{"data":[1],"_meta":{},"_pagination":{"next_page":"http://localhost:5173/v1/1001/chats?limit=10&offset=10"}}');
      expect(res.headers['x-next-page']).toBeUndefined();
      expect(res.headers['content-length']).toBe(String(Buffer.byteLength(res.body)));

      const odd = await get(shaped({ type: 'application/json', body: '{}', next: '/chats?q="a\\b"' }));
      expect(odd.json()).toEqual({ data: {}, _meta: {}, _pagination: { next_page: 'http://localhost:5173/v1/1001/chats?q="a\\b"' } });
      expect(odd.headers['x-next-page']).toBeUndefined();
    });

    it.each<[string, Record<string, string>]>([
      ['4xx', { status: '404', type: 'application/json', body: '{"error":{"code":"of_error","status":404}}' }],
      ['204', { status: '204', type: 'application/json', body: '' }],
      ['empty', { type: 'application/json', body: '' }],
      ['non-JSON', { type: 'text/plain', body: '{"a":1}' }],
      ['no content-type', { body: '{"a":1}' }],
      ['whitespace-only', { type: 'application/json', body: ' \n ' }],
      ['BOM-prefixed', { type: 'application/json', body: '\uFEFF{"a":1}' }],
      ['truncated JSON', { type: 'application/json', body: '{"a":' }],
      ['two JSON values', { type: 'application/json', body: '{"a":1}{"b":2}' }],
    ])('passes a %s response through unwrapped', async (_name, q) => {
      const res = await get(shaped({ ...q, next: '/chats?offset=10' }));
      expect(res.statusCode).toBe(Number(q.status ?? 200));
      expect(res.body).toBe(q.body);
      expect(res.headers['x-next-page']).toBeUndefined();
    });

    it('wraps a gzipped upstream body: the upstream client already decoded it', async () => {
      const res = await get(shaped({ type: 'application/json', body: '{"a":1}', gzip: '1' }));
      expect(res.body).toBe('{"data":{"a":1},"_meta":{}}');
      expect(res.headers['content-encoding']).toBeUndefined();
    });

    it.each(['chats?offset=10', '//evil.example/chats', 'https://evil.example/chats', ''])(
      'omits _pagination for the x-next-page value %j',
      async (next) => {
        const res = await get(shaped({ type: 'application/json', body: '[1]', next }));
        expect(res.body).toBe('{"data":[1],"_meta":{}}');
        expect(res.headers['x-next-page']).toBeUndefined();
      },
    );

    it.each(['_of', '%5Fof'])('never wraps the passthrough /%s/…', async (segment) => {
      const res = await get(`/v1/1001/${segment}/users/me`);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ echo: true, method: 'GET', url: `/of/${segment}/users/me` });
    });
  });

  it('isPassthrough matches the decoded first segment only', () => {
    for (const rest of ['/_of', '/_of/users/me', '/_of?x=1', '/%5Fof/users/me', '/%5fof', '/_%6Ff/a']) {
      expect(isPassthrough(rest), rest).toBe(true);
    }
    for (const rest of ['/', '/users/me', '/users/_of', '/_off/a', '/%5Fofx', '/%E0%A4%A/a', '/?_of']) {
      expect(isPassthrough(rest), rest).toBe(false);
    }
  });

  it('lists accounts with whitelisted fields, filtered by the allowlist', async () => {
    const all = await app.inject({ method: 'GET', url: '/v1/accounts', headers: bearer(writeKey) });
    expect(all.statusCode).toBe(200);
    expect(all.json().items).toEqual([
      { id: 12, label: 'Main', username: 'alpha', displayName: 'Alpha', avatarUrl: null, status: 'active' },
      { id: 13, label: null, username: 'beta', displayName: 'Beta', avatarUrl: null, status: 'expired' },
    ]);
    const limited = await app.inject({ method: 'GET', url: '/v1/accounts', headers: bearer(limitedKey) });
    expect(limited.json().items.map((a: { id: number }) => a.id)).toEqual([12]);
  });

  it('unlinked team gets 409 team_not_linked and reaches no upstream', async () => {
    const other = await signUp(app, 'unlinked@example.test');
    const { secret } = await createKey(app, other.cookie, { scope: 'write' });
    const before = upstream.requests.length;
    for (const url of ['/v1/12/users/me', '/v1/accounts']) {
      const res = await app.inject({ method: 'GET', url, headers: bearer(secret) });
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe('team_not_linked');
    }
    expect(upstream.requests.length).toBe(before);
  });

  it('a body that stalls past the timeout is 504 upstream_timeout, not 500', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/12/slow-body', headers: bearer(writeKey) });
    expect(res.statusCode).toBe(504);
    expect(res.json().error.code).toBe('upstream_timeout');
  });

  it('an account id outside the int4 range is 404 and still logged', async () => {
    const before = upstream.requests.length;
    const res = await app.inject({ method: 'GET', url: '/v1/99999999999/users/me', headers: bearer(writeKey) });
    expect(res.statusCode).toBe(404);
    expect(upstream.requests.length).toBe(before);
    await waitForLogs([String(res.headers['x-request-id'])]);
  });

  it('rate-limits per key: 429 with Retry-After for one key, other keys unaffected', async () => {
    const { secret } = await createKey(app, cookie, { scope: 'read' });
    const max = Number(process.env.KEY_RATE_LIMIT_PER_MIN ?? 120);
    for (let i = 0; i < max; i++) await app.inject({ method: 'GET', url: '/v1/whoami', headers: bearer(secret) });
    const limited = await app.inject({ method: 'GET', url: '/v1/whoami', headers: bearer(secret) });
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.code).toBe('rate_limited');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expect((await app.inject({ method: 'GET', url: '/v1/whoami', headers: bearer(readKey) })).statusCode).toBe(200);
  });

  it('upstream down is 502 upstream_unavailable', async () => {
    const port = await new Promise<number>((resolve) => {
      const s = createServer().listen(0, '127.0.0.1', () => {
        const p = (s.address() as { port: number }).port;
        s.close(() => resolve(p));
      });
    });
    const down = await buildApp({ logger: false, upstreamUrl: `http://127.0.0.1:${port}` });
    try {
      const res = await down.inject({ method: 'GET', url: '/v1/12/users/me', headers: bearer(writeKey) });
      expect(res.statusCode).toBe(502);
      expect(res.json().error.code).toBe('upstream_unavailable');
    } finally {
      await down.close();
    }
  });
});

it('forwards raw voice bytes only for uploads and respects write and account scopes', async () => {
  const payload = Buffer.alloc(1024 * 1024 + 1, 0xff);
  const upload = (key: string, url = '/v1/12/media/upload') =>
    app.inject({ method: 'POST', url, headers: { ...bearer(key), 'content-type': 'audio/webm;codecs=opus' }, payload });
  expect((await upload(readKey)).statusCode).toBe(403);
  expect((await upload(limitedKey, '/v1/13/media/upload')).statusCode).toBe(403);
  expect((await upload(writeKey, '/v1/12/chats')).statusCode).toBe(415);
  expect((await upload(writeKey)).statusCode).toBe(200);
  expect(last().body).toBe(digest(payload));
});

const digest = (data: Buffer) => `sha256:${createHash('sha256').update(data).digest('hex')}:${data.length}`;
const MIB = 1024 * 1024;

/** `total` bytes in 1 MiB chunks, generated as read, through a real socket: nothing holds the whole body. */
async function streamUpload(base: string, key: string, total: number, url = '/v1/12/media/upload', beforeLast?: () => Promise<void>) {
  async function* body() {
    for (let sent = 0; sent < total; sent += MIB) {
      if (beforeLast && sent + MIB >= total) await beforeLast();
      yield Buffer.alloc(Math.min(MIB, total - sent), sent / MIB);
    }
  }
  return fetch(base + url, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'video/mp4' },
    body: Readable.from(body()) as unknown as RequestInit["body"],
    duplex: 'half',
  } as RequestInit);
}

describe('large uploads', () => {
  let base: string;
  beforeAll(async () => {
    base = await app.listen({ port: 0, host: '127.0.0.1' });
  });

  it('keeps the socket usable after a denied large upload without forwarding it', async () => {
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const before = upstream.requests.length;
    const upload = (bytes: number) => new Promise<number | undefined>((resolve, reject) => {
      const req = request(base + '/v1/12/media/upload', {
        agent, method: 'POST', headers: { ...bearer(readKey), 'content-type': 'video/mp4', 'content-length': bytes },
      }, (res) => {
        const port = req.socket?.localPort;
        res.on('end', () => res.statusCode === 403 ? resolve(port) : reject(new Error('expected 403')));
        res.resume();
      });
      req.on('error', reject);
      req.setTimeout(2000, () => req.destroy(new Error('stalled upload')));
      req.end(Buffer.alloc(bytes));
    });
    try {
      const port = await upload(4 * MIB);
      expect(port).toBeDefined();
      expect(await upload(1)).toBe(port);
      expect(upstream.requests).toHaveLength(before);
    } finally {
      agent.destroy();
    }
  });

  it('streams a 30 MiB upload to the upstream byte for byte', async () => {
    upstream.state.uploadBytes = 0;
    // A gateway that buffered the whole body would send nothing upstream before the client's last chunk.
    const upstreamStarted = async () => {
      for (let i = 0; i < 500 && upstream.state.uploadBytes === 0; i++) await new Promise((r) => setTimeout(r, 10));
      if (upstream.state.uploadBytes === 0) throw new Error('upstream saw no bytes before the last chunk');
    };
    const res = await streamUpload(base, writeKey, 30 * MIB, undefined, upstreamStarted);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { data: { upload_id: string } }).data.upload_id).toBe('u-1');
    const whole = Buffer.concat(Array.from({ length: 30 }, (_, i) => Buffer.alloc(MIB, i)));
    expect(last().body).toBe(digest(whole));
    expect(last().headers['content-type']).toBe('video/mp4');
  });

  it('refuses a body past MEDIA_UPLOAD_MAX_BYTES, declared or streamed, without logging bytes', async () => {
    const before = env.MEDIA_UPLOAD_MAX_BYTES;
    env.MEDIA_UPLOAD_MAX_BYTES = 2 * MIB;
    try {
      const count = upstream.requests.length;
      const declared = await app.inject({ method: 'POST', url: '/v1/12/media/upload',
        headers: { ...bearer(writeKey), 'content-type': 'image/png' }, payload: Buffer.alloc(3 * MIB) });
      expect(declared.statusCode).toBe(413);
      expect(declared.json().error.code).toBe('media_too_large');
      const streamed = await streamUpload(base, writeKey, 3 * MIB);
      expect(streamed.status).toBe(413);
      // Past the limit while the route is still authorizing, before the body is handed to the upstream.
      env.MEDIA_UPLOAD_MAX_BYTES = 1024;
      const early = await streamUpload(base, writeKey, 64 * 1024);
      expect(early.status).toBe(413);
      expect(((await early.json()) as { error: { code: string } }).error.code).toBe('media_too_large');
      expect(upstream.requests.length - count).toBeLessThanOrEqual(1);
      await waitForLogs([declared.headers['x-request-id'] as string]);
      const { rows } = await pool.query('SELECT req_body FROM request_log WHERE id = $1', [declared.headers['x-request-id']]);
      expect(rows[0].req_body).toBeNull();
    } finally {
      env.MEDIA_UPLOAD_MAX_BYTES = before;
    }
  });

  it('answers 413 to a streamed overflow behind a trusted proxy', async () => {
    const before = { trust: env.TRUST_PROXY, max: env.MEDIA_UPLOAD_MAX_BYTES };
    env.TRUST_PROXY = parseTrustProxy('1');
    const proxied = await buildApp({ logger: false, upstreamUrl: upstream.url });
    env.TRUST_PROXY = before.trust;
    try {
      const url = await proxied.listen({ port: 0, host: '127.0.0.1' });
      env.MEDIA_UPLOAD_MAX_BYTES = 2 * MIB;
      const res = await fetch(url + '/v1/12/media/upload', {
        method: 'POST',
        headers: { authorization: `Bearer ${writeKey}`, 'content-type': 'video/mp4', 'x-forwarded-for': '192.0.2.1' },
        body: Readable.from((function* () { for (let i = 0; i < 4; i++) yield Buffer.alloc(MIB); })()) as unknown as RequestInit['body'],
        duplex: 'half',
      } as RequestInit);
      expect(res.status).toBe(413);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('media_too_large');
    } finally {
      env.MEDIA_UPLOAD_MAX_BYTES = before.max;
      await proxied.close();
    }
  });

  it('answers 413 to a slow sender that keeps going past the limit', async () => {
    const before = { max: env.MEDIA_UPLOAD_MAX_BYTES, drain: overflowDrain.ms };
    env.MEDIA_UPLOAD_MAX_BYTES = MIB;
    overflowDrain.ms = 300;
    let trickle: NodeJS.Timeout | undefined;
    try {
      const answer = await new Promise<{ status?: number; body: string }>((resolve, reject) => {
        const req = request(base + '/v1/12/media/upload', {
          method: 'POST', headers: { ...bearer(writeKey), 'content-type': 'video/mp4', 'transfer-encoding': 'chunked' },
        }, (res) => {
          let body = '';
          res.on('data', (c: Buffer) => (body += c));
          res.on('end', () => resolve({ status: res.statusCode, body }));
          res.on('error', () => resolve({ status: res.statusCode, body }));
        });
        req.on('error', reject);
        req.write(Buffer.alloc(2 * MIB));
        trickle = setInterval(() => req.write(Buffer.alloc(1024)), 50);
        setTimeout(() => reject(new Error('no answer')), 5000).unref();
      });
      expect(answer.status).toBe(413);
      expect(JSON.parse(answer.body).error.code).toBe('media_too_large');
    } finally {
      clearInterval(trickle);
      env.MEDIA_UPLOAD_MAX_BYTES = before.max;
      overflowDrain.ms = before.drain;
    }
  });

  it('waits for a slow upstream store past fetch\'s default 300 s headers timeout', async () => {
    // Node's fetch stops waiting for response headers after its dispatcher's headersTimeout (300 s by default);
    // storing a 1 GiB upload upstream can take longer. Shrink that default to 200 ms (undici fires it within ~1 s) and store for 2 s.
    const key = Symbol.for('undici.globalDispatcher.1');
    const globals = globalThis as unknown as Record<symbol, { constructor: new (o: object) => unknown }>;
    const original = globals[key]!;
    const Agent = original.constructor;
    globals[key] = new Agent({ headersTimeout: 200 }) as never;
    upstream.state.uploadDelayMs = 2000;
    try {
      const res = await fetch(base + '/v1/12/media/upload', {
        method: 'POST',
        headers: { authorization: `Bearer ${writeKey}`, 'content-type': 'video/mp4' },
        body: Readable.from([Buffer.alloc(MIB, 7)]) as unknown as RequestInit['body'],
        duplex: 'half',
        dispatcher: new Agent({ headersTimeout: 0 }),
      } as RequestInit);
      expect(res.status).toBe(200);
      expect(last().body).toBe(digest(Buffer.alloc(MIB, 7)));
    } finally {
      globals[key] = original;
      upstream.state.uploadDelayMs = 0;
    }
  });

  it('answers a failed upstream upload safely and keeps no request body', async () => {
    upstream.state.uploadFails = true;
    try {
      const res = await app.inject({ method: 'POST', url: '/v1/12/media/upload',
        headers: { ...bearer(writeKey), 'content-type': 'audio/wav' }, payload: Buffer.from('RIFF-secret-bytes') });
      expect(res.statusCode).toBe(502);
      expect(res.body).not.toContain('RIFF');
      await waitForLogs([res.headers['x-request-id'] as string]);
      const { rows } = await pool.query('SELECT req_body FROM request_log WHERE id = $1', [res.headers['x-request-id']]);
      expect(String(rows[0].req_body ?? '')).not.toContain('RIFF');
    } finally {
      upstream.state.uploadFails = false;
    }
  });

  it('forwards upload status on the owning account only', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/12/media/uploads/u-1/status', headers: bearer(readKey) });
    expect(res.statusCode).toBe(200);
    expect(last().url).toBe('/of/media/uploads/u-1/status');
    expect(last().headers['x-of-proxy-account-id']).toBe('12');
    expect((await app.inject({ method: 'GET', url: '/v1/13/media/uploads/u-1/status', headers: bearer(limitedKey) })).statusCode).toBe(403);
  });
});

describe('keyed chat send budget', () => {
  // The upstream reads the chat before a keyed send, then sends: a send that times out answers 202 only after
  // both platform calls, past one request's UPSTREAM_TIMEOUT_MS (2 s here).
  const delayMs = Number(env.UPSTREAM_TIMEOUT_MS) * 1.5;
  let stub: ReturnType<typeof createHttpServer>;
  let slow: Awaited<ReturnType<typeof buildApp>>;
  beforeAll(async () => {
    stub = createHttpServer((req, res) => {
      setTimeout(() => {
        res.writeHead(202, { 'content-type': 'application/json' }).end('{"status":"uncertain"}');
      }, req.url === '/of/chats/1/messages' && req.method === 'POST' ? delayMs : 0);
    });
    await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
    slow = await buildApp({ logger: false, upstreamUrl: `http://127.0.0.1:${(stub.address() as { port: number }).port}` });
  });
  afterAll(async () => {
    await slow.close();
    await new Promise((resolve) => stub.close(resolve));
  });

  const send = (headers: Record<string, string>) => slow.inject({
    method: 'POST', url: '/v1/12/chats/1/messages', payload: '{"text":"hi"}',
    headers: { ...bearer(writeKey), 'content-type': 'application/json', ...headers },
  });

  it('waits for a keyed send past one request timeout, so a timed-out send answers 202 uncertain', async () => {
    const res = await send({ 'idempotency-key': 'budget-1' });
    expect(res.statusCode).toBe(202);
    expect(res.json().data).toEqual({ status: 'uncertain' });
  });

  it('waits past the upstream deadline that bounds every keyed send', () => {
    const py = readFileSync(new URL('../../../services/upstream/idempotency.py', import.meta.url), 'utf8');
    expect(Number(/^SEND_DEADLINE_S = (\d+)$/m.exec(py)?.[1]) * 1000).toBe(UPSTREAM_SEND_DEADLINE_MS);
  });

  it('keeps one request timeout for a send without a key', async () => {
    const res = await send({});
    expect(res.statusCode).toBe(504);
    expect(res.json().error.code).toBe('upstream_timeout');
  });
});

it('forwards range requests and raw media without JSON wrapping', async () => {
  const res = await app.inject({ method: 'GET', url: '/v1/12/media/download/77',
    headers: { ...bearer(readKey), range: 'bytes=1-2' } });
  expect(res.statusCode).toBe(206);
  expect(res.headers['content-range']).toBe('bytes 1-2/3');
  expect(res.rawPayload).toEqual(Buffer.from([0, 255]));
});
