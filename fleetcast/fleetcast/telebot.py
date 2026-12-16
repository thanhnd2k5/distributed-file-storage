"""Telegram bot: alerts to the person on call, and their button press as a signed rollback.

AI detects, a person decides (human-in-the-loop rollback). The bot is a separate service, outside
the core: it reads ``bug_alert`` events from the shared log directory (raised by the post-release
monitor, by the dashboard's customer/staff reports or by ``python -m fleetcast report``) and sends
each to the allowed chats with inline buttons. It is never on the data path.

* Telegram Bot API by long polling (``getUpdates``): no webhook, the laptop sits behind NAT.
  ``sendMessage`` with an inline keyboard, ``callback_query`` for a press, ``editMessageText`` for
  "Đang quay lui… (bởi X)", then a follow-up "Xong: 12/12 máy chạy v6 (= v4)".
* Only the chat ids and user ids in ``FLEETCAST_TELEGRAM_CHATS`` count; everything else is
  ignored. A ``/start`` from an unlisted chat is logged with its chat id and user id (so the
  operator can add them) and nothing else happens.
* A press signs a Raft ``rollback`` (or one-machine ``quarantine``) with the **rollback key**: the
  leader accepts it only from the current version to one of the last 3 versions that were current
  and are not revoked. The alert id is the request id, so two presses or two people make one
  rollback. Buttons expire after 10 minutes.
* No token: one log line, then the service idles. Telegram unreachable: it keeps retrying with a
  back-off and nothing else in the fleet notices. The token is never logged.

Configuration: ``FLEETCAST_TELEGRAM_TOKEN`` or ``FLEETCAST_TELEGRAM_TOKEN_FILE`` (a Docker
secret), ``FLEETCAST_TELEGRAM_CHATS`` or ``FLEETCAST_TELEGRAM_CHATS_FILE`` (ids separated by commas,
spaces or new lines), ``FLEETCAST_ROLLBACK_KEY(_FILE)``, ``FLEETCAST_TELEGRAM_API`` (base URL;
tests point it at a fake local server).
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import time
import urllib.error
import urllib.request
from collections.abc import Callable
from pathlib import Path
from typing import Any

from fleetcast.crypto import Signer
from fleetcast.eventlog import EventLog
from fleetcast.monitor import ALERT_TTL, alert_text

DEFAULT_API = "https://api.telegram.org"
LONG_POLL = 25  # seconds getUpdates waits for news


class TelegramError(Exception):
    """A Bot API call failed (message never contains the token)."""


def _read_setting(name: str) -> str:
    value = os.environ.get(name, "").strip()
    path = os.environ.get(name + "_FILE", "").strip()
    if not value and path and Path(path).is_file():
        value = Path(path).read_text(encoding="utf-8").strip()
    return value


def parse_ids(text: str) -> set[int]:
    ids = set()
    for item in re.split(r"[,\s;]+", text or ""):
        item = item.strip()
        if re.fullmatch(r"-?\d+", item):
            ids.add(int(item))
    return ids


class TelegramApi:
    """The few Bot API methods the bot needs, over urllib (stdlib only)."""

    def __init__(self, token: str, base: str = DEFAULT_API, timeout: float = LONG_POLL + 10):
        self._token = token
        self.base = base.rstrip("/")
        self.timeout = timeout

    def _clean(self, text: str) -> str:
        return text.replace(self._token, "***") if self._token else text

    def _post(self, method: str, params: dict[str, Any], timeout: float) -> Any:
        url = f"{self.base}/bot{self._token}/{method}"
        data = json.dumps(params).encode("utf-8")
        request = urllib.request.Request(url, data=data, method="POST",
                                         headers={"Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                body = json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            try:
                detail = json.loads(exc.read().decode("utf-8")).get("description", "")
            except (ValueError, OSError):
                detail = ""
            raise TelegramError(self._clean(f"{method}: HTTP {exc.code} {detail}")) from None
        except (urllib.error.URLError, OSError, ValueError) as exc:
            reason = getattr(exc, "reason", exc)
            raise TelegramError(self._clean(f"{method}: {type(exc).__name__}: {reason}")) from None
        if not body.get("ok"):
            raise TelegramError(self._clean(f"{method}: {body.get('description', 'not ok')}"))
        return body.get("result")

    async def call(self, method: str, params: dict[str, Any] | None = None,
                   timeout: float | None = None) -> Any:
        return await asyncio.to_thread(self._post, method, params or {}, timeout or self.timeout)


def keyboard(alert: dict[str, Any]) -> dict[str, Any]:
    aid = alert["alert_id"]
    row: list[dict[str, str]] = []
    if alert.get("suggest") == "rollback" and alert.get("target"):
        row.append({"text": f"Quay lui về v{alert['target']}", "callback_data": f"rb:{aid}"})
    elif alert.get("suggest") == "quarantine" and alert.get("machine"):
        row.append({"text": f"Cách ly máy {alert['machine']}", "callback_data": f"q:{aid}"})
    row.append({"text": "Bỏ qua", "callback_data": f"ig:{aid}"})
    return {"inline_keyboard": [row]}


class FleetLink:
    """The bot's way into the fleet: a confirmed Raft read, signed decisions, machine status."""

    def __init__(self, spec, net, signer: Signer | None, me: str = "telebot"):
        from fleetcast.origin_client import OriginClient

        self.spec = spec
        self.net = net
        self.me = me
        self.signer = signer
        self.timing = spec.timing_profile()
        self.client = OriginClient(me, net, spec.origin_ids(), self.timing)

    async def view(self) -> dict[str, Any]:
        from fleetcast.state import parse_summary

        return parse_summary((await self.client.get_state(confirmed=True)).state_json)

    async def rollback(self, source: int, target: int, alert_id: str, by: int, name: str,
                       expires: int | None = None) -> dict[str, Any]:
        from fleetcast.publisher import signed_rollback

        if self.signer is None:
            raise RuntimeError("chưa có khóa quay lui (FLEETCAST_ROLLBACK_KEY_FILE)")
        return await signed_rollback(self.client, self.signer, source, target, alert_id, by, name, alert_id,
                                     expires=expires)

    async def quarantine(self, node: str, alert_id: str, by: int, name: str,
                         expires: int | None = None) -> dict[str, Any]:
        from fleetcast.publisher import signed_quarantine

        if self.signer is None:
            raise RuntimeError("chưa có khóa quay lui (FLEETCAST_ROLLBACK_KEY_FILE)")
        return await signed_quarantine(self.client, self.signer, node, f"{alert_id}:q", by, name,
                                       alert_id, "monitor: only this machine answers wrong",
                                       expires=expires)

    async def machines_on(self, version: int) -> tuple[int, int, bool]:
        """(machines running ``version``, configured machines, every live machine on it?)."""
        from fleetcast.net.base import NetError, RemoteError, pb

        peers = [p.id for p in self.spec.peers()]

        async def active(peer: str) -> int | None:
            try:
                reply = await self.net.call(self.me, peer, "Peer/Status", pb.Empty(), self.timing.rpc_timeout)
            except (NetError, RemoteError):
                return None
            return int(reply.active_version)

        actives = await asyncio.gather(*(active(p) for p in peers))
        on = sum(1 for a in actives if a == version)
        try:
            view = await self.view()
            live = {m for g in (view.get("groups") or {}).values() for m in g.get("live", [])}
        except Exception:  # noqa: BLE001
            live = set(peers)
        done = all(a == version for p, a in zip(peers, actives) if p in live)
        return on, len(peers), done


