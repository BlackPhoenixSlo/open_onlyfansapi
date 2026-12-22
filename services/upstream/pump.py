"""Per-account OF socket pumps (Supervisor) and the `/ws` fan-out (Hub).

One process, one event loop: the Supervisor runs one task per account that has a
session (and a proxy while proxies are required), classifies each OF frame and
publishes the result to the Hub, which copies it into a bounded queue per
connected `/ws` socket. A socket that falls 1000 frames behind, or stalls a send for
10 s, is closed with 1013 and the gateway reconnects. The Hub keeps the last
`WS_REPLAY_FRAMES` (1000) events, at most `REPLAY_BYTES` (32 MiB) of them, numbered
`seq` within this process's `epoch`; a fresh sequenced socket first gets a `cursor`
frame (the current `epoch`/`seq`), and a socket that resumes with `after`+`epoch`
gets the ones it missed, preceded by a `gap` frame when they are no longer all kept
(overflow) or the process restarted.
"""
from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import os
import secrets
import threading
import time
from collections import deque
from collections.abc import AsyncIterator, Callable, Mapping
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

import accounts
import client_pool
import events
import poll_loop
import proxies
from of_ws import OFWebSocket, SessionExpired

log = logging.getLogger("upstream.pump")

QUEUE_SIZE = 1000
HEARTBEAT_S = 30
RECONCILE_S = 30
SEND_TIMEOUT_S = 10
NO_SOCKET_WARN_S = 60
CLOSE_TRY_AGAIN_LATER = 1013
REPLAY_FRAMES = 1000
REPLAY_BYTES = 32 * 1024 * 1024

FrameSource = Callable[[Any], AsyncIterator[dict]]
ClientFactory = Callable[[str], Any]
# Builds a poller for each pump start (its interval bound) from the account id, client and publish; the pump runs
# it in `poll_loop` until the pump stops.
PollerFactory = Callable[[int, Any, poll_loop.Publish], poll_loop.PollerLike]


async def of_frames(client: Any) -> AsyncIterator[dict]:
    """The real frame source: OF's socket for an already-built OFClient."""
    ws = OFWebSocket(client)
    try:
        async for frame in ws.events():
            yield frame
    finally:
        ws.stop()


# ─── Hub ──────────────────────────────────────────────────────────

_CLOSE = object()  # queued in place of the backlog when a socket overflows


