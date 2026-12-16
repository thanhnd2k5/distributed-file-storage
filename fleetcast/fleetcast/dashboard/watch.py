"""The dashboard's "Giám sát sau phát hành" block, built from log events alone.

Sim and live read the same events (``probe_result``, ``bug_report``, ``bug_alert``,
``bug_alert_action``, ``monitor_state``), so both show the same panel: wrong-probe rate by
version and by machine, customer reports, the pending alert and what people decided.
Probe answers never count as customer traffic (the gateway logs them as ``probe_reply``).
"""

from __future__ import annotations

import time
from collections import defaultdict, deque
from typing import Any

from fleetcast.monitor import AlertBook

MACHINE_WINDOW = 20  # probes per machine shown on the card


class Watch:
    def __init__(self, report_threshold: int = 3, report_window: float = 300.0):
        # The dashboard's own book: customer "Báo sai" and staff reports (probe alerts are the
        # monitor's; the dashboard only shows them).
        self.book = AlertBook(report_threshold=report_threshold, report_window=report_window)
        self.by_version: dict[int, list[int]] = defaultdict(lambda: [0, 0])  # version -> [ok, wrong]
        self.by_machine: dict[str, deque[tuple[int, bool]]] = defaultdict(
            lambda: deque(maxlen=MACHINE_WINDOW))
        self.wrong: deque[dict[str, Any]] = deque(maxlen=6)
        self.alerts: dict[str, dict[str, Any]] = {}
        self.actions: deque[dict[str, Any]] = deque(maxlen=6)
        self.reports: deque[dict[str, Any]] = deque(maxlen=40)
        self.monitor: dict[str, Any] = {"on": False}
        self.probes = 0
        self.damaged: dict[str, bool] = {}  # app host -> its system prompt is damaged (prompt_fault)

    def on_event(self, event: dict[str, Any]) -> None:
        ev = event.get("ev")
        if ev == "probe_result":
            if event.get("ok") is None:
                return
            ok = bool(event.get("ok"))
            version = int(event.get("version") or 0)
            self.probes += 1
            self.by_version[version][0 if ok else 1] += 1
            self.by_machine[str(event.get("machine"))].append((version, ok))
            if not ok:
                self.wrong.appendleft({k: event.get(k) for k in (
                    "version", "machine", "room", "question", "answer", "expected", "why", "ts")})
        elif ev == "prompt_fault":
            self.damaged[str(event.get("node"))] = bool(event.get("on"))
        elif ev == "monitor_state":
            self.monitor = {k: event.get(k) for k in ("on", "interval", "window", "threshold", "judge")}
        elif ev == "bug_report":
            self.reports.appendleft({k: event.get(k) for k in (
                "source", "version", "session", "question", "answer", "note", "by", "ts")})
        elif ev == "bug_alert" and event.get("alert_id"):
            alert = {k: v for k, v in event.items() if k not in ("seq", "ri")}
            alert["raised_by"] = event.get("node")
            self.alerts[alert["alert_id"]] = alert
            self.book.remember(alert)
        elif ev == "bug_alert_action":
            self.actions.appendleft({k: event.get(k) for k in (
                "alert_id", "action", "ok", "via", "by", "name", "version", "to", "machine", "error",
                "duplicate", "ts")})
            alert = self.alerts.get(str(event.get("alert_id")))
            if alert is not None and event.get("ok", True) and not alert.get("action"):
                alert["action"] = event.get("action")
                alert["decided_by"] = event.get("name") or event.get("by")
                alert["via"] = event.get("via")
            self.book.act(str(event.get("alert_id")), str(event.get("action")), bool(event.get("ok", True)))

    def pending(self, current: int) -> dict[str, Any] | None:
        now = time.time() * 1000
        open_ = [a for a in self.alerts.values()
                 if not a.get("action") and now < float(a.get("expires") or 0)
                 and int(a.get("version") or 0) == int(current or 0)]
        if not open_:
            return None
        # A probe alert first (it carries the evidence), then the newest.
        open_.sort(key=lambda a: (a.get("source") == "monitor", a.get("created") or 0), reverse=True)
        return open_[0]

    def frame(self, current: int) -> dict[str, Any]:
        versions = [{"version": v, "ok": ok, "wrong": wrong}
                    for v, (ok, wrong) in sorted(self.by_version.items())][-4:]
        machines = []
        for machine, rows in sorted(self.by_machine.items()):
            mine = [ok for v, ok in rows if v == current] or [ok for _, ok in rows]
            machines.append({"machine": machine, "total": len(mine),
                             "wrong": sum(1 for ok in mine if not ok)})
        sessions = self.book.sessions(int(current or 0)) if current else 0
        return {
            "monitor": self.monitor,
            "probes": self.probes,
            "versions": versions,
            "machines": machines,
            "wrong": list(self.wrong)[:3],
            "pending": self.pending(current),
            "actions": list(self.actions)[:3],
            "damaged": sorted(node for node, on in self.damaged.items() if on),
            "reports": {"sessions": sessions, "threshold": self.book.report_threshold,
                        "recent": [r for r in self.reports if r.get("version") == current][:3]},
        }
