"""`routes/chats.py` (plan-v5 Phase 2): chats, chat messages, mass messaging, the queue and Giphy, against `of_fake`.
The returned body is the `data` value the gateway wraps (plan-v5 §2.2)."""
import hashlib

import pytest
from conftest import AUTH
from fastapi.testclient import TestClient

import app as upstream
import idempotency
from of_client import API_BASE as OF

H = {**AUTH, "x-of-proxy-account-id": "1001"}
OK = {"success": True}
SENT = {"text": "hi", "lockedText": False, "mediaFiles": [], "price": 0, "previews": [],
        "scheduledDate": "2026-10-03T18:00:00+00:00", "userIds": [1002]}
DATES = "startDate=2026-10-01+00%3A00%3A00&endDate=2026-10-02+00%3A00%3A00"
FILTER = "filter%5BpublishDate%5D=2026-10-01&filter%5BpublishDateEnd%5D=2026-10-31&filter%5BtimeZone%5D=UTC"


@pytest.fixture
def client(of_fake):
    with TestClient(upstream.app) as c:
        yield c


def _page(n, has_more):
    return {"list": [{"id": 1010 - i} for i in range(n)], "hasMore": has_more}


@pytest.mark.parametrize(("method", "path", "body", "of_call", "data"), [
    ("post", "/of/chats/mark-as-read", None, ("POST", f"{OF}/chats/mark-as-read", None), OK),
    ("post", "/of/chats/1002/hide", None, ("POST", f"{OF}/chats/1002/hide", None), OK),
    ("post", "/of/chats/1002/mark-as-read", None, ("POST", f"{OF}/chats/1002/mark-as-read", None), OK),
    ("post", "/of/chats/1002/mark-as-unread", None, ("DELETE", f"{OF}/chats/1002/mark-as-read", None), OK),
    ("get", "/of/chats/1002/media", None,
     ("GET", f"{OF}/chats/1002/media?limit=20&offset=0&skip_users=all", None), _page(1, False)),
    ("get", "/of/chats/1002/media?limit=5&offset=10&skip_users=none", None,
     ("GET", f"{OF}/chats/1002/media?limit=5&offset=10", None), _page(1, False)),
    ("post", "/of/chats/1002/mute", None, ("POST", f"{OF}/chats/1002/mute", None), OK),
    ("delete", "/of/chats/1002/unmute", None, ("DELETE", f"{OF}/chats/1002/mute", None), OK),
    ("get", "/of/chats/1002/messages/search?query=hello", None,
     ("GET", f"{OF}/chats/1002/messages/search?query=hello", None), [1004, 1003]),
    ("delete", "/of/chats/1002/messages/1003", None,
     ("DELETE", f"{OF}/messages/1003", {"withUserId": 1002}), OK),
    ("post", "/of/chats/1002/messages/1003/like", None,
     ("POST", f"{OF}/messages/1003/like", None), {"success": True, "isLiked": True}),
    ("delete", "/of/chats/1002/messages/1003/unlike", None,
     ("DELETE", f"{OF}/messages/1003/like", None), {"success": True, "isLiked": False}),
    ("delete", "/of/chats/1002/messages/1003/unpin", None,
     ("DELETE", f"{OF}/messages/1003/pin/user/1002", None), OK),
    ("get", "/of/mass-messaging", None, ("GET", f"{OF}/messages/queue?limit=10&offset=0", None),
     {"list": [{"id": 1005, "isDone": False}], "hasMore": False}),
    ("post", "/of/mass-messaging",
     {"text": "hi", "userIds": [1002], "scheduledDate": "2026-10-03T18:00:00+00:00"},
     ("POST", f"{OF}/messages/queue", SENT), {"id": 1005, "isReady": False}),
    ("get", "/of/mass-messaging/overview?startDate=2026-10-01%2000:00:00&endDate=2026-10-02%2000:00:00&offset=5", None,
     ("GET", f"{OF}/users/me/stats/messages/group?{DATES}&limit=50&offset=5", None),
     {"hasMore": False, "items": [{"id": 1005, "sentCount": 2}]}),
    ("delete", "/of/mass-messaging/1005", None,
     ("DELETE", f"{OF}/messages/queue/1005", None), {"success": True, "queue": {"id": 1005}}),
    ("get", "/of/queue?publishDateStart=2026-10-01&publishDateEnd=2026-10-31&timezone=UTC&limit=5", None,
     ("GET", f"{OF}/schedules?limit=5&{FILTER}", None), {"list": [{"id": 1006}], "syncInProcess": False}),
    ("get", "/of/queue/counts?publishDateStart=2026-10-01&publishDateEnd=2026-10-31&timezone=UTC", None,
     ("GET", f"{OF}/schedules/counters?{FILTER}", None), {"list": {"2026-10-01": 1}, "syncInProcess": False}),
    ("get", "/of/giphy/search?q=cat", None,
     ("GET", f"{OF}/giphy/proxy/gifs/search?q=cat&limit=10&offset=0", None), {"data": [{"id": "gif_1"}]}),
    ("get", "/of/giphy/trending?limit=3&offset=6", None,
     ("GET", f"{OF}/giphy/proxy/gifs/trending?limit=3&offset=6", None), {"data": [{"id": "gif_1"}]}),
])
def test_each_route_reaches_its_of_call(client, of_fake, method, path, body, of_call, data):
    of_fake.respond(data)
    r = client.request(method, path, headers=H, json=body)
    assert r.status_code == 200, (path, r.text)
    assert r.json() == data  # OF's body is the `data` value
    assert of_fake.calls == [of_call]
    assert "x-next-page" not in r.headers


