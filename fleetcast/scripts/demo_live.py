"""The live demo on Docker, in one command each (docs/demo-live.md).

    python scripts/demo_live.py up       # keys (first time), build, start 22 containers + llama
    python scripts/demo_live.py up --apps last   # ... only A4, B4, C4 run the assistant (the old way)
    python scripts/demo_live.py status   # leader, current version, releases, invariants
    python scripts/demo_live.py reset    # clean state in seconds: heal, judge rules, nothing in flight
    python scripts/demo_live.py reset --pro 200000   # ... and a current version whose Pro = 200.000
    python scripts/demo_live.py flow     # end-to-end run through the HTTP API (rules judge)
    python scripts/demo_live.py down     # stop the stack (volumes are kept)

Run from the fleetcast/ directory. Only the standard library: it talks HTTP to the dashboard
(http://127.0.0.1:8080 unless DASHBOARD_URL is set) and runs `docker compose` for up/down.
It never deletes volumes.
"""

from __future__ import annotations

import io
import json
import os
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
URL = os.environ.get("DASHBOARD_URL", "http://127.0.0.1:8080").rstrip("/")
COMPOSE = ["docker", "compose", "-f", "deploy/compose.yml", "-f", "deploy/compose.demo.yml",
           "--profile", "llm"]


def api(method: str, path: str, body: dict | None = None, timeout: float = 90) -> dict:
    data = json.dumps(body).encode() if body is not None else None
    request = urllib.request.Request(URL + path, data=data, method=method,
                                     headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"{method} {path} -> {exc.code}: {detail}") from None


def state() -> dict:
    return api("GET", "/api/state")


def lifecycle(frame: dict, version: int) -> str:
    return next((v["state"] for v in frame["raft"]["versions"] if v["version"] == version), "")


def wait(predicate, timeout: float, what: str) -> dict:
    deadline = time.time() + timeout
    frame = state()
    while time.time() < deadline:
        if predicate(frame):
            return frame
        time.sleep(1)
        frame = state()
    raise RuntimeError(f"timed out after {timeout:.0f}s waiting for {what}")


APPS_MODES = ("none", "last", "all")


def set_apps(path: Path, apps: str) -> bool:
    """Mark the machines that run the assistant in the spec file, as ``fleetcast spec --apps``
    does ("all": every machine, "last": the last of each room, "none": none). Everything else
    in the file (keys, relay, timing) stays as it is. Returns True if the file changed."""
    spec = json.loads(path.read_text(encoding="utf-8"))
    changed = False
    for members in spec["groups"].values():
        for position, member in enumerate(members, start=1):
            app = apps == "all" or (apps == "last" and position == len(members))
            if bool(member.get("app")) != app:
                member["app"] = app
                changed = True
    if changed:
        path.write_text(json.dumps(spec, indent=2), encoding="utf-8")
    return changed


