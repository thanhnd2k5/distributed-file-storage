"""Dashboard (sim): scene 10, the leaky release caught by the post-release watch and rolled back
by a person ("Duyệt thay trên màn hình"), then the customer "Báo sai" button and the staff report.
"""

import time

from fastapi.testclient import TestClient

from fleetcast.dashboard.server import create_app


def _frame(client):
    return client.get("/api/state").json()


def test_scene_10_reports_and_screen_decisions(monkeypatch):
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    monkeypatch.delenv("ANTHROPIC_API_KEY_FILE", raising=False)
    with TestClient(create_app("sim")) as client:
        frame = _frame(client)
        assert set(frame["more_scenes"]) == {"10", "11"}
        assert client.post("/api/scene/10").status_code == 200
        decided = None
        deadline = time.time() + 240
        while time.time() < deadline:
            frame = _frame(client)
            pending = (frame.get("watch") or {}).get("pending")
            if pending and decided is None:
                assert pending["suggest"] == "rollback" and pending["version"] == 3
                assert pending["target"] == 2 and len(pending["rooms"]) >= 2
                decided = client.post("/api/action/alert", json={"alert_id": pending["alert_id"],
                                                                 "action": "rollback"})
                assert decided.status_code == 200, decided.text
                assert decided.json()["version"] == 4
                again = client.post("/api/action/alert", json={"alert_id": pending["alert_id"],
                                                               "action": "rollback"})
                assert again.status_code == 409  # already handled
            if frame["scene"]["status"] not in ("running", "idle"):
                break
            time.sleep(0.3)
        scene = frame["scene"]
        assert scene["status"] == "done", scene
        assert scene["result"]["rollback"] == 4 and scene["result"]["machines"] == 12
        assert all(i["state"] in ("pass", "idle") for i in frame["invariants"]["items"])
        watch = frame["watch"]
        assert watch["probes"] > 0 and any(v["version"] == 3 and v["wrong"] > 0 for v in watch["versions"])
        assert [a["action"] for a in watch["actions"]][:1] == ["rollback"]

        # customer "Báo sai": distinct sessions, one session counted once, then one alert
        assert watch["current"] == 4

        def report(session):
            return client.post("/api/report", json={"session": session, "version": 4,
                                                    "question": "Đổi Basic sang Pro thêm bao nhiêu?",
                                                    "answer": "35.000 đồng", "served_by": "A4"}).json()

        assert report("s1")["counted"] == 1 and not report("s1")["alert"]
        assert report("s1")["counted"] == 1
        assert report("s2")["counted"] == 2
        third = report("s3")
        assert third["alert"] and third["counted"] == 3
        assert not report("s4")["alert"]  # one alert while it is open
        pending = _frame(client)["watch"]["pending"]
        assert pending["source"] == "customer" and pending["suggest"] == "rollback"
        assert pending["target"] == 2  # v3 was left by a rollback: not a target
        ignored = client.post("/api/action/alert", json={"alert_id": pending["alert_id"], "action": "ignore"})
        assert ignored.status_code == 200 and _frame(client)["watch"]["pending"] is None
        assert client.post("/api/report", json={"version": 4}).status_code == 400  # no session

        # staff "Báo lỗi bản này": an alert at once
        staff = client.post("/api/action/report", json={"note": "giá Team sai khi đổi gói"})
        assert staff.status_code == 200 and staff.json()["version"] == 4
        pending = _frame(client)["watch"]["pending"]
        assert pending["source"] == "staff" and pending["note"] == "giá Team sai khi đổi gói"
        assert client.post("/api/action/monitor", json={"on": False}).status_code == 200
        assert _frame(client)["watch"]["monitor"]["on"] is False
