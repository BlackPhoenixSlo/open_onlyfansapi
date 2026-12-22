import asyncio
import hashlib
import os
import tracemalloc
from pathlib import Path
from unittest.mock import MagicMock

import httpx
import pytest
from conftest import AUTH
from fastapi.testclient import TestClient

import app
import config
from routes import media

H = {**AUTH, "x-of-proxy-account-id": "1001"}
URL = "https://cdn2.onlyfans.com/files/test.jpg"


@pytest.fixture(autouse=True)
def current_upload_client(of_fake, monkeypatch):
    monkeypatch.setattr(media, "account_client", lambda request, account: of_fake)


@pytest.fixture
def client(of_fake):
    with TestClient(app.app) as c:
        yield c


def test_recording_to_message(client, of_fake, monkeypatch):
    claim = {"processId": "p", "host": "convert1.onlyfans.com", "name": "upload.wav"}
    seen = []
    upload = MagicMock(side_effect=lambda c, path, *a: seen.append(path.read_bytes()) or {"send_with": [claim], "media_id": None})
    monkeypatch.setattr(media.media_upload, "upload", upload)
    publish = MagicMock()
    monkeypatch.setattr(app.hub, "publish", publish)
    res = client.post("/of/media/upload", headers={**H, "content-type": "audio/wav"}, content=b"RIFF")
    frame = publish.call_args.args[0]
    assert frame["type"] == "media_uploads.completed" and frame["payload"]["id"] == res.json()["upload_id"]
    assert "send_with" not in frame["payload"]
    assert seen == [b"RIFF"] and upload.call_args.args[0] is of_fake and upload.call_args.args[2:] == ("upload.wav", "audio/wav")
    of_fake.respond({"id": 789})
    assert client.post("/of/chats/123/messages", headers=H,
                       json={"text": "", "mediaFiles": res.json()["send_with"]}).json() == {"id": 789}
    assert of_fake.calls[0][2]["mediaFiles"] == [claim]


def test_upload_limits(client, of_fake, monkeypatch):
    monkeypatch.setattr(media, "UPLOAD_LIMIT", 2)
    upload = MagicMock()
    monkeypatch.setattr(media.media_upload, "upload", upload)
    for mime, data, status in [("text/html", b"xx", 415), ("audio/wav", b"", 422), ("image/png", b"123", 413),
                               ("image/png", iter([b"12", b"3"]), 413)]:
        assert client.post("/of/media/upload", headers={**H, "content-type": mime}, content=data).status_code == status
    upload.assert_not_called()
    assert spooled() == []


def spooled():
    return sorted(p.name for p in media.UPLOAD_DIR.iterdir()) if media.UPLOAD_DIR.exists() else []


MIB = 1024 * 1024


