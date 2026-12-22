import asyncio
import logging
from types import SimpleNamespace

import pytest
from conftest import frame, key_paths, make_account, new_session, payload_fixture

import client_pool
import proxies
import pump
import session_commit
from of_client import OFAPIError
from of_ws import SessionExpired
from pump import Supervisor


class FakeHub:
    def __init__(self):
        self.frames = []

    def publish(self, f):
        self.frames.append(f)


class FakeClient:
    def __init__(self, aid, proxy_url="http://203.0.113.10:8080"):
        self.aid, self.proxy_url = aid, proxy_url


class FakeSource:
    """One feed per pump start: the test pushes OF frames, or an exception to raise."""

    def __init__(self):
        self.starts = []
        self.feeds = []
        self.closed = 0

    async def __call__(self, client):
        feed = asyncio.Queue()
        self.starts.append(client.aid)
        self.feeds.append(feed)
        try:
            while True:
                item = await feed.get()
                if isinstance(item, BaseException):
                    raise item
                yield item
        finally:
            self.closed += 1


def supervisor(hub=None, **kw):
    src = FakeSource()
    kw.setdefault("client_factory", FakeClient)
    return Supervisor(hub or FakeHub(), source=src, **kw), src


@pytest.fixture(autouse=True)
def inline_threads(monkeypatch):
    """Run `asyncio.to_thread` inline so `settle()` does not race a real worker thread."""
    async def inline(func, /, *args, **kwargs):
        return func(*args, **kwargs)

    monkeypatch.setattr(asyncio, "to_thread", inline)


@pytest.fixture
def evicted(monkeypatch):
    calls = []
    monkeypatch.setattr(client_pool, "evict", lambda aid=None: calls.append(aid))
    return calls


async def settle():
    for _ in range(5):
        await asyncio.sleep(0)


def test_pump_classifies_frames_into_the_hub(evicted):
    async def main():
        hub = FakeHub()
        sup, src = supervisor(hub)
        make_account("100001")
        await sup.reconcile()
        await settle()
        assert src.starts == ["100001"] and evicted == ["100001"]
        assert sup.status("100001") == "connecting"
        src.feeds[0].put_nowait(frame("connected"))
        src.feeds[0].put_nowait(frame("counters"))
        src.feeds[0].put_nowait(frame("api2_chat_message.received"))
        await settle()
        assert sup.status("100001") == "active"
        assert [f["type"] for f in hub.frames] == ["messages.received"]
        assert hub.frames[0]["account_id"] == 100001
        await sup.reconcile()  # nothing changed: same pump keeps running
        assert src.starts == ["100001"]
        await sup.stop()
        assert src.closed == 1

    asyncio.run(main())


def test_restart_on_session_change(evicted):
    async def main():
        sup, src = supervisor()
        make_account("100001")
        await sup.reconcile()
        await settle()
        new_session("100001", bump=5)
        await sup.reconcile()
        await settle()
        assert src.starts == ["100001", "100001"]
        assert src.closed == 1  # the old pump was stopped
        assert evicted == ["100001", "100001"]
        await sup.stop()

    asyncio.run(main())


def test_restart_on_proxy_change(evicted):
    async def main():
        sup, src = supervisor()
        make_account("100001")
        await sup.reconcile()
        await settle()
        proxies.upsert({"label": "acct-100001", "scheme": "http", "host": "203.0.113.11", "port": 8080})
        await sup.reconcile()
        await settle()
        assert src.starts == ["100001", "100001"] and src.closed == 1
        assert evicted == ["100001", "100001"]
        await sup.stop()

    asyncio.run(main())


def test_session_expiry_stops_the_pump_until_a_new_session(evicted):
    async def main():
        hub = FakeHub()
        sup, src = supervisor(hub)
        make_account("100001")
        await sup.reconcile()
        await settle()
        src.feeds[0].put_nowait(SessionExpired("/users/me answered 401"))
        await settle()
        assert sup.status("100001") == sup.blocker("100001") == "session_expired"
        [ev] = hub.frames
        assert ev["type"] == "accounts.session_expired" and ev["account_id"] == 100001
        mtime = sup.key("100001")[0]
        assert ev["id"] == f"account.session_expired:100001:{int(mtime)}"  # v4's id: same dedup key
        assert ev["payload"]["latestAuthAttempt"]["completed_at"] == ev["ts"]
        assert ev["amount_cents"] is None and ev["payload"]["state"] == "session_expired"
        assert key_paths(ev["payload"]) == key_paths(payload_fixture("accounts.session_expired")["payload"])
        for _ in range(2):  # later reconciles neither restart nor re-announce
            await sup.reconcile()
            await settle()
        assert src.starts == ["100001"] and len(hub.frames) == 1
        new_session("100001", bump=5)
        await sup.reconcile()
        await settle()
        assert src.starts == ["100001", "100001"]
        assert sup.status("100001") == "connecting"
        await sup.stop()

    asyncio.run(main())


