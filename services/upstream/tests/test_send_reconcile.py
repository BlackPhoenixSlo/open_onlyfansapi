"""A keyed chat send that may have reached OF becomes `uncertain`; a retry with the key reconciles it against the chat
(read-only), never a second send."""
import json
import threading
import time
import types

import pytest
from conftest import AUTH, FAKE_SESSION, OFFake, make_account
from curl_cffi.const import CurlECode
from curl_cffi.requests import Response
from curl_cffi.requests import exceptions as curl_errors
from curl_cffi.requests.headers import Headers
from fastapi.testclient import TestClient

import app as upstream
import client_pool
import idempotency
import of_client
from of_client import OFClient

OF = "https://onlyfans.com/api2/v2"
PATH = "/of/chats/1002/messages"
H = {**AUTH, "x-of-proxy-account-id": "1001"}
UNCERTAIN, UNKNOWN = {"status": "uncertain"}, {"status": "unknown"}
NEWEST = f"{OF}/chats/1002/messages?limit=10&order=desc&skip_users=all"
SCAN = f"{OF}/chats/1002/messages?limit=50&order=desc&skip_users=all"


@pytest.fixture
def client(of_fake):
    make_account("1001")
    make_account("1002")
    with TestClient(upstream.app) as c:
        yield c


def _key(k="k1", **extra):
    return {**H, "idempotency-key": k, **extra}


def page(*msgs, more=False):
    return {"list": list(msgs), "hasMore": more}


def own(mid, text="<p>hi</p>", **kw):
    return {"id": mid, "text": text, "price": 0, "lockedText": False, "mediaCount": 0, "media": [],
            "fromUser": {"id": 1001}, "isFromQueue": False, **kw}


def writes(of_fake):
    return [c for c in of_fake.calls if c[0] != "GET"]


def timed_out(client, of_fake, key="k1", body=None, newest=500, path=PATH, **headers):
    """A keyed send whose POST timed out after the watermark read saw message `newest`."""
    of_fake.respond(page(own(newest, text="<p>older</p>")))
    of_fake.fail(curl_errors.Timeout("read timed out"))
    r = client.post(path, headers=_key(key, **headers), json=body or {"text": "hi"})
    assert (r.status_code, r.json()) == (202, UNCERTAIN)
    return r


def retry(client, key="k1", body=None, **headers):
    return client.post(PATH, headers=_key(key, **headers), json=body or {"text": "hi"})


def restart(monkeypatch):
    """What a new process knows: no running sends, no unkeyed sends, and that it just started."""
    idempotency._running.clear()
    monkeypatch.setattr(idempotency, "_unkeyed", {})
    monkeypatch.setattr(idempotency, "_unkeyed_lost", {})
    monkeypatch.setattr(idempotency, "_started_at", time.time())


def _age(minutes):
    for f in idempotency.store_dir("1001").glob("*.json"):
        rec = json.loads(f.read_text())
        rec["created_at"] -= minutes * 60
        f.write_text(json.dumps(rec))


def test_a_timeout_answers_202_uncertain_after_one_read_and_one_send(client, of_fake):
    timed_out(client, of_fake)
    assert [c[:2] for c in of_fake.calls] == [("GET", NEWEST), ("POST", f"{OF}/chats/1002/messages")]


def test_a_retry_finds_the_sent_message_and_replays_it(client, of_fake):
    timed_out(client, of_fake)
    sent = own(501)
    of_fake.respond(page(sent, own(500, text="<p>older</p>")))
    r = retry(client)
    assert (r.status_code, r.json()) == (200, sent)
    assert of_fake.calls[-1][:2] == ("GET", SCAN)
    again = retry(client)
    assert (again.status_code, again.json()) == (200, sent)
    assert len(writes(of_fake)) == 1
    assert len(of_fake.calls) == 3


def test_no_match_turns_unknown_after_the_window_without_a_read_or_send(client, of_fake):
    timed_out(client, of_fake)
    reads = len(of_fake.calls)
    _age(11)
    r = retry(client)
    assert (r.status_code, r.json()) == (202, UNKNOWN)
    assert retry(client).json() == UNKNOWN
    assert len(of_fake.calls) == reads


def test_a_retry_with_no_match_within_the_window_is_uncertain(client, of_fake):
    timed_out(client, of_fake)
    of_fake.respond(page(own(500, text="<p>older</p>")))
    r = retry(client)
    assert (r.status_code, r.json()) == (202, UNCERTAIN)
    assert len(writes(of_fake)) == 1


def test_an_identical_message_at_or_below_the_watermark_is_no_evidence(client, of_fake):
    of_fake.respond(page(own(500)))
    of_fake.fail(curl_errors.Timeout("read timed out"))
    assert client.post(PATH, headers=_key(), json={"text": "hi"}).json() == UNCERTAIN
    of_fake.respond(page(own(500), own(499)))
    assert retry(client).json() == UNCERTAIN


@pytest.mark.parametrize("other", [
    own(501, fromUser={"id": 1002}),
    own(501, isFromQueue=True),
    own(501, text="<p>hi there</p>"),
    own(501, price=5),
    own(501, mediaCount=1),
    own(501, giphyId="animated"),
    own(501, replyToMessage={"id": 400}),
    own(501, previews=[7001]),
    own(501, lockedText=True),
    {k: v for k, v in own(501).items() if k != "mediaCount"},
    own("501"),
])
def test_a_message_that_is_not_this_send_is_no_evidence(client, of_fake, other):
    timed_out(client, of_fake)
    of_fake.respond(page(other))
    assert retry(client).json() == UNCERTAIN
    assert len(writes(of_fake)) == 1


def test_price_and_locked_text_must_both_match(client, of_fake):
    body = {"text": "hi", "price": 5, "lockedText": True}
    timed_out(client, of_fake, body=body)
    sent = own(501, price=5, lockedText=True)
    of_fake.respond(page(sent))
    assert retry(client, body=body).json() == sent


