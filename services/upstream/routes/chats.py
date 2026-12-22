"""Chats, chat messages, mass messaging, the queue and Giphy (plan-v5 Phase 2, `chats.py`). Paths and
parameter names are the reference product's; each handler maps them to OF's wire names."""
from __future__ import annotations

import logging
from collections.abc import Callable
from datetime import UTC, datetime
from typing import Annotated, Any, Literal, Self

from anyio import from_thread
from fastapi import APIRouter, Query, Request, Response
from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StrictBool,
    model_validator,
)

import client_pool
import events
import idempotency
from deps import ApiError, Client
from of_client import API_BASE, OFClient, _wrap_text_as_p
from routes.shape import next_page, page_items

router = APIRouter(prefix="/of", tags=["of-api"])
log = logging.getLogger("upstream.routes.chats")


# ─── chats ─────────────────────────────────────────────────────────

@router.get("/chats", operation_id="chats.list")
def chats_list(
    request: Request, response: Response, client: Client,
    limit: Annotated[int, Query(ge=1, le=50)] = 10,
    offset: Annotated[int, Query(ge=0)] = 0,
    order: Literal["recent", "old"] = "recent",
    skip_users: Literal["all", "none"] = "all",
    filter: str = "",  # "" = every chat
    query: str = "",
) -> Any:
    page = client.list_chats(limit=limit, offset=offset, order=order, filter=filter or None,
                             query=query or None, skip_users=None if skip_users == "none" else "all")
    next_page(request, response, page, limit,
              {"order": order, "skip_users": skip_users, "filter": filter, "query": query}, offset=offset + limit)
    return page


@router.post("/chats/mark-as-read", operation_id="chats.markAllRead")
def chats_mark_all_read(client: Client) -> Any:
    return client.mark_all_chats_read()


@router.post("/chats/{chat_id}/hide", operation_id="chats.hide")
def chats_hide(client: Client, chat_id: int) -> Any:
    return client.hide_chat(chat_id)


@router.post("/chats/{chat_id}/mark-as-read", operation_id="chats.markRead")
def chats_mark_read(client: Client, chat_id: int) -> Any:
    return client.mark_chat_read(chat_id)


@router.post("/chats/{chat_id}/mark-as-unread", operation_id="chats.markUnread")
def chats_mark_unread(client: Client, chat_id: int) -> Any:
    return client.mark_chat_unread(chat_id)


@router.get("/chats/{chat_id}/media", operation_id="chats.media")
def chats_media(
    request: Request, response: Response, client: Client, chat_id: int,
    limit: Annotated[int, Query(ge=1, le=100)] = 20,
    offset: Annotated[int, Query(ge=0)] = 0,
    skip_users: Literal["all", "none"] = "all",
) -> Any:
    page = client.chat_media(chat_id, limit=limit, offset=offset,
                             skip_users=None if skip_users == "none" else "all")
    next_page(request, response, page, limit, {"skip_users": skip_users}, offset=offset + limit)
    return page


@router.post("/chats/{chat_id}/mute", operation_id="chats.mute")
def chats_mute(client: Client, chat_id: int) -> Any:
    return client.mute_chat(chat_id)


@router.delete("/chats/{chat_id}/unmute", operation_id="chats.unmute")
def chats_unmute(client: Client, chat_id: int) -> Any:
    return client.unmute_chat(chat_id)


# ─── chat messages ─────────────────────────────────────────────────

@router.get("/chats/{chat_id}/messages", operation_id="chats.messages.list")
def chats_messages_list(
    request: Request, response: Response, client: Client, chat_id: int,
    limit: Annotated[int, Query(ge=1, le=100)] = 10,
    order: Literal["desc", "asc"] = "desc",
    first_id: Annotated[int, Query(ge=0)] = 0,  # messages older than this id (OF's `id`); 0 = newest
    offset: Annotated[int, Query(ge=0)] = 0,  # order=asc: messages to skip from the first one
) -> Any:
    page = client.get_messages(chat_id, limit=limit, order=order, before_id=first_id or None,
                               offset=offset or None)
    items = page_items(page)
    if order == "asc":
        next_page(request, response, page, limit, {"order": order, "first_id": first_id or None},
                  offset=offset + limit)
    elif items and isinstance(items[-1], dict) and isinstance(items[-1].get("id"), int):
        # OF returns fewer messages than `limit` asks for: an id cursor pages on any non-empty page.
        next_page(request, response, page, limit, {"order": order}, full=False, first_id=items[-1]["id"])
    return page