def test_a_stale_pump_does_not_announce_expiry(evicted):
    async def main():
        hub = FakeHub()
        sup, src = supervisor(hub)
        make_account("100001")
        await sup.reconcile()
        await settle()
        new_session("100001", bump=5)  # a new session lands before the old pump's 401 arrives
        src.feeds[0].put_nowait(SessionExpired("/users/me answered 401"))
        await settle()
        assert hub.frames == []
        await sup.reconcile()
        await settle()
        assert sup.status("100001") == "connecting" and src.starts == ["100001", "100001"]
        await sup.stop()

    asyncio.run(main())


def test_an_expiry_from_a_pump_outlived_by_a_new_proxy_is_announced(evicted):
    async def main():
        hub = FakeHub()
        sup, src = supervisor(hub)
        make_account("100001")
        await sup.reconcile()
        await settle()
        # Same session, new proxy, before the old pump's /users/me refusal arrives: the session is
        # the one that expired, so its workspace hears about it.
        proxies.upsert({"label": "acct-100001", "scheme": "http", "host": "203.0.113.11", "port": 8080})
        src.feeds[0].put_nowait(SessionExpired("/users/me answered 400"))
        await settle()
        assert sup.status("100001") == "session_expired"
        assert [(f["type"], f["account_id"]) for f in hub.frames] == [("accounts.session_expired", 100001)]
        sup.mark_expired("100001")  # a later REST refusal on the new proxy announces nothing more
        await sup.reconcile()
        await settle()
        assert src.starts == ["100001"] and len(hub.frames) == 1
        await sup.stop()

    asyncio.run(main())


def test_a_crashed_pump_is_restarted(evicted):
    async def main():
        sup, src = supervisor()
        make_account("100001")
        await sup.reconcile()
        await settle()
        src.feeds[0].put_nowait(RuntimeError("boom"))
        await settle()
        await sup.reconcile()
        await settle()
        assert src.starts == ["100001", "100001"]
        await sup.stop()

    asyncio.run(main())


def test_no_pump_without_session_or_proxy(evicted):
    async def main():
        sup, src = supervisor()
        make_account("100001", session=False)
        make_account("100002", proxy=False)
        await sup.reconcile()
        await settle()
        assert src.starts == []
        assert (sup.status("100001"), sup.status("100002")) == ("no_session", "no_proxy")
        sup.require_proxy = False
        await sup.reconcile()
        await settle()
        assert src.starts == ["100002"]
        await sup.stop()

    asyncio.run(main())


def test_a_client_built_without_a_proxy_never_connects(evicted):
    async def main():
        sup, src = supervisor(client_factory=lambda aid: FakeClient(aid, proxy_url=None))
        make_account("100001")
        await sup.reconcile()
        await settle()
        assert src.starts == []
        await sup.reconcile()  # fails closed again; each reconcile retries
        await settle()
        assert src.starts == []
        sup.client_factory = FakeClient
        await sup.reconcile()
        await settle()
        assert src.starts == ["100001"]
        await sup.stop()

    asyncio.run(main())


def test_removed_account_stops_its_pump(evicted, monkeypatch):
    async def main():
        sup, src = supervisor()
        make_account("100001")
        await sup.reconcile()
        await settle()
        monkeypatch.setattr(pump.accounts, "account_ids", lambda: frozenset())
        await sup.reconcile()
        await settle()
        assert src.closed == 1 and sup._pumps == {}

    asyncio.run(main())


def test_a_removed_account_is_announced_disconnected_once(evicted):
    async def main():
        hub = FakeHub()
        sup, src = supervisor(hub)
        make_account("100001")
        make_account("100002")
        await sup.reconcile()
        await settle()
        assert pump.accounts.delete_account("100001")
        for _ in range(3):
            await sup.reconcile()
            await settle()
        [f] = hub.frames
        assert (f["type"], f["account_id"], f["payload"], f["amount_cents"]) == (
            "accounts.disconnected", 100001, {"state": "disconnected"}, None)
        assert f["id"].startswith("accounts.disconnected:100001:")
        assert src.starts == ["100001", "100002"] and src.closed == 1
        await sup.stop()

    asyncio.run(main())


