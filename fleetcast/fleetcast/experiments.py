"""Experiments E1-E9 on the simulator: one command writes CSV, SVG and a summary.

    python -m fleetcast experiment all --out runs/
    python -m fleetcast experiment E2 --out runs/ --quick
    python -m fleetcast experiment all --out runs-relay/ --relay   # every FleetCast run in relay mode
    python -m fleetcast experiment E4 --out runs-apps/ --apps all  # every machine runs the assistant

Every run uses the same code as the containers, on SimNetwork, with each
node's upload limited in code (rate.py). Sizes and rates are scaled down from
the spec so a laptop finishes in minutes; each table gives the scale and the
value expected from the formula next to the measured one.
"""

from __future__ import annotations

import asyncio
import csv
import importlib
import inspect
import json
import math
import statistics
import time
import traceback
from collections import Counter
from pathlib import Path
from typing import Any

from fleetcast import charts
from fleetcast.checker import check
from fleetcast.cluster import SimCluster
from fleetcast.config import MIB, Timing, demo_spec
from fleetcast.demo_data import QUESTIONS, demo_files
from fleetcast.net.base import NetError, RemoteError
from fleetcast.package import delta_bytes, package_from_bytes
from fleetcast.peer import ORIGIN
from fleetcast.scenarios import bug_matrix, release_v1, release_v2, run_story, traffic_until

CHUNK = 64 * 1024
# Slower background chatter so 48 machines in one process stay responsive.
BIG_SWARM = {"heartbeat": 0.25, "have_flush": 0.05, "sync_interval": 0.5, "report_interval": 0.5}
# `experiment --relay`: every FleetCast cluster below runs in relay mode (ClusterSpec.relay).
RELAY = False
# `experiment --apps all|last|none`: which machines run the assistant in the fleets with the
# assistant (fault_spec: E4-E6). The light fleets (light_spec) never run it.
APPS = "last"


def swarm_timing() -> dict[str, float]:
    """BIG_SWARM restricted to the fields Timing still has."""
    return {k: v for k, v in BIG_SWARM.items() if k in Timing.__dataclass_fields__}


# ------------------------------------------------------------------ helpers --
def light_spec(rooms: tuple[str, ...], per_room: int, **extra: Any):
    """'Máy nhẹ': no application, no gateways; only distribution."""
    extra.setdefault("relay", RELAY)
    return demo_spec(rooms=rooms, per_room=per_room, gateways=0, app_last=False,
                     timing="fast", chunk_size=CHUNK, **extra)


class Recorder:
    """Per-event counters fed by a sink subscription (cheaper than rescanning the log)."""

    def __init__(self, cluster: SimCluster):
        self.peers = {p.id for p in cluster.spec.peers()}
        self.complete: dict[int, dict[str, float]] = {}
        self.origin_bytes = 0
        self.peer_stored = 0
        self.p2p_bytes = 0
        self.stored_from: list[tuple[float, str, str]] = []  # (ts, node, source)
        self.relay_fetches = 0
        self.fallbacks: Counter[str] = Counter()  # relay_fallback events by reason
        # Per origin node: bytes it sent to the machines, Origin/GetChunk calls it got, and how
        # many of those it answered NOT_FOUND (the reader then asks the next node).
        self.origin_ids = list(cluster.spec.origin_ids())
        self.served_by: Counter[str] = Counter()
        self.origin_gets: Counter[str] = Counter()
        self.not_found: Counter[str] = Counter()
        cluster.sink.subscribers.append(self.on_event)
        inner = cluster.net.call

        async def counted_call(src, dst, method, request, timeout):
            if method != "Origin/GetChunk" or dst not in self.origin_ids:
                return await inner(src, dst, method, request, timeout)
            self.origin_gets[dst] += 1
            try:
                return await inner(src, dst, method, request, timeout)
            except RemoteError as exc:
                if exc.code == "NOT_FOUND":
                    self.not_found[dst] += 1
                raise

        cluster.net.call = counted_call

    def on_event(self, event: dict[str, Any]) -> None:
        kind = event["ev"]
        if kind == "version_complete":
            for version in event["versions"]:
                self.complete.setdefault(int(version), {}).setdefault(event["node"], event["ts"] / 1000)
        elif kind == "chunk_served" and event["to"] in self.peers:  # not origin-to-origin repair
            self.origin_bytes += event["bytes"]
            self.served_by[event["node"]] += event["bytes"]
        elif kind == "relay_fetch":
            self.relay_fetches += 1
        elif kind == "relay_fallback":
            self.fallbacks[event["reason"]] += 1
        elif kind == "chunk_stored" and event["node"] in self.peers:
            self.peer_stored += event["bytes"]
            if event["source"] != ORIGIN:
                self.p2p_bytes += event["bytes"]
            self.stored_from.append((event["ts"] / 1000, event["node"], event["source"]))


async def wait_complete(cluster: SimCluster, version: int, timeout: float) -> None:
    await cluster.wait_for(lambda: all(p.complete(version) for p in cluster.peers.values()),
                           timeout, f"every machine holding v{version}")


def write_csv(path: Path, rows: list[dict[str, Any]]) -> None:
    if not rows:
        return
    fields: list[str] = []
    for row in rows:
        fields += [k for k in row if k not in fields]
    with path.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.DictWriter(handle, fieldnames=fields)
        writer.writeheader()
        writer.writerows(rows)


def md_table(rows: list[dict[str, Any]], columns: list[str]) -> str:
    def cell(value: Any) -> str:
        if isinstance(value, float):
            return f"{value:.3g}" if abs(value) < 1000 else f"{value:.0f}"
        return str(value)

    lines = ["| " + " | ".join(columns) + " |", "|" + "---|" * len(columns)]
    lines += ["| " + " | ".join(cell(row.get(c, "")) for c in columns) + " |" for row in rows]
    return "\n".join(lines)


async def checked_stop(cluster: SimCluster) -> bool:
    await cluster.snapshot_all()
    report = check(cluster.events(), cluster.spec.trial_group)
    await cluster.stop()
    return report.ok()


# ------------------------------------------------------------- fleet runs --
SITES = ("A", "B", "C")
NAMES = {"direct": "Tải thẳng", "flat": "P2P phẳng", "fleetcast": "FleetCast",
         "fleetcast-relay": "FleetCast relay"}
COLORS = {"direct": charts.SERIES4[0], "flat": charts.SERIES4[1], "fleetcast": charts.SERIES4[2],
          "fleetcast-relay": charts.SERIES4[3]}


