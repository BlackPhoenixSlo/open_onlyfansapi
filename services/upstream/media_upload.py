from __future__ import annotations

import hashlib
import re
import secrets
import uuid
from pathlib import Path

from curl_cffi import CurlMime, requests

from deps import ApiError
from of_client import API_BASE, OFAPIError, OFClient

# The vault's multipart dedupe key depends on these exact chunk boundaries.
PART_SIZE = 5 * 1024 * 1024
STORAGE = "https://of2transcoder.s3-accelerate.amazonaws.com/"


def _part(path: Path, n: int) -> bytes:
    with open(path, "rb") as f:
        f.seek((n - 1) * PART_SIZE)
        return f.read(PART_SIZE)


def _lookup(client: OFClient, path: Path, size: int) -> int | None:
    parts = []
    with open(path, "rb") as f:
        while chunk := f.read(PART_SIZE):
            parts.append(hashlib.md5(chunk).digest())
    key = parts[0].hex() if len(parts) == 1 else f"{hashlib.md5(b''.join(parts)).hexdigest()}-{len(parts)}"
    response = client.get(f"{API_BASE}/vault/media/hash", params={"h": key, "size": size})
    if response.status_code == 404:
        return None
    if not 200 <= response.status_code < 300:
        raise OFAPIError("Vault lookup failed", response=response)
    item = response.json()
    if not item:
        return None
    if item.get("hidden") or item.get("isHidden"):
        raise ApiError(409, "vault_media_hidden")
    return int(item.get("id") or item["mediaId"])


def _store(client: OFClient, path: Path, size: int, filename: str, content_type: str) -> dict:
    count = (size + PART_SIZE - 1) // PART_SIZE
    key = f"upload/{uuid.uuid4()}/{secrets.randbelow(10**12)}/{filename}"
    common = {"secure": False, "userPrefix": "upload"}
    signed = client.post_json(f"{API_BASE}/upload/signed/create", json_body={
        **common, "key": key, "parts": count, "contentType": content_type,
    })
    key = signed.get("key") or key
    multipart = signed.get("keys")
    urls = {int(p["part"]): p["putUrl"] for p in multipart} if multipart else {1: signed["putUrl"]}
    if set(urls) != set(range(1, count + 1)) or any(not url.startswith(STORAGE) for url in urls.values()):
        raise ApiError(502, "invalid_upload_destination")
    done = []
    for n in range(1, count + 1):
        try:
            response = requests.put(urls[n], data=_part(path, n),
                                    headers={"Content-Type": content_type}, proxies=dict(client.http.proxies or {}),
                                    timeout=60, allow_redirects=False)
        except requests.exceptions.RequestException:
            raise ApiError(502, "upload_storage_unreachable") from None
        etag = response.headers.get("etag", "").strip('"')
        if not 200 <= response.status_code < 300 or not etag:
            raise ApiError(502, "upload_storage_failed")
        done.append({"PartNumber": n, "ETag": etag})
    if multipart:
        result = client.post_json(f"{API_BASE}/upload/signed/finish", json_body={
            **common, "key": key, "uploadId": signed["uploadId"], "parts": done,
        })
        etag = ((result or {}).get("ETag") or done[-1]["ETag"]).strip('"')
    return {"Key": key, "ETag": f'"{etag}"', "Bucket": "of2transcoder", "Location": urls[1].split("?")[0],
            "name": filename, "secure": "false", "uploadToken": signed.get("uploadToken")}


def _register(client: OFClient, file: dict) -> dict:
    args = (client.me().get("upload") or {}).get("geoUploadArgs") or {
        "preset": "of_beta", "needThumbs": True, "additional": {"user": client.user_id},
    }
    form = CurlMime()
    try:
        for key, value in {**args, "file": file}.items():
            fields = {f"{key}[{k}]": v for k, v in value.items()} if isinstance(value, dict) else {key: value}
            for name, field in fields.items():
                if field is not None:
                    form.addpart(name=name, data=str(field).lower() if isinstance(field, bool) else str(field))
        response = client.http.post("https://convert.onlyfans.com/file/upload", multipart=form,
                                    headers={"Origin": "https://onlyfans.com", "Referer": "https://onlyfans.com/",
                                             "User-Agent": client.user_agent, "Accept": "application/json"},
                                    timeout=120, allow_redirects=False)
    finally:
        form.close()
    if not 200 <= response.status_code < 300:
        raise ApiError(502, "upload_conversion_failed")
    claim = response.json()
    if not claim.get("processId") or not claim.get("host"):
        raise ApiError(502, "invalid_upload_claim")
    media = {"name": file["name"], "processId": claim["processId"], "host": claim["host"]}
    if "extra" in claim:
        media["extra"] = claim["extra"]
    if claim.get("thumbs") and claim["thumbs"][0]:
        media["thumbId"] = claim["thumbs"][0]["id"]
    return media


def upload(client: OFClient, path: Path, filename: str, content_type: str) -> dict:
    """Upload the file at `path`, reading at most one PART_SIZE part into memory at a time."""
    size = path.stat().st_size
    if (not size or not filename.strip() or filename in {".", ".."} or len(filename) > 255
            or re.search(r"[/\\\x00-\x1f\x7f]", filename)
            or not re.fullmatch(r"(audio|video|image)/[\w.+-]+", content_type, re.ASCII)):
        raise ApiError(422, "invalid_upload")
    try:
        media_id = _lookup(client, path, size)
        item = media_id if media_id else _register(client, _store(client, path, size, filename, content_type))
    except (ValueError, KeyError, TypeError, IndexError, AttributeError):
        raise ApiError(502, "invalid_upload_response") from None
    return {"size": size, "filename": filename, "media_id": media_id,
            "send_with": [item], "deduped": media_id is not None}