class TeleBot:
    def __init__(self, api: TelegramApi, allowed: set[int], log: EventLog, fleet: FleetLink | None,
                 clock: Callable[[], float] = time.time, ttl: float = ALERT_TTL,
                 done_timeout: float = 900.0, done_poll: float = 2.0):
        self.api = api
        self.allowed = set(allowed)
        self.log = log
        self.fleet = fleet
        self.clock = clock
        self.ttl = ttl
        self.done_timeout = done_timeout
        self.done_poll = done_poll
        self.offset = 0
        self.alerts: dict[str, dict[str, Any]] = {}  # alert_id -> {alert, messages, handled}
        self.unknown_logged: set[int] = set()
        self.reachable = True
        self.tasks: set[asyncio.Task] = set()

    # ------------------------------------------------------------ helpers --
    def _bg(self, coro) -> None:
        task = asyncio.ensure_future(coro)
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)

    async def _send(self, chat: int, text: str, markup: dict[str, Any] | None = None,
                    reply_to: int | None = None) -> dict[str, Any] | None:
        params: dict[str, Any] = {"chat_id": chat, "text": text}
        if markup is not None:
            params["reply_markup"] = markup
        if reply_to:
            params["reply_to_message_id"] = reply_to
        try:
            return await self.api.call("sendMessage", params, timeout=15)
        except TelegramError as exc:
            self.log.emit("telegram_error", method="sendMessage", chat_id=chat, error=str(exc)[:200])
            return None

    async def _edit_all(self, record: dict[str, Any], text: str) -> None:
        for chat, message in record["messages"]:
            try:
                await self.api.call("editMessageText", {"chat_id": chat, "message_id": message,
                                                        "text": text}, timeout=15)
            except TelegramError as exc:
                self.log.emit("telegram_error", method="editMessageText", chat_id=chat,
                              error=str(exc)[:200])

    async def _answer(self, callback_id: str, text: str) -> None:
        try:
            await self.api.call("answerCallbackQuery", {"callback_query_id": callback_id, "text": text},
                                timeout=15)
        except TelegramError:
            pass

    def _expired(self, alert: dict[str, Any]) -> bool:
        expires = alert.get("expires") or (alert.get("created", 0) + self.ttl * 1000)
        return self.clock() * 1000 >= float(expires)

    # ------------------------------------------------------------- events --
    async def on_event(self, event: dict[str, Any]) -> None:
        ev = event.get("ev")
        if ev == "bug_alert" and event.get("alert_id"):
            alert = {k: v for k, v in event.items() if k not in ("ts", "seq", "node", "ev", "ri")}
            if alert["alert_id"] in self.alerts or self._expired(alert):
                return
            await self.send_alert(alert)
        elif ev == "bug_alert_action" and event.get("via") != "telegram":
            record = self.alerts.get(str(event.get("alert_id")))
            if record is None or record.get("handled") or not event.get("ok", True):
                return
            record["handled"] = event.get("action")
            who = event.get("name") or "người vận hành"
            word = {"rollback": f"Đã duyệt quay lui về v{event.get('to') or record['alert'].get('target')}",
                    "quarantine": f"Đã cách ly máy {record['alert'].get('machine')}",
                    "ignore": "Đã bỏ qua"}.get(str(event.get("action")), "Đã xử lý")
            text = f"{alert_text(record['alert'])}\n\n{word} trên màn hình (bởi {who})."
            await self._edit_all(record, text)

    async def send_alert(self, alert: dict[str, Any]) -> None:
        record = {"alert": alert, "messages": [], "handled": ""}
        self.alerts[alert["alert_id"]] = record
        text = alert_text(alert)
        for chat in sorted(self.allowed):
            sent = await self._send(chat, text, keyboard(alert))
            if sent:
                record["messages"].append((chat, int(sent["message_id"])))
        self.log.emit("telegram_alert_sent", alert_id=alert["alert_id"], version=alert.get("version"),
                      chats=len(record["messages"]))

    # ------------------------------------------------------------ updates --
    async def poll_once(self, wait: int = LONG_POLL) -> int:
        """One ``getUpdates`` round; returns the number of updates handled."""
        try:
            updates = await self.api.call("getUpdates", {"offset": self.offset, "timeout": wait,
                                                         "allowed_updates": ["message", "callback_query"]},
                                          timeout=wait + 10)
        except TelegramError as exc:
            if self.reachable:
                self.reachable = False
                self.log.emit("telegram_unreachable", error=str(exc)[:200])
            raise
        if not self.reachable:
            self.reachable = True
            self.log.emit("telegram_reachable")
        for update in updates or []:
            self.offset = max(self.offset, int(update.get("update_id", 0)) + 1)
            try:
                await self.handle_update(update)
            except Exception as exc:  # noqa: BLE001 - one bad update must not stop the bot
                self.log.emit("telegram_error", method="update", error=f"{type(exc).__name__}: {exc}"[:200])
        return len(updates or [])

    def _allowed(self, chat: int | None, user: int | None) -> bool:
        return chat in self.allowed and user in self.allowed

    async def handle_update(self, update: dict[str, Any]) -> None:
        if "callback_query" in update:
            await self.on_press(update["callback_query"])
            return
        message = update.get("message") or {}
        chat = (message.get("chat") or {}).get("id")
        user = (message.get("from") or {}).get("id")
        text = str(message.get("text") or "")
        if not self._allowed(chat, user):
            if chat is not None and chat not in self.unknown_logged:
                self.unknown_logged.add(chat)
                # How the operator learns the ids to allow: the bot does nothing else for them.
                self.log.emit("telegram_unknown_chat", chat_id=chat, user_id=user,
                              username=(message.get("from") or {}).get("username"))
                print(f"telebot: ignored a message from chat {chat} (user {user}); add these ids to "
                      "FLEETCAST_TELEGRAM_CHATS to allow them", flush=True)
            return
        if text.startswith("/start") or text.startswith("/status"):
            line = "FleetCast: bot trực sự cố đã kết nối. Cảnh báo sẽ gửi vào đây."
            if self.fleet is not None:
                try:
                    view = await self.fleet.view()
                    line += f"\nBản hiện hành: v{view.get('current') or 0}."
                except Exception:  # noqa: BLE001
                    line += "\nChưa đọc được trạng thái đội máy."
            await self._send(chat, line)

    async def on_press(self, query: dict[str, Any]) -> None:
        callback_id = str(query.get("id"))
        user = (query.get("from") or {}).get("id")
        message = query.get("message") or {}
        chat = (message.get("chat") or {}).get("id")
        if not self._allowed(chat, user):
            self.log.emit("telegram_ignored", chat_id=chat, user_id=user, reason="not allowed")
            await self._answer(callback_id, "Bạn không có quyền với cảnh báo này.")
            return
        data = str(query.get("data") or "")
        action, _, alert_id = data.partition(":")
        record = self.alerts.get(alert_id)
        if record is None:
            await self._answer(callback_id, "Không còn cảnh báo này.")
            return
        alert = record["alert"]
        sender = query.get("from") or {}
        name = " ".join(x for x in (sender.get("first_name"), sender.get("last_name")) if x) \
            or sender.get("username") or str(user)
        if record.get("handled"):
            await self._answer(callback_id, "Đã có người xử lý cảnh báo này.")
            return
        if self._expired(alert):
            record["handled"] = "expired"
            await self._answer(callback_id, "Nút đã hết hạn (10 phút).")
            await self._edit_all(record, f"{alert_text(alert)}\n\nĐã hết hạn, không làm gì.")
            return
        record["handled"] = action  # one press per alert, even before Raft answers
        if action == "ig":
            await self._answer(callback_id, "Đã bỏ qua.")
            self.log.emit("bug_alert_action", alert_id=alert_id, action="ignore", ok=True,
                          via="telegram", by=user, name=name, version=alert.get("version"))
            await self._edit_all(record, f"{alert_text(alert)}\n\nĐã bỏ qua (bởi {name}).")
            return
        if action == "q":
            await self._quarantine(record, callback_id, user, name)
            return
        if action == "rb":
            await self._rollback(record, callback_id, user, name)
            return
        record["handled"] = ""
        await self._answer(callback_id, "Nút không hợp lệ.")

    async def _rollback(self, record: dict[str, Any], callback_id: str, user: int, name: str) -> None:
        alert = record["alert"]
        target = int(alert.get("target") or 0)
        try:
            if self.fleet is None:
                raise RuntimeError("bot chưa nối với đội máy")
            view = await self.fleet.view()
            current = int(view.get("current") or 0)
            if current != int(alert["version"]):
                raise RuntimeError(f"bản hiện hành đã là v{current}, cảnh báo về "
                                   f"v{alert['version']} hết hiệu lực")
            result = await self.fleet.rollback(current, target, alert["alert_id"], user, name,
                                               alert.get("expires"))
        except Exception as exc:  # noqa: BLE001 - shown to the person who pressed
            record["handled"] = ""
            reason = str(exc)[:180]
            self.log.emit("bug_alert_action", alert_id=alert["alert_id"], action="rollback", ok=False,
                          via="telegram", by=user, name=name, error=reason)
            await self._answer(callback_id, f"Không quay lui được: {reason}"[:190])
            return
        version = int(result.get("version") or 0)
        self.log.emit("bug_alert_action", alert_id=alert["alert_id"], action="rollback", ok=True,
                      via="telegram", by=user, name=name, version=version, to=target,
                      raft_index=result.get("raft_index"), duplicate=bool(result.get("duplicate")))
        await self._answer(callback_id, f"Đang quay lui về v{target}…")
        await self._edit_all(record, f"{alert_text(alert)}\n\nĐang quay lui… (bởi {name})")
        self._bg(self._report_done(record, version, target))

    async def _report_done(self, record: dict[str, Any], version: int, target: int) -> None:
        if self.fleet is None:
            return
        deadline = self.clock() + self.done_timeout
        on, total = 0, 0
        while self.clock() < deadline:
            try:
                on, total, done = await self.fleet.machines_on(version)
            except Exception:  # noqa: BLE001
                done = False
            if done and on:
                text = f"Xong: {on}/{total} máy chạy v{version} (= v{target})"
                for chat, message in record["messages"]:
                    await self._send(chat, text, reply_to=message)
                self.log.emit("telegram_rollback_done", alert_id=record["alert"]["alert_id"],
                              version=version, to=target, machines=on, total=total)
                return
            await asyncio.sleep(self.done_poll)
        for chat, message in record["messages"]:
            await self._send(chat, f"Chưa xong sau {int(self.done_timeout)} s: {on}/{total} máy chạy "
                                   f"v{version}.", reply_to=message)

    async def _quarantine(self, record: dict[str, Any], callback_id: str, user: int, name: str) -> None:
        alert = record["alert"]
        node = str(alert.get("machine") or "")
        try:
            if self.fleet is None:
                raise RuntimeError("bot chưa nối với đội máy")
            result = await self.fleet.quarantine(node, alert["alert_id"], user, name, alert.get("expires"))
        except Exception as exc:  # noqa: BLE001
            record["handled"] = ""
            reason = str(exc)[:180]
            self.log.emit("bug_alert_action", alert_id=alert["alert_id"], action="quarantine", ok=False,
                          via="telegram", by=user, name=name, machine=node, error=reason)
            await self._answer(callback_id, f"Không cách ly được: {reason}"[:190])
            return
        self.log.emit("bug_alert_action", alert_id=alert["alert_id"], action="quarantine", ok=True,
                      via="telegram", by=user, name=name, machine=node, raft_index=result.get("raft_index"),
                      duplicate=bool(result.get("duplicate")))
        await self._answer(callback_id, f"Đã cách ly máy {node}.")
        await self._edit_all(record, f"{alert_text(alert)}\n\nĐã cách ly máy {node} (bởi {name}). "
                                     "Khách không còn được gửi tới máy này.")

    # ---------------------------------------------------------------- run --
    async def run(self, events: Callable[[], list[dict[str, Any]]], stop: asyncio.Event | None = None,
                  wait: int = LONG_POLL) -> None:
        """Poll Telegram and the event source until ``stop`` is set."""
        stop = stop or asyncio.Event()
        backoff = 1.0

        async def pump_events() -> None:
            while not stop.is_set():
                for event in events():
                    try:
                        await self.on_event(event)
                    except Exception as exc:  # noqa: BLE001
                        self.log.emit("telegram_error", method="event", error=str(exc)[:200])
                await asyncio.sleep(0.5)

        pumper = asyncio.ensure_future(pump_events())
        try:
            while not stop.is_set():
                try:
                    await self.poll_once(wait)
                    backoff = 1.0
                except TelegramError:
                    await asyncio.sleep(backoff)
                    backoff = min(60.0, backoff * 2)
        finally:
            pumper.cancel()
            for task in list(self.tasks):
                task.cancel()


