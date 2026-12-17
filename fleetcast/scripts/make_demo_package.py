"""Build the upload demo's package: a .zip the console's "tải gói lên" accepts (docs/demo-live.md).

    python scripts/make_demo_package.py --pro 300000 --weights-mb 64 -o v2.zip
    python scripts/make_demo_package.py --pro 300000 --weights-mb 0 -o price-only.zip
    python scripts/make_demo_package.py --offline --full -o first.zip
    python scripts/make_demo_package.py --variant bad -o ban-loi.zip

``--variant good|price|bad|leaky`` builds the same files as the console's "bản dựng sẵn" of that
name (``chatbot.build_release`` on the current version, numbered as the next one), as a .zip to
upload instead. ``eval/cases.json`` stays out, so the release is judged on the fleet's current
question set, as the built-in one is (the server picks that set; this script cannot see it).

Online (default), it reads the running fleet's current version through the dashboard
(``GET /api/release/current``; DASHBOARD_URL, default http://127.0.0.1:8080) and changes it:

* ``data/prices.json``: the current table with ``--pro`` (and ``--basic`` / ``--team``) changed;
* ``model/weights.bin`` + ``model/layers.json``: the current stand-in adapter with ``--retrain``
  layers (default 2 of 8) retrained, i.e. stamped with a new revision. Layers are aligned to the
  fleet's chunk size, so only the retrained layers' chunks are new; the rest are "đã có, không
  gửi lại" on the console. The weights are stamped layers (fleetcast.demo_data), which the app
  checks, never random bytes. ``--weights-mb 0`` leaves weights out (a price-only release).

``model/prompt.txt`` and ``eval/cases.json`` are left out: the server takes members a zip does
not carry from the current version. ``--full`` puts them in too (needed when the fleet has no
version yet, and with ``--offline``, which starts from the defaults instead of the fleet).

Only reads the fleet; publishing is the operator's drag-and-drop (or curl, see the docs).
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from fleetcast import chatbot  # noqa: E402 - after the path setup
from fleetcast.demo_data import LAYERS, format_price  # noqa: E402

MIB = 1024 * 1024
URL = os.environ.get("DASHBOARD_URL", "http://127.0.0.1:8080").rstrip("/")


def current_release(url: str) -> dict:
    with urllib.request.urlopen(url + "/api/release/current", timeout=60) as response:
        return json.loads(response.read().decode("utf-8"))


def retrain(layers: list[list], count: int) -> tuple[list[list], list[int]]:
    """``count`` layers get a new revision (which ones: spread by that revision).

    The revision is also the clock (seconds), not just "the highest one + 1": a fleet that was
    reset or that published other packages in between may still hold a layer at "+1" from an
    older release, and then the "new" chunks are already on every machine and nothing moves.
    """
    revision = max(max(int(r) for r, _ in layers) + 1, int(time.time()))
    picked = sorted({(revision * 3 + i) % LAYERS for i in range(count)})
    out = [list(layer) for layer in layers]
    for i in picked:
        out[i] = [revision, "ok"]
    return out, picked


def build(state: dict, prices: dict[str, int], weights_size: int, chunk_size: int, count: int,
          full: bool, profile: str = "full") -> tuple[dict[str, bytes], list[str]]:
    """(zip members, what changed) on top of ``state`` (chatbot.state_from_files)."""
    files: dict[str, bytes] = {"data/prices.json": (json.dumps(prices, sort_keys=True) + "\n").encode()}
    changes = [f"giá {chatbot.PLAN_INFO[p]['name']}: {format_price(state['prices'].get(p, 0), 'vi')} → "
               f"{format_price(v, 'vi')}" for p, v in prices.items() if state["prices"].get(p) != v]
    if weights_size:
        layers, picked = retrain(state["layers"], count)
        files["model/weights.bin"] = chatbot._weights(layers, weights_size, chunk_size)
        files["model/layers.json"] = (json.dumps({"layers": [r for r, _ in layers]}) + "\n").encode()
        changes.append(f"adapter: lớp {', '.join(map(str, picked))} tinh chỉnh lại")
    if full:
        files["model/prompt.txt"] = chatbot.prompt_text(state["style"]).encode("utf-8")
        files["eval/cases.json"] = chatbot.eval_json(profile)
    return files, changes


def write_zip(path: Path, files: dict[str, bytes]) -> None:
    with zipfile.ZipFile(path, "w") as archive:
        for name, data in sorted(files.items()):
            # stored: weights do not compress, and the console then reads them at disk speed
            method = zipfile.ZIP_STORED if name.endswith(".bin") else zipfile.ZIP_DEFLATED
            archive.writestr(name, data, compress_type=method)


def latest_version(url: str) -> int:
    """The highest version the fleet has seen (revoked ones too): the next release is this + 1."""
    with urllib.request.urlopen(url + "/api/state", timeout=60) as response:
        frame = json.loads(response.read().decode("utf-8"))
    return max([int(v.get("version") or 0) for v in (frame.get("raft") or {}).get("versions") or []] + [0])


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("-o", "--output", default="demo-package.zip")
    parser.add_argument("--pro", type=int, help="new price of Pro, đồng/tháng (e.g. 300000)")
    parser.add_argument("--basic", type=int)
    parser.add_argument("--team", type=int)
    parser.add_argument("--weights-mb", type=float, default=None,
                        help="size of model/weights.bin (default: the current one, else 64; 0 = leave out)")
    parser.add_argument("--retrain", type=int, default=2, help="layers to retrain (of 8)")
    parser.add_argument("--chunk-mb", type=float, default=None,
                        help="chunk size (default: the fleet's, else 8 MiB)")
    parser.add_argument("--full", action="store_true", help="also put prompt.txt and eval/cases.json in")
    parser.add_argument("--offline", action="store_true", help="start from the defaults, not the fleet")
    parser.add_argument("--variant", choices=chatbot.VARIANTS,
                        help="the console's built-in release of that name, as a .zip (prints its notes)")
    parser.add_argument("--url", default=URL)
    args = parser.parse_args(argv)

    release: dict = {}
    if not args.offline:
        try:
            release = current_release(args.url)
        except (OSError, urllib.error.URLError, ValueError) as exc:
            print(f"cannot read the fleet at {args.url} ({exc}); use --offline to build from the defaults")
            return 1
    text = release.get("text") or {}
    state = chatbot.state_from_files(
        (text.get("model/prompt.txt") or "").encode() or None,
        (text.get("data/prices.json") or "").encode() or None,
        (text.get("model/layers.json") or "").encode() or None,
    )
    online_current = bool(release.get("version")) and state["company"]
    if not args.offline and not online_current:
        print("the fleet runs no Mây Ngàn version yet: building a full package from the defaults")
        args.full = True
    chunk_size = int(args.chunk_mb * MIB) if args.chunk_mb else int(release.get("chunk_size") or 8 * MIB)
    sizes = {f["path"]: f["bytes"] for f in release.get("files") or []}
    if args.weights_mb is not None:
        weights_size = int(args.weights_mb * MIB)
    else:
        weights_size = int(sizes.get("model/weights.bin") or 64 * MIB)
    if online_current and weights_size and sizes.get("model/weights.bin") not in (None, weights_size):
        print(f"note: the current weights.bin is {sizes['model/weights.bin'] / MIB:g} MB; a different size "
              "moves every layer, so no weights chunk will be reused")
    if args.variant:
        if args.offline:
            print("--variant builds on the running fleet: drop --offline")
            return 1
        version = latest_version(args.url) + 1
        files, notes, summary = chatbot.build_release(args.variant, version, state, weights_size, chunk_size,
                                                      "full")
        files.pop("eval/cases.json", None)  # judged on the current question set
        out = Path(args.output)
        write_zip(out, files)
        print(f"{out}: {out.stat().st_size / MIB:.1f} MB, variant {args.variant} as v{version}, "
              f"built on v{release.get('version')} (expected verdict: {summary['expect']})")
        for name, data in sorted(files.items()):
            print(f"  {name:<20} {len(data):>12,} bytes")
        print("changes: " + ("; ".join(summary["changes"]) or "none"))
        print("notes: " + notes)
        return 0
    prices = dict(state["prices"])
    for plan in ("basic", "pro", "team"):
        value = getattr(args, plan)
        if value is not None:
            prices[plan] = value
    files, changes = build(state, prices, weights_size, chunk_size, max(0, min(args.retrain, LAYERS)),
                           args.full)
    out = Path(args.output)
    write_zip(out, files)
    base = f"v{release['version']}" if online_current else "the defaults"
    print(f"{out}: {out.stat().st_size / MIB:.1f} MB, built on {base} (chunks of {chunk_size / MIB:g} MiB)")
    for name, data in sorted(files.items()):
        print(f"  {name:<20} {len(data):>12,} bytes")
    print("changes: " + ("; ".join(changes) or "none"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
