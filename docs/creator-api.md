# Connect a CRM to the gateway

Run the [self-hosted stack](../deploy/hostinger.md) with its bundled upstream and event socket.
In **Accounts → Connect account**, connect one creator you have permission to manage. Create a key limited
to that account. Use read scope for previews and write scope for uploads and sends. Keep it on your server.
Check `GET /v1/accounts` and use the numeric account ID in every path below. The default limit is 120 requests
per minute per key. Respect 429 and Retry-After.

## Preview and download

`GET /v1/{account}/media/download/{media_id}?variant=preview` returns the bytes of an available vault file.
Choose thumb, squarePreview, preview, full or source. For a chat gallery item, append
`&chat_id=123&limit=20&offset=0` using the same page as the gallery. Team members need vault access and
also chats access for chat media. The gateway looks up the file under the selected account. It accepts no
caller-supplied URL and does not decrypt protected media. A missing variant returns 404.
Use a single Range header such as `Range: bytes=0-4194303` for video. Each response is limited to 25 MiB.

## Upload and send a recording

Record with the desktop client's microphone controls, preview locally, then upload after confirmation.
The [browser example](record-voice.mjs) exports startVoiceNote. Call `const stop = await startVoiceNote()`
on Record and `const wav = await stop()` on Stop to get a mono WAV Blob. It stops at ten minutes.
Pass the Blob to your CRM backend. Prefer WAV, MP3 or Ogg. Browser MP4 and WebM recordings can require conversion to WAV before upload.
Send raw bytes with the correct Content-Type, up to `MEDIA_UPLOAD_MAX_BYTES` (default 1 GiB; larger answers 413 `media_too_large`).
The body is streamed to a temp file, never held in memory, and the file is deleted when the upload ends
(one a crash left behind goes when the upstream restarts). The same endpoint accepts images and video.
See the generated /docs for MIME types. Do not send a multipart wrapper.

```sh
curl --fail-with-body "$BASE/v1/$ACCOUNT/media/upload" \
  -H "Authorization: Bearer $API_KEY" -H "Content-Type: audio/wav" --data-binary @voice.wav
```

On success, pass the whole `data.send_with` array as `mediaFiles` in the JSON body of
`POST /v1/{account}/chats/{chat_id}/messages` with `text` set to an empty string for audio alone.
Keep the upload and send on the same creator. A duplicate returns its existing media ID.
A new file returns a conversion claim. Upload alone does not publish, send or permanently save the file.
The upload events identify the operation by upload_id (payload.id). Completion means accepted for processing.
The response and the `media_uploads.processing` event carry `upload_id`. `GET /v1/{account}/media/uploads/{upload_id}/status`
returns `status` `processing`, `completed` (with `media_id`) or `failed` (with an `error` code), only for the
account that uploaded it; any other account gets 404 `upload_not_found`. Statuses live in memory: an upstream
restart forgets them (404), and only the latest 1000 finished ones are kept (one still processing is never dropped).
An upload that would leave the upstream's volume with less than 1 GiB free answers 507 `insufficient_storage`; retry later.
At most 4 uploads are stored to OnlyFans at once. The rest wait as `processing`.
The upstream rechecks the account before storage. If its connection changed, the upload fails with 409 `account_changed`.
The POST answers only when storing has ended, so its response is the outcome. To see `upload_id` while it is
still processing, or after a dropped connection, listen for `media_uploads.processing` events.

## Save to the vault without messaging a fan

**Publication risk.** The platform has no direct save operation in this integration. For a fresh claim only,
`POST /v1/{account}/media/vault` accepts `media` set to the first element of `data.send_with` and requires
`allowTemporaryScheduledPost` set to true. Use this only with the creator's explicit approval. It schedules
a temporary post 30 days ahead, reads its media ID and deletes the post. On success use `data.media_id`.
An existing numeric ID needs no save.