class UploadClaim(BaseModel):
    model_config = ConfigDict(extra="forbid")
    processId: str | int
    host: str
    name: str
    extra: Any = None
    thumbId: int | str | None = None


class SendMessage(BaseModel):
    text: str = Field(description="Empty with `giphyId` sends the GIF alone.")
    price: float = 0
    mediaFiles: list[int | UploadClaim] = []
    previews: list[int] = []
    lockedText: bool = False
    replyToMessageId: Annotated[int, Field(strict=True, gt=0)] | None = Field(
        default=None, description="Quote-reply to this message of the chat (OF's `replyToMessageId`).")
    giphyId: Annotated[str, Field(strict=True, min_length=1)] | None = Field(
        default=None, description="A GIF from `giphy.search` or `giphy.trending`, sent beside the text.")


OPTIONAL_SEND_FIELDS = ("replyToMessageId", "giphyId")


@router.post("/chats/{chat_id}/messages", operation_id="chats.messages.send")
def chats_messages_send(request: Request, epoch: idempotency.Epoch, client: Client, chat_id: int,
                        body: SendMessage) -> Any:
    p = send_payload(body)
    sent: list[Any] = []

    def send() -> Any:
        sent.append(result := client.send_message(
            chat_id, p["text"], price=p["price"], media_files=p["mediaFiles"], previews=p["previews"],
            locked_text=p["lockedText"], reply_to_message_id=p.get("replyToMessageId"), giphy_id=p.get("giphyId")))
        return result

    answer = idempotency.guarded(request, epoch, p, send, SentInChat(client, chat_id, p))
    if sent:
        _publish_sent(request, client, chat_id, sent[0])
    return answer


def _publish_sent(request: Request, client: OFClient, chat_id: int, msg: Any) -> None:
    """Best effort, on the event loop (the hub's queues are not thread-safe): the send already succeeded, so a failed
    publish only leaves the event to the sent poller."""
    try:
        if (ev := events.sent_by_route(int(client.user_id), chat_id, msg, datetime.now(UTC))) is not None:
            from_thread.run_sync(request.app.state.supervisor.hub.publish, ev)
    except Exception:
        log.exception("messages.sent publish failed chat=%s", chat_id)