def fleet_modes() -> list[str]:
    """With --relay the plain FleetCast line would be the relay line too: keep one."""
    return [m for m in NAMES if not (RELAY and m == "fleetcast")]


def fallback_text(counts: Counter) -> str:
    return ", ".join(f"{reason} {n}" for reason, n in sorted(counts.items())) or "0"


def fleet_spec(mode: str, n: int, **common: Any):
    """The same n machines in the same 3 physical sites A, B, C, organised three ways.

    direct: every machine downloads from the origin. flat: one swarm of n (any
    machine may fetch from any other, across sites). fleetcast: one room per site.
    fleetcast-relay: the same rooms, chunks relayed between room leaders.
    """
    if mode == "fleetcast-relay":
        return light_spec(SITES, n // len(SITES), relay=True, **common)
    if mode != "flat":
        return light_spec(SITES, n // len(SITES), direct=mode == "direct", **common)
    spec = light_spec(("F",), n, flat=True, trial_group="F", **common)
    for i, node in enumerate(spec.groups["F"]):
        node.site = SITES[i * len(SITES) // n]
    return spec


def configure_sites(cluster: SimCluster) -> None:
    """Tell the network which site each node sits in (unless SimCluster already did)."""
    if not cluster.net.site_of:
        spec = cluster.spec
        cluster.net.configure_sites({node.id: spec.site_of(node.id) for node in spec.all_nodes()},
                                    spec.inter_room_rate)


async def launch(spec, seed: int) -> tuple[SimCluster, Recorder]:
    cluster = SimCluster(spec, seed=seed)
    configure_sites(cluster)
    await cluster.start(with_gateways=False)
    rec = Recorder(cluster)
    await cluster.wait_leader()
    await cluster.wait_groups(timeout=30)
    return cluster, rec


async def release_once(cluster: SimCluster, size: int, timeout: float) -> dict[str, Any]:
    """Publish v1 and wait for every machine; count only the bytes of this release."""
    net = cluster.net
    package = package_from_bytes(1, "v1", demo_files(1, size, CHUNK), CHUNK)
    data0, all0 = net.cross_room_data_bytes, net.cross_room_bytes
    t0 = time.time()
    await cluster.publish(package, approve=True)
    # Where the upload placed the chunks (before any repair copy could run).
    held = {o: sum(cluster.origins[o].blobs.has(d) for d in package.hashes)
            for o in cluster.spec.origin_ids() if o in cluster.origins}
    await wait_complete(cluster, 1, timeout)
    return {"t0": t0, "total": package.manifest["total_bytes"],
            "cross_room": net.cross_room_data_bytes - data0,
            "cross_room_all": net.cross_room_bytes - all0,
            "chunks": len(package.hashes), "held": held}


# ----------------------------------------------------------------------- E1 --
async def e1(out: Path, quick: bool) -> dict[str, Any]:
    """Origin egress and bytes between rooms as the fleet grows: direct, flat P2P, rooms."""
    machines = [12, 24] if quick else [12, 24, 48]
    size = 1 * MIB if quick else 2 * MIB
    peer_rate = 6 * MIB
    origin_rate = peer_rate * 2 / 3  # per origin node: 12 MiB/s in total
    rooms = len(SITES)
    rows = []
    for n in machines:
        for mode in fleet_modes():
            spec = fleet_spec(mode, n, peer_rate=peer_rate, origin_rate=origin_rate,
                              timing_overrides=swarm_timing())
            cluster, rec = await launch(spec, seed=n)
            run = await release_once(cluster, size, timeout=180)
            finish = max(rec.complete[1].values()) - run["t0"]
            await cluster.stop()
            total = run["total"]
            copies = rec.origin_bytes / total
            rows.append({
                "mode": mode, "machines": n, "file_bytes": total,
                "origin_bytes": rec.origin_bytes, "origin_copies": round(copies, 2),
                "expected_origin_copies": {"direct": n, "fleetcast": 1 if RELAY else rooms,
                                           "fleetcast-relay": 1}.get(mode, ">=1"),
                "p2p_bytes": rec.p2p_bytes,
                "cross_room_bytes": run["cross_room"],
                "cross_room_copies": round(run["cross_room"] / total, 2),
                "expected_cross_room_copies": (
                    round(2 / 3 * (n - copies), 1) if mode == "flat"
                    else rooms - 1 if mode == "fleetcast-relay" or (RELAY and mode == "fleetcast")
                    else 0),
                "cross_room_all_bytes": run["cross_room_all"],
                "relay_fetches": rec.relay_fetches,
                "relay_fallbacks": sum(rec.fallbacks.values()),
                "fallback_reasons": fallback_text(rec.fallbacks),
                "finish_s": round(finish, 3),
                "chunks": run["chunks"],
                **{f"held_{o}": run["held"].get(o, 0) for o in rec.origin_ids},
                **{f"sent_bytes_{o}": rec.served_by[o] for o in rec.origin_ids},
                **{f"getchunk_{o}": rec.origin_gets[o] for o in rec.origin_ids},
                "not_found": sum(rec.not_found.values()),
                "origin_held": "/".join(str(run["held"].get(o, 0)) for o in rec.origin_ids),
                "origin_sent_mib": "/".join(f"{rec.served_by[o] / MIB:.2f}" for o in rec.origin_ids),
            })
            print(f"  E1 {mode:15} n={n:2}: origin copies {copies:5.2f}, cross-room copies "
                  f"{run['cross_room'] / total:5.2f}, fallbacks {fallback_text(rec.fallbacks)}, "
                  f"finish {finish:.2f}s, held {rows[-1]['origin_held']} of {run['chunks']}, "
                  f"sent MiB {rows[-1]['origin_sent_mib']}, NOT_FOUND {rows[-1]['not_found']}",
                  flush=True)
    write_csv(out / "e1_origin_egress.csv", rows)
    subtitle = (f"Dữ liệu mô phỏng · gói {size // MIB} MiB · 3 phòng A, B, C · "
                f"mỗi máy gửi {peer_rate // MIB} MiB/s, kho gốc {3 * origin_rate / MIB:.0f} MiB/s "
                f"(3 node × {origin_rate / MIB:g} MiB/s)")
    modes = fleet_modes()
    colors = [COLORS[m] for m in modes]
    charts.line_chart(
        out / "e1_origin_egress.svg",
        "E1 · Byte ra từ kho gốc khi số máy tăng",
        subtitle, "số máy", "bản (× kích thước gói)",
        {NAMES[m]: [(r["machines"], r["origin_copies"]) for r in rows if r["mode"] == m] for m in modes},
        colors=colors,
    )
    charts.line_chart(
        out / "e1_cross_room.svg",
        "E1 · Byte khối đi giữa các phòng khi số máy tăng",
        subtitle, "số máy", "bản (× kích thước gói)",
        {NAMES[m]: [(r["machines"], r["cross_room_copies"]) for r in rows if r["mode"] == m]
         for m in modes},
        colors=colors,
    )
    notes = (
        "Ước lượng: tải thẳng = n bản từ kho gốc, 0 giữa phòng; FleetCast = 3 bản từ kho gốc "
        "(1/phòng), 0 giữa phòng; FleetCast relay = 1 bản từ kho gốc, G − 1 = 2 bản giữa phòng "
        "(mỗi khối vào mỗi phòng khác đúng 1 lần, từ trưởng nhóm phòng nhà); P2P phẳng = ít nhất "
        "1 bản từ kho gốc, và nếu chọn nguồn đều thì khoảng 2/3 × (n − bản từ kho gốc) bản đi giữa "
        "phòng. `origin_copies` = byte kho gốc gửi cho các máy / cỡ gói. `cross_room_copies` chỉ "
        "tính khối dữ liệu; `cross_room_all_bytes` (trong CSV) gồm cả tin điều khiển. "
        "`relay_fallbacks` = số lần trưởng nhóm phải lấy khối của phòng khác thẳng từ kho gốc "
        "(lý do trong cột `fallback_reasons` của CSV). `origin_rate` trong spec là giới hạn của "
        f"**từng node** kho gốc ({origin_rate / MIB:g} MiB/s); cả kho 3 node là "
        f"{3 * origin_rate / MIB:g} MiB/s. `origin_held` = số khối của gói mỗi node kho "
        "(origin-1/2/3) giữ ngay sau khi tải lên; `origin_sent_mib` = MiB mỗi node kho gửi cho các "
        "máy; `not_found` = số lần `Origin/GetChunk` hỏi trúng node không có khối."
    )
    return {"rows": rows, "table": md_table(rows, [
        "mode", "machines", "origin_copies", "expected_origin_copies", "cross_room_copies",
        "expected_cross_room_copies", "relay_fallbacks", "finish_s", "origin_held",
        "origin_sent_mib", "not_found"]) + "\n\n" + notes}


# ----------------------------------------------------------------------- E2 --
async def e2(out: Path, quick: bool) -> dict[str, Any]:
    """Time until the whole fleet holds the file (CDF), with and without a limited link between rooms."""
    n = 30
    size = 4 * MIB if quick else 8 * MIB
    origin_total, peer_rate = 10 * MIB, 5 * MIB
    link = peer_rate  # each room's shared link to the other rooms: one machine's upload
    scale = (512 / 20) / ((size / MIB) / (origin_total / MIB))  # spec seconds per sim second
    expected_direct = n * size / origin_total
    bound_p2p = max(size / origin_total, n * size / (origin_total + n * peer_rate))
    bound_fleetcast = max(3 * size / origin_total, bound_p2p)
    # with the link, each of the 3 rooms still needs S from outside: R_o + 3 x link in total
    bound_flat_link = max(bound_p2p, 3 * size / (origin_total + 3 * link))
    # Relay: the origin sends one copy (S/R_o); a machine downloads S (S/R_p); each room
    # leader is the only way into its room, so its upload carries S to its room plus
    # (G - 1)·S/G of its home chunks to the other leaders; with a room link R_x those
    # (G - 1)·S/G also leave the room over that link.
    rooms = len(SITES)
    relay_out = (rooms - 1) * size / rooms

    def bound_relay(limit: float) -> float:
        terms = [bound_p2p, size / origin_total, size / peer_rate, (size + relay_out) / peer_rate]
        if limit:
            terms.append(relay_out / limit)
        return max(terms)

    bounds = {("direct", 0.0): expected_direct, ("flat", 0.0): bound_p2p,
              ("fleetcast", 0.0): bound_fleetcast, ("fleetcast-relay", 0.0): bound_relay(0.0),
              ("flat", link): bound_flat_link, ("fleetcast", link): bound_fleetcast,
              ("fleetcast-relay", link): bound_relay(link)}
    if RELAY:  # the plain FleetCast line would be the relay line too
        bounds = {key: value for key, value in bounds.items() if key[0] != "fleetcast"}
    rows, cdf = [], {}
    for mode, limit in bounds:
        spec = fleet_spec(mode, n, peer_rate=peer_rate, origin_rate=origin_total / 3,
                          inter_room_rate=limit, timing_overrides=swarm_timing())
        cluster, rec = await launch(spec, seed=2)
        run = await release_once(cluster, size, timeout=expected_direct * 4 + 30)
        await cluster.stop()
        times = sorted(t - run["t0"] for t in rec.complete[1].values())
        cdf[(mode, limit)] = [(0.0, 0.0)] + [(t, (i + 1) / len(times)) for i, t in enumerate(times)]
        total = run["total"]
        row = {
            "mode": mode, "room_link_mibps": round(limit / MIB, 2), "machines": n,
            "file_bytes": total,
            "p50_s": round(statistics.median(times), 3), "max_s": round(times[-1], 3),
            "max_s_spec_scale": round(times[-1] * scale, 1),
            "origin_copies": round(rec.origin_bytes / total, 2),
            "cross_room_copies": round(run["cross_room"] / total, 2),
            "relay_fallbacks": sum(rec.fallbacks.values()),
            "fallback_reasons": fallback_text(rec.fallbacks),
            "formula_s": round(bounds[(mode, limit)], 2),
        }
        rows.append(row)
        print(f"  E2 {mode:15} link {row['room_link_mibps']:g} MiB/s: p50 {row['p50_s']:.2f}s "
              f"max {row['max_s']:.2f}s origin copies {row['origin_copies']:.2f} cross-room copies "
              f"{row['cross_room_copies']:.2f} fallbacks {row['fallback_reasons']}", flush=True)
        write_csv(out / f"e2_cdf_{mode}{'_link' if limit else ''}.csv",
                  [{"seconds": round(t, 4), "fraction_done": f} for t, f in cdf[(mode, limit)]])
    write_csv(out / "e2_fleet_finish.csv", rows)
    base = (f"Dữ liệu mô phỏng · {n} máy, 3 phòng · gói {size // MIB} MiB · kho gốc "
            f"{origin_total // MIB} MiB/s cả kho (3 node) · mỗi máy gửi {peer_rate // MIB} MiB/s · "
            f"1 s mô phỏng ≈ {scale:.0f} s cấu hình đề")
    modes = [m for m in fleet_modes() if (m, 0.0) in bounds]
    references = [("tải thẳng (lý thuyết)", expected_direct), ("cận dưới P2P", bound_p2p)]
    if "fleetcast" in modes:
        references.append(("cận dưới FleetCast", bound_fleetcast))
    references.append(("cận dưới relay", bound_relay(0.0)))
    charts.line_chart(
        out / "e2_fleet_finish_cdf.svg",
        "E2 · Thời gian cả đội nhận xong gói (CDF), mạng giữa phòng không giới hạn",
        base, "giây từ lúc phát", "tỉ lệ máy đã xong",
        {NAMES[m]: cdf[(m, 0.0)] for m in modes}, step=True,
        x_references=references,
        fmt=lambda v: f"{v:.0%}", colors=[COLORS[m] for m in modes],
    )
    limited = [m for m in ("flat", "fleetcast", "fleetcast-relay") if (m, link) in bounds]
    link_refs = [("cận dưới P2P phẳng", bound_flat_link)]
    if "fleetcast" in limited:
        link_refs.append(("cận dưới FleetCast", bound_fleetcast))
    link_refs.append(("cận dưới relay", bound_relay(link)))
    charts.line_chart(
        out / "e2_room_link_cdf.svg",
        f"E2 · CDF khi mỗi phòng chỉ gửi ra ngoài {link // MIB} MiB/s",
        base, "giây từ lúc phát", "tỉ lệ máy đã xong",
        {NAMES[m]: cdf[(m, link)] for m in limited}, step=True,
        x_references=link_refs,
        fmt=lambda v: f"{v:.0%}", colors=[COLORS[m] for m in limited],
    )
    charts.bar_chart(
        out / "e2_cross_room.svg", "E2 · Byte khối đi giữa các phòng", base, "bản (× kích thước gói)",
        ["không giới hạn", f"giới hạn {link // MIB} MiB/s"],
        {NAMES[m]: [next(r["cross_room_copies"] for r in rows
                         if r["mode"] == m and r["room_link_mibps"] == round(lim / MIB, 2))
                    for lim in (0.0, link)] for m in limited},
        fmt=lambda v: f"{v:.1f}", colors=[COLORS[m] for m in limited],
    )
    notes = (
        f"**`origin_rate` tính theo từng node kho gốc.** Spec của E2 đặt `origin_rate` = "
        f"{origin_total / 3 / MIB:.2f} MiB/s cho **mỗi** node; kho có 3 node nên R_o trong mọi công "
        f"thức dưới đây là của **cả kho** = {origin_total // MIB} MiB/s. R_p = {peer_rate // MIB} "
        f"MiB/s là giới hạn gửi của mỗi máy, S = {size // MIB} MiB, N = {n} máy, G = {rooms} phòng, "
        f"R_x = {link // MIB} MiB/s là đường ra của mỗi phòng khi có giới hạn.\n\n"
        "`formula_s`: tải thẳng = N·S/R_o; P2P = max(S/R_o, N·S/(R_o + N·R_p)); "
        "FleetCast = max(3S/R_o, cận P2P) vì kho gốc gửi 1 bản cho mỗi phòng; P2P phẳng có giới hạn "
        "đường giữa phòng R_x = max(cận P2P, 3S/(R_o + 3R_x)); FleetCast relay = max(cận P2P, S/R_o, "
        "S/R_p, (S + (G − 1)·S/G)/R_p, và khi có giới hạn (G − 1)·S/G/R_x): kho gửi 1 bản; mỗi máy "
        "tải về S; trưởng nhóm là đường duy nhất vào phòng nên phải gửi S vào phòng, cộng "
        "(G − 1)·S/G khối của phòng nhà cho các trưởng nhóm khác. Các số đều là cận dưới, trừ tải "
        "thẳng. `relay_fallbacks`: số lần trưởng nhóm lấy khối của phòng khác thẳng từ kho gốc "
        "(lý do ở cột `fallback_reasons` của CSV)."
    )
    return {
        "rows": rows,
        "table": md_table(rows, ["mode", "room_link_mibps", "p50_s", "max_s", "max_s_spec_scale",
                                 "origin_copies", "cross_room_copies", "relay_fallbacks",
                                 "formula_s"]) + "\n\n" + notes,
        "scale": scale,
    }


# ----------------------------------------------------------------------- E3 --
def changed_package(version: int, size: int, changed: int):
    files = demo_files(version, size, CHUNK)
    weights = bytearray(files["model/weights.bin"])
    chunks = math.ceil(len(weights) / CHUNK)
    for i in sorted({round(j * chunks / changed) for j in range(changed)} if changed else ()):
        weights[min(i, chunks - 1) * CHUNK] ^= 0xFF
    files["model/weights.bin"] = bytes(weights)
    return package_from_bytes(version, f"v{version}", files, CHUNK)


async def e3(out: Path, quick: bool) -> dict[str, Any]:
    """Bytes fetched for v2 when only k chunks differ from v1."""
    size = 2 * MIB if quick else 4 * MIB
    total_chunks = size // CHUNK
    ks = [0, 1, 8, total_chunks] if quick else [0, 1, 4, 16, total_chunks // 2, total_chunks]
    rows = []
    for k in ks:
        cluster = await SimCluster(light_spec(("A", "B", "C"), 4), seed=3).start(with_gateways=False)
        rec = Recorder(cluster)
        await cluster.wait_leader()
        await cluster.wait_groups()
        v1 = package_from_bytes(1, "v1", demo_files(1, size, CHUNK), CHUNK)
        await cluster.publish(v1, approve=True)
        await wait_complete(cluster, 1, 60)
        before_peer, before_origin = rec.peer_stored, rec.origin_bytes
        v2 = changed_package(2, size, k)
        await cluster.publish(v2, approve=True)
        await wait_complete(cluster, 2, 60)
        await cluster.wait_active(2)
        ok = await checked_stop(cluster)
        expected = delta_bytes(v1.manifest, v2.manifest)
        per_machine = (rec.peer_stored - before_peer) / len(cluster.spec.peers())
        rows.append({
            "changed_chunks": k, "package_bytes": v2.manifest["total_bytes"],
            "expected_per_machine": expected, "measured_per_machine": per_machine,
            "origin_bytes": rec.origin_bytes - before_origin,
            "expected_origin": (1 if RELAY else 3) * expected,
            "invariants_ok": ok,
        })
        print(f"  E3 k={k:3}: per machine {per_machine / 1024:.0f} KiB "
              f"(expected {expected / 1024:.0f} KiB)", flush=True)
    write_csv(out / "e3_delta.csv", rows)
    charts.line_chart(
        out / "e3_delta.svg",
        "E3 · Byte phải tải khi v2 chỉ khác v1 vài khối",
        f"Dữ liệu mô phỏng · 12 máy · gói {size // MIB} MiB = {total_chunks} khối 64 KiB · "
        "k = 0: v2 đã đổi 2 lớp, lời nhắc, bộ đề · thêm k khối trọng số"
        + (" · đo được trùng khít lý thuyết"
           if all(r["measured_per_machine"] == r["expected_per_machine"] for r in rows) else ""),
        "số khối trọng số bị đổi", "MiB mỗi máy tải",
        {
            "Đo được": [(r["changed_chunks"], r["measured_per_machine"] / MIB) for r in rows],
            "Lý thuyết": [(r["changed_chunks"], r["expected_per_machine"] / MIB) for r in rows],
        },
        references=[("cả gói", rows[0]["package_bytes"] / MIB)],
        fmt=lambda v: f"{v:.2g}",
    )
    return {"rows": rows, "table": md_table(rows, ["changed_chunks", "expected_per_machine",
                                                    "measured_per_machine", "origin_bytes",
                                                    "expected_origin", "invariants_ok"])}


# ----------------------------------------------------------------------- E4 --
def fault_spec(relay: bool | None = None):
    return demo_spec(timing="fast", chunk_size=CHUNK, peer_rate=4 * MIB, origin_rate=4 * MIB,
                     relay=RELAY if relay is None else relay, apps=APPS)


async def e4(out: Path, quick: bool) -> dict[str, Any]:
    """Faults in the middle of a release; recovery time and invariants."""
    size = 2 * MIB if quick else 4 * MIB

    async def raft_leader(cluster, mark):
        await asyncio.sleep(0.3)
        old = cluster.leader()
        mark["killed"] = old.id
        t = time.time()
        await cluster.kill(old.id)
        await cluster.wait_for(lambda: cluster.leader() is not None and cluster.leader().id != old.id,
                               10, "new Raft leader")
        mark["recovery_s"] = time.time() - t

    def room(cluster, group):
        return [p for p in cluster.peers.values() if p.group == group and p.running]

    async def room_leader(cluster, mark):
        await asyncio.sleep(0.3)
        before = cluster.state().groups["B"]
        t = time.time()
        await cluster.kill(before["leader"])

        def reassigned():
            now = cluster.state().groups["B"]
            return now["index"] > before["index"] and all(
                p.leader == now["leader"] for p in room(cluster, "B"))

        await cluster.wait_for(reassigned, 10, "Raft reassigns room B")
        mark["recovery_s"] = time.time() - t
        mark["one_leader"] = len({p.leader for p in room(cluster, "B")}) == 1

    async def split_room(cluster, mark):
        """Room A split in two: Raft still holds one live list and one leader."""
        await asyncio.sleep(0.3)
        leader = cluster.state().groups["A"]["leader"]
        cluster.split_group("A", ["A1", "A2"])
        await asyncio.sleep(1.0)
        mark["one_leader"] = (cluster.state().groups["A"]["leader"] == leader and
                              {p.leader for p in room(cluster, "A")} == {leader})
        cluster.heal()

    async def cut_room_leader(cluster, mark):
        """Room A's leader loses the origin but not its room: Raft replaces it and the
        old leader steps down when its room's heartbeats carry the newer assignment."""
        await asyncio.sleep(0.3)
        before = cluster.state().groups["A"]
        t = time.time()
        for origin in cluster.spec.origin_ids():
            cluster.net.block(before["leader"], origin)

        def replaced():
            now = cluster.state().groups["A"]
            return now["leader"] != before["leader"] and all(
                p.leader == now["leader"] for p in room(cluster, "A"))

        await cluster.wait_for(replaced, 10, "Raft replaces the cut-off room leader")
        mark["recovery_s"] = time.time() - t
        mark["one_leader"] = True
        cluster.heal()

    async def block_judge(cluster, mark):
        hold = 3.0
        await asyncio.sleep(hold)
        state = cluster.state()
        mark["stuck_in_trial"] = (state.trial == 2 and state.current == 1
                                  and all(p.active == 1 for p in cluster.peers.values()))
        cluster.block_judge(False)
        mark["unblocked_at"] = time.time()

    async def cut_room_link(cluster, mark):
        """Relay pass only: the link between rooms B and C is cut until the release is
        over. B and C must get each other's home chunks from the origin (fallback)."""
        await asyncio.sleep(0.3)
        t = time.time()
        cluster.cut_rooms("B", "C")
        await cluster.wait_for(lambda: all(p.active == 2 for p in cluster.peers.values()), 90,
                               "release over a cut room link")
        first = next((e for e in cluster.events() if e["ev"] == "relay_fallback"
                      and e["ts"] / 1000 >= t and e["from_room"] in ("B", "C")
                      and cluster.spec.group_of(e["node"]) in ("B", "C")), None)
        if first:
            mark["recovery_s"] = first["ts"] / 1000 - t  # until the first fallback B<->C
        cluster.heal()

    faults = {
        "không lỗi": None,
        "giết leader Raft": raft_leader,
        "giết trưởng nhóm B": room_leader,
        "cắt đôi nhóm A": split_room,
        "cô lập trưởng nhóm A": cut_room_leader,
        "chặn mạng giám khảo 3 s": block_judge,
    }
    # The default pass, then the same faults with relay on plus a cut link between two
    # rooms (with --relay only the relay pass runs).
    passes = [(True, {**faults, "cắt đường giữa phòng B và C": cut_room_link})]
    if not RELAY:
        passes.insert(0, (False, faults))
    rows = []
    for relay, pass_faults in passes:
        for name, inject in pass_faults.items():
            cluster = await SimCluster(fault_spec(relay), seed=4).start()
            await release_v1(cluster)
            if inject is block_judge:
                cluster.block_judge(True)
            mark: dict[str, Any] = {}
            t0 = time.time()
            await cluster.publish(cluster.demo_package(2, size), notes="v2")
            task = asyncio.ensure_future(inject(cluster, mark)) if inject else None
            await traffic_until(cluster, lambda: all(p.active == 2 for p in cluster.peers.values()), 90)
            done = time.time()
            if task:
                await task
            peers = {p.id for p in cluster.spec.peers()}
            during = [e for e in cluster.events() if e["ts"] / 1000 >= t0]
            fallbacks = Counter(e["reason"] for e in during if e["ev"] == "relay_fallback")
            ok = await checked_stop(cluster)
            row = {
                "fault": name,
                "relay": relay,
                "release_s": round(done - t0, 3),
                "recovery_s": round(mark.get("recovery_s", 0.0), 3),
                "one_room_leader": mark.get("one_leader", ""),
                "stuck_in_trial_while_blocked": mark.get("stuck_in_trial", ""),
                "after_unblock_s": round(done - mark["unblocked_at"], 3) if "unblocked_at" in mark else "",
                "origin_mib": round(sum(e["bytes"] for e in during if e["ev"] == "chunk_served"
                                        and e["to"] in peers) / MIB, 2),
                "relay_fetches": sum(1 for e in during if e["ev"] == "relay_fetch"),
                "relay_fallbacks": sum(fallbacks.values()),
                "fallback_reasons": fallback_text(fallbacks),
                "invariants_ok": ok,
            }
            if "unblocked_at" in mark:
                row["recovery_s"] = row["after_unblock_s"]
            rows.append(row)
            print(f"  E4 {'relay ' if relay else ''}{name:28}: release {row['release_s']:.2f}s "
                  f"recovery {row['recovery_s']:.2f}s origin {row['origin_mib']:.2f} MiB "
                  f"fallbacks {row['fallback_reasons']} invariants {'ok' if ok else 'VIOLATED'}",
                  flush=True)
    write_csv(out / "e4_faults.csv", rows)
    t = fault_spec().timing_profile()

    def vn(x: float) -> str:
        return f"{x:g}".replace(".", ",")

    subtitle = (f"Dữ liệu mô phỏng · nhịp tim {vn(t.heartbeat)} s · nghi chết sau "
                f"{vn(t.heartbeat * t.suspect_periods)} s · bầu Raft {vn(t.raft_election_min)}–"
                f"{vn(t.raft_election_max)} s · máy gửi 4 MiB/s")
    for relay, path, title in ((False, "e4_faults.svg", "E4 · Chịu lỗi giữa lúc phát v2"),
                               (True, "e4_faults_relay.svg",
                                "E4 · Chịu lỗi giữa lúc phát v2, chế độ relay")):
        mine = [r for r in rows if r["relay"] == relay]
        if not mine:
            continue
        charts.bar_chart(
            out / path, title,
            subtitle + (f" · relay_fallback {vn(t.relay_fallback)} s" if relay else ""),
            "giây",
            [r["fault"] for r in mine],
            {"Phát xong (từ lúc phát)": [r["release_s"] for r in mine],
             "Hồi phục (từ lúc gây lỗi)": [r["recovery_s"] for r in mine]},
            fmt=lambda v: f"{v:.2g}",
        )
    notes = (
        "`relay` = True: cùng các lỗi với chế độ relay bật, thêm lỗi cắt đường giữa phòng B và C "
        "(chặn mọi cặp máy B–C tới khi phát xong; `recovery_s` của dòng này là thời gian từ lúc cắt "
        "tới lần dự phòng về kho đầu tiên giữa B và C). `origin_mib` = MiB kho gốc gửi cho các máy "
        "kể từ lúc phát v2 (v2 dùng lại phần lớn khối của v1). `relay_fetches` / `relay_fallbacks` "
        "= số lần trưởng nhóm lấy khối từ trưởng nhóm phòng khác / phải lấy thẳng từ kho gốc "
        "(lý do ở cột `fallback_reasons` của CSV)."
    )
    return {"rows": rows, "table": md_table(rows, ["fault", "relay", "release_s", "recovery_s",
                                                    "one_room_leader", "stuck_in_trial_while_blocked",
                                                    "origin_mib", "relay_fetches", "relay_fallbacks",
                                                    "invariants_ok"]) + "\n\n" + notes}


# ----------------------------------------------------------------------- E5 --
async def e5(out: Path, quick: bool) -> dict[str, Any]:
    """Continuous questions through both gateways while v1 -> v2 switches and the
    Raft leader dies in the middle of 2PC."""
    size = 2 * MIB if quick else 4 * MIB
    cluster = await SimCluster(fault_spec(), seed=5).start()
    await release_v1(cluster)
    gateways = sorted(cluster.gateways)
    t0 = time.time()
    await cluster.publish(cluster.demo_package(2, size), notes="v2")
    mark: dict[str, Any] = {}

    async def killer():
        await cluster.wait_for(lambda: cluster.state().open_tx() is not None, 60, "2PC start")
        leader = cluster.leader()
        mark.update(killed=leader.id, killed_term=leader.raft.term, kill_s=time.time() - t0)
        await cluster.kill(leader.id)

    task = asyncio.ensure_future(killer())
    replies: list[tuple[float, str, int]] = []
    failures = 0
    finished_at = None
    i = 0
    while finished_at is None or time.time() - finished_at < 1.0:
        gateway = gateways[i % len(gateways)]
        try:
            reply = await cluster.ask(QUESTIONS[i % len(QUESTIONS)]["q"], gateway=gateway)
            replies.append((time.time() - t0, gateway, reply.version))
        except (NetError, RemoteError):
            failures += 1
        i += 1
        await asyncio.sleep(0.005)
        if finished_at is None and all(p.active == 2 for p in cluster.peers.values()):
            finished_at = time.time()
        if time.time() - t0 > 90:
            raise TimeoutError("E5 release did not finish")
    await task
    events = cluster.events()
    commit = next(e for e in events if e["ev"] == "raft_commit" and e.get("cmd") == "tpc_decide"
                  and (e.get("result") or {}).get("version") == 2
                  and (e.get("result") or {}).get("decision") == "commit")
    commit_s = commit["ts"] / 1000 - t0
    ok = await checked_stop(cluster)

    backward_per_gateway = 0
    seen: dict[str, int] = {}
    for _, gateway, version in replies:
        backward_per_gateway += version < seen.get(gateway, 0)
        seen[gateway] = max(seen.get(gateway, 0), version)
    backward_global, top = 0, 0
    for _, _, version in replies:
        backward_global += version < top
        top = max(top, version)
    early_v2 = sum(1 for t, _, v in replies if v == 2 and t < commit_s)
    blocked = sum(1 for e in events if e["ev"] == "mixed_blocked")
    row = {
        "replies": len(replies), "failed_requests": failures,
        "v1_replies": sum(1 for r in replies if r[2] == 1),
        "v2_replies": sum(1 for r in replies if r[2] == 2),
        "mixed_backward_per_gateway": backward_per_gateway,
        "mixed_backward_global": backward_global,
        "v2_before_commit": early_v2, "pin_mismatches_blocked": blocked,
        "raft_leader_killed": mark["killed"], "killed_term": mark["killed_term"],
        "commit_term": commit["term"], "finished_by_new_leader": commit["term"] > mark["killed_term"],
        "kill_s": round(mark["kill_s"], 3), "commit_s": round(commit_s, 3), "invariants_ok": ok,
    }
    write_csv(out / "e5_switch.csv", [row])
    write_csv(out / "e5_replies.csv", [{"seconds": round(t, 4), "gateway": g, "version": v}
                                       for t, g, v in replies])
    charts.line_chart(
        out / "e5_switch.svg",
        "E5 · Phiên bản trả lời qua từng cổng khi đổi v1 → v2",
        f"Dữ liệu mô phỏng · {len(replies)} câu hỏi liên tục · leader Raft bị giết giữa 2PC · "
        f"{backward_global} câu trả lời lùi bản",
        "giây từ lúc phát v2", "phiên bản trả lời",
        {g: [(t, v) for t, gw, v in replies if gw == g] for g in gateways},
        step=True,
        x_references=[("giết leader", mark["kill_s"]), ("2PC chốt", commit_s)],
        fmt=lambda v: f"v{v:g}" if v else "",
    )
    print(f"  E5: {len(replies)} replies, backward {backward_global}, v2 before commit {early_v2}, "
          f"commit term {commit['term']} > killed term {mark['killed_term']}", flush=True)
    return {"rows": [row], "table": md_table([row], list(row))}


# ----------------------------------------------------------------------- E6 --
async def e6(out: Path, quick: bool) -> dict[str, Any]:
    """v3 fails the judge (revocation flag) while one machine is off; it comes back,
    drops v3's chunks and catches up by anti-entropy."""
    size = 1 * MIB if quick else 2 * MIB
    cluster = await SimCluster(fault_spec(), seed=6).start()
    await release_v1(cluster)
    await release_v2(cluster)
    v2_chunks = set(cluster.peers["C2"].manifests[2]["chunks"])
    package = cluster.demo_package(3, size)
    t0 = time.time()
    await cluster.publish(package, notes="v3 build")
    only_v3 = set(package.hashes) - v2_chunks
    await cluster.wait_for(lambda: cluster.peers["C2"].complete(3), 30, "C2 prefetching v3")
    held_before = len(only_v3 & cluster.peers["C2"].blobs.hashes())
    await cluster.kill("C2")
    # no user traffic needed: the validator grades v3 on its own eval set
    await cluster.wait_for(lambda: 3 in cluster.state().deaths, 60, "v3 fails the judge")
    death_s = time.time() - t0
    await cluster.wait_for(lambda: all(3 in p.dead and 3 not in (p.app.loaded() if p.app else set())
                                       for p in cluster.peers.values() if p.running),
                           10, "revocation flag everywhere")
    spread_s = time.time() - t0 - death_s
    await asyncio.sleep(0.5)
    t_on = time.time()
    await cluster.restart("C2")
    c2 = cluster.peers["C2"]
    await cluster.wait_for(lambda: 3 in c2.dead and c2.active == 2 and not (only_v3 & c2.blobs.hashes()),
                           20, "C2 catch-up")
    catchup_s = time.time() - t_on
    events = cluster.events()
    verdict = cluster.validator.status()["decided"].get("3", {})
    ok = await checked_stop(cluster)
    row = {
        "verdict": verdict.get("verdict"), "reason": verdict.get("reason"), "judge": verdict.get("judge"),
        "v3_user_replies": sum(1 for e in events if e["ev"] == "user_reply" and e["version"] == 3),
        "v3_shadow_replies": sum(1 for e in events if e["ev"] == "shadow_reply" and e["version"] == 3),
        "revoked_s": round(death_s, 3), "spread_to_all_live_s": round(spread_s, 3),
        "c2_v3_only_chunks_before_off": held_before,
        "c2_v3_only_chunks_after": 0, "c2_catchup_s": round(catchup_s, 3), "invariants_ok": ok,
    }
    write_csv(out / "e6_revoke.csv", [row])
    print(f"  E6: verdict {row['verdict']}, v3 user replies {row['v3_user_replies']}, "
          f"C2 held {held_before} v3 chunks, caught up in {catchup_s:.2f}s", flush=True)
    return {"rows": [row], "table": md_table([row], list(row))}


# ----------------------------------------------------------------------- E7 --
async def e7(out: Path, quick: bool) -> dict[str, Any]:
    story = await run_story()
    rows = [{"bug": "(none) full story v1→v2→v3", "enabled": False, "expected_invariant": "all",
             "caught": False, "all_ok": story.ok(), "violations": []}]
    rows += await bug_matrix()
    for row in rows:
        row["violations"] = " / ".join(row["violations"])
        print(f"  E7 {row['bug']:28} {'on ' if row['enabled'] else 'off'}: "
              f"{'caught' if row['caught'] else 'all pass' if row['all_ok'] else 'VIOLATION'}", flush=True)
    write_csv(out / "e7_bugs.csv", rows)
    return {"rows": rows, "table": md_table(rows, ["bug", "enabled", "expected_invariant", "caught",
                                                    "all_ok", "violations"])}


# ----------------------------------------------------------------------- E8 --
SELECTORS = {"random": "Ngẫu nhiên", "least_loaded": "Ít tải nhất", "weighted": "Trọng số cố định",
             "bandit": "Bandit"}


async def e8(out: Path, quick: bool) -> dict[str, Any]:
    """One room of 12 machines; one machine suddenly becomes 16x slower."""
    size = 4 * MIB if quick else 8 * MIB
    seeds = [1] if quick else [1, 2, 3]
    slow_node, peer_rate, slow_rate = "A3", 4 * MIB, 0.25 * MIB
    rows = []
    for selector in SELECTORS:
        for seed in seeds:
            spec = light_spec(("A",), 12, selector=selector, peer_rate=peer_rate,
                              origin_rate=4 * MIB, timing_overrides=swarm_timing())
            cluster, rec = await launch(spec, seed=seed)
            package = package_from_bytes(1, "v1", demo_files(1, size, CHUNK), CHUNK)
            t0 = time.time()
            await cluster.publish(package, approve=True)
            await asyncio.sleep(0.4)
            t_slow = time.time()
            cluster.slow(slow_node, rate_bps=slow_rate)
            await wait_complete(cluster, 1, 120)
            await cluster.stop()
            times = [t - t0 for t in rec.complete[1].values()]
            after = [s for ts, node, s in rec.stored_from if ts >= t_slow and node != slow_node]
            from_slow = sum(1 for s in after if s == slow_node)
            rows.append({
                "selector": selector, "seed": seed, "finish_s": round(max(times), 3),
                "mean_finish_s": round(statistics.mean(times), 3),
                "chunks_after_slowdown": len(after), "from_slow_machine": from_slow,
                "share_from_slow": round(from_slow / max(len(after), 1), 4),
            })
            print(f"  E8 {selector:12} seed {seed}: finish {max(times):.2f}s, "
                  f"{from_slow}/{len(after)} chunks from {slow_node}", flush=True)
    write_csv(out / "e8_selection.csv", rows)
    summary = []
    for selector, label in SELECTORS.items():
        mine = [r for r in rows if r["selector"] == selector]
        summary.append({
            "selector": label, "runs": len(mine),
            "finish_s": round(statistics.mean(r["finish_s"] for r in mine), 3),
            "finish_s_min": min(r["finish_s"] for r in mine),
            "finish_s_max": max(r["finish_s"] for r in mine),
            "share_from_slow": round(statistics.mean(r["share_from_slow"] for r in mine), 4),
        })
    write_csv(out / "e8_summary.csv", summary)
    subtitle = (f"Dữ liệu mô phỏng · 1 nhóm 12 máy · gói {size // MIB} MiB · {slow_node} chậm từ 4 "
                f"xuống 0,25 MiB/s sau 0,4 s · trung bình {len(seeds)} lần chạy")
    groups = [s["selector"] for s in summary]
    charts.bar_chart(out / "e8_finish.svg", "E8 · Thời gian cả nhóm xong khi một máy bỗng chậm",
                     subtitle, "giây", groups,
                     {"Xong cả nhóm": [s["finish_s"] for s in summary]}, fmt=lambda v: f"{v:.2g}")
    charts.bar_chart(out / "e8_share.svg", "E8 · Phần khối lấy từ máy chậm sau khi nó chậm",
                     subtitle + " · chia đều sẽ là 1/11 ≈ 9%", "% số khối", groups,
                     {"Lấy từ máy chậm": [100 * s["share_from_slow"] for s in summary]},
                     fmt=lambda v: f"{v:.1f}")
    return {"rows": rows, "table": md_table(summary, ["selector", "runs", "finish_s", "finish_s_min",
                                                       "finish_s_max", "share_from_slow"])}


# ----------------------------------------------------------------------- E9 --
def e9(out: Path, quick: bool) -> dict[str, Any]:
    """Judge accuracy on fixed eval questions (fleetcast.judge_eval, when present)."""
    try:
        judge_eval = importlib.import_module("fleetcast.judge_eval")
    except ImportError as exc:
        if exc.name != "fleetcast.judge_eval":
            raise  # judge_eval exists but one of its own imports is broken
        return {"rows": [], "table": "Chưa có `fleetcast.judge_eval`: E9 không chạy."}
    result = judge_eval.main(out)
    if inspect.iscoroutine(result):
        result = asyncio.run(result)
    if isinstance(result, dict):
        result = dict(result)
        rows = result.get("rows", [])
        if "table" not in result:
            result["table"] = md_table(rows, list(rows[0])) if rows else json.dumps(result, default=str)
        return result
    return {"rows": [], "table": str(result)}


# --------------------------------------------------------------------- main --
EXPERIMENTS = {"E1": e1, "E2": e2, "E3": e3, "E4": e4, "E5": e5, "E6": e6, "E7": e7, "E8": e8,
               "E9": e9}
TITLES = {
    "E1": "Byte ra từ kho gốc và byte giữa các phòng khi số máy tăng",
    "E2": "Thời gian cả đội xong (CDF), có và không giới hạn đường giữa phòng",
    "E3": "Byte phải tải khi v2 chỉ khác v1 một ít",
    "E4": "Chịu lỗi giữa lúc phát",
    "E5": "Đổi đồng loạt qua cổng, giết leader giữa 2PC",
    "E6": "Thu hồi và máy vắng mặt",
    "E7": "Bộ kiểm tra với lỗi cài sẵn",
    "E8": "Chọn nguồn khi một máy bỗng chậm",
    "E9": "Độ chính xác của giám khảo trên bộ câu hỏi cố định",
}


def main(which: str = "all", out: str = "runs", quick: bool = False, relay: bool = False,
         apps: str = "last") -> int:
    global RELAY, APPS
    RELAY = relay
    APPS = apps
    names = list(EXPERIMENTS) if which.lower() == "all" else [w.strip().upper() for w in which.split(",")]
    directory = Path(out)
    directory.mkdir(parents=True, exist_ok=True)
    results_path = directory / "results.json"
    results = json.loads(results_path.read_text(encoding="utf-8")) if results_path.exists() else {}
    failed = []
    for name in names:
        print(f"{name}: {TITLES[name]}", flush=True)
        started = time.time()
        try:
            result = EXPERIMENTS[name](directory, quick)
            if inspect.iscoroutine(result):
                result = asyncio.run(result)
        except Exception as exc:  # noqa: BLE001 - keep going, report at the end
            traceback.print_exc()
            failed.append(name)
            results[name] = {"error": f"{type(exc).__name__}: {exc}"}
            continue
        result["seconds"] = round(time.time() - started, 1)
        result["quick"] = quick
        results[name] = result
        print(f"{name} done in {result['seconds']}s", flush=True)
    results_path.write_text(json.dumps(results, indent=2, ensure_ascii=False, default=str),
                            encoding="utf-8")
    lines = ["# Kết quả thí nghiệm FleetCast", ""]
    if relay:
        lines += ["Chạy với `--relay`: mọi cụm FleetCast ở đây bật chế độ relay giữa các phòng.", ""]
    if apps != "last":
        lines += [f"Chạy với `--apps {apps}`: ở E4–E6, "
                  + ("mọi máy chạy trợ lý." if apps == "all" else "không máy nào chạy trợ lý."), ""]
    for name in EXPERIMENTS:
        if name not in results:
            continue
        lines += [f"## {name} · {TITLES[name]}", ""]
        if "error" in results[name]:
            lines += [f"Lỗi khi chạy: `{results[name]['error']}`", ""]
            continue
        lines += [results[name]["table"], ""]
        lines += [f"![{name}]({svg.name})" for svg in sorted(directory.glob(f"{name.lower()}_*.svg"))]
        lines += ["", f"_{results[name]['seconds']} s, {'quick' if results[name]['quick'] else 'full'}_", ""]
    (directory / "summary.md").write_text("\n".join(lines), encoding="utf-8")
    print(f"wrote {directory / 'summary.md'}", flush=True)
    return 1 if failed else 0
