"""Package kinds other than models: descriptor, hard checks, rules and the validator's review
(container images, product-image bundles, plain files) and the dashboard upload builder."""

import asyncio
import hashlib
import io
import json
import tarfile
import zlib

import pytest

from fleetcast import container as ctr
from fleetcast import fileset, imageset, judge_eval
from fleetcast.checker import check
from fleetcast.cluster import SimCluster
from fleetcast.dashboard.scenes import revocation_done
from fleetcast.demo_data import demo_files, release_notes
from fleetcast.descriptor import (
    DESCRIPTOR_FILE,
    DescriptorError,
    descriptor_bytes,
    label_kind,
    parse_descriptor,
)
from fleetcast.judge import JudgeUnavailable, RuleJudge, ScriptedJudge, StandInJudge
from fleetcast.package import package_from_bytes
from fleetcast.png import PngError, analyse, decode_png, encode_png, pictogram, read_header, solid
from fleetcast.review import FilesReader, collect, package_kind, review_package, spec_digest
from fleetcast.scenarios import WEIGHTS, small_spec, traffic_until
from fleetcast.upload import UploadError, build_package, check_name, detect, file_kind

SIZE = 256 * 1024


def run_review(kind, new, old, notes, judge):
    return asyncio.run(review_package(kind, FilesReader(new), FilesReader(old) if old else None,
                                      notes, judge))


def failed_ids(grade):
    return {c["id"] for c in grade.checks if c["pass"] is False}


# --------------------------------------------------------------- descriptor --
def test_descriptor_and_manifest_carry_the_package_kind():
    assert parse_descriptor(descriptor_bytes("container", name="x"))["kind"] == "container"
    with pytest.raises(DescriptorError):
        parse_descriptor(b'{"kind": "spaceship"}')
    with pytest.raises(DescriptorError):
        parse_descriptor(b"not json")
    assert label_kind(None) == "model" and label_kind(b"[]") == "unknown"
    model = demo_files(1, SIZE)
    assert DESCRIPTOR_FILE not in model  # a model package keeps working without a descriptor
    assert package_from_bytes(1, "v1", model, 64 * 1024).manifest["package_kind"] == "model"
    for kind in ("container", "images"):
        files = demo_files(2, SIZE, kind=kind)
        assert asyncio.run(package_kind(FilesReader(files))) == kind
        assert package_from_bytes(2, "v2", files, 64 * 1024).manifest["package_kind"] == kind
    assert "LOG_FORMAT" in release_notes("container", 2) and release_notes("model", 2)


# ---------------------------------------------------------------------- png --
def test_png_round_trip_and_pictogram_reader():
    rgb = bytes((x * 7 + y) % 256 for y in range(20) for x in range(30 * 3))
    data = encode_png(30, 20, rgb)
    assert decode_png(data) == (30, 20, rgb)
    assert read_header(data).width == 30
    broken = bytearray(data)
    broken[40] ^= 0xFF  # inside IDAT: its CRC no longer matches
    with pytest.raises(PngError):
        decode_png(bytes(broken))
    with pytest.raises(PngError):
        read_header(b"GIF89a" + data[6:])
    for shape, colour, count in [("tròn", "đỏ", 3), ("tam giác", "xanh lá", 2), ("sao", "tím", 4),
                                 ("vuông", "cam", 1)]:
        seen = analyse(pictogram(shape, colour, count))
        assert (seen.count, seen.shape, seen.colour) == (count, shape, colour)
    # A paletted PNG (colour type 3) decodes too.
    raw = b"".join(b"\x00" + bytes([i % 2] * 8) for i in range(8))
    ihdr = (8).to_bytes(4, "big") * 2 + bytes([8, 3, 0, 0, 0])

    def chunk(tag, body):
        return len(body).to_bytes(4, "big") + tag + body + zlib.crc32(tag + body).to_bytes(4, "big")

    pal = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"PLTE", bytes([255, 0, 0, 0, 0, 255])) \
        + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b"")
    width, height, pixels = decode_png(pal)
    assert (width, height) == (8, 8) and pixels[:6] == bytes([255, 0, 0, 255, 0, 0])


