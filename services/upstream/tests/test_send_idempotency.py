"""`Idempotency-Key` on the two send routes: a retried send replays the stored result and reaches OF once."""
import json
import os
import threading
from types import SimpleNamespace

import pytest
from conftest import AUTH, make_account
from curl_cffi.const import CurlECode
from curl_cffi.requests import exceptions as curl_errors
from fastapi.testclient import TestClient

import app as upstream
import idempotency
from deps import ApiError
from of_client import OFClient
from routes.chats import SendMessage, SentInChat, send_payload

H = {**AUTH, "x-of-proxy-account-id": "1001"}
MSG = {"id": 1003, "text": "<p>hi</p>"}
QUEUED = {"id": 1005, "isReady": False}
ROUTES = [
    ("/of/chats/1002/messages", {"text": "hi"}, {"text": "bye"}, MSG),
    ("/of/mass-messaging", {"text": "hi", "userIds": [1002], "sendNow": True},
     {"text": "hi", "userIds": [1003], "sendNow": True}, QUEUED),
]


@pytest.fixture(autouse=True)
def _empty_chat(monkeypatch):
    """The chat send's pre-send read (test_send_reconcile.py) is not what these tests count."""
    monkeypatch.setattr(SentInChat, "watermark", lambda self: 0)


@pytest.fixture
def client(of_fake):
    make_account("1001")
    make_account("1002")
    with TestClient(upstream.app) as c:
        yield c


def _key(k, **extra):
    return {**H, "idempotency-key": k, **extra}


@pytest.mark.parametrize(("path", "body", "_other", "data"), ROUTES)
def test_same_key_twice_calls_of_once_and_replays(client, of_fake, path, body, _other, data):
    of_fake.respond(data)
    first = client.post(path, headers=_key("k1"), json=body)
    second = client.post(path, headers=_key("k1"), json=body)
    assert (first.status_code, second.status_code) == (200, 200)
    assert first.json() == second.json() == data
    assert len(of_fake.calls) == 1


@pytest.mark.parametrize(("path", "body", "other", "data"), ROUTES)
def test_same_key_other_body_is_409_conflict(client, of_fake, path, body, other, data):
    of_fake.respond(data)
    assert client.post(path, headers=_key("k1"), json=body).status_code == 200
    r = client.post(path, headers=_key("k1"), json=other)
    assert (r.status_code, r.json()["error"]["code"]) == (409, "idempotency_conflict")
    assert len(of_fake.calls) == 1


def test_same_key_other_target_is_409_conflict(client, of_fake):
    of_fake.respond(MSG)
    assert client.post("/of/chats/1002/messages", headers=_key("k1"), json={"text": "hi"}).status_code == 200
    r = client.post("/of/chats/1003/messages", headers=_key("k1"), json={"text": "hi"})
    assert (r.status_code, r.json()["error"]["code"]) == (409, "idempotency_conflict")
    assert len(of_fake.calls) == 1


def test_defaults_normalise_into_the_same_fingerprint(client, of_fake):
    of_fake.respond(MSG)
    client.post("/of/chats/1002/messages", headers=_key("k1"), json={"text": "hi"})
    r = client.post("/of/chats/1002/messages", headers=_key("k1"), json={"price": 0, "text": "hi"})
    assert (r.status_code, r.json()) == (200, MSG)
    assert len(of_fake.calls) == 1


def test_key_of_account_a_is_invisible_to_account_b(client, of_fake):
    of_fake.respond(MSG)
    of_fake.respond({"id": 2003})
    a = client.post("/of/chats/1002/messages", headers=_key("k1"), json={"text": "hi"})
    b = client.post("/of/chats/1002/messages", headers=_key("k1", **{"x-of-proxy-account-id": "1002"}),
                    json={"text": "hi"})
    assert (a.json(), b.json()) == (MSG, {"id": 2003})
    assert len(of_fake.calls) == 2