# ------------------------------------------------------------------- commands --
def cmd_up(apps: str = "all") -> int:
    keys = ROOT / "deploy" / "keys"
    if not all((keys / f"{role}.key").exists() for role in ("origin", "operator", "validator")):
        print("keygen: deploy/keys/{origin,operator,validator,rollback}.key + public keys in "
              "deploy/cluster.json")
        subprocess.run([sys.executable, "-m", "fleetcast", "keygen", "--key-dir", "deploy/keys",
                        "--spec", "deploy/cluster.json"], cwd=ROOT, check=True)
    elif not (keys / "rollback.key").exists():
        print("keygen --only rollback: the Telegram bot's key + its public key in deploy/cluster.json")
        subprocess.run([sys.executable, "-m", "fleetcast", "keygen", "--key-dir", "deploy/keys",
                        "--spec", "deploy/cluster.json", "--only", "rollback"], cwd=ROOT, check=True)
    # which machines run the assistant: all 12 by default (every one shares the one llama
    # process), --apps last for only A4, B4, C4. The containers read the file when they start.
    spec_file = ROOT / "deploy" / "cluster.json"
    hosts = {"all": "every machine", "last": "the last machine of each room"}.get(apps, "no machine")
    changed = set_apps(spec_file, apps)
    if changed:
        print(f"deploy/cluster.json: {hosts} runs the assistant now (--apps {apps}); keys and relay kept")
    else:
        print(f"deploy/cluster.json: {hosts} runs the assistant (--apps {apps})")
    # compose needs these files; empty = rules judge only / the Telegram bot stays idle
    for name in ("anthropic_api_key", "telegram_token", "telegram_chats"):
        if not (keys / name).exists():
            (keys / name).write_text("", encoding="utf-8")
    if not (ROOT / "deploy" / "models" / "model.gguf").exists():
        print("missing deploy/models/model.gguf (Qwen2.5-1.5B-Instruct Q4_K_M): see docs/demo-live.md")
        return 1
    env = dict(os.environ)
    try:  # fit llama to what Docker has (a 2-CPU / 4 GB Docker Desktop refuses cpus: 4)
        info = subprocess.run(["docker", "info", "--format", "{{.NCPU}} {{.MemTotal}}"],
                              capture_output=True, text=True, check=True).stdout.split()
        cpus, mem_gib = int(info[0]), int(info[1]) / 2**30
        env.setdefault("LLAMA_CPUS", str(min(4, cpus)) if cpus > 2 else "1.5")  # leave Raft room
        env.setdefault("LLAMA_THREADS", str(min(4, cpus)))
        env.setdefault("LLAMA_PARALLEL", "2" if cpus <= 2 else "3")
        env.setdefault("LLAMA_MEM", "2g" if mem_gib < 6 else "3g")
        print(f"docker: {cpus} CPUs, {mem_gib:.1f} GiB -> llama cpus {env['LLAMA_CPUS']}, "
              f"mem {env['LLAMA_MEM']}, parallel {env['LLAMA_PARALLEL']}")
    except (OSError, subprocess.CalledProcessError, ValueError, IndexError):
        pass
    with socket.socket() as probe:  # a dashboard left running on the host holds 8080
        if probe.connect_ex(("127.0.0.1", 8080)) == 0 and not _is_fleetcast_stack():
            print("port 8080 is already in use (another dashboard?): stop it first")
            return 1
    # The spec file is mounted, not part of a container's config: after a change every container
    # must start again to read it (volumes stay, so Raft logs and chunks are kept).
    recreate = ["--force-recreate"] if changed else []
    subprocess.run([*COMPOSE, "up", "-d", "--build", *recreate], cwd=ROOT, check=True, env=env)
    print("waiting for the dashboard and a Raft leader ...")
    deadline = time.time() + 300
    while time.time() < deadline:
        try:
            frame = state()
            if frame["raft"]["leader"]:
                break
        except (OSError, RuntimeError):
            pass
        time.sleep(2)
    else:
        print("the dashboard did not come up: docker compose -f deploy/compose.yml logs dashboard")
        return 1
    print(f"ready:\n  quản trị: {URL}/#/admin\n  hệ thống: {URL}/#/system\n  khách hàng: {URL}/chat")
    return 0


def _is_fleetcast_stack() -> bool:
    out = subprocess.run([*COMPOSE, "ps", "-q", "dashboard"], cwd=ROOT, capture_output=True, text=True)
    return bool(out.stdout.strip())


def cmd_down() -> int:
    subprocess.run([*COMPOSE, "down"], cwd=ROOT, check=True)  # no -v: Raft logs and chunks stay
    return 0


def cmd_status() -> int:
    frame = state()
    raft = frame["raft"]
    print(f"leader {raft['leader']} (term {raft['term']}), current v{raft['current']}, "
          f"trial v{raft['trial'] or '-'}, judge {frame['validator'].get('judge')}, "
          f"isolated {frame.get('isolated') or '-'}")
    for row in frame.get("releases", [])[:6]:
        judge = row["judge"]
        print(f"  v{row['version']:<3} {row['state']:<10} {judge.get('verdict') or judge.get('stage'):<8} "
              f"{row['notes'][:70]}")
    bad = [i["id"] for i in frame["invariants"]["items"] if i["state"] == "fail"]
    print("invariants:", "FAIL " + ", ".join(bad) if bad else "no violation so far")
    return 0