If a request fails or times out, check scheduled posts immediately for “Temporary vault upload” and
remove any leftover before it publishes. Check the vault before repeating the request. The upstream
retries deletion of known temporary post IDs while the account is connected. If creation returned no ID,
the upstream logs a reminder and the operator must check the queue. Persist the upstream data volume.
Do not disconnect the account with cleanup outstanding.

## Reply to a message or send a GIF

`POST /v1/{account}/chats/{chat_id}/messages` takes two optional fields. `replyToMessageId` (a positive integer)
quotes that message of the chat above the new one. `giphyId` sends a GIF picked from `GET /v1/{account}/giphy/search`
or `GET /v1/{account}/giphy/trending`, beside the text; set `text` to an empty string for the GIF alone. Both are
part of the request an `Idempotency-Key` compares, so the same key with another reply target or GIF is a conflict.

```json
{"text":"","giphyId":"<id from giphy.search>","replyToMessageId":123456}
```

## Send to a list or multiple fans

`POST /v1/{account}/mass-messaging` accepts userIds, userLists or both. On create and edit, use `excludedLists` only with list audiences and empty or omitted `userIds`.
Combining exclusions with explicit recipients or excluding the built-in `fans` or `following` lists returns 422
because the platform may ignore those exclusions.
Use exactly one delivery choice. Omit sendNow for scheduled delivery. No delivery choice returns 422.

```json
{"text":"Thanks for joining!","userIds":[123,456],"sendNow":true}
```

```json
{"text":"New this week","userLists":["fans"],"excludedLists":[789],"scheduledDate":"2030-05-04T10:00:00Z"}
```

A successful queue request does not confirm delivery. Check the queue before retrying an ambiguous send.

On create, set `onlineOnly` to true to reach only the fans in that audience who are online when it sends. It defaults to false.

`PUT /v1/{account}/mass-messaging/{id}` (or `PATCH`) edits or reschedules a scheduled message in place and keeps its ID.
Send the whole message: text, a future `scheduledDate` with an offset, `price`, `mediaFiles`, `previews`,
`lockedText`, every audience field: `userIds`, `userLists`, `excludedLists` (each may be `[]`, but `userIds` or
`userLists` must list someone) and `onlineOnly`, and `replaceAudience: true`. Nothing is kept from the old message,
so a missing field returns 422 instead of making a paid message free.
**The edit replaces the whole audience.** The old message's targeting is never read or kept: the platform does not
show its filters, and the edit sends none, so a filter on the old message (such as online-only) is dropped and the
message goes to every fan you list. `replaceAudience` must be `true` to confirm this; anything else returns 422.
`onlineOnly` must be false: online-only targeting on an edit is not verified, so true returns 422.
`scheduledDate` is `YYYY-MM-DDTHH:MM[:SS[.ffffff]]` with `Z` or a `±HH:MM` offset; other forms return 422.
An edit never sends at once: `sendNow` or a past date returns 422. It never cancels or recreates the message.
If the platform refuses, the error is returned and nothing else is sent.

On create and edit, `mediaFiles` takes positive integer media IDs or upload claims from `data.send_with`, `previews`
takes positive integer media IDs, `price` is a number of 0 or more (sent on as a decimal, so `5` goes out as `5.0`)
and `lockedText` is a boolean. Strings,
booleans, zero or negative IDs and a negative or string price return 422 and nothing is sent. Upload claim fields
sent as `null` are left out.

```json
{"text":"Moved to Sunday","userIds":[],"userLists":["fans"],"excludedLists":[],"onlineOnly":false,"price":0,"mediaFiles":[],"previews":[],"lockedText":false,"scheduledDate":"2030-05-05T10:00:00Z","replaceAudience":true}
```

## Retry a send safely

