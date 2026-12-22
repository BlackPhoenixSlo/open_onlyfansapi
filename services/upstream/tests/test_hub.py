import asyncio
import gc
import json
import weakref

from pump import CLOSE_TRY_AGAIN_LATER, Hub


class FakeSocket:
    """An accepted socket whose client never reads (`stall`) or reads everything."""

    def __init__(self, stall=False):
        self.sent = []
        self.closed = None
        self.stall = stall
        self.disconnect = asyncio.Event()

    async def send_text(self, text):
        if self.stall:
            await asyncio.Event().wait()  # a consumer that never reads again
        self.sent.append(json.loads(text))

    async def close(self, code):
        self.closed = code

    async def receive(self):
        await self.disconnect.wait()
        return {"type": "websocket.disconnect", "code": 1000}


async def _joined(hub, n):
    while hub.sockets < n:
        await asyncio.sleep(0)


def test_fan_out_and_disconnect():
    async def main():
        hub = Hub()
        a, b = FakeSocket(), FakeSocket()
        tasks = [asyncio.create_task(hub.serve(a)), asyncio.create_task(hub.serve(b))]
        await _joined(hub, 2)
        hub.publish({"type": "messages.received", "n": 1})
        await asyncio.sleep(0.01)
        assert a.sent == b.sent == [{"type": "messages.received", "n": 1}]
        a.disconnect.set()
        await asyncio.wait_for(tasks[0], 1)
        assert hub.sockets == 1
        b.disconnect.set()
        await asyncio.wait_for(tasks[1], 1)
        assert hub.sockets == 0

    asyncio.run(main())


def test_slow_consumer_is_closed_with_1013():
    async def main():
        hub = Hub(queue_size=10, send_timeout=0.05)
        slow, fast = FakeSocket(stall=True), FakeSocket()
        slow_task = asyncio.create_task(hub.serve(slow))
        fast_task = asyncio.create_task(hub.serve(fast))
        await _joined(hub, 2)
        hub.publish({"n": 0})
        await asyncio.sleep(0.01)  # slow is now stuck sending frame 0, and never reads again
        for n in range(1, 12):
            hub.publish({"n": n})
            await asyncio.sleep(0)
        assert hub.sockets == 1  # slow was dropped on overflow, fast kept up
        await asyncio.wait_for(slow_task, 1)  # closes although the send never completes
        assert slow.closed == CLOSE_TRY_AGAIN_LATER
        assert slow.sent == []
        await asyncio.sleep(0.01)
        assert [f["n"] for f in fast.sent] == list(range(12))
        fast.disconnect.set()
        await asyncio.wait_for(fast_task, 1)

    asyncio.run(main())


def test_stalled_send_is_closed_with_1013_without_overflow():
    async def main():
        hub = Hub(send_timeout=0.05)
        stuck = FakeSocket(stall=True)
        task = asyncio.create_task(hub.serve(stuck))
        await _joined(hub, 1)
        hub.publish({"n": 0})
        await asyncio.wait_for(task, 1)
        assert stuck.closed == CLOSE_TRY_AGAIN_LATER and hub.sockets == 0

    asyncio.run(main())


def test_loss_is_logged(caplog):
    async def main():
        hub = Hub(queue_size=1, send_timeout=0.05)
        hub.publish({"type": "messages.received"})  # nobody connected
        hub.publish({"type": "messages.received"})  # rate-limited: no second warning
        slow = FakeSocket(stall=True)
        task = asyncio.create_task(hub.serve(slow))
        await _joined(hub, 1)
        hub.publish({"n": 0})
        await asyncio.sleep(0.01)
        hub.publish({"n": 1})
        hub.publish({"n": 2})  # overflow
        await asyncio.wait_for(task, 1)

    with caplog.at_level("WARNING", logger="upstream.pump"):
        asyncio.run(main())
    msgs = [r.getMessage() for r in caplog.records]
    assert sum("no /ws consumer" in m for m in msgs) == 1
    assert any("overflowed: dropped 2 frame(s)" in m for m in msgs)


def test_heartbeat():
    async def main():
        hub = Hub()
        sock = FakeSocket()
        task = asyncio.create_task(hub.serve(sock))
        await _joined(hub, 1)
        beat = asyncio.create_task(hub.heartbeat(interval=0.01))
        await asyncio.sleep(0.035)
        beat.cancel()
        sock.disconnect.set()
        await task
        assert len(sock.sent) >= 2
        assert all(set(f) == {"type", "ts"} and f["type"] == "heartbeat" for f in sock.sent)

    asyncio.run(main())