def test_no_disconnect_on_restarts_expiry_or_an_account_gone_while_down(evicted, monkeypatch):
    async def main():
        hub = FakeHub()
        sup, src = supervisor(hub)
        make_account("100001")
        make_account("100002")
        await sup.reconcile()
        await settle()
        new_session("100001", bump=5)  # a new session restarts the pump
        src.feeds[1].put_nowait(RuntimeError("socket dropped"))  # 100002's pump crashes, then restarts
        await settle()
        await sup.reconcile()
        await settle()
        src.feeds[-1].put_nowait(SessionExpired("/users/me answered 400"))
        await settle()
        await sup.reconcile()
        await settle()
        assert [f["type"] for f in hub.frames] == ["accounts.session_expired"]
        await sup.stop()

        # A process restart: a fresh supervisor never announces what it did not see go.
        assert pump.accounts.delete_account("100002")
        hub2 = FakeHub()
        sup2, _ = supervisor(hub2)
        await sup2.reconcile()
        await sup2.reconcile()
        await settle()
        assert hub2.frames == []
        await sup2.stop()

    asyncio.run(main())


def test_a_withdrawn_capture_is_not_announced(evicted, monkeypatch):
    """A first capture that failed validation is rolled back: it was never connected, so its removal is no
    disconnect, even when a reconcile saw it in between."""
    async def main():
        hub = FakeHub()
        sup, _ = supervisor(hub)
        make_account("100001")
        await sup.reconcile()
        await settle()

        def refuse(*a, **kw):
            raise OFAPIError("401 /users/me")
        monkeypatch.setattr(session_commit.OFClient, "from_session_file", refuse)
        with pytest.raises(OFAPIError):
            session_commit.commit_captured_session(
                "100001", session_path=pump.accounts.account_dir("100001") / "latest.json", entry=None,
                new_entry=None, snapshot=None, had_session=False, supervisor=sup)
        assert not pump.accounts.is_account("100001")
        await sup.reconcile()
        await settle()
        assert hub.frames == []

        sup.withdraw("100003")  # rolled back before any reconcile saw it
        await sup.reconcile()
        make_account("100001")  # both connected for real later: their removals are announced
        make_account("100003")
        await sup.reconcile()
        assert pump.accounts.delete_account("100001") and pump.accounts.delete_account("100003")
        await sup.reconcile()
        await settle()
        assert [(f["type"], f["account_id"]) for f in hub.frames] == [
            ("accounts.disconnected", 100001), ("accounts.disconnected", 100003)]
        await sup.stop()

    asyncio.run(main())


def test_a_retry_that_connects_clears_the_withdrawal(evicted, monkeypatch):
    """A failed first capture, then a successful one, with no reconcile in between: the account is connected,
    so its later removal is announced."""
    async def main():
        hub = FakeHub()
        sup, _ = supervisor(hub)
        await sup.reconcile()
        make_account("100001")
        path = pump.accounts.account_dir("100001") / "latest.json"
        commit = {"session_path": path, "entry": None, "new_entry": None, "snapshot": None, "had_session": False,
                  "supervisor": sup}

        def refuse(*a, **kw):
            raise OFAPIError("401 /users/me")
        monkeypatch.setattr(session_commit.OFClient, "from_session_file", refuse)
        with pytest.raises(OFAPIError):
            session_commit.commit_captured_session("100001", **commit)
        make_account("100001")
        monkeypatch.setattr(session_commit.OFClient, "from_session_file",
                            lambda *a, **kw: SimpleNamespace(me=lambda: {"username": "u"}))
        session_commit.commit_captured_session("100001", **commit)

        await sup.reconcile()
        assert pump.accounts.delete_account("100001")
        await sup.reconcile()
        await settle()
        assert [(f["type"], f["account_id"]) for f in hub.frames] == [("accounts.disconnected", 100001)]
        await sup.stop()

    asyncio.run(main())


def test_a_removed_session_is_announced_even_when_the_account_dir_stays(evicted):
    async def main():
        hub = FakeHub()
        sup, _ = supervisor(hub)
        make_account("100001")
        await sup.reconcile()
        await settle()
        (pump.accounts.account_dir("100001") / "latest.json").unlink()
        assert "100001" in pump.accounts.account_ids()
        for _ in range(2):
            await sup.reconcile()
            await settle()
        assert [(f["type"], f["account_id"]) for f in hub.frames] == [("accounts.disconnected", 100001)]
        await sup.stop()

    asyncio.run(main())


def test_an_expiry_is_announced_once_per_session(evicted):
    async def main():
        hub = FakeHub()
        sup, src = supervisor(hub)
        make_account("100001")
        await sup.reconcile()
        await settle()
        src.feeds[0].put_nowait(SessionExpired("/users/me answered 400"))
        await settle()
        assert sup.status("100001") == "session_expired"
        assert [f["type"] for f in hub.frames] == ["accounts.session_expired"]
        sup.mark_expired("100001")  # a later REST 401 on the same session announces nothing
        await sup.reconcile()
        await settle()
        assert src.starts == ["100001"] and len(hub.frames) == 1
        await sup.stop()

    asyncio.run(main())


