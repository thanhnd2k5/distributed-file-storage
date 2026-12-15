"""Dashboard: page, state frame, WebSocket, a full scene, controls and a bug scene (sim
mode), plus live mode against a spec where nothing is running."""

import json
import time

from fastapi.testclient import TestClient

from fleetcast.config import demo_spec
from fleetcast.dashboard.server import create_app


def wait_scene(client: TestClient, timeout: float) -> dict:
    deadline = time.time() + timeout
    while time.time() < deadline:
        frame = client.get("/api/state").json()
        if frame["scene"]["status"] not in ("running", "idle"):
            return frame
        time.sleep(0.25)
    raise AssertionError(f"scene still running after {timeout}s: {frame['scene']}")


def wait_frame(client: TestClient, predicate, timeout: float, what: str) -> dict:
    deadline = time.time() + timeout
    frame = client.get("/api/state").json()
    while time.time() < deadline:
        if predicate(frame):
            return frame
        time.sleep(0.2)
        frame = client.get("/api/state").json()
    raise AssertionError(f"timed out waiting for {what}")


def test_sim_page_state_ws_scene_1_and_controls():
    with TestClient(create_app("sim")) as client:
        page = client.get("/")
        assert page.status_code == 200 and "text/html" in page.headers["content-type"]
        assert "FleetCast" in page.text

        frame = client.get("/api/state").json()
        assert frame["mode"] == "sim"
        assert len(frame["origins"]) == 3 and len(frame["peers"]) == 12
        assert {p["group"] for p in frame["peers"]} == {"A", "B", "C"}
        assert set(frame["scenes"]) == {str(n) for n in range(1, 8)}
        assert frame["bug_default"] in frame["bug_names"]
        assert frame["scale"]["machines"] == 12 and frame["validator"]["kinds"] == ["rules", "sim"]
        assert not any("term" in p for p in frame["peers"])  # rooms have Raft indexes, not terms

        with client.websocket_connect("/ws") as ws:
            pushed = json.loads(ws.receive_text())
            assert pushed["mode"] == "sim" and "invariants" in pushed

        started = client.post("/api/scene/1")
        assert started.status_code == 200, started.text
        assert client.post("/api/scene/2").status_code == 409  # one scene at a time
        frame = wait_scene(client, 90)
        assert frame["scene"]["status"] == "done", (frame["scene"].get("error"), frame["scene"])
        assert all(p["active"] == 1 for p in frame["peers"])
        raft = frame["raft"]
        assert raft["current"] == 1 and raft["current_index"] > 0
        assert [(v["version"], v["state"]) for v in raft["versions"]] == [(1, "current")]
        # every room leader comes from a Raft members entry; machines follow that index
        rooms = {r["room"]: r for r in raft["rooms"]}
        assert set(rooms) == {"A", "B", "C"} and all(r["leader"] and r["index"] for r in rooms.values())
        for p in frame["peers"]:
            assert p["leader"] == rooms[p["group"]]["leader"]
            assert p["assign_index"] == rooms[p["group"]]["index"]
        copies = {c["version"]: c["copies"] for c in frame["bandwidth"]["copies"]}
        assert 2.5 <= copies[1] <= 4.5  # about one copy per room
        assert frame["bandwidth"]["cross_room_mb"] == 0  # rooms never send chunks to each other
        assert frame["scene"]["result"]["cross_room_copies"] == 0

        replies = client.post("/api/ask", json={"question": "What is 12 times 12?"}).json()["replies"]
        assert [r["room"] for r in replies] == ["A", "B", "C"]
        assert all(r.get("version") == 1 and "144" in r["answer"] for r in replies), replies
        assert all(r["raft_index"] >= raft["current_index"] for r in replies)

        assert client.post("/api/action/check", json={}).status_code == 200
        states = {i["id"]: i["state"] for i in client.get("/api/state").json()["invariants"]["items"]}
        assert "fail" not in states.values(), states
        assert states["I4"] == "pass" and states["I6"] == "pass"

        # judge switch and the judge's network fault
        assert client.post("/api/action/judge", json={"kind": "claude"}).status_code == 400
        switched = client.post("/api/action/judge", json={"kind": "rules"})
        assert switched.status_code == 200 and switched.json()["judge"] == "rules"
        assert client.get("/api/state").json()["validator"]["judge_kind"] == "rules"
        assert client.post("/api/action/block_judge", json={"blocked": True}).status_code == 200
        assert client.get("/api/state").json()["validator"]["blocked"] is True
        assert client.post("/api/action/block_judge", json={"blocked": False}).status_code == 200

        # split a room with the in-code block table, then heal
        split = client.post("/api/action/split", json={"room": "B"}).json()
        assert split["side"] == ["B1", "B2"] and split["others"] == ["B3", "B4"]
        cut = {p["id"] for p in client.get("/api/state").json()["peers"] if p["cut"]}
        assert cut == {"B1", "B2", "B3", "B4"}
        assert client.post("/api/action/heal", json={}).status_code == 200
        assert not any(p["cut"] for p in client.get("/api/state").json()["peers"])

        # a stuck machine is shown, and released
        assert client.post("/api/action/stall", json={"node": "C1", "on": True}).status_code == 200
        assert {p["id"] for p in client.get("/api/state").json()["peers"] if p["stalled"]} == {"C1"}
        assert client.post("/api/action/stall", json={"node": "C1", "on": False}).status_code == 200

        assert client.post("/api/action/kill", json={"node": "C1"}).status_code == 200
        assert client.post("/api/action/kill", json={"node": "C1"}).status_code == 409
        assert client.post("/api/action/restart", json={"node": "C1"}).status_code == 200
        assert client.post("/api/action/nope", json={}).status_code == 404

        # operator rollback has nothing to go back to yet (only v1 was ever current)
        assert client.post("/api/action/rollback", json={}).status_code == 409