class Hub:
    def __init__(self, queue_size: int = QUEUE_SIZE, send_timeout: float = SEND_TIMEOUT_S,
                 ring_size: int | None = None, ring_bytes: int = REPLAY_BYTES) -> None:
        self.queue_size = queue_size
        self.send_timeout = send_timeout
        self.ring_size = max(0, ring_size if ring_size is not None else int(
            os.environ.get("WS_REPLAY_FRAMES") or REPLAY_FRAMES))
        self.epoch = secrets.token_hex(8)
        self._seq = 0
        self.ring_bytes = max(0, ring_bytes)
        self._ring: deque[tuple[int, dict, int]] = deque()  # (seq, frame, its JSON size)
        self._ring_size_bytes = 0
        self._queues: dict[asyncio.Queue, bool] = {}  # queue → sequenced
        self._unsent = 0             # events published while no socket was connected
        self._unsent_logged_at = float("-inf")  # not 0.0: monotonic() can be < 60 s on a fresh host

    def _render(self, seq: int | None, frame: dict, sequenced: bool) -> dict:
        return {**frame, "seq": seq, "epoch": self.epoch} if sequenced and seq is not None else frame

    def publish(self, frame: dict) -> None:
        seq = None
        if frame.get("type") != "heartbeat":
            self._seq = seq = self._seq + 1
            size = len(json.dumps(frame, separators=(",", ":")))
            self._ring.append((seq, frame, size))
            self._ring_size_bytes += size
            while len(self._ring) > self.ring_size or self._ring_size_bytes > self.ring_bytes:
                self._ring_size_bytes -= self._ring.popleft()[2]
        if not self._queues and frame.get("type") != "heartbeat":
            self._unsent += 1
            now = time.monotonic()
            if now - self._unsent_logged_at >= NO_SOCKET_WARN_S:
                log.warning("no /ws consumer: %d event(s) not sent live since the last warning (kept for resume while the "
                            "replay ring holds them)", self._unsent)
                self._unsent, self._unsent_logged_at = 0, now
        for q, sequenced in list(self._queues.items()):
            try:
                q.put_nowait(self._render(seq, frame, sequenced))
            except asyncio.QueueFull:
                # Slow consumer: drop its backlog, close it with 1013.
                self._queues.pop(q, None)
                dropped = q.qsize() + 1
                while not q.empty():
                    q.get_nowait()
                q.put_nowait(_CLOSE)
                log.warning("/ws consumer overflowed: dropped %d frame(s), closing 1013", dropped)

    async def heartbeat(self, interval: float = HEARTBEAT_S) -> None:
        while True:
            await asyncio.sleep(interval)
            self.publish({"type": "heartbeat", "ts": events.iso(datetime.now(UTC))})

    def _backlog(self, after: int, epoch: str) -> list[dict]:
        """The kept frames after `after` (in `epoch`), behind a `gap` frame when some may be missing: the ring no
        longer holds them (`overflow`), the cursor is from another process (`restart`) or ahead of this one
        (`unknown_cursor`). The gap's `seq` is the last missing one, the cursor to keep once the gap is handled."""
        oldest = self._ring[0][0] if self._ring else self._seq + 1
        if epoch == self.epoch and after <= self._seq:
            frames = [self._render(s, f, True) for s, f, _ in self._ring if s > after]
            if after >= oldest - 1:
                return frames
            reason = "overflow"
        else:
            frames = [self._render(s, f, True) for s, f, _ in self._ring]
            reason = "restart" if epoch != self.epoch else "unknown_cursor"
        log.warning("/ws resume gap (%s): cursor %s in epoch %s, kept frames start at seq %d", reason, after, epoch,
                    oldest)
        return [{"type": "gap", "reason": reason, "epoch": self.epoch, "after": after, "seq": oldest - 1}, *frames]

    async def serve(self, ws: Any, *, sequenced: bool = False, after: int | None = None,
                    epoch: str | None = None) -> None:
        """Pump this hub into an accepted socket until either side goes away. `sequenced` frames carry `seq` and
        `epoch`, after a first `cursor` frame (this epoch and its last seq: what to resume from even if the socket
        drops before any event); `after` with `epoch` (implies sequenced) instead first replays what the socket
        missed. The backlog is taken and the socket joined in one step, so no frame falls between them."""
        q: asyncio.Queue = asyncio.Queue(self.queue_size)
        resume = after is not None and epoch is not None
        if resume:
            backlog = self._backlog(after, epoch)
        elif sequenced:
            backlog = [{"type": "cursor", "epoch": self.epoch, "seq": self._seq}]
        else:
            backlog = []
        self._queues[q] = sequenced or resume
        reader = asyncio.create_task(_until_disconnect(ws))
        try:
            for item in backlog:
                send = asyncio.create_task(self._send(ws, item))
                done, _ = await asyncio.wait({send, reader}, return_when=asyncio.FIRST_COMPLETED)
                if send not in done:
                    send.cancel()
                    return
                if not send.result():
                    return
            backlog = item = None  # sent: evicted frames must not stay pinned while the socket lives
            while True:
                getter = asyncio.create_task(q.get())
                done, _ = await asyncio.wait({getter, reader}, return_when=asyncio.FIRST_COMPLETED)
                if getter not in done:
                    getter.cancel()
                    return
                item = getter.result()
                if item is _CLOSE:
                    await self._close_slow(ws)
                    return
                if not await self._send(ws, item):
                    return
        except Exception:  # the peer went away mid-send
            log.debug("ws send failed", exc_info=True)
        finally:
            self._queues.pop(q, None)
            reader.cancel()
            if reader.done() and not reader.cancelled():
                reader.exception()  # retrieved: a failed read just means the peer is gone

    async def _send(self, ws: Any, item: dict) -> bool:
        """False once a stalled send closed the socket with 1013."""
        try:
            await asyncio.wait_for(ws.send_text(json.dumps(item, separators=(",", ":"))), self.send_timeout)
        except TimeoutError:
            log.warning("/ws send stalled %.0fs: closing 1013", self.send_timeout)
            await self._close_slow(ws)
            return False
        return True

    async def _close_slow(self, ws: Any) -> None:
        with contextlib.suppress(Exception):
            await asyncio.wait_for(ws.close(code=CLOSE_TRY_AGAIN_LATER), self.send_timeout)

    @property
    def sockets(self) -> int:
        return len(self._queues)