@pytest.mark.parametrize("other", [
    {k: v for k, v in own(501).items() if k != "price"},
    {k: v for k, v in own(501).items() if k != "lockedText"},
    {k: v for k, v in own(501).items() if k != "media"},
    own(501, price="0"),
    own(501, price=None),
    own(501, price=False),
    own(501, lockedText=0),
    own(501, lockedText=None),
    own(501, media=[{"id": 7}]),
])
def test_a_missing_or_malformed_price_lock_or_media_field_is_no_evidence(client, of_fake, other):
    timed_out(client, of_fake)
    of_fake.respond(page(other))
    assert retry(client).json() == UNCERTAIN


@pytest.mark.parametrize("body", [{"text": "hi", "mediaFiles": [7, 8]}, {"text": "hi", "previews": [7]}])
def test_a_send_with_media_is_never_matched_without_media_identity(client, of_fake, body):
    """The chat page gives no proof that its media ids are the vault ids sent: such a send stays uncertain."""
    timed_out(client, of_fake, body=body)
    for media in ([{"id": 7}, {"id": 8}], [], [{"id": 7}]):
        of_fake.respond(page(own(501, mediaCount=len(media), media=media)))
        assert retry(client, body=body).json() == UNCERTAIN
    _age(11)
    assert retry(client, body=body).json() == UNKNOWN
    assert len(writes(of_fake)) == 1


def test_an_identical_unkeyed_send_blocks_attribution(client, of_fake, monkeypatch):
    """k1 timed out (maybe unsent); a later unkeyed send of the same body made 501, which must not confirm k1."""
    timed_out(client, of_fake)
    of_fake.respond(own(501))
    assert client.post(PATH, headers=H, json={"text": "hi"}).json() == own(501)
    of_fake.respond(page(own(501)))
    assert retry(client).json() == UNCERTAIN
    restart(monkeypatch)
    with TestClient(upstream.app) as c:
        of_fake.respond(page(own(501)))
        assert retry(c).json() == UNCERTAIN
    _age(11)
    assert retry(client).json() == UNKNOWN
    assert len(writes(of_fake)) == 2


def test_an_unkeyed_send_of_another_body_does_not_block_attribution(client, of_fake):
    timed_out(client, of_fake)
    of_fake.respond(own(502, text="<p>bye</p>"))
    client.post(PATH, headers=H, json={"text": "bye"})
    of_fake.respond(page(own(502, text="<p>bye</p>"), own(501)))
    assert retry(client).json() == own(501)


def test_unkeyed_attempts_write_nothing_and_stay_bounded(client, of_fake, monkeypatch):
    monkeypatch.setattr(idempotency, "UNKEYED_MAX", 3)
    for i in range(5):
        of_fake.respond({"id": 600 + i})
        client.post(PATH, headers=H, json={"text": f"secret {i}"})
    assert not idempotency.store_dir("1001").exists()
    assert len(idempotency._unkeyed["1001"]) == 3
    assert "secret" not in repr(idempotency._unkeyed)


def test_overflowing_unkeyed_attempts_block_attribution(client, of_fake, monkeypatch):
    monkeypatch.setattr(idempotency, "UNKEYED_MAX", 2)
    timed_out(client, of_fake)
    for i, text in enumerate(["hi", "a", "b"]):
        of_fake.respond({"id": 700 + i})
        client.post(PATH, headers=H, json={"text": text})
    of_fake.respond(page(own(501)))
    assert retry(client).json() == UNCERTAIN


def test_a_disconnect_during_the_watermark_read_sends_nothing(client, of_fake, monkeypatch):
    real = of_fake._http_call

    def disconnect_mid_read(method, url, *, json_body=None):
        r = real(method, url, json_body=json_body)
        if method == "GET":
            import accounts
            idempotency.disconnect("1001", lambda: accounts.delete_account("1001"))
            make_account("1001")
        return r

    monkeypatch.setattr(of_fake, "_http_call", disconnect_mid_read)
    of_fake.respond(page())
    r = retry(client)
    assert (r.status_code, r.json()["error"]["code"]) == (409, "account_disconnected")
    assert writes(of_fake) == []
    monkeypatch.undo()
    of_fake.respond(page())
    of_fake.respond(own(501))
    assert retry(client).json() == own(501)
    assert len(writes(of_fake)) == 1


@pytest.mark.parametrize("pages", [
    [page(own(501), more=True), page(more=True)],
    [page(own(501), more=True), page(own(499, text="<p>x</p>"), "junk")],
    [page(own(501), more=None)],
])
def test_an_incomplete_or_malformed_scan_is_no_evidence(client, of_fake, pages):
    timed_out(client, of_fake)
    for p in pages:
        of_fake.respond(p)
    assert retry(client).json() == UNCERTAIN


def test_two_matching_messages_are_ambiguous_and_never_sent(client, of_fake):
    timed_out(client, of_fake)
    of_fake.respond(page(own(502), own(501)))
    assert retry(client).json() == UNCERTAIN
    _age(11)
    assert retry(client).json() == UNKNOWN
    assert len(writes(of_fake)) == 1


def test_a_message_claimed_by_another_key_is_excluded(client, of_fake):
    """Key k0 (another scope) sent `hi` and got message 501; k1's timeout must not claim 501."""
    of_fake.respond(page())
    of_fake.respond(own(501))
    assert client.post(PATH, headers=_key("k0", **{"x-of-idempotency-scope": "team-b"}),
                       json={"text": "hi"}).json() == own(501)
    timed_out(client, of_fake, newest=500)
    of_fake.respond(page(own(501)))
    assert retry(client).json() == UNCERTAIN
    mine = own(502)
    of_fake.respond(page(mine, own(501)))
    assert retry(client).json() == mine


def test_another_unresolved_send_of_the_same_body_blocks_attribution(client, of_fake):
    timed_out(client, of_fake, key="k1")
    timed_out(client, of_fake, key="k2")
    of_fake.respond(page(own(501)))
    assert retry(client, key="k1").json() == UNCERTAIN
    assert len(writes(of_fake)) == 2


def test_a_scan_that_never_reaches_the_watermark_is_no_evidence(client, of_fake):
    timed_out(client, of_fake)
    of_fake.calls.clear()
    of_fake.respond(page(own(510), more=True))
    for mid in range(509, 505, -1):
        of_fake.respond(page(own(mid, text=f"<p>{mid}</p>"), more=True))
    assert retry(client).json() == UNCERTAIN
    assert [c[0] for c in of_fake.calls] == ["GET"] * 5
    assert of_fake.calls[1][1] == f"{SCAN}&id=510"