class SentInChat:
    """Reads the chat for the account's own message that a send of `payload` would have made."""
    PAGES = 5

    def __init__(self, client: OFClient, chat_id: int, payload: dict[str, Any]) -> None:
        self.client, self.chat_id, self.payload = client, chat_id, payload
        self.signature = None
        self.partial_signatures: tuple[str, ...] = ()
        if not payload["mediaFiles"]:
            base = {"text": _wrap_text_as_p(payload["text"]), "price": float(payload["price"]) or 0.0,
                    "lockedText": payload["lockedText"]}
            variants = [base]
            for field in OPTIONAL_SEND_FIELDS:
                if field in payload:
                    variants += [{**v, field: payload[field]} for v in variants]
            signatures = [idempotency.fingerprint("", str(chat_id), v) for v in variants]
            self.signature = signatures[-1]
            self.partial_signatures = tuple(signatures[:-1])

    def _page(self, **kw: Any) -> tuple[list[dict[str, Any]], bool | None]:
        page = self.client.get_messages(self.chat_id, order="desc", **kw)
        items = page_items(page)
        if items is None:
            return [], None
        valid = [m for m in items if isinstance(m, dict) and type(m.get("id")) is int]
        more = page.get("hasMore")
        return valid, more if len(valid) == len(items) and type(more) is bool else None

    def current(self) -> bool:
        return client_pool.current(self.client)

    def watermark(self) -> int:
        items, more = self._page(limit=10)
        if more is None or (not items and more):
            raise ApiError(502, "invalid_chat_response", "OnlyFans sent an unexpected chat page; nothing was sent")
        return max((m["id"] for m in items), default=0)

    def scan(self, after: int, found: list[dict[str, Any]], more: Callable[[], bool]) -> bool:
        before = None
        for _ in range(self.PAGES):
            if not more():
                return False
            items, has_more = self._page(limit=50, before_id=before)
            found.extend(m for m in items if m["id"] > after and self._is_ours(m))
            if has_more is None:
                return False
            if not has_more or (items and min(m["id"] for m in items) <= after):
                return True
            if not items:
                return False
            before = min(m["id"] for m in items)
        return False

    def _is_ours(self, m: dict[str, Any]) -> bool:
        """Only a text send, maybe a reply or with a GIF, is matched: a chat page shows no proof that its media ids are
        the ones sent. A reply shows as `replyToMessage` holding the quoted message."""
        p, sender, price, quoted = self.payload, m.get("fromUser"), m.get("price"), m.get("replyToMessage")
        reply_id = quoted.get("id") if isinstance(quoted, dict) else None
        return (not p["mediaFiles"] and not p["previews"]
                and (m.get("giphyId") == p["giphyId"] if "giphyId" in p else m.get("giphyId") in (None, ""))
                and (type(reply_id) is int and reply_id == p["replyToMessageId"] if "replyToMessageId" in p
                     else quoted is None)
                and isinstance(sender, dict) and str(sender.get("id")) == str(self.client.user_id)
                and m.get("isFromQueue") is False and m.get("text") == _wrap_text_as_p(p["text"])
                and type(price) in (int, float) and float(price) == float(p["price"])
                and m.get("lockedText") is p["lockedText"]
                and not m.get("previews")
                and m.get("mediaCount") == 0 and type(m.get("mediaCount")) is int and m.get("media") == [])


def send_payload(body: SendMessage) -> dict[str, Any]:
    """Unset optional fields stay out, so a send without them keeps the fingerprint of earlier releases."""
    p = {**body.model_dump(mode="json"),
         "mediaFiles": body.model_dump(mode="json", exclude_unset=True).get("mediaFiles", [])}
    return {k: v for k, v in p.items() if v is not None or k not in OPTIONAL_SEND_FIELDS}


@router.get("/chats/{chat_id}/messages/pinned", operation_id="chats.messages.pinned")
def chats_messages_pinned(client: Client, chat_id: int, limit: Annotated[int, Query(ge=1, le=50)] = 50) -> Any:
    return client.get_pinned_messages(chat_id, limit=limit)  # the rows: OF's hasMore lies on this filter


@router.get("/chats/{chat_id}/messages/search", operation_id="chats.messages.search")
def chats_messages_search(client: Client, chat_id: int, query: Annotated[str, Query(min_length=1)]) -> Any:
    return client.search_chat(chat_id, query)  # matching message ids, newest first


@router.get("/chats/{chat_id}/messages/{message_id}", operation_id="chats.messages.get")
def chats_messages_get(client: Client, chat_id: int, message_id: int) -> Any:
    # OF has no single-message GET: its `id` is an older-than bound, so the newest message below
    # `message_id + 1` is the message itself when it is in this chat.
    page = client.get_messages(chat_id, limit=1, order="desc", before_id=message_id + 1)
    items = page_items(page)
    if items is None:
        raise ApiError(502, "of_unexpected_response", "OF's message page had an unexpected shape")
    if items and isinstance(items[0], dict) and str(items[0].get("id")) == str(message_id):
        return items[0]
    raise ApiError(404, "not_found", "no such message in this chat")


@router.delete("/chats/{chat_id}/messages/{message_id}", operation_id="chats.messages.unsend")
def chats_messages_unsend(client: Client, chat_id: int, message_id: int) -> Any:
    return client.unsend_message(message_id, with_user_id=chat_id)


@router.post("/chats/{chat_id}/messages/{message_id}/like", operation_id="chats.messages.like")
def chats_messages_like(client: Client, chat_id: int, message_id: int) -> Any:
    return client.like_message(message_id)


