"""Notification channels.

The demo delivers in-app notifications only. Email, push and webhook channels exist as
documented placeholders so real integrations can be added without touching the alert engine:
implement `deliver()` and enable the channel in Settings.
"""

from __future__ import annotations

import json
import uuid
from abc import ABC, abstractmethod
from typing import TYPE_CHECKING, Any

from .models import Alert, Settings

if TYPE_CHECKING:  # pragma: no cover
    from .db import Database

SEVERITY_RANK = {"info": 0, "warning": 1, "critical": 2}


class NotificationChannel(ABC):
    key: str = ""
    title: str = ""
    implemented: bool = False

    @abstractmethod
    def deliver(self, alert: Alert, kind: str, now: float) -> None: ...

    def describe(self) -> dict[str, Any]:
        return {"key": self.key, "title": self.title, "implemented": self.implemented}


class InAppChannel(NotificationChannel):
    key = "in_app"
    title = "In-app notifications"
    implemented = True

    def __init__(self, db: "Database"):
        self.db = db

    def deliver(self, alert: Alert, kind: str, now: float) -> None:
        nid = uuid.uuid4().hex[:12]
        prefix = {"new": "", "escalated": "Escalated: ", "resolved": "Resolved: "}.get(kind, "")
        data = {
            "id": nid,
            "ts": now,
            "kind": kind,
            "alert_id": alert.id,
            "severity": alert.severity if kind != "resolved" else "info",
            "title": prefix + alert.title,
            "zone_id": alert.zone_id,
        }
        self.db.execute("INSERT INTO notifications (id, ts, read, data) VALUES (?, ?, 0, ?)",
                        (nid, now, json.dumps(data)))


class _PlaceholderChannel(NotificationChannel):
    def deliver(self, alert: Alert, kind: str, now: float) -> None:
        # Intentionally does nothing: not configured in the demo.
        return None


class EmailChannel(_PlaceholderChannel):
    key = "email"
    title = "Email (placeholder — SMTP not configured)"


class PushChannel(_PlaceholderChannel):
    key = "push"
    title = "Mobile push (placeholder — no push service configured)"


class WebhookChannel(_PlaceholderChannel):
    key = "webhook"
    title = "Webhook / SMS gateway (placeholder — no endpoint configured)"


class NotificationService:
    def __init__(self, db: "Database", settings: Settings):
        self.db = db
        self.settings = settings
        self.channels: dict[str, NotificationChannel] = {
            c.key: c for c in (InAppChannel(db), EmailChannel(), PushChannel(), WebhookChannel())
        }
        self.muted = False  # used while generating historical backfill

    def dispatch(self, alert: Alert, kind: str, now: float) -> None:
        if self.muted:
            return
        for key, channel in self.channels.items():
            cfg = self.settings.notification_channels.get(key)
            if not cfg or not cfg.enabled:
                continue
            sev = alert.severity if kind != "resolved" else "info"
            if kind == "resolved" and alert.severity == "info":
                continue
            if SEVERITY_RANK[sev] < SEVERITY_RANK[cfg.min_severity] and kind != "resolved":
                continue
            channel.deliver(alert, kind, now)

    def list(self, limit: int = 30) -> list[dict[str, Any]]:
        rows = self.db.query("SELECT data, read FROM notifications ORDER BY ts DESC LIMIT ?", (limit,))
        out = []
        for r in rows:
            d = json.loads(r["data"])
            d["read"] = bool(r["read"])
            out.append(d)
        return out

    def unread_count(self) -> int:
        return self.db.query("SELECT COUNT(*) AS n FROM notifications WHERE read = 0")[0]["n"]

    def mark_all_read(self) -> None:
        self.db.execute("UPDATE notifications SET read = 1 WHERE read = 0")
        self.db.commit()

    def describe(self) -> list[dict[str, Any]]:
        out = []
        for key, ch in self.channels.items():
            cfg = self.settings.notification_channels.get(key)
            out.append({**ch.describe(), **(cfg.model_dump() if cfg else {})})
        return out
