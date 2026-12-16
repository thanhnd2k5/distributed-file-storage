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


def test_sim_page_state_ws_scene_1_and_controls(monkeypatch):
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)  # no key: the paid judge is not offered
    monkeypatch.delenv("ANTHROPIC_API_KEY_FILE", raising=False)
    with TestClient(create_app("sim")) as client:
        page = client.get("/")
        assert page.status_code == 200 and "text/html" in page.headers["content-type"]
        assert "FleetCast" in page.text

        frame = client.get("/api/state").json()
        assert frame["mode"] == "sim"
        assert len(frame["origins"]) == 3 and len(frame["peers"]) == 12
        assert {p["group"] for p in frame["peers"]} == {"A", "B", "C"}
        assert set(frame["scenes"]) == {str(n) for n in range(1, 10)}
        assert frame["upload_staging"] == {"staged": [], "kind": None, "last": None}
        assert frame["upload"] is None and frame["pace"]["limit_bps"] is None
        assert frame["pace"]["level"] == "off" and frame["transfers"] == []
        assert [(x["key"], x["limit_bps"], x["hop_s"]) for x in frame["pace"]["levels"]] == \
            [("off", None, 0), ("slow", 16384, 4), ("slower", 4096, 16)]  # 64 KiB sim chunks
        assert frame["hold"] == {"on": False, "waiting": None} and frame["validation"] is None
        assert frame["release_chunks"] is None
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
        # every narration step has a short headline next to its detail
        assert frame["scene"]["head"] and all(0 < len(e["head"]) <= 45 for e in frame["scene"]["log"])
        assert all(v["kind"] == "model" for v in frame["raft"]["versions"])
        flows = client.get("/api/state").json()["flows"]  # scene 1 moved chunks: the map animates them
        assert flows and {"seq", "t", "src", "dst", "bytes", "kind"} <= set(flows[0])
        assert {f["kind"] for f in flows} & {"origin", "push", "peer"}
        assert any(f["version"] == 1 for f in flows)  # colored by the version that spreads
        assert [f["seq"] for f in flows] == sorted(f["seq"] for f in flows)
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