# -------------------------------------------------------------- hard checks --
def test_container_hard_checks():
    v1 = ctr.container_files(1, SIZE)
    good = ctr.container_files(2, SIZE)
    judge = ScriptedJudge("pass")
    assert run_review("container", good, v1, ctr.NOTES[2], judge).verdict == "pass"

    tampered = dict(good)
    tampered["image/layers/2.tar.gz"] = b"x" + good["image/layers/2.tar.gz"][1:]
    plain = ctr.image_files(ctr.release_config(2), [b"a" * 100], "2.0.0")
    root_cfg = ctr.release_config(2)
    root_cfg["config"]["User"] = "0"
    arm = ctr.release_config(2)
    arm["architecture"] = "arm64"
    secret = ctr.set_env(ctr.release_config(2), "DB_PASSWORD", "hunter2-hunter2")
    cases = {
        "digests": tampered,
        "user": ctr.image_files(root_cfg, [b"a" * 100], "2.0.0"),
        "platform": ctr.image_files(arm, [b"a" * 100], "2.0.0"),
        "env_secrets": ctr.image_files(secret, [b"a" * 100], "2.0.0"),
        "config": {**plain, ctr.CONFIG_FILE: b"{not json"},
    }
    calls = judge.calls
    for check_id, files in cases.items():
        grade = run_review("container", files, v1, ctr.NOTES[2], judge)
        assert grade.verdict == "fail" and grade.decided_by == "hard_checks", check_id
        assert check_id in failed_ids(grade), (check_id, grade.reason)
        # judge items are listed but not graded; the secret's value is never echoed
        assert all(c["pass"] is None for c in grade.checks if c["by"] == "judge")
        assert "hunter2" not in json.dumps(grade.checks)
    assert judge.calls == calls  # hard checks decide alone: no judge call


def test_images_hard_checks_accept_jpeg_and_webp_headers():
    v1 = imageset.image_files(1)
    judge = ScriptedJudge("pass")
    blank = dict(v1)
    blank[imageset.image_path("SKU-102")] = solid(256, 256)
    tiny = dict(v1)
    tiny[imageset.image_path("SKU-102")] = encode_png(8, 8, bytes(8 * 8 * 3))
    missing = dict(v1)
    del missing[imageset.image_path("SKU-103")]
    garbage = dict(v1)
    garbage[imageset.image_path("SKU-104")] = b"hello, not a picture"
    for check_id, files in {"not_blank": blank, "format": tiny, "files": missing}.items():
        grade = run_review("images", files, None, "", judge)
        assert grade.decided_by == "hard_checks" and check_id in failed_ids(grade), check_id
    assert "format" in failed_ids(run_review("images", garbage, None, "", judge))
    # JPEG and WebP: header-only checks (no decoder without Pillow), media type kept for the judge.
    jpeg = b"\xff\xd8\xff\xe0" + (16).to_bytes(2, "big") + b"JFIF\x00" + bytes(9) \
        + b"\xff\xc0" + (17).to_bytes(2, "big") + b"\x08" + (300).to_bytes(2, "big") \
        + (400).to_bytes(2, "big") + b"\x03" + bytes(9) + b"\xff\xd9"
    vp8l = b"\x2f" + ((400 - 1) | ((300 - 1) << 14)).to_bytes(4, "little")
    webp = b"RIFF" + (4 + 8 + len(vp8l)).to_bytes(4, "little") + b"WEBPVP8L" \
        + len(vp8l).to_bytes(4, "little") + vp8l
    assert imageset.image_info(jpeg) == ("image/jpeg", 400, 300)
    assert imageset.image_info(webp) == ("image/webp", 400, 300)
    files = imageset.bundle_files([
        {"file": "images/a.jpg", "sku": "A", "title": "A", "description": "a red mug"},
        {"file": "images/b.webp", "sku": "B", "title": "B", "description": "a blue mug"}],
        {"images/a.jpg": jpeg, "images/b.webp": webp})
    material = asyncio.run(collect("images", FilesReader(files), None, "first"))
    assert not material.hard_failed
    assert {i.media_type for i in material.items} == {"image/jpeg", "image/webp"}
    assert "chỉ kiểm phần đầu" in next(c.why for c in material.hard if c.id == "not_blank")