def chunks(total, size=256 * 1024):
    for start in range(0, total, size):
        yield bytes([start // size % 251]) * min(size, total - start)


def test_large_upload_streams_to_disk_with_status(client, of_fake, monkeypatch):
    publish = MagicMock()
    monkeypatch.setattr(app.hub, "publish", publish)
    seen = {}

    def upload(c, path, filename, mime):
        seen["size"] = path.stat().st_size
        seen["digest"] = hashlib.sha256(path.read_bytes()).hexdigest()
        upload_id = publish.call_args.args[0]["payload"]["id"]
        seen["during"] = client.get(f"/of/media/uploads/{upload_id}/status", headers=H).json()
        return {"size": seen["size"], "filename": filename, "media_id": 55, "send_with": [55], "deduped": True}

    monkeypatch.setattr(media.media_upload, "upload", upload)
    res = client.post("/of/media/upload", headers={**H, "content-type": "video/mp4"}, content=chunks(30 * MIB))
    assert res.status_code == 200, res.text
    expected = hashlib.sha256(b"".join(chunks(30 * MIB))).hexdigest()
    assert seen["size"] == 30 * MIB and seen["digest"] == expected
    upload_id = res.json()["upload_id"]
    assert seen["during"] == {"upload_id": upload_id, "status": "processing", "size": 30 * MIB,
                              "content_type": "video/mp4", "media_id": None}
    assert client.get(f"/of/media/uploads/{upload_id}/status", headers=H).json()["status"] == "completed"
    assert client.get(f"/of/media/uploads/{upload_id}/status", headers=H).json()["media_id"] == 55
    assert [c.args[0]["type"] for c in publish.call_args_list] == ["media_uploads.processing", "media_uploads.completed"]
    assert spooled() == []


def test_spool_memory_is_bounded(tmp_path, monkeypatch):
    monkeypatch.setattr(media, "UPLOAD_DIR", tmp_path)

    async def body():
        for chunk in chunks(30 * MIB, 64 * 1024):
            yield chunk

    async def run():
        tracemalloc.start()
        try:
            path, size = await media.spool(body(), 64 * MIB)
            return path, size, tracemalloc.get_traced_memory()[1]
        finally:
            tracemalloc.stop()

    path, size, peak = asyncio.run(run())
    assert size == 30 * MIB and path.stat().st_size == 30 * MIB
    assert peak < 4 * MIB
    path.unlink()


def test_spool_sweeps_stale_parts_only(tmp_path, monkeypatch):
    monkeypatch.setattr(media, "UPLOAD_DIR", tmp_path)
    stale, active, gone, other = (tmp_path / n for n in ("stale.part", "active.part", "gone.part", "keep.txt"))
    for p in (stale, active, gone, other):
        p.write_bytes(b"x")
    old = 1_000_000
    for p in (stale, gone, other):
        os.utime(p, (old, old))
    real = media.os.path.getmtime

    def racing(p):
        if Path(p) == gone:
            gone.unlink()
        return real(p)

    monkeypatch.setattr(media.os.path, "getmtime", racing)

    async def body():
        yield b"new"

    path, _ = asyncio.run(media.spool(body(), 10))
    assert not stale.exists() and not gone.exists() and active.exists() and other.exists()
    assert path.read_bytes() == b"new"
    path.unlink()


def test_startup_removes_parts_a_crash_left(of_fake):
    config.ensure_dir(media.UPLOAD_DIR)
    orphan, other = media.UPLOAD_DIR / "crash.part", media.UPLOAD_DIR / "keep.txt"
    orphan.write_bytes(b"secret")
    other.write_bytes(b"x")
    try:
        with TestClient(app.app):
            assert not orphan.exists() and other.exists()
    finally:
        orphan.unlink(missing_ok=True)
        other.unlink()


def test_handler_memory_is_bounded(of_fake, monkeypatch):
    def upload(c, path, filename, mime):
        digest = hashlib.sha256()
        with open(path, "rb") as f:
            while block := f.read(64 * 1024):
                digest.update(block)
        return {"size": path.stat().st_size, "filename": filename, "media_id": None, "send_with": [digest.hexdigest()],
                "deduped": False}

    monkeypatch.setattr(media.media_upload, "upload", upload)
    monkeypatch.setattr(app.hub, "publish", MagicMock())

    async def body():
        for chunk in chunks(30 * MIB, 64 * 1024):
            yield chunk

    async def run():
        transport = httpx.ASGITransport(app=app.app)
        async with httpx.AsyncClient(transport=transport, base_url="http://upstream") as c:
            tracemalloc.start()
            try:
                res = await c.post("/of/media/upload", headers={**H, "content-type": "video/mp4"}, content=body())
                return res, tracemalloc.get_traced_memory()[1]
            finally:
                tracemalloc.stop()

    res, peak = asyncio.run(run())
    assert res.status_code == 200, res.text
    assert res.json()["send_with"] == [hashlib.sha256(b"".join(chunks(30 * MIB, 64 * 1024))).hexdigest()]
    assert peak < 4 * MIB
    assert spooled() == []


def test_upload_status_scoped_to_account(client, of_fake, monkeypatch):
    monkeypatch.setattr(media.media_upload, "upload", MagicMock(return_value={"media_id": None, "send_with": [{}]}))
    upload_id = client.post("/of/media/upload", headers={**H, "content-type": "audio/wav"}, content=b"RIFF").json()["upload_id"]
    assert client.get(f"/of/media/uploads/{upload_id}/status", headers=H).json()["status"] == "completed"
    other = {**AUTH, "x-of-proxy-account-id": "1002"}
    assert client.get(f"/of/media/uploads/{upload_id}/status", headers=other).status_code == 404
    assert client.get("/of/media/uploads/nope/status", headers=H).status_code == 404
    paths = app.app.openapi()["paths"]
    assert "/of/media/uploads/{upload_id}/status" in paths and "/of/media/uploads/{upload_id}" not in paths


@pytest.mark.parametrize("chat", [False, True])
def test_read_range(client, of_fake, monkeypatch, chat):
    item = {"id": 88, "files": {"preview": {"url": URL}}}
    of_fake.respond({"list": [{"media": [item]}]} if chat else item)
    session = MagicMock()
    monkeypatch.setattr(media.requests, "Session", session)
    stream = session.return_value.__enter__.return_value.stream
    res = stream.return_value.__enter__.return_value
    res.status_code = 206
    res.headers = {"content-type": "image/jpeg", "content-range": "bytes 0-2/9"}
    res.iter_content.return_value = [b"a", b"bc"]
    path = "/of/media/download/88" + ("?chat_id=1" if chat else "")
    response = client.get(path, headers={**H, "Range": "bytes=0-2"})
    assert response.status_code == 206 and response.content == b"abc"
    assert response.headers["content-range"] == "bytes 0-2/9"
    stream.assert_called_once_with("GET", URL, headers={"Range": "bytes=0-2"}, allow_redirects=False, timeout=20)


@pytest.mark.parametrize("item, status", [
    ({"isDrm": True}, 404), ({"canView": False}, 404), ({}, 404),
    ({"files": {"preview": {"url": "https://cdn2.onlyfans.com.example.org/x"}}}, 502),
])
def test_no_arbitrary_fetch(client, of_fake, monkeypatch, item, status):
    session = MagicMock()
    monkeypatch.setattr(media.requests, "Session", session)
    of_fake.respond(item)
    assert client.get("/of/media/download/88", headers=H).status_code == status
    session.assert_not_called()


def test_failed_upload_event(client, monkeypatch):
    publish = MagicMock()
    monkeypatch.setattr(app.hub, "publish", publish)
    monkeypatch.setattr(media.media_upload, "upload", MagicMock(side_effect=media.ApiError(502, "upload_storage_failed")))
    response = client.post("/of/media/upload", headers={**H, "content-type": "audio/wav"}, content=b"RIFF")
    assert response.status_code == 502
    frame = publish.call_args.args[0]
    assert frame["type"] == "media_uploads.failed"
    status = client.get(f"/of/media/uploads/{frame['payload']['id']}/status", headers=H).json()
    assert status["status"] == "failed" and status["error"] == "upload_storage_failed"
    assert spooled() == []


def test_unexpected_failure_is_safe(client, of_fake, monkeypatch):
    monkeypatch.setattr(media.media_upload, "upload", MagicMock(side_effect=RuntimeError("secret path /x")))
    with TestClient(app.app, raise_server_exceptions=False) as c:
        response = c.post("/of/media/upload", headers={**H, "content-type": "audio/wav"}, content=b"RIFF")
    assert response.status_code == 500 and "secret" not in response.text
    assert spooled() == []


def test_vault_requires_consent_and_removes_temporary_post(client, of_fake):
    from datetime import UTC, datetime, timedelta

    claim = {"processId": "p", "host": "convert1.onlyfans.com", "name": "upload.jpg"}
    body = {"media": claim, "allowTemporaryScheduledPost": False}
    assert client.post("/of/media/vault", headers=H, json=body).status_code == 422
    assert not of_fake.calls
    body["allowTemporaryScheduledPost"] = True
    of_fake.respond({"id": 100, "media": [{"id": 44}]})
    of_fake.respond({"success": True})
    assert client.post("/of/media/vault", headers=H, json=body).json()["media_id"] == 44
    create, remove = of_fake.calls
    assert create[2]["mediaFiles"] == [claim]
    assert datetime.fromisoformat(create[2]["postedAt"]) > datetime.now(UTC) + timedelta(days=29)
    assert remove[0] == "DELETE" and remove[1].endswith("/posts/100")


def test_failed_cleanup_retried_after_restart(client, of_fake):
    import asyncio
    import os

    import vault_save

    body = {"media": {"processId": "p", "host": "convert1.onlyfans.com", "name": "upload.jpg"},
            "allowTemporaryScheduledPost": True}
    of_fake.respond({"id": 101, "media": [{"id": 44}]})
    of_fake.respond({}, status=503)
    response = client.post("/of/media/vault", headers=H, json=body)
    assert response.status_code == 502 and response.json()["error"]["code"] == "vault_cleanup_pending"
    path = vault_save._directory(1001) / "101.post"
    os.utime(path, (1, 1))
    of_fake.respond({}, status=404)
    asyncio.run(vault_save.CleanupPoller(1001, of_fake, None).poll())
    assert not path.exists()
    assert of_fake.calls[-1][0] == "DELETE" and of_fake.calls[-1][1].endswith("/posts/101")


async def _asgi(fn):
    transport = httpx.ASGITransport(app=app.app)
    async with httpx.AsyncClient(transport=transport, base_url="http://upstream", timeout=10) as c:
        return await fn(c)


def _blocked_store(monkeypatch, release):
    def upload(c, path, filename, mime):
        assert release.wait(10)
        return {"size": 1, "filename": filename, "media_id": 9, "send_with": [9], "deduped": True}

    monkeypatch.setattr(media.media_upload, "upload", upload)
    publish = MagicMock()
    monkeypatch.setattr(app.hub, "publish", publish)
    return publish


def test_status_and_routes_answer_while_many_stores_run(of_fake, monkeypatch):
    import threading
    release = threading.Event()
    publish = _blocked_store(monkeypatch, release)

    async def scenario(c):
        posts = [asyncio.create_task(c.post("/of/media/upload", headers={**H, "content-type": "audio/wav"},
                                            content=b"RIFF")) for _ in range(45)]
        while len(publish.call_args_list) < 45:
            await asyncio.sleep(0.01)
        upload_id = publish.call_args_list[-1].args[0]["payload"]["id"]
        try:
            status = await asyncio.wait_for(c.get(f"/of/media/uploads/{upload_id}/status", headers=H), 2)
            of_fake.respond({"list": [], "hasMore": False})
            other = await asyncio.wait_for(c.get("/of/chats/1002/messages/pinned", headers=H), 2)
        finally:
            release.set()
        done = await asyncio.gather(*posts)
        return status, other, done

    status, other, done = asyncio.run(_asgi(scenario))
    assert status.json()["status"] == "processing" and other.status_code == 200
    assert [r.status_code for r in done] == [200] * 45
    assert spooled() == []


def test_active_upload_is_never_evicted(of_fake, monkeypatch):
    import threading
    monkeypatch.setattr(media, "MAX_TRACKED", 2)
    release = threading.Event()
    publish = _blocked_store(monkeypatch, release)

    async def scenario(c):
        active = asyncio.create_task(c.post("/of/media/upload", headers={**H, "content-type": "audio/wav"},
                                            content=b"RIFF"))
        while not publish.call_args_list:
            await asyncio.sleep(0.01)
        upload_id = publish.call_args_list[0].args[0]["payload"]["id"]
        monkeypatch.setattr(media.media_upload, "upload", MagicMock(return_value={"media_id": 1, "send_with": [1]}))
        other = {**AUTH, "x-of-proxy-account-id": "1002"}
        for _ in range(3):
            assert (await c.post("/of/media/upload", headers={**other, "content-type": "audio/wav"},
                                 content=b"RIFF")).status_code == 200
        release.set()
        assert (await active).status_code == 200
        assert (await c.post("/of/media/upload", headers={**other, "content-type": "audio/wav"},
                             content=b"RIFF")).status_code == 200
        return await c.get(f"/of/media/uploads/{upload_id}/status", headers=H)

    res = asyncio.run(_asgi(scenario))
    assert res.status_code == 200 and res.json()["status"] == "completed"
    assert len(media._uploads) <= 2


def test_spool_keeps_the_event_loop_free_on_slow_disk(tmp_path, monkeypatch):
    import time as _time
    monkeypatch.setattr(media, "UPLOAD_DIR", tmp_path)
    real = os.fdopen

    class Slow:
        def __init__(self, f):
            self.f = f

        def write(self, data):
            _time.sleep(0.3)
            return self.f.write(data)

        def __getattr__(self, name):
            return getattr(self.f, name)

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            self.f.close()

    monkeypatch.setattr(media.os, "fdopen", lambda fd, mode: Slow(real(fd, mode)))

    async def body():
        for _ in range(3):
            yield b"x" * 1024
            await asyncio.sleep(0)

    async def run():
        gaps, stop = [], asyncio.Event()

        async def ticker():
            last = _time.monotonic()
            while not stop.is_set():
                await asyncio.sleep(0.01)
                now = _time.monotonic()
                gaps.append(now - last)
                last = now

        tick = asyncio.create_task(ticker())
        path, size = await media.spool(body(), 1 << 20)
        stop.set()
        await tick
        return path, size, max(gaps)

    path, size, worst = asyncio.run(run())
    assert size == 3072 and path.read_bytes() == b"x" * 3072
    assert worst < 0.2
    path.unlink()


def test_spool_keeps_disk_headroom(tmp_path, monkeypatch):
    monkeypatch.setattr(media, "UPLOAD_DIR", tmp_path)
    monkeypatch.setattr(media, "MIN_FREE_BYTES", 10 * MIB)
    free = {"bytes": 12 * MIB}
    monkeypatch.setattr(media.shutil, "disk_usage", lambda p: type("U", (), {"free": free["bytes"]})())

    async def body():
        for chunk in chunks(4 * MIB):
            free["bytes"] -= len(chunk)
            yield chunk

    with pytest.raises(media.ApiError) as e:
        asyncio.run(media.spool(body(), 64 * MIB))
    assert e.value.status == 507 and e.value.code == "insufficient_storage"
    assert list(tmp_path.iterdir()) == []


def test_upload_refused_without_disk_headroom(client, of_fake, monkeypatch):
    monkeypatch.setattr(media, "MIN_FREE_BYTES", 10 * MIB)
    monkeypatch.setattr(media.shutil, "disk_usage", lambda p: type("U", (), {"free": 11 * MIB})())
    upload = MagicMock()
    monkeypatch.setattr(media.media_upload, "upload", upload)
    res = client.post("/of/media/upload", headers={**H, "content-type": "video/mp4"}, content=b"x" * (2 * MIB))
    assert res.status_code == 507 and res.json()["error"]["code"] == "insufficient_storage"
    upload.assert_not_called()
    assert spooled() == []


def test_upload_rechecks_account_after_spooling(client, monkeypatch):
    store = MagicMock(return_value={"media_id": 1})
    monkeypatch.setattr(media.media_upload, "upload", store)
    monkeypatch.setattr(media, "account_client", MagicMock(side_effect=media.ApiError(409, "no_session")))
    res = client.post("/of/media/upload", headers={**H, "content-type": "audio/wav"}, content=b"RIFF")
    assert res.status_code == 409
    store.assert_not_called()
    assert not spooled()


def test_cancel_queued_upload_frees_status(of_fake, monkeypatch):
    publish = MagicMock()
    monkeypatch.setattr(app.hub, "publish", publish)

    async def scenario(c):
        slots = media.anyio.CapacityLimiter(1)
        monkeypatch.setattr(media, "_STORES", slots)
        async with slots:
            post = asyncio.create_task(c.post("/of/media/upload", headers={**H, "content-type": "audio/wav"},
                                              content=b"RIFF"))
            async with asyncio.timeout(3):
                while not publish.called:
                    await asyncio.sleep(0.01)
            upload_id = publish.call_args.args[0]["payload"]["id"]
            post.cancel()
            with pytest.raises(asyncio.CancelledError):
                await post
            return await c.get(f"/of/media/uploads/{upload_id}/status", headers=H)

    assert asyncio.run(_asgi(scenario)).json()["status"] == "failed"
    assert not spooled()


def test_finished_limit_uses_completion_order(monkeypatch):
    monkeypatch.setattr(media, "MAX_TRACKED", 2)
    monkeypatch.setattr(media, "_uploads", media.OrderedDict())
    for i in range(4):
        media._track((1, str(i)), {"status": "processing"})
    for i in [2, 1, 0]:
        media._track((1, str(i)), {"status": "completed"})
    assert set(media._uploads) == {(1, "1"), (1, "0"), (1, "3")}


def test_parallel_writes_share_disk_reserve(monkeypatch):
    import time
    from concurrent.futures import ThreadPoolExecutor
    free = [media.MIN_FREE_BYTES + MIB]
    monkeypatch.setattr(media.shutil, "disk_usage", lambda p: MagicMock(free=free[0]))

    def consume(data):
        time.sleep(0.05)
        free[0] -= len(data)

    with ThreadPoolExecutor(2) as pool:
        writes = [pool.submit(media._write, MagicMock(write=consume), bytearray(MIB)) for _ in range(2)]
    assert free[0] == media.MIN_FREE_BYTES
    assert [exc.status for w in writes if (exc := w.exception())] == [507]
