"""`Idempotency-Key` for the send routes: a retried send replays the first result and reaches OF once.

A record per (account, scope, key) at `$STATE/idempotency/<account>/<sha256>.json`, 0600, outside the account
dir so a disconnect never frees a key: `in_progress` is written durably before OF is called, then becomes `done`
(with OF's body), `failed` (proven never dispatched: the key may send again) or `uncertain` (any other failure, OF's
4xx included). `in_progress` that this process is not running is `uncertain`: it died mid-send or could not settle,
so whether OF sent is unknown. Only `done` records expire (TTL_S), swept every SWEEP_EVERY_S by the app; an unknown
outcome never turns into a second send. A disconnect drops the stored bodies, keeps every record, and refuses keyed
sends whose client was looked up before it.

A send with `Evidence` (the chat send) reads a watermark before sending; if it then fails in transit, the record is
`uncertain` with that watermark and the route answers 202. The app reconciles it every RESOLVE_EVERY_S, and so does a
retry with the key: only reads, and only a unique match beyond the watermark that no other key claims makes it `done`;
after RECONCILE_WINDOW_S it is `unknown`. The evidence (and its client) is held in memory only until then or a
disconnect; one left by a restart is never read again, and the expiry sweep turns it `unknown` at its deadline.
Reads are bounded: each account gets its own pass (a slow account never holds up another), a pass stops starting
pages after RESOLVE_BUDGET_S and starts next time with the sends it did not read; a retry waits for another read of
its key and reads itself only within RETRY_BUDGET_S, then answers what is known. No page starts after a disconnect
or once the evidence's client was evicted (reconnect, proxy change): that client is dropped, a retry reads with the
new one. A keyed request ends within SEND_DEADLINE_S: each OF call's timeout is cut to what is left, and an attempt
that would start after it never leaves (`failed`), so the gateway always gets the answer.
A read that fails is no evidence. Once two unclaimed matches are seen the record is `ambiguous` for good: one of them
being unsent later proves nothing about the other.
Every record keeps its send's `signature`: what the chat would show (chat, text as sent, price, locked text, and the reply target and GIF
when sent), None when
it carries media, so no text message can be it. Previews are left out: OF drops them on a free send. Rivals compare by signature, so `hi` and `<p>hi</p>` are the same send.
Unkeyed chat sends write nothing: this one process (one worker) remembers their signatures and start times (the
newest UNKEYED_MAX of the last two windows), so an unkeyed send never confirms a keyed one. A send whose window
reaches back past this process's start or past that cap, or that a record without a signature could own, is never
attributed, nor is a match read after the window ended: it stays uncertain, then unknown.
"""
from __future__ import annotations

import asyncio
import fcntl
import hashlib
import json
import logging
import os
import re
import threading
import time
import uuid
import weakref
from collections.abc import Callable
from pathlib import Path
from typing import Annotated, Any, Protocol

from anyio import CapacityLimiter, to_thread
from curl_cffi.requests import exceptions as curl_errors
from fastapi import Depends, Header, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse

import accounts
from config import STATE_DIR, ensure_dir
from deps import _ACCOUNT_ID, ApiError
from of_client import _before_dispatch, deadline

log = logging.getLogger("idempotency")
TTL_S = 24 * 3600
SWEEP_EVERY_S = 600
RECONCILE_WINDOW_S = 600
RESOLVE_EVERY_S = 30
RESOLVE_BUDGET_S = 20
RESOLVE_THREADS = 8
RETRY_BUDGET_S = 25
SEND_DEADLINE_S = 60
UNKEYED_MAX = 1000
_KEY = re.compile(r"[\x21-\x7e]{1,255}")
_running: set[Path] = set()
_epochs: dict[str, int] = {}
_started_at = time.time()
_Attempt = tuple[tuple[str | None, ...], float]
_unkeyed: dict[str, list[_Attempt]] = {}
_unkeyed_lost: dict[str, float] = {}
_unkeyed_lock = threading.Lock()
_scan_guard = threading.Lock()
_scan_locks: weakref.WeakValueDictionary[Path, threading.Lock] = weakref.WeakValueDictionary()
_resolvers: dict[Path, tuple[str, Evidence, int]] = {}
_resolvers_lock = threading.Lock()
_clock = time.monotonic


def store_dir(account_id: str) -> Path:
    return STATE_DIR / "idempotency" / accounts.account_dir(account_id).name


