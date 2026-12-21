from unittest.mock import MagicMock

import pytest
from conftest import AUTH
from fastapi.testclient import TestClient

import app
from routes import media

H = {**AUTH, "x-of-proxy-account-id": "1001"}
URL = "https://cdn2.onlyfans.com/files/test.jpg"


@pytest.fixture
def client(of_fake):
    with TestClient(app.app) as c:
        yield c


def test_recording_to_message(client, of_fake, monkeypatch):
    claim = {"processId": "p", "host": "convert1.onlyfans.com", "name": "upload.wav"}
    upload = MagicMock(return_value={"send_with": [claim], "media_id": None})
    monkeypatch.setattr(media.media_upload, "upload", upload)
    publish = MagicMock()
    monkeypatch.setattr(app.hub, "publish", publish)
    res = client.post("/of/media/upload", headers={**H, "content-type": "audio/wav"}, content=b"RIFF")
    frame = publish.call_args.args[0]
    assert frame["type"] == "media_uploads.completed" and frame["payload"]["id"] == res.json()["upload_id"]
    assert "send_with" not in frame["payload"]
    upload.assert_called_once_with(of_fake, b"RIFF", "upload.wav", "audio/wav")
    of_fake.respond({"id": 789})
    assert client.post("/of/chats/123/messages", headers=H,
                       json={"text": "", "mediaFiles": res.json()["send_with"]}).json() == {"id": 789}
    assert of_fake.calls[0][2]["mediaFiles"] == [claim]


def test_upload_limits(client, monkeypatch):
    monkeypatch.setattr(media, "LIMIT", 2)
    for mime, data, status in [("text/html", b"xx", 415), ("audio/wav", b"", 422), ("image/png", b"123", 413)]:
        assert client.post("/of/media/upload", headers={**H, "content-type": mime}, content=data).status_code == status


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
    assert publish.call_args.args[0]["type"] == "media_uploads.failed"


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
