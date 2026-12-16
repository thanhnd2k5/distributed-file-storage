"""The console does not flash a busy machine as off: one missed status poll keeps its last answer."""

from fleetcast.dashboard.server import keep_recent


def test_a_missed_poll_keeps_the_last_answer_for_a_few_seconds():
    heard: dict[str, float] = {}
    shown = keep_recent({"A1": "ok-1", "A2": "ok-2"}, {}, heard, now=10.0, grace=4.0)
    assert shown == {"A1": "ok-1", "A2": "ok-2"}
    # A2 is busy sending chunks and misses the next polls: still shown with its last answer
    shown = keep_recent({"A1": "ok-1b", "A2": None}, shown, heard, now=11.0, grace=4.0)
    assert shown == {"A1": "ok-1b", "A2": "ok-2"}
    shown = keep_recent({"A1": "ok-1c", "A2": None}, shown, heard, now=13.9, grace=4.0)
    assert shown["A2"] == "ok-2"
    # past the grace it is off
    shown = keep_recent({"A1": "ok-1d", "A2": None}, shown, heard, now=14.1, grace=4.0)
    assert shown == {"A1": "ok-1d", "A2": None}


def test_a_machine_never_heard_is_off_at_once():
    assert keep_recent({"B1": None}, {}, {}, now=5.0) == {"B1": None}
