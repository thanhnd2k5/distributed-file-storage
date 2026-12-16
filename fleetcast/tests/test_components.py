"""The "Thành phần" page: GET /api/components and /api/components/{id} (sim and live), plus the
pure pieces behind it (health words, chunk sources, home nodes, the GGUF header, llama.cpp replies)."""

import json
import struct
import time

from fastapi.testclient import TestClient

from fleetcast.config import demo_spec
from fleetcast.dashboard.components import (
    ComponentRecords,
    build_detail,
    build_list,
    gguf_info,
    health,
    model_from_llama,
)
from fleetcast.dashboard.server import create_app
from fleetcast.origin_client import origin_order


# ------------------------------------------------------------------ helpers --
def _hash(n: int) -> str:
    return f"{n:08x}" + "ab" * 28


def _raw(**over):
    """A live-shaped raw snapshot: 3 origins, v1 current with 4 chunks."""
    spec = demo_spec()
    ids = spec.origin_ids()
    chunks = [_hash(n) for n in range(4)]
    manifest = {"chunks": chunks, "sizes": {d: 1000 + i for i, d in enumerate(chunks)},
                "files": [{"path": "model/prompt.txt", "chunks": chunks[:1]},
                          {"path": "model/weights.bin", "chunks": chunks[1:]}]}
    homes = {d: origin_order(d, ids)[:2] for d in chunks}
    store = {o: {d for d in chunks if o in homes[d]} for o in ids}
    now = time.time()
    frame = {
        "origins": [{"id": o, "alive": True, "role": "leader" if o == ids[0] else "follower",
                     "leader": o == ids[0], "term": 3, "commit": 9, "cut": False} for o in ids],
        "peers": [{"id": p.id, "group": p.group, "app": bool(p.app), "alive": True, "cut": False,
                   "slow": False, "stalled": False, "quarantined": False, "active": 1, "leader": None,
                   "dead": [], "loaded": [1] if p.app else [], "progress": {"1": [4, 4]}}
                  for p in spec.peers()],
        "gateways": [{"id": g.id, "current": 1, "current_index": 9, "trial": 0, "delivered": 3,
                      "mirrored": 1, "cut": False} for g in spec.gateways],
        "validator": {"id": spec.validator.id, "judge": "rules", "judge_kind": "rules", "cut": False},
        "hold": {"on": False, "waiting": None},
        "raft": {"current": 1, "trial": 0, "leader": ids[0],
                 "versions": [{"version": 1, "label": "v1", "state": "current"}],
                 "rooms": [{"room": g, "leader": m[0].id} for g, m in spec.groups.items()]},
        "releases": [{"version": 1, "label": "v1", "judge": {"verdict": "pass", "passed": 6, "of": 6,
                                                            "by": "rules", "reason": "ok"}}],
    }
    everyone = ids + [p.id for p in spec.peers()] + [g.id for g in spec.gateways] + [spec.validator.id]
    raw = {"mode": "live", "now": now, "spec": spec, "frame": frame, "period": 1.5, "origin_ids": ids,
           "manifests": {1: manifest}, "heard": {n: now for n in everyone}, "rtt": {}, "missed": {},
           "slow": set(), "origin_store": store, "origin_store_at": {o: 1 for o in ids},
           "store_scope": "retained", "retained_chunks": chunks, "origin_info": {}, "peer_extra": {},
           "llm": {"engine": "llama.cpp", "app_engine": "llama.cpp", "model": {"name": "qwen"},
                   "health": health(now, now, period=1.0)}}
    raw.update(over)
    return raw


# --------------------------------------------------------------- pure parts --
def test_health_words_from_last_heard_misses_and_flags():
    now = 1000.0
    assert health(now, now - 0.5, period=0.5)["state"] == "ok"
    assert health(now, now - 0.5, period=0.5)["word"] == "Ổn"
    assert health(now, now - 3.0, period=0.5)["state"] == "slow"  # past 3 periods (1.5 s)
    assert health(now, now - 0.2, period=0.5, misses=1)["state"] == "slow"
    assert health(now, now - 0.2, period=0.5, rtt=0.9)["why"] == "trả lời chậm"
    assert health(now, now - 0.2, period=0.5, misses=2)["state"] == "lost"
    assert health(now, now - 30, period=0.5)["word"] == "Mất liên lạc"
    assert health(now, None, period=0.5)["why"] == "chưa nghe thấy lần nào"
    cut = health(now, now, period=0.5, cut=True)
    assert cut["state"] == "cut" and cut["word"] == "Bị cô lập"  # isolation wins over "ok"


