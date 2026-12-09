"""AlertEngine: turns monitoring conditions into de-duplicated alerts.

* One alert per ongoing problem: conditions are keyed (e.g. ``battery:SM-07``). While the
  key stays active the existing alert is updated (``last_seen_at``, severity, occurrences)
  instead of a new alert being created every simulation tick.
* Severity changes (warning -> critical) update the same alert and notify again.
* When a condition disappears for longer than the resolve delay, the alert is resolved
  automatically with a note, which avoids flapping.
* A user may resolve an alert manually; if the condition is still present it is suppressed
  until the condition clears, so it does not immediately re-open.
* Informational alerts from events (irrigation completed, rain detected, sensor reconnected)
  are created directly and close themselves after a few hours.
"""

from __future__ import annotations

import json
import uuid
from typing import TYPE_CHECKING, Any, Callable, Optional

from ..models import Alert
from .monitoring import Condition

if TYPE_CHECKING:  # pragma: no cover
    from ..db import Database
    from ..notifications import NotificationService

INFO_AUTO_CLOSE_S = 6 * 3600
SEVERITY_RANK = {"info": 0, "warning": 1, "critical": 2}


class AlertEngine:
    def __init__(self, db: "Database", notifier: "NotificationService",
                 log_event: Callable[..., Any]):
        self.db = db
        self.notifier = notifier
        self.log_event = log_event
        self.open: dict[str, Alert] = {}
        self.missing_since: dict[str, float] = {}
        self.suppressed: set[str] = set()
        self.resolve_delay_s = 300.0
        self.load()

    # ------------------------------------------------------------------ persistence
    def load(self) -> None:
        self.open = {}
        for r in self.db.query("SELECT data FROM alerts WHERE status != 'resolved'"):
            a = Alert.model_validate_json(r["data"])
            self.open[a.key] = a

    def save(self, a: Alert) -> None:
        self.db.execute(
            "INSERT INTO alerts (id, key, status, severity, zone_id, created_at, data) "
            "VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status = excluded.status, "
            "severity = excluded.severity, data = excluded.data",
            (a.id, a.key, a.status, a.severity, a.zone_id, a.created_at, a.model_dump_json()),
        )

    def is_open(self, key: str) -> bool:
        return key in self.open

    # ------------------------------------------------------------------ processing
    def process(self, conditions: list[Condition], now: float) -> list[Alert]:
        """Apply the current set of conditions. Returns alerts created in this pass."""
        created: list[Alert] = []
        active_keys = set()
        for c in conditions:
            active_keys.add(c.key)
            self.missing_since.pop(c.key, None)
            if c.key in self.suppressed:
                continue
            existing = self.open.get(c.key)
            if existing is None:
                a = Alert(
                    id=uuid.uuid4().hex[:12], key=c.key, rule=c.rule, severity=c.severity,  # type: ignore[arg-type]
                    title=c.title, description=c.description, suggested_action=c.suggested_action,
                    target_type=c.target_type, target_id=c.target_id, zone_id=c.zone_id,  # type: ignore[arg-type]
                    device_ids=c.device_ids, created_at=now, updated_at=now, last_seen_at=now,
                    technical=c.technical, source="monitoring",
                )
                self.open[c.key] = a
                self.save(a)
                created.append(a)
                self.log_event("alert_raised", a.title, a.description, severity=a.severity,
                               zone_id=a.zone_id, device_id=a.device_ids[0] if a.device_ids else None,
                               data={"alert_id": a.id, "rule": a.rule})
                self.notifier.dispatch(a, "new", now)
            else:
                escalated = SEVERITY_RANK[c.severity] > SEVERITY_RANK[existing.severity]
                changed = (c.severity != existing.severity or c.title != existing.title)
                existing.last_seen_at = now
                existing.description = c.description
                existing.technical = c.technical
                existing.device_ids = c.device_ids
                if changed:
                    existing.severity = c.severity  # type: ignore[assignment]
                    existing.title = c.title
                    existing.suggested_action = c.suggested_action
                    existing.updated_at = now
                    existing.occurrences += 1
                    if escalated:
                        # an escalated alert needs attention again
                        existing.status = "active"
                        self.log_event("alert_escalated", f"Escalated to {c.severity}: {c.title}",
                                       c.description, severity=c.severity, zone_id=c.zone_id,
                                       data={"alert_id": existing.id})
                        self.notifier.dispatch(existing, "escalated", now)
                self.save(existing)

        # resolve monitoring alerts whose condition is gone
        for key in list(self.open):
            a = self.open[key]
            if a.source != "monitoring" or key in active_keys:
                continue
            since = self.missing_since.setdefault(key, now)
            if now - since >= self.resolve_delay_s:
                self._close(a, now, by="system",
                            note="Resolved automatically: the condition returned to normal.")
        # info event alerts close themselves
        for key in list(self.open):
            a = self.open[key]
            if a.source == "event" and now - a.created_at >= INFO_AUTO_CLOSE_S:
                self._close(a, now, by="system", note="Closed automatically (informational).", log=False)
        # suppression ends once the condition has cleared
        self.suppressed &= active_keys
        return created

    def _close(self, a: Alert, now: float, by: str, note: str, log: bool = True) -> None:
        a.status = "resolved"
        a.resolved_at = now
        a.resolved_by = by
        a.resolution_note = note
        a.updated_at = now
        self.save(a)
        self.open.pop(a.key, None)
        self.missing_since.pop(a.key, None)
        if log:
            self.log_event("alert_resolved", f"Resolved: {a.title}", note, severity="info",
                           zone_id=a.zone_id, device_id=a.device_ids[0] if a.device_ids else None,
                           data={"alert_id": a.id, "rule": a.rule})
            if a.severity != "info":
                self.notifier.dispatch(a, "resolved", now)

    def raise_event_alert(self, key: str, title: str, description: str, now: float,
                          severity: str = "info", zone_id: Optional[str] = None,
                          device_ids: Optional[list[str]] = None, suggested_action: str = "No action needed.",
                          rule: str = "event", technical: Optional[dict[str, Any]] = None) -> Alert:
        existing = self.open.get(key)
        if existing is not None:
            existing.last_seen_at = now
            existing.occurrences += 1
            existing.description = description
            existing.updated_at = now
            self.save(existing)
            return existing
        a = Alert(
            id=uuid.uuid4().hex[:12], key=key, rule=rule, severity=severity,  # type: ignore[arg-type]
            title=title, description=description, suggested_action=suggested_action,
            target_type="zone" if zone_id and not device_ids else ("device" if device_ids else "system"),
            target_id=(device_ids[0] if device_ids else zone_id), zone_id=zone_id,
            device_ids=device_ids or [], created_at=now, updated_at=now, last_seen_at=now,
            technical=technical or {}, source="event",
        )
        self.open[key] = a
        self.save(a)
        self.notifier.dispatch(a, "new", now)
        return a

    # ------------------------------------------------------------------ user actions
    def get(self, alert_id: str) -> Optional[Alert]:
        for a in self.open.values():
            if a.id == alert_id:
                return a
        rows = self.db.query("SELECT data FROM alerts WHERE id = ?", (alert_id,))
        return Alert.model_validate_json(rows[0]["data"]) if rows else None

    def acknowledge(self, alert_id: str, user: str, now: float) -> Alert:
        a = self.get(alert_id)
        if a is None:
            raise KeyError("Alert not found")
        if a.status == "resolved":
            raise ValueError("This alert is already resolved")
        a.status = "acknowledged"
        a.acknowledged_at = now
        a.acknowledged_by = user
        a.updated_at = now
        self.save(a)
        self.log_event("alert_acknowledged", f"Acknowledged: {a.title}", f"Acknowledged by {user}",
                       zone_id=a.zone_id, data={"alert_id": a.id})
        return a

    def resolve(self, alert_id: str, user: str, now: float, note: str = "",
                condition_active: bool = False) -> Alert:
        a = self.get(alert_id)
        if a is None:
            raise KeyError("Alert not found")
        if a.status == "resolved":
            raise ValueError("This alert is already resolved")
        if condition_active:
            self.suppressed.add(a.key)
            note = (note or "Resolved manually.") + (" The underlying condition was still present; "
                                                     "a new alert will be raised if it clears and returns.")
        self._close(a, now, by=user, note=note or "Resolved manually.")
        return a

    def reset_runtime(self) -> None:
        self.missing_since.clear()
        self.suppressed.clear()

    # ------------------------------------------------------------------ queries
    def query(self, status: Optional[str] = None, severity: Optional[str] = None,
              zone_id: Optional[str] = None, q: Optional[str] = None, limit: int = 200,
              since: Optional[float] = None, until: Optional[float] = None) -> list[dict[str, Any]]:
        sql = "SELECT data FROM alerts WHERE 1=1"
        params: list[Any] = []
        if status == "open":
            sql += " AND status != 'resolved'"
        elif status:
            sql += " AND status = ?"
            params.append(status)
        if severity:
            sql += " AND severity = ?"
            params.append(severity)
        if zone_id:
            sql += " AND zone_id = ?"
            params.append(zone_id)
        if since is not None:
            sql += " AND created_at >= ?"
            params.append(since)
        if until is not None:
            sql += " AND created_at <= ?"
            params.append(until)
        sql += " ORDER BY created_at DESC LIMIT ?"
        params.append(limit if not q else 2000)
        out = [json.loads(r["data"]) for r in self.db.query(sql, params)]
        if q:
            ql = q.lower()
            out = [a for a in out if ql in (a["title"] + " " + a["description"] + " "
                                             + " ".join(a.get("device_ids", []))).lower()][:limit]
        return out