class StubPoller:
    """Waits forever, or with `refused` answers its first poll with OF's 401."""
    interval = 60

    def __init__(self, account_id, name, *, refused, cancelled):
        self.account_id, self.name, self.refused, self.cancelled = account_id, name, refused, cancelled

    async def poll(self):
        if self.refused:
            raise OFAPIError("401", response=SimpleNamespace(status_code=401))
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            self.cancelled.append(self.name)
            raise


@pytest.mark.parametrize("refused_by", ["sent", "mass"])
def test_the_pollers_run_with_the_pump_and_either_one_expires_the_session(evicted, refused_by):
    async def main():
        hub = FakeHub()
        started, cancelled = {}, []

        def factory(name):
            def build(account_id, client, publish):
                started[name] = (account_id, client.aid)
                return StubPoller(account_id, name, refused=name == refused_by, cancelled=cancelled)
            return build

        sup, src = supervisor(hub, pollers={"sent": factory("sent"), "mass": factory("mass")})
        make_account("100001")
        await sup.reconcile()
        await settle()
        assert started == {"sent": (100001, "100001"), "mass": (100001, "100001")}
        assert src.starts == ["100001"]
        assert sup.status("100001") == "session_expired"  # the refused poller's loop called on_expired
        assert [f["type"] for f in hub.frames] == ["accounts.session_expired"]
        await sup.stop()
        assert cancelled == [{"sent": "mass", "mass": "sent"}[refused_by]] and src.closed == 1

    asyncio.run(main())


def test_a_poller_that_dies_is_logged(evicted, caplog, monkeypatch):
    async def main():
        def boom(*args):
            raise OverflowError("boom")

        sup, src = supervisor(pollers={"sent": lambda aid, *_: StubPoller(aid, "sent", refused=True, cancelled=[])})
        monkeypatch.setattr(sup, "mark_expired", boom)
        make_account("100001")
        with caplog.at_level(logging.ERROR, logger="upstream.pump"):
            await sup.reconcile()
            await settle()
            await settle()  # the poller's task, then its done callback
        assert src.starts == ["100001"]
        [rec] = [r for r in caplog.records if "sent poller" in r.getMessage()]
        assert rec.getMessage().startswith("sent poller died account=100001")
        assert isinstance(rec.exc_info[1], OverflowError)
        await sup.stop()

    asyncio.run(main())


def test_partial_pointer_then_recovery_is_not_a_disconnect(evicted):
    async def main():
        hub = FakeHub()
        sup, _ = supervisor(hub)
        make_account("100001")
        await sup.reconcile()
        await settle()
        pointer = pump.accounts.account_dir("100001") / "latest.json"
        original = pointer.read_bytes()
        for content in (b"{", b"{}", b"null", original):
            pointer.write_bytes(content)
            await sup.reconcile()
            await settle()
        assert hub.frames == []
        pump.accounts.latest_session_path("100001").unlink()
        await sup.reconcile()
        await sup.reconcile()
        assert [f["type"] for f in hub.frames] == ["accounts.disconnected"]
        await sup.stop()

    asyncio.run(main())


def test_reconcile_during_failed_reconnect_skips_transient_absence(evicted, monkeypatch):
    import threading
    monkeypatch.setattr(asyncio, "to_thread", asyncio.threads.to_thread)

    async def main():
        hub = FakeHub()
        sup, _ = supervisor(hub)
        make_account("100001")
        await sup.reconcile()
        await settle()
        pointer = pump.accounts.account_dir("100001") / "latest.json"
        original = pointer.read_bytes()
        absent, resume = threading.Event(), threading.Event()

        def rollback(*args):
            pointer.unlink()
            absent.set()
            try:
                assert resume.wait(3)
            finally:
                pointer.write_bytes(original)

        def refuse(*args, **kwargs):
            raise OFAPIError("refused")

        monkeypatch.setattr(session_commit, "rollback_account", rollback)
        monkeypatch.setattr(session_commit.OFClient, "from_session_file", refuse)
        failed = asyncio.create_task(asyncio.to_thread(
            session_commit.commit_captured_session, "100001", session_path=pointer, entry=None,
            new_entry=None, snapshot=(set(), {}), had_session=True, supervisor=sup))
        try:
            assert await asyncio.to_thread(absent.wait, 2)
            checking = asyncio.create_task(sup.reconcile())
            await asyncio.wait({checking}, timeout=0.15)
        finally:
            resume.set()
        with pytest.raises(OFAPIError):
            await failed
        await checking
        assert not hub.frames
        assert pump.accounts.delete_account("100001")
        await sup.reconcile()
        assert [f["type"] for f in hub.frames] == ["accounts.disconnected"]
        await sup.stop()

    asyncio.run(main())