def test_records_resolve_the_origin_that_served_a_chunk():
    rec = ComponentRecords()
    origins = lambda: {"origin-1", "origin-2", "origin-3"}  # noqa: E731
    rec.on_event({"ev": "chunk_served", "node": "origin-2", "to": "A1", "hash": "h1"}, origins)
    rec.on_event({"ev": "chunk_stored", "node": "A1", "hash": "h1", "source": "@origin", "ok": True}, origins)
    rec.on_event({"ev": "chunk_stored", "node": "A2", "hash": "h1", "source": "@push"}, origins)
    rec.on_event({"ev": "chunk_stored", "node": "A3", "hash": "h1", "source": "A2"}, origins)
    rec.on_event({"ev": "chunk_stored", "node": "A4", "hash": "h2", "source": "@origin"}, origins)
    rec.on_event({"ev": "chunk_stored", "node": "origin-1", "hash": "h9", "source": "publisher"}, origins)
    rec.on_event({"ev": "chunk_stored", "node": "B1", "hash": "h3", "source": "@push", "ok": False}, origins)
    assert rec.sources["A1"] == {"h1": "origin-2"}
    assert rec.sources["A2"] == {"h1": "@push"} and rec.sources["A3"] == {"h1": "A2"}
    assert rec.sources["A4"] == {"h2": "@origin"}  # no chunk_served seen: "kho gốc", node unknown
    assert "origin-1" not in rec.sources and "B1" not in rec.sources
    for shadow in (False, False, True):
        rec.on_event({"ev": "serve", "node": "A4", "shadow": shadow, "ts": 5}, origins)
    rec.on_event({"ev": "app_load_failed", "node": "A4", "version": 3, "error": "bad"}, origins)
    assert rec.answers["A4"]["user"] == 2 and rec.answers["A4"]["shadow"] == 1
    assert rec.app["A4"]["ev"] == "app_load_failed" and rec.app["A4"]["error"] == "bad"


def test_gguf_header_and_llama_replies(tmp_path):
    def s(text: str) -> bytes:
        data = text.encode()
        return struct.pack("<Q", len(data)) + data

    kvs = [("general.architecture", 8, s("qwen2")), ("general.name", 8, s("qwen2.5-1.5b-instruct")),
           ("general.size_label", 8, s("1.8B")), ("qwen2.context_length", 4, struct.pack("<I", 32768)),
           ("general.file_type", 4, struct.pack("<I", 15)),
           ("tokenizer.ggml.tokens", 9, struct.pack("<IQ", 8, 1) + s("x"))]
    body = b"GGUF" + struct.pack("<IQQ", 3, 0, len(kvs))
    for key, kind, value in kvs:
        body += s(key) + struct.pack("<I", kind) + value
    path = tmp_path / "model.gguf"
    path.write_bytes(body)
    info = gguf_info(path)
    assert info["name"] == "qwen2.5-1.5b-instruct" and info["quant"] == "Q4_K_M"
    assert info["context"] == 32768 and info["size_label"] == "1.8B"
    (tmp_path / "bad.gguf").write_bytes(b"nope")
    assert gguf_info(tmp_path / "bad.gguf") is None and gguf_info(tmp_path / "missing.gguf") is None

    models = {"data": [{"id": "/models/model.gguf", "meta": {"n_params": 1543714304, "size": 1065910272,
                                                             "n_ctx_train": 32768}}]}
    card = model_from_llama(models, {"model_path": "/models/model.gguf", "total_slots": 3}, None)
    assert card["name"] == "model.gguf" and card["size_label"] == "1.5B" and card["slots"] == 3
    assert model_from_llama(models, None, info)["name"] == "qwen2.5-1.5b-instruct"


