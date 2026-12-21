from __future__ import annotations

import re
import uuid
from datetime import UTC, datetime
from typing import Annotated, Literal
from urllib.parse import urlsplit

from curl_cffi import requests
from fastapi import APIRouter, Header, Query, Request, Response
from pydantic import BaseModel, ConfigDict, StrictBool
from starlette.concurrency import run_in_threadpool

import events
import media_upload
import vault_save
from deps import ApiError, Client
from routes.chats import UploadClaim
from routes.shape import page_items

router = APIRouter(prefix="/of", tags=["of-api"])
LIMIT = 25 * 1024 * 1024
TYPES = {
    "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif",
    "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm",
    "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/wav": "wav", "audio/ogg": "ogg",
    "audio/webm": "webm",
}
Variant = Literal["thumb", "squarePreview", "preview", "full", "source"]
BINARY = {"schema": {"type": "string", "format": "binary"}}
DOWNLOAD = {200: {"content": {"application/octet-stream": BINARY}}, 206: {"description": "Partial content"}}


@router.post("/media/upload", operation_id="media.upload", openapi_extra={
    "requestBody": {"required": True, "content": {mime: BINARY for mime in TYPES}},
})
async def upload_media(request: Request, client: Client):
    """Upload raw media (25 MiB max). Pass send_with as mediaFiles when sending a message."""
    mime = request.headers.get("content-type", "").split(";")[0].strip().lower()
    if mime not in TYPES:
        raise ApiError(415, "unsupported_media_type")
    data = bytearray()
    async for chunk in request.stream():
        if len(data) + len(chunk) > LIMIT:
            raise ApiError(413, "media_too_large")
        data.extend(chunk)
    if not data:
        raise ApiError(422, "empty_media")
    upload_id = str(uuid.uuid4())
    payload = {"id": upload_id, "size": len(data), "content_type": mime}
    try:
        result = await run_in_threadpool(media_upload.upload, client, bytes(data), "upload." + TYPES[mime], mime)
    except Exception:
        publish_upload(request, client, "failed", payload)
        raise
    publish_upload(request, client, "completed", {**payload, "media_id": result["media_id"]})
    return {**result, "upload_id": upload_id}


def publish_upload(request, client, status, payload):
    request.app.state.supervisor.hub.publish(events.event(
        "media_uploads." + status, int(client.user_id), payload["id"], events.iso(datetime.now(UTC)), payload))


def _download(client, item, variant, byte_range):
    if not isinstance(item, dict) or item.get("canView") is False or item.get("isDrm") or item.get("drm"):
        raise ApiError(404, "media_unavailable")
    files = item.get("files") or {}
    file = files.get(variant) or {}
    url = file.get("url") if isinstance(file, dict) else None
    if not isinstance(url, str):
        raise ApiError(404, "variant_unavailable")
    parsed = urlsplit(url)
    if parsed.scheme != "https" or not re.fullmatch(r"cdn[0-9]*\.onlyfans\.com", parsed.netloc):
        raise ApiError(502, "unexpected_media_origin")
    headers = {}
    if byte_range:
        if not re.fullmatch(r"bytes=(?:[0-9]+-[0-9]*|-[0-9]+)", byte_range):
            raise ApiError(416, "invalid_range")
        headers["Range"] = byte_range
    with (
        requests.Session(proxy=client.proxy_url, trust_env=False) as session,
        session.stream("GET", url, headers=headers, allow_redirects=False, timeout=20) as res,
    ):
        if res.status_code not in (200, 206):
            raise ApiError(res.status_code if res.status_code in (403, 404, 416) else 502, "media_unavailable")
        mime = res.headers.get("content-type", "").split(";")[0].lower()
        if mime not in TYPES and mime != "application/octet-stream":
            raise ApiError(502, "unexpected_media_type")
        data = bytearray()
        for chunk in res.iter_content():
            if len(data) + len(chunk) > LIMIT:
                raise ApiError(413, "request_smaller_range")
            data.extend(chunk)
        result = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"}
        for key in ("accept-ranges", "content-range"):
            if key in res.headers:
                result[key] = res.headers[key]
        return Response(bytes(data), res.status_code, result, mime)


@router.get("/media/download/{media_id}", operation_id="media.download",
            response_class=Response, responses=DOWNLOAD)
def download(client: Client, media_id: int, variant: Variant = "preview",
             chat_id: Annotated[int, Query(ge=0)] = 0,
             offset: Annotated[int, Query(ge=0)] = 0, limit: Annotated[int, Query(ge=1, le=100)] = 20,
             byte_range: Annotated[str | None, Header(alias="Range")] = None):
    """Read a vault variant, or specify chat_id and the gallery page containing the media. Max 25 MiB per range."""
    if not chat_id:
        return _download(client, client.vault_media_by_id(media_id), variant, byte_range)
    page = client.chat_media(chat_id, limit=limit, offset=offset, skip_users="all")
    for row in page_items(page) or []:
        for item in row.get("media") or [row]:
            if item.get("id") == media_id:
                return _download(client, item, variant, byte_range)
    raise ApiError(404, "media_unavailable")


class VaultSave(BaseModel):
    model_config = ConfigDict(extra="forbid")
    media: UploadClaim
    allowTemporaryScheduledPost: StrictBool


@router.post("/media/vault", operation_id="media.vault.store")
def save_to_vault(client: Client, body: VaultSave):
    """Uses a temporary post scheduled 30 days ahead. Failed cleanup can publish it. Check the queue on error."""
    if not body.allowTemporaryScheduledPost:
        raise ApiError(422, "temporary_post_consent_required")
    return vault_save.save(client, body.media.model_dump(exclude_unset=True))
