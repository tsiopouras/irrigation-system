"""Daily backups and the weekly report email."""

from __future__ import annotations

import sqlite3
from datetime import datetime, timedelta

import pytest

from app import backup, delivery

from .conftest import Api, make_client
from .test_notifications import FakeSMTP


@pytest.fixture
def farm(tmp_path, monkeypatch):
    monkeypatch.setattr(delivery.smtplib, "SMTP", FakeSMTP)
    monkeypatch.setattr(delivery.DISPATCHER, "sync", True)
    FakeSMTP.sent = []
    with make_client(str(tmp_path / "irrigation.db"), backfill_days=1) as client:
        yield Api(client)


def test_backups(farm: Api):
    reg = farm.c.app.state.registry
    assert backup.backup_due(farm.s)
    r = farm.post("/api/backups")
    name = r["backup"]["name"]
    assert name.startswith("main-") and r["backup"]["size"] > 10_000
    assert not backup.backup_due(farm.s)
    listed = farm.get("/api/backups")
    assert listed["backups"][0]["name"] == name and listed["last_backup"]
    # the copy is a complete, readable database
    p = backup.backup_file(reg, "main", name)
    n = sqlite3.connect(p).execute("SELECT COUNT(*) FROM entities WHERE kind = 'device'").fetchone()[0]
    assert n == 50
    d = farm.c.get(f"/api/backups/{name}")
    assert d.status_code == 200 and d.content[:15] == b"SQLite format 3"
    assert farm.c.get("/api/backups/..%2Firrigation.db").status_code == 404
    assert farm.c.get("/api/backups/other-1.db").status_code == 404
    assert farm.c.get("/api/backups", headers={"X-User-Id": "u-manager"}).status_code == 403
    # only the newest are kept
    for i in range(backup.KEEP + 3):
        (backup.backup_dir(reg, "main") / f"main-20200101-0000{i:02d}.db").write_bytes(b"x")
    farm.post("/api/backups")
    assert len(list(backup.backup_dir(reg, "main").glob("main-*.db"))) == backup.KEEP


def test_weekly_report_email(farm: Api):
    r = farm.c.post("/api/reports/weekly/send")
    assert r.status_code == 400 and "email channel" in r.json()["detail"]
    farm.c.put("/api/settings", json={"notification_channels": {"email": {
        "target": "owner@example.com", "config": {"smtp_host": "smtp.example.com", "smtp_port": "587"}}}})
    r = farm.post("/api/reports/weekly/send")
    assert "owner@example.com" in r["message"]
    msg = FakeSMTP.sent[0]["msg"]
    assert "weekly irrigation report" in msg["Subject"]
    names = [p.get_filename() for p in msg.iter_attachments()]
    assert any(n.endswith(".pdf") for n in names) and any(n.endswith(".csv") for n in names)
    assert "Water:" in msg.get_body(("plain",)).get_content()


def test_weekly_report_is_due_once_a_week(farm: Api):
    s = farm.s
    local = datetime.fromtimestamp(s.now, s.tz)
    farm.c.put("/api/settings", json={"weekly_report_enabled": True, "weekly_report_day": local.weekday(),
                                      "weekly_report_hour": 0})
    assert backup.weekly_due(s)
    s.db.set_kv("weekly_report_week", "{}-{}".format(*local.isocalendar()[:2]))
    assert not backup.weekly_due(s)
    other = (local + timedelta(days=1)).weekday()
    farm.c.put("/api/settings", json={"weekly_report_day": other})
    s.db.delete_kv("weekly_report_week")
    assert not backup.weekly_due(s)