def test_an_empty_of_response_is_null(client, of_fake):
    of_fake.respond(b"", status=204, headers={})
    r = client.post("/of/chats/1002/mute", headers=H)
    assert (r.status_code, r.json()) == (200, None)


def test_pinned_returns_the_rows(client, of_fake):
    of_fake.respond({"list": [{"id": 1003}], "hasMore": True})
    r = client.get("/of/chats/1002/messages/pinned?limit=5", headers=H)
    assert of_fake.calls == [("GET", f"{OF}/chats/1002/messages?limit=5&order=desc&skip_users=all&filter=pinned",
                              None)]
    assert r.json() == [{"id": 1003}] and "x-next-page" not in r.headers  # OF's hasMore lies here


PINNED = ("GET", f"{OF}/chats/1002/messages?limit=50&order=desc&skip_users=all&filter=pinned", None)


@pytest.mark.parametrize("body", [[{"id": 1003}], {"list": None, "hasMore": False}, {"hasMore": False}, "text"])
def test_pin_refuses_when_the_pinned_list_is_unreadable(client, of_fake, body):
    """An unexpected answer could hide that the message is pinned: refuse rather than toggle it off."""
    of_fake.respond(body)
    r = client.post("/of/chats/1002/messages/1003/pin", headers=H)
    assert (r.status_code, r.json()["error"]["code"]) == (502, "of_unexpected_response")
    assert of_fake.calls == [PINNED]


def test_pin_pins_an_unpinned_message(client, of_fake):
    of_fake.respond({"list": [{"id": 1004}], "hasMore": False})
    of_fake.respond(OK)
    r = client.post("/of/chats/1002/messages/1003/pin", headers=H)
    assert (r.status_code, r.json()) == (200, OK)
    assert of_fake.calls == [PINNED, ("POST", f"{OF}/messages/1003/pin/user/1002", None)]


def test_pin_leaves_a_pinned_message_pinned(client, of_fake):
    """OF's pin is a toggle: calling it on a pinned message would unpin it."""
    of_fake.respond({"list": [{"id": 1003}], "hasMore": False})
    r = client.post("/of/chats/1002/messages/1003/pin", headers=H)
    assert (r.status_code, r.json()) == (200, OK)
    assert of_fake.calls == [PINNED]


@pytest.mark.parametrize(("path", "header"), [
    ("/of/chats/1002/media?limit=2&offset=4", "/chats/1002/media?skip_users=all&limit=2&offset=6"),
    ("/of/mass-messaging?limit=2", "/mass-messaging?limit=2&offset=2"),
])
def test_offset_lists_set_a_next_page(client, of_fake, path, header):
    of_fake.respond(_page(2, True))
    assert client.get(path, headers=H).headers["x-next-page"] == header
    of_fake.respond(_page(1, True))  # a short page ends pagination
    assert "x-next-page" not in client.get(path, headers=H).headers


def _items(n, has_more):
    return {"hasMore": has_more, "items": [{"id": 1010 - i} for i in range(n)]}


@pytest.mark.parametrize("body", [_items(2, True), _items(1, True), _items(2, False), {"hasMore": True, "items": None}])
def test_overview_sets_no_next_page(client, of_fake, body):
    """OF ignores `offset` here and always reports `hasMore`: a next page would re-read page 1 (plan-v6 §1.8.1)."""
    of_fake.respond(body)
    r = client.get("/of/mass-messaging/overview?startDate=2026-10-01&endDate=2026-10-02&limit=2&offset=4",
                   headers=H)
    assert r.json() == body  # OF's `{hasMore, items}` is the `data` value
    assert "x-next-page" not in r.headers


def test_mass_message_maps_the_body_to_of(client, of_fake):
    of_fake.respond({"id": 1005})
    r = client.post("/of/mass-messaging", headers=H, json={
        "text": "hi", "userIds": [1002], "scheduledDate": "2026-10-03T18:00:00+00:00",
        "price": 5, "lockedText": True, "mediaFiles": [1007, 1008], "previews": [1007]})
    assert r.json() == {"id": 1005}
    assert of_fake.calls == [("POST", f"{OF}/messages/queue", {
        **SENT, "price": 5, "lockedText": True, "mediaFiles": [1007, 1008], "previews": [1007]})]


