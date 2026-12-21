from __future__ import annotations

import asyncio
import logging
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from typing import Any

import events
from poll_loop import Publish

log = logging.getLogger("upstream.earnings")
PAGE = 100
MAX_PAGES = 4


class EarningsPoller:
    def __init__(self, account_id: int, client: Any, publish: Publish, *, interval: float,
                 now: Callable[[], datetime] | None = None) -> None:
        self.account_id = account_id
        self.client = client
        self.publish = publish
        self.interval = interval
        self.now = now or (lambda: datetime.now(UTC))
        self.overlap = timedelta(seconds=2 * interval)
        self.floor = self.now() - self.overlap
        self.emitted: dict[str, datetime] = {}

    async def poll(self) -> None:
        now = self.now()
        start = self.floor.astimezone(UTC).strftime("%Y-%m-%d %H:%M:%S")
        pending = {}
        for page in range(MAX_PAGES):
            response = await asyncio.to_thread(self.client.transactions, limit=PAGE, offset=page * PAGE, start=start)
            if not isinstance(response, dict) or not isinstance(response.get("list"), list):
                raise TypeError("unexpected transaction page")
            before = len(pending)
            for row in response["list"]:
                if not isinstance(row, dict) or not isinstance(row.get("id"), (int, str)) or not row["id"]:
                    continue
                created = events.parse_time(row.get("createdAt"))
                if created is not None and self.floor <= created <= now:
                    pending[str(row["id"])] = (created, row)
            if not response.get("hasMore") or len(pending) == before:
                break
        else:
            log.warning("earnings poll page limit reached account=%s, older transactions may be missing", self.account_id)
        for key, (created, row) in sorted(pending.items(), key=lambda item: item[1][0]):
            if key not in self.emitted:
                for frame in events.earning(self.account_id, row, created):
                    self.publish(frame)
                self.emitted[key] = created
        self.floor = now - self.overlap
        self.emitted = {k: t for k, t in self.emitted.items() if t >= self.floor}


class ExpiredPoller:
    def __init__(self, account_id: int, client: Any, publish: Publish, *, interval: float,
                 now: Callable[[], datetime] | None = None) -> None:
        self.account_id = account_id
        self.client = client
        self.publish = publish
        self.interval = interval
        self.now = now or (lambda: datetime.now(UTC))
        self.previous: set[int] | None = None

    async def poll(self) -> None:
        response = await asyncio.to_thread(self.client.recent_expired_subscribers)
        rows = response.get("list") if isinstance(response, dict) else response
        if not isinstance(rows, list):
            raise TypeError("unexpected recent expired subscriber list")
        current: set[int] = set()
        now = self.now()
        for row in rows:
            user = row if isinstance(row, dict) else {"id": row}
            fan = events.user_id(user)
            if not fan or fan in current:
                continue
            current.add(fan)
            if self.previous is not None and fan not in self.previous:
                self.publish(events.expired_subscription(self.account_id, fan, user, now))
        self.previous = current