def test_list_and_origin_detail_from_a_live_shaped_snapshot():
    raw = _raw()
    ids = raw["origin_ids"]
    listing = build_list(raw)
    assert [s["id"] for s in listing["sections"]] == ["origins", "room:A", "room:B", "room:C",
                                                      "gateways", "checks"]
    assert listing["counts"] == {"ok": len(listing["items"])}
    assert listing["items"][ids[0]]["badges"] == ["Leader Raft"]
    assert listing["items"]["gw-1"]["metric"] == "3 câu"
    assert listing["items"]["llm"]["metric"] == "qwen"

    detail = build_detail(raw, ids[0], ComponentRecords())
    origin = detail["origin"]
    held = raw["origin_store"][ids[0]]
    assert origin["inventory"]["chunks"] == len(held) and origin["inventory"]["away"] == 0
    assert origin["inventory"]["missing_home"] == 0 and origin["inventory"]["scope"] == "retained"
    assert {r["hash"] for r in origin["rows"]} == held and all(r["home"] for r in origin["rows"])
    assert all(r["uses"][0]["version"] == 1 for r in origin["rows"])
    placement = origin["placement"]
    assert placement["version"] == 1 and len(placement["chunks"]) == 4
    for chunk in placement["chunks"]:
        assert sorted(chunk["held"]) == sorted(chunk["home"]) and len(chunk["home"]) == 2
    assert placement["chunks"][0]["file"] == "model/prompt.txt"

    # a home node that lost a chunk, a third node that holds a copy, and one origin never read
    first = raw["manifests"][1]["chunks"][0]
    home = origin_order(first, ids)
    raw["origin_store"][home[0]].discard(first)
    raw["origin_store"][home[2]].add(first)
    del raw["origin_store"][home[1]]
    detail = build_detail(raw, home[0], ComponentRecords())
    assert detail["origin"]["inventory"]["missing_home"] == 1
    third = build_detail(raw, home[2], ComponentRecords())["origin"]
    assert third["inventory"]["away"] == 1 and any(not r["home"] for r in third["rows"])
    unread = build_detail(raw, home[1], ComponentRecords())["origin"]
    assert unread["inventory"]["chunks"] is None and home[1] not in unread["placement"]["known"]
    assert build_list(raw)["items"][home[1]]["metric"] == "chưa đếm khối"


def test_machine_detail_counts_where_the_chunks_came_from():
    raw = _raw()
    chunks = raw["manifests"][1]["chunks"]
    rec = ComponentRecords()
    raw["peer_extra"] = {"A1": {"complete": [1], "view_index": 9}}
    rec.sources["A1"] = {chunks[0]: "origin-2", chunks[1]: "@push", chunks[2]: "A2"}
    detail = build_detail(raw, "A1", rec)
    machine = detail["machine"]
    row = machine["versions"][0]
    assert row["version"] == 1 and row["have"] == 4 and row["complete"] and row["active"]
    assert row["sources"] == {"origin": 1, "push": 1, "room": 1, "unknown": 1}
    assert row["origins"] == {"origin-2": 1}
    assert machine["facts"]["room_leader"] and machine["facts"]["view_index"] == 9
    assert "app" not in machine

    app_host = next(p.id for p in raw["spec"].peers() if p.app)
    rec.answers[app_host] = {"user": 4, "shadow": 2, "last": 1}
    app = build_detail(raw, app_host, rec)["machine"]["app"]
    assert app["answers"]["user"] == 4 and app["engine"] == "llama.cpp" and app["model"]["name"] == "qwen"

    raw["missed"] = {"A2": 3}
    raw["frame"]["peers"][2]["quarantined"] = True  # A3
    listing = build_list(raw)
    assert listing["items"]["A2"]["health"]["state"] == "lost"
    assert "Cách ly" in listing["items"]["A3"]["badges"]
    assert build_detail(raw, "nope", rec) is None


# -------------------------------------------------------------- endpoints --
def _wait(client, predicate, timeout, what):
    deadline = time.time() + timeout
    while time.time() < deadline:
        frame = client.get("/api/state").json()
        if predicate(frame):
            return frame
        time.sleep(0.25)
    raise AssertionError(f"timed out waiting for {what}")


