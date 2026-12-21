from datetime import UTC, datetime, timedelta
from urllib.parse import parse_qs, urlsplit

import pytest
from conftest import ids, poll

from earnings_poller import EarningsPoller, ExpiredPoller
from of_client import OFAPIError

NOW = datetime(2026, 12, 21, 12, tzinfo=UTC)


def tx(key, kind, seconds=0, **extra):
    return {"id": key, "descriptionDetails": {"type": kind}, "amount": "19.99", "net": 15.99,
            "createdAt": (NOW + timedelta(seconds=seconds)).isoformat(), **extra}


@pytest.fixture
def clock():
    return [NOW]


@pytest.fixture
def earnings(of, frames, clock):
    return EarningsPoller(1001, of, frames.append, interval=120, now=lambda: clock[0])


def test_earnings_pagination_and_duplicate_ids(of, earnings, frames):
    tip = tx("abc", "tips", -10, user={"id": 13})
    for _ in range(2):
        of.respond({"list": [tx("def", "message"), tip], "hasMore": True})
        of.respond({"list": [tip, tx("old", "post", -241)]})
        poll(earnings)
    assert ids(frames) == ["transactions.new:1001:abc", "tip.received:1001:abc",
                           "transactions.new:1001:def", "ppv.unlocked:1001:def"]
    assert all(f["amount_cents"] == 1999 for f in frames)
    assert frames[1]["payload"]["amountGross"] == "19.99"
    assert frames[1]["payload"]["user_id"] == "13"
    assert frames[0]["payload"]["net_amount"] == 15.99
    assert frames[0]["ts"] == "2026-12-21T11:59:50.000Z"
    assert urlsplit(of.calls[0][1]).path == "/api2/v2/payouts/transactions"
    assert parse_qs(urlsplit(of.calls[1][1]).query)["offset"] == ["100"]


def test_new_subscription_toast_does_not_duplicate_a_payment(of, earnings, frames):
    of.respond({"list": [tx("a", "subscription"), tx("b", "subscription_prolong", -1),
                          tx("c", "post", -2), tx("d", "other", -3, amount="bad"), {}, None]})
    poll(earnings)
    assert [f["type"] for f in frames] == ["transactions.new", "transactions.new", "transactions.new",
                                            "subscriptions.renewed", "transactions.new"]
    assert frames[0]["amount_cents"] is None


def test_error_keeps_catchup_window_and_stuck_pages_stop(of, earnings, frames, clock):
    of.respond({}, status=500)
    with pytest.raises(OFAPIError):
        poll(earnings)
    clock[0] += timedelta(hours=1)
    for _ in range(2):
        of.respond({"list": [tx("a", "post", -1)], "hasMore": True})
    poll(earnings)
    assert ids(frames) == ["transactions.new:1001:a"]


def test_expired_quiet_baseline_and_recovery(of, frames, clock):
    expired = ExpiredPoller(1001, of, frames.append, interval=120, now=lambda: clock[0])
    of.respond({"list": [9, {"id": 10}]})
    poll(expired)
    assert not frames
    of.respond({"error": "unknown"})
    with pytest.raises(TypeError):
        poll(expired)
    for _ in range(2):
        of.respond([{"id": 10}, {"id": 11, "subscribedOnData": {"expiredAt": "2026-12-21T11:59:30Z"}}, 12])
        poll(expired)
    assert [f["type"] for f in frames] == ["subscriptions.expired"] * 2
    assert [f["payload"]["user_id"] for f in frames] == ["11", "12"]
    assert frames[0]["ts"] == "2026-12-21T11:59:30.000Z"
    assert frames[1]["payload"]["expiredAt"] is None