def fingerprint(method: str, target: str, body: dict[str, Any]) -> str:
    canon = json.dumps([method.upper(), target, body], sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canon.encode()).hexdigest()


def _path(account_id: str, scope: str, key: str) -> Path:
    return store_dir(account_id) / f"{hashlib.sha256(f'{scope}\0{key}'.encode()).hexdigest()}.json"


def _write(path: Path, rec: dict[str, Any]) -> None:
    tmp = path.with_suffix(f".{uuid.uuid4().hex}.tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        try:
            data = memoryview(json.dumps(rec).encode())
            while data:
                written = os.write(fd, data)
                if not written:
                    raise OSError("idempotency write made no progress")
                data = data[written:]
            os.fsync(fd)
        finally:
            os.close(fd)
        os.replace(tmp, path)
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise
    for d in (path.parent, path.parent.parent, STATE_DIR):
        dfd = os.open(d, os.O_RDONLY)
        try:
            os.fsync(dfd)
        finally:
            os.close(dfd)


class _Locked:
    def __init__(self, account_id: str | None = None, directory: Path | None = None) -> None:
        self.dir = directory or ensure_dir(store_dir(account_id))

    def __enter__(self) -> Path:
        self.fd = os.open(self.dir / ".lock", os.O_RDWR | os.O_CREAT, 0o600)
        fcntl.flock(self.fd, fcntl.LOCK_EX)
        return self.dir

    def __exit__(self, *_: object) -> None:
        fcntl.flock(self.fd, fcntl.LOCK_UN)
        os.close(self.fd)


def _read(path: Path) -> dict[str, Any] | None:
    try:
        raw = path.read_bytes()
    except FileNotFoundError:
        return None
    try:
        rec = json.loads(raw)
        return rec if isinstance(rec, dict) else {"state": "uncertain"}
    except ValueError:
        return {"state": "uncertain"}


def _expired(rec: dict[str, Any], now: float) -> bool:
    return rec.get("state") == "done" and now - float(rec.get("created_at", now)) > TTL_S


def _overdue(rec: dict[str, Any], now: float) -> bool:
    return (rec.get("state") == "uncertain" and "watermark" in rec
            and now - float(rec.get("created_at", 0)) > RECONCILE_WINDOW_S)


def _unknown(rec: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in rec.items() if k != "watermark"} | {"state": "unknown"}


def _files(d: Path, suffix: str) -> list[Path]:
    with os.scandir(d) as entries:
        return [d / entry.name for entry in entries if entry.name.endswith(suffix)]


def _remove_orphans(d: Path) -> None:
    for tmp in _files(d, ".tmp"):
        tmp.unlink(missing_ok=True)


def expire(now: float | None = None) -> None:
    """Drop expired `done` records and orphaned temporary files of every account, idle ones included, and turn
    `uncertain` sends past their window `unknown`."""
    now = time.time() if now is None else now
    for d in (STATE_DIR / "idempotency").glob("*/"):
        with _Locked(directory=d):
            _remove_orphans(d)
            for f in _files(d, ".json"):
                rec = _read(f)
                if rec is not None and _expired(rec, now):
                    f.unlink(missing_ok=True)
                elif rec is not None and _overdue(rec, now):
                    _write(f, _unknown(rec))


def resolve_account(account_id: str) -> None:
    """One pass over the account's `uncertain` sends this process holds evidence for, least recently read first,
    starting no page after RESOLVE_BUDGET_S; drop the ones that settled."""
    deadline = _clock() + RESOLVE_BUDGET_S
    with _resolvers_lock:
        mine = [(path, entry) for path, entry in _resolvers.items() if entry[0] == account_id]
    for path, entry in mine:
        if _clock() >= deadline:
            return
        _, evidence, epoch = entry

        def live(path: Path = path, entry: tuple = entry, epoch: int = epoch, evidence: Evidence = evidence) -> bool:
            return _epochs.get(account_id, 0) == epoch and _resolvers.get(path) is entry and evidence.current()

        if not evidence.current():
            with _resolvers_lock:
                if _resolvers.get(path) is entry:
                    del _resolvers[path]
            continue
        try:
            answer: Replay | None = _reconcile(account_id, path, evidence, deadline, live, wait=False)
        except Exception:
            log.exception("idempotency resolve failed account=%s", account_id)
            answer = None
        with _resolvers_lock:
            if _resolvers.get(path) is entry:
                del _resolvers[path]
                if answer is None or answer.body == {"status": "uncertain"}:
                    _resolvers[path] = entry


def resolve() -> None:
    with _resolvers_lock:
        pending = {entry[0] for entry in _resolvers.values()}
    for account_id in pending:
        resolve_account(account_id)


async def resolve_loop() -> None:
    """Every RESOLVE_EVERY_S, a pass for each account with `uncertain` sends that has none running."""
    limiter = CapacityLimiter(RESOLVE_THREADS)
    passes: dict[str, asyncio.Task] = {}
    try:
        while True:
            await asyncio.sleep(RESOLVE_EVERY_S)
            with _resolvers_lock:
                due = {entry[0] for entry in _resolvers.values()} - passes.keys()
            for account_id in due:
                passes[account_id] = task = asyncio.create_task(
                    to_thread.run_sync(resolve_account, account_id, abandon_on_cancel=True, limiter=limiter))
                task.add_done_callback(lambda _t, a=account_id: passes.pop(a, None))
    finally:
        running = list(passes.values())
        for task in running:
            task.cancel()
        await asyncio.gather(*running, return_exceptions=True)


async def expire_loop() -> None:
    while True:
        await asyncio.sleep(SWEEP_EVERY_S)
        try:
            await run_in_threadpool(expire)
        except Exception:
            log.exception("idempotency expiry failed")


def account_epoch(x_of_proxy_account_id: Annotated[str | None, Header(include_in_schema=False)] = None) -> int:
    """Declared before the route's client: a disconnect after this read refuses the keyed send in `claim`."""
    raw = (x_of_proxy_account_id or "").strip()
    return _epochs.get(str(int(raw)), 0) if _ACCOUNT_ID.fullmatch(raw) else 0


Epoch = Annotated[int, Depends(account_epoch)]


class Evidence(Protocol):
    signature: str | None
    partial_signatures: tuple[str, ...]

    def watermark(self) -> int:
        """The id of the newest message the send could be confused with, read before sending."""

    def scan(self, after: int, found: list[dict[str, Any]], more: Callable[[], bool]) -> bool:
        """Append matching messages as pages arrive, asking `more()` before each page (False: stop, incomplete).
        Only a complete scan can confirm delivery."""

    def current(self) -> bool:
        """False once its client was replaced (reconnect, proxy change): read nothing more with it."""



class Replay:
    def __init__(self, body: Any, status: int = 200) -> None:
        self.body, self.status = body, status

    def response(self) -> Any:
        return self.body if self.status == 200 else JSONResponse(self.body, self.status)


class Pending:
    """An `uncertain` send with a watermark: reconcile it."""


def _status(state: str) -> Replay:
    return Replay({"status": state}, 202)


def _answer(rec: dict[str, Any], path: Path) -> Replay | Pending:
    """A settled or running record's answer to a retry with the same request."""
    state = rec.get("state")
    if state == "done":
        if "body" not in rec:
            raise ApiError(409, "idempotency_completed",
                           "the request with this Idempotency-Key succeeded; its result was dropped "
                           "when the account was disconnected")
        return Replay(rec["body"])
    if state == "in_progress" and path in _running:
        raise ApiError(409, "idempotency_in_progress", "a request with this Idempotency-Key is running")
    if state == "uncertain" and "watermark" in rec:
        return Pending()
    if state == "unknown":
        return _status("unknown")
    raise ApiError(409, "idempotency_uncertain",
                   "an earlier request with this Idempotency-Key has an unknown outcome; "
                   "check before sending again with a new key")


def _same_epoch(account_id: str, epoch: int | None) -> None:
    if epoch is not None and epoch != _epochs.get(account_id, 0):
        raise ApiError(409, "account_disconnected",
                       "the account was disconnected while this request started; nothing was sent")


def claim(account_id: str, scope: str, key: str, fp: str, epoch: int | None = None,
          signature: str | None = None, partial_signatures: tuple[str, ...] = ()) -> Replay | Pending | None:
    """Reserve `key` (None: go ahead and send) or answer from its record."""
    now = time.time()
    path = _path(account_id, scope, key)
    with _Locked(account_id):
        _same_epoch(account_id, epoch)
        rec = _read(path)
        if rec is not None and not _expired(rec, now):
            if rec.get("fingerprint", fp) != fp:
                raise ApiError(409, "idempotency_conflict", "this Idempotency-Key was used with another request")
            if rec.get("state") != "failed":
                return _answer(rec, path)
        rec = {"state": "in_progress", "fingerprint": fp, "signature": signature, "created_at": now}
        if partial_signatures:
            rec["partial_signatures"] = partial_signatures
        _write(path, rec)
        _running.add(path)
    return None


def _settle(account_id: str, path: Path, update: dict[str, Any], evidence: Evidence | None = None) -> str | None:
    """Best effort, returns the state written: a record left `in_progress` reads as `uncertain` once `path` leaves
    `_running`. A disconnect during the send keeps no body and nothing to reconcile."""
    try:
        with _Locked(account_id):
            rec = _read(path)
            if rec is None or rec.get("state") != "in_progress":
                return None
            if rec.get("discard_body") or not accounts.account_dir(account_id).is_dir():
                update = {k: v for k, v in update.items() if k != "body"}
                if "watermark" in update:
                    update = {"state": "unknown"}
            _write(path, {**rec, **update})
            if evidence is not None and "watermark" in update:
                with _resolvers_lock:
                    _resolvers[path] = (account_id, evidence, _epochs.get(account_id, 0))
            return update["state"]
    except Exception:
        log.exception("idempotency settle failed account=%s", account_id)
        return None


def _note_unkeyed(account_id: str, signatures: tuple[str | None, ...]) -> None:
    now = time.time()
    with _unkeyed_lock:
        seen = [a for a in _unkeyed.get(account_id, []) if now - a[1] <= 2 * RECONCILE_WINDOW_S] + [(signatures, now)]
        if len(seen) > UNKEYED_MAX:
            _unkeyed_lost[account_id] = seen[-UNKEYED_MAX - 1][1]
            seen = seen[-UNKEYED_MAX:]
        _unkeyed[account_id] = seen


def _unkeyed_seen(account_id: str) -> tuple[list[_Attempt], float]:
    with _unkeyed_lock:
        return list(_unkeyed.get(account_id, [])), max(_unkeyed_lost.get(account_id, 0.0), _started_at)


def _unclaimed(others: list[dict[str, Any]], found: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Found messages no key of the account claims, whatever its scope."""
    claimed = {r.get("message_id") for r in others if r.get("state") == "done"}
    return [m for m in found if m["id"] not in claimed]


def _attribute(rec: dict[str, Any], others: list[dict[str, Any]],
               unkeyed: tuple[list[_Attempt], float], left: list[dict[str, Any]]) -> dict | None:
    """The one unclaimed match, unless another unresolved attempt that shows the same in the chat, keyed or not,
    could own it."""
    sig = rec.get("signature")
    if sig is None or rec.get("ambiguous"):
        return None
    since = float(rec["created_at"]) - RECONCILE_WINDOW_S
    rivals = [r for r in others if (r.get("signature", sig) == sig or sig in r.get("partial_signatures", ()))
              and r.get("state") != "failed"
              and not (r.get("state") == "done" and "message_id" in r) and float(r.get("created_at", 0)) > since]
    attempts, blind_until = unkeyed
    rivals += [a for a in attempts if sig in a[0] and a[1] > since]
    return left[0] if len(left) == 1 and not rivals and blind_until <= since else None


def _reconcile(account_id: str, path: Path, evidence: Evidence | None, deadline: float,
               live: Callable[[], bool], wait: bool) -> Replay:
    """Settle an `uncertain` send from what the chat shows; reads only, never sends, and starts no page once
    `deadline` passed or `live()` is False. Another read of the key is waited for only if `wait`, until `deadline`;
    then the answer is what is known."""
    with _scan_guard:
        lock = _scan_locks.setdefault(path, threading.Lock())
    if not (lock.acquire(timeout=max(0.0, deadline - _clock())) if wait else lock.acquire(blocking=False)):
        return _scan_and_settle(account_id, path, None, live)
    try:
        return _scan_and_settle(account_id, path, evidence, lambda: _clock() < deadline and live())
    finally:
        lock.release()


def _scan_and_settle(account_id: str, path: Path, evidence: Evidence | None, more: Callable[[], bool]) -> Replay:
    rec = _read(path) or {}
    found: list[dict[str, Any]] = []
    complete = False
    if (rec.get("state") == "uncertain" and evidence is not None and "watermark" in rec
            and time.time() - float(rec.get("created_at", 0)) <= RECONCILE_WINDOW_S):
        try:
            complete = evidence.scan(int(rec["watermark"]), found, more)
        except Exception:
            log.warning("idempotency reconcile read failed account=%s", account_id, exc_info=True)
    with _Locked(account_id) as d:
        rec = _read(path)
        if rec is None:
            return _status("unknown")
        if rec.get("state") != "uncertain" or "watermark" not in rec:
            answer = _answer(rec, path)
            return answer if isinstance(answer, Replay) else _status("unknown")
        now = time.time()
        if _overdue(rec, now):
            _write(path, _unknown(rec))
            return _status("unknown")
        others = [r for f in _files(d, ".json") if f != path and (r := _read(f)) is not None]
        left = _unclaimed(others, found)
        if left and not rec.get("ambiguous"):
            candidate = rec.get("candidate_id", left[0]["id"])
            if any(m["id"] != candidate for m in left):
                rec = {**rec, "ambiguous": True}
                _write(path, rec)
            elif "candidate_id" not in rec:
                rec = {**rec, "candidate_id": candidate}
                _write(path, rec)
        msg = _attribute(rec, others, _unkeyed_seen(account_id), left) if complete else None
        if msg is None:
            return _status("uncertain")
        _write(path, {**rec, "state": "done", "body": msg, "message_id": msg["id"], "created_at": now})
        return Replay(msg)


def disconnect(account_id: str, delete: Callable[[], bool]) -> bool:
    """Drop stored response bodies, and the bodies of sends still running, keeping every record; then `delete`.
    One lock over both: the account is never gone while a body is still stored, and no send settles in between."""
    with _Locked(account_id) as d:
        with _resolvers_lock:
            for path in [p for p, entry in _resolvers.items() if entry[0] == account_id]:
                del _resolvers[path]
        _remove_orphans(d)
        for f in _files(d, ".json"):
            rec = _read(f)
            if rec is None:
                continue
            if rec.get("state") == "in_progress":
                _write(f, {**rec, "discard_body": True})
            elif rec.get("state") == "uncertain" and "watermark" in rec:
                _write(f, _unknown(rec))
            elif "body" in rec:
                _write(f, {k: v for k, v in rec.items() if k != "body"})
        try:
            return delete()
        finally:
            _epochs[account_id] = _epochs.get(account_id, 0) + 1


def guarded(request: Request, epoch: int, payload: dict[str, Any], send: Callable[[], Any],
            evidence: Evidence | None = None) -> Any:
    """Run `send` (which sends exactly `payload`) under the request's `Idempotency-Key`, if any."""
    key = request.headers.get("idempotency-key")
    aid = str(int(request.headers["x-of-proxy-account-id"].strip()))
    fp = fingerprint(request.method, request.url.path, payload)
    signature = None if evidence is None else evidence.signature
    partial = evidence.partial_signatures if evidence is not None else ()
    if key is None:
        if evidence is not None:
            _note_unkeyed(aid, (signature, *partial))
        return send()
    if not _KEY.fullmatch(key):
        raise ApiError(400, "invalid_idempotency_key", "Idempotency-Key must be 1-255 visible ASCII characters")
    with deadline(SEND_DEADLINE_S):
        scope = request.headers.get("x-of-idempotency-scope", "")
        answer = claim(aid, scope, key, fp, epoch, signature, partial)
        path = _path(aid, scope, key)
        if isinstance(answer, Pending):
            return _reconcile(aid, path, evidence, _clock() + RETRY_BUDGET_S,
                              lambda: _epochs.get(aid, 0) == epoch and evidence.current(), wait=True).response()
        if answer is not None:
            return answer.response()
        try:
            try:
                watermark = None
                if evidence is not None:
                    watermark = evidence.watermark()
                    with _Locked(aid):
                        _same_epoch(aid, epoch)
            except BaseException:
                _settle(aid, path, {"state": "failed"})
                raise
            try:
                result = send()
            except BaseException as e:
                if _before_dispatch(e):
                    _settle(aid, path, {"state": "failed"})
                elif watermark is not None and isinstance(e, curl_errors.RequestException):
                    return _status(_settle(aid, path, {"state": "uncertain", "watermark": watermark}, evidence)
                                   or "unknown").response()
                else:
                    _settle(aid, path, {"state": "uncertain"})
                raise
            done = {"state": "done", "body": result, "created_at": time.time()}
            if evidence is not None and isinstance(result, dict) and type(result.get("id")) is int:
                done["message_id"] = result["id"]
            _settle(aid, path, done)
        finally:
            _running.discard(path)
        return result
