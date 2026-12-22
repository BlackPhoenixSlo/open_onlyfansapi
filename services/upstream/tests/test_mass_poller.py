"""mass_poller against OFFake: mass-message history entries as OF answers them (`date` with a `+00:00` offset)."""
import logging
from datetime import UTC, datetime, timedelta
from urllib.parse import parse_qs, urlsplit

import pytest
from conftest import ids, mass_entry, poll

from mass_poller import MassPoller
from of_client import OFAPIError

ACCT = 1001  # OFFake's user_id
T0 = datetime(2026, 10, 9, 12, 0, tzinfo=UTC)
INTERVAL = 120


def at(seconds: float) -> str:
    """OF's `date` for T0 + seconds."""
    return (T0 + timedelta(seconds=seconds)).isoformat()


def entry(qid, t, sent, **extra):
    return mass_entry(qid, at(t), sent, **extra)


def history(*entries):
    return {"hasMore": True, "items": list(entries)}


@pytest.fixture
def clock():
    return [T0]


@pytest.fixture
def poller(of, frames, clock):
    return MassPoller(ACCT, of, frames.append, interval=INTERVAL, now=lambda: clock[0])


def test_each_poll_is_one_request_for_the_last_24_hours_in_utc(poller, of):
    of.respond(history())
    poll(poller)
    [(method, url, _)] = of.calls
    assert method == "GET" and urlsplit(url).path == "/api2/v2/users/me/stats/messages/group"
    assert {k: v[0] for k, v in parse_qs(urlsplit(url).query).items()} == {
        "startDate": "2026-10-08 12:00:00", "endDate": "2026-10-09 12:00:00", "limit": "50", "offset": "0"}


def test_a_listed_broadcast_is_published_once(poller, of, frames):
    served = entry(900, -30, 1290)
    of.respond(history(served))
    poll(poller)
    assert frames == [{
        "id": f"chat_queue.finished:{ACCT}:900", "type": "chat_queue.finished", "account_id": ACCT,
        "ts": "2026-10-09T11:59:30.000Z", "amount_cents": None, "payload": served,
    }]
    of.respond(history(served))
    poll(poller)
    assert len(frames) == 1


def test_sent_count_zero_is_not_published(poller, of, frames):
    of.respond(history(entry(900, -30, 0)))
    poll(poller)
    assert frames == []
    of.respond(history(entry(900, -30, 5)))
    poll(poller)
    assert ids(frames) == [f"chat_queue.finished:{ACCT}:900"]


def test_entries_before_the_floor_are_not_published(poller, of, frames):
    # The floor is now - 2 * interval = -240 s.
    page = history(entry(901, -241, 5), entry(902, -240, 5))
    for _ in range(2):
        of.respond(page)
        poll(poller)
    assert ids(frames) == [f"chat_queue.finished:{ACCT}:902"]


def test_a_failed_poll_publishes_nothing_and_the_next_one_catches_up(poller, of, frames):
    of.respond({"error": {"code": 0}}, status=500)
    with pytest.raises(OFAPIError, match="500"):
        poll(poller)
    assert frames == []
    of.respond(history(entry(900, -30, 1290)))
    poll(poller)
    assert ids(frames) == [f"chat_queue.finished:{ACCT}:900"]


def test_a_published_broadcast_that_changes_is_not_finished_again(poller, of, frames):
    of.respond(history(entry(900, -30, 1290)))
    poll(poller)
    for _ in range(2):
        of.respond(history(entry(900, -30, 1293, viewedCount=55, isCanceled=True)))
        poll(poller)
    finished = [f for f in frames if f["type"] == "chat_queue.finished"]
    assert len(finished) == 1 and finished[0]["payload"]["sentCount"] == 1290


def test_count_growth_publishes_one_update_per_new_counts(poller, of, frames, clock):
    of.respond(history(entry(900, -30, 1290)))
    poll(poller)
    clock[0] = T0 + timedelta(seconds=120)
    grown = entry(900, -30, 1293, viewedCount=55)
    for _ in range(2):
        of.respond(history(grown))
        poll(poller)
    of.respond(history(entry(900, -30, 1293, viewedCount=60)))
    poll(poller)
    assert ids(frames) == [f"chat_queue.finished:{ACCT}:900", f"chat_queue.updated:{ACCT}:900:1293:55",
                           f"chat_queue.updated:{ACCT}:900:1293:60"]
    assert frames[1] == {"id": f"chat_queue.updated:{ACCT}:900:1293:55", "type": "chat_queue.updated",
                         "account_id": ACCT, "ts": "2026-10-09T12:02:00.000Z", "amount_cents": None, "payload": grown}