def test_key_is_scoped_to_the_visibility_boundary(client, of_fake):
    """Two gateway workspaces on one creator never see each other's stored result."""
    of_fake.respond(MSG)
    of_fake.respond({"id": 2003})
    a = client.post("/of/chats/1002/messages", headers=_key("k1", **{"x-of-idempotency-scope": "team-a"}),
                    json={"text": "hi"})
    b = client.post("/of/chats/1002/messages", headers=_key("k1", **{"x-of-idempotency-scope": "team-b"}),
                    json={"text": "hi"})
    assert (a.json(), b.json()) == (MSG, {"id": 2003})
    assert len(of_fake.calls) == 2


def test_concurrent_duplicate_is_409_in_progress_and_never_a_second_send(client, of_fake, monkeypatch):
    entered, release = threading.Event(), threading.Event()
    real = of_fake._http_call

    def slow(method, url, *, json_body=None):
        entered.set()
        assert release.wait(5)
        return real(method, url, json_body=json_body)

    monkeypatch.setattr(of_fake, "_http_call", slow)
    of_fake.respond(MSG)
    out = {}
    t = threading.Thread(target=lambda: out.setdefault("r", client.post(
        "/of/chats/1002/messages", headers=_key("k1"), json={"text": "hi"})))
    t.start()
    assert entered.wait(5)
    dup = client.post("/of/chats/1002/messages", headers=_key("k1"), json={"text": "hi"})
    release.set()
    t.join(5)
    assert (dup.status_code, dup.json()["error"]["code"]) == (409, "idempotency_in_progress")
    assert (out["r"].status_code, out["r"].json()) == (200, MSG)
    assert len(of_fake.calls) == 1


def test_a_reservation_left_by_a_crash_is_uncertain_never_free(client, of_fake):
    """The process reserved the key and died mid-send: after restart the key never sends again."""
    fp = idempotency.fingerprint("POST", "/of/chats/1002/messages", send_payload(SendMessage(text="hi")))
    idempotency.claim("1001", "", "k1", fp)
    idempotency._running.clear()
    r = client.post("/of/chats/1002/messages", headers=_key("k1"), json={"text": "hi"})
    assert (r.status_code, r.json()["error"]["code"]) == (409, "idempotency_uncertain")
    assert of_fake.calls == []


def test_an_ambiguous_transport_error_is_uncertain_and_never_retried(client, of_fake):
    of_fake.fail(curl_errors.Timeout("read timed out"))
    of_fake.respond({"list": [], "hasMore": False})
    r = client.post("/of/chats/1002/messages", headers=_key("k1"), json={"text": "hi"})
    assert (r.status_code, r.json()) == (202, {"status": "uncertain"})
    again = client.post("/of/chats/1002/messages", headers=_key("k1"), json={"text": "hi"})
    assert (again.status_code, again.json()) == (202, {"status": "uncertain"})
    assert [c[0] for c in of_fake.calls] == ["POST", "GET"]


def test_an_of_5xx_is_uncertain(client, of_fake):
    of_fake.respond({"error": "boom"}, status=502)
    assert client.post("/of/mass-messaging", headers=_key("k1"), json=ROUTES[1][1]).status_code == 502
    again = client.post("/of/mass-messaging", headers=_key("k1"), json=ROUTES[1][1])
    assert (again.status_code, again.json()["error"]["code"]) == (409, "idempotency_uncertain")
    assert len(of_fake.calls) == 1


@pytest.mark.parametrize("status", [400, 401, 403, 404, 422, 429])
def test_an_of_4xx_keeps_the_key_spent(client, of_fake, status):
    """Any OF answer after the reservation keeps the key: no second OF call, and another body is still a conflict."""
    of_fake.respond({"error": {"message": "no"}}, status=status)
    assert client.post("/of/chats/1002/messages", headers=_key("k1"), json={"text": "hi"}).status_code == status
    again = client.post("/of/chats/1002/messages", headers=_key("k1"), json={"text": "hi"})
    other = client.post("/of/chats/1002/messages", headers=_key("k1"), json={"text": "bye"})
    assert (again.status_code, again.json()["error"]["code"]) == (409, "idempotency_uncertain")
    assert (other.status_code, other.json()["error"]["code"]) == (409, "idempotency_conflict")
    assert len(of_fake.calls) == 1


def _age(aid, hours):
    for f in idempotency.store_dir(aid).glob("*.json"):
        rec = json.loads(f.read_text())
        rec["created_at"] -= hours * 3600
        f.write_text(json.dumps(rec))


