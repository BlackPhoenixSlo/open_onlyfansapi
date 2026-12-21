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
Send raw bytes with the correct Content-Type, up to 25 MiB. The same endpoint accepts images and video.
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

## Send to a list or multiple fans

`POST /v1/{account}/mass-messaging` accepts userIds, userLists or both. Exclude lists via excludedLists.
Use exactly one delivery choice. Omit sendNow for scheduled delivery. No delivery choice returns 422.

```json
{"text":"Thanks for joining!","userIds":[123,456],"sendNow":true}
```

```json
{"text":"New this week","userLists":["fans"],"excludedLists":[789],"scheduledDate":"2030-05-04T10:00:00Z"}
```

A successful queue request does not confirm delivery. Check the queue before retrying an ambiguous send.

## Live events and reconnects

Use [webhooks](webhooks.md) or [/v1/ws](realtime.md). Count transactions.new once, even when the same
payment also triggers a tip, renewal or unlock event. Reconcile against transaction history after downtime.
On accounts.session_expired pause writes, ask the creator to reconnect the same account through Accounts,
then verify the account status and resume on accounts.reconnected. Never automatically replay uncertain sends.
There is no guaranteed reconnect interval or guarantee that a separate embedded browser stays signed in.