def test_a_scan_pages_back_to_the_watermark(client, of_fake):
    timed_out(client, of_fake)
    sent = own(501)
    of_fake.respond(page(own(503, text="<p>a</p>"), own(502, text="<p>b</p>"), more=True))
    of_fake.respond(page(sent, own(500, text="<p>older</p>"), more=True))
    assert retry(client).json() == sent
    assert of_fake.calls[-1][1] == f"{SCAN}&id=502"


def test_reconcile_only_reads(client, of_fake):
    timed_out(client, of_fake)
    of_fake.respond(page())
    of_fake.respond(page(own(501)))
    retry(client)
    retry(client)
    assert writes(of_fake) == of_fake.calls[1:2]


def test_a_proven_pre_dispatch_failure_is_failed_and_the_key_may_send_again(client, of_fake):
    refused = "CONNECT tunnel failed, response 403"
    err = curl_errors.code2error(CurlECode.RECV_ERROR, refused)(refused, CurlECode.RECV_ERROR)
    of_fake.respond(page())
    of_fake.fail(err)
    r = retry(client)
    assert r.status_code == 502
    rec = json.loads(next(idempotency.store_dir("1001").glob("*.json")).read_text())
    assert rec["state"] == "failed"
    of_fake.respond(page())
    of_fake.respond(own(501))
    assert retry(client).json() == own(501)
    assert len(writes(of_fake)) == 2
    other = client.post(PATH, headers=_key(), json={"text": "bye"})
    assert (other.status_code, other.json()["error"]["code"]) == (409, "idempotency_conflict")


@pytest.mark.parametrize("answer", ["fail", {"nope": 1}, page("junk", own(500)), page(more=True), page(more=None),
                                    page({"id": True})])
def test_a_failed_watermark_read_sends_nothing_and_frees_the_key(client, of_fake, answer):
    if answer == "fail":
        of_fake.fail(curl_errors.Timeout("read timed out"))
    else:
        of_fake.respond(answer)
    assert retry(client).status_code in (502, 504)
    assert writes(of_fake) == []
    of_fake.respond(page())
    of_fake.respond(own(501))
    assert retry(client).json() == own(501)
    assert len(writes(of_fake)) == 1


def test_without_a_key_a_timeout_is_still_504_and_nothing_is_read(client, of_fake):
    of_fake.fail(curl_errors.Timeout("read timed out"))
    r = client.post(PATH, headers=H, json={"text": "hi"})
    assert r.status_code == 504
    assert [c[0] for c in of_fake.calls] == ["POST"]


def test_a_mass_timeout_stays_unknown_and_never_reads_a_chat(client, of_fake):
    body = {"text": "hi", "userIds": [1002], "sendNow": True}
    of_fake.fail(curl_errors.Timeout("read timed out"))
    assert client.post("/of/mass-messaging", headers=_key(), json=body).status_code == 504
    again = client.post("/of/mass-messaging", headers=_key(), json=body)
    assert (again.status_code, again.json()["error"]["code"]) == (409, "idempotency_uncertain")
    assert [c[0] for c in of_fake.calls] == ["POST"]


def test_an_of_error_answer_is_not_reconciled(client, of_fake):
    of_fake.respond(page())
    of_fake.respond({"error": {"message": "no"}}, status=400)
    assert retry(client).status_code == 400
    again = retry(client)
    assert (again.status_code, again.json()["error"]["code"]) == (409, "idempotency_uncertain")
    assert len(of_fake.calls) == 2


def test_a_disconnect_turns_uncertain_into_unknown_and_reads_nothing_after(client, of_fake):
    timed_out(client, of_fake)
    assert client.delete("/of-accounts/1001", headers=AUTH).status_code == 204
    make_account("1001")
    calls = len(of_fake.calls)
    r = retry(client)
    assert (r.status_code, r.json()) == (202, UNKNOWN)
    assert len(of_fake.calls) == calls


def test_a_reconcile_finishing_after_a_disconnect_stores_nothing(client, of_fake, monkeypatch):
    timed_out(client, of_fake)
    real = of_fake._http_call

    def read_then_disconnect(method, url, *, json_body=None):
        r = real(method, url, json_body=json_body)
        import accounts
        idempotency.disconnect("1001", lambda: accounts.delete_account("1001"))
        make_account("1001")
        return r

    monkeypatch.setattr(of_fake, "_http_call", read_then_disconnect)
    of_fake.respond(page(own(501)))
    r = retry(client)
    assert (r.status_code, r.json()) == (202, UNKNOWN)
    stored = b"".join(f.read_bytes() for f in idempotency.store_dir("1001").glob("*.json"))
    assert b"<p>hi</p>" not in stored


def test_a_send_timing_out_after_a_disconnect_is_unknown(client, of_fake, monkeypatch):
    real = of_fake._http_call

    def disconnect_mid_send(method, url, *, json_body=None):
        if method == "POST":
            import accounts
            idempotency.disconnect("1001", lambda: accounts.delete_account("1001"))
            make_account("1001")
        return real(method, url, json_body=json_body)

    monkeypatch.setattr(of_fake, "_http_call", disconnect_mid_send)
    of_fake.respond(page())
    of_fake.fail(curl_errors.Timeout("read timed out"))
    r = retry(client)
    assert (r.status_code, r.json()) == (202, UNKNOWN)
    assert retry(client).json() == UNKNOWN
    assert len(of_fake.calls) == 2


def test_a_send_from_before_a_restart_is_never_attributed_or_resent(of_fake, monkeypatch):
    """The new process cannot know the old one's unkeyed sends, so a match could be one of them."""
    make_account("1001")
    with TestClient(upstream.app) as c:
        timed_out(c, of_fake)
    restart(monkeypatch)
    with TestClient(upstream.app) as c:
        of_fake.respond(page(own(501)))
        assert retry(c).json() == UNCERTAIN
        _age(11)
        assert retry(c).json() == UNKNOWN
    assert len(writes(of_fake)) == 1


