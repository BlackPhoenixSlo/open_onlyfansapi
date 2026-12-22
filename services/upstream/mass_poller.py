"""`chat_queue.finished` and `chat_queue.updated` from the mass-message history: OF's socket says nothing about
broadcasts.

One task per account, started and cancelled with its socket pump. Every `interval` seconds it reads the account's
mass-message history for the last 24 hours (one request, one page of PAGE_LIMIT) and publishes each broadcast the
first time a poll lists it with `sentCount` above 0. OF writes a history entry after the broadcast's last copy, with
its final count, so a listed broadcast has finished. The payload is the entry as OF returned it (`id` is the queue
id); `ts` is its `date`. A broadcast dated before the floor (below) is never published as finished; the first entry
for each readable counter establishes its baseline. Each poll prefers the first row with a positive sent count, then the first readable row.
Growth in either counter publishes one `chat_queue.updated` with the original row and poll time. The event id uses
the observed counts, with "-" for unavailable values. A cancel or an unsend by itself, or a count going
down, publishes nothing; growth on a canceled entry is still published. The counts are OF's numbers, not evidence
that any fan received or read a copy.

Limits, each a documented loss: a broadcast that reached nobody; one dated more than two intervals before the
poller started (the floor); one OF could not be read for in the 24 hours after it; past PAGE_LIMIT broadcasts in
24 hours, the ones OF leaves off its page (it ignores `offset`).

State is in memory; a restart takes older broadcasts' current counts as their baseline (growth while it was down is
not sent) and the gateway ledger's dedup key drops repeats.
"""
from __future__ import annotations

import asyncio
import logging
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from typing import Any

import events
from poll_loop import Publish

log = logging.getLogger("upstream.mass_poller")

LOOKBACK = timedelta(hours=24)
PAGE_LIMIT = 50

def _of_date(dt: datetime) -> str:
    """OF's date bound for this call, `YYYY-MM-DD HH:MM:SS`, read as UTC."""
    return dt.astimezone(UTC).strftime("%Y-%m-%d %H:%M:%S")


def _items(resp: Any) -> list[dict]:
    """The dict entries of OF's mass history (`{hasMore, items}`). Anything else (for example a JSON `null` body,
    which arrives as None) raises, so the poll loop backs off and nothing is recorded as published."""
    if not isinstance(resp, dict) or not isinstance(resp.get("items"), list):
        raise TypeError("unexpected OF mass history shape")
    return [i for i in resp["items"] if isinstance(i, dict)]


def _count(value: Any) -> int | None:
    """A history count as OF sends it: a non-negative JSON integer. A boolean, fraction, negative or string is
    unreadable, so it never seeds a baseline nor counts as growth."""
    return value if type(value) is int and value >= 0 else None


def _queue_id(value: Any) -> int | None:
    if isinstance(value, str) and value.isascii() and value.isdecimal() and len(value) <= 20:
        value = int(value)
    return value if type(value) is int and value > 0 else None


def _highest(old: int | None, new: int | None) -> int | None:
    return new if old is None else old if new is None else max(old, new)


class MassPoller:
    def __init__(self, account_id: int, client: Any, publish: Publish, *, interval: float,
                 now: Callable[[], datetime] | None = None) -> None:
        self.account_id = account_id
        self.client = client
        self.publish = publish
        self.interval = interval
        self.now = now or (lambda: datetime.now(UTC))
        self.counts: dict[int, tuple[int | None, int | None]] = {}
        # An entry dated before this is never published, so a start does not replay the day.
        self.floor = self.now() - timedelta(seconds=2 * interval)
        self._warned = False

    async def poll(self) -> None:
        now = self.now()
        resp = await asyncio.to_thread(
            self.client.mass_message_history, start_date=_of_date(now - LOOKBACK), end_date=_of_date(now),
            limit=PAGE_LIMIT)
        items = _items(resp)
        if len(items) >= PAGE_LIMIT and not self._warned:
            self._warned = True
            log.warning("mass poller: OF listed %d broadcasts in 24 hours account=%s; some may arrive late or not "
                        "at all", len(items), self.account_id)
        listed = [(qid, e) for e in items if (qid := _queue_id(e.get("id"))) is not None]
        done: set[int] = set()
        listed.sort(key=lambda pair: (pair[0], not _count(pair[1].get("sentCount"))))
        for queue_id, entry in listed:
            if queue_id in done:
                continue
            date = events.parse_time(entry.get("date"))
            count, viewed = _count(entry.get("sentCount")), _count(entry.get("viewedCount"))
            if count is None and viewed is None:
                continue
            counts = (count, viewed)
            if queue_id in self.counts:
                seen = self.counts[queue_id]
                done.add(queue_id)
                self.counts[queue_id] = (_highest(seen[0], count), _highest(seen[1], viewed))
                if any(old is not None and new is not None and new > old for old, new in zip(seen, counts)):
                    self.publish(events.chat_queue_updated(self.account_id, queue_id, count, viewed, entry, now))
                continue
            if date is not None and date < self.floor:
                self.counts[queue_id] = counts
                done.add(queue_id)
                continue
            if (count or 0) <= 0:
                continue
            self.counts[queue_id] = counts
            done.add(queue_id)
            log.info("mass poller: chat_queue.finished account=%s queue=%s sentCount=%s",
                     self.account_id, queue_id, count)
            self.publish(events.chat_queue_finished(self.account_id, queue_id, entry, now))