def test_a_completed_key_expires_after_the_ttl(client, of_fake):
    of_fake.respond(MSG)
    of_fake.respond({"id": 2003})
    client.post("/of/chats/1002/messages", headers=_key("k1"), json={"text": "hi"})
    _age("1001", 25)
    r = client.post("/of/chats/1002/messages", headers=_key("k1"), json={"text": "hi"})
    assert r.json() == {"id": 2003}
    assert len(of_fake.calls) == 2


def test_an_uncertain_key_never_expires_into_a_new_send(client, of_fake):
    of_fake.fail(curl_errors.Timeout("read timed out"))
    client.post("/of/chats/1002/messages", headers=_key("k1"), json={"text": "hi"})
    _age("1001", 24 * 30)
    r = client.post("/of/chats/1002/messages", headers=_key("k1"), json={"text": "hi"})
    assert (r.status_code, r.json()) == (202, {"status": "unknown"})
    assert len(of_fake.calls) == 1


def test_records_are_private_and_hashed(client, of_fake):
    of_fake.respond(MSG)
    client.post("/of/chats/1002/messages", headers=_key("k1"), json={"text": "hi"})
    files = list(idempotency.store_dir("1001").glob("*.json"))
    assert len(files) == 1
    assert "k1" not in files[0].name
    assert os.stat(files[0]).st_mode & 0o077 == 0


@pytest.mark.parametrize("bad", ["", "x" * 256, "é", "a b\x01"])
def test_a_malformed_key_is_400(client, of_fake, bad):
    r = client.post("/of/chats/1002/messages", headers={**H, "idempotency-key": bad.encode("latin-1", "replace")},
                    json={"text": "hi"})
    assert (r.status_code, r.json()["error"]["code"]) == (400, "invalid_idempotency_key")
    assert of_fake.calls == []


def test_without_a_key_every_post_sends(client, of_fake):
    of_fake.respond(MSG)
    of_fake.respond(MSG)
    client.post("/of/chats/1002/messages", headers=H, json={"text": "hi"})
    client.post("/of/chats/1002/messages", headers=H, json={"text": "hi"})
    assert len(of_fake.calls) == 2
    assert not idempotency.store_dir("1001").exists() or not any(idempotency.store_dir("1001").iterdir())


def test_store_claim_is_atomic_across_threads(client):
    """Many racers for one key: exactly one wins the reservation."""
    winners, refused, barrier = [], [], threading.Barrier(8)

    def race():
        barrier.wait()
        try:
            idempotency.claim("1001", "", "k1", "fp")
            winners.append(1)
        except ApiError as e:
            refused.append(e.code)

    ts = [threading.Thread(target=race) for _ in range(8)]
    [t.start() for t in ts]
    [t.join(5) for t in ts]
    assert (len(winners), refused) == (1, ["idempotency_in_progress"] * 7)


def _reconnect(client, aid):
    assert client.delete(f"/of-accounts/{aid}", headers=AUTH).status_code == 204
    make_account(aid)


def test_an_uncertain_key_survives_disconnect_and_reconnect(client, of_fake):
    of_fake.fail(curl_errors.Timeout("read timed out"))
    client.post("/of/chats/1002/messages", headers=_key("k1"), json={"text": "hi"})
    _reconnect(client, "1001")
    r = client.post("/of/chats/1002/messages", headers=_key("k1"), json={"text": "hi"})
    assert (r.status_code, r.json()) == (202, {"status": "unknown"})
    assert len(of_fake.calls) == 1


def test_disconnect_drops_stored_results_but_keeps_the_key_spent(client, of_fake):
    of_fake.respond(MSG)
    client.post("/of/chats/1002/messages", headers=_key("k1"), json={"text": "hi"})
    _reconnect(client, "1001")
    stored = b"".join(f.read_bytes() for f in idempotency.store_dir("1001").glob("*.json"))
    assert stored and b"<p>hi</p>" not in stored
    r = client.post("/of/chats/1002/messages", headers=_key("k1"), json={"text": "hi"})
    assert (r.status_code, r.json()["error"]["code"]) == (409, "idempotency_completed")
    assert len(of_fake.calls) == 1


