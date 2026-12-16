"""Per-chunk trace (GET /api/chunks/trace) and the recorded run of a release (GET /api/sim/run),
on the sim dashboard with relay between the room leaders."""

import time

from fastapi.testclient import TestClient

from fleetcast.dashboard.server import TRACE_HOPS, TRACE_VERSIONS, SimBackend, create_app
from fleetcast.origin_client import origin_order


def wait_current(client: TestClient, version: int, timeout: float = 90) -> dict:
    deadline = time.time() + timeout
    while time.time() < deadline:
        frame = client.get("/api/state").json()
        state = next((v["state"] for v in frame["raft"]["versions"] if v["version"] == version), "")
        if state in ("current", "dead"):
            assert state == "current", frame["releases"][0]
            return frame
        time.sleep(0.25)
    raise AssertionError(f"v{version} not current after {timeout}s")


def wait_trace(client: TestClient, version: int, index: int, timeout: float = 20) -> dict:
    """The chunk's trace once every machine holds it and nothing of it is still moving."""
    deadline = time.time() + timeout
    while True:
        trace = client.get("/api/chunks/trace", params={"version": version, "chunk": index}).json()
        settled = all(h["state"] == "done" for h in trace["hops"])
        if (len(trace["holders"]["have"]) == 12 and settled) or time.time() > deadline:
            return trace


def test_relay_release_trace_and_recorded_run(monkeypatch):
    monkeypatch.delenv("FLEETCAST_EVAL_PROFILE", raising=False)
    with TestClient(create_app("sim", relay=True)) as client:
        empty = client.get("/api/sim/run").json()
        assert (empty["version"], empty["runs"], empty["events"], empty["relay"]) == (0, [], [], True)
        assert client.get("/api/chunks/trace", params={"version": 1}).status_code == 404

        reply = client.post("/api/release/demo", json={"variant": "good"})
        assert reply.status_code == 200, reply.text
        frame = wait_current(client, 1)
        leaders = {r["room"]: r["leader"] for r in frame["raft"]["rooms"]}
        group = {p["id"]: p["group"] for p in frame["peers"]}
        origins = [o["id"] for o in frame["origins"]]

        listing = client.get("/api/chunks/trace", params={"version": 1}).json()
        chunks = listing["chunks"]
        assert listing["version"] == 1 and listing["machines"] == 12 and len(chunks) > 10
        for index, chunk in enumerate(chunks[:12]):
            trace = wait_trace(client, 1, index)
            assert trace["chunk"] == index and trace["hash"] == chunk["hash"] and trace["file"]
            assert trace["relay"] is True and trace["home_room"] in leaders
            home = leaders[trace["home_room"]]
            assert trace["home_origins"] == origin_order(chunk["hash"], origins)[:2]
            hops = trace["hops"]
            assert [h["step"] for h in hops] == list(range(1, len(hops) + 1))
            assert all(h["state"] == "done" for h in hops)
            # one copy from the origin, to the home room's leader, from the chunk's first home node
            from_origin = [h for h in hops if h["kind"] == "origin"]
            assert len(from_origin) == 1, hops
            assert from_origin[0]["dst"] == home and from_origin[0]["via_origin_home"]
            assert from_origin[0]["src"] == trace["home_origins"][0]
            # the relay: from the home leader to each other room's leader, once
            relayed = [h for h in hops if h["kind"] == "relay"]
            others = sorted(v for k, v in leaders.items() if k != trace["home_room"])
            assert sorted(h["dst"] for h in relayed) == others
            assert {h["src"] for h in relayed} <= set(leaders.values())
            # inside each room: the three other machines, from a machine of their own room
            inside = [h for h in hops if h["kind"] in ("peer", "push")]
            assert len(inside) == 9 and all(group[h["src"]] == group[h["dst"]] for h in inside)
            assert trace["counts"]["origin"] == 1 and trace["counts"]["relay"] == 2
            assert trace["counts"]["peer"] + trace["counts"]["push"] == 9
            assert trace["counts"]["upload"] == 2 and {h["dst"] for h in hops if h["kind"] == "upload"} \
                == set(trace["home_origins"])
            assert len(trace["holders"]["have"]) == 12 and trace["holders"]["missing"] == []
            assert all(h["t_land"] >= h.get("t_req", h["t_land"]) for h in hops)
            # in time order, and the plain reasons name the home leader and the relay
            assert [h["t_land"] for h in hops] == sorted(h["t_land"] for h in hops)
            why = trace["why"]
            assert any(f"{home} là trưởng phòng {trace['home_room']}" in w for w in why), why
            assert any("qua relay thay vì xuống kho gốc" in w for w in trace["why"])
        by_hash = client.get("/api/chunks/trace", params={"version": 1, "chunk": chunks[3]["hash"]}).json()
        assert by_hash["chunk"] == 3
        assert client.get("/api/chunks/trace", params={"version": 1, "chunk": "9999"}).status_code == 404
        assert client.get("/api/chunks/trace", params={"version": 7}).status_code == 404

        run = client.get("/api/sim/run").json()
        assert run["version"] == 1 and run["runs"][0]["version"] == 1 and run["relay"] is True
        events = run["events"]
        assert [e["i"] for e in events] == list(range(len(events)))
        assert [e["t_start"] for e in events] == sorted(e["t_start"] for e in events)
        hops = [e for e in events if e["type"] == "hop"]
        assert len(hops) == run["runs"][0]["hops"] and min(e["t_start"] for e in events) == 0
        assert all(0 <= e["t_req"] <= e["t_start"] <= e["t_end"] <= run["duration"] for e in hops)
        assert {e["kind"] for e in hops} >= {"upload", "origin", "relay"}
        assert all({"src", "dst", "chunk", "file", "bytes"} <= set(e) for e in hops)
        marks = [e for e in events if e["type"] == "mark"]
        kinds = {e["kind"] for e in marks}
        assert {"upload", "raft", "judge", "barrier"} <= kinds, marks
        texts = " | ".join(e["text"] for e in marks)
        assert "Gói v1 đã vào kho gốc" in texts and "Giám khảo: đạt" in texts
        assert "thành bản hiện hành" in texts and "Hàng rào: hỏi 12 máy" in texts
        assert client.get("/api/sim/run", params={"version": 1}).json()["events"] == events
        assert client.get("/api/sim/run", params={"version": 9}).status_code == 404


