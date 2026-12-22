import { finished, Readable, Transform } from 'node:stream';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { appOrigin, env } from '../../env.js';
import { AppError } from '../../lib/errors.js';
import { assertTeamLinked } from '../../lib/team-link.js';
import { assertWriteScope } from '../../plugins/actor.js';
import { assertAccountAllowed } from '../accounts/ownership.js';
import { isPassthrough, proxyFeature } from './feature-gate.js';
import { sandboxRespond } from './sandbox.js';

const ENCODED_SEPARATOR = /%2f|%5c|\\/i;
const MAX_ACCOUNT_ID = 2_147_483_647;
const FORWARDED_RESPONSE_HEADERS = new Set(['content-type', 'x-of-cache', 'retry-after']);
/** `application/json` or any `+json` type, with or without parameters. */
export const JSON_TYPE = /^application\/([\w.+-]+\+)?json\s*(;|$)/i;

/** The `{account}` path segment as an id, or null. Account ids are int4 (upstream and `request_log.account_id`). */
export function parseAccountId(segment: string): number | null {
  if (!/^\d{1,10}$/.test(segment)) return null;
  const id = Number(segment);
  return id <= MAX_ACCOUNT_ID ? id : null;
}

/** How long a refused upload's rest is read and dropped before the answer is sent anyway. */
export const overflowDrain = { ms: 30_000 };

const tooLarge = () => new AppError(413, 'media_too_large', 'The upload is larger than MEDIA_UPLOAD_MAX_BYTES');

/**
 * `source` passed through, failing with 413 once more than `limit` bytes have arrived; a client abort fails it too.
 * `source` is never destroyed early: that drops the socket the 413 is written to (and `request.ip`).
 */
function capped(source: Readable, limit: number): Readable {
  let seen = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      seen += chunk.length;
      callback(seen > limit ? tooLarge() : null, chunk);
    },
  });
  finished(source, (err) => err && counter.destroy(err));
  // Read by the upstream call (`errored`), also when it fails before anything consumes the stream.
  counter.on('error', () => {});
  // The rest of a refused upload is read and dropped: closing on unread bytes resets the socket, and the client
  // loses the answer. The route closes the connection after its answer.
  counter.on('close', () => {
    if (source.readableEnded) return;
    source.unpipe(counter);
    source.resume();
  });
  return source.pipe(counter);
}

const invalidPath = () => new AppError(400, 'invalid_path', 'The path contains a disallowed segment');

/**
 * Splits the raw request URL `/v1/{account}/<rest>?<query>` into the account id and `/<rest>?<query>`,
 * which the upstream adapter maps to `/of/<rest>?<query>`. Works on the undecoded URL: encoded separators
 * and dot segments are rejected.
 */
export function resolveUpstream(rawUrl: string): { accountId: number; path: string } {
  const q = rawUrl.indexOf('?');
  const path = q === -1 ? rawUrl : rawUrl.slice(0, q);
  const query = q === -1 ? '' : rawUrl.slice(q);
  const m = /^\/v1\/([^/]+)(\/.*)?$/.exec(path);
  const accountId = m ? parseAccountId(m[1]!) : null;
  if (!m || accountId === null) throw new AppError(404, 'not_found', 'Unknown account or route');
  const rest = m[2] ?? '/';
  if (ENCODED_SEPARATOR.test(rest)) throw invalidPath();
  for (const segment of rest.split('/')) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      throw invalidPath();
    }
    if (decoded === '.' || decoded === '..') throw invalidPath();
  }
  return { accountId, path: `${rest}${query}` };
}

/** An `x-next-page` value the wrapper accepts: a path on this account (`/…`), never `//host…` or a full URL. */
const NEXT_PAGE = /^\/(?!\/)/;

/** Whether `body` is exactly one JSON value (whitespace around it allowed; a BOM is not). Validation only. */
function isJson(body: Buffer): boolean {
  try {
    JSON.parse(body.toString('utf8'));
    return true;
  } catch {
    return false;
  }
}

/**
 * The named-route response wrapper (plan-v5 §2.2): `{"data":<body>,"_meta":{}}`, plus `"_pagination":{"next_page":…}`
 * when the upstream marked a next page. Built by splicing the upstream bytes, so the body is never re-encoded (the
 * upstream client has already decoded any content-encoding). Returns null (forward unchanged) for the passthrough,
 * non-2xx, 204, non-JSON content types, and bodies that are not one complete JSON value (including empty ones).
 */
export function wrapResponse(
  res: { status: number; headers: Headers; body: Buffer },
  rest: string,
  accountId: number,
): Buffer | null {
  if (res.status < 200 || res.status > 299 || res.status === 204 || isPassthrough(rest)) return null;
  if (!JSON_TYPE.test(res.headers.get('content-type') ?? '') || !isJson(res.body)) return null;
  const nextPage = res.headers.get('x-next-page');
  const pagination =
    nextPage !== null && NEXT_PAGE.test(nextPage)
      ? `,"_pagination":{"next_page":${JSON.stringify(`${appOrigin}/v1/${accountId}${nextPage}`)}}`
      : '';
  return Buffer.concat([Buffer.from('{"data":'), res.body, Buffer.from(`,"_meta":{}${pagination}}`)]);
}