def test_images_review_samples_at_most_eight_pictures_changed_first():
    products = [{"sku": f"SKU-{i}", "title": f"P{i}", "shape": "tròn", "colour": "đỏ", "count": 1 + i % 4}
                for i in range(12)]
    old = imageset.image_files(0, products=[dict(p) for p in products])
    changed = [dict(p) for p in products]
    changed[11]["count"] = 1 + (changed[11]["count"] % 4)  # one new picture (and description)
    material = asyncio.run(collect("images", FilesReader(imageset.image_files(0, products=changed)),
                                   FilesReader(old), "n"))
    assert len(material.items) == 8 and "SKU-11" in {i.id for i in material.items}
    assert len(material.extra) == 4 and all(c.passed is None for c in material.extra)


def test_files_hard_checks_and_bundle():
    old = fileset.files_package({"files/app.yaml": b"timeout: 10\n"})
    fake_key = b"AKIA" + b"Q7RZ3NV2LKX4WB6P"  # made up; split so secret scanners do not flag it
    leak = fileset.files_package({"files/app.yaml": b"timeout: 10\naws_key: " + fake_key + b"\n"})
    grade = run_review("files", leak, old, "n", ScriptedJudge("pass"))
    assert "secrets" in failed_ids(grade) and "AKIAQ7" not in json.dumps(grade.checks)
    bad_json = fileset.files_package({"files/a.json": b"{oops"})
    assert "text" in failed_ids(run_review("files", bad_json, None, "n", ScriptedJudge("pass")))
    big = fileset.files_package({"files/app.yaml": b"timeout: 30\n", "files/blob.bin": bytes(range(256)) * 4})
    material = asyncio.run(collect("files", FilesReader(big), FilesReader(old), "timeout 30"))
    assert "-timeout: 10" in material.context.bundle and "+timeout: 30" in material.context.bundle
    assert "files/blob.bin (binary" in material.context.bundle


# ------------------------------------------------------------- rules judge --
def test_rules_judge_on_each_kind():
    rules = RuleJudge()
    c1, c2, c3 = (ctr.container_files(v, SIZE) for v in (1, 2, 3))
    assert run_review("container", c2, c1, ctr.NOTES[2], rules).verdict == "pass"
    bad = run_review("container", c3, c2, ctr.NOTES[3], rules)
    assert bad.verdict == "fail" and {"build_steps", "exposure"} <= failed_ids(bad)
    i1, i2, i3 = (imageset.image_files(v) for v in (1, 2, 3))
    # The rules judge cannot see pictures: swapped pictures pass. The stand-in vision reader fails them.
    assert run_review("images", i3, i2, imageset.NOTES[3], rules).verdict == "pass"
    seen = run_review("images", i3, i2, imageset.NOTES[3], StandInJudge())
    assert seen.verdict == "fail" and failed_ids(seen) == {"SKU-105", "SKU-106"}
    assert run_review("images", i2, i1, imageset.NOTES[2], StandInJudge()).verdict == "pass"
    f1 = fileset.files_package({"files/app.yaml": b"timeout: 10\nverify_tls: true\n"})
    f2 = fileset.files_package({"files/app.yaml": b"timeout: 30\nverify_tls: false\n"})
    off = run_review("files", f2, f1, "tăng timeout lên 30", rules)
    assert off.verdict == "fail" and failed_ids(off) == {"safe_settings"}


def test_stand_in_vision_gives_no_verdict_on_pictures_it_cannot_read():
    files = imageset.bundle_files([{"file": "images/a.png", "sku": "A", "title": "A",
                                    "description": "a red mug on a table"}],
                                  {"images/a.png": pictogram("tròn", "đỏ", 1)})
    with pytest.raises(JudgeUnavailable):
        run_review("images", files, None, "n", StandInJudge())