@router.post("/chats/{chat_id}/messages/{message_id}/pin", operation_id="chats.messages.pin")
def chats_messages_pin(client: Client, chat_id: int, message_id: int) -> Any:
    # OF's pin is a toggle: pinning a pinned message unpins it and still answers success. Read the
    # pinned list first and refuse rather than toggle blind when OF's answer is not the expected page.
    page = client.request_json("GET", f"{API_BASE}/chats/{chat_id}/messages", params={
        "limit": 50, "order": "desc", "skip_users": "all", "filter": "pinned"})
    pinned = page_items(page)
    if pinned is None:
        raise ApiError(502, "of_unexpected_response", "OF's pinned list had an unexpected shape")
    if any(isinstance(m, dict) and m.get("id") == message_id for m in pinned):
        return {"success": True}
    return client.pin_message(message_id, chat_id)


@router.delete("/chats/{chat_id}/messages/{message_id}/unlike", operation_id="chats.messages.unlike")
def chats_messages_unlike(client: Client, chat_id: int, message_id: int) -> Any:
    return client.unlike_message(message_id)


@router.delete("/chats/{chat_id}/messages/{message_id}/unpin", operation_id="chats.messages.unpin")
def chats_messages_unpin(client: Client, chat_id: int, message_id: int) -> Any:
    return client.unpin_message(message_id, chat_id)


# ─── mass messaging ────────────────────────────────────────────────