@pytest.mark.parametrize("audience", [
    {"userIds": [1002, 1003]},
    {"userLists": ["fans", 1004], "excludedLists": [1009]},
    {"userIds": [1002], "userLists": ["fans"]},
])
@pytest.mark.parametrize("timing", [{"sendNow": True}, {"scheduledDate": SENT["scheduledDate"]}])
def test_mass_message_sends_one_queue_request(client, of_fake, audience, timing):
    of_fake.respond({"id": 1005})
    result = client.post("/of/mass-messaging", headers=H, json={"text": "hi", **audience, **timing})
    assert result.json() == {"id": 1005}
    wire = {**SENT, "userIds": [], **audience}
    if "sendNow" in timing:
        del wire["scheduledDate"]
    assert of_fake.calls == [("POST", f"{OF}/messages/queue", wire)]


@pytest.mark.parametrize("body", [
    {"userIds": [1002], "scheduledDate": SENT["scheduledDate"]},
    {"text": "hi", "scheduledDate": SENT["scheduledDate"]},
    {"text": "hi", "userIds": [1002]},
    {"text": "hi", "userIds": [1002], "sendNow": True, "scheduledDate": SENT["scheduledDate"]},
    {"text": "hi", "userIds": [1002], "scheduledDate": ""},
    {"text": "hi", "userIds": [1002], "scheduledDate": "2026-10-03T18:00:00"},
    {"text": "hi", "userIds": [1002], "sendNow": "true"},
    {"text": "hi", "userLists": ["  "], "sendNow": True},
    {"text": "hi", "excludedLists": ["fans"], "sendNow": True},
    {"text": "hi", "userIds": [1002], "sendNow": True, "unexpected": True},
])
def test_mass_message_rejects_what_it_cannot_send(client, of_fake, body):
    assert client.post("/of/mass-messaging", headers=H, json=body).status_code == 422
    assert of_fake.calls == []


@pytest.mark.parametrize(("extra", "wire"), [({}, {}), ({"onlineOnly": False}, {}),
                                              ({"onlineOnly": True}, {"filters": {"online": 1}})])
def test_mass_message_online_only_sets_the_online_filter(client, of_fake, extra, wire):
    of_fake.respond({"id": 1005})
    client.post("/of/mass-messaging", headers=H, json={
        "text": "hi", "userLists": ["fans"], "scheduledDate": SENT["scheduledDate"], **extra})
    assert of_fake.calls == [("POST", f"{OF}/messages/queue", {**SENT, "userIds": [], "userLists": ["fans"], **wire})]


LATER = "2030-05-04T10:00:00+00:00"
AUDIENCE = {"userIds": [1002], "userLists": [], "excludedLists": [], "onlineOnly": False}
CONTENT = {"price": 0, "mediaFiles": [], "previews": [], "lockedText": False}
EDIT = {"text": "new", **AUDIENCE, **CONTENT, "scheduledDate": LATER, "replaceAudience": True}
EDITED = {"text": "new", "lockedText": False, "mediaFiles": [], "price": 0.0, "previews": [], "userIds": [1002],
          "userLists": [], "excludedLists": [], "isScheduled": 1, "scheduledDate": LATER}


@pytest.mark.parametrize(("body", "wire"), [
    (EDIT, EDITED),
    ({**EDIT, "userIds": [], "userLists": ["fans", 1004], "excludedLists": [1009], "price": 5, "lockedText": True,
      "mediaFiles": [1007], "previews": [1007]},
     {**EDITED, "userIds": [], "userLists": ["fans", 1004], "excludedLists": [1009], "price": 5, "lockedText": True,
      "mediaFiles": [1007], "previews": [1007]}),
])
@pytest.mark.parametrize("method", ["put", "patch"])
def test_mass_edit_saves_the_queued_message_in_place(client, of_fake, method, body, wire):
    of_fake.respond({"id": 1005, "isReady": False})
    r = client.request(method, "/of/mass-messaging/1005", headers=H, json=body)
    assert r.json() == {"id": 1005, "isReady": False}
    assert of_fake.calls == [("PUT", f"{OF}/messages/queue/1005", wire)]  # one call: no cancel, no new message


def _without(key):
    return {k: v for k, v in EDIT.items() if k != key}