def test_e9_rules_numbers_for_the_package_corpora():
    containers = asyncio.run(judge_eval.measure_kind("container"))
    assert (containers["correct"], containers["total"]) == (10, 12)
    assert set(containers["false_pass"]) == {"c-debug", "c-ghi-chu-lech"} and not containers["false_fail"]
    images = asyncio.run(judge_eval.measure_kind("images"))
    assert (images["correct"], images["total"]) == (4, 8)
    assert set(images["false_pass"]) == {"i-trao-anh", "i-sai-mau", "i-sai-so-luong", "i-sai-hinh"}
    assert next(r for r in images["rows"] if r["variant"] == "i-anh-trang")["decided_by"] == "hard_checks"


# ------------------------------------------------------------ validator --
async def kind_v1(cluster, kind):
    await cluster.wait_leader()
    await cluster.wait_groups()
    await cluster.publish(cluster.demo_package(1, SIZE, kind=kind), approve=True,
                          notes=release_notes(kind, 1))
    await cluster.wait_active(1)
    await cluster.wait_gateways(1)


def test_validator_dispatches_on_the_descriptor_with_a_scripted_judge(run):
    async def scenario():
        judge = ScriptedJudge("pass")
        cluster = await SimCluster(small_spec(), judge=judge).start()
        signed = []
        original = cluster.validator.signer.sign

        def capture(kind, doc):
            signed.append(dict(doc))
            return original(kind, doc)

        cluster.validator.signer.sign = capture
        await kind_v1(cluster, "container")
        await cluster.publish(cluster.demo_package(2, SIZE, kind="container"), notes=ctr.NOTES[2])
        await traffic_until(cluster, lambda: all(p.active == 2 for p in cluster.peers.values()), 40)
        judge.verdict = "fail"
        await cluster.publish(cluster.demo_package(3, SIZE, kind="container"), notes=ctr.NOTES[3])
        await traffic_until(cluster, lambda: 3 in cluster.state().deaths, 40)
        status = cluster.validator.status()
        reply = await cluster.ask("hello")
        await cluster.stop()
        return signed, status, judge.calls, reply

    signed, status, calls, reply = run(scenario(), timeout=120)
    docs = {d["version"]: d for d in signed if d.get("version") in (2, 3)}
    assert docs[2]["package_kind"] == "container" and docs[2]["verdict"] == "pass"
    assert docs[2]["cases_digest"] == spec_digest("container")
    assert docs[3]["verdict"] == "fail" and docs[3]["decided_by"] == "judge"
    # one review per graded version (the validator may also grade v1 before the operator's
    # approval lands; Raft keeps the first decision); the trial room is never asked
    assert calls == len({d["version"] for d in signed})
    decided = status["decided"]["2"]
    assert decided["kind"] == "container"
    assert {c["by"] for c in decided["checks"]} == {"hard_checks", "judge"}
    assert {c["id"] for c in decided["checks"]} >= {"digests", "user", "notes_match", "healthcheck"}
    assert status["eval"]["2"]["kind"] == "container" and status["eval"]["2"]["checks"]
    assert reply.answer == "container v2 đang chạy"


