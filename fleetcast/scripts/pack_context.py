"""Pack FleetCast's source into a few Markdown files to give a chat assistant context.

The whole repository is too big to sync to a chat project (DFS V1's frontend assets alone
are ~11 MB), so this packs only FleetCast, in tiers you can upload one by one:

  core       design docs + the distributed-systems core (Raft, state, origin, peer, gateway,
             validator, judge, checker, network, CLI)                       ~ 400 KB
  dashboard  the dashboard backend (server, scenes, story, trace, uploads)  ~ 260 KB
  ui         the dashboard frontend (HTML, CSS, JS views)                   ~ 450 KB
  results    measured results: summary.md (E1-E9 tables) and the E9 CSVs  ~ 25 KB
  extra      package kinds, experiments, evaluation, tests, deploy files    ~ 330 KB

Usage (from fleetcast/):
  python scripts/pack_context.py                 # every tier -> context/fleetcast-<tier>.md
  python scripts/pack_context.py core dashboard  # only these tiers
  python scripts/pack_context.py --ref origin/feat/fleetcast core   # a commit, not the work tree

Only files tracked by git are packed (so keys, .env files, logs and models never are),
generated code is skipped, and each file starts with its path. Output goes to context/,
which git ignores.
"""

from __future__ import annotations

import fnmatch
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "context"

TIERS: dict[str, list[str]] = {
    "core": [
        "README.md", "docs/contract.md", "docs/log.md", "docs/upgrades.md", "proto/fleetcast.proto",
        "fleetcast/raft.py", "fleetcast/state.py", "fleetcast/origin.py", "fleetcast/origin_client.py",
        "fleetcast/peer.py", "fleetcast/gateway.py", "fleetcast/validator.py", "fleetcast/judge.py",
        "fleetcast/review.py", "fleetcast/checker.py", "fleetcast/publisher.py", "fleetcast/package.py",
        "fleetcast/config.py", "fleetcast/cluster.py", "fleetcast/scenarios.py", "fleetcast/app.py",
        "fleetcast/evalset.py", "fleetcast/selection.py", "fleetcast/blobstore.py", "fleetcast/crypto.py",
        "fleetcast/eventlog.py", "fleetcast/util.py", "fleetcast/runtime.py", "fleetcast/cli.py",
        "fleetcast/chatbot.py", "fleetcast/monitor.py", "fleetcast/telebot.py",
        "fleetcast/net/*.py",
    ],
    "dashboard": ["fleetcast/dashboard/*.py", "docs/demo.md", "docs/demo-live.md"],
    "ui": ["fleetcast/dashboard/static/*"],
    "results": ["docs/results/*.md", "docs/results/*.csv"],
    "extra": [
        "fleetcast/container.py", "fleetcast/imageset.py", "fleetcast/fileset.py", "fleetcast/png.py",
        "fleetcast/descriptor.py", "fleetcast/upload.py", "fleetcast/demo_data.py",
        "fleetcast/experiments.py", "fleetcast/charts.py", "fleetcast/judge_eval.py",
        "tests/*.py", "deploy/compose.yml", "deploy/compose.demo.yml", "deploy/Dockerfile",
        "deploy/.env.example", "scripts/demo_live.py", "scripts/make_demo_package.py",
        "pyproject.toml", "requirements.txt",
    ],
}
SKIP = ["fleetcast/gen/*", "*.pyc", "*.png", "*.svg", "*.ico", "*.gguf", "*key*", "*.env", "*secret*"]
LANG = {".py": "python", ".js": "javascript", ".css": "css", ".html": "html", ".md": "markdown",
        ".proto": "protobuf", ".yml": "yaml", ".toml": "toml", ".json": "json", ".txt": "text"}
INTRO = (
    "FleetCast: P2P distribution of versioned packages to a fleet of machines, with a 3-node Raft "
    "origin, rooms with Raft-assigned room leaders, a trial room + judge, a readiness barrier "
    "committed through Raft, revocation flags, version-pinning gateways with read leases, and an "
    "invariant checker (I1-I8). Course project (Distributed Systems, van Steen & Tanenbaum DS4). "
    "Docs are in Vietnamese, code and comments in English."
)


def tracked(ref: str = "") -> list[str]:
    cmd = ["git", "ls-tree", "-r", "--name-only", ref] if ref else ["git", "ls-files"]
    out = subprocess.run(cmd, cwd=ROOT, capture_output=True, text=True, check=True)
    return out.stdout.splitlines()


def read(name: str, ref: str = "") -> str:
    if not ref:
        return (ROOT / name).read_text(encoding="utf-8", errors="replace")
    out = subprocess.run(["git", "show", f"{ref}:./{name}"], cwd=ROOT, capture_output=True, check=True)
    return out.stdout.decode("utf-8", errors="replace")


def pick(files: list[str], patterns: list[str], taken: set[str]) -> list[str]:
    chosen = []
    for pattern in patterns:
        for name in files:
            if name in taken or not fnmatch.fnmatch(name, pattern):
                continue
            if any(fnmatch.fnmatch(name, s) or fnmatch.fnmatch(Path(name).name, s) for s in SKIP):
                continue
            chosen.append(name)
            taken.add(name)
    return chosen


def pack(tier: str, names: list[str], ref: str = "") -> Path:
    OUT.mkdir(exist_ok=True)
    parts = [f"# FleetCast source, tier `{tier}`\n\n{INTRO}\n\nOther tiers: "
             + ", ".join(t for t in TIERS if t != tier) + ".\n\n## Files\n\n"
             + "\n".join(f"- `{n}`" for n in names) + "\n"]
    for name in names:
        text = read(name, ref)
        fence = "````" if "```" in text else "```"
        parts.append(f"\n## `{name}`\n\n{fence}{LANG.get(Path(name).suffix, '')}\n{text.rstrip()}\n{fence}\n")
    path = OUT / f"fleetcast-{tier}.md"
    path.write_text("".join(parts), encoding="utf-8")
    return path


def main(argv: list[str]) -> None:
    ref = ""
    if "--ref" in argv:
        at = argv.index("--ref")
        ref, argv = argv[at + 1], argv[:at] + argv[at + 2:]
    wanted = argv or list(TIERS)
    unknown = [t for t in wanted if t not in TIERS]
    if unknown:
        raise SystemExit(f"unknown tier(s) {unknown}; choose from {list(TIERS)}")
    files, taken = tracked(ref), set()
    chosen = {tier: pick(files, TIERS[tier], taken) for tier in TIERS}  # each file in one tier
    for tier in wanted:
        path = pack(tier, chosen[tier], ref)
        size = path.stat().st_size
        print(f"{path.relative_to(ROOT)}: {len(chosen[tier])} files, {size / 1024:.0f} KB, "
              f"about {size // 4 // 1000}k tokens")


if __name__ == "__main__":
    main(sys.argv[1:])
