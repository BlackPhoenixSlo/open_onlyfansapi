"""Synthetic inputs exercise fallback behavior for six unverified event mappings."""

import re
from datetime import UTC, datetime
from pathlib import Path

import pytest

from events import PUBLIC, classify

ACCOUNT = 100001
OTHER_ACCOUNT = 100009
NOW = datetime(2026, 10, 2, 12, 30, 0, 123000, tzinfo=UTC)
UNEVIDENCED = (
    "users.typing",
    "users.online",
    "users.offline",
    "messages.liked",
    "messages.unliked",
    "posts.liked",
)
WEBHOOKS_MD = Path(__file__).resolve().parents[3] / "docs" / "webhooks.md"
CONTRACTS_TS = (
    Path(__file__).resolve().parents[3] / "apps" / "api" / "src" / "contracts.ts"
)

CANDIDATES = [
    ("typing", {"id": 200002}),
    ("typing", {"user": {"id": 200002}}),
    ("onlines", [200002]),
    ("chat_message_like", "5551234"),
    ("chat_message_unlike", {"id": 5551234, "user_id": 200002}),
    ("toasts", [{"id": 5, "type": "like", "text": "x"}]),
    ("post_like", {"id": 7001, "user": {"id": 200002}}),
    ("new_message", {"type": "like", "subType": "post", "user_id": "200002"}),
]


@pytest.mark.parametrize(("key", "value"), CANDIDATES)
def test_candidate_frames_stay_raw_and_scoped(key, value):
    [ev] = classify(ACCOUNT, {key: value}, now=NOW)
    assert ev == {
        "id": None,
        "type": f"upstream.{key}",
        "account_id": ACCOUNT,
        "ts": "2026-10-02T12:30:00.123Z",
        "amount_cents": None,
        "payload": value,
    }
    [other] = classify(OTHER_ACCOUNT, {key: value}, now=NOW)
    assert other["account_id"] == OTHER_ACCOUNT


@pytest.mark.parametrize("value", [True, False, 200002])
def test_counter_only_typing_is_filtered(value):
    assert classify(ACCOUNT, {"typing": value}, now=NOW) == []


@pytest.mark.parametrize(
    "value",
    [False, {"200002": True}, {"200002": False}, {"200002": False, "200003": True}],
)
def test_online_status_stays_noise(value):
    assert classify(ACCOUNT, {"online_status": value}, now=NOW) == []


def test_no_unevidenced_event_is_emitted_or_named():
    for key, value in CANDIDATES:
        assert not {
            ev["type"] for ev in classify(ACCOUNT, {key: value}, now=NOW)
        } & set(UNEVIDENCED)
    assert not set(PUBLIC.values()) & set(UNEVIDENCED)


@pytest.mark.parametrize("name", UNEVIDENCED)
def test_catalogue_keeps_unevidenced_events_tbc(name):
    assert re.search(
        rf"'{re.escape(name)}': \{{[^}}]*status: 'tbc' \}}", CONTRACTS_TS.read_text()
    )
    assert re.search(
        rf"^\| `{re.escape(name)}` \| TBC \|", WEBHOOKS_MD.read_text(), re.MULTILINE
    )


def test_webhooks_doc_records_the_missing_evidence():
    doc = WEBHOOKS_MD.read_text()
    section = doc.split("**Presence and like events**", 1)
    assert len(section) == 2, "docs/webhooks.md has no 'Presence and like events' note"
    note = section[1].split("\n\n", 1)[0]
    for name in UNEVIDENCED:
        assert f"`{name}`" in note
    for evidence in (
        "plan-v6-ws-events.md",
        "upstream.typing",
        "online_status",
        "typing.id",
        "upstream.toasts",
    ):
        assert evidence in note