@pytest.mark.parametrize("status", [408, 409, 499])
def test_an_ambiguous_of_4xx_is_uncertain(client, of_fake, status):
    of_fake.respond({"error": "?"}, status=status)
    assert client.post("/of/chats/1002/messages", headers=_key("k1"), json={"text": "hi"}).status_code == status
    again = client.post("/of/chats/1002/messages", headers=_key("k1"), json={"text": "hi"})
    assert (again.status_code, again.json()["error"]["code"]) == (409, "idempotency_uncertain")
    assert len(of_fake.calls) == 1


def test_the_reservation_and_its_new_dirs_are_durable_before_the_send(client, of_fake, monkeypatch):
    """A power loss after the send must not lose the first reservation: every new dir entry is fsynced first."""
    fds, events = {}, []
    real_open, real_fsync, real_call = os.open, os.fsync, of_fake._http_call

    def track_open(path, *a, **kw):
        fd = real_open(path, *a, **kw)
        fds[fd] = os.path.realpath(path)
        return fd

    monkeypatch.setattr(os, "open", track_open)
    monkeypatch.setattr(os, "fsync", lambda fd: (events.append(fds.get(fd)), real_fsync(fd))[1])
    monkeypatch.setattr(of_fake, "_http_call", lambda *a, **kw: (events.append("send"), real_call(*a, **kw))[1])
    of_fake.respond(MSG)
    assert not idempotency.store_dir("1001").parent.exists()
    client.post("/of/chats/1002/messages", headers=_key("k1"), json={"text": "hi"})
    before = events[:events.index("send")]
    d = idempotency.store_dir("1001")
    for entry_dir in (d, d.parent, d.parent.parent):
        assert os.path.realpath(entry_dir) in before


def test_a_send_finishing_after_disconnect_and_reconnect_keeps_no_body(client, of_fake, monkeypatch):
    entered, release = threading.Event(), threading.Event()
    real = of_fake._http_call

    def slow(method, url, *, json_body=None):
        entered.set()
        assert release.wait(5)
        return real(method, url, json_body=json_body)

    monkeypatch.setattr(of_fake, "_http_call", slow)
    of_fake.respond(MSG)
    t = threading.Thread(target=lambda: client.post("/of/chats/1002/messages", headers=_key("k1"), json={"text": "hi"}))
    t.start()
    assert entered.wait(5)
    _reconnect(client, "1001")
    release.set()
    t.join(5)
    stored = b"".join(f.read_bytes() for f in idempotency.store_dir("1001").glob("*.json"))
    assert stored and b"<p>hi</p>" not in stored
    r = client.post("/of/chats/1002/messages", headers=_key("k1"), json={"text": "hi"})
    assert (r.status_code, r.json()["error"]["code"]) == (409, "idempotency_completed")
    assert len(of_fake.calls) == 1


def _curl_error(code, msg):
    text = f"Failed to perform, curl: ({int(code)}) {msg}. See https://curl.se/libcurl/c/libcurl-errors.html first."
    return curl_errors.code2error(code, text)(text, code)


@pytest.fixture
def wire(of_fake, monkeypatch):
    """The real `_http_call` and retry loop over a scripted `self.http.request`."""
    sent, answers, kws = [], [], []

    def request(method, url, **kw):
        sent.append((method, url))
        kws.append(kw)
        a = answers.pop(0)
        if isinstance(a, BaseException):
            raise a
        return a

    monkeypatch.setattr(of_fake, "_http_call", lambda *a, **kw: OFClient._http_call(of_fake, *a, **kw))
    monkeypatch.setattr("of_client.time.sleep", lambda s: None)
    of_fake._x_hash, of_fake.http = "cached", SimpleNamespace(
        request=request, get=lambda url, **kw: request("GET", url, **kw))
    return SimpleNamespace(sent=sent, answers=answers, kw=kws)