def test_hop_log_keeps_the_newest_versions_and_a_bounded_number_of_hops():
    backend = SimBackend()
    origins = backend.current_spec().origin_ids()
    for version in range(1, TRACE_VERSIONS + 3):
        digest = f"{version:08x}" + "0" * 56
        for k in range(TRACE_HOPS + 5):
            backend.note_hop({"ts": time.time() * 1000, "ms": 12}, f"A{k % 4 + 1}", "@origin", digest,
                             65536, version, None)
        hops = backend.hop_log[version][digest]
        assert len(hops) == TRACE_HOPS
        assert hops[-1]["src"] == origin_order(digest, origins)[0] and hops[-1]["via_origin_home"]
        assert hops[-1]["t_req"] <= hops[-1]["t_move"] <= hops[-1]["t_land"]
    assert backend.trace_versions() == list(range(TRACE_VERSIONS + 2, 2, -1))
    # milestones: the first of each kind per version, the Raft ones once (three origin nodes log them)
    for node in origins:
        backend.note_mark("raft_commit", node, {"cmd": "set_trial", "version": 6, "index": 9, "ts": 1})
    backend.note_mark("tpc_phase1", "origin-1", {"txid": "tx1", "version": 6, "participants": ["A1", "B1"]})
    backend.note_mark("tpc_votes", "origin-1", {"txid": "tx1", "yes": ["A1", "B1"], "reason": ""})
    decided = {"txid": "tx1", "decision": "commit", "version": 6}
    backend.note_mark("raft_commit", "origin-2", {"cmd": "tpc_decide", "index": 11, "result": decided})
    assert [m["text"] for m in backend.run_marks[6]] == [
        "Ghi Raft #9: đưa v6 vào phòng thử", "Hàng rào: hỏi 2 máy đã đủ khối chưa",
        "Hàng rào: 2/2 máy sẵn sàng", "Ghi Raft #11: chốt, v6 thành bản hiện hành"]


def test_a_run_leaves_out_hops_of_an_unchanged_chunk_from_an_earlier_release():
    """A file the new version shares with an earlier one has the same hash: its hops from that earlier release
    are logged under the hash but are not part of this run (they would start the run minutes early)."""
    backend = SimBackend()
    now_ms = time.time() * 1000
    digest = "ab" * 32
    backend.note_hop({"ts": now_ms - 500_000, "ms": 3}, "origin-1", "publisher", digest, 65536, 3, None)
    backend.note_hop({"ts": now_ms - 499_000, "ms": 3}, "A1", "@origin", digest, 65536, 3, None)
    backend.note_hop({"ts": now_ms - 5_000, "ms": 3}, "origin-2", "publisher", digest, 65536, 3, None)
    backend.note_mark("publish", "origin-1", {"version": 3, "chunks": 1, "ts": now_ms - 4_000})
    backend.note_hop({"ts": now_ms - 1_000, "ms": 3}, "B1", "@origin", digest, 65536, 3, None)
    run = backend.sim_run(3)
    hops = [e for e in run["events"] if e["type"] == "hop"]
    assert [(e["kind"], e["dst"]) for e in hops] == [("upload", "origin-2"), ("origin", "B1")]
    assert run["duration"] < 10