async def _until_disconnect(ws: Any) -> None:
    """Read and ignore client messages; return once the client disconnects."""
    while True:
        msg = await ws.receive()
        if msg.get("type") == "websocket.disconnect":
            return


# ─── Supervisor ──────────────────────────────────────────────────

# What a pump runs against: the session on disk and the proxy the registry assigns.
# Either changing restarts the pump.
Key = tuple[float, str | None]


@dataclass
class _Pump:
    task: asyncio.Task
    key: Key


class Supervisor:
    def __init__(self, hub: Hub, *, require_proxy: bool = True,
                 source: FrameSource = of_frames,
                 client_factory: ClientFactory | None = None,
                 pollers: Mapping[str, PollerFactory] | None = None) -> None:
        self.hub = hub
        self.require_proxy = require_proxy
        self.source = source
        self.pollers = dict(pollers or {})  # name -> poller factory; none: no polled events
        # Looked up per call, so the pool stays the one place clients are built.
        self.client_factory = client_factory or (lambda aid: client_pool.get(aid))
        self._pumps: dict[str, _Pump] = {}
        self._live: set[str] = set()          # pumps that have seen a frame
        self._expired: dict[str, float] = {}  # account -> latest.json mtime that expired
        self.notification_lock = threading.Lock()
        self._known: frozenset[str] | None = None  # accounts with a session at the last look; None until the first
        self._withdrawn: set[str] = set()  # first captures rolled back: never connected, so never disconnected
        self._lock = asyncio.Lock()

    def key(self, account_id: str) -> Key | None:
        mtime = _session_mtime(account_id)
        if mtime is None:
            return None
        p = proxies.get_for_account(account_id)
        return (mtime, proxies.proxy_url(p) if p else None)

    def blocker(self, account_id: str, key: Key | None = None) -> str | None:
        """Why this account cannot run, or None: the one session/proxy gate for
        `/of/*`, `/of-accounts`, bootstrap and the pumps."""
        key = key or self.key(account_id)
        if key is None:
            return "no_session"
        if self.require_proxy and key[1] is None:
            return "no_proxy"
        if self._expired.get(account_id) == key[0]:
            return "session_expired"
        return None

    def status(self, account_id: str) -> str:
        """`active` means a frame has arrived since the pump started, not live connectivity."""
        key = self.key(account_id)
        blocked = self.blocker(account_id, key)
        if blocked:
            return blocked
        pump = self._pumps.get(account_id)
        if pump is not None and pump.key == key and account_id in self._live:
            return "active"
        return "connecting"

    def mark_expired(self, aid: str, key: Key | None = None) -> None:
        """Mark this session expired and announce `account.session_expired` once per session (per
        process: a restart announces it again, with the same id, which the gateway's ledger drops).
        `key` is the pump's; None means the current session (a REST call OF refused). The next
        reconcile stops the pump; a new session (re-connect) clears the mark."""
        current = self.key(aid)
        key = key or current
        if key is None or self._expired.get(aid) == key[0]:
            return
        log.warning("session expired account=%s", aid)
        self._expired[aid] = key[0]
        # A pump outlived by a new session announces nothing; one outlived by only a new proxy does,
        # since `blocker` keys the mark on the session, so this session is the one that expired.
        if current is not None and current[0] == key[0]:
            self.hub.publish(events.account_event(
                "account.session_expired", int(aid), key[0], "session_expired",
                events.iso(datetime.now(UTC))))

    async def run(self, interval: float = RECONCILE_S) -> None:
        while True:
            try:
                await self.reconcile()
            except Exception:  # keep reconciling
                log.exception("reconcile failed")
            await asyncio.sleep(interval)

    async def reconcile(self) -> None:
        async with self._lock:
            ids = await asyncio.to_thread(accounts.account_ids)
            for aid in set(self._pumps) - ids:
                await self._stop(aid)
            self._announce_removed(await asyncio.to_thread(self._present, ids))
            for aid in sorted(ids):
                if aid.isdigit():
                    await self._reconcile_one(aid)

    async def baseline(self) -> None:
        """Record which accounts have a session, so a removal before the first reconcile is still announced."""
        async with self._lock:
            ids = await asyncio.to_thread(accounts.account_ids)
            self._known = await asyncio.to_thread(self._present, ids)

    def _present(self, ids: frozenset[str]) -> frozenset[str]:
        with self.notification_lock:
            return _with_session(ids, self._known)

    def withdraw(self, aid: str) -> None:
        """A first capture of `aid` is being rolled back: its removal is not a disconnect."""
        self._withdrawn.add(aid)

    def connected(self, aid: str) -> None:
        """A capture of `aid` was validated: a later removal is a disconnect again."""
        self._withdrawn.discard(aid)

    def _announce_removed(self, present: frozenset[str]) -> None:
        """`accounts.disconnected` once for each account whose session the last look saw and storage no longer
        has. The first look of a process only records what is there, so a restart announces nothing."""
        known, self._known = self._known, present
        if known is None:
            return
        now = datetime.now(UTC)
        for aid in sorted(known - present):
            if aid in self._withdrawn:
                self._withdrawn.discard(aid)
            else:
                self.hub.publish(events.account_disconnected(int(aid), now))
        self._withdrawn &= present

    async def _reconcile_one(self, aid: str) -> None:
        key = self.key(aid)
        if key is None or self.blocker(aid, key):
            await self._stop(aid)
            return
        pump = self._pumps.get(aid)
        if pump is not None and pump.key == key and not pump.task.done():
            return
        # New session or proxy (or a pump that died): rebuild the client from disk.
        await self._stop(aid)
        self._expired.pop(aid, None)
        client_pool.evict(aid)
        self._pumps[aid] = _Pump(asyncio.create_task(self._pump(aid, key)), key)

    async def _pump(self, aid: str, key: Key) -> None:
        account_id = int(aid)
        polls: list[asyncio.Task] = []
        try:
            client = await asyncio.to_thread(self.client_factory, aid)
            if self.require_proxy and not getattr(client, "proxy_url", None):
                # Fail closed; the next reconcile retries.
                log.warning("client for account=%s has no proxy: not connecting", aid)
                return
            for name, factory in self.pollers.items():
                poll = asyncio.create_task(poll_loop.run(
                    name, factory(account_id, client, self.hub.publish), lambda: self.mark_expired(aid, key)))
                poll.add_done_callback(lambda t, name=name: _poller_ended(name, aid, t))
                polls.append(poll)
            async for frame in self.source(client):
                self._live.add(aid)
                try:
                    out = events.classify(account_id, frame)
                except Exception:  # one bad frame must not stop the pump
                    log.exception("classify failed account=%s", aid)
                    continue
                for ev in out:
                    self.hub.publish(ev)
            log.warning("frame source ended account=%s", aid)
        except SessionExpired:
            self.mark_expired(aid, key)
        except Exception:  # restarted by the next reconcile
            log.exception("pump failed account=%s", aid)
        finally:
            for poll in polls:
                poll.cancel()
            if polls:
                await asyncio.wait(polls)  # an exception one ended with is logged by `_poller_ended`
            self._live.discard(aid)

    async def _stop(self, aid: str) -> None:
        pump = self._pumps.pop(aid, None)
        if pump is None:
            return
        pump.task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await pump.task

    async def stop(self) -> None:
        for aid in list(self._pumps):
            await self._stop(aid)


def _poller_ended(name: str, aid: str, task: asyncio.Task) -> None:
    if not task.cancelled() and (exc := task.exception()) is not None:
        log.error("%s poller died account=%s: off until the pump restarts", name, aid, exc_info=exc)


def _with_session(ids: frozenset[str], known: frozenset[str] | None) -> frozenset[str]:
    present = set()
    for aid in ids:
        if not aid.isdigit():
            continue
        directory = accounts.account_dir(aid)
        try:
            name = json.loads((directory / "latest.json").read_text())["session"]
            if not isinstance(name, str) or not name:
                raise ValueError
            (directory / name).stat()
        except FileNotFoundError:
            continue
        except (ValueError, KeyError, TypeError, OSError):
            if not known or aid not in known:
                continue
        present.add(aid)
    return frozenset(present)


def _session_mtime(account_id: str) -> float | None:
    """mtime of the account's `latest.json`: changes exactly when a session lands."""
    if accounts.latest_session_path(account_id) is None:
        return None
    try:
        return (accounts.account_dir(account_id) / "latest.json").stat().st_mtime
    except (FileNotFoundError, accounts.NotAnAccountId):
        return None
