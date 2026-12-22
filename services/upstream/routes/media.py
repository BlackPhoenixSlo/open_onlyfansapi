from __future__ import annotations

import os
import re
import shutil
import tempfile
import threading
import time
import uuid
from collections import OrderedDict
from datetime import UTC, datetime
from pathlib import Path
from typing import Annotated, Literal
from urllib.parse import urlsplit

import anyio
from curl_cffi import requests
from fastapi import APIRouter, Header, Query, Request, Response
from pydantic import BaseModel, ConfigDict, StrictBool

import config
import events
import media_upload
import vault_save
from deps import ApiError, Client, account_client
from routes.chats import UploadClaim
from routes.shape import page_items

router = APIRouter(prefix="/of", tags=["of-api"])
LIMIT = 25 * 1024 * 1024
UPLOAD_LIMIT = int(os.environ.get("MEDIA_UPLOAD_MAX_BYTES") or 1024 ** 3)
UPLOAD_DIR = config.STATE_DIR / "uploads"
MAX_TRACKED = 1000
STALE_PART_S = 24 * 3600
WRITE_CHUNK = 1024 * 1024
MIN_FREE_BYTES = 1024 ** 3
# Stores and disk writes have their own limits: they never take the default thread pool that sync routes share.
_STORES = anyio.CapacityLimiter(4)
_DISK = anyio.CapacityLimiter(8)
_WRITE_LOCK = threading.Lock()
_uploads: OrderedDict[tuple[int | None, str], dict] = OrderedDict()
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
    """Upload raw media (MEDIA_UPLOAD_MAX_BYTES, default 1 GiB). Pass send_with as mediaFiles when sending a message."""
    mime = request.headers.get("content-type", "").split(";")[0].strip().lower()
    if mime not in TYPES:
        raise ApiError(415, "unsupported_media_type")
    declared = request.headers.get("content-length", "")
    if declared.isdigit() and int(declared) > UPLOAD_LIMIT:
        raise ApiError(413, "media_too_large")
    if declared.isdigit():
        await anyio.to_thread.run_sync(_room, int(declared), limiter=_DISK)
    path, size = await spool(request.stream(), UPLOAD_LIMIT)
    try:
        if not size:
            raise ApiError(422, "empty_media")
        upload_id = str(uuid.uuid4())
        payload = {"id": upload_id, "size": size, "content_type": mime}
        account, key = int(client.user_id), (_account(request.headers.get("x-of-proxy-account-id")), upload_id)
        state = {"status": "processing", "size": size, "content_type": mime, "media_id": None}
        _track(key, state)
        publish_upload(request, account, "processing", payload)
        def store():
            current = account_client(request, request.headers.get("x-of-proxy-account-id"))
            if current is not client:
                raise ApiError(409, "account_changed")
            return media_upload.upload(current, path, "upload." + TYPES[mime], mime)

        try:
            result = await anyio.to_thread.run_sync(store, limiter=_STORES)
            state.update(status="completed", media_id=result["media_id"])
        except BaseException as e:
            state.update(status="failed", error=e.code if isinstance(e, ApiError) else "upload_failed")
            _track(key, state)
            publish_upload(request, account, "failed", payload)
            raise
        _track(key, state)
        publish_upload(request, account, "completed", {**payload, "media_id": result["media_id"]})
        return {**result, "upload_id": upload_id}
    finally:
        path.unlink(missing_ok=True)


async def spool(stream, limit: int) -> tuple[Path, int]:
    """Write `stream` to a private temp file under the state dir (never RAM-backed /tmp); 413 past `limit`,
    507 when the volume would keep less than MIN_FREE_BYTES. Disk work runs off the event loop."""
    fd, name = await anyio.to_thread.run_sync(_open_part, limiter=_DISK)
    path, size, buf = Path(name), 0, bytearray()
    try:
        with os.fdopen(fd, "wb") as f:
            async for chunk in stream:
                size += len(chunk)
                if size > limit:
                    raise ApiError(413, "media_too_large")
                buf += chunk
                if len(buf) >= WRITE_CHUNK:
                    await anyio.to_thread.run_sync(_write, f, buf, limiter=_DISK)
                    buf = bytearray()
            if buf:
                await anyio.to_thread.run_sync(_write, f, buf, limiter=_DISK)
    except BaseException:
        path.unlink(missing_ok=True)
        raise
    return path, size


def _open_part() -> tuple[int, str]:
    sweep_parts(STALE_PART_S)
    return tempfile.mkstemp(suffix=".part", dir=UPLOAD_DIR)


def _room(size: int) -> None:
    """Every spool checks the volume's real free space, so concurrent uploads together keep the headroom."""
    if shutil.disk_usage(UPLOAD_DIR).free - size < MIN_FREE_BYTES:
        raise ApiError(507, "insufficient_storage")


def _write(f, data: bytearray) -> None:
    with _WRITE_LOCK:
        _room(len(data))
        f.write(data)
        f.flush()


def sweep_parts(max_age_s: float) -> None:
    """Drop .part files older than `max_age_s` that a crash left behind; a live upload ends long before STALE_PART_S."""
    cutoff = time.time() - max_age_s
    for part in config.ensure_dir(UPLOAD_DIR).glob("*.part"):
        try:
            if os.path.getmtime(part) <= cutoff:
                part.unlink(missing_ok=True)
        except FileNotFoundError:
            pass


def _account(raw: str | None) -> int | None:
    raw = (raw or "").strip()
    return int(raw) if raw.isdigit() and len(raw) <= 19 else None


def _track(key: tuple[int | None, str], state: dict) -> None:
    """Oldest finished entries go first; one still processing is never dropped, or its result would be lost."""
    _uploads[key] = state
    if state["status"] == "processing":
        return
    _uploads.move_to_end(key)
    if len(_uploads) > MAX_TRACKED:
        finished = [k for k, v in _uploads.items() if v["status"] != "processing"]
        for old in finished[:max(0, len(finished) - MAX_TRACKED)]:
            del _uploads[old]


@router.get("/media/uploads/{upload_id}/status", operation_id="media.uploads.status")
async def upload_status(upload_id: str,
                  x_of_proxy_account_id: Annotated[str, Header(include_in_schema=False)] = ""):
    """processing, completed (media_id; null for a new file) or failed (error). In memory: a restart forgets it."""
    account = _account(x_of_proxy_account_id)
    state = _uploads.get((account, upload_id)) if account is not None else None
    if state is None:
        raise ApiError(404, "upload_not_found")
    return {"upload_id": upload_id, **state}


def publish_upload(request, account, status, payload):
    request.app.state.supervisor.hub.publish(events.event(
        "media_uploads." + status, account, payload["id"], events.iso(datetime.now(UTC)), payload))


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