def test_sim_components_endpoints(monkeypatch):
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    monkeypatch.delenv("ANTHROPIC_API_KEY_FILE", raising=False)
    with TestClient(create_app("sim")) as client:
        empty = client.get("/api/components").json()
        assert empty["current"] == 0 and len(empty["items"]) == 19
        assert client.get("/api/components/origin-1").json()["origin"]["placement"] is None

        assert client.post("/api/release/demo", json={"variant": "good"}).status_code == 200
        _wait(client, lambda f: f["raft"]["current"] == 1, 90, "v1 current")
        listing = client.get("/api/components").json()
        assert listing["mode"] == "sim" and listing["scope"] == "all"
        assert listing["counts"] == {"ok": 19}, listing["counts"]
        kinds = {item["kind"] for item in listing["items"].values()}
        assert kinds == {"origin", "machine", "app", "gateway", "validator", "llm"}

        # every chunk of v1 sits on its two home nodes (all three origins were up)
        detail = client.get("/api/components/origin-1").json()["origin"]
        placement = detail["placement"]
        assert placement["version"] == 1 and placement["chunks"]
        for chunk in placement["chunks"]:
            assert set(chunk["home"]) <= set(chunk["held"]), chunk
        inventory = detail["inventory"]
        assert inventory["chunks"] == len(detail["rows"]) and inventory["missing_home"] == 0

        # the room leader fetched from the origins; the others got chunks from inside the room
        rooms = {r["room"]: r["leader"] for r in client.get("/api/state").json()["raft"]["rooms"]}
        leader = client.get(f"/api/components/{rooms['A']}").json()["machine"]
        assert leader["facts"]["room_leader"] and leader["versions"][0]["complete"]
        assert leader["versions"][0]["sources"].get("origin", 0) > 0
        app_host = next(i for i, item in listing["items"].items() if item["kind"] == "app")
        app = client.get(f"/api/components/{app_host}").json()["machine"]["app"]
        assert app["engine"] == "mock" and 1 in app["loaded"]
        llm = client.get("/api/components/llm").json()["llm"]
        assert llm["engine"] == "sim" and llm["model"]["name"] == "Trợ lý giả lập"
        validator = client.get("/api/components/validator").json()["validator"]
        assert validator["last_verdict"]["version"] == 1 and validator["last_verdict"]["verdict"] == "pass"
        assert client.get("/api/components/nope").status_code == 404

        # faults show up as health words
        assert client.post("/api/action/isolate", json={"node": "origin-1"}).status_code == 200
        assert client.post("/api/action/kill", json={"node": "B2"}).status_code == 200
        assert client.post("/api/action/slow", json={"node": "A2"}).status_code == 200
        items = client.get("/api/components").json()["items"]
        assert items["origin-1"]["health"]["state"] == "cut"
        assert items["B2"]["health"]["state"] == "lost"
        assert items["A2"]["health"]["state"] == "slow"
        assert items["origin-2"]["health"]["state"] == "ok"


def test_live_components_without_a_cluster(tmp_path, monkeypatch):
    monkeypatch.setenv("LLAMA_URL", "http://127.0.0.1:9")  # nothing listens: the model is "lost"
    spec = demo_spec(host_style="local", base_port=41200)
    spec_path = tmp_path / "cluster.json"
    spec.save(spec_path)
    (tmp_path / "logs").mkdir()
    with TestClient(create_app("live", spec_path=str(spec_path), logs=str(tmp_path / "logs"))) as client:
        listing = client.get("/api/components").json()
        assert listing["mode"] == "live" and listing["scope"] == "retained"
        assert len(listing["items"]) == 19
        assert set(listing["counts"]) == {"lost"}, listing["counts"]
        origin = client.get("/api/components/origin-1").json()["origin"]
        assert origin["inventory"]["chunks"] is None and origin["placement"] is None
        llm = client.get("/api/components/llm").json()
        assert llm["item"]["health"]["state"] == "lost" and llm["llm"]["reachable"] is False
        machine = client.get("/api/components/A4").json()["machine"]
        assert machine["app"]["engine"] == "mock" and machine["versions"] == []
        json.dumps(listing)  # plain JSON all the way down
