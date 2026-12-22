import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { db, pool } from '../src/db/index.js';
import { connectSession } from '../src/db/schema.js';
import { accountOwner, claimAccount } from '../src/modules/accounts/ownership.js';
import { deleteConnectSecrets, getConnectSecrets } from '../src/modules/connect/secrets.js';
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
const BB = { browserbaseApiKey: 'bb_live_byo_secret_key', browserbaseProjectId: 'proj_byo_123' };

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
  it('requires BYO Browserbase credentials for backend=browserbase, forwards them on start, wipes them on completion, and never logs or persists them', async () => {
    // Missing both, missing projectId, missing apiKey, or passing them with backend=local are all rejected.
    for (const bad of [
      {},
      { browserbaseApiKey: BB.browserbaseApiKey },
      { browserbaseProjectId: BB.browserbaseProjectId },
      { backend: 'local', ...BB },
      { ...BB, proxyLabel: 'proxy two', proxy: 'http://u:p@203.0.113.10:8080' },
    ]) {
      const r = await app.inject({ method: 'POST', url: '/v1/connect-sessions', headers: bearer(writeKey), payload: bad });
      expect(r.statusCode).toBe(400);
      expect(r.json().error.code).toBe('validation_error');
    }

    const createRes = await app.inject({
      method: 'POST',
      url: '/v1/connect-sessions',
      headers: bearer(writeKey),
      payload: {
        backend: 'browserbase',
        ...BB,
        proxyLabel: 'proxy two',
        redirectUrl: 'https://crm.example.test/callback',
        externalId: 'creator-42',
      },
    });
    expect(createRes.statusCode).toBe(201);
    expect(createRes.body).not.toContain(BB.browserbaseApiKey);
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

    // Public preview hides proxyLabel, Browserbase credentials, and workspace internals.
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
    expect(previewRes.body).not.toContain(BB.browserbaseApiKey);
    expect(previewRes.body).not.toContain(BB.browserbaseProjectId);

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
    expect(startRes.body).not.toContain(BB.browserbaseApiKey);
    const { jobId } = startRes.json() as { jobId: string; streamToken: string };
    const upstreamStart = upstream.requests.filter((r) => r.url === '/login/browser/start').at(-1)!;
    expect(upstreamStart.headers['x-login-principal']).toBe(linked.teamId);
    expect(JSON.parse(upstreamStart.body!)).toEqual({
      email: 'creator@example.test',
      password: 'hosted-secret-pw',
      backend: 'browserbase',
      browserbase_api_key: BB.browserbaseApiKey,
      browserbase_project_id: BB.browserbaseProjectId,
      proxy_label: 'proxy two',
    });

    // First poll: typing + liveViewUrl. Second poll: done → account claimed + connect session completed + secrets wiped.
    const poll1 = await app.inject({ method: 'GET', url: `/api/connect/${token}/jobs/${jobId}` });
    expect(poll1.statusCode).toBe(200);
    expect(poll1.json()).toMatchObject({ state: 'typing', liveViewUrl: 'https://live.example.invalid/sess-1' });

    const poll2 = await app.inject({ method: 'GET', url: `/api/connect/${token}/jobs/${jobId}` });
    expect(poll2.statusCode).toBe(200);
    expect(poll2.json()).toMatchObject({ state: 'done', accountId: 2002, username: 'browser_acct' });
    expect((await accountOwner(2002))?.teamId).toBe(linked.teamId);
    expect(getConnectSecrets(session.id)).toBeUndefined();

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

    // Neither OF password, Browserbase key, nor connect token lands in request_log, connect_session, or Fastify logs.
    const logged = await app.inject({ method: 'GET', url: '/v1/accounts', headers: bearer(writeKey) });
    await waitForLogs([String(logged.headers['x-request-id'])]);
    const { rows: logHits } = await pool.query(
      `SELECT id FROM request_log r WHERE r::text LIKE '%hosted-secret-pw%' OR r::text LIKE $1 OR r::text LIKE $2`,
      [`%${BB.browserbaseApiKey}%`, `%${token}%`],
    );
    expect(logHits).toEqual([]);
    const { rows: csHits } = await pool.query(`SELECT id FROM connect_session c WHERE c::text LIKE $1`, [`%${BB.browserbaseApiKey}%`]);
    expect(csHits).toEqual([]);
    expect(logs.join('\n')).not.toContain(token);
    expect(logs.join('\n')).not.toContain(BB.browserbaseApiKey);
  });

  it('supports inline proxy without pre-registering in the dashboard and never falls back to host Browserbase env if ephemeral secrets are gone', async () => {
    const INLINE_PROXY = 'http://puser:inline-proxy-secret@203.0.113.10:8080';
    const created = (
      await app.inject({
        method: 'POST',
        url: '/v1/connect-sessions',
        headers: bearer(writeKey),
        payload: { backend: 'browserbase', ...BB, proxy: INLINE_PROXY },
      })
    ).json();
    const token = tokenFromUrl(created.url);
    expect((await app.inject({ method: 'GET', url: `/api/connect/${token}` })).json().hasProxy).toBe(true);

    const startRes = await app.inject({
      method: 'POST',
      url: `/api/connect/${token}/start`,
      headers: csrfHeaders,
      payload: { email: 'inline@example.test', password: 'pw' },
    });
    expect(startRes.statusCode).toBe(200);
    const upstreamStart = upstream.requests.filter((r) => r.url === '/login/browser/start').at(-1)!;
    expect(JSON.parse(upstreamStart.body!)).toEqual({
      email: 'inline@example.test',
      password: 'pw',
      backend: 'browserbase',
      browserbase_api_key: BB.browserbaseApiKey,
      browserbase_project_id: BB.browserbaseProjectId,
      proxy: INLINE_PROXY,
    });
    const { rows: proxyInDb } = await pool.query(`SELECT id FROM connect_session c WHERE c::text LIKE '%inline-proxy-secret%'`);
    expect(proxyInDb).toEqual([]);

    // Simulated server restart wipes ephemeral secrets: session becomes expired (410) and NEVER falls back to host env.
    deleteConnectSecrets(created.session.id);
    expect((await app.inject({ method: 'GET', url: `/api/connect/${token}` })).json().status).toBe('expired');
    expect(
      (await app.inject({ method: 'GET', url: `/v1/connect-sessions/${created.session.id}`, headers: bearer(readKey) })).json().session.status,
    ).toBe('expired');
    const afterRestart = await app.inject({
      method: 'POST',
      url: `/api/connect/${token}/start`,
      headers: csrfHeaders,
      payload: { email: 'inline@example.test', password: 'pw' },
    });
    expect([afterRestart.statusCode, afterRestart.json().error.code]).toEqual([410, 'connect_session_expired']);
  });

  it('enforces scope, sandbox gate, linked workspace, proxy ownership, workspace isolation, and revocation', async () => {
    expect(
      (await app.inject({ method: 'POST', url: '/v1/connect-sessions', headers: bearer(readKey), payload: BB })).statusCode,
    ).toBe(403);
    expect(
      (await app.inject({ method: 'POST', url: '/v1/connect-sessions', headers: bearer(sandboxKey), payload: BB })).json().error.code,
    ).toBe('sandbox_unsupported');
    expect(
      (await app.inject({ method: 'POST', url: '/v1/connect-sessions', headers: dashboard(unlinked.cookie), payload: BB })).json().error.code,
    ).toBe('team_not_linked');
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/v1/connect-sessions',
          headers: bearer(writeKey),
          payload: { ...BB, proxyLabel: 'acct-1001' },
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
          payload: { ...BB, redirectUrl: 'javascript:alert(1)' },
        })
      ).statusCode,
    ).toBe(400);

    // Create two sessions (one browserbase, one local without BB creds) to test isolation, retry, cancel, and revocation.
    const s1 = (
      await app.inject({ method: 'POST', url: '/v1/connect-sessions', headers: bearer(writeKey), payload: BB })
    ).json();
    const s2 = (
      await app.inject({ method: 'POST', url: '/v1/connect-sessions', headers: bearer(writeKey), payload: { backend: 'local' } })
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

    // Revoking s1 wipes its ephemeral secrets; revoking s2 blocks future starts and shows revoked in preview.
    expect(
      (await app.inject({ method: 'DELETE', url: `/v1/connect-sessions/${s1.session.id}`, headers: bearer(writeKey) })).statusCode,
    ).toBe(204);
    expect(getConnectSecrets(s1.session.id)).toBeUndefined();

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
      await app.inject({ method: 'POST', url: '/v1/connect-sessions', headers: bearer(writeKey), payload: BB })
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
      await app.inject({ method: 'POST', url: '/v1/connect-sessions', headers: bearer(otherWriteKey), payload: BB })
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