@pytest.mark.parametrize("body", [
    _without("scheduledDate"),
    {**EDIT, "scheduledDate": None},
    {**EDIT, "scheduledDate": ""},
    {**EDIT, "sendNow": True},
    {**_without("scheduledDate"), "sendNow": True},
    {**EDIT, "scheduledDate": "2030-05-04T10:00:00"},
    {**EDIT, "scheduledDate": "2020-05-04T10:00:00+00:00"},
    _without("userIds"), _without("userLists"), _without("excludedLists"), _without("onlineOnly"),
    {**EDIT, "userIds": []},
    {**EDIT, "userIds": [], "excludedLists": ["fans"]},
    {**EDIT, "userIds": [True]},
    {**EDIT, "userIds": [1002, False]},
    {**EDIT, "userIds": ["1002"]},
    {**EDIT, "onlineOnly": "yes"},
    _without("text"),
    {**EDIT, "saveForLater": True},
    _without("price"), _without("mediaFiles"), _without("previews"), _without("lockedText"),
    {**EDIT, "excludedLists": ["fans"]},
    {**EDIT, "excludedLists": [1009, "Following"]},
    _without("replaceAudience"), {**EDIT, "replaceAudience": False}, {**EDIT, "replaceAudience": 1},
    {**EDIT, "replaceAudience": "true"}, {**EDIT, "replaceAudience": None},
    *({**EDIT, "scheduledDate": d} for d in (
        "2030-05-04T10:00:00+01:99", "2030-05-04T10:00:00+24:00", "2030-05-04T10:00:00-01:60",
        "2030-05-04T10:00:00+0100", "2030-05-04T10:00:00+01", "2030-05-04 10:00:00+00:00",
        "2030-05-04t10:00:00+00:00", "2030-05-04T10:00:00z", "20300504T100000Z", "2030-05-04T10+01:00",
        "2030-05-04T10:00:60Z", "2030-05-04T24:00:00Z", "2030-02-30T10:00:00Z", "2030-05-04T10:00:00.Z",
        "2030-05-04T10:00:00.1234567Z", " 2030-05-04T10:00:00Z", "2030-05-04T10:00:00Z\n", "2030-W18-6T10:00:00Z")),
])
@pytest.mark.parametrize("method", ["put", "patch"])
def test_mass_edit_rejects_what_could_send_now_or_change_the_audience(client, of_fake, method, body):
    assert client.request(method, "/of/mass-messaging/1005", headers=H, json=body).status_code == 422
    assert of_fake.calls == []


@pytest.mark.parametrize("method", ["put", "patch"])
def test_mass_edit_refuses_online_only_it_cannot_prove(client, of_fake, method):
    r = client.request(method, "/of/mass-messaging/1005", headers=H, json={**EDIT, "onlineOnly": True})
    assert r.status_code == 422
    assert "onlineOnly" in r.text
    assert of_fake.calls == []


@pytest.mark.parametrize("user_ids", [[True], [1002, False]])
def test_mass_message_rejects_boolean_recipients(client, of_fake, user_ids):
    r = client.post("/of/mass-messaging", headers=H, json={"text": "hi", "userIds": user_ids, "sendNow": True})
    assert r.status_code == 422
    assert of_fake.calls == []


BAD_CONTENT = [
    {"mediaFiles": [True]}, {"mediaFiles": [False]}, {"mediaFiles": [0]}, {"mediaFiles": [-1]},
    {"mediaFiles": ["1007"]}, {"mediaFiles": [1.5]}, {"previews": [True]}, {"previews": [0]},
    {"previews": ["1007"]}, {"previews": [{"processId": "p", "host": "h", "name": "n"}]},
    {"price": True}, {"price": "5"}, {"price": -1}, {"price": -0.5}, {"lockedText": "yes"}, {"lockedText": 1},
]


@pytest.mark.parametrize("bad", BAD_CONTENT)
@pytest.mark.parametrize("method", ["put", "patch"])
def test_mass_edit_rejects_loose_media_price_and_lock(client, of_fake, method, bad):
    assert client.request(method, "/of/mass-messaging/1005", headers=H, json={**EDIT, **bad}).status_code == 422
    assert of_fake.calls == []


@pytest.mark.parametrize("bad", BAD_CONTENT)
def test_mass_message_rejects_loose_media_price_and_lock(client, of_fake, bad):
    r = client.post("/of/mass-messaging", headers=H, json={"text": "hi", "userIds": [1002], "sendNow": True, **bad})
    assert r.status_code == 422
    assert of_fake.calls == []


CLAIM = {"processId": "p", "host": "convert1.onlyfans.com", "name": "upload.jpg"}


@pytest.mark.parametrize("price", [5, 4.99, 0])
@pytest.mark.parametrize("method", ["put", "patch"])
def test_mass_edit_keeps_claims_and_sends_price_as_a_float(client, of_fake, method, price):
    of_fake.respond({"id": 1005})
    body = {**EDIT, "price": price, "mediaFiles": [1007, CLAIM], "previews": [1007]}
    client.request(method, "/of/mass-messaging/1005", headers=H, json=body)
    [(_, _, wire)] = of_fake.calls
    assert wire == {**EDITED, "price": price, "mediaFiles": [1007, CLAIM], "previews": [1007]}
    assert type(wire["price"]) is float


