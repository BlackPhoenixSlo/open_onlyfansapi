import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { pipeline, Readable } from 'node:stream';
import type { FastifyReply } from 'fastify';
import { AppError } from './errors.js';

export type UpstreamResponse = { status: number; ok: boolean; headers: Headers; body: Buffer };

/** Sends the upstream's status, content type and body unchanged. */
export function passThrough(reply: FastifyReply, res: UpstreamResponse) {
  return reply
    .status(res.status)
    .header('content-type', res.headers.get('content-type') ?? 'application/json')
    .send(res.body);
}

export type ForwardRequest = {
  accountId: number;
  /** `/<rest>?<query>` taken from the raw URL; the proxy has already rejected dot segments and encoded separators. */
  path: string;
  method: string;
  /** Allow-listed by the proxy: never the client's `authorization`, `cookie` or `host`. */
  headers: Record<string, string>;
  /** A Readable is an upload, streamed with backpressure and a longer timeout. */
  body?: string | Buffer | Readable;
};

/** Upload timeout: a 1 GiB body at ~1.2 MB/s, plus the upstream's storage round trip. */
const STREAM_TIMEOUT_MS = 15 * 60_000;
/** The upstream ends a keyed send by this deadline (`idempotency.SEND_DEADLINE_S`): it reads the chat before it
 * sends, so its 202 `uncertain` can come after more than one platform call. */
export const UPSTREAM_SEND_DEADLINE_MS = 60_000;
const KEYED_SEND = /^\/chats\/\d+\/messages(\?|$)/;

export interface Upstream {
  /** `GET {origin}/of-accounts` → JSON array of account rows (whitelisted by `modules/accounts`). */
  listAccounts(requestId: string): Promise<UpstreamResponse>;
  /** `POST {origin}/session/bootstrap` with a JSON `{ curl, nickname?, proxy_url? }` body (it carries live OF cookies). */
  bootstrapSession(body: string, requestId: string): Promise<UpstreamResponse>;
  /** `PATCH {origin}/of-accounts/{id}` with a JSON `{ nickname?, proxy? }` body → the updated account row. */
  updateAccount(id: number, body: string, requestId: string): Promise<UpstreamResponse>;
  /** `DELETE {origin}/of-accounts/{id}` → 204 once the session is deleted and the account's pump stopped, or 404. */
  deleteAccount(id: number, requestId: string): Promise<UpstreamResponse>;
  /** `GET {origin}/proxies` → JSON array of proxy entries with their traffic stats (never a password). */
  listProxies(requestId: string): Promise<UpstreamResponse>;
  /** `POST {origin}/proxies` with a JSON `{ label, url }` body → the new (unbound) entry, or 409 `proxy_exists`. */
  createProxy(body: string, requestId: string): Promise<UpstreamResponse>;
  /** `POST {origin}/proxies/bulk` with a JSON `{ text, scheme? }` body → `{ added, errors }` (never a password). */
  bulkProxies(body: string, requestId: string): Promise<UpstreamResponse>;
  /** `POST {origin}/proxies/{label}/probe` → the entry with its fresh egress IP, or 502 `proxy_error`. */
  probeProxy(label: string, requestId: string): Promise<UpstreamResponse>;
  /** `POST {origin}/login/browser/start` (`x-login-principal: <teamId>`) → `{ jobId, streamToken, ... }`. */
  startBrowserLogin(body: string, principal: string, requestId: string): Promise<UpstreamResponse>;
  /** `GET {origin}/login/browser/{jobId}` (`x-login-principal`) → the job snapshot; 404 no such job, 403 another principal's. */
  browserLoginStatus(jobId: string, principal: string, requestId: string): Promise<UpstreamResponse>;
  /** `POST {origin}/login/browser/{jobId}/input` (`x-login-principal`) with a JSON input event. */
  browserLoginInput(jobId: string, body: string, principal: string, requestId: string): Promise<UpstreamResponse>;
  /** `POST {origin}/login/browser/{jobId}/otp` (`x-login-principal`) with a JSON `{ code }` → the job snapshot. */
  browserLoginOtp(jobId: string, body: string, principal: string, requestId: string): Promise<UpstreamResponse>;
  /** `POST {origin}/login/browser/{jobId}/retry` (`x-login-principal`) with a JSON `{ mode? }` → the job snapshot. */
  browserLoginRetry(jobId: string, body: string, principal: string, requestId: string): Promise<UpstreamResponse>;
  /** `POST {origin}/login/browser/{jobId}/cancel` (`x-login-principal`) → the job snapshot. */
  cancelBrowserLogin(jobId: string, principal: string, requestId: string): Promise<UpstreamResponse>;
  /** The raw (unbuffered) SSE response for `GET {origin}/login/browser/{jobId}/stream?token=…`, to pipe to the client. */
  browserLoginStream(jobId: string, token: string): Promise<Response>;
  /** `{method} {origin}/of{path}` with `x-of-proxy-account-id: {accountId}`. */
  forward(req: ForwardRequest): Promise<UpstreamResponse>;
  /** `GET {origin}/docs/json` → OpenAPI 3 document. It is optional: without it the gateway serves its own routes only. */
  openapi(): Promise<UpstreamResponse>;
}