def test_sim_scene_trace_pages_and_slow_pace():
    """Scene 1's trace (frame.trace + GET /api/trace?since=) and the "slow" pace."""
    app = create_app("sim")
    with TestClient(app) as client:
        assert client.post("/api/scene/1", json={"pace": "fast"}).status_code == 400
        assert client.get("/api/state").json()["trace"]["id"] == 0  # a refused run starts no trace
        rate = app.state.backend.peer_rate

        assert client.post("/api/scene/1", json={"pace": "normal"}).status_code == 200
        frame = wait_scene(client, 90)
        scene = frame["scene"]
        assert scene["status"] == "done" and scene["pace"] == "normal", (scene.get("error"), scene)
        head = frame["trace"]
        assert head["id"] == 1 and head["n"] == 1 and head["status"] == "done" and head["seq"] > 0

        page = client.get("/api/trace").json()
        records = page["records"]
        assert page["id"] == 1 and [r["seq"] for r in records] == list(range(1, page["seq"] + 1))
        assert [r["t"] for r in records] == sorted(r["t"] for r in records)
        # the narration steps, numbered, with the same text and headline as scene.log
        steps = [r for r in records if r["lane"] == "step"]
        assert [r["k"] for r in steps] == list(range(1, len(scene["log"]) + 1))
        said = [(e["text"], e.get("head", "")) for e in scene["log"]]
        assert [(r["text"], r.get("head", "")) for r in steps] == said
        # v1's Raft lifecycle, one record per log entry, in log order
        commits = [r for r in records if r["ev"] == "raft_commit"]
        lifecycle = [(r["cmd"], r["state"]) for r in commits if r.get("version") == 1]
        assert lifecycle == [("create_version", "uploaded"), ("set_trial", "trial"), ("approve", "approved"),
                             ("tpc_start", "committing"), ("tpc_decide", "current")]
        indexes = [r["index"] for r in commits]
        assert indexes == sorted(set(indexes))
        decide = next(r for r in commits if r["cmd"] == "tpc_decide")
        switches = [r for r in records if r["ev"] == "version_switch"]
        assert len(switches) == 12
        assert all(r["version"] == 1 and r["index"] == decide["index"] for r in switches)
        assert len({r["node"] for r in records if r["ev"] == "tpc_vote"}) == 12
        # spans: every machine got all of v1's chunks; the origin served about one copy per room
        chunks = [s for s in page["spans"] if s["kind"] == "chunks"]
        assert len(chunks) == 12 and all(s["version"] == 1 and s["done"] is not None for s in chunks)
        assert {s["lane"] for s in chunks} == {"room:A", "room:B", "room:C"}
        serve = next(s for s in page["spans"] if s["key"] == "@origin|1|serve")
        assert serve["count"] >= chunks[0]["count"]

        # paging: since=<seq> returns only the newer records; the last seq returns none
        half = records[len(records) // 2]["seq"]
        newer = client.get(f"/api/trace?since={half}").json()
        assert [r["seq"] for r in newer["records"]] == [r["seq"] for r in records if r["seq"] > half]
        assert client.get(f"/api/trace?since={page['seq']}").json()["records"] == []

        # "slow": the machines' links run 4x slower during the scene, then go back
        normal_seconds = page["ended"] - page["started"]
        assert client.post("/api/scene/1", json={"pace": "slow"}).status_code == 200
        assert app.state.backend.peer_rate == rate / 4
        frame = wait_scene(client, 180)
        assert frame["scene"]["status"] == "done" and frame["scene"]["pace"] == "slow", frame["scene"]
        assert frame["trace"]["id"] == 2 and frame["trace"]["pace"] == "slow"
        assert app.state.backend.peer_rate == rate and app.state.backend.pace == "normal"
        slow = client.get("/api/trace").json()
        slow_seconds = slow["ended"] - slow["started"]
        assert slow_seconds > 1.5 * normal_seconds, (slow_seconds, normal_seconds)


def test_live_mode_without_a_cluster(tmp_path, monkeypatch):
    monkeypatch.delenv("FLEETCAST_OPERATOR_KEY", raising=False)
    monkeypatch.delenv("FLEETCAST_OPERATOR_KEY_FILE", raising=False)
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
        # operator commands need the operator key (none here), and nothing would answer anyway
        assert client.post("/api/action/rollback", json={}).status_code == 503
        assert client.post("/api/release/demo", json={"variant": "good"}).status_code == 503
        assert frame["operator"]["ready"] is False and "FLEETCAST_OPERATOR_KEY_FILE" in \
            client.get("/api/state").json()["operator"]["error"]
        assert client.post("/api/action/isolate", json={"node": "A1"}).status_code == 502
        assert client.get("/api/state").json()["isolated"] == []
        assert client.post("/api/action/judge", json={"kind": "sim"}).status_code == 400
        assert client.post("/api/action/split", json={"room": "A"}).status_code == 502  # nobody answers
        assert client.post("/api/scene/1").status_code == 400


def test_sim_offers_the_claude_judge_only_with_a_key(monkeypatch, tmp_path):
    key = tmp_path / "anthropic_api_key"
    key.write_text("test-key-not-real\n", encoding="utf-8")
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    monkeypatch.setenv("ANTHROPIC_API_KEY_FILE", str(key))
    with TestClient(create_app("sim")) as client:
        assert client.get("/api/state").json()["validator"]["kinds"] == ["rules", "sim", "claude"]
        switched = client.post("/api/action/judge", json={"kind": "claude"})  # switching makes no call
        assert switched.status_code == 200 and switched.json()["judge"] == "claude"
        assert client.get("/api/state").json()["validator"]["judge_kind"] == "claude"
        assert client.post("/api/action/judge", json={"kind": "sim"}).status_code == 200


def test_sim_scenes_8_and_9_review_containers_and_pictures():
    """Default (sim) judge: in each scene v2 becomes current and v3 is revoked by the judge,
    with the checklist in the frame and every invariant green."""
    with TestClient(create_app("sim")) as client:
        for n, kind, bad_items in ((8, "container", {"build_steps", "exposure"}),
                                   (9, "images", {"SKU-105", "SKU-106"})):
            assert client.post(f"/api/scene/{n}").status_code == 200
            frame = wait_scene(client, 150)
            scene = frame["scene"]
            assert scene["status"] == "done", (scene.get("error"), scene)
            assert all(0 < len(e["head"]) <= 45 for e in scene["log"])
            assert scene["result"]["good"]["revoked"] is False and scene["result"]["bad"]["revoked"] is True
            versions = {v["version"]: v for v in frame["raft"]["versions"]}
            assert {v["kind"] for v in versions.values()} == {kind}
            assert (versions[2]["state"], versions[3]["state"]) == ("current", "dead")
            decided = frame["validator"]["decided"]
            assert decided["2"]["verdict"] == "pass" and decided["3"]["verdict"] == "fail"
            for check in decided["3"]["checks"]:
                assert set(check) == {"id", "title", "pass", "why", "by"}
                assert check["by"] in ("hard_checks", "judge")
            failed = {c["id"] for c in decided["3"]["checks"] if c["pass"] is False}
            assert bad_items <= failed, failed
            assert all(c["pass"] for c in decided["3"]["checks"] if c["by"] == "hard_checks")
            assert frame["validator"]["eval"]["3"]["kind"] == kind
            states = {i["id"]: i["state"] for i in frame["invariants"]["items"]}
            assert "fail" not in states.values(), states


def test_sim_upload_stages_files_and_publishes_them_for_review(monkeypatch):
    import io
    import tarfile

    from fleetcast.container import release_config
    from fleetcast.dashboard import uploads
    from fleetcast.png import pictogram

    def docker_save() -> bytes:
        config = json.dumps(release_config(1)).encode()
        layer = io.BytesIO()
        with tarfile.open(fileobj=layer, mode="w") as tar:
            info = tarfile.TarInfo("app/run.sh")
            info.size = 5
            tar.addfile(info, io.BytesIO(b"echo\n"))
        members = {"cfg.json": config, "l0/layer.tar": layer.getvalue(),
                   "manifest.json": json.dumps([{"Config": "cfg.json", "RepoTags": ["shop/api:1.0"],
                                                 "Layers": ["l0/layer.tar"]}]).encode()}
        out = io.BytesIO()
        with tarfile.open(fileobj=out, mode="w") as tar:
            for name, data in members.items():
                info = tarfile.TarInfo(name)
                info.size = len(data)
                tar.addfile(info, io.BytesIO(data))
        return out.getvalue()

    def decided(client, version):
        return wait_frame(client, lambda f: str(version) in f["validator"]["decided"]
                          and any(v["version"] == version and v["state"] in ("current", "dead")
                                  for v in f["raft"]["versions"]), 60, f"v{version} decided")

    monkeypatch.setattr(uploads, "FILE_LIMIT", 64 * 1024)
    monkeypatch.setattr(uploads, "TOTAL_LIMIT", 64 * 1024 + 256)
    with TestClient(create_app("sim")) as client:
        # bad input: names, empty files, sizes, missing notes / descriptions
        assert client.put("/api/upload/files/a%3Ab.txt", content=b"x").status_code == 400
        assert client.put("/api/upload/files/empty.txt", content=b"").status_code == 400
        big = client.put("/api/upload/files/big.bin", content=bytes(65 * 1024))
        assert big.status_code == 413 and "MB" in big.json()["detail"]
        assert client.post("/api/upload/publish", json={"notes": "x"}).status_code == 400  # nothing staged

        # 1) a text file -> files kind on a fresh fleet (nothing to compare with)
        staged = client.put("/api/upload/files/app.yaml", content=b"timeout: 30\nretries: 3\n").json()
        assert staged["kind"] == "files" and staged["staged"] == [{"name": "app.yaml", "size": 23,
                                                                   "kind": "files"}]
        assert client.get("/api/upload").json()["limits"]["file_bytes"] == 64 * 1024
        assert client.post("/api/upload/publish", json={}).status_code == 400  # notes are required
        published = client.post("/api/upload/publish", json={"notes": "cấu hình app.yaml: timeout 30"})
        assert published.status_code == 200, published.text
        assert published.json()["version"] == 1 and published.json()["kind"] == "files"
        frame = decided(client, 1)
        assert frame["upload_staging"]["staged"] == [] and frame["upload_staging"]["last"]["version"] == 1
        assert frame["validator"]["decided"]["1"]["kind"] == "files"
        assert frame["validator"]["decided"]["1"]["verdict"] == "pass"

        # 2) a docker save tarball -> container kind (the fleet ran files: no previous config)
        assert client.put("/api/upload/files/api.tar", content=docker_save()).json()["kind"] == "container"
        published = client.post("/api/upload/publish", json={"notes": "shop-api 1.0.0"}).json()
        assert published["kind"] == "container" and "không có bản cũ cùng loại" in published["note"]
        assert client.post("/api/upload/publish", json={"notes": "again"}).status_code in (400, 409)
        frame = decided(client, 2)
        checks = frame["validator"]["decided"]["2"]["checks"]
        assert {"digests", "user", "platform", "notes_match", "healthcheck"} <= {c["id"] for c in checks}
        assert [v["kind"] for v in frame["raft"]["versions"] if v["version"] == 2] == ["container"]
        wait_frame(client, lambda f: f["raft"]["current"] == 2, 30, "v2 current")

        # 3) pictures -> images kind; descriptions are required; a wrong one is caught
        client.put("/api/upload/files/nut-tim.png", content=pictogram("tròn", "tím", 2))
        client.put("/api/upload/files/khoi-cam.png", content=pictogram("vuông", "cam", 3))
        assert client.get("/api/upload").json()["kind"] == "images"
        missing = client.post("/api/upload/publish", json={"notes": "ảnh sản phẩm"})
        assert missing.status_code == 400 and "mô tả" in missing.json()["detail"]
        too_much = client.put("/api/upload/files/more.bin", content=bytes(64 * 1024))
        assert too_much.status_code == 413  # within the file cap, but 2 pictures + 64 KB > the upload cap
        published = client.post("/api/upload/publish", json={
            "notes": "ảnh sản phẩm",
            "descriptions": {"nut-tim.png": "2 hình tròn màu tím", "khoi-cam.png": "3 hình tròn màu cam"}})
        assert published.status_code == 200, published.text
        assert published.json()["kind"] == "images" and published.json()["warning"]
        frame = decided(client, 3)
        verdict = frame["validator"]["decided"]["3"]
        assert verdict["verdict"] == "fail"
        assert {c["id"] for c in verdict["checks"] if c["pass"] is False} == {"khoi-cam"}

        replies = client.post("/api/ask", json={"question": "hello"}).json()["replies"]
        assert all(r["answer"] == "container v2 đang chạy" for r in replies), replies
        assert client.post("/api/action/check", json={}).status_code == 200
        states = {i["id"]: i["state"] for i in client.get("/api/state").json()["invariants"]["items"]}
        assert "fail" not in states.values(), states
        assert client.delete("/api/upload").json()["staged"] == []


def test_sim_scene_2_story_tells_the_release_as_beats():
    """GET /api/story: scene 2 as numbered beats, in order, with real Raft indexes, every message
    between nodes of the fleet, and card states that fold to the scene's end state."""
    with TestClient(create_app("sim")) as client:
        assert client.post("/api/scene/2", json={"pace": "normal"}).status_code == 200
        frame = wait_scene(client, 120)
        scene = frame["scene"]
        assert scene["status"] == "done", (scene.get("error"), scene)
        story = client.get("/api/story").json()
        assert story["id"] == frame["trace"]["id"] and story["n"] == 2 and story["status"] == "done"

        topo = story["topology"]
        machines = {m["id"] for room in topo["rooms"] for m in room["machines"]}
        nodes = machines | set(topo["origins"]) | set(topo["gateways"]) | {
            topo["validator"], topo["publisher"], topo["judge"]}
        assert len(machines) == 12 and len(nodes) == 20 and set(story["initial"]) == nodes

        beats = story["beats"]
        assert [b["k"] for b in beats] == list(range(1, len(beats) + 1))
        assert [b["t0"] for b in beats] == sorted(b["t0"] for b in beats)
        for beat in beats:
            assert beat["title"], beat
            assert set(beat["changes"]) <= nodes and set(beat["focus"]) <= nodes
            for m in beat["messages"]:
                assert m["label"] and m["from"] in nodes and m["to"], m
                assert set(m["to"]) <= nodes and m["from"] not in m["to"], m

        def first(prefix: str) -> int:
            return next(i for i, b in enumerate(beats) if b["ph"].startswith(prefix))

        key = ["create:2", "trial:2", "eval:2", "judge:2", "verdict:2", "tpc:", "prepare:", "votes:",
               "decide:", "bcast:", "gw:2"]
        order = [first(prefix) for prefix in key]
        assert order == sorted(order), [beats[i]["ph"] for i in order]

        # the single commit point: the Raft index the scene reports, replicated with AppendEntries
        commit = scene["result"]["commit_index"]
        decide = beats[first("decide:")]
        assert f"#{commit}" in decide["title"] and "CHỐT" in decide["title"], decide["title"]
        appends = [m["label"] for m in decide["messages"] if m["mk"] == "append"]
        assert appends == [f"AppendEntries #{commit}"], appends
        prepare = beats[first("prepare:")]
        asked = next(m for m in prepare["messages"] if m["mk"] == "prepare")
        assert set(asked["to"]) == machines and asked["from"] in topo["origins"]
        verdict = beats[first("verdict:2")]
        signed = [m for m in verdict["messages"] if m["from"] == topo["validator"]]
        assert signed and signed[0]["to"][0] in topo["origins"], verdict["messages"]
        # the decision reaches the 12 machines and each one switches to v2 in that beat
        bcast = beats[first("bcast:")]
        sent = next(m for m in bcast["messages"] if m["mk"] == "commit-tx")
        assert sent["label"] == f"COMMIT #{commit}" and set(sent["to"]) == machines
        assert {n for n, patch in bcast["changes"].items() if patch.get("v") == 2} == machines

        # folding every beat's changes gives the end of the scene
        state = {n: dict(s) for n, s in story["initial"].items()}
        for beat in beats:
            for n, patch in beat["changes"].items():
                if patch.get("_reset"):
                    state[n] = {k: v for k, v in patch.items() if k != "_reset"}
                else:
                    state[n] = {**state[n], **patch}
        assert all(state[m]["v"] == 2 for m in machines)
        assert all(state[g]["v"] == 2 for g in topo["gateways"])
        assert all(state[o]["commit"] >= commit for o in topo["origins"])
        # every node's own timeline points at real beats
        for node, lines in story["index"].items():
            assert node in nodes and all(1 <= k <= len(beats) for k, _t, _text in lines)


def _release_state(frame: dict, version: int) -> str:
    return next((v["state"] for v in frame["raft"]["versions"] if v["version"] == version), "")


def wait_release(client: TestClient, version: int, states: tuple[str, ...], timeout: float = 60) -> dict:
    return wait_frame(client, lambda f: _release_state(f, version) in states, timeout,
                      f"v{version} in {states}")


def test_sim_operator_console_demo_releases_and_customer_chat(monkeypatch):
    """The operator console without files: one-click demo releases (good, price, bad), the
    customer chat through the gateways, the releases table and a trace per release."""
    monkeypatch.delenv("FLEETCAST_EVAL_PROFILE", raising=False)
    with TestClient(create_app("sim")) as client:
        assert client.post("/api/release/demo", json={"variant": "nope"}).status_code == 400
        first = client.post("/api/release/demo", json={"variant": "good"})
        assert first.status_code == 200, first.text
        body = first.json()
        assert body["version"] == 1 and body["first"] and body["expect"] == "pass"
        assert "eval/cases.json" in body["files"] and body["eval_profile"] == "full"
        frame = wait_release(client, 1, ("current", "dead"))
        assert _release_state(frame, 1) == "current", frame["releases"][0]

        # the customer chat: a real client of the gateways, with its own session cookie
        reply = client.post("/api/chat", json={"question": "Gói Pro giá bao nhiêu một tháng?",
                                               "session": "khach-1"}).json()
        assert reply["version"] == 1 and "200.000" in reply["answer"], reply
        assert reply["gateway"] in ("gw-1", "gw-2") and reply["raft_index"] > 0 and reply["ms"] >= 0
        assert client.post("/api/chat", json={"question": "", "session": "x"}).status_code == 400
        chat = wait_frame(client, lambda f: f["chatbot"]["version"] == 1, 10, "the chat card")["chatbot"]
        assert chat["name"] == "Mây Ngàn" and chat["fictional"]
        assert {p["id"]: p["price"] for p in chat["plans"]} == {"basic": 165000, "pro": 200000,
                                                                 "team": 590000}

        # a price change: one small file, the next version, the new price in the chat
        price = client.post("/api/release/demo", json={"variant": "price"}).json()
        assert price["version"] == 2 and price["changes"], price
        frame = wait_release(client, 2, ("current", "dead"))
        assert _release_state(frame, 2) == "current"
        reply = client.post("/api/chat", json={"question": "Gói Team giá bao nhiêu một tháng?",
                                               "session": "khach-1",
                                               "min_index": reply["raft_index"]}).json()
        assert reply["version"] == 2 and "540.000" in reply["answer"], reply

        # a bad build: the trial room's answers are garbled, the hard checks revoke it
        bad = client.post("/api/release/demo", json={"variant": "bad"}).json()
        assert bad["version"] == 3 and bad["expect"] == "fail"
        frame = wait_release(client, 3, ("current", "dead"))
        assert _release_state(frame, 3) == "dead"
        row = next(r for r in frame["releases"] if r["version"] == 3)
        assert row["judge"]["verdict"] == "fail" and row["revoked"]["by"] == "validator"
        assert row["demo"]["variant"] == "bad" and row["notes"]
        good = next(r for r in frame["releases"] if r["version"] == 2)
        assert good["judge"]["verdict"] == "pass" and good["current"]
        versions = {v["version"]: v for v in frame["raft"]["versions"]}
        assert versions[2]["notes"] and versions[2]["published_at"]
        reply = client.post("/api/chat", json={"question": "Gói Pro có tốc độ bao nhiêu?",
                                               "session": "khach-2"}).json()
        assert reply["version"] == 2 and "<unk>" not in reply["answer"]  # customers never see v3

        # every release has its own trace, told as beats
        traces = client.get("/api/traces").json()["traces"]
        assert [t["version"] for t in traces if t["kind"] == "release"][:3] == [3, 2, 1]
        story = client.get("/api/story", params={"release": 2}).json()
        assert story["kind"] == "release" and story["version"] == 2 and story["beats"]
        assert any(b["ph"].startswith("decide:") for b in story["beats"])
        assert client.get("/api/story", params={"release": 99}).status_code == 404
        window = client.get("/api/story", params={"since": time.time() * 1000 - 120_000}).json()
        assert window["kind"] == "window" and window["events"] > 0 and window["beats"]


def test_sim_manual_approval_and_isolating_the_raft_leader():
    with TestClient(create_app("sim")) as client:
        assert client.post("/api/action/approve", json={}).status_code == 409  # nothing on trial
        assert client.post("/api/release/demo", json={"variant": "good"}).status_code == 200
        wait_release(client, 1, ("current",))

        # no verdict (judge unreachable): the version waits in the trial room until approved
        assert client.post("/api/action/block_judge", json={"blocked": True}).status_code == 200
        assert client.post("/api/release/demo", json={"variant": "good"}).json()["version"] == 2
        wait_release(client, 2, ("trial",))
        approved = client.post("/api/action/approve", json={})
        assert approved.status_code == 200 and approved.json()["version"] == 2, approved.text
        frame = wait_release(client, 2, ("current",))
        row = next(r for r in frame["releases"] if r["version"] == 2)
        assert row["approval"]["judge"] == "operator"
        assert client.post("/api/action/block_judge", json={"blocked": False}).status_code == 200

        # isolate the Raft leader: the other two elect a new one; only that node is cut
        old = next(o["id"] for o in frame["origins"] if o["leader"])
        cut = client.post("/api/action/isolate_raft_leader", json={})
        assert cut.status_code == 200 and cut.json()["node"] == old, cut.text
        frame = wait_frame(client, lambda f: any(o["leader"] and o["id"] != old for o in f["origins"]),
                           20, "a new Raft leader")
        assert frame["isolated"] == [old]
        assert [o["id"] for o in frame["origins"] if o["cut"]] == [old]
        assert not any(p["cut"] for p in frame["peers"])
        # a release still goes through while the old leader is cut off
        published = client.post("/api/release/demo", json={"variant": "price"})
        assert published.status_code == 200 and published.json()["version"] == 3, published.text
        wait_release(client, 3, ("current",), 90)
        assert client.post("/api/action/isolate", json={"node": "nope"}).status_code == 404
        assert client.post("/api/action/heal", json={}).status_code == 200
        frame = client.get("/api/state").json()
        assert frame["isolated"] == [] and not any(o["cut"] for o in frame["origins"])
        assert client.post("/api/action/isolate", json={"node": "B2"}).json()["isolated"] == ["B2"]
        assert [p["id"] for p in client.get("/api/state").json()["peers"] if p["cut"]] == ["B2"]
        assert client.post("/api/action/isolate", json={"node": "B2", "on": False}).json()["isolated"] == []


def test_story_timeline_lines_are_plain_sentences():
    """A node's timeline says who sent which chunk (numbered in its manifest), within the room or
    across rooms, and where Raft decided a room leader; no internal field leaks into the messages."""
    from fleetcast.dashboard.trace import SceneTrace

    topology = {"origins": ["origin-1"], "gateways": [], "validator": "", "trial": "A",
                "rooms": [{"id": "A", "machines": [{"id": "A1"}, {"id": "A2"}]},
                          {"id": "B", "machines": [{"id": "B1"}, {"id": "B2"}]}]}
    manifest = {"chunks": [f"h{i}" for i in range(9)]}
    clock = [0.0]
    trace = SceneTrace()
    trace.start(0, "t", "normal", now=lambda: clock[0], lane_of=lambda n: f"room:{n[0]}",
                version_of=lambda d: 3 if d in manifest["chunks"] else None, topology=topology,
                manifest_of=lambda v: manifest if v == 3 else None)
    events = [{"ev": "leader_follow", "node": "B2", "leader": "B1", "assign_index": 3, "via": "raft"},
              {"ev": "chunk_served", "node": "origin-1", "hash": "h1", "to": "B1", "bytes": 1},
              {"ev": "chunk_stored", "node": "B2", "hash": "h3", "source": "B1", "bytes": 1},
              {"ev": "chunk_stored", "node": "B2", "hash": "h5", "source": "A1", "bytes": 1}]
    for t, event in zip((1.0, 2.0, 2.5, 3.0), events):
        clock[0] = t
        trace.on_event(event)
    story = trace.story_page()
    b2 = [text for _k, _t, text in story["index"]["B2"]]
    assert "Nhận B1 làm trưởng phòng B (Raft chốt ở mục #3)" in b2, b2
    assert "Nhận khối 4/9 của v3 từ B1 (trong phòng)" in b2, b2
    assert "Nhận khối 6/9 của v3 từ A1, phòng A (relay liên phòng)" in b2, b2
    b1 = [text for _k, _t, text in story["index"]["B1"]]
    assert "Nhận khối 2/9 của v3 từ kho gốc origin-1" in b1, b1
    for beat in story["beats"]:
        for m in beat["messages"]:
            assert not {"say", "ks", "of", "_idx"} & set(m), m