@pytest.mark.parametrize("price", [None, 5, 4.99, 0])
def test_mass_message_keeps_claims_and_sends_price_as_a_float(client, of_fake, price):
    of_fake.respond({"id": 1005})
    extra = {} if price is None else {"price": price}
    client.post("/of/mass-messaging", headers=H, json={
        "text": "hi", "userIds": [1002], "scheduledDate": SENT["scheduledDate"], "mediaFiles": [CLAIM], **extra})
    [(_, _, wire)] = of_fake.calls
    assert wire == {**SENT, "price": price or 0, "mediaFiles": [CLAIM]}
    assert type(wire["price"]) is float


@pytest.mark.parametrize(("price", "canon"), [(None, "0.0"), (5, "5.0"), (0, "0.0"), (4.99, "4.99")])
def test_mass_message_idempotency_fingerprint_matches_earlier_releases(client, of_fake, monkeypatch, price, canon):
    seen = []
    monkeypatch.setattr(idempotency, "claim", lambda *a, **k: seen.append(a[3]))
    of_fake.respond({"id": 1005})
    extra = {} if price is None else {"price": price}
    client.post("/of/mass-messaging", headers={**H, "Idempotency-Key": "k1"}, json={
        "text": "hi", "userIds": [1002], "scheduledDate": SENT["scheduledDate"], **extra})
    earlier = ('["POST","/of/mass-messaging",{"lockedText":false,"mediaFiles":[],"previews":[],"price":' + canon
               + ',"scheduledDate":"2026-10-03T18:00:00+00:00","text":"hi","userIds":[1002]}]')
    assert seen == [hashlib.sha256(earlier.encode()).hexdigest()]


@pytest.mark.parametrize("when", ["2030-05-04T10:00Z", "2030-05-04T10:00:00.000Z", "2030-05-04T10:00:00-05:30",
                                  "2030-05-04T10:00:00.123456+14:00"])
def test_mass_edit_accepts_well_formed_dates(client, of_fake, when):
    of_fake.respond({"id": 1005})
    assert client.put("/of/mass-messaging/1005", headers=H, json={**EDIT, "scheduledDate": when}).status_code == 200
    assert of_fake.calls == [("PUT", f"{OF}/messages/queue/1005", {**EDITED, "scheduledDate": when})]


@pytest.mark.parametrize("method", ["put", "patch"])
def test_mass_edit_omits_null_upload_claim_fields(client, of_fake, method):
    of_fake.respond({"id": 1005})
    client.request(method, "/of/mass-messaging/1005", headers=H,
                   json={**EDIT, "mediaFiles": [{**CLAIM, "thumbId": None, "extra": None}]})
    assert of_fake.calls == [("PUT", f"{OF}/messages/queue/1005", {**EDITED, "mediaFiles": [CLAIM]})]


def test_mass_message_omits_null_upload_claim_fields(client, of_fake):
    of_fake.respond({"id": 1005})
    client.post("/of/mass-messaging", headers=H, json={
        "text": "hi", "userIds": [1002], "scheduledDate": SENT["scheduledDate"],
        "mediaFiles": [{**CLAIM, "thumbId": None, "extra": None}]})
    assert of_fake.calls == [("POST", f"{OF}/messages/queue", {**SENT, "mediaFiles": [CLAIM]})]


def test_mass_edit_passes_on_of_refusal_without_a_fallback(client, of_fake):
    of_fake.respond({"error": {"message": "not found"}}, status=404)
    r = client.put("/of/mass-messaging/1005", headers=H, json=EDIT)
    assert r.status_code == 404
    assert of_fake.calls == [("PUT", f"{OF}/messages/queue/1005", EDITED)]


@pytest.mark.parametrize(("method", "path"), [
    ("get", "/of/chats/1002/media?limit=0"), ("get", "/of/chats/1002/media?limit=101"),
    ("get", "/of/chats/1002/media?offset=-1"), ("get", "/of/chats/1002/messages/pinned?limit=51"),
    ("get", "/of/chats/1002/messages/search"), ("get", "/of/chats/1002/messages/search?query="),
    ("get", "/of/mass-messaging?limit=101"), ("get", "/of/mass-messaging/overview?startDate=2026-10-01"),
    ("get", "/of/mass-messaging/overview?startDate=2026-10-01&endDate=2026-10-02&offset=-1"),
    ("get", "/of/queue?publishDateStart=2026-10-01&publishDateEnd=2026-10-31"), ("get", "/of/queue/counts"),
    ("get", "/of/giphy/search"), ("get", "/of/giphy/trending?limit=51"), ("post", "/of/chats/fan_1/hide"),
])
def test_bad_parameters_are_422(client, of_fake, method, path):
    assert client.request(method, path, headers=H).status_code == 422
    assert of_fake.calls == []


def test_of_errors_pass_through(client, of_fake):
    of_fake.respond({"error": {"code": 0, "message": "Not found"}}, status=404)
    r = client.post("/of/chats/1002/messages/1003/like", headers=H)
    assert (r.status_code, r.json()) == (404, {"error": {"code": "of_error", "status": 404}})


