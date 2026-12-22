import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { db, pool } from '../src/db/index.js';
import { connectSession } from '../src/db/schema.js';
import { accountOwner, claimAccount } from '../src/modules/accounts/ownership.js';
import { startFakeUpstream } from './fake-upstream.js';
import { bearer, createKey, dashboard, linkTeam, ORIGIN, resetDb, signUp, waitForLogs } from './helpers.js';

const TOKEN = process.env.UPSTREAM_TOKEN!;
const upstream = await startFakeUpstream(TOKEN, []);
const logs: string[] = [];
const app = await buildApp({
  upstreamUrl: upstream.url,
  logStream: { write: (line) => logs.push(line) },
});

let linked: Awaited<ReturnType<typeof signUp>>;
let other: Awaited<ReturnType<typeof signUp>>;
let unlinked: Awaited<ReturnType<typeof signUp>>;
let writeKey: string;
let readKey: string;
let sandboxKey: string;
let otherWriteKey: string;

const csrfHeaders = { origin: ORIGIN, 'x-dashboard': '1' };

beforeAll(async () => {
  await resetDb();
  linked = await signUp(app, 'connect@example.test');
  other = await signUp(app, 'connect-other@example.test', { linked: true });
  unlinked = await signUp(app, 'connect-unlinked@example.test');
  await linkTeam(linked.teamId);
  writeKey = (await createKey(app, linked.cookie, { scope: 'write' })).secret;
  readKey = (await createKey(app, linked.cookie, { scope: 'read' })).secret;
  sandboxKey = (await createKey(app, linked.cookie, { scope: 'write', sandbox: true })).secret;
  otherWriteKey = (await createKey(app, other.cookie, { scope: 'write' })).secret;
});

afterAll(async () => {
  await app.close();
  await upstream.close();
  await pool.end();
});

const tokenFromUrl = (url: string) => new URL(url).pathname.split('/').pop()!;