def test_a_connect_tunnel_refusal_is_retried_and_sends_once(client, of_fake, wire):
    of_fake.respond(MSG)
    wire.answers += [_curl_error(CurlECode.RECV_ERROR, "CONNECT tunnel failed, response 403"), of_fake._queue.pop()]
    r = client.post("/of/chats/1002/messages", headers=_key("k1"), json={"text": "hi"})
    assert (r.status_code, r.json()) == (200, MSG)
    assert len(wire.sent) == 2
    again = client.post("/of/chats/1002/messages", headers=_key("k1"), json={"text": "hi"})
    assert (again.json(), len(wire.sent)) == (MSG, 2)


@pytest.mark.parametrize("error", [
    _curl_error(CurlECode.RECV_ERROR, "Recv failure: Connection reset by peer"),
    _curl_error(CurlECode.OPERATION_TIMEDOUT, "Operation timed out after 30001 milliseconds with 0 bytes received"),
    _curl_error(CurlECode.RECV_ERROR, "Proxy CONNECT aborted"),
    curl_errors.ProxyError("blip"),
])
def test_a_send_that_may_have_left_is_never_retried_and_stays_uncertain(client, of_fake, wire, error):
    of_fake.respond({"list": [], "hasMore": False})
    wire.answers += [error, of_fake._queue.pop()]
    r = client.post("/of/chats/1002/messages", headers=_key("k1"), json={"text": "hi"})
    assert (r.status_code, r.json()) == (202, {"status": "uncertain"})
    again = client.post("/of/chats/1002/messages", headers=_key("k1"), json={"text": "hi"})
    assert (again.status_code, again.json()) == (202, {"status": "uncertain"})
    assert [m for m, _ in wire.sent] == ["POST", "GET"]


def test_a_write_never_follows_a_redirect(client, of_fake, wire):
    """A 307/308 would resend the POST, and a CONNECT refusal on the new host would retry it."""
    of_fake.respond(b"", status=307, headers={"location": "https://elsewhere.example/api2/v2/chats/1002/messages"})
    wire.answers += [of_fake._queue.pop()]
    r = client.post("/of/chats/1002/messages", headers=_key("k1"), json={"text": "hi"})
    assert r.status_code == 502
    assert wire.kw[0].get("allow_redirects") is False
    again = client.post("/of/chats/1002/messages", headers=_key("k1"), json={"text": "hi"})
    assert (again.status_code, again.json()["error"]["code"]) == (409, "idempotency_uncertain")
    assert len(wire.sent) == 1


def _store():
    return b"".join(f.read_bytes() for f in idempotency.store_dir("1001").glob("*.json"))


def test_a_crash_right_after_the_account_is_deleted_leaves_no_replayable_result(client, of_fake, monkeypatch):
    import accounts
    of_fake.respond(MSG)
    client.post("/of/chats/1002/messages", headers=_key("k1"), json={"text": "hi"})
    real = accounts.delete_account

    def delete_then_crash(aid):
        real(aid)
        raise RuntimeError("crash")

    monkeypatch.setattr(accounts, "delete_account", delete_then_crash)
    with pytest.raises(RuntimeError):
        client.delete("/of-accounts/1001", headers=AUTH)
    make_account("1001")
    assert b"<p>hi</p>" not in _store()
    r = client.post("/of/chats/1002/messages", headers=_key("k1"), json={"text": "hi"})
    assert (r.status_code, r.json()["error"]["code"]) == (409, "idempotency_completed")


def test_a_failed_cleanup_keeps_the_account_so_the_delete_can_be_retried(client, of_fake, monkeypatch):
    of_fake.respond(MSG)
    client.post("/of/chats/1002/messages", headers=_key("k1"), json={"text": "hi"})
    real = idempotency._write
    monkeypatch.setattr(idempotency, "_write", lambda *a: (_ for _ in ()).throw(OSError("disk full")))
    with pytest.raises(OSError):
        client.delete("/of-accounts/1001", headers=AUTH)
    monkeypatch.setattr(idempotency, "_write", real)
    assert client.delete("/of-accounts/1001", headers=AUTH).status_code == 204
    assert _store() and b"<p>hi</p>" not in _store()