def upload_zip(files: dict[str, bytes], notes: str, approve: bool) -> dict:
    """POST /api/upload/package as a browser does (multipart field ``file``)."""
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, data in files.items():
            archive.writestr(name, data)
    boundary = uuid.uuid4().hex
    parts = [(f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="reset.zip"\r\n'
              "Content-Type: application/zip\r\n\r\n").encode() + buffer.getvalue() + b"\r\n"]
    for name, value in (("notes", notes), ("approve", "1" if approve else "0")):
        parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n'
                     f"{value}\r\n".encode())
    body = b"".join(parts) + f"--{boundary}--\r\n".encode()
    request = urllib.request.Request(URL + "/api/upload/package", data=body, method="POST",
                                     headers={"Content-Type": f"multipart/form-data; boundary={boundary}"})
    try:
        with urllib.request.urlopen(request, timeout=300) as response:
            return json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"POST /api/upload/package -> {exc.code}: {detail}") from None


def set_pro(pro: int) -> None:
    """Make the current version quote ``pro`` đồng for Pro, with the three standard plans only: a
    release approved by the operator (no judge call) that becomes current through the normal
    barrier. A Max plan left by an earlier "Bản lọt lưới" (kept by the releases built on it and by
    rollbacks to them) is dropped, so scenario 3's leaky release really adds Max."""
    sys.path.insert(0, str(ROOT))
    from fleetcast import chatbot  # noqa: PLC0415 - only this command needs the package

    current = api("GET", "/api/release/current")
    text = current.get("text") or {}
    prices = json.loads(text.get("data/prices.json") or "{}")
    if prices.get("pro") == pro and set(prices) == set(chatbot.START_PRICES):
        print(f"v{current['version']} already quotes Pro {pro:,} đồng".replace(",", "."))
        return

    def raw(path: str) -> bytes | None:
        value = text.get(path)
        return value.encode("utf-8") if isinstance(value, str) else None

    bot = chatbot.state_from_files(raw("model/prompt.txt"), raw("data/prices.json"),
                                   raw("model/layers.json"))
    clean = {plan: int(prices.get(plan) or price) for plan, price in chatbot.START_PRICES.items()}
    clean["pro"] = pro
    files = {"data/prices.json": (json.dumps(clean, sort_keys=True) + "\n").encode()}
    if bot.get("company"):  # a Mây Ngàn prompt lists the plans: write it for these three
        files["model/prompt.txt"] = chatbot.prompt_text(bot["style"], clean).encode("utf-8")
    reply = upload_zip(files, f"Bản gốc của buổi demo: gói Pro {pro:,} đồng/tháng.".replace(",", "."),
                       True)
    version = reply["version"]
    shown = f"{pro:,}".replace(",", ".")
    print(f"v{version}: Pro = {shown} đồng (approved by the operator), waiting for it to become current")
    wait(lambda f: lifecycle(f, version) in ("current", "dead"), 600, f"v{version} decided")
    if lifecycle(state(), version) != "current":
        raise RuntimeError(f"v{version} did not become current")


def cmd_reset(pro: int | None = None) -> int:
    """A clean starting point without deleting anything: no isolation, judge reachable and
    offline, no version in flight, no bandwidth cap, verdicts not held. Version numbers keep
    counting (Raft never forgets). ``--pro N``: then a current version whose Pro price is N."""
    api("POST", "/api/action/heal", {})
    api("POST", "/api/action/pace", {"limit_bps": None})
    api("POST", "/api/action/hold", {"on": False})
    api("POST", "/api/action/block_judge", {"blocked": False})
    api("POST", "/api/action/judge", {"kind": os.environ.get("DEMO_JUDGE", "rules")})
    frame = state()
    flying = [v for v in frame["raft"]["versions"]
              if v["state"] in ("uploaded", "trial", "approved", "committing")]
    for version in flying:
        try:
            api("POST", "/api/action/revoke", {"version": version["version"], "reason": "demo reset"})
            print(f"revoked v{version['version']} ({version['state']})")
        except RuntimeError as exc:  # committing: let the barrier finish instead
            print(f"v{version['version']} is {version['state']}: {exc}")
    if not frame["raft"]["current"]:
        print("no current version yet: publishing the first one")
        first = api("POST", "/api/release/demo", {"variant": "good", "approve": pro is not None})
        if pro is not None:
            wait(lambda f: lifecycle(f, first["version"]) in ("current", "dead"), 600,
                 f"v{first['version']} decided")
    if pro is not None:
        wait(lambda f: not [v for v in f["raft"]["versions"]
                            if v["state"] in ("uploaded", "trial", "approved", "committing")],
             300, "no version in flight")
        set_pro(pro)
    return cmd_status()