/** `ALL /v1/:account/*` → upstream `/of/*`, for a linked workspace that owns the account, scoped by `x-of-proxy-account-id`. */
export default async function proxyRoutes(app: FastifyInstance) {
  // Forward JSON bodies verbatim (and allow empty ones).
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => done(null, body));

  // Upload bodies stay a stream all the way to the upstream: memory is bounded whatever the size.
  app.addContentTypeParser(/^(image|audio|video)\//i, (req, payload, done) => {
    if (req.method !== 'POST' || !/^\/v1\/\d+\/media\/upload$/.test(req.raw.url ?? req.url)) {
      return done(new AppError(415, 'unsupported_media_type', 'Use POST /media/upload for binary files'));
    }
    if (req.actor.sandbox) return done(new AppError(403, 'sandbox_unsupported', 'The sandbox does not fake uploads'));
    if (Number(req.headers['content-length']) > env.MEDIA_UPLOAD_MAX_BYTES) return done(tooLarge());
    done(null, payload);
  });

  // A team member needs the feature of the route's first path segment (feature-gate.ts).
  const member = (request: FastifyRequest) => proxyFeature(resolveUpstream(request.raw.url ?? request.url).path);
  app.all('/:account/*', { config: { member, sandbox: true } }, async (request, reply) => {
    const { actor } = request;
    const { accountId, path } = resolveUpstream(request.raw.url ?? request.url);
    await assertTeamLinked(actor.teamId);
    assertWriteScope(actor, request.method);
    if (actor.sandbox) {
      const idempotencyKey = request.headers['idempotency-key'];
      const data = await sandboxRespond(actor, {
        accountId,
        method: request.method,
        path,
        body: request.body,
        idempotencyKey: typeof idempotencyKey === 'string' ? idempotencyKey : undefined,
      });
      return reply.type('application/json').send(`{"data":${JSON.stringify(data)},"_meta":{}}`);
    }
    await assertAccountAllowed(actor, accountId);

    if (actor.role === 'member' && !actor.features.includes('chats') && proxyFeature(path) === 'vault' &&
        new URLSearchParams(path.slice(path.indexOf('?') + 1)).has('chat_id')) {
      throw new AppError(403, 'feature_not_allowed', 'Chat media requires chats permission');
    }
    const headers: Record<string, string> = {
      'x-request-id': request.id,
      accept: request.headers.accept ?? 'application/json',
    };
    const cache = request.headers['x-of-cache'];
    if (typeof cache === 'string') headers['x-of-cache'] = cache;
    const idempotencyKey = request.headers['idempotency-key'];
    if (typeof idempotencyKey === 'string') {
      headers['idempotency-key'] = idempotencyKey;
      headers['x-of-idempotency-scope'] = `team:${actor.teamId}`;
    }
    const download = /^\/media\/download\/\d+(?:\?|$)/.test(path);
    if (download && request.headers.range) headers.range = request.headers.range;
    const body = request.body instanceof Readable ? capped(request.body, env.MEDIA_UPLOAD_MAX_BYTES) : Buffer.isBuffer(request.body) ? request.body :
      typeof request.body === 'string' && request.body.length > 0 && request.method !== 'GET' && request.method !== 'HEAD'
        ? request.body
        : undefined;
    if (body) headers['content-type'] = request.headers['content-type'] ?? 'application/json';

    const res = await app.upstream.forward({ accountId, path, method: request.method, headers, body }).catch(async (err: unknown) => {
      // Answered once the rest is dropped (capped): an answer before the body ends stalls or resets the connection.
      // A sender still going after overflowDrain gets the answer anyway, on a connection closed after it.
      if (body instanceof Readable) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([
          new Promise((done) => finished(request.raw, done)),
          new Promise((done) => (timer = setTimeout(done, overflowDrain.ms))),
        ]);
        clearTimeout(timer);
        if (!request.raw.readableEnded) reply.header('connection', 'close');
      }
      throw err;
    });
    reply.status(res.status);
    // `x-next-page` is read by wrapResponse and, like content-length, never forwarded (Fastify sets the length).
    res.headers.forEach((value, key) => {
      if (download && ['content-range', 'accept-ranges', 'cache-control', 'x-content-type-options'].includes(key)) reply.header(key, value);
      if (FORWARDED_RESPONSE_HEADERS.has(key) || key.startsWith('x-ratelimit-')) reply.header(key, value);
    });
    return reply.send(wrapResponse(res, path, accountId) ?? res.body);
  });
}