/**
 * Client for the upstream service. It is the only module that knows the upstream's paths and credential, and it
 * does no database access. Every call sends `authorization: Bearer ${token}` and uses `redirect: 'manual'`.
 * `url` is reduced to its origin, so any path in it is ignored.
 */
export function createUpstream(opts: { url: string; token: string; timeoutMs: number }): Upstream {
  const origin = new URL(opts.url).origin;

  /**
   * Buffers the response body, so the timeout covers the whole exchange.
   * Network failure → 502 `upstream_unavailable`, timeout (headers or body) → 504 `upstream_timeout`.
   */
  async function request(
    url: URL,
    init: { method?: string; headers?: Record<string, string>; body?: string | Buffer | Readable; timeoutMs?: number } = {},
  ): Promise<UpstreamResponse> {
    const stream = init.body instanceof Readable ? init.body : null;
    try {
      if (stream) return await send(url, { ...init.headers, authorization: `Bearer ${opts.token}` }, init.method ?? 'POST', stream);
      const res = await fetch(url, {
        method: init.method ?? 'GET',
        headers: { ...init.headers, authorization: `Bearer ${opts.token}` },
        body: Buffer.isBuffer(init.body) ? new Uint8Array(init.body) : init.body,
        redirect: 'manual',
        signal: AbortSignal.timeout(init.timeoutMs ?? (Buffer.isBuffer(init.body) ? Math.max(opts.timeoutMs, 180_000) : opts.timeoutMs)),
      });
      return { status: res.status, ok: res.ok, headers: res.headers, body: Buffer.from(await res.arrayBuffer()) };
    } catch (err) {
      // `errored` also holds a 413 raised before the request started, e.g. while the route was authorizing.
      const streamError = stream?.errored;
      stream?.destroy();
      if (streamError instanceof AppError) throw streamError;
      if (err instanceof Error && (err.name === 'TimeoutError' || (err.cause as Error | undefined)?.name === 'TimeoutError')) {
        throw new AppError(504, 'upstream_timeout', 'The upstream did not respond in time');
      }
      throw new AppError(502, 'upstream_unavailable', 'The upstream is unreachable');
    }
  }

  /**
   * An upload over node:http, not fetch: fetch stops waiting for response headers after 300 s, and the upstream
   * answers only once it has stored the whole file. Redirects are not followed.
   */
  function send(url: URL, headers: Record<string, string>, method: string, body: Readable): Promise<UpstreamResponse> {
    return new Promise((resolve, reject) => {
      const signal = AbortSignal.timeout(Math.max(opts.timeoutMs, STREAM_TIMEOUT_MS));
      const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, { method, headers, signal }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => {
          const out = new Headers();
          for (const [key, value] of Object.entries(res.headers)) {
            for (const v of Array.isArray(value) ? value : value === undefined ? [] : [value]) out.append(key, v);
          }
          const status = res.statusCode ?? 502;
          resolve({ status, ok: status >= 200 && status < 300, headers: out, body: Buffer.concat(chunks) });
        });
      });
      req.on('error', reject);
      pipeline(body, req, (err) => err && reject(err));
    });
  }

  return {
    listAccounts: (requestId) =>
      request(new URL('/of-accounts', origin), { headers: { accept: 'application/json', 'x-request-id': requestId } }),
    bootstrapSession: (body, requestId) =>
      request(new URL('/session/bootstrap', origin), {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json', 'x-request-id': requestId },
        body,
      }),
    updateAccount: (id, body, requestId) =>
      request(new URL(`/of-accounts/${id}`, origin), {
        method: 'PATCH',
        headers: { accept: 'application/json', 'content-type': 'application/json', 'x-request-id': requestId },
        body,
      }),
    deleteAccount: (id, requestId) =>
      request(new URL(`/of-accounts/${id}`, origin), {
        method: 'DELETE',
        headers: { accept: 'application/json', 'x-request-id': requestId },
      }),
    listProxies: (requestId) =>
      request(new URL('/proxies', origin), { headers: { accept: 'application/json', 'x-request-id': requestId } }),
    createProxy: (body, requestId) =>
      request(new URL('/proxies', origin), {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json', 'x-request-id': requestId },
        body,
      }),
    bulkProxies: (body, requestId) =>
      request(new URL('/proxies/bulk', origin), {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json', 'x-request-id': requestId },
        body,
      }),
    startBrowserLogin: (body, principal, requestId) =>
      request(new URL('/login/browser/start', origin), {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'x-login-principal': principal,
          'x-request-id': requestId,
        },
        body,
      }),
    browserLoginStatus: (jobId, principal, requestId) =>
      request(new URL(`/login/browser/${encodeURIComponent(jobId)}`, origin), {
        headers: { accept: 'application/json', 'x-login-principal': principal, 'x-request-id': requestId },
      }),
    browserLoginInput: (jobId, body, principal, requestId) =>
      request(new URL(`/login/browser/${encodeURIComponent(jobId)}/input`, origin), {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'x-login-principal': principal,
          'x-request-id': requestId,
        },
        body,
      }),
    browserLoginOtp: (jobId, body, principal, requestId) =>
      request(new URL(`/login/browser/${encodeURIComponent(jobId)}/otp`, origin), {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'x-login-principal': principal,
          'x-request-id': requestId,
        },
        body,
      }),
    browserLoginRetry: (jobId, body, principal, requestId) =>
      request(new URL(`/login/browser/${encodeURIComponent(jobId)}/retry`, origin), {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'x-login-principal': principal,
          'x-request-id': requestId,
        },
        body,
      }),
    cancelBrowserLogin: (jobId, principal, requestId) =>
      request(new URL(`/login/browser/${encodeURIComponent(jobId)}/cancel`, origin), {
        method: 'POST',
        headers: { accept: 'application/json', 'x-login-principal': principal, 'x-request-id': requestId },
      }),
    // Not buffered: the SSE body is piped straight to the dashboard. No timeout — the stream is long-lived.
    browserLoginStream: (jobId, token) =>
      fetch(new URL(`/login/browser/${encodeURIComponent(jobId)}/stream?token=${encodeURIComponent(token)}`, origin), {
        headers: { accept: 'text/event-stream', authorization: `Bearer ${opts.token}` },
      }),
    probeProxy: (label, requestId) =>
      request(new URL(`/proxies/${encodeURIComponent(label)}/probe`, origin), {
        method: 'POST',
        headers: { accept: 'application/json', 'x-request-id': requestId },
      }),
    forward: async ({ accountId, path, method, headers, body }) => {
      const url = new URL(`/of${path}`, origin);
      if (!url.pathname.startsWith('/of/')) {
        throw new AppError(400, 'invalid_path', 'The path contains a disallowed segment');
      }
      const keyedSend = method === 'POST' && headers['idempotency-key'] !== undefined && KEYED_SEND.test(path);
      return request(url, {
        method,
        headers: { ...headers, 'x-of-proxy-account-id': String(accountId) },
        body,
        timeoutMs: keyedSend ? Math.max(opts.timeoutMs, UPSTREAM_SEND_DEADLINE_MS) + 5_000 : undefined,
      });
    },
    openapi: () => request(new URL('/docs/json', origin), { headers: { accept: 'application/json' } }),
  };
}