@pytest.mark.parametrize(("sent", "viewed"), [(1290, 0), (1289, 0), (1290, None), ("x", 0), (1280, 70)])
def test_unchanged_or_shrinking_counts_publish_nothing(poller, of, frames, sent, viewed):
    of.respond(history(entry(900, -30, 1290, viewedCount=3)))
    poll(poller)
    of.respond(history(entry(900, -30, sent, viewedCount=viewed)))
    poll(poller)
    of.respond(history(entry(900, -30, 1290, viewedCount=3)))
    poll(poller)
    assert ids(frames) == [f"chat_queue.finished:{ACCT}:900"] + (
        [f"chat_queue.updated:{ACCT}:900:1280:70"] if viewed == 70 else [])


def test_a_broadcast_older_than_the_floor_is_a_silent_baseline_and_its_growth_updates(poller, of, frames):
    of.respond(history(entry(901, -241, 5), entry(902, -30, 0)))
    poll(poller)
    assert frames == []
    for _ in range(2):
        of.respond(history(entry(901, -241, 9, viewedCount=4), entry(902, -30, 7)))
        poll(poller)
    assert ids(frames) == [f"chat_queue.updated:{ACCT}:901:9:4", f"chat_queue.finished:{ACCT}:902"]


def test_a_restart_seeds_at_the_current_counts_and_does_not_replay(of, frames, clock):
    of.respond(history(entry(900, -30, 5)))
    poll(MassPoller(ACCT, of, frames.append, interval=INTERVAL, now=lambda: clock[0]))
    clock[0] = T0 + timedelta(seconds=600)
    restarted = MassPoller(ACCT, of, frames.append, interval=INTERVAL, now=lambda: clock[0])
    for page in (history(entry(900, -30, 8)), history(entry(900, -30, 8)), history(entry(900, -30, 9))):
        of.respond(page)
        poll(restarted)
    assert ids(frames) == [f"chat_queue.finished:{ACCT}:900", f"chat_queue.updated:{ACCT}:900:9:0"]


@pytest.mark.parametrize("missing", [{"sentCount": None}, {"viewedCount": None}, {"viewedCount": "x"}])
def test_only_the_readable_counter_seeds_a_baseline(poller, of, frames, missing):
    of.respond(history(entry(901, -241, 5, **missing)))
    poll(poller)
    of.respond(history(entry(901, -241, 9, viewedCount=4)))
    poll(poller)
    of.respond(history(entry(901, -241, 9, viewedCount=6)))
    poll(poller)
    assert ids(frames) == [f"chat_queue.updated:{ACCT}:901:9:4", f"chat_queue.updated:{ACCT}:901:9:6"]


MALFORMED = [True, False, 20.5, 1.0, -3, "20"]


@pytest.mark.parametrize("bad", MALFORMED)
def test_invalid_sent_count_does_not_finish_a_broadcast(poller, of, frames, bad):
    of.respond(history(entry(901, -30, bad, viewedCount=0)))
    poll(poller)
    assert not frames and 901 not in poller.counts
    of.respond(history(entry(901, -30, 5, viewedCount=0)))
    poll(poller)
    assert ids(frames) == [f"chat_queue.finished:{ACCT}:901"]


@pytest.mark.parametrize("field", ["sentCount", "viewedCount"])
@pytest.mark.parametrize("bad", MALFORMED)
def test_malformed_value_does_not_seed_its_counter(poller, of, frames, field, bad):
    of.respond(history(entry(901, -241, 5, **{field: bad})))
    poll(poller)
    assert poller.counts[901] == ((None, 0) if field == "sentCount" else (5, None))
    of.respond(history(entry(901, -241, 9, viewedCount=4)))
    poll(poller)
    of.respond(history(entry(901, -241, 9, viewedCount=6)))
    poll(poller)
    assert ids(frames) == [f"chat_queue.updated:{ACCT}:901:9:4", f"chat_queue.updated:{ACCT}:901:9:6"]