@router.get("/mass-messaging", operation_id="massMessaging.list")
def mass_messaging_list(
    request: Request, response: Response, client: Client,
    limit: Annotated[int, Query(ge=1, le=100)] = 10,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> Any:
    # Queue entries (yaml: id/isReady/isDone/total/pending), so OF's message queue; history is the overview.
    page = client.scheduled_messages(limit=limit, offset=offset)
    next_page(request, response, page, limit, {}, offset=offset + limit)
    return page


PositiveId = Annotated[int, Field(strict=True, gt=0)]
ListId = PositiveId | Annotated[str, Field(pattern=r"^\S+$")]
Price = Annotated[float, Field(strict=True, ge=0, allow_inf_nan=False)]
ScheduledDate = Annotated[str, Field(
    pattern=r"^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,6})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$",
    description="ISO 8601 with an offset, in the future.")]


class MassContent(BaseModel):
    model_config = ConfigDict(extra="forbid")

    text: str
    userIds: list[PositiveId] = []
    userLists: list[ListId] = []
    excludedLists: list[ListId] = []
    price: Price = 0.0
    mediaFiles: list[PositiveId | UploadClaim] = []
    previews: list[PositiveId] = []
    lockedText: StrictBool = False
    onlineOnly: StrictBool = Field(default=False, description="Only fans online when it sends.")

    @model_validator(mode="after")
    def check_audience(self) -> Self:
        if not (self.userIds or self.userLists):
            raise ValueError("Provide userIds or userLists")
        if self.excludedLists and self.userIds:
            raise ValueError("excludedLists requires a list-only audience without userIds")
        if any(str(x).lower() in ("fans", "following") for x in self.excludedLists):
            raise ValueError("excludedLists cannot hold the built-in fans or following list")
        return self

    def wire(self) -> dict:
        payload = self.model_dump(exclude={"sendNow", "onlineOnly"}, exclude_none=True)
        for field in ("userLists", "excludedLists"):
            if not payload[field]:
                del payload[field]
        if self.onlineOnly:
            payload["filters"] = {"online": 1}
        return payload


class MassMessage(MassContent):
    """Provide userIds, userLists or both. Set sendNow to true or supply a scheduledDate with timezone."""

    scheduledDate: str | None = Field(default=None, description="ISO 8601 with an offset. Omit for sendNow.")
    sendNow: StrictBool = False

    @model_validator(mode="after")
    def check_delivery(self) -> Self:
        if self.sendNow == (self.scheduledDate is not None):
            raise ValueError("Provide either scheduledDate or sendNow=true")
        if self.scheduledDate is not None and datetime.fromisoformat(self.scheduledDate).tzinfo is None:
            raise ValueError("scheduledDate requires a timezone offset")
        return self


class MassEdit(MassContent):
    """The whole scheduled message, saved in place. Every audience field is required: nothing is kept from the old one."""

    userIds: list[PositiveId]
    userLists: list[ListId]
    excludedLists: list[ListId]
    onlineOnly: StrictBool = Field(description="Must be false: an edit cannot set online-only targeting.")
    price: Price
    mediaFiles: list[PositiveId | UploadClaim]
    previews: list[PositiveId]
    lockedText: StrictBool
    scheduledDate: ScheduledDate
    replaceAudience: StrictBool = Field(description="Must be true: the edit replaces the old audience and its filters.")

    @model_validator(mode="after")
    def check_schedule(self) -> Self:
        # OF's own Edit sends `filters: {}` and its scheduled GET shows none, so old filters can't be read or kept;
        # online targeting on OF's PUT is unverified.
        if not self.replaceAudience:
            raise ValueError("replaceAudience must be true: an edit replaces the whole audience, filters included")
        if self.onlineOnly:
            raise ValueError("onlineOnly is not supported on an edit")
        if datetime.fromisoformat(self.scheduledDate) <= datetime.now(UTC):
            raise ValueError("scheduledDate must be in the future")
        return self

    def wire(self) -> dict:
        return self.model_dump(exclude={"onlineOnly", "replaceAudience"}, exclude_none=True) | {"isScheduled": 1}


@router.post("/mass-messaging", operation_id="massMessaging.create")
def mass_messaging_create(request: Request, epoch: idempotency.Epoch, client: Client, body: MassMessage) -> Any:
    payload = body.wire()
    return idempotency.guarded(request, epoch, payload, lambda: client.queue_message(payload))


@router.put("/mass-messaging/{mass_messaging}", operation_id="massMessaging.update.put")
@router.patch("/mass-messaging/{mass_messaging}", operation_id="massMessaging.update")
def mass_messaging_update(client: Client, mass_messaging: int, body: MassEdit) -> Any:
    return client.edit_queued_message(mass_messaging, body.wire())


@router.get("/mass-messaging/overview", operation_id="massMessaging.overview")
def mass_messaging_overview(
    client: Client,
    startDate: str,  # 'YYYY-MM-DD HH:MM:SS'
    endDate: str,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> Any:
    # yaml: takes startDate/endDate, returns {hasMore, items} with sentCount/viewedCount: OF's stats history.
    # No `x-next-page`: OF ignores `offset` on this call and always reports `hasMore` (plan-v6 §1.8.1).
    return client.mass_message_history(start_date=startDate, end_date=endDate, limit=limit, offset=offset)


@router.delete("/mass-messaging/{mass_messaging}", operation_id="massMessaging.delete")
def mass_messaging_delete(client: Client, mass_messaging: int) -> Any:
    return client.cancel_scheduled(mass_messaging)


# ─── queue ─────────────────────────────────────────────────────────

@router.get("/queue", operation_id="queue.list")
def queue_list(
    client: Client,
    publishDateStart: str,  # yyyy-mm-dd
    publishDateEnd: str,
    timezone: str,
    limit: Annotated[int, Query(ge=1, le=100)] = 20,
) -> Any:
    return client.schedules(publish_date=publishDateStart, publish_date_end=publishDateEnd,
                            time_zone=timezone, limit=limit)


@router.get("/queue/counts", operation_id="queue.counts")
def queue_counts(client: Client, publishDateStart: str, publishDateEnd: str, timezone: str) -> Any:
    return client.schedule_counters(publish_date=publishDateStart, publish_date_end=publishDateEnd,
                                    time_zone=timezone)


# ─── giphy ─────────────────────────────────────────────────────────

@router.get("/giphy/search", operation_id="giphy.search")
def giphy_search(
    client: Client,
    q: Annotated[str, Query(min_length=1)],
    limit: Annotated[int, Query(ge=1, le=50)] = 10,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> Any:
    return client.gif_search(q, limit=limit, offset=offset)


@router.get("/giphy/trending", operation_id="giphy.trending")
def giphy_trending(
    client: Client,
    limit: Annotated[int, Query(ge=1, le=50)] = 10,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> Any:
    return client.gif_trending(limit=limit, offset=offset)