Send an `Idempotency-Key` header (1–255 visible ASCII characters, e.g. a UUID) on
`POST /v1/{account}/chats/{chat_id}/messages` or `POST /v1/{account}/mass-messaging`. A retry with the same key
and the same request returns the first result and does not send again. Keys are scoped to the creator and your
workspace, and a completed key and its result are kept for 24 hours, then deleted; after that the key is free again.
Bodies are compared as they would be forwarded, so an explicit `null` can differ from an omitted field.
A keyed chat message send reads the chat before it sends, so allow it about 65 seconds to answer. The service
ends it within 60 seconds: if that time runs out before the message leaves, it answers 504, nothing was sent and the
same key may send again. A retry of an `uncertain` send answers within that time too: if the chat is slow to read it
answers `uncertain` and the service keeps reading.

| Answer | Meaning |
| --- | --- |
| 202, `data.status` `uncertain` | A chat message send timed out or broke in transit, so it may have been sent. It is never sent again. The service reads the chat on its own about every 30 seconds (never sends) until the outcome is known or the account's connection or proxy changes, so the result is stored without a retry; a retry with the same key and body also reads the chat and answers the sent message once exactly one matching message of the account (same text, price and locked-text flag, and the same quoted message and GIF: a reply matches only a message whose `replyToMessage.id` is the `replyToMessageId` sent, a GIF only one with the same `giphyId`, and a send with neither only a message with neither) appears after the send started, no other key claims it and no other send that would look the same in that chat (same text as the chat shows it, so `hi` and `<p>hi</p>` count as the same, same price, locked-text flag, reply target and GIF; previews do not count, since a free send drops them), with or without a key, was sent around the same time. If history could have omitted the reply target or GIF of another send, that send also blocks confirmation. Once two distinct unclaimed matches are observed, even across incomplete reads, the send is never matched, even if one is later unsent. A chat read that fails answers `uncertain` again. A match read after the 10 minutes ran out is not used. A send with media or previews is never matched, since the chat does not show which files were sent: it stays `uncertain` until it turns `unknown`. |
| 202, `data.status` `unknown` | No unique matching message was found within 10 minutes of the first request (it turns `unknown` then even without a retry), or the account was disconnected meanwhile. A send is also never matched when the service restarted, or took over 1,000 chat sends without a key for the account, within 10 minutes before it: an identical send it no longer knows of could be the message found. The outcome stays unknown and the key never sends; check the chat before sending with a new key. |
| 409 `idempotency_conflict` | The key was used with another target or body. Use a new key. |
| 409 `idempotency_in_progress` | The first request with this key is still running. Retry later with the same key. |
| 409 `idempotency_uncertain` | The first request failed (a platform error of any status, a mass-messaging failure in transit) or the service restarted mid-send, so its outcome is unknown. The key never sends again; check the chat or queue before sending with a new key. |
| 409 `idempotency_completed` | The first request with this key succeeded, but its stored result was dropped when the account was disconnected. Do not send again; the 24-hour window still applies. |
| 409 `account_disconnected` | The account was disconnected while the request started. Nothing was sent and the key is still free; retry with the same key. |
| 400 `invalid_idempotency_key` | The header is empty, too long or not visible ASCII. |

Once a request with a key starts, the key never sends again: only a success is replayed, and any failure answers `idempotency_uncertain`, `uncertain` or `unknown` from then on. The one exception is a failure that provably happened before anything left the service (the proxy refused the connection, or the chat could not be read before sending): it answers the error, and the same key with the same body may send again. Keys and their outcomes survive a disconnect and reconnect of the account. Without the header every request sends.

## Live events and reconnects

Use [webhooks](webhooks.md) or [/v1/ws](realtime.md). Count transactions.new once, even when the same
payment also triggers a tip, renewal or unlock event. Reconcile against transaction history after downtime.
On accounts.session_expired pause writes, ask the creator to reconnect the same account through Accounts,
then verify the account status and resume on accounts.reconnected. Never automatically replay uncertain sends.
There is no guaranteed reconnect interval or guarantee that a separate embedded browser stays signed in.