@pytest.mark.parametrize("field", ["sentCount", "viewedCount"])
@pytest.mark.parametrize("bad", MALFORMED)
def test_a_malformed_count_after_the_baseline_is_no_growth(poller, of, frames, field, bad):
    of.respond(history(entry(900, -30, 10, viewedCount=0)))
    poll(poller)
    of.respond(history(entry(900, -30, 10, **{"viewedCount": 0, field: bad})))
    poll(poller)
    assert poller.counts[900] == (10, 0)
    of.respond(history(entry(900, -30, 10, viewedCount=1)))
    poll(poller)
    assert ids(frames) == [f"chat_queue.finished:{ACCT}:900", f"chat_queue.updated:{ACCT}:900:10:1"]


def test_finished_without_a_readable_viewed_count_seeds_on_the_next_readable_one(poller, of, frames):
    of.respond(history(entry(900, -30, 5, viewedCount=None)))
    poll(poller)
    of.respond(history(entry(900, -30, 5, viewedCount=40)))
    poll(poller)
    of.respond(history(entry(900, -30, 6, viewedCount=40)))
    poll(poller)
    assert ids(frames) == [f"chat_queue.finished:{ACCT}:900", f"chat_queue.updated:{ACCT}:900:6:40"]


def test_mixed_counts_update_on_the_one_that_grew_and_keep_each_highest(poller, of, frames):
    of.respond(history(entry(900, -30, 10, viewedCount=5)))
    poll(poller)
    for sent, viewed in ((12, 3), (11, 5), (12, 5), (12, 6)):
        of.respond(history(entry(900, -30, sent, viewedCount=viewed)))
        poll(poller)
    assert ids(frames) == [f"chat_queue.finished:{ACCT}:900", f"chat_queue.updated:{ACCT}:900:12:3",
                           f"chat_queue.updated:{ACCT}:900:12:6"]
    assert [(f["payload"]["sentCount"], f["payload"]["viewedCount"]) for f in frames[1:]] == [(12, 3), (12, 6)]


def test_the_same_counts_keep_one_id_across_a_mixed_count_restart(of, frames, clock):
    first = MassPoller(ACCT, of, frames.append, interval=INTERVAL, now=lambda: clock[0])
    for sent, viewed in ((10, 5), (12, 3)):
        of.respond(history(entry(900, -30, sent, viewedCount=viewed)))
        poll(first)
    clock[0] = T0 + timedelta(seconds=600)
    restarted = MassPoller(ACCT, of, frames.append, interval=INTERVAL, now=lambda: clock[0])
    for sent, viewed in ((10, 3), (12, 3)):
        of.respond(history(entry(900, -30, sent, viewedCount=viewed)))
        poll(restarted)
    updated = [f for f in frames if f["type"] == "chat_queue.updated"]
    assert {f["id"] for f in updated} == {f"chat_queue.updated:{ACCT}:900:12:3"}


def test_a_canceled_broadcast_whose_counts_grow_is_updated(poller, of, frames):
    of.respond(history(entry(900, -30, 10)))
    poll(poller)
    of.respond(history(entry(900, -30, 10, viewedCount=4, isCanceled=True)))
    poll(poller)
    assert ids(frames) == [f"chat_queue.finished:{ACCT}:900", f"chat_queue.updated:{ACCT}:900:10:4"]


def test_one_poll_publishes_at_most_one_event_per_broadcast(poller, of, frames):
    per_poll = []
    for page in (history(entry(900, -30, 10, viewedCount=5), entry(900, -30, 11, viewedCount=6)),
                 history(entry(900, -30, 12, viewedCount=6), entry(900, -30, 13, viewedCount=7)),
                 history(entry(900, -30, 13, viewedCount=7))):
        of.respond(page)
        poll(poller)
        per_poll.append(ids(frames))
        frames.clear()
    assert per_poll == [[f"chat_queue.finished:{ACCT}:900"], [f"chat_queue.updated:{ACCT}:900:12:6"],
                        [f"chat_queue.updated:{ACCT}:900:13:7"]]