async def _served(hub, sock, **resume):
    task = asyncio.create_task(hub.serve(sock, **resume))
    await asyncio.sleep(0.01)
    return task


def _events(sock):
    return [f for f in sock.sent if f.get("type") != "heartbeat"]


def test_plain_socket_gets_unsequenced_frames():
    async def main():
        hub = Hub()
        plain = FakeSocket()
        task = await _served(hub, plain)
        hub.publish({"type": "messages.received", "n": 1})
        await asyncio.sleep(0.01)
        assert plain.sent == [{"type": "messages.received", "n": 1}]
        plain.disconnect.set()
        await task

    asyncio.run(main())


def test_sequenced_frames_carry_epoch_and_seq_heartbeats_do_not():
    async def main():
        hub = Hub()
        sock = FakeSocket()
        task = await _served(hub, sock, sequenced=True)
        hub.publish({"type": "a"})
        hub.publish({"type": "heartbeat", "ts": "t"})
        hub.publish({"type": "b"})
        await asyncio.sleep(0.01)
        assert sock.sent == [{"type": "cursor", "epoch": hub.epoch, "seq": 0},
                             {"type": "a", "seq": 1, "epoch": hub.epoch}, {"type": "heartbeat", "ts": "t"},
                             {"type": "b", "seq": 2, "epoch": hub.epoch}]
        sock.disconnect.set()
        await task

    asyncio.run(main())


def test_resume_replays_frames_missed_while_disconnected_then_goes_live():
    async def main():
        hub = Hub()
        first = FakeSocket()
        task = await _served(hub, first, sequenced=True)
        hub.publish({"n": 1})
        await asyncio.sleep(0.01)
        assert first.sent[0] == {"type": "cursor", "epoch": hub.epoch, "seq": 0}
        first.disconnect.set()
        await task
        hub.publish({"n": 2})  # nobody connected
        hub.publish({"n": 3})
        again = FakeSocket()
        task = await _served(hub, again, after=1, epoch=hub.epoch)
        hub.publish({"n": 4})
        await asyncio.sleep(0.01)
        assert [(f["n"], f["seq"]) for f in again.sent] == [(2, 2), (3, 3), (4, 4)]
        again.disconnect.set()
        await task

    asyncio.run(main())


def test_resume_at_the_head_replays_nothing_and_sends_no_gap():
    async def main():
        hub = Hub()
        hub.publish({"n": 1})
        sock = FakeSocket()
        task = await _served(hub, sock, after=1, epoch=hub.epoch)
        assert sock.sent == []
        sock.disconnect.set()
        await task

    asyncio.run(main())


def test_ring_overflow_sends_a_gap_before_what_is_left(caplog):
    async def main():
        hub = Hub(ring_size=3)
        for n in range(1, 6):
            hub.publish({"n": n})
        sock = FakeSocket()
        task = await _served(hub, sock, after=1, epoch=hub.epoch)
        assert sock.sent[0] == {"type": "gap", "reason": "overflow", "epoch": hub.epoch, "after": 1, "seq": 2}
        assert [f["seq"] for f in sock.sent[1:]] == [3, 4, 5]
        sock.disconnect.set()
        await task

    with caplog.at_level("WARNING", logger="upstream.pump"):
        asyncio.run(main())
    assert any("gap" in r.getMessage() for r in caplog.records)


def test_other_epoch_is_a_restart_gap_then_everything_since_start():
    async def main():
        hub = Hub()
        hub.publish({"n": 1})
        hub.publish({"n": 2})
        sock = FakeSocket()
        task = await _served(hub, sock, after=7, epoch="an-older-process")
        assert sock.sent[0] == {"type": "gap", "reason": "restart", "epoch": hub.epoch, "after": 7, "seq": 0}
        assert [f["n"] for f in sock.sent[1:]] == [1, 2]
        sock.disconnect.set()
        await task

    asyncio.run(main())


def test_restart_after_overflow_gaps_up_to_the_oldest_kept_frame():
    async def main():
        hub = Hub(ring_size=2)
        for n in range(1, 5):
            hub.publish({"n": n})
        sock = FakeSocket()
        task = await _served(hub, sock, after=9, epoch="old")
        assert sock.sent[0] == {"type": "gap", "reason": "restart", "epoch": hub.epoch, "after": 9, "seq": 2}
        assert [f["seq"] for f in sock.sent[1:]] == [3, 4]
        sock.disconnect.set()
        await task

    asyncio.run(main())