def test_a_send_after_a_restart_reconciles_once_the_process_saw_its_whole_window(of_fake, monkeypatch):
    make_account("1001")
    restart(monkeypatch)
    monkeypatch.setattr(idempotency, "_started_at", idempotency._started_at - idempotency.RECONCILE_WINDOW_S)
    with TestClient(upstream.app) as c:
        timed_out(c, of_fake)
        of_fake.respond(page(own(501)))
        assert retry(c).json() == own(501)
    assert len(writes(of_fake)) == 1


def test_a_crash_mid_send_is_never_reconciled_or_resent(client, of_fake, monkeypatch):
    """No settled record (the process died): conservative, as before — unknown, nothing read or sent."""
    monkeypatch.setattr(idempotency, "_settle", lambda *a, **kw: None)
    of_fake.respond(page())
    of_fake.fail(curl_errors.Timeout("read timed out"))
    r = retry(client)
    assert (r.status_code, r.json()) == (202, UNKNOWN)
    monkeypatch.undo()
    again = retry(client)
    assert (again.status_code, again.json()["error"]["code"]) == (409, "idempotency_uncertain")
    assert len(of_fake.calls) == 2


def test_a_key_of_another_scope_never_sees_the_reconciled_message(client, of_fake):
    timed_out(client, of_fake, **{"x-of-idempotency-scope": "team-a"})
    of_fake.respond(page(own(501)))
    assert retry(client, **{"x-of-idempotency-scope": "team-a"}).json() == own(501)
    of_fake.respond(page())
    of_fake.respond({"id": 2003})
    assert retry(client, **{"x-of-idempotency-scope": "team-b"}).json() == {"id": 2003}


def test_concurrent_retries_resolve_once_to_the_same_message(client, of_fake):
    timed_out(client, of_fake)
    gate = threading.Barrier(2)
    of_fake.respond(page(own(501)))
    out = []

    def together():
        gate.wait(5)
        out.append(retry(client).json())

    ts = [threading.Thread(target=together) for _ in range(2)]
    [t.start() for t in ts]
    [t.join(5) for t in ts]
    assert out == [own(501), own(501)]
    assert sum(url == SCAN for _, url, _ in of_fake.calls) == 1
    assert len(writes(of_fake)) == 1


def test_a_message_claimed_while_reading_is_not_claimed_twice(client, of_fake, monkeypatch):
    """Another key settles on 501 between this reconcile's read and its decision."""
    timed_out(client, of_fake)
    real = of_fake._http_call

    def read_then_claim(method, url, *, json_body=None):
        r = real(method, url, json_body=json_body)
        path = idempotency._path("1001", "", "rival")
        idempotency._write(path, {"state": "done", "fingerprint": "other", "created_at": 0, "message_id": 501})
        return r

    monkeypatch.setattr(of_fake, "_http_call", read_then_claim)
    of_fake.respond(page(own(501)))
    assert retry(client).json() == UNCERTAIN


SAME_IN_CHAT = [(PATH, {"text": "<p>hi</p>"}), (PATH, {"text": "  hi\n"}), ("/of/chats/01002/messages", {"text": "hi"})]


@pytest.mark.parametrize("path,body", SAME_IN_CHAT)
def test_another_keyed_send_that_shows_the_same_in_the_chat_blocks_attribution(client, of_fake, path, body):
    timed_out(client, of_fake, key="k1")
    timed_out(client, of_fake, key="k2", body=body, path=path)
    of_fake.respond(page(own(501)))
    assert retry(client, key="k1").json() == UNCERTAIN
    assert len(writes(of_fake)) == 2


@pytest.mark.parametrize("path,body", SAME_IN_CHAT)
def test_an_unkeyed_send_that_shows_the_same_in_the_chat_blocks_attribution(client, of_fake, path, body):
    timed_out(client, of_fake)
    of_fake.respond(own(501))
    client.post(path, headers=H, json=body)
    of_fake.respond(page(own(501)))
    assert retry(client).json() == UNCERTAIN
    assert len(writes(of_fake)) == 2


def test_a_zero_padded_retry_of_a_key_is_still_a_conflict(client, of_fake):
    timed_out(client, of_fake)
    r = client.post("/of/chats/01002/messages", headers=_key(), json={"text": "hi"})
    assert (r.status_code, r.json()["error"]["code"]) == (409, "idempotency_conflict")
    assert len(writes(of_fake)) == 1


def test_sends_that_differ_in_the_chat_do_not_block_a_unique_match(client, of_fake):
    """Another chat, another price, locked text or media: none can be message 501."""
    timed_out(client, of_fake, key="k1")
    timed_out(client, of_fake, key="k2", path="/of/chats/1003/messages")
    timed_out(client, of_fake, key="k3", body={"text": "hi", "price": 5})
    timed_out(client, of_fake, key="k4", body={"text": "hi", "lockedText": True})
    timed_out(client, of_fake, key="k5", body={"text": "hi", "mediaFiles": [9]})
    of_fake.respond(own(510))
    client.post("/of/chats/1003/messages", headers=H, json={"text": "hi"})
    mass = {"text": "hi", "userIds": [1002], "sendNow": True}
    of_fake.fail(curl_errors.Timeout("read timed out"))
    client.post("/of/mass-messaging", headers=_key("k6"), json=mass)
    of_fake.respond(page(own(501)))
    assert retry(client, key="k1").json() == own(501)
    assert len(writes(of_fake)) == 7


def test_an_unresolved_record_without_a_signature_blocks_attribution(client, of_fake):
    timed_out(client, of_fake)
    path = idempotency._path("1001", "", "legacy")
    idempotency._write(path, {"state": "uncertain", "fingerprint": "x", "created_at": time.time()})
    of_fake.respond(page(own(501)))
    assert retry(client).json() == UNCERTAIN


