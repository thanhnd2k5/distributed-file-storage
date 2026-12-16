"""The upload demo (docs/demo-live.md): a .zip becomes the next release, the console's frame
fields (upload, release_chunks, validation, pace, hold), "Dừng sau giám khảo" with a Raft leader
change, and the gateway's APP_TIMEOUT. No paid judge anywhere: sim / rules / scripted judges."""

import asyncio
import io
import json
import zipfile

import pytest
from fastapi.testclient import TestClient

from fleetcast import chatbot
from fleetcast.cluster import SimCluster
from fleetcast.config import demo_spec
from fleetcast.dashboard.pkgupload import (
    ALLOWED,
    UploadProblem,
    check_files,
    parse_prices,
    read_form,
    read_zip,
)
from fleetcast.dashboard.server import create_app
from fleetcast.gateway import answer_failed
from fleetcast.net.base import NetError, RemoteError
from scripts.make_demo_package import build


def zip_of(files: dict[str, bytes], raw_names: dict[str, bytes] | None = None) -> io.BytesIO:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, data in files.items():
            archive.writestr(name, data)
    if raw_names:  # rename members after the fact (zipfile refuses some names on write)
        data = buffer.getvalue()
        for old, new in raw_names.items():
            assert len(old) == len(new)
            data = data.replace(old, new)
        buffer = io.BytesIO(data)
    buffer.seek(0)
    return buffer


PRICES = json.dumps({"basic": 165000, "pro": 300000, "team": 590000}).encode()


# ----------------------------------------------------------------- zip checks --
def test_zip_members_are_checked_before_anything_is_read():
    files = read_zip(zip_of({"data/prices.json": PRICES, "__MACOSX/._x": b"junk"}))
    assert files == {"data/prices.json": PRICES}  # metadata of the OS that zipped it: ignored
    folder = read_zip(zip_of({"v2/data/prices.json": PRICES, "v2/model/layers.json": b"{}"}))
    assert set(folder) == {"data/prices.json", "model/layers.json"}  # one wrapping folder is fine

    for bad in ("../data/prices.json", "data/../../etc/x", "/etc/passwd"):
        with pytest.raises(UploadProblem) as err:
            read_zip(zip_of({bad: b"x"}))
        assert err.value.code == "UNSAFE_PATH" and "không an toàn" in err.value.message
    # names zipfile would normalise on write: patch them into the archive bytes (a backslash is
    # refused on Linux; on Windows zipfile reads it as "/", and ".." is refused either way)
    for raw in (b"C:/prices.json00", b"..\\data\\prices.json"):
        placeholder = b"x" * len(raw)
        with pytest.raises(UploadProblem) as err:
            read_zip(zip_of({placeholder.decode(): b"x"}, {placeholder: raw}))
        assert err.value.code == "UNSAFE_PATH"

    with pytest.raises(UploadProblem) as err:
        read_zip(zip_of({"data/prices.json": PRICES, "run.sh": b"rm -rf /"}))
    assert err.value.code == "UNKNOWN_MEMBER" and "run.sh" in err.value.message
    assert all(name in err.value.message for name in ALLOWED)
    with pytest.raises(UploadProblem) as err:
        read_zip(io.BytesIO(b"not a zip at all"))
    assert err.value.code == "NOT_ZIP"
    with pytest.raises(UploadProblem) as err:  # more bytes than allowed, whatever the header says
        read_zip(zip_of({"model/weights.bin": b"\0" * 5000}), max_total=4096)
    assert err.value.code == "TOO_BIG" and err.value.status == 413


