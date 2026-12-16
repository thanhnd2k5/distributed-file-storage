"""The Telegram bot (fleetcast/telebot.py) against a fake Bot API server on 127.0.0.1: no real
network, no real token.

* an alert goes to the allowed chats with "Quay lui về vK" / "Bỏ qua" buttons;
* a press from a chat or user not on the list is ignored;
* two presses (one person twice, or two people) make one rollback; the message becomes
  "Đang quay lui… (bởi X)", then "Xong: 12/12 máy chạy vN (= vK)";
* an expired button does nothing;
* Telegram unreachable: the bot keeps retrying quietly, the fleet is unaffected and the operator's
  rollback still works; no token: one log line, then the service idles;
* the token never appears in the logs.
"""

import asyncio
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from fleetcast.cluster import SimCluster
from fleetcast.config import demo_spec
from fleetcast.eventlog import EventLog, LogSink, read_log_dir
from fleetcast.telebot import TeleBot, TelegramApi, TelegramError, keyboard, parse_ids, run_service

TOKEN = "123456:TEST-not-a-real-token"
ALLOWED = 5550001
ALSO = 5550002  # a second person on call (a group would list the chat id and each user id)
STRANGER = 9990009


class FakeTelegram:
    """Bot API stand-in: records every call; getUpdates hands out queued updates."""

    def __init__(self):
        self.calls: list[tuple[str, dict]] = []
        self.updates: list[dict] = []
        self.next_message = 100
        self.lock = threading.Lock()
        fake = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                body = json.loads(self.rfile.read(length) or b"{}")
                parts = self.path.strip("/").split("/")
                if len(parts) != 2 or parts[0] != f"bot{TOKEN}":
                    self.send_response(401)
                    self.end_headers()
                    self.wfile.write(json.dumps({"ok": False, "description": "Unauthorized"}).encode())
                    return
                result = fake.handle(parts[1], body)
                data = json.dumps({"ok": True, "result": result}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def handle(self, method: str, body: dict):
        with self.lock:
            self.calls.append((method, body))
            if method == "getUpdates":
                out = [u for u in self.updates if u["update_id"] >= body.get("offset", 0)]
                self.updates = []
                return out
            if method == "sendMessage":
                self.next_message += 1
                return {"message_id": self.next_message, "chat": {"id": body["chat_id"]}}
            return True

    def of(self, method: str) -> list[dict]:
        with self.lock:
            return [body for name, body in self.calls if name == method]

    def close(self):
        self.server.shutdown()
        self.server.server_close()


class FakeFleet:
    """The bot's link to the fleet, recorded: current v3, rollback makes v4 (= v2)."""

    def __init__(self, current: int = 3):
        self.current = current
        self.rollbacks: list[tuple] = []
        self.quarantines: list[tuple] = []

    async def view(self):
        return {"current": self.current}

    async def rollback(self, source, target, alert_id, by, name, expires=None):
        self.rollbacks.append((source, target, alert_id, by, name))
        return {"version": self.current + 1, "raft_index": 42}

    async def quarantine(self, node, alert_id, by, name, expires=None):
        self.quarantines.append((node, alert_id, by))
        return {"node": node, "raft_index": 43}

    async def machines_on(self, version):
        return 12, 12, True


def _alert(**extra):
    now = int(time.time() * 1000)
    return {"ev": "bug_alert", "alert_id": "al-test1", "version": 3, "label": "v3", "source": "monitor",
            "suggest": "rollback", "target": 2, "targets": [2, 1], "machine": "", "wrong": 4, "total": 10,
            "threshold": 3, "machines": ["A4", "C4"], "rooms": ["A", "C"],
            "examples": [{"question": "Đổi từ Basic sang Pro thêm bao nhiêu?", "answer": "Thêm 40.000 đồng.",
                          "expected": "Thêm 35.000 đồng.", "machine": "A4"}],
            "created": now, "expires": now + 600_000, **extra}


def _press(update_id, user, chat=None, data="rb:al-test1", message_id=101, first="Lan"):
    return {"update_id": update_id, "callback_query": {
        "id": f"cb{update_id}", "from": {"id": user, "first_name": first}, "data": data,
        "message": {"message_id": message_id, "chat": {"id": chat if chat is not None else user}}}}


def _bot(fake, tmp_path, fleet=None, **kw):
    log = EventLog("telebot", LogSink(tmp_path, keep_memory=True))
    api = TelegramApi(TOKEN, fake.url if fake else "http://127.0.0.1:9", timeout=5)
    return TeleBot(api, {ALLOWED, ALSO}, log, fleet, done_poll=0.05, **kw), log


def test_alert_buttons_allowed_ids_and_one_rollback_for_two_presses(tmp_path, run):
    fake = FakeTelegram()
    fleet = FakeFleet()

    async def scenario():
        bot, log = _bot(fake, tmp_path, fleet)
        await bot.on_event(_alert())
        sent = fake.of("sendMessage")
        assert {m["chat_id"] for m in sent} == {ALLOWED, ALSO}
        assert "v3" in sent[0]["text"] and "Đổi từ Basic sang Pro" in sent[0]["text"]
        buttons = sent[0]["reply_markup"]["inline_keyboard"][0]
        assert [b["text"] for b in buttons] == ["Quay lui về v2", "Bỏ qua"]
        assert buttons[0]["callback_data"] == "rb:al-test1"
        await bot.on_event(_alert())  # the same alert seen twice in the log: sent once
        assert len(fake.of("sendMessage")) == 2

        # a stranger's message and press: ignored
        fake.updates = [
            {"update_id": 1, "message": {"message_id": 5, "chat": {"id": STRANGER}, "from": {"id": STRANGER},
                                         "text": "/start"}},
            _press(2, STRANGER),
            _press(3, STRANGER, chat=ALLOWED),  # an allowed chat, but a user not on the list
        ]
        await bot.poll_once(wait=0)
        assert fleet.rollbacks == [] and len(fake.of("sendMessage")) == 2
        assert any(e["ev"] == "telegram_unknown_chat" for e in log.sink.events)

        # two presses (the same person twice, then a colleague): one rollback
        fake.updates = [_press(4, ALLOWED), _press(5, ALLOWED), _press(6, ALSO, first="Minh")]
        await bot.poll_once(wait=0)
        assert len(fleet.rollbacks) == 1 and fleet.rollbacks[0][:4] == (3, 2, "al-test1", ALLOWED)
        edits = [m["text"] for m in fake.of("editMessageText")]
        assert edits and all(text.endswith("Đang quay lui… (bởi Lan)") for text in edits)
        answers = [m["text"] for m in fake.of("answerCallbackQuery")]
        assert answers.count("Đã có người xử lý cảnh báo này.") == 2
        for _ in range(100):
            if sum("Xong" in m["text"] for m in fake.of("sendMessage")) >= 2:
                break
            await asyncio.sleep(0.02)
        done = [m for m in fake.of("sendMessage") if m["text"].startswith("Xong")]
        assert [m["text"] for m in done] == ["Xong: 12/12 máy chạy v4 (= v2)"] * 2
        actions = [e for e in log.sink.events if e["ev"] == "bug_alert_action"]
        assert [(a["action"], a["ok"], a["via"], a["by"]) for a in actions] == \
            [("rollback", True, "telegram", ALLOWED)]
        assert offset_after(bot) == 7

    try:
        run(scenario(), timeout=30)
    finally:
        fake.close()
    _no_token_in_logs(tmp_path)


def offset_after(bot):
    return bot.offset


def test_expired_buttons_ignore_and_quarantine(tmp_path, run):
    fake = FakeTelegram()
    fleet = FakeFleet()

    async def scenario():
        clock = [time.time()]
        bot, log = _bot(fake, tmp_path, fleet, clock=lambda: clock[0])
        await bot.on_event(_alert())
        clock[0] += 601  # buttons last 10 minutes
        fake.updates = [_press(1, ALLOWED)]
        await bot.poll_once(wait=0)
        assert fleet.rollbacks == []
        assert fake.of("editMessageText")[-1]["text"].endswith("Đã hết hạn, không làm gì.")
        # "Bỏ qua"
        await bot.on_event(_alert(alert_id="al-test2", created=int(clock[0] * 1000),
                                  expires=int(clock[0] * 1000) + 600_000))
        fake.updates = [_press(2, ALLOWED, data="ig:al-test2")]
        await bot.poll_once(wait=0)
        assert fleet.rollbacks == [] and "Đã bỏ qua (bởi Lan)" in fake.of("editMessageText")[-1]["text"]
        # a one-machine alert: "Cách ly máy B4"
        single = _alert(alert_id="al-test3", suggest="quarantine", machine="B4", machines=["B4"], rooms=["B"],
                        created=int(clock[0] * 1000), expires=int(clock[0] * 1000) + 600_000)
        assert [b["text"] for b in keyboard(single)["inline_keyboard"][0]] == ["Cách ly máy B4", "Bỏ qua"]
        await bot.on_event(single)
        fake.updates = [_press(3, ALSO, data="q:al-test3")]
        await bot.poll_once(wait=0)
        assert fleet.quarantines == [("B4", "al-test3", ALSO)]
        # a decision made on the screen updates the Telegram message too
        await bot.on_event(_alert(alert_id="al-test4", created=int(clock[0] * 1000),
                                  expires=int(clock[0] * 1000) + 600_000))
        await bot.on_event({"ev": "bug_alert_action", "alert_id": "al-test4", "action": "rollback",
                            "ok": True, "via": "dashboard", "name": "Người vận hành", "to": 2})
        assert "trên màn hình (bởi Người vận hành)" in fake.of("editMessageText")[-1]["text"]

    try:
        run(scenario(), timeout=30)
    finally:
        fake.close()


def test_telegram_unreachable_core_unaffected_operator_rollback_works(tmp_path, run):
    async def scenario():
        cluster = await SimCluster(demo_spec(timing="fast", chunk_size=64 * 1024)).start()
        bot, log = _bot(None, tmp_path, FakeFleet())  # nothing listens on port 9
        stop = asyncio.Event()
        task = asyncio.ensure_future(bot.run(lambda: [], stop, wait=0))
        try:
            try:
                await bot.poll_once(wait=0)
                raise AssertionError("an unreachable Telegram must raise TelegramError")
            except TelegramError as exc:
                assert TOKEN not in str(exc)
            await cluster.wait_leader()
            await cluster.wait_groups()
            await cluster.publish(cluster.demo_package(1), approve=True)
            await cluster.wait_active(1, timeout=40)
            await cluster.publish(cluster.demo_package(2), approve=True)
            await cluster.wait_active(2, timeout=40)
            result = await cluster.rollback(1)  # the operator's rollback, no bot involved
            await cluster.wait_active(result.version, timeout=40)
            assert cluster.state().current == 3 and cluster.state().versions[3]["state"] == "current"
            assert not task.done()  # the bot is still retrying, quietly
            unreachable = [e for e in log.sink.events if e["ev"] == "telegram_unreachable"]
            assert len(unreachable) == 1
        finally:
            stop.set()
            await asyncio.wait_for(task, 10)
            await cluster.stop()

    run(scenario(), timeout=120)
    _no_token_in_logs(tmp_path)


def test_no_token_one_line_then_idle(tmp_path, monkeypatch, run, capsys):
    for name in ("FLEETCAST_TELEGRAM_TOKEN", "FLEETCAST_TELEGRAM_TOKEN_FILE", "FLEETCAST_TELEGRAM_CHATS",
                 "FLEETCAST_TELEGRAM_CHATS_FILE"):
        monkeypatch.delenv(name, raising=False)
    empty = tmp_path / "token"
    empty.write_text("", encoding="utf-8")
    monkeypatch.setenv("FLEETCAST_TELEGRAM_TOKEN_FILE", str(empty))

    async def scenario():
        try:
            await asyncio.wait_for(run_service(str(tmp_path / "no-spec.json"), str(tmp_path / "logs")), 0.5)
        except asyncio.TimeoutError:
            return  # idles: still running, nothing else happened
        raise AssertionError("the bot without a token must idle, not exit")

    run(scenario(), timeout=10)
    events = read_log_dir(tmp_path / "logs")
    assert [e["ev"] for e in events] == ["telegram_off"]
    assert capsys.readouterr().out.count("\n") == 1


def test_parse_ids_and_token_never_logged(tmp_path, run):
    assert parse_ids(f"{ALLOWED}, {ALSO}\n-1001234 junk") == {ALLOWED, ALSO, -1001234}
    fake = FakeTelegram()

    async def scenario():
        log = EventLog("telebot", LogSink(tmp_path, keep_memory=False))
        bad = TeleBot(TelegramApi(TOKEN + "x", fake.url, timeout=5), {ALLOWED}, log, None)
        await bad.send_alert(_alert()["alert_id"] and {k: v for k, v in _alert().items() if k != "ev"})
        try:
            await bad.poll_once(wait=0)
        except TelegramError as exc:
            assert "401" in str(exc) and TOKEN not in str(exc)

    try:
        run(scenario(), timeout=20)
    finally:
        fake.close()
    _no_token_in_logs(tmp_path)


def _no_token_in_logs(directory: Path):
    for path in Path(directory).rglob("*.jsonl"):
        assert TOKEN.split(":")[1] not in path.read_text(encoding="utf-8")


def test_fleet_link_counts_machines_from_real_peer_status():
    """machines_on reads the real Peer/Status message (field active_version), not a fake."""
    import asyncio

    from fleetcast.config import demo_spec
    from fleetcast.net.base import pb
    from fleetcast.telebot import FleetLink

    spec = demo_spec()
    peers = [p.id for p in spec.peers()]

    class Net:
        async def call(self, src, dst, method, request, timeout):
            assert method == "Peer/Status"
            return pb.PeerStatus(id=dst, active_version=13 if dst != peers[0] else 12)

    link = FleetLink(spec, Net(), None)

    async def view():
        return {"groups": {"all": {"live": peers}}}

    link.view = view
    on, total, done = asyncio.run(link.machines_on(13))
    assert (on, total) == (len(peers) - 1, len(peers))
    assert not done
