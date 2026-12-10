"""SQLite persistence.

Two kinds of data live here:
* Configuration documents (`entities`, `kv`): farm, zones, devices, crops, schedules, users,
  settings. These survive restarts and are never touched by a simulation reset.
* History tables (readings, usage, weather, events, alerts, notifications, reports, audit log,
  maintenance). These are append-mostly and feed charts and reports.
"""

from __future__ import annotations

import json
import os
import sqlite3
import threading
from pathlib import Path
from typing import Any, Iterable, Optional, Type, TypeVar

from pydantic import BaseModel

T = TypeVar("T", bound=BaseModel)

SCHEMA = """
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS entities (
    kind TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (kind, id)
);
CREATE TABLE IF NOT EXISTS readings (
    device_id TEXT NOT NULL, metric TEXT NOT NULL, ts REAL NOT NULL, value REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_readings ON readings (device_id, metric, ts);
CREATE INDEX IF NOT EXISTS idx_readings_ts ON readings (ts);
CREATE TABLE IF NOT EXISTS usage (ts REAL NOT NULL, zone_id TEXT NOT NULL, litres REAL NOT NULL);
CREATE INDEX IF NOT EXISTS idx_usage_ts ON usage (ts);
CREATE TABLE IF NOT EXISTS weather_history (
    ts REAL PRIMARY KEY, temp REAL, humidity REAL, wind REAL, rain_mm REAL, condition TEXT
);
CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY, ts REAL NOT NULL, type TEXT NOT NULL, severity TEXT NOT NULL,
    zone_id TEXT, device_id TEXT, data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_ts ON events (ts);
CREATE TABLE IF NOT EXISTS alerts (
    id TEXT PRIMARY KEY, key TEXT NOT NULL, status TEXT NOT NULL, severity TEXT NOT NULL,
    zone_id TEXT, created_at REAL NOT NULL, data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_alerts_status ON alerts (status);
CREATE INDEX IF NOT EXISTS idx_alerts_created ON alerts (created_at);
CREATE TABLE IF NOT EXISTS notifications (
    id TEXT PRIMARY KEY, ts REAL NOT NULL, read INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS reports (id TEXT PRIMARY KEY, created_at REAL NOT NULL, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL NOT NULL, user_id TEXT, action TEXT NOT NULL,
    target TEXT, ok INTEGER NOT NULL, message TEXT, data TEXT
);
CREATE TABLE IF NOT EXISTS maintenance (
    id TEXT PRIMARY KEY, device_id TEXT NOT NULL, ts REAL NOT NULL, data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_maintenance_device ON maintenance (device_id, ts);
CREATE TABLE IF NOT EXISTS commands (
    id TEXT PRIMARY KEY, device_id TEXT NOT NULL, created_at REAL NOT NULL, status TEXT NOT NULL,
    data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_commands_device ON commands (device_id, status);
CREATE TABLE IF NOT EXISTS deliveries (id TEXT PRIMARY KEY, ts REAL NOT NULL, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS ndvi (id TEXT PRIMARY KEY, ts REAL NOT NULL, data TEXT NOT NULL);
"""

HISTORY_TABLES = (
    "readings",
    "usage",
    "weather_history",
    "events",
    "alerts",
    "notifications",
    "reports",
    "audit_log",
    "commands",
    "deliveries",
    "ndvi",
)


class Database:
    def __init__(self, path: Path | str):
        self.path = str(path)
        if self.path != ":memory:":
            Path(self.path).parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self.conn = sqlite3.connect(self.path, check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        if os.environ.get("IRRIGATION_SQLITE_WAL", "1") == "1":  # off in the browser build (no shared memory)
            self.conn.execute("PRAGMA journal_mode=WAL")
        self.conn.execute("PRAGMA synchronous=NORMAL")
        self.conn.executescript(SCHEMA)
        self.conn.commit()

    # ------------------------------------------------------------------ helpers
    def execute(self, sql: str, params: Iterable[Any] = ()) -> sqlite3.Cursor:
        with self._lock:
            return self.conn.execute(sql, tuple(params))

    def executemany(self, sql: str, rows: list[tuple]) -> None:
        if not rows:
            return
        with self._lock:
            self.conn.executemany(sql, rows)

    def query(self, sql: str, params: Iterable[Any] = ()) -> list[sqlite3.Row]:
        with self._lock:
            return self.conn.execute(sql, tuple(params)).fetchall()

    def commit(self) -> None:
        with self._lock:
            self.conn.commit()

    def close(self) -> None:
        with self._lock:
            self.conn.commit()
            self.conn.close()

    # ---------------------------------------------------------------- key/value
    def get_kv(self, key: str, default: Any = None) -> Any:
        rows = self.query("SELECT value FROM kv WHERE key = ?", (key,))
        return json.loads(rows[0]["value"]) if rows else default

    def set_kv(self, key: str, value: Any) -> None:
        self.execute(
            "INSERT INTO kv (key, value) VALUES (?, ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (key, json.dumps(value)),
        )

    def delete_kv(self, key: str) -> None:
        self.execute("DELETE FROM kv WHERE key = ?", (key,))

    # ----------------------------------------------------------------- entities
    def put_entity(self, kind: str, obj: BaseModel) -> None:
        self.execute(
            "INSERT INTO entities (kind, id, data) VALUES (?, ?, ?) "
            "ON CONFLICT(kind, id) DO UPDATE SET data = excluded.data",
            (kind, obj.id, obj.model_dump_json()),  # type: ignore[attr-defined]
        )

    def delete_entity(self, kind: str, entity_id: str) -> None:
        self.execute("DELETE FROM entities WHERE kind = ? AND id = ?", (kind, entity_id))

    def load_entities(self, kind: str, model: Type[T]) -> list[T]:
        rows = self.query("SELECT data FROM entities WHERE kind = ? ORDER BY rowid", (kind,))
        return [model.model_validate_json(r["data"]) for r in rows]

    def has_entities(self, kind: str) -> bool:
        return bool(self.query("SELECT 1 FROM entities WHERE kind = ? LIMIT 1", (kind,)))

    # ------------------------------------------------------------------ history
    def clear_history(self) -> None:
        with self._lock:
            for table in HISTORY_TABLES:
                self.conn.execute(f"DELETE FROM {table}")
            self.conn.commit()

    def wipe(self, keep_kv: tuple[str, ...] = (), keep_kinds: tuple[str, ...] = ()) -> None:
        """Delete configuration and history (used when a new farm replaces the current one)."""
        with self._lock:
            for table in HISTORY_TABLES + ("maintenance",):
                self.conn.execute(f"DELETE FROM {table}")
            ph = ",".join("?" * len(keep_kinds)) or "''"
            self.conn.execute(f"DELETE FROM entities WHERE kind NOT IN ({ph})", keep_kinds)
            ph = ",".join("?" * len(keep_kv)) or "''"
            self.conn.execute(f"DELETE FROM kv WHERE key NOT IN ({ph})", keep_kv)
            self.conn.commit()

    def last_ts(self, table: str, column: str = "ts") -> Optional[float]:
        rows = self.query(f"SELECT MAX({column}) AS m FROM {table}")
        return rows[0]["m"] if rows and rows[0]["m"] is not None else None