def test_a_failed_settlement_still_answers_and_the_key_turns_uncertain(client, of_fake, monkeypatch):
    """OF sent: the client gets the result, and a retry is told the outcome is unknown, not still running."""
    real, writes = idempotency._write, []

    def fail_second(path, rec):
        writes.append(rec["state"])
        if len(writes) > 1:
            raise OSError("disk full")
        real(path, rec)

    monkeypatch.setattr(idempotency, "_write", fail_second)
    of_fake.respond(MSG)
    r = client.post("/of/chats/1002/messages", headers=_key("k1"), json={"text": "hi"})
    assert (r.status_code, r.json()) == (200, MSG)
    again = client.post("/of/chats/1002/messages", headers=_key("k1"), json={"text": "hi"})
    assert (again.status_code, again.json()["error"]["code"]) == (409, "idempotency_uncertain")
    assert len(of_fake.calls) == 1


def test_a_short_write_never_truncates_the_stored_result(client, of_fake, monkeypatch):
    real = os.write
    monkeypatch.setattr(os, "write", lambda fd, data: real(fd, bytes(data[:7])))
    of_fake.respond(MSG)
    client.post("/of/chats/1002/messages", headers=_key("k1"), json={"text": "hi"})
    monkeypatch.setattr(os, "write", real)
    r = client.post("/of/chats/1002/messages", headers=_key("k1"), json={"text": "hi"})
    assert (r.status_code, r.json()) == (200, MSG)
    assert len(of_fake.calls) == 1


def test_failed_replace_discards_private_temporary_response(client, of_fake, monkeypatch):
    replace = os.replace

    def fail_result(src, dst):
        if b"<p>hi</p>" in src.read_bytes():
            raise OSError("replacement failed")
        replace(src, dst)

    of_fake.respond(MSG)
    with monkeypatch.context() as patch:
        patch.setattr(os, "replace", fail_result)
        r = client.post("/of/chats/1002/messages", headers=_key("k1"), json={"text": "hi"})
    assert r.json() == MSG
    directory = idempotency.store_dir("1001")
    assert not list(directory.glob("*.tmp"))
    _reconnect(client, "1001")
    assert all(b"<p>hi</p>" not in f.read_bytes() for f in directory.iterdir())


def test_disconnect_removes_orphaned_temporary_response(client, of_fake):
    of_fake.respond(MSG)
    client.post("/of/chats/1002/messages", headers=_key("k1"), json={"text": "hi"})
    directory = idempotency.store_dir("1001")
    (directory / "abandoned.tmp").write_bytes(b"<p>hi</p>")
    _reconnect(client, "1001")
    assert all(b"<p>hi</p>" not in f.read_bytes() for f in directory.iterdir())


def test_an_explicit_null_thumb_id_is_another_body_than_an_omitted_one(client, of_fake):
    """The chat send forwards `thumbId: null` only when the client set it, so the two bodies differ."""
    of_fake.respond(MSG)
    claim = {"processId": "p1", "host": "h", "name": "n"}
    first = client.post("/of/chats/1002/messages", headers=_key("k1"), json={"text": "hi", "mediaFiles": [claim]})
    r = client.post("/of/chats/1002/messages", headers=_key("k1"),
                    json={"text": "hi", "mediaFiles": [{**claim, "thumbId": None}]})
    assert first.status_code == 200
    assert (r.status_code, r.json()["error"]["code"]) == (409, "idempotency_conflict")
    assert len(of_fake.calls) == 1


@pytest.mark.parametrize(("path", "body", "_other", "data"), ROUTES)
def test_a_disconnect_after_the_client_lookup_never_sends_on_the_stale_client(client, of_fake, path, body, _other,
                                                                              data):
    import accounts

    def lookup_then_reconnect():
        idempotency.disconnect("1001", lambda: accounts.delete_account("1001"))
        make_account("1001")
        return of_fake

    upstream.app.dependency_overrides[upstream.account_client] = lookup_then_reconnect
    r = client.post(path, headers=_key("k1"), json=body)
    assert (r.status_code, r.json()["error"]["code"]) == (409, "account_disconnected")
    assert of_fake.calls == []
    upstream.app.dependency_overrides[upstream.account_client] = lambda: of_fake
    of_fake.respond(data)
    again = client.post(path, headers=_key("k1"), json=body)
    assert (again.status_code, again.json()) == (200, data)
    assert len(of_fake.calls) == 1