describe('POST /v1/connect-sessions & lifecycle', () => {
  it('mints a hosted connect URL with a write API key, previews without secrets, drives browser login to done, and claims the account', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/v1/connect-sessions',
      headers: bearer(writeKey),
      payload: {
        backend: 'browserbase',
        proxyLabel: 'proxy two',
        redirectUrl: 'https://crm.example.test/callback',
        externalId: 'creator-42',
      },
    });
    expect(createRes.statusCode).toBe(201);
    const { session, url } = createRes.json() as { session: { id: string; status: string }; url: string };
    expect(session).toMatchObject({
      id: expect.stringMatching(/^cs_/),
      status: 'pending',
      backend: 'browserbase',
      proxyLabel: 'proxy two',
      redirectUrl: 'https://crm.example.test/callback',
      externalId: 'creator-42',
      accountId: null,
      username: null,
    });
    const token = tokenFromUrl(url);
    expect(token).toMatch(/^cs_/);

    // Public preview hides proxyLabel and workspace internals, works with no session cookie or API key.
    const previewRes = await app.inject({ method: 'GET', url: `/api/connect/${token}` });
    expect(previewRes.statusCode).toBe(200);
    expect(previewRes.json()).toMatchObject({
      id: session.id,
      status: 'pending',
      backend: 'browserbase',
      hasProxy: true,
      redirectUrl: 'https://crm.example.test/callback',
      externalId: 'creator-42',
    });
    expect(previewRes.body).not.toContain('proxy two');

    // Start requires CSRF headers (the hosted page sends them from APP_URL, even inside an iframe).
    const noCsrf = await app.inject({
      method: 'POST',
      url: `/api/connect/${token}/start`,
      payload: { email: 'creator@example.test', password: 'hosted-secret-pw' },
    });
    expect(noCsrf.statusCode).toBe(403);
    expect(noCsrf.json().error.code).toBe('csrf_failed');

    const startRes = await app.inject({
      method: 'POST',
      url: `/api/connect/${token}/start`,
      headers: csrfHeaders,
      payload: { email: 'creator@example.test', password: 'hosted-secret-pw' },
    });
    expect(startRes.statusCode).toBe(200);
    expect(startRes.body).not.toContain('hosted-secret-pw');
    const { jobId } = startRes.json() as { jobId: string; streamToken: string };
    const upstreamStart = upstream.requests.filter((r) => r.url === '/login/browser/start').at(-1)!;
    expect(upstreamStart.headers['x-login-principal']).toBe(linked.teamId);
    expect(JSON.parse(upstreamStart.body!)).toEqual({
      email: 'creator@example.test',
      password: 'hosted-secret-pw',
      backend: 'browserbase',
      proxy_label: 'proxy two',
    });

    // First poll: typing + liveViewUrl. Second poll: done → account claimed + connect session completed.
    const poll1 = await app.inject({ method: 'GET', url: `/api/connect/${token}/jobs/${jobId}` });
    expect(poll1.statusCode).toBe(200);
    expect(poll1.json()).toMatchObject({ state: 'typing', liveViewUrl: 'https://live.example.invalid/sess-1' });

    const poll2 = await app.inject({ method: 'GET', url: `/api/connect/${token}/jobs/${jobId}` });
    expect(poll2.statusCode).toBe(200);
    expect(poll2.json()).toMatchObject({ state: 'done', accountId: 2002, username: 'browser_acct' });
    expect((await accountOwner(2002))?.teamId).toBe(linked.teamId);

    // CRM can verify completion server-side via GET /v1/connect-sessions/:id (even with a read-only key).
    const statusRes = await app.inject({
      method: 'GET',
      url: `/v1/connect-sessions/${session.id}`,
      headers: bearer(readKey),
    });
    expect(statusRes.statusCode).toBe(200);
    expect(statusRes.json().session).toMatchObject({
      id: session.id,
      status: 'connected',
      accountId: 2002,
      username: 'browser_acct',
    });

    // Single-use: starting again on a connected token is rejected with 410.
    const reuse = await app.inject({
      method: 'POST',
      url: `/api/connect/${token}/start`,
      headers: csrfHeaders,
      payload: { email: 'creator@example.test', password: 'pw' },
    });
    expect(reuse.statusCode).toBe(410);
    expect(reuse.json().error.code).toBe('connect_session_closed');

    // Password never lands in request_log, and the raw connect token is redacted from Fastify logs.
    const logged = await app.inject({ method: 'GET', url: '/v1/accounts', headers: bearer(writeKey) });
    await waitForLogs([String(logged.headers['x-request-id'])]);
    const { rows } = await pool.query(`SELECT id FROM request_log r WHERE r::text LIKE '%hosted-secret-pw%'`);
    expect(rows).toEqual([]);
    expect(logs.join('\n')).not.toContain(token);
  });

  it('enforces scope, sandbox gate, linked workspace, proxy ownership, workspace isolation, and revocation', async () => {
    // Read-only key, sandbox key, unlinked workspace, and foreign proxy are rejected.
    expect(
      (await app.inject({ method: 'POST', url: '/v1/connect-sessions', headers: bearer(readKey), payload: {} })).statusCode,
    ).toBe(403);
    expect(
      (await app.inject({ method: 'POST', url: '/v1/connect-sessions', headers: bearer(sandboxKey), payload: {} })).json().error.code,
    ).toBe('sandbox_unsupported');
    expect(
      (await app.inject({ method: 'POST', url: '/v1/connect-sessions', headers: dashboard(unlinked.cookie), payload: {} })).json().error.code,
    ).toBe('team_not_linked');
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/v1/connect-sessions',
          headers: bearer(writeKey),
          payload: { proxyLabel: 'acct-1001' },
        })
      ).statusCode,
    ).toBe(403);

    // Reject javascript: redirect URLs.
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/v1/connect-sessions',
          headers: bearer(writeKey),
          payload: { redirectUrl: 'javascript:alert(1)' },
        })
      ).statusCode,
    ).toBe(400);

    // Create two sessions to test isolation, OTP/retry/cancel, and revocation.
    const s1 = (
      await app.inject({ method: 'POST', url: '/v1/connect-sessions', headers: bearer(writeKey), payload: {} })
    ).json();
    const s2 = (
      await app.inject({ method: 'POST', url: '/v1/connect-sessions', headers: bearer(writeKey), payload: {} })
    ).json();
    const t1 = tokenFromUrl(s1.url);
    const t2 = tokenFromUrl(s2.url);

    // Other workspace cannot read or revoke s1.
    expect(
      (await app.inject({ method: 'GET', url: `/v1/connect-sessions/${s1.session.id}`, headers: bearer(otherWriteKey) })).statusCode,
    ).toBe(404);
    expect(
      (await app.inject({ method: 'DELETE', url: `/v1/connect-sessions/${s1.session.id}`, headers: bearer(otherWriteKey) })).statusCode,
    ).toBe(404);

    // Start a job on s1; s2 cannot touch s1's job.
    const { jobId } = (
      await app.inject({
        method: 'POST',
        url: `/api/connect/${t1}/start`,
        headers: csrfHeaders,
        payload: { email: 'retry@x.test', password: 'pw' },
      })
    ).json();
    expect((await app.inject({ method: 'GET', url: `/api/connect/${t2}/jobs/${jobId}` })).statusCode).toBe(403);

    // Retry + cancel work on s1.
    const retry = await app.inject({
      method: 'POST',
      url: `/api/connect/${t1}/jobs/${jobId}/retry`,
      headers: csrfHeaders,
      payload: { mode: 'fill' },
    });
    expect(retry.statusCode).toBe(200);
    const cancel = await app.inject({
      method: 'POST',
      url: `/api/connect/${t1}/jobs/${jobId}/cancel`,
      headers: csrfHeaders,
    });
    expect(cancel.json().state).toBe('cancelled');

    // Revoking s2 blocks future starts and shows revoked in preview.
    const rev = await app.inject({
      method: 'DELETE',
      url: `/v1/connect-sessions/${s2.session.id}`,
      headers: bearer(writeKey),
    });
    expect(rev.statusCode).toBe(204);
    expect((await app.inject({ method: 'GET', url: `/api/connect/${t2}` })).json().status).toBe('revoked');
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/connect/${t2}/start`,
          headers: csrfHeaders,
          payload: { email: 'a@b.test', password: 'pw' },
        })
      ).statusCode,
    ).toBe(410);
  });

  it('rejects expired sessions on start and turns a conflicting account claim into an error state', async () => {
    const expired = (
      await app.inject({ method: 'POST', url: '/v1/connect-sessions', headers: bearer(writeKey), payload: {} })
    ).json();
    await db
      .update(connectSession)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(connectSession.id, expired.session.id));
    const expiredToken = tokenFromUrl(expired.url);
    expect((await app.inject({ method: 'GET', url: `/api/connect/${expiredToken}` })).json().status).toBe('expired');
    const startExpired = await app.inject({
      method: 'POST',
      url: `/api/connect/${expiredToken}/start`,
      headers: csrfHeaders,
      payload: { email: 'a@b.test', password: 'pw' },
    });
    expect([startExpired.statusCode, startExpired.json().error.code]).toEqual([410, 'connect_session_expired']);

    // Account 3003 owned by linked; other workspace's connect session must error instead of stealing it.
    await claimAccount(linked.teamId, 3003);
    const otherSess = (
      await app.inject({ method: 'POST', url: '/v1/connect-sessions', headers: bearer(otherWriteKey), payload: {} })
    ).json();
    const otherToken = tokenFromUrl(otherSess.url);
    const { jobId } = (
      await app.inject({
        method: 'POST',
        url: `/api/connect/${otherToken}/start`,
        headers: csrfHeaders,
        payload: { email: 'taken@x.test', password: 'pw' },
      })
    ).json();
    expect((await app.inject({ method: 'GET', url: `/api/connect/${otherToken}/jobs/${jobId}` })).json().state).toBe('typing');
    const conflict = await app.inject({ method: 'GET', url: `/api/connect/${otherToken}/jobs/${jobId}` });
    expect(conflict.statusCode).toBe(200);
    expect(conflict.json()).toMatchObject({ state: 'error', accountId: 3003 });
    expect((await accountOwner(3003))?.teamId).toBe(linked.teamId);
    // Session remains pending (not falsely marked connected).
    const after = await app.inject({
      method: 'GET',
      url: `/v1/connect-sessions/${otherSess.session.id}`,
      headers: bearer(otherWriteKey),
    });
    expect(after.json().session.status).toBe('pending');
  });
});
