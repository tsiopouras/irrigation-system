"""Notification channels: in-app, Telegram, email, SMS and webhook (see delivery.py)."""

from __future__ import annotations

import json
import uuid
from abc import ABC, abstractmethod
from typing import TYPE_CHECKING, Any, Callable, Optional

from . import delivery
from .models import Alert, ChannelConfig, Settings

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


class ExternalChannel(NotificationChannel):
    """Telegram, email, SMS or webhook: messages go through the background dispatcher."""

    implemented = True
    TITLES = {"telegram": "Telegram", "email": "Email", "sms": "SMS (Twilio)", "webhook": "Webhook"}

    def __init__(self, key: str, service: "NotificationService"):
        self.key = key
        self.title = self.TITLES[key]
        self.service = service

    def deliver(self, alert: Alert, kind: str, now: float) -> None:
        cfg = self.service.settings.notification_channels.get(self.key)
        if cfg is None:
            return
        subject, text, payload = self.service.compose(alert, kind)
        if delivery.browser():
            delivery.log(self.service.db, {"id": uuid.uuid4().hex[:12], "channel": self.key, "subject": subject,
                                           "target": cfg.target, "alert_id": alert.id}, "skipped",
                         "Not sent: this copy runs only in the browser (use the server version)")
            return
        delivery.DISPATCHER.submit({"db": self.service.db, "channel": self.key, "cfg": dict(cfg.config),
                                    "target": cfg.target, "subject": subject, "text": text, "payload": payload,
                                    "alert_id": alert.id})


class NotificationService:
    def __init__(self, db: "Database", settings: Settings, farm_name: Optional[Callable[[], str]] = None):
        self.db = db
        self.settings = settings
        self.farm_name = farm_name or (lambda: "Farm")
        self.channels: dict[str, NotificationChannel] = {"in_app": InAppChannel(db)}
        for key in ("telegram", "email", "sms", "webhook"):
            self.channels[key] = ExternalChannel(key, self)
        self.muted = False  # used while generating historical backfill

    def compose(self, alert: Alert, kind: str) -> tuple[str, str, dict[str, Any]]:
        farm = self.farm_name()
        label = {"new": alert.severity.upper(), "escalated": "ESCALATED", "resolved": "RESOLVED"}.get(kind, alert.severity.upper())
        icon = {"critical": "🔴", "warning": "🟠", "info": "🔵"}.get(alert.severity, "") if kind != "resolved" else "✅"
        subject = f"{icon} [{label}] {farm}: {alert.title}"
        lines = [alert.description] if kind != "resolved" else [f"Resolved: {alert.title}."]
        if alert.suggested_action and kind != "resolved":
            lines.append(f"What to do: {alert.suggested_action}")
        url = (self.settings.public_url or "").rstrip("/")
        if url:
            lines.append(f"{url}/alerts")
        payload = {"event": f"alert.{kind}", "farm": farm, "alert": alert.model_dump()}
        return subject, "\n".join(lines), payload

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
            if kind == "resolved" and (not cfg.send_resolved
                                       or SEVERITY_RANK[alert.severity] < SEVERITY_RANK[cfg.min_severity]):
                continue
            channel.deliver(alert, kind, now)

    def send_test(self, key: str) -> str:
        """Send a test message on one channel now (not queued) and return what happened."""
        cfg = self.settings.notification_channels.get(key)
        if cfg is None or key not in delivery.SENDERS:
            raise ValueError("Unknown channel")
        if delivery.browser():
            raise ValueError("Messages can only be sent by the server version")
        farm = self.farm_name()
        subject = f"✅ [TEST] {farm}: notifications work"
        text = f"This is a test message from the irrigation system of {farm}. Alerts will arrive like this."
        job = {"id": uuid.uuid4().hex[:12], "db": self.db, "channel": key, "cfg": dict(cfg.config),
               "target": cfg.target, "subject": subject, "text": text,
               "payload": {"event": "test", "farm": farm, "message": text}}
        delivery.log(self.db, job, "queued", "")
        try:
            result = delivery.SENDERS[key](job["cfg"], job["target"], subject, text, job["payload"])
        except Exception as exc:  # noqa: BLE001 - shown to the person testing
            delivery.log(self.db, job, "failed", str(exc)[:300])
            raise ValueError(f"Not sent: {exc}") from exc
        delivery.log(self.db, job, "sent", result)
        return result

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
            cfg = self.settings.notification_channels.get(key) or ChannelConfig()
            d = cfg.model_dump()
            d["config"] = delivery.mask(cfg.config)
            out.append({**ch.describe(), **d, "fields": delivery.FIELDS.get(key, [])})
        return out