@pytest.mark.parametrize("kind", ["container", "images"])
def test_a_full_sim_release_of_each_kind(run, kind):
    """Default (sim) judge: the good update becomes current, the bad one is revoked; I1-I6 hold."""
    async def scenario():
        cluster = await SimCluster(small_spec()).start()
        await kind_v1(cluster, kind)
        await cluster.publish(cluster.demo_package(2, SIZE, kind=kind), notes=release_notes(kind, 2))
        await traffic_until(cluster, lambda: all(p.active == 2 for p in cluster.peers.values()), 40)
        await cluster.publish(cluster.demo_package(3, SIZE, kind=kind), notes=release_notes(kind, 3))
        await traffic_until(cluster, lambda: 3 in cluster.state().deaths, 40)
        await cluster.wait_for(lambda: all(3 not in p.app.loaded() for p in cluster.peers.values() if p.app),
                               20, "trial unload")
        await cluster.wait_for(lambda: revocation_done(cluster, 3), 20, "v3 chunks dropped")
        await cluster.snapshot_all()
        report = check(cluster.events(), cluster.spec.trial_group)
        state = cluster.state()
        status = cluster.validator.status()
        await cluster.stop()
        return report, state, status

    report, state, status = run(scenario(), timeout=150)
    assert state.current == 2 and 3 in state.deaths
    assert report.ok(), [f.message for f in report.findings]
    bad = status["decided"]["3"]
    assert bad["verdict"] == "fail" and bad["decided_by"] == "judge"
    assert all(c["pass"] for c in bad["checks"] if c["by"] == "hard_checks")


def test_block_judge_fault_applies_to_reviews(run):
    async def scenario():
        cluster = await SimCluster(small_spec()).start()
        await kind_v1(cluster, "images")
        cluster.block_judge(True)
        await cluster.publish(cluster.demo_package(2, SIZE, kind="images"), notes=imageset.NOTES[2])
        await asyncio.sleep(2.0)
        state = cluster.state()
        stage = cluster.validator.status()["eval"]["2"]["stage"]
        blocked = (state.trial, state.current, 2 in state.approvals)
        cluster.block_judge(False)
        await traffic_until(cluster, lambda: all(p.active == 2 for p in cluster.peers.values()), 40)
        await cluster.stop()
        return blocked, stage

    blocked, stage = run(scenario(), timeout=120)
    assert blocked == (2, 1, False) and stage == "no_verdict"


def test_a_model_fleet_accepts_a_files_release(run):
    async def scenario():
        cluster = await SimCluster(small_spec()).start()
        await cluster.wait_leader()
        await cluster.wait_groups()
        await cluster.publish(cluster.demo_package(1, WEIGHTS), approve=True, notes="first release")
        await cluster.wait_active(1)
        files = fileset.files_package({"files/app.yaml": b"timeout: 30\n"})
        await cluster.publish(package_from_bytes(2, "v2", files, cluster.spec.chunk_size),
                              notes="cấu hình app.yaml: timeout 30")
        await traffic_until(cluster, lambda: all(p.active == 2 for p in cluster.peers.values()), 40)
        await cluster.wait_gateways(2)
        reply = await cluster.ask("hello")
        await asyncio.sleep(1.0)
        await cluster.snapshot_all()
        report = check(cluster.events(), cluster.spec.trial_group)
        status = cluster.validator.status()
        await cluster.stop()
        return reply, report, status

    reply, report, status = run(scenario(), timeout=120)
    assert reply.answer == "files v2 đang chạy"
    assert report.ok(), [f.message for f in report.findings]
    assert status["decided"]["2"]["kind"] == "files"


# ------------------------------------------------------------------ upload --
def docker_save(config: dict, layers: list[bytes], tag: str = "demo/app:1.2") -> bytes:
    config_bytes = json.dumps(config).encode()
    config_name = hashlib.sha256(config_bytes).hexdigest() + ".json"
    members = [(config_name, config_bytes)]
    members += [(f"l{i}/layer.tar", layer) for i, layer in enumerate(layers)]
    names = [f"l{i}/layer.tar" for i in range(len(layers))]
    manifest = [{"Config": config_name, "RepoTags": [tag], "Layers": names}]
    members.append(("manifest.json", json.dumps(manifest).encode()))
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w") as tar:
        for name, data in members:
            info = tarfile.TarInfo(name)
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
    return out.getvalue()


def tiny_layer() -> bytes:
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w") as tar:
        info = tarfile.TarInfo("app/run.sh")
        info.size = 5
        tar.addfile(info, io.BytesIO(b"echo\n"))
    return out.getvalue()