# ─── one message (plan-v6) ─────────────────────────────────────────

MESSAGE = ("GET", f"{OF}/chats/1002/messages?limit=1&order=desc&skip_users=all&id=1004", None)


def test_one_message_is_the_newest_below_its_id_plus_one(client, of_fake):
    of_fake.respond({"list": [{"id": 1003, "text": "hi"}], "hasMore": True})
    r = client.get("/of/chats/1002/messages/1003", headers=H)
    assert (r.status_code, r.json()) == (200, {"id": 1003, "text": "hi"})
    assert of_fake.calls == [MESSAGE]
    assert "x-next-page" not in r.headers


def test_one_message_matches_a_string_id(client, of_fake):
    of_fake.respond({"list": [{"id": "1003"}], "hasMore": False})
    assert client.get("/of/chats/1002/messages/1003", headers=H).json() == {"id": "1003"}


@pytest.mark.parametrize("body", [
    {"list": [{"id": 1001}], "hasMore": False},  # an older message: 1003 is not in this chat
    {"list": [], "hasMore": False},
])
def test_one_message_not_in_the_chat_is_404(client, of_fake, body):
    of_fake.respond(body)
    r = client.get("/of/chats/1002/messages/1003", headers=H)
    assert (r.status_code, r.json()["error"]["code"]) == (404, "not_found")
    assert of_fake.calls == [MESSAGE]


@pytest.mark.parametrize("body", [[{"id": 1003}], {"hasMore": False}, None])
def test_one_message_refuses_an_unexpected_page(client, of_fake, body):
    of_fake.respond(body)
    r = client.get("/of/chats/1002/messages/1003", headers=H)
    assert (r.status_code, r.json()["error"]["code"]) == (502, "of_unexpected_response")


@pytest.mark.parametrize(("path", "of_url"), [
    ("/of/chats/1002/messages/pinned", f"{OF}/chats/1002/messages?limit=50&order=desc&skip_users=all&filter=pinned"),
    ("/of/chats/1002/messages/search?query=hi", f"{OF}/chats/1002/messages/search?query=hi"),
])
def test_one_message_does_not_shadow_the_literal_routes(client, of_fake, path, of_url):
    of_fake.respond({"list": [], "hasMore": False})
    assert client.get(path, headers=H).status_code == 200
    assert of_fake.calls == [("GET", of_url, None)]


@pytest.mark.parametrize("audience", [
    {"userLists": [1004], "excludedLists": ["Fans"]},
    {"userLists": ["fans"], "excludedLists": [1009, "following"]},
    {"userIds": [1002], "excludedLists": [1009]},
    {"userIds": [1002], "userLists": ["fans"], "excludedLists": [1009]},
])
@pytest.mark.parametrize("method", ["now", "scheduled", "put", "patch"])
def test_mass_rejects_unverified_exclusions(client, of_fake, audience, method):
    body = {**EDIT, "userIds": [], **audience}
    if method in ("now", "scheduled"):
        del body["replaceAudience"]
        if method == "now":
            del body["scheduledDate"]
            body["sendNow"] = True
        res = client.post("/of/mass-messaging", headers=H, json=body)
    else:
        res = client.request(method, "/of/mass-messaging/1005", headers=H, json=body)
    assert res.status_code == 422
    assert of_fake.calls == []


# ─── messages.sent from the send route ─────────────────────────────

SENT_MSG = {"id": 5551235, "text": "<p>hi</p>", "price": 0, "lockedText": False, "mediaCount": 0, "media": [],
            "isFromQueue": False, "createdAt": "2026-10-09T12:00:05+00:00"}


@pytest.fixture
def frames(monkeypatch):
    """Frames the send route publishes; each records whether it ran on the event loop's thread."""
    import asyncio
    out = []

    def publish(frame):
        asyncio.get_running_loop()  # raises off the loop thread: the hub's queues are not thread-safe
        out.append(frame)
    monkeypatch.setattr(upstream.hub, "publish", publish)
    return out


def _sent_frames(frames):
    return [f for f in frames if f["type"] == "messages.sent"]


def _watermark(of_fake):
    of_fake.respond({"list": [], "hasMore": False})


