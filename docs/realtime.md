# Realtime events (WebSocket)

`GET /v1/ws` is a WebSocket that streams the same events webhooks carry, as they happen. It uses the same `gk_`
API key as the REST API. Each frame body has the same shape as a webhook body. Frames are not signed, because the
socket itself is authenticated.

## Connecting

The key goes in the handshake. Browsers cannot set headers on a WebSocket, so the key travels as a subprotocol.
Offer **both** `bearer` and `bearer.<key>`. The gateway selects `bearer`, so the response header
`Sec-WebSocket-Protocol: bearer` never contains the key.

A key in a browser can be read by whoever uses that browser. For browser clients, use a `read` key limited to the
accounts the page needs, and never put a key in a public page. Server-side clients should send the key in the
`Authorization` header (below) instead of the subprotocol.

If a reverse proxy sits in front of the gateway, check its access logs. Some proxies record request headers, and
the `Sec-WebSocket-Protocol` header carries the key (Caddy's default log redaction does not cover it).

Browser:

```js
const ws = new WebSocket('wss://gateway.example.com/v1/ws', ['bearer', 'bearer.' + apiKey]);
ws.onmessage = (m) => {
  const frame = JSON.parse(m.data);
  if (frame.type === 'ready') return console.log('streaming accounts', frame.accountIds ?? 'all');
  console.log(frame.event, frame.account_id, frame.payload);
};
ws.onclose = (e) => console.log('closed', e.code, e.reason);
```

Node 22 or later (the global `WebSocket`) works the same way:

```js
const ws = new WebSocket(`wss://gateway.example.com/v1/ws?accountId=1001`, ['bearer', `bearer.${process.env.API_KEY}`]);
ws.addEventListener('message', (m) => console.log(JSON.parse(m.data)));
```

A client that can set headers, such as the `ws` package, may send `Authorization: Bearer <key>` instead and offer
no subprotocol:

```js
import WebSocket from 'ws';
const ws = new WebSocket('wss://gateway.example.com/v1/ws', { headers: { Authorization: `Bearer ${process.env.API_KEY}` } });
```

The gateway reads the subprotocol key only on a WebSocket upgrade. On any other request, an `Authorization`
header is the only way to send a key.

`?accountId=<id>` limits the socket to one account. Without it, the socket receives every account the key allows.
`?lastEventId=<seq>` resumes the stream (see [Resuming](#resuming)).

## Frames

Every frame is one JSON object in a text frame.

- First, once: `{"type":"ready","accountIds":[1001]}`. `accountIds` lists the accounts this socket receives: the
  `accountId` filter, otherwise the key's allowed accounts, or `null` for every account of the workspace.
- Then one frame per event, byte for byte the same JSON as a webhook delivery body (`event`, `account_id` as a
  string, `payload`; see [webhooks.md](webhooks.md#the-request)):

```json
{"event":"messages.received","account_id":"1001","payload":{"id":1002,"text":"hi","fromUser":{"id":1003}}}
```

Only `ready` and `gap` have a `type` key; an event frame has `event` instead. See [webhooks.md](webhooks.md#event-types) for
the event types.
Without `lastEventId`, frames carry no event id and no `X-OFAPI-Idempotency-Key`: the socket has no retries to
de-duplicate. Messages the
client sends are ignored. A client message larger than 4 KiB closes the socket (1009).

## Refusals

Every refusal happens before the upgrade, as a normal HTTP error with the usual
`{"error":{"code","message","requestId"}}` body. Refusals after the key was accepted (every row below except the
401s) are also written to the request log; a 401 has no key, so it has no workspace to log under.

| Status | Code | Why |
|---|---|---|
| 401 | `invalid_api_key` | Malformed, unknown or revoked key |
| 401 | `unauthorized` | No key at all, or the dashboard session (sockets take API keys only) |
| 400 | `invalid_subprotocol` | `bearer.<key>` was offered without `bearer` |
| 400 | `validation_error` | `accountId` is not a positive integer, or `lastEventId` is not a whole number from 0 |
| 403 | `account_not_allowed` | `accountId` is outside the key's allowed accounts |
| 409 | `team_not_linked` | The workspace is not linked to the upstream yet |
| 429 | `rate_limited` | The key's per-minute request limit (the handshake counts as one request) |
| 429 | `too_many_sockets` | The key already holds 5 open sockets |
| 503 | `realtime_unavailable` | This gateway has no event source (`UPSTREAM_WS_URL` unset, or `RUN_JOBS=false`) |

A browser does not expose the HTTP status of a refused handshake. It only reports an `error` and a close with code
1006. To see why a handshake was refused, repeat it with curl, which prints the status and the error body:

```sh
curl -i -H "Connection: Upgrade" -H "Upgrade: websocket" -H "Sec-WebSocket-Version: 13" \
  -H "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==" -H "Authorization: Bearer $API_KEY" \
  "https://gateway.example.com/v1/ws?accountId=1001"
```

Refusals after the key was accepted also appear in the request log.

## Close codes

| Code | Reason | Meaning | What to do |
|---|---|---|---|
| 1001 | `shutdown` | The gateway is restarting | Reconnect with backoff |
| 1011 | `replay_failed` | The resume replay could not be read (e.g. the database is down) | Reconnect with backoff, same `lastEventId` |
| 1013 | `slow_consumer` | More than 1 MiB of frames were waiting for the client to read them, or more than 1,000 frames or 1 MiB of live events piled up while a resume replay ran | Read faster, then reconnect (with `lastEventId` to resume) |
| 4401 | `invalid_api_key` | The key was revoked or deleted | Do not reconnect with this key |
| 4401 | `team_not_linked` | The workspace was unlinked | Do not reconnect until it is linked again |
| 4403 | `account_not_allowed` | The `accountId` filter is no longer in the key's allowed accounts | Reconnect without it, or with an allowed account |

The gateway checks every open socket's key every 15 seconds, so revoking a key, editing its allowed accounts or
unlinking the workspace takes effect within 15 seconds, even on an idle socket. On a socket without an `accountId`
filter, an allowed-accounts edit is applied in place. The socket stays open, delivers only the new set, and its
`ready.accountIds` value is not re-sent. The gateway pings each socket every 15 seconds and drops one that did not
answer the previous ping. Browsers and Node answer pings on their own.

## Delivery: at most once

The socket delivers each event at most once. Events that happen while a client is disconnected, or that are dropped
for a slow client, are not sent on the socket later, unless the client reconnects with `lastEventId` (below). Read
them back from the replay route below, or resync from the REST API, for example
`GET /v1/{account}/chats/{chat_id}/messages`. If you need retries, use [webhooks](webhooks.md). They are retried with
backoff.

## Resuming

Connect with `?lastEventId=<seq>`, the `seq` of the last event frame the client handled (or a `next` from
`GET /v1/events`; `0` starts at the oldest retained event). After `ready`, the socket sends the retained events after
that `seq`, exactly as `GET /v1/events` would list them for the same key and `accountId` filter, then live events.
Every event frame on a resumed socket is a `GET /v1/events` item, with its `seq`:

```json
{"seq":813,"id":"evt_…","ts":"2026-12-21T10:00:01.000Z","event":"messages.received","account_id":"1001","payload":{"…":"…"}}
```

- Events come in `seq` order with no event twice: the replay ends at the newest event stored when the socket
  connected, and live events that arrive meanwhile are held and sent after it. Events that keep arriving never delay
  the switch to live. A live copy of an event the replay already sent is dropped. Save the `seq` of each frame you
  handle and pass it on the next connect.
- When events after the cursor may be missing (the cursor's event or a later one is past payload retention, gone,
  not readable by the key, or the cursor is past the newest event), a gap frame comes before the events that follow:
  `{"type":"gap","after":812,"next":815}`. `after` is the cursor the gap starts at; `next` is safe to save once the
  gap is handled. It never passes an event frame that follows (it is one below the next event's `seq`), so a client
  that disconnects right after the gap does not skip it. A reconnect from `next` may get the gap again. Resync from the
  REST API as for `gap: true` on `GET /v1/events`.
- Before sending replayed or held live events, the socket reads the key, its allowed accounts and the workspace's
  ownership again (once per page of 100 events, and again after waiting for a slow client). An event of an account
  the key no longer allows, or the workspace no longer owns, is not sent; the socket closes with 4401 or 4403 as the
  15 s check would.
- Payload numbers keep their exact literals (for example integers above 2^53) on replayed and live frames alike.
- `upstream.*` events are live only: on a resumed socket they keep the plain frame (no `seq`) and are not replayed.
- Live events held during the replay are capped at 1,000 frames or 1 MiB; past that the socket closes with 1013, and
  the client resumes again from its last `seq`.
- The dashboard's event stream (`GET /api/webhooks/stream`, Server-Sent Events) resumes the same way: each stored
  event's frame has `id: <seq>`, so the browser sends `Last-Event-ID` when it reconnects, and the stream replays the
  events after it (with `event: gap` frames, `data: {"after","next"}`, `id: <next>`) before going live. A malformed
  `Last-Event-ID` is ignored, and the stream starts live.

## Replay: `GET /v1/events`

```
GET /v1/events?after=<seq>&limit=<n>&accountId=<id>
Authorization: Bearer <api key>
```

Returns the workspace's stored events with a sequence number above `after`, oldest first:

```json
{
  "events": [
    { "seq": 812, "id": "evt_…", "ts": "2026-12-21T10:00:00.000Z", "event": "messages.received",
      "account_id": "1001", "payload": { "…": "…" } }
  ],
  "gap": false,
  "next": 812
}
```

- `seq` is assigned when the gateway commits the event, so it follows commit order, not the event's `ts` or `id`.
  An event that arrives late (an older `ts`) still gets a higher `seq` than every event already listed. Save `next`
  and pass it as `after` on the next call. `after=0` (the default) starts at the oldest retained event.
- `limit` is 1 to 500, default 100. A page also ends before the event whose payload would take it past 16 MiB, but
  always lists at least one event. A page cut by either means more may follow; `next` never skips an event.
- Events are listed for the workspace that owned the account when the event arrived **and** still owns it now, and
  only for accounts the key may use (its allowed accounts, or the `accountId` filter, which must be one of them).
  Events for accounts no workspace owned are not stored. `upstream.*` events are not stored, so they are not replayed.
- `payload` is the event's `data`, stored as received (`\u0000` included) and kept for `EVENT_PAYLOAD_RETENTION_DAYS`
  days (default 7) after the gateway stored it, not after its `ts`, so a late event is listed like any other; an
  hourly job then clears it. Events past that window are not listed, whether or not the job has run yet.
  `EVENT_RETENTION_DAYS` (the ledger) must be at least `EVENT_PAYLOAD_RETENTION_DAYS`, or the API does not start, and
  the ledger cleanup never deletes an event whose payload is still kept.
- Replay answers are never stored in the request log, whatever `LOG_BODIES` says.
- `gap: true` means events after your cursor may be missing from this answer: the cursor is past the newest event
  the key can read (`next` is then that event's `seq`; continue from it), an event after it in your scope is past
  payload retention, or the cursor's own event is gone, past retention or not readable by the key (another
  workspace's or a non-allowed account's), whether or not newer events follow. A cursor from another `accountId`
  filter of the same key stays valid. Each answer is read from one consistent snapshot. Resync from the REST API,
  then continue from `next`: it moves past the missing events. When `next` is itself past retention (nothing newer
  is retained), later calls keep answering `gap: true` until a newer event is listed; continue from that `next`.
- A JSON `null` payload is returned as `null`, and a string payload stays a string (`"123"` is not `123`). Integers
  past 2^53 (`9007199254740993`) are returned as received, not rounded; parse them with a big-number-safe JSON reader.
- API keys (any scope) and the owner's dashboard session can read it; members get `403 owner_only`. The workspace
  must be linked (`409 team_not_linked`). A bad `after` or `limit` is `400`.

Replay reads only what the gateway stored. After a short upstream disconnect the gateway fetches the events it missed
from the upstream's in-memory replay (see [webhooks.md](webhooks.md#event-types)), but events that
never reached it (the gateway was down, the upstream restarted or no longer held them, or the ledger insert still
failed after three retries) are absent from replay. The gateway cannot detect losses during its own downtime.
For gaps detected while running, the gateway logs
`upstream event gap: events may be missing` instead and counts it in `GET /healthz` (`upstreamEvents.gaps`, see
[webhooks.md](webhooks.md#event-types)).

## Request log

Each socket session is one request log row: `GET /v1/ws` with status `101`, the handshake time as its duration,
the redacted request headers and query, and the `accountId` filter. When the socket closes, the row gets the bytes
sent (`resp_bytes`) and the close reason as `error_code`. Session length is not stored. Neither the `Authorization`
header nor `Sec-WebSocket-Protocol` is ever stored.

- `error_code` holds the gateway's close reason from the table above, or `pong_timeout`.
- A shutdown, and any close the client starts, leave it empty, whatever close code the client sent. The exception is
  a connection that drops without a close (1006), which is `connection_lost`.
- A client message over 4 KiB also shows up as `connection_lost`.
- If the gateway crashes, open sessions keep `resp_bytes` 0 and an empty `error_code`.

## Limits

- The 15-second check needs the database. While the database is unreachable, the check does nothing: revocations,
  allowed-account edits and unlinks wait until it is back. Pings stop with it.
- A socket stops counting toward the key's 5-socket limit as soon as the gateway closes it, even if a slow consumer
  (1013) is still draining its last frames.

## Tenancy

Each account belongs to one workspace (the one that connected it; `account_workspace`). An event reaches only that
workspace's sockets, webhooks and dashboard; an event of an account no workspace owns reaches none. `?accountId=` of
another workspace's account is `403 account_not_allowed`. A key's allowed accounts (and the `accountId` filter) narrow
what one socket receives within the workspace.