def cmd_flow() -> int:
    """good release under chat traffic -> bad release revoked -> good release with the Raft
    leader isolated mid-way. Prints timings; the judge is whatever is selected (rules first)."""
    stop = threading.Event()
    replies: list[dict] = []

    def customer() -> None:
        cookie = 0
        questions = ["Gói Pro giá bao nhiêu một tháng?", "Số tổng đài hỗ trợ là gì?",
                     "Gói Team có tốc độ bao nhiêu?"]
        n = 0
        while not stop.is_set():
            try:
                reply = api("POST", "/api/chat", {"question": questions[n % 3], "session": "flow",
                                                  "min_index": cookie}, timeout=120)
            except (OSError, RuntimeError) as exc:
                reply = {"error": {"code": "HTTP", "message": str(exc)}}
            cookie = max(cookie, int(reply.get("raft_index") or 0))
            replies.append(reply)
            n += 1
            if "error" in reply:
                stop.wait(1.0)  # a real customer waits a moment before asking again

    def release(variant: str, expect: str, during=None) -> float:
        began = time.time()
        body = api("POST", "/api/release/demo", {"variant": variant}, timeout=300)
        version = body["version"]
        print(f"v{version} ({variant}) published in {time.time() - began:.1f}s: {body['notes']}")
        if during is not None:
            during(version)
        frame = wait(lambda f: lifecycle(f, version) in ("current", "dead"), 600, f"v{version} decided")
        took = time.time() - began
        got = lifecycle(frame, version)
        row = next(r for r in frame["releases"] if r["version"] == version)
        print(f"  -> {got} after {took:.1f}s; judge {row['judge'].get('by')}: {row['judge'].get('reason')}")
        if got != expect:
            raise RuntimeError(f"v{version}: expected {expect}, got {got}")
        return took

    if not state()["raft"]["current"]:
        release("good", "current")
    worker = threading.Thread(target=customer, daemon=True)
    worker.start()
    try:
        release("good", "current")
        release("bad", "dead")

        def isolate_leader(version: int) -> None:
            wait(lambda f: lifecycle(f, version) in ("trial", "approved", "committing", "current", "dead"),
                 120, f"v{version} on trial")
            cut = api("POST", "/api/action/isolate_raft_leader", {})
            print(f"  isolated the Raft leader {cut['node']} while v{version} is "
                  f"{lifecycle(state(), version)}")

        release("price", "current", during=isolate_leader)
        api("POST", "/api/action/heal", {})
    finally:
        stop.set()
        worker.join(timeout=130)
    ok = [r for r in replies if "answer" in r]
    errors = [r["error"]["code"] for r in replies if "error" in r]
    ms = sorted(r["ms"] for r in ok)
    if ms:
        print(f"chat: {len(ok)} answers, median {ms[len(ms) // 2]} ms, max {ms[-1]} ms; "
              f"versions seen {sorted({r['version'] for r in ok})}; errors {errors}")
    api("POST", "/api/action/check", {})
    return cmd_status()


def main() -> int:
    os.chdir(ROOT)
    commands = {"up": cmd_up, "down": cmd_down, "status": cmd_status, "reset": cmd_reset,
                "flow": cmd_flow}
    name = sys.argv[1] if len(sys.argv) > 1 else ""
    if name not in commands or "-h" in sys.argv or "--help" in sys.argv:
        # never act on a request for help ("reset --help" used to reset the fleet)
        print(__doc__)
        return 2
    if name == "up":
        apps = "all"
        if "--apps" in sys.argv:
            try:
                apps = sys.argv[sys.argv.index("--apps") + 1]
            except IndexError:
                apps = ""
            if apps not in APPS_MODES:
                print("up --apps needs one of: none, last, all (default all)")
                return 2
        return cmd_up(apps)
    if name == "reset" and "--pro" in sys.argv:
        try:
            return cmd_reset(int(sys.argv[sys.argv.index("--pro") + 1]))
        except (IndexError, ValueError):
            print("reset --pro needs a whole number of đồng, e.g. --pro 200000")
            return 2
    return commands[name]()


if __name__ == "__main__":
    sys.exit(main())