def test_a_read_that_ends_past_the_deadline_attributes_nothing(client, of_fake, monkeypatch):
    """The clock passes the window while the chat is read: the match may be a later send, so the key is unknown."""
    timed_out(client, of_fake)
    shift = [0.0]
    monkeypatch.setattr(idempotency, "time", types.SimpleNamespace(time=lambda: time.time() + shift[0]))
    real = of_fake._http_call

    def slow_read(method, url, *, json_body=None):
        shift[0] = idempotency.RECONCILE_WINDOW_S + 1
        return real(method, url, json_body=json_body)

    monkeypatch.setattr(of_fake, "_http_call", slow_read)
    of_fake.respond(page(own(501)))
    r = retry(client)
    assert (r.status_code, r.json()) == (202, UNKNOWN)
    assert all(json.loads(f.read_text()).get("state") == "unknown"
               for f in idempotency.store_dir("1001").glob("*.json"))
    assert retry(client).json() == UNKNOWN
    assert len(writes(of_fake)) == 1


def test_two_matches_block_attribution_even_after_one_disappears(client, of_fake):
    """Either of 501/502 could be this send; 502 being unsent later proves nothing about 501."""
    timed_out(client, of_fake)
    of_fake.respond(page(own(502), own(501)))
    assert retry(client).json() == UNCERTAIN
    of_fake.respond(page(own(501)))
    assert retry(client).json() == UNCERTAIN
    _age(11)
    assert retry(client).json() == UNKNOWN
    assert len(writes(of_fake)) == 1


FREE_PREVIEWS = {"text": "hi", "previews": [7]}


def test_a_free_unkeyed_send_with_previews_blocks_attribution(client, of_fake):
    """OF drops previews on a free send, so it shows in the chat as the same text message."""
    timed_out(client, of_fake)
    of_fake.respond(own(501))
    client.post(PATH, headers=H, json=FREE_PREVIEWS)
    of_fake.respond(page(own(501)))
    assert retry(client).json() == UNCERTAIN
    assert len(writes(of_fake)) == 2


def test_a_free_keyed_send_with_previews_blocks_attribution(client, of_fake):
    timed_out(client, of_fake, key="k1")
    timed_out(client, of_fake, key="k2", body=FREE_PREVIEWS)
    of_fake.respond(page(own(501)))
    assert retry(client, key="k1").json() == UNCERTAIN
    assert len(writes(of_fake)) == 2


@pytest.mark.parametrize("failure", [curl_errors.Timeout("read timed out"), "5xx"])
def test_a_failed_reconcile_read_stays_202_uncertain_and_never_sends(client, of_fake, failure):
    timed_out(client, of_fake)
    if failure == "5xx":
        of_fake.respond({"error": {"message": "busy"}}, status=503)
    else:
        of_fake.fail(failure)
    r = retry(client)
    assert (r.status_code, r.json()) == (202, UNCERTAIN)
    of_fake.respond(page(own(501)))
    assert retry(client).json() == own(501)
    assert len(writes(of_fake)) == 1


@pytest.mark.parametrize("failure", ["timeout", "malformed", "limit"])
def test_partial_history_keeps_observed_ambiguity(client, of_fake, failure):
    timed_out(client, of_fake)
    of_fake.respond(page(own(510), own(509), more=True))
    if failure == "timeout":
        of_fake.fail(curl_errors.Timeout("second page timed out"))
    elif failure == "malformed":
        of_fake.respond(page("junk"))
    else:
        for mid in range(508, 504, -1):
            of_fake.respond(page(own(mid, text="<p>other</p>"), more=True))
    assert retry(client).json() == UNCERTAIN
    of_fake.respond(page(own(509)))
    r = retry(client)
    assert (r.status_code, r.json()) == (202, UNCERTAIN)
    assert len(writes(of_fake)) == 1


def test_retries_cannot_swap_partial_candidate_for_another(client, of_fake):
    timed_out(client, of_fake)
    of_fake.respond(page(own(502), more=True))
    of_fake.fail(curl_errors.Timeout("second page timed out"))
    assert retry(client).json() == UNCERTAIN
    of_fake.respond(page(own(501)))
    assert retry(client).json() == UNCERTAIN
    assert len(writes(of_fake)) == 1