def test_a_successful_send_publishes_messages_sent_with_the_pollers_id(client, of_fake, frames):
    import asyncio
    from datetime import UTC, datetime

    from sent_poller import SentPoller
    of_fake.respond(SENT_MSG)
    r = client.post("/of/chats/1002/messages", headers=H, json={"text": "hi"})
    assert (r.status_code, r.json()) == (200, SENT_MSG)
    [ev] = _sent_frames(frames)
    assert ev == {"id": "message.sent:1001:5551235", "type": "messages.sent", "account_id": 1001,
                  "ts": "2026-10-09T12:00:05.000Z", "amount_cents": None,
                  "payload": {**SENT_MSG, "fromUser": {"id": 1001}, "toUser": {"id": 1002}}}
    polled = []
    poller = SentPoller(1001, of_fake, polled.append, interval=120,
                        now=lambda: datetime(2026, 10, 9, 12, 1, tzinfo=UTC))
    chat_lm = {"id": 5551235, "createdAt": SENT_MSG["createdAt"], "fromUser": {"id": 1001}}
    of_fake.respond({"list": [{"withUser": {"id": 1002, "_view": "s"}, "lastMessage": chat_lm,
                               "unreadMessagesCount": 0}], "hasMore": False})
    of_fake.respond({"list": [{**SENT_MSG, "fromUser": {"id": 1001, "_view": "s"}}], "hasMore": False})
    asyncio.run(poller.poll())
    assert [f["id"] for f in polled] == [ev["id"]]


def test_a_keyed_send_publishes_once_and_its_replay_publishes_nothing(client, of_fake, frames):
    from conftest import make_account
    make_account("1001")
    _watermark(of_fake)
    of_fake.respond(SENT_MSG)
    key = {**H, "idempotency-key": "k1"}
    assert client.post("/of/chats/1002/messages", headers=key, json={"text": "hi"}).json() == SENT_MSG
    assert client.post("/of/chats/1002/messages", headers=key, json={"text": "hi"}).json() == SENT_MSG
    assert [f["id"] for f in _sent_frames(frames)] == ["message.sent:1001:5551235"]


def test_an_of_error_publishes_nothing(client, of_fake, frames):
    of_fake.respond({"error": {"message": "no"}}, status=400)
    assert client.post("/of/chats/1002/messages", headers=H, json={"text": "hi"}).status_code == 400
    assert _sent_frames(frames) == []


def test_an_uncertain_send_and_its_reconciliation_publish_nothing(client, of_fake, frames):
    from conftest import make_account
    from curl_cffi.requests import exceptions as curl_errors
    make_account("1001")
    key = {**H, "idempotency-key": "k1"}
    _watermark(of_fake)
    of_fake.fail(curl_errors.Timeout("read timed out"))
    r = client.post("/of/chats/1002/messages", headers=key, json={"text": "hi"})
    assert (r.status_code, r.json()) == (202, {"status": "uncertain"})
    of_fake.respond({"list": [{**SENT_MSG, "fromUser": {"id": 1001}}], "hasMore": False})
    r = client.post("/of/chats/1002/messages", headers=key, json={"text": "hi"})
    assert r.status_code == 200 and r.json()["id"] == SENT_MSG["id"]
    assert _sent_frames(frames) == []


@pytest.mark.parametrize("body", [
    {"id": 5551235}, {k: v for k, v in SENT_MSG.items() if k != "createdAt"},
    *[{**SENT_MSG, "id": mid} for mid in (None, True, 900.5, 0, -1)],
    {**SENT_MSG, "fromUser": {"id": 1002}}, {**SENT_MSG, "toUser": {"id": 1003}},
    {**SENT_MSG, "chatUserId": 1003}, {**SENT_MSG, "createdAt": None}, {**SENT_MSG, "isFromQueue": True}, None, "ok",
])
def test_a_reply_without_an_own_dm_id_publishes_nothing(client, of_fake, frames, body):
    of_fake.respond(body)
    assert client.post("/of/chats/1002/messages", headers=H, json={"text": "hi"}).status_code == 200
    assert _sent_frames(frames) == []


def test_matching_chat_user_publishes_to_the_requested_recipient(client, of_fake, frames):
    of_fake.respond({**SENT_MSG, "chatUserId": 1002})
    assert client.post("/of/chats/1002/messages", headers=H, json={"text": "hi"}).status_code == 200
    [sent] = _sent_frames(frames)
    assert sent["payload"]["toUser"] == {"id": 1002}


def test_a_failed_publish_keeps_the_send_and_its_record(client, of_fake, monkeypatch):
    from conftest import make_account
    make_account("1001")

    def broken(frame):
        raise RuntimeError("hub down")
    monkeypatch.setattr(upstream.hub, "publish", broken)
    _watermark(of_fake)
    of_fake.respond(SENT_MSG)
    key = {**H, "idempotency-key": "k1"}
    r = client.post("/of/chats/1002/messages", headers=key, json={"text": "hi"})
    assert (r.status_code, r.json()) == (200, SENT_MSG)
    again = client.post("/of/chats/1002/messages", headers=key, json={"text": "hi"})
    assert (again.status_code, again.json()) == (200, SENT_MSG)
    assert len([c for c in of_fake.calls if c[0] == "POST"]) == 1


# ─── replies and GIFs ──────────────────────────────────────────────

SEND = f"{OF}/chats/1002/messages"
WIRE = {"text": "<p>hi</p>", "lockedText": False, "mediaFiles": [], "price": 0.0, "previews": [],
        "rfTag": [], "rfGuest": [], "rfPartner": [], "isForward": False}
