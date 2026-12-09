"""Daily backups of every farm (and of the accounts), and the weekly report sent by email.

* Backups use SQLite's online backup, so they are consistent while the farm keeps running. One
  file a day per farm in ``<data dir>/backups/<farm>/``; the newest ``KEEP`` are kept.
* The weekly report is the normal 7-day report (with costs), emailed as a PDF on the chosen day
  and hour (farm time) through the email channel's SMTP settings.
"""

from __future__ import annotations

import sqlite3
import time
from datetime import datetime
from pathlib import Path
from typing import TYPE_CHECKING, Any, Optional

from . import delivery

if TYPE_CHECKING:  # pragma: no cover
    from .db import Database
    from .registry import FarmRegistry
    from .service import FarmService

KEEP = 14
DAY = 86400.0


def backup_dir(registry: "FarmRegistry", farm_id: str) -> Path:
    return registry.dir / "backups" / farm_id


def _copy(db: "Database", dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix(".tmp")
    out = sqlite3.connect(str(tmp))
    try:
        with db._lock:
            db.conn.commit()
            db.conn.backup(out)
    finally:
        out.close()
    tmp.replace(dest)


def make_backup(registry: "FarmRegistry", farm_id: str, reason: str = "daily") -> dict[str, Any]:
    s = registry.get(farm_id)
    s.save_state()
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    dest = backup_dir(registry, farm_id) / f"{farm_id}-{stamp}.db"
    _copy(s.db, dest)
    s.db.set_kv("last_backup", time.time())
    s.db.commit()
    files = sorted(backup_dir(registry, farm_id).glob(f"{farm_id}-*.db"))
    for old in files[:-KEEP]:
        old.unlink(missing_ok=True)
    s.log_event("backup", "Backup made", f"{dest.name} ({dest.stat().st_size // 1024} KB, {reason}).")
    return describe(dest)


def backup_accounts(registry: "FarmRegistry", accounts_db: "Database") -> None:
    stamp = datetime.now().strftime("%Y%m%d")
    dest = registry.dir / "backups" / "_accounts" / f"accounts-{stamp}.db"
    _copy(accounts_db, dest)
    for old in sorted(dest.parent.glob("accounts-*.db"))[:-KEEP]:
        old.unlink(missing_ok=True)


def describe(p: Path) -> dict[str, Any]:
    st = p.stat()
    return {"name": p.name, "size": st.st_size, "created": st.st_mtime}


def list_backups(registry: "FarmRegistry", farm_id: str) -> list[dict[str, Any]]:
    return [describe(p) for p in sorted(backup_dir(registry, farm_id).glob(f"{farm_id}-*.db"), reverse=True)]


def backup_file(registry: "FarmRegistry", farm_id: str, name: str) -> Optional[Path]:
    p = backup_dir(registry, farm_id) / name
    if p.name != name or not name.startswith(f"{farm_id}-") or not name.endswith(".db") or not p.exists():
        return None
    return p


def backup_due(s: "FarmService", real_now: Optional[float] = None) -> bool:
    last = s.db.get_kv("last_backup") or 0
    return (real_now or time.time()) - last >= DAY


# ---------------------------------------------------------------------- weekly report
def weekly_due(s: "FarmService") -> bool:
    st = s.settings
    if not st.weekly_report_enabled:
        return False
    local = datetime.fromtimestamp(s.now, s.tz)
    if local.weekday() != st.weekly_report_day or local.hour < st.weekly_report_hour:
        return False
    year, week, _ = local.isocalendar()
    return s.db.get_kv("weekly_report_week") != f"{year}-{week}"


def send_weekly(s: "FarmService", user: str = "system") -> str:
    """Generate the 7-day report and email it as a PDF."""
    st = s.settings
    email = st.notification_channels.get("email")
    to = (st.weekly_report_to or (email.target if email else "")).strip()
    if email is None or not email.config.get("smtp_host"):
        raise ValueError("Set up the email channel (SMTP server) in Settings > Notifications first")
    if not to:
        raise ValueError("Add at least one recipient for the weekly report")
    local = datetime.fromtimestamp(s.now, s.tz)
    year, week, _ = local.isocalendar()
    s.db.set_kv("weekly_report_week", f"{year}-{week}")
    s.db.commit()
    r = s.reporting.generate("weekly", user=user)
    t = r["totals"]
    subject = f"📊 {s.farm.name}: weekly irrigation report ({s.fmt_date(r['start'])} – {s.fmt_date(r['end'])})"
    lines = [r.get("summary") or "",
             "",
             f"Water: {t['water_litres']:,} L ({t.get('currency', '')}{t.get('total_cost', 0):,.2f} water and energy)",
             f"Irrigation runs: {t['irrigation_events']}, {t['irrigation_minutes']:,} minutes",
             f"Alerts: {r['alerts']['total']} ({r['alerts']['unresolved']} still open)"]
    url = (st.public_url or "").rstrip("/")
    if url:
        lines.append(f"{url}/reports")
    attachments = []
    try:
        attachments.append((s.reporting.filename(r, "pdf"), s.reporting.to_pdf(r), "application/pdf"))
    except Exception:  # noqa: BLE001 - without reportlab the summary is still sent
        pass
    attachments.append((s.reporting.filename(r, "csv"), s.reporting.to_csv(r).encode(), "text/csv"))
    delivery.DISPATCHER.submit({"db": s.db, "channel": "email", "cfg": dict(email.config), "target": to,
                                "subject": subject, "text": "\n".join(lines), "payload": {},
                                "attachments": attachments})
    s.log_event("report_sent", "Weekly report sent", f"To {to}.")
    return to