async def run_service(spec_path: str, logs: str) -> None:
    """``python -m fleetcast telebot``: the bot as its own process."""
    from fleetcast.config import ClusterSpec
    from fleetcast.eventlog import LogSink, LogTail
    from fleetcast.net.grpc_net import GrpcNetwork
    from fleetcast.runtime import load_optional_signer

    sink = LogSink(logs, keep_memory=False)
    log = EventLog("telebot", sink)
    token = _read_setting("FLEETCAST_TELEGRAM_TOKEN")
    allowed = parse_ids(_read_setting("FLEETCAST_TELEGRAM_CHATS"))
    if not token:
        log.emit("telegram_off", reason="no token")
        print("telebot: no FLEETCAST_TELEGRAM_TOKEN(_FILE): Telegram alerts are off "
              "(rollback still works from the dashboard and the CLI)", flush=True)
        await asyncio.Event().wait()  # idle: the service stays up, does nothing
        return
    spec = ClusterSpec.load(spec_path)
    signer = load_optional_signer(None, "rollback")
    if signer is not None and spec.rollback_public_key and signer.public_hex != spec.rollback_public_key:
        print("telebot: the rollback key does not match the spec's rollback_public_key: presses "
              "would be rejected", flush=True)
    net = GrpcNetwork(spec.addr_map())
    api = TelegramApi(token, os.environ.get("FLEETCAST_TELEGRAM_API", "").strip() or DEFAULT_API)
    bot = TeleBot(api, allowed, log, FleetLink(spec, net, signer))
    log.emit("telegram_on", chats=len(allowed), rollback_key=signer is not None)
    print(f"telebot: polling Telegram, {len(allowed)} allowed id(s), rollback key "
          f"{'loaded' if signer is not None else 'missing'}", flush=True)
    tail = LogTail(logs, from_end=True)
    try:
        await bot.run(tail.read)
    finally:
        await net.close()
