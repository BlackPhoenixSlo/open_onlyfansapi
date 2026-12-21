from __future__ import annotations

import asyncio
import logging
import time
import uuid
from datetime import UTC, datetime, timedelta

from curl_cffi.requests.exceptions import RequestException

import config
from deps import ApiError
from of_client import OFAPIError

log = logging.getLogger("upstream.vault")


def _directory(account_id):
    return config.STATE_DIR / "vault-cleanup" / str(int(account_id))


def _remove(client, path):
    post_id = int(path.stem)
    try:
        result = client.delete_post(post_id)
        if result is False or (isinstance(result, dict) and result.get("success") is False):
            raise ApiError(502, "vault_cleanup_pending", f"Check scheduled post {post_id} before it publishes")
    except OFAPIError as exc:
        if getattr(exc.response, "status_code", None) not in (404, 410):
            raise
    path.unlink(missing_ok=True)


def save(client, claim):
    directory = config.ensure_dir(_directory(client.user_id))
    marker = f"Temporary vault upload {uuid.uuid4()} - do not publish"
    due = (datetime.now(UTC) + timedelta(days=30)).isoformat()
    intent = directory / (marker + ".pending")
    intent.write_text(due)
    try:
        post = client.create_post(marker, media_files=[claim], posted_at=due)
        post_id = int(post["id"])
    except Exception:
        log.error("Check account %s for %s scheduled for %s", client.user_id, marker, due)
        raise
    path = directory / f"{post_id}.post"
    try:
        intent.replace(path)
        for attempt in range(11):
            for item in post.get("media") or []:
                if item.get("id"):
                    return {"media_id": item["id"], "media": item}
            if attempt == 10:
                break
            time.sleep(1)
            post = client.get_post(post_id)
        raise ApiError(504, "vault_processing_timeout", "Check the vault before retrying")
    finally:
        try:
            _remove(client, path)
            intent.unlink(missing_ok=True)
        except Exception as exc:
            log.error("Check account %s for temporary post %s due %s", client.user_id, post_id, due)
            raise ApiError(502, "vault_cleanup_pending",
                           f"Remove temporary post {post_id} before {due}. Check the vault before retrying") from exc


class CleanupPoller:
    interval = 120

    def __init__(self, account_id, client, publish):
        self.account_id = account_id
        self.client = client

    async def poll(self):
        directory = _directory(self.account_id)
        for path in directory.glob("*.post"):
            try:
                if time.time() - path.stat().st_mtime > 60:
                    await asyncio.to_thread(_remove, self.client, path)
            except FileNotFoundError:
                continue
            except (OFAPIError, RequestException, ApiError, OSError):
                log.error("Check temporary post %s on account %s", path.stem, self.account_id)
        for path in directory.glob("*.pending"):
            if time.time() - path.stat().st_mtime > 60:
                log.error("Check scheduled posts for account %s: %s", self.account_id, path.stem)