def test_overlapping_retries_cannot_confirm_a_survivor(client, of_fake, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor

    timed_out(client, of_fake)
    waiting, release = threading.Event(), threading.Event()
    real = of_fake._http_call

    def pause(method, url, *, json_body=None):
        if "before_id=" in url or "id=501" in url:
            waiting.set()
            assert release.wait(5)
        return real(method, url, json_body=json_body)

    monkeypatch.setattr(of_fake, "_http_call", pause)
    of_fake.respond(page(own(502), own(501), more=True))
    of_fake.respond(page(own(501)))
    of_fake.respond(page(own(501)))
    with ThreadPoolExecutor(2) as pool:
        first = pool.submit(retry, client)
        try:
            assert waiting.wait(2)
            second = pool.submit(retry, client)
            from concurrent.futures import wait
            wait([second], timeout=0.25)
        finally:
            release.set()
        assert [x.result().json() for x in (first, second)] == [UNCERTAIN, UNCERTAIN]
    assert len(writes(of_fake)) == 1


def test_negative_zero_unkeyed_rival_blocks_free_confirmation(client, of_fake):
    timed_out(client, of_fake)
    of_fake.respond(own(501))
    assert client.post(PATH, headers=H, json={"text": "hi", "price": -0.0}).status_code == 200
    of_fake.respond(page(own(501)))
    assert retry(client).json() == UNCERTAIN
    assert len(writes(of_fake)) == 2


@pytest.mark.parametrize("broken", [page(own(502), "junk", own(501)), page(own(502), own(501), more=None)])
def test_bad_page_does_not_erase_two_valid_candidates(client, of_fake, broken):
    timed_out(client, of_fake)
    of_fake.respond(broken)
    assert retry(client).json() == UNCERTAIN
    of_fake.respond(page(own(501)))
    assert retry(client).json() == UNCERTAIN
    assert len(writes(of_fake)) == 1


def _records():
    return [json.loads(f.read_text()) for f in idempotency.store_dir("1001").glob("*.json")]


def _wait_for(state, seconds=5):
    deadline = time.time() + seconds
    while time.time() < deadline:
        if [r["state"] for r in _records()] == [state]:
            return
        time.sleep(0.02)
    raise AssertionError(f"records never became {state}: {_records()}")


def test_the_service_resolves_a_timed_out_send_without_a_retry(of_fake, monkeypatch):
    monkeypatch.setattr(idempotency, "RESOLVE_EVERY_S", 0.05)
    make_account("1001")
    with TestClient(upstream.app) as c:
        of_fake.respond(page(own(500, text="<p>older</p>")))
        of_fake.fail(curl_errors.Timeout("read timed out"))
        of_fake.respond(page(own(501), own(500, text="<p>older</p>")))
        r = c.post(PATH, headers=_key(), json={"text": "hi"})
        assert (r.status_code, r.json()) == (202, UNCERTAIN)
        _wait_for("done")
        assert [c[:2] for c in of_fake.calls] == [("GET", NEWEST), ("POST", f"{OF}/chats/1002/messages"), ("GET", SCAN)]
        assert retry(c).json() == own(501)
    assert len(of_fake.calls) == 3
    assert not idempotency._resolvers


def test_background_resolution_only_reads_and_turns_unknown_at_the_deadline(client, of_fake):
    timed_out(client, of_fake)
    of_fake.respond(page(own(500, text="<p>older</p>")))
    idempotency.resolve()
    assert [r["state"] for r in _records()] == ["uncertain"]
    calls = len(of_fake.calls)
    _age(11)
    idempotency.resolve()
    assert [(r["state"], "watermark" in r) for r in _records()] == [("unknown", False)]
    idempotency.resolve()
    assert len(of_fake.calls) == calls
    assert len(writes(of_fake)) == 1
    assert not idempotency._resolvers
    assert retry(client).json() == UNKNOWN


def test_a_failed_background_read_stays_uncertain_and_never_sends(client, of_fake):
    timed_out(client, of_fake)
    of_fake.fail(curl_errors.Timeout("read timed out"))
    idempotency.resolve()
    assert [r["state"] for r in _records()] == ["uncertain"]
    assert len(writes(of_fake)) == 1
    assert idempotency._resolvers


def test_a_disconnect_drops_the_pending_resolution_and_its_client(client, of_fake):
    timed_out(client, of_fake)
    assert idempotency._resolvers
    assert client.delete("/of-accounts/1001", headers=AUTH).status_code == 204
    assert not idempotency._resolvers
    calls = len(of_fake.calls)
    idempotency.resolve()
    assert len(of_fake.calls) == calls


def test_a_send_left_uncertain_by_a_restart_turns_unknown_at_the_deadline_without_a_read(client, of_fake, monkeypatch):
    timed_out(client, of_fake)
    restart(monkeypatch)
    idempotency._resolvers.clear()
    idempotency.expire()
    assert [r["state"] for r in _records()] == ["uncertain"]
    _age(11)
    idempotency.expire()
    assert [(r["state"], "watermark" in r) for r in _records()] == [("unknown", False)]
    assert len(of_fake.calls) == 2


class _Clock:
    def __init__(self):
        self.t = 0.0

    def __call__(self):
        return self.t


def _slow_reads(monkeypatch, of_fake, seconds):
    """Every OF call takes `seconds` on the reconcile clock."""
    clock = _Clock()
    monkeypatch.setattr(idempotency, "_clock", clock)
    real = of_fake._http_call

    def tick(method, url, *, json_body=None):
        clock.t += seconds
        return real(method, url, json_body=json_body)

    monkeypatch.setattr(of_fake, "_http_call", tick)
    return clock


def _paused_reads(monkeypatch, of_fake):
    """Chat scans wait for `release`; `reading` is set once one started."""
    reading, release = threading.Event(), threading.Event()
    real = of_fake._http_call

    def pause(method, url, *, json_body=None):
        if "limit=50" in url:
            reading.set()
            assert release.wait(5)
        return real(method, url, json_body=json_body)

    monkeypatch.setattr(of_fake, "_http_call", pause)
    return reading, release


def _scans(of_fake):
    return [url.split("/chats/")[1].split("/")[0] for _, url, _ in of_fake.calls if "limit=50" in url]


def test_a_blocked_account_never_holds_up_another_accounts_resolution(of_fake, monkeypatch):
    monkeypatch.setattr(idempotency, "RESOLVE_EVERY_S", 0.05)
    make_account("1001")
    make_account("1002")
    release = threading.Event()
    real = of_fake._http_call

    def blocked(method, url, *, json_body=None):
        if "chats/1002/messages?limit=50" in url:
            release.wait(5)
            raise curl_errors.Timeout("blocked account")
        return real(method, url, json_body=json_body)

    monkeypatch.setattr(of_fake, "_http_call", blocked)
    with TestClient(upstream.app) as c:
        try:
            for k in "abcde":
                timed_out(c, of_fake, key=k)
            timed_out(c, of_fake, key="fast", path="/of/chats/2001/messages", **{"x-of-proxy-account-id": "1002"})
            of_fake.respond(page(own(501), own(500, text="<p>older</p>")))
            deadline = time.time() + 2
            while time.time() < deadline:
                if [json.loads(f.read_text())["state"] for f in idempotency.store_dir("1002").glob("*.json")] == ["done"]:
                    break
                time.sleep(0.02)
            else:
                raise AssertionError("the fast account waited behind the blocked one")
        finally:
            release.set()
    assert len(writes(of_fake)) == 6


def test_each_pass_is_bounded_and_the_next_starts_with_the_sends_it_did_not_read(client, of_fake, monkeypatch):
    timed_out(client, of_fake, key="a")
    timed_out(client, of_fake, key="b", path="/of/chats/1003/messages")
    _slow_reads(monkeypatch, of_fake, 25)
    for _ in range(2):
        of_fake.respond(page(own(500, text="<p>older</p>")))
        idempotency.resolve()
    assert _scans(of_fake) == ["1002", "1003"]
    assert len(writes(of_fake)) == 2


def test_a_retry_reads_within_its_budget_and_keeps_what_it_saw(client, of_fake, monkeypatch):
    timed_out(client, of_fake)
    clock = _slow_reads(monkeypatch, of_fake, 25)
    of_fake.respond(page(own(501), more=True))
    for mid in (700, 701, 702, 703):
        of_fake.respond(page(own(mid, text="<p>other</p>"), more=True))
    r = retry(client)
    assert (r.status_code, r.json()) == (202, UNCERTAIN)
    assert _scans(of_fake) == ["1002"]
    assert clock.t < 65
    assert [r.get("candidate_id") for r in _records()] == [501]


def test_a_retry_does_not_wait_behind_a_background_read(client, of_fake, monkeypatch):
    monkeypatch.setattr(idempotency, "RETRY_BUDGET_S", 0.2)
    timed_out(client, of_fake)
    reading, release = _paused_reads(monkeypatch, of_fake)
    of_fake.respond(page(own(500, text="<p>older</p>")))
    bg = threading.Thread(target=idempotency.resolve)
    bg.start()
    try:
        assert reading.wait(2)
        start = time.monotonic()
        r = retry(client)
        elapsed = time.monotonic() - start
    finally:
        release.set()
        bg.join(5)
    assert (r.status_code, r.json()) == (202, UNCERTAIN)
    assert elapsed < 1
    assert _scans(of_fake) == ["1002"]


@pytest.mark.parametrize("reader", ["background", "retry"])
def test_a_disconnect_during_page_one_reads_no_page_two(client, of_fake, monkeypatch, reader):
    timed_out(client, of_fake)
    reading, release = _paused_reads(monkeypatch, of_fake)
    of_fake.respond(page(own(700, text="<p>other</p>"), more=True))
    t = threading.Thread(target=idempotency.resolve if reader == "background" else lambda: retry(client))
    t.start()
    try:
        assert reading.wait(2)
        assert client.delete("/of-accounts/1001", headers=AUTH).status_code == 204
    finally:
        release.set()
        t.join(5)
    assert _scans(of_fake) == ["1002"]
    assert not idempotency._resolvers
    assert [r["state"] for r in _records()] == ["unknown"]


def _replace_client(of_fake):
    """Serve the account from a fresh client, as the pool does after an eviction."""
    fresh = OFFake()
    upstream.app.dependency_overrides[upstream.account_client] = lambda: fresh
    return fresh


@pytest.mark.parametrize("reader", ["background", "retry"])
def test_an_evicted_client_reads_no_page_two(client, of_fake, monkeypatch, reader):
    client_pool._POOL["1001"] = of_fake
    timed_out(client, of_fake)
    reading, release = _paused_reads(monkeypatch, of_fake)
    of_fake.respond(page(own(700, text="<p>other</p>"), more=True))
    t = threading.Thread(target=idempotency.resolve if reader == "background" else lambda: retry(client))
    t.start()
    try:
        assert reading.wait(2)
        client_pool.evict("1001")
    finally:
        release.set()
        t.join(5)
    assert _scans(of_fake) == ["1002"]
    assert len(writes(of_fake)) == 1


def test_background_resolution_drops_an_evicted_client_and_a_retry_reads_with_its_replacement(client, of_fake):
    client_pool._POOL["1001"] = of_fake
    timed_out(client, of_fake)
    client_pool.evict("1001")
    calls = len(of_fake.calls)
    idempotency.resolve()
    assert len(of_fake.calls) == calls
    assert not idempotency._resolvers
    fresh = _replace_client(of_fake)
    fresh.respond(page(own(501), own(500, text="<p>older</p>")))
    assert retry(client).json() == own(501)
    assert len(of_fake.calls) == calls
    assert [c[0] for c in fresh.calls] == ["GET"]


class _TimedHttp:
    """OF at the socket on a fake clock: a call takes its scripted seconds, or times out at the timeout it was given."""

    def __init__(self, clock, script):
        self.clock, self.script, self.calls = clock, script, []

    def _call(self, method, url, timeout):
        self.calls.append((method, url, timeout))
        seconds, answer = self.script.pop(0)
        if seconds > timeout:
            self.clock.t += timeout
            raise curl_errors.Timeout("synthetic timeout")
        self.clock.t += seconds
        if isinstance(answer, BaseException):
            raise answer
        r = Response()
        r.status_code, r.ok, r.url = 200, True, url
        r.content = answer if isinstance(answer, bytes) else json.dumps(answer).encode()
        r.headers = Headers({"content-type": "application/json"})
        return r

    def get(self, url, headers=None, timeout=None, **_):
        return self._call("GET", url, timeout)

    def request(self, method, url, json=None, headers=None, timeout=None, **_):
        return self._call(method, url, timeout)


def _cold_client(client, monkeypatch, script):
    """A pooled client that has not fetched its x-hash yet, its calls timed on one fake clock."""
    clock = _Clock()
    monkeypatch.setattr(of_client, "_clock", clock, raising=False)
    monkeypatch.setattr(idempotency, "_clock", clock)
    cold = OFClient(FAKE_SESSION, proxies={"https": "http://203.0.113.10:8080"})
    cold.http = _TimedHttp(clock, script)
    upstream.app.dependency_overrides[upstream.account_client] = lambda: cold
    return clock, cold.http


def _refused():
    msg = "CONNECT tunnel failed, response 403"
    return curl_errors.code2error(CurlECode.RECV_ERROR, msg)(msg, CurlECode.RECV_ERROR)


HANGS = (10_000, None)


def test_a_cold_client_send_that_times_out_answers_202_within_the_deadline(client, of_fake, monkeypatch):
    clock, http = _cold_client(client, monkeypatch, [(20, b"hash"), (20, page(own(500))), HANGS])
    r = retry(client)
    assert (r.status_code, r.json()) == (202, UNCERTAIN)
    assert [c[0] for c in http.calls] == ["GET", "GET", "POST"]
    assert clock.t <= idempotency.SEND_DEADLINE_S


@pytest.mark.parametrize("script,posts", [
    ([(25, b"hash"), (29, _refused()), (29, _refused()), (5, page(own(500))), HANGS], 0),
    ([(20, b"hash"), (20, page(own(500))), (20, _refused()), (5, own(501))], 1),
])
def test_retries_past_the_deadline_send_nothing_and_free_the_key(client, of_fake, monkeypatch, script, posts):
    clock, http = _cold_client(client, monkeypatch, script)
    r = retry(client)
    assert (r.status_code, r.json()["error"]["code"]) == (504, "of_timeout")
    assert sum(c[0] == "POST" for c in http.calls) == posts
    assert clock.t <= idempotency.SEND_DEADLINE_S
    assert [r["state"] for r in _records()] == ["failed"]


GIF = {"text": "", "giphyId": "gif_1"}
REPLY = {"text": "hi", "replyToMessageId": 400}


@pytest.mark.parametrize("body,sent", [
    (GIF, own(501, text="", giphyId="gif_1")),
    ({"text": "lol", "giphyId": "gif_1"}, own(501, text="<p>lol</p>", giphyId="gif_1")),
    (REPLY, own(501, replyToMessage={"id": 400, "text": "<p>older</p>"})),
    ({**REPLY, **GIF}, own(501, text="", giphyId="gif_1", replyToMessage={"id": 400})),
])
def test_a_reply_or_gif_send_reconciles_only_against_its_own_evidence(client, of_fake, body, sent):
    timed_out(client, of_fake, body=body)
    of_fake.respond(page(sent))
    assert retry(client, body=body).json() == sent
    assert len(writes(of_fake)) == 1


@pytest.mark.parametrize("body,other", [
    (GIF, own(501, text="")),
    (GIF, own(501, text="", giphyId="gif_2")),
    (GIF, own(501, text="", giphyId=None)),
    (GIF, own(501, text="<p></p>", giphyId="gif_1")),
    (GIF, own(501, text="", giphyId="gif_1", replyToMessage={"id": 400})),
    (GIF, own(501, text="", giphyId="gif_1", mediaCount=1, media=[{"id": 7}])),
    (REPLY, own(501)),
    (REPLY, own(501, replyToMessage=None)),
    (REPLY, own(501, replyToMessage={"id": 401})),
    (REPLY, own(501, replyToMessage={"id": "400"})),
    (REPLY, own(501, replyToMessage={})),
    (REPLY, own(501, replyToMessage=400)),
    (REPLY, own(501, replyToMessage={"id": 400}, giphyId="gif_1")),
    ({**REPLY, **GIF}, own(501, text="", giphyId="gif_1")),
    ({**REPLY, **GIF}, own(501, text="", replyToMessage={"id": 400})),
])
def test_a_reply_or_gif_send_never_confirms_without_matching_evidence(client, of_fake, body, other):
    timed_out(client, of_fake, body=body)
    of_fake.respond(page(other))
    assert retry(client, body=body).json() == UNCERTAIN
    _age(11)
    assert retry(client, body=body).json() == UNKNOWN
    assert len(writes(of_fake)) == 1


def test_an_unkeyed_identical_reply_or_gif_send_blocks_attribution(client, of_fake):
    for k, body, sent in (("k1", GIF, own(501, text="", giphyId="gif_1")),
                          ("k2", REPLY, own(502, replyToMessage={"id": 400}))):
        timed_out(client, of_fake, key=k, body=body)
        of_fake.respond(sent)
        client.post(PATH, headers=H, json=body)
        of_fake.respond(page(sent))
        assert retry(client, key=k, body=body).json() == UNCERTAIN
    assert len(writes(of_fake)) == 4


def test_rival_replies_to_other_messages_and_other_gifs_do_not_block_a_unique_match(client, of_fake):
    timed_out(client, of_fake, key="k1", body=REPLY)
    timed_out(client, of_fake, key="k2", body={**REPLY, "replyToMessageId": 401})
    timed_out(client, of_fake, key="k3", body={"text": "hi"})
    timed_out(client, of_fake, key="k4", body={**GIF, "text": "hi"})
    mine = own(510, replyToMessage={"id": 400})
    of_fake.respond(page(mine, own(509, replyToMessage={"id": 401}), own(508), own(507, giphyId="gif_1")))
    assert retry(client, key="k1", body=REPLY).json() == mine
    assert len(writes(of_fake)) == 4


@pytest.mark.parametrize("keyed", [True, False])
@pytest.mark.parametrize("body,rival,observed", [
    ({"text": "hi"}, REPLY, own(501)),
    ({"text": "hi"}, {"text": "hi", "giphyId": "gif_1"}, own(501)),
    ({"text": "hi"}, {**REPLY, "giphyId": "gif_1"}, own(501)),
    (REPLY, {**REPLY, "giphyId": "gif_1"}, own(501, replyToMessage={"id": 400})),
    (GIF, {**GIF, "replyToMessageId": 400}, own(501, text="", giphyId="gif_1")),
])
def test_partial_history_cannot_hide_a_rival_reply_or_gif(client, of_fake, keyed, body, rival, observed):
    timed_out(client, of_fake, body=body)
    if keyed:
        timed_out(client, of_fake, key="k2", body=rival)
    else:
        of_fake.respond(own(501))
        assert client.post(PATH, headers=H, json=rival).status_code == 200
    of_fake.respond(page(observed))
    assert retry(client, body=body).json() == UNCERTAIN
    assert len(writes(of_fake)) == 2


@pytest.mark.parametrize("metadata", [
    {"replyToMessage": {}}, {"replyToMessage": {"id": 400}}, {"replyToMessage": []},
    {"replyToMessage": 400}, {"giphyId": False}, {"giphyId": []},
])
def test_plain_send_rejects_unexpected_reply_or_gif_metadata(client, of_fake, metadata):
    timed_out(client, of_fake, body={"text": "hi"})
    of_fake.respond(page(own(501, **metadata)))
    assert retry(client, body={"text": "hi"}).json() == UNCERTAIN


@pytest.mark.parametrize("gif", [None, ""])
def test_plain_send_accepts_empty_gif_and_null_quote(client, of_fake, gif):
    timed_out(client, of_fake, body={"text": "hi"})
    sent = own(501, replyToMessage=None, giphyId=gif)
    of_fake.respond(page(sent))
    assert retry(client, body={"text": "hi"}).json() == sent


def test_unkeyed_gif_reply_uses_one_history_slot(client, of_fake, monkeypatch):
    monkeypatch.setattr(idempotency, "UNKEYED_MAX", 3)
    for i in range(3):
        of_fake.respond(own(501 + i))
        assert client.post(PATH, headers=H, json={**REPLY, **GIF}).status_code == 200
    assert len(idempotency._unkeyed["1001"]) == 3
    assert "1001" not in idempotency._unkeyed_lost
