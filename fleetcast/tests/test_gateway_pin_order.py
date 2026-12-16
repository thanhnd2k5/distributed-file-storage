"""I1 (c): a gateway's pins never go back, compared in the order they were taken.

A gateway pins its Raft index when a question arrives and logs `user_reply` when a machine
answers. With a busy model one answer can take a minute, so a question pinned earlier may be
logged after a later one with a newer pin: not a step back. Seen live on 16/12/2026: a 56 s
answer pinned at 354 logged after one pinned at 355, and the console showed I1 red.
"""

from fleetcast.checker import check


def reply(seq, raft_index, *, ts, arrived, pinned_at=None, session="s"):
    event = {
        "ts": ts, "node": "gw-2", "seq": seq, "ev": "user_reply", "request_id": f"r{seq}",
        "version": 26, "served_by": "B2", "group": "", "raft_index": raft_index,
        "session": session, "min_index": 0, "arrived": arrived,
    }
    if pinned_at is not None:
        event["pinned_at"] = pinned_at
    return event


def gateway_pins(report):
    return [f.message for f in report.findings if f.invariant == "I1" and "pinned" in f.message]


def test_a_slow_answer_logged_after_a_newer_pin_is_not_a_step_back():
    events = [
        # the second question arrives later and pins 355, but is answered first
        reply(1, 355, ts=1_000_020.0, arrived=1_000_010.0, pinned_at=1_000_010.5, session="a"),
        # the first question pinned 354 when it arrived and is answered 56 s later
        reply(2, 354, ts=1_000_060.0, arrived=1_000_004.0, pinned_at=1_000_004.5, session="b"),
    ]
    assert gateway_pins(check(events)) == []


def test_logs_without_pinned_at_are_ordered_by_arrival():
    events = [
        reply(1, 355, ts=1_000_020.0, arrived=1_000_010.0, session="a"),
        reply(2, 354, ts=1_000_060.0, arrived=1_000_004.0, session="b"),
    ]
    assert gateway_pins(check(events)) == []


def test_a_pin_taken_later_with_an_older_index_is_still_caught():
    events = [
        reply(1, 355, ts=1_000_020.0, arrived=1_000_010.0, pinned_at=1_000_010.5, session="a"),
        reply(2, 354, ts=1_000_030.0, arrived=1_000_025.0, pinned_at=1_000_025.5, session="b"),
    ]
    assert gateway_pins(check(events)) == ["gateway gw-2 pinned index 354 after 355"]