def test_cursor_ahead_of_this_epoch_is_a_gap_not_a_silent_skip():
    async def main():
        hub = Hub()
        hub.publish({"n": 1})
        sock = FakeSocket()
        task = await _served(hub, sock, after=5, epoch=hub.epoch)
        assert sock.sent == [{"type": "gap", "reason": "unknown_cursor", "epoch": hub.epoch, "after": 5, "seq": 0},
                             {"n": 1, "seq": 1, "epoch": hub.epoch}]
        sock.disconnect.set()
        await task

    asyncio.run(main())


def test_replay_and_live_frames_stay_in_order_without_loss():
    async def main():
        hub = Hub(queue_size=5, ring_size=100)
        for n in range(1, 21):
            hub.publish({"n": n})
        sock = FakeSocket()
        task = asyncio.create_task(hub.serve(sock, after=0, epoch=hub.epoch))
        await asyncio.sleep(0)
        for n in range(21, 25):
            hub.publish({"n": n})
            await asyncio.sleep(0)
        await asyncio.sleep(0.01)
        assert [f["seq"] for f in sock.sent] == list(range(1, 25))
        sock.disconnect.set()
        await task

    asyncio.run(main())


def test_ring_size_from_env_with_default(monkeypatch):
    monkeypatch.delenv("WS_REPLAY_FRAMES", raising=False)
    assert Hub().ring_size == 1000
    monkeypatch.setenv("WS_REPLAY_FRAMES", "25")
    assert Hub().ring_size == 25
    assert Hub(ring_size=4).ring_size == 4


def test_epochs_differ_per_hub():
    assert Hub().epoch != Hub().epoch


def test_fresh_sequenced_socket_gets_the_cursor_so_a_drop_before_any_event_still_resumes():
    async def main():
        hub = Hub()
        hub.publish({"n": 1})
        hub.publish({"n": 2})
        first = FakeSocket()
        task = await _served(hub, first, sequenced=True)
        assert first.sent == [{"type": "cursor", "epoch": hub.epoch, "seq": 2}]
        first.disconnect.set()
        await task
        hub.publish({"n": 3})  # while disconnected, before the gateway saw any event
        again = FakeSocket()
        task = await _served(hub, again, after=first.sent[0]["seq"], epoch=first.sent[0]["epoch"])
        assert again.sent == [{"n": 3, "seq": 3, "epoch": hub.epoch}]
        again.disconnect.set()
        await task

    asyncio.run(main())


def test_ring_byte_cap_evicts_oldest_and_resume_reports_overflow():
    async def main():
        big = "x" * 400
        hub = Hub(ring_size=100, ring_bytes=1000)
        for n in range(1, 6):
            hub.publish({"n": n, "pad": big})
        assert [s for s, *_ in hub._ring] == [4, 5]
        sock = FakeSocket()
        task = await _served(hub, sock, after=1, epoch=hub.epoch)
        assert sock.sent[0] == {"type": "gap", "reason": "overflow", "epoch": hub.epoch, "after": 1, "seq": 3}
        assert [f["seq"] for f in sock.sent[1:]] == [4, 5]
        sock.disconnect.set()
        await task

    asyncio.run(main())


def test_oversized_frame_leaves_a_gap():
    hub = Hub(ring_bytes=10)
    hub.publish({"n": 1, "pad": "y" * 100})
    assert not hub._ring
    assert hub._backlog(0, hub.epoch) == [
        {"type": "gap", "reason": "overflow", "epoch": hub.epoch, "after": 0, "seq": 1}
    ]


def test_negative_replay_limit_disables_retention(monkeypatch):
    monkeypatch.setenv("WS_REPLAY_FRAMES", "-5")
    for hub in (Hub(), Hub(ring_size=-1)):
        hub.publish({"n": 1})
        assert not hub._ring
        assert hub._backlog(0, hub.epoch)[0]["reason"] == "overflow"


def test_unsequenced_socket_gets_no_cursor_frame():
    async def main():
        hub = Hub()
        sock = FakeSocket()
        task = await _served(hub, sock)
        assert sock.sent == []
        sock.disconnect.set()
        await task

    asyncio.run(main())


def test_replayed_backlog_is_released_once_sent():
    class Payload(dict):
        pass

    async def main():
        hub = Hub(ring_size=1)
        payload = Payload(text="x" * 1000)
        ref = weakref.ref(payload)
        hub.publish({"type": "a", "payload": payload})
        del payload
        sock = FakeSocket()
        task = await _served(hub, sock, after=0, epoch=hub.epoch)
        assert sock.sent[0]["payload"] == {"text": "x" * 1000}
        hub.publish({"type": "b"})  # evicts the replayed frame from the ring
        await asyncio.sleep(0.01)
        gc.collect()
        assert ref() is None  # the socket is still open: nothing it already sent stays pinned
        sock.disconnect.set()
        await task

    asyncio.run(main())