def test_price_table_and_member_contents():
    assert parse_prices(PRICES)["pro"] == 300000
    # Max (from "Bản lọt lưới") stays allowed: releases after it and rollbacks to them carry it
    assert parse_prices(b'{"basic": 165000, "max": 450000, "pro": 300000, "team": 590000}')["max"] == 450000
    for body, word in ((b"[1, 2]", "bảng"), (b'{"basic": 1000, "pro": 2000}', "ba gói"),
                       (b'{"basic": 165000, "pro": "300000", "team": 590000}', "pro"),
                       (b'{"basic": 165000, "pro": true, "team": 590000}', "pro"),
                       (b'{"basic": 165000, "pro": -5, "team": 590000}', "pro"),
                       (b'{"basic": 1, "pro": 2, "team": 3, "ultra": 4}', "ba gói"),
                       (b'{"basic": 165000, "max": "x", "pro": 300000, "team": 590000}', "max"),
                       (b"{oops", "JSON")):
        with pytest.raises(UploadProblem) as err:
            parse_prices(body)
        assert err.value.code == "BAD_PRICES" and word in err.value.message, err.value.message
    with pytest.raises(UploadProblem) as err:
        check_files({"eval/cases.json": b'{"lang": "vi", "cases": []}'})
    assert err.value.code == "BAD_EVAL"
    with pytest.raises(UploadProblem) as err:
        check_files({"model/prompt.txt": b"\xff\xfe bad"})
    assert err.value.code == "BAD_PROMPT"
    check_files({"data/prices.json": PRICES, "eval/cases.json": chatbot.eval_json("demo")})