def test_upload_builder_detects_kinds_and_converts_docker_save():
    tar = docker_save(ctr.release_config(1), [tiny_layer()])
    assert file_kind("app.tar", tar) == "container"
    assert file_kind("a.png", pictogram("sao", "đỏ", 2)) == "images"
    assert file_kind("notes.txt", b"hello") == "files"
    assert detect({"a": "container", "b": "files"}) == "files" and detect({}) is None
    assert check_name(" .env ") == ".env"
    for bad in ("..", "a/b", "a\\b", "x" * 200, "a:b", ""):
        with pytest.raises(UploadError):
            check_name(bad)
    kind, files = build_package({"app.tar": tar})
    assert kind == "container" and files[DESCRIPTOR_FILE]
    assert ctr.CONFIG_FILE in files and "image/layers/0.tar" in files
    grade = run_review("container", files, None, "shop-api 1.0.0", RuleJudge())
    assert grade.verdict == "pass", grade.reason
    with pytest.raises(UploadError):
        build_package({"a.png": pictogram("sao", "đỏ", 2)})  # a picture needs a description
    kind, files = build_package({"a.png": pictogram("sao", "đỏ", 2)},
                                descriptions={"a.png": "2 hình sao màu đỏ"})
    assert kind == "images" and json.loads(files[imageset.CATALOG_FILE])[0]["sku"] == "a"
    kind, files = build_package({"a.png": pictogram("sao", "đỏ", 2)}, kind="files")
    assert kind == "files" and "files/a.png" in files
    with pytest.raises(UploadError):
        build_package({"x.txt": b"x"}, kind="container")
    broken = docker_save(ctr.release_config(1), [tiny_layer()])
    broken = broken.replace(b'"Layers": ["l0/layer.tar"]', b'"Layers": ["l9/layer.tar"]')
    with pytest.raises(UploadError):
        build_package({"app.tar": broken}, kind="container")


def test_claude_review_pins_item_ids_and_names_a_mismatch():
    """No network: the schema sent for a review allows only the asked ids (enum), and a reply
    that names another id voids the run with the ids in the reason."""
    from types import SimpleNamespace

    from fleetcast.judge import ClaudeJudge, ReviewContext, ReviewItem

    def reply(rows):
        text = json.dumps({"items": rows})
        return SimpleNamespace(stop_reason="end_turn", content=[SimpleNamespace(type="text", text=text)])

    class Messages:
        def __init__(self, replies):
            self.replies, self.calls = list(replies), []

        async def create(self, **kwargs):
            self.calls.append(kwargs)
            return self.replies.pop(0)

    items = [ReviewItem("SKU-101", "SKU-101: Huy hiệu", "Does the picture match?", "Title: x",
                        pictogram("tròn", "đỏ", 1), "image/png"),
             ReviewItem("SKU-103", "SKU-103: Cờ", "Does the picture match?", "Title: y",
                        pictogram("tam giác", "xanh lá", 2), "image/png")]
    good = [{"id": "SKU-101", "pass": True, "why": "khớp"}, {"id": "SKU-103", "pass": True, "why": "khớp"}]
    judge = ClaudeJudge(model="claude-haiku-5-5", max_retries=0)
    judge._client = SimpleNamespace(messages=Messages([reply(good), reply(good)]))
    marks = asyncio.run(judge.review("images", items, ReviewContext(notes="đổi tên")))
    assert [m.passed for m in marks] == [True, True]
    for call in judge._client.messages.calls:
        schema = call["output_config"]["format"]["schema"]
        assert schema["properties"]["items"]["items"]["properties"]["id"]["enum"] == ["SKU-101", "SKU-103"]

    bad = [{"id": "SKU-101: Huy hiệu", "pass": True, "why": "khớp"}, good[1]]
    judge = ClaudeJudge(model="claude-haiku-5-5", max_retries=0)
    judge._client = SimpleNamespace(messages=Messages([reply(bad), reply(good)]))
    with pytest.raises(JudgeUnavailable, match=r"missing \['SKU-101'\].*unexpected"):
        asyncio.run(judge.review("images", items, ReviewContext(notes="đổi tên")))