def test_progress_is_kept_per_account(of, frames, clock):
    a = MassPoller(ACCT, of, frames.append, interval=INTERVAL, now=lambda: clock[0])
    b = MassPoller(2002, of, frames.append, interval=INTERVAL, now=lambda: clock[0])
    of.respond(history(entry(900, -30, 5)))
    poll(a)
    of.respond(history(entry(900, -30, 6)))
    poll(b)
    of.respond(history(entry(900, -30, 6)))
    poll(a)
    assert [(f["id"], f["account_id"]) for f in frames] == [
        (f"chat_queue.finished:{ACCT}:900", ACCT), ("chat_queue.finished:2002:900", 2002),
        (f"chat_queue.updated:{ACCT}:900:6:0", ACCT)]


def test_ts_is_the_date_in_utc_or_the_poll_time_when_unreadable(poller, of, frames, clock):
    clock[0] = T0 + timedelta(seconds=60)
    of.respond(history(entry(900, 0, 5, date="2026-10-09T13:59:30+02:00"), entry(901, 0, 5, date=None)))
    poll(poller)
    assert [f["ts"] for f in frames] == ["2026-10-09T11:59:30.000Z", "2026-10-09T12:01:00.000Z"]


def test_malformed_entries_are_skipped(poller, of, frames):
    of.respond(history({}, entry("abc", -30, 5), entry(901, -30, "x"), entry(902, -30, 5, date="yesterday"),
                       entry(903, -30, 5)))
    poll(poller)
    assert [(f["id"], f["ts"]) for f in frames] == [
        (f"chat_queue.finished:{ACCT}:902", "2026-10-09T12:00:00.000Z"),
        (f"chat_queue.finished:{ACCT}:903", "2026-10-09T11:59:30.000Z")]


def test_ids_publish_in_ascending_order(poller, of, frames):
    of.respond(history(entry(902, -10, 5), entry(900, -30, 5), entry(901, -20, 5)))
    poll(poller)
    assert ids(frames) == [f"chat_queue.finished:{ACCT}:{q}" for q in (900, 901, 902)]


def test_a_full_page_warns_once(poller, of, frames, caplog):
    page = history(*(entry(q, -q, 5) for q in range(1, 51)))
    with caplog.at_level(logging.WARNING, logger="upstream.mass_poller"):
        for _ in range(2):
            of.respond(page)
            poll(poller)
    assert [r.getMessage() for r in caplog.records if r.levelno == logging.WARNING] == [
        f"mass poller: OF listed 50 broadcasts in 24 hours account={ACCT}; some may arrive late or not at all"]
    assert len(frames) == 50


@pytest.mark.parametrize("body", [None, {"list": []}])
def test_an_unexpected_body_raises(poller, of, frames, body):
    of.respond(body)
    with pytest.raises(TypeError, match="unexpected OF mass history shape"):
        poll(poller)
    assert frames == []



@pytest.mark.parametrize("first_count", [10, 9])
def test_repeated_page_cannot_promote_a_later_duplicate(poller, of, frames, first_count):
    for count in (10, first_count, first_count):
        of.respond(history(entry(900, -30, count, viewedCount=1), entry(900, -30, 11, viewedCount=1)))
        poll(poller)
    assert ids(frames) == [f"chat_queue.finished:{ACCT}:900"]


def test_sent_growth_survives_missing_views(poller, of, frames):
    for sent, viewed in [(5, None), (9, 4), (10, None), (10, 4), (None, 5)]:
        of.respond(history(entry(900, -30, sent, viewedCount=viewed)))
        poll(poller)
    assert ids(frames) == [f"chat_queue.finished:{ACCT}:900", f"chat_queue.updated:{ACCT}:900:9:4",
                           f"chat_queue.updated:{ACCT}:900:10:-", f"chat_queue.updated:{ACCT}:900:-:5"]


def test_invalid_queue_ids_cannot_steal_progress(poller, of, frames):
    of.respond(history(entry(900, -30, 5)))
    poll(poller)
    of.respond(history(*(entry(qid, -30, 99) for qid in [900.5, True, 0, -1, "900.5"]), entry(900, -30, 6)))
    poll(poller)
    assert ids(frames) == [f"chat_queue.finished:{ACCT}:900", f"chat_queue.updated:{ACCT}:900:6:0"]


@pytest.mark.parametrize("sent", [None, 0])
def test_repeated_partial_row_before_finished_does_not_create_progress(poller, of, frames, sent):
    for _ in range(2):
        of.respond(history(entry(900, -30, sent, viewedCount=4), entry(900, -30, 5, viewedCount=1)))
        poll(poller)
    assert ids(frames) == [f"chat_queue.finished:{ACCT}:900"]