def test_multipart_form_is_parsed_as_it_streams(run):
    payload = bytes(range(256)) * 300 + b"\r\n--notquite\r\n"
    boundary = "----fcBoundary7"
    body = (f"--{boundary}\r\nContent-Disposition: form-data; name=\"notes\"\r\n\r\nGiá mới\r\n"
            f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"v2.zip\"\r\n"
            "Content-Type: application/zip\r\n\r\n").encode() + payload + \
        f"\r\n--{boundary}--\r\n".encode()

    async def pieces(size: int):
        for i in range(0, len(body), size):
            yield body[i:i + size]

    for size in (1, 7, 4096, len(body)):
        fields, spool, name = run(read_form(pieces(size), f"multipart/form-data; boundary={boundary}"))
        assert fields == {"notes": "Giá mới"} and name == "v2.zip" and spool.read() == payload
    with pytest.raises(UploadProblem) as err:
        run(read_form(pieces(4096), f"multipart/form-data; boundary={boundary}", limit=1000))
    assert err.value.code == "TOO_BIG"

    async def cut():
        yield body[: len(body) // 2]

    with pytest.raises(UploadProblem) as err:
        run(read_form(cut(), f"multipart/form-data; boundary={boundary}"))
    assert err.value.code == "BAD_FORM"


def test_gateway_tells_a_slow_assistant_from_a_missing_version():
    assert answer_failed(NetError("timeout gw-1->A4 Peer/Serve"))
    assert answer_failed(NetError("DEADLINE_EXCEEDED gw-1->A4 Peer/Serve"))
    assert answer_failed(RemoteError("LLAMA_DOWN", "x"))
    assert not answer_failed(NetError("A4 is down"))
    assert not answer_failed(NetError("UNAVAILABLE gw-1->A4 Peer/Serve"))
    assert not answer_failed(RemoteError("NOT_ACTIVE", "v2"))


# ---------------------------------------------------------------- sim cluster --
def test_gateway_app_timeout_and_no_ready_machine(run):
    async def scenario():
        async with SimCluster(demo_spec(timing="fast", chunk_size=64 * 1024)) as cluster:
            await cluster.publish(cluster.demo_package(1), approve=True)
            await cluster.wait_active(1)
            await cluster.wait_gateways(1)
            assert (await cluster.ask("What is 12 times 12?")).version == 1

            async def slow(question: str, version: int) -> str:
                await asyncio.sleep(30)
                return ""

            hosts = [n.id for n in cluster.spec.app_hosts()]
            for host in hosts:
                cluster.peers[host].app.handle = slow
            with pytest.raises(RemoteError) as err:
                await cluster.ask("What is 12 times 12?", timeout=30)
            assert err.value.code == "APP_TIMEOUT" and "quá chậm" in err.value.message
            assert any(e["ev"] == "app_timeout" for e in cluster.events())
            for host in hosts:
                await cluster.kill(host)
            gateway = next(iter(cluster.gateways.values()))
            await cluster.wait_for(lambda: not gateway.ready_hosts(1), 5, "no host left")
            with pytest.raises(RemoteError) as err:
                await cluster.ask("What is 12 times 12?", gateway=gateway.id, timeout=30)
            assert err.value.code == "NO_READY_MACHINE"

    run(scenario(), 90)


def _verdicts(cluster: SimCluster, version: int) -> list[dict]:
    return [r for r in cluster.state().verdicts.get(version, []) if r.get("verdict") in ("pass", "fail")]


def test_hold_after_the_judge_survives_a_raft_leader_change(run):
    async def scenario():
        async with SimCluster(demo_spec(timing="fast", chunk_size=64 * 1024), judge=None) as cluster:
            cluster.validator.use_judge("rules")
            await cluster.publish(cluster.demo_package(1), approve=True)
            await cluster.wait_active(1)
            validator = cluster.validator
            validator.set_hold(True)
            await cluster.publish(cluster.demo_package(2))
            await cluster.wait_for(lambda: validator.held is not None, 30, "a held verdict")
            held = dict(validator.held)
            assert held["version"] == 2 and held["verdict"] == "pass"
            await asyncio.sleep(1.0)  # several validator rounds: nothing reaches Raft meanwhile
            assert cluster.state().lifecycle(2) == "trial" and not _verdicts(cluster, 2)
            assert validator.status()["hold"]["waiting"]["version"] == 2

            old = cluster.leader()
            await cluster.kill(old.id)
            await cluster.wait_for(lambda: cluster.leader() is not None and cluster.leader().id != old.id,
                                   10, "a new Raft leader")
            assert validator.release_hold()["version"] == 2
            assert validator.release_hold() is None  # nothing left to continue
            await cluster.wait_for(lambda: cluster.state().lifecycle(2) == "current", 40, "v2 current")
            assert len(_verdicts(cluster, 2)) == 1  # proposed once, recorded once
            released = [e for e in cluster.events() if e["ev"] == "verdict_released"]
            assert [(e["version"], e["by"]) for e in released] == [(2, "operator")]

            # switching hold off while a verdict waits lets it go at once
            await cluster.restart(old.id)
            await cluster.publish(cluster.demo_package(3))  # the bad fine-tune: fails
            await cluster.wait_for(lambda: validator.held is not None, 30, "the next held verdict")
            assert validator.held["verdict"] == "fail"
            validator.set_hold(False)
            await cluster.wait_for(lambda: cluster.state().lifecycle(3) == "dead", 30, "v3 revoked")
            assert len(_verdicts(cluster, 3)) == 1
            assert [e["by"] for e in cluster.events() if e["ev"] == "verdict_released"][-1] == "hold_off"
            asked = [e for e in cluster.events() if e["ev"] == "eval_asked" and e["version"] == 2]
            answered = [e for e in cluster.events() if e["ev"] == "eval_answered" and e["version"] == 2]
            judged = [e for e in cluster.events() if e["ev"] == "eval_judged" and e["version"] == 2]
            assert asked and len(answered) == asked[0]["total"] and len(judged) == len(answered)
            assert all(e["hard_ok"] for e in answered) and all(e["question"] for e in asked)

    run(scenario(), 150)


# ----------------------------------------------------------------- dashboard --
def wait_frame(client: TestClient, predicate, timeout: float, what: str) -> dict:
    import time

    deadline = time.time() + timeout
    frame = client.get("/api/state").json()
    while time.time() < deadline:
        if predicate(frame):
            return frame
        time.sleep(0.2)
        frame = client.get("/api/state").json()
    raise AssertionError(f"timed out waiting for {what}")


def lifecycle(frame: dict, version: int) -> str:
    return next((v["state"] for v in frame["raft"]["versions"] if v["version"] == version), "")


def upload(client: TestClient, data: bytes, **fields: str):
    return client.post("/api/upload/package", files={"file": ("v.zip", data, "application/zip")},
                       data=fields)


def test_sim_upload_package_end_to_end(monkeypatch):
    """v1 quotes Pro 200.000; a zip with Pro 300.000 and 2 retrained layers becomes v2: chunk
    indices, reuse, the matrix, the eval question by question, pace and hold on the way."""
    monkeypatch.delenv("FLEETCAST_EVAL_PROFILE", raising=False)
    with TestClient(create_app("sim")) as client:
        assert upload(client, b"nope").json()["error"]["code"] == "NOT_ZIP"
        only_prices = zip_of({"data/prices.json": PRICES}).getvalue()
        missing = upload(client, only_prices)  # an empty fleet has nothing to take the rest from
        assert missing.status_code == 400 and missing.json()["error"]["code"] == "MISSING"
        assert client.post("/api/action/continue").status_code == 409  # nothing is waiting

        # v1: the full package, Pro 200.000, approved by the operator (the reset path)
        state = chatbot.base_state()
        current = client.get("/api/release/current").json()
        assert current["version"] == 0 and current["chunk_size"] == 64 * 1024
        files, _ = build(state, {**state["prices"], "pro": 200000}, 512 * 1024, 64 * 1024, 0, True)
        first = upload(client, zip_of(files).getvalue(), approve="1", notes="Bản gốc")
        assert first.status_code == 200, first.text
        assert first.json()["version"] == 1 and first.json()["reused_chunks"] == 0
        frame = wait_frame(client, lambda f: lifecycle(f, 1) == "current", 60, "v1 current")
        assert frame["upload"]["stage"] == "written" and frame["upload"]["version"] == 1

        # the console's settings: a bandwidth cap on all 12 machines, hold after the judge
        paced = client.post("/api/action/pace", json={"limit_bps": 1048576}).json()
        assert paced["pace"] == {"limit_bps": 1048576}
        backend = client.app.state.backend
        limiters = backend.cluster.net.limiters
        assert {limiters[p.id].rate for p in backend.cluster.spec.peers()} == {1048576.0}
        assert {limiters[o].rate for o in backend.cluster.spec.origin_ids()} == {1048576.0}
        assert client.post("/api/action/pace", json={"limit_bps": "fast"}).status_code == 400
        assert client.post("/api/action/hold", json={"on": True}).json()["hold"] == {"on": True}

        # v2 from the fleet's own files: Pro 300.000, layers retrained
        current = client.get("/api/release/current").json()
        assert current["version"] == 1 and json.loads(current["text"]["data/prices.json"])["pro"] == 200000
        state = chatbot.state_from_files(*(current["text"][p].encode() for p in
                                           ("model/prompt.txt", "data/prices.json", "model/layers.json")))
        files, _ = build(state, {**state["prices"], "pro": 300000}, 512 * 1024, 64 * 1024, 2, False)
        assert set(files) == {"data/prices.json", "model/weights.bin", "model/layers.json"}
        reply = upload(client, zip_of(files).getvalue())
        assert reply.status_code == 200, reply.text
        body = reply.json()
        assert body["ok"] and body["version"] == 2 and "300.000" in body["notes"]
        by_path = {f["path"]: f for f in body["files"]}
        assert set(by_path) == {"data/prices.json", "eval/cases.json", "model/layers.json",
                                "model/prompt.txt", "model/weights.bin"}
        assert by_path["model/prompt.txt"]["source"] == "current"
        weights = by_path["model/weights.bin"]["chunks"]
        assert len(weights) == 8 and sum(not c["reused"] for c in weights) == 2
        assert all(c["reused"] for c in by_path["model/prompt.txt"]["chunks"])
        assert not by_path["data/prices.json"]["chunks"][0]["reused"]
        assert body["new_chunks"] == 4 and body["reused_chunks"] == 8  # weights 2, prices, layers
        assert body["new_bytes"] == sum(c["bytes"] for f in body["files"] for c in f["chunks"]
                                        if not c["reused"])
        indices = sorted(c["index"] for f in body["files"] for c in f["chunks"])
        assert indices == list(range(12))  # every chunk once, positions of the manifest's list

        # the trial room: questions asked and answered one by one, then judged, then held
        frame = wait_frame(client, lambda f: f["hold"]["waiting"] is not None, 60, "a held verdict")
        assert frame["hold"] == {"on": True, "waiting": {"version": 2, "verdict": "pass",
                                                          "passed": frame["hold"]["waiting"]["passed"],
                                                          "total": frame["hold"]["waiting"]["total"]}}
        validation = frame["validation"]
        assert validation["version"] == 2 and validation["judge"] == "sim"
        assert validation["total"] == len(validation["items"]) == 10
        assert validation["verdict"]["verdict"] == "pass"
        pro = next(i for i in validation["items"] if i["question"] == "Gói Pro giá bao nhiêu một tháng?")
        assert "300.000" in pro["answer"] and "300.000" in pro["expected"] and pro["hard"]["ok"]
        assert all(i["state"] == "judged" and i["judge"]["ok"] for i in validation["items"])
        assert [i["n"] for i in validation["items"]] == list(range(1, 11))
        assert lifecycle(frame, 2) == "trial"  # held: no verdict in Raft yet

        matrix = frame["release_chunks"]
        assert matrix["version"] == 2 and len(matrix["chunks"]) == 12
        assert [c["index"] for c in matrix["chunks"]] == list(range(12))
        weights_file = next(f for f in matrix["files"] if f["path"] == "model/weights.bin")
        assert weights_file["count"] == 8 and weights_file["bytes"] == 512 * 1024
        reused = {c["index"] for c in matrix["chunks"] if c["reused"]}
        assert len(reused) == 8 and reused <= set(matrix["origin_have"])
        assert set(matrix["origin_have"]) == set(range(12))  # all uploaded at W = 2
        trial_room = [p["id"] for p in frame["peers"] if p["group"] == "A"]
        assert all(set(matrix["have"][m]) == set(range(12)) for m in trial_room)

        released = client.post("/api/action/continue").json()
        assert released["released"]["version"] == 2
        frame = wait_frame(client, lambda f: lifecycle(f, 2) == "current", 90, "v2 current")
        matrix = frame["release_chunks"]
        assert matrix["version"] == 2  # still shown right after it settled
        assert all(set(have) == set(range(12)) for have in matrix["have"].values())
        assert len(matrix["have"]) == 12
        flows = [f for f in frame["flows"] if f["version"] == 2]
        assert flows and all(f["chunk"] is not None and f["file"] and f["hash"] for f in flows)
        assert {f["kind"] for f in flows} >= {"upload"}
        assert all(not next(c for c in matrix["chunks"] if c["index"] == f["chunk"])["reused"]
                   for f in flows)

        chat = client.post("/api/chat", json={"question": "Gói Pro giá bao nhiêu một tháng?",
                                              "session": "khach"}).json()
        assert chat["version"] == 2 and "300.000" in chat["answer"], chat

        assert client.post("/api/action/pace", json={"limit_bps": None}).json()["pace"]["limit_bps"] is None
        assert {limiters[p.id].rate for p in backend.cluster.spec.peers()} == {backend.peer_rate}
        assert {limiters[o].rate for o in backend.cluster.spec.origin_ids()} == {backend.origin_rate}
        assert client.post("/api/action/hold", json={"on": False}).json()["hold"] == {"on": False}
        frame = client.get("/api/state").json()
        assert frame["pace"]["limit_bps"] is None and frame["hold"]["on"] is False

        # one more in flight: the next upload waits for it
        assert client.post("/api/release/demo", json={"variant": "price"}).status_code == 200
        busy = upload(client, only_prices)
        assert busy.status_code == 409 and busy.json()["error"]["code"] == "IN_FLIGHT"


def test_live_mode_pace_hold_and_upload_without_a_cluster(tmp_path, monkeypatch):
    monkeypatch.delenv("FLEETCAST_OPERATOR_KEY", raising=False)
    monkeypatch.delenv("FLEETCAST_OPERATOR_KEY_FILE", raising=False)
    spec = demo_spec(host_style="local", base_port=41200)
    spec_path = tmp_path / "cluster.json"
    spec.save(spec_path)
    (tmp_path / "logs").mkdir()
    with TestClient(create_app("live", spec_path=str(spec_path), logs=str(tmp_path / "logs"))) as client:
        frame = client.get("/api/state").json()
        assert frame["upload"] is None and frame["release_chunks"] is None and frame["validation"] is None
        assert frame["pace"]["limit_bps"] is None and frame["hold"] == {"on": False, "waiting": None}
        paced = client.post("/api/action/pace", json={"limit_bps": 2097152}).json()
        # every machine and the three origin nodes; none runs in this test
        assert paced["pace"] == {"limit_bps": 2097152} and len(paced["unreachable"]) == 15
        pace = client.get("/api/state").json()["pace"]
        assert pace["limit_bps"] == 2097152 and pace["level"] == "slow"  # 8 MiB chunks: 4 s a hop
        assert [x["limit_bps"] for x in pace["levels"]] == [None, 2 * 1024 * 1024, 512 * 1024]
        assert client.post("/api/action/hold", json={"on": True}).status_code == 502  # no validator
        assert client.post("/api/action/continue").status_code == 502
        reply = upload(client, zip_of({"data/prices.json": PRICES}).getvalue())
        assert reply.status_code == 409 and reply.json()["error"]["code"] == "FLEET_NOT_READY"
        assert "FLEETCAST_OPERATOR_KEY_FILE" in reply.json()["error"]["message"]