def test_sim_bug_scene_turns_the_matching_light_red():
    with TestClient(create_app("sim")) as client:
        assert client.post("/api/scene/6", json={"bug": "bogus"}).status_code == 400
        assert client.post("/api/scene/6", json={"bug": "no_term_check"}).status_code == 200
        frame = wait_scene(client, 90)
        scene = frame["scene"]
        assert scene["status"] == "done", (scene.get("error"), scene)
        assert scene["result"]["caught"] and scene["result"]["invariant"] == "I6"
        states = {i["id"]: i["state"] for i in frame["invariants"]["items"]}
        assert states["I6"] == "fail", states
        assert frame["bugs"] == ["no_term_check"]
        assert client.post("/api/reset", json={}).status_code == 200
        frame = client.get("/api/state").json()
        assert frame["bugs"] == [] and frame["raft"]["versions"] == []


def test_live_mode_without_a_cluster(tmp_path):
    spec = demo_spec(host_style="local", base_port=41000)
    spec_path = tmp_path / "cluster.json"
    spec.save(spec_path)
    logs = tmp_path / "logs"
    logs.mkdir()
    (logs / "A1.jsonl").write_text(
        json.dumps({"ts": time.time() * 1000, "node": "A1", "seq": 1, "ev": "node_start",
                    "group": "A"}) + "\n", encoding="utf-8")
    with TestClient(create_app("live", spec_path=str(spec_path), logs=str(logs))) as client:
        frame = wait_frame(client, lambda f: f["events"], 10, "the tailed log line")
        assert frame["mode"] == "live"
        assert not any(o["alive"] for o in frame["origins"])
        assert frame["events"][0]["ev"] == "node_start"
        assert frame["bandwidth"]["cross_room_mb"] is None  # only measurable in the simulator
        assert frame["validator"]["kinds"] == ["rules", "claude"]
        assert client.post("/api/action/kill", json={"node": "A1"}).status_code == 400
        assert client.post("/api/action/rollback", json={}).status_code == 400
        assert client.post("/api/action/judge", json={"kind": "sim"}).status_code == 400
        assert client.post("/api/action/split", json={"room": "A"}).status_code == 502  # nobody answers
        assert client.post("/api/scene/1").status_code == 400