PLAIN_CANON = '["POST","/of/chats/1002/messages",{"lockedText":false,"mediaFiles":[],"previews":[],"price":0.0,"text":"hi"}]'


def _posts(of_fake):
    return [c for c in of_fake.calls if c[0] == "POST"]


def test_without_reply_or_gif_the_wire_body_and_fingerprint_match_earlier_releases(client, of_fake, monkeypatch):
    seen = []
    monkeypatch.setattr(idempotency, "claim", lambda *a: seen.append((a[3], a[5])))
    _watermark(of_fake)
    of_fake.respond(SENT_MSG)
    client.post("/of/chats/1002/messages", headers={**H, "Idempotency-Key": "k1"}, json={"text": "hi"})
    assert _posts(of_fake) == [("POST", SEND, WIRE)]
    [(fp, sig)] = seen
    assert fp == hashlib.sha256(PLAIN_CANON.encode()).hexdigest()
    assert sig == idempotency.fingerprint("", "1002", {"text": "<p>hi</p>", "price": 0.0, "lockedText": False})


def test_reply_to_message_id_reaches_the_of_body(client, of_fake):
    of_fake.respond(SENT_MSG)
    r = client.post("/of/chats/1002/messages", headers=H, json={"text": "hi", "replyToMessageId": 1003})
    assert r.status_code == 200, r.text
    assert _posts(of_fake) == [("POST", SEND, {**WIRE, "replyToMessageId": 1003})]


def test_a_gif_with_empty_text_sends(client, of_fake):
    of_fake.respond({**SENT_MSG, "text": "", "giphyId": "gif_1"})
    r = client.post("/of/chats/1002/messages", headers=H, json={"text": "", "giphyId": "gif_1"})
    assert r.status_code == 200, r.text
    assert _posts(of_fake) == [("POST", SEND, {**WIRE, "text": "", "giphyId": "gif_1"})]


def test_a_reply_with_a_gif_and_text_sends_both(client, of_fake):
    of_fake.respond(SENT_MSG)
    body = {"text": "lol", "giphyId": "gif_1", "replyToMessageId": 1003}
    assert client.post("/of/chats/1002/messages", headers=H, json=body).status_code == 200
    assert _posts(of_fake) == [("POST", SEND, {**WIRE, "text": "<p>lol</p>", "giphyId": "gif_1",
                                                "replyToMessageId": 1003})]


@pytest.mark.parametrize("bad", [
    {"replyToMessageId": 0}, {"replyToMessageId": -1}, {"replyToMessageId": True}, {"replyToMessageId": "1003"},
    {"replyToMessageId": 1003.5}, {"giphyId": ""}, {"giphyId": 7}, {"giphyId": True},
])
def test_a_malformed_reply_or_gif_is_422_and_sends_nothing(client, of_fake, bad):
    r = client.post("/of/chats/1002/messages", headers=H, json={"text": "hi", **bad})
    assert r.status_code == 422, r.text
    assert of_fake.calls == []


@pytest.mark.parametrize("first,second", [
    ({"text": "hi"}, {"text": "hi", "replyToMessageId": 1003}),
    ({"text": "hi", "replyToMessageId": 1003}, {"text": "hi", "replyToMessageId": 1004}),
    ({"text": "", "giphyId": "gif_1"}, {"text": "", "giphyId": "gif_2"}),
    ({"text": ""}, {"text": "", "giphyId": "gif_1"}),
])
def test_reply_and_gif_are_part_of_the_idempotency_fingerprint(client, of_fake, first, second):
    from conftest import make_account
    make_account("1001")
    key = {**H, "idempotency-key": "k1"}
    _watermark(of_fake)
    of_fake.respond(SENT_MSG)
    assert client.post("/of/chats/1002/messages", headers=key, json=first).status_code == 200
    r = client.post("/of/chats/1002/messages", headers=key, json=second)
    assert (r.status_code, r.json()["error"]["code"]) == (409, "idempotency_conflict")
    assert len(_posts(of_fake)) == 1


def test_a_gif_send_publishes_messages_sent(client, of_fake, frames):
    of_fake.respond({**SENT_MSG, "text": "", "giphyId": "gif_1", "replyToMessage": {"id": 1003}})
    client.post("/of/chats/1002/messages", headers=H, json={"text": "", "giphyId": "gif_1", "replyToMessageId": 1003})
    [ev] = _sent_frames(frames)
    assert ev["payload"]["giphyId"] == "gif_1" and ev["payload"]["replyToMessage"] == {"id": 1003}


def test_the_openapi_documents_reply_and_gif(client):
    props = upstream.app.openapi()["components"]["schemas"]["SendMessage"]["properties"]
    assert {"replyToMessageId", "giphyId"} <= props.keys()
    assert all(props[k].get("description") for k in ("replyToMessageId", "giphyId"))