def _record(aid, key, state, age_h):
    idempotency.claim(aid, "", key, "fp")
    path = idempotency._path(aid, "", key)
    idempotency._running.discard(path)
    rec = json.loads(path.read_text())
    rec.update(state=state, created_at=rec["created_at"] - age_h * 3600, **({"body": MSG} if state == "done" else {}))
    path.write_text(json.dumps(rec))
    return path


def test_an_idle_account_drops_expired_results_and_keeps_unknown_outcomes(client):
    expired, fresh = _record("1001", "old", "done", 25), _record("1001", "new", "done", 1)
    uncertain, crashed = _record("1001", "u", "uncertain", 24 * 30), _record("1001", "c", "in_progress", 24 * 30)
    idempotency.claim("1001", "", "live", "fp")
    live = idempotency._path("1001", "", "live")
    _age_path(live, 24 * 30)
    (idempotency.store_dir("1001") / "abandoned.tmp").write_bytes(b"<p>hi</p>")
    idempotency.expire()
    assert not expired.exists()
    assert all(p.exists() for p in (fresh, uncertain, crashed, live))
    assert not list(idempotency.store_dir("1001").glob("*.tmp"))


def _age_path(path, hours):
    rec = json.loads(path.read_text())
    rec["created_at"] -= hours * 3600
    path.write_text(json.dumps(rec))


def test_the_app_expires_results_on_a_timer_without_any_send(of_fake, monkeypatch):
    make_account("1001")
    expired = _record("1001", "old", "done", 25)
    monkeypatch.setattr(idempotency, "SWEEP_EVERY_S", 0.01)
    with TestClient(upstream.app):
        for _ in range(200):
            if not expired.exists():
                break
            threading.Event().wait(0.01)
    assert not expired.exists()
    assert of_fake.calls == []


def test_lookup_during_disconnect_cannot_send_after_deletion(client, of_fake, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor

    import accounts

    deleting, looked_up = threading.Event(), threading.Event()

    def delete():
        deleting.set()
        assert looked_up.wait(5)
        return accounts.delete_account("1001")

    def lookup():
        looked_up.set()
        return of_fake

    monkeypatch.setitem(upstream.app.dependency_overrides, upstream.account_client, lookup)
    of_fake.respond(MSG)
    with ThreadPoolExecutor(max_workers=1) as pool:
        removal = pool.submit(idempotency.disconnect, "1001", delete)
        assert deleting.wait(5)
        response = client.post("/of/chats/1002/messages", headers=_key("during"), json={"text": "hi"})
        assert removal.result(timeout=5)
    assert response.status_code == 409
    assert response.json()["error"]["code"] == "account_disconnected"
    assert of_fake.calls == []


def test_mass_default_price_replays_explicit_zero(client, of_fake):
    path, body, _, result = ROUTES[1]
    of_fake.respond(result)
    for payload in (body, {**body, "price": 0}):
        response = client.post(path, headers=_key("zero"), json=payload)
        assert (response.status_code, response.json()) == (200, result)
    assert len(of_fake.calls) == 1


def test_replay_ttl_begins_at_completion(client, of_fake, monkeypatch):
    original = of_fake._http_call

    def delayed(*args, **kwargs):
        _age("1001", 25)
        return original(*args, **kwargs)

    monkeypatch.setattr(of_fake, "_http_call", delayed)
    of_fake.respond(MSG)
    for _ in range(2):
        response = client.post("/of/chats/1002/messages", headers=_key("slow"), json={"text": "hi"})
        assert response.json() == MSG
    assert len(of_fake.calls) == 1


def test_disconnect_aborts_on_directory_scan_failure(client, of_fake, monkeypatch):
    of_fake.respond(MSG)
    client.post("/of/chats/1002/messages", headers=_key("scan"), json={"text": "hi"})
    deleted = []
    directory = idempotency.store_dir("1001")
    scan = os.scandir

    def fail_scan(path):
        if str(path) == str(directory):
            raise OSError("directory read failed")
        return scan(path)

    monkeypatch.setattr(os, "scandir", fail_scan)
    with pytest.raises(OSError, match="directory read failed"):
        idempotency.disconnect("1001", lambda: deleted.append(True))
    assert not deleted
