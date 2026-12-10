"""Several farms in one installation.

Each farm lives in its own SQLite file with its own FarmService (clock, devices, alerts, device
key). The registry keeps the list in ``farms.json`` next to the first farm's database, loads every
farm at start so all of them keep running (schedules, automatic irrigation, alerts), and finds the
farm a request is about (``X-Farm-Id`` header, ``farm`` query parameter, or the default farm).

The first farm is the original database (``irrigation.db``), so existing installations keep their
data and simply gain the option to add more farms.
"""

from __future__ import annotations

import json
import os
import secrets
from pathlib import Path
from typing import Any, Callable, Optional

from . import seed
from .db import Database
from .models import Farm, Settings
from .service import FarmService

INDEX = "farms.json"
DEFAULT_ID = "main"


class FarmRegistry:
    def __init__(self, default_db: Path | str, backfill_days: Optional[int] = None,
                 extra_backfill_days: int = 7, bridges: bool = False):
        self.default_db = Path(default_db)
        self.dir = self.default_db.parent
        self.backfill_days = backfill_days
        self.extra_backfill_days = extra_backfill_days
        self.index_path = self.dir / INDEX
        self.services: dict[str, FarmService] = {}
        self.files: dict[str, Path] = {}
        self.on_change: Optional[Callable[[], None]] = None
        self.bridges = bridges  # connect MQTT/Modbus (server only)
        self._load_index()
        for fid in list(self.files):
            self._open(fid)

    # ------------------------------------------------------------------ index
    def _load_index(self) -> None:
        if self.index_path.exists():
            data = json.loads(self.index_path.read_text())
        else:
            data = {"farms": [{"id": DEFAULT_ID, "file": self.default_db.name}]}
        for f in data["farms"]:
            p = Path(f["file"])
            self.files[f["id"]] = p if p.is_absolute() else self.dir / p
        if DEFAULT_ID not in self.files and not self.files:
            self.files[DEFAULT_ID] = self.default_db
        self.default_id = data.get("default") or next(iter(self.files))
        self._write_index()

    def _write_index(self) -> None:
        self.dir.mkdir(parents=True, exist_ok=True)
        data = {"default": self.default_id, "farms": [
            {"id": fid, "file": os.path.relpath(p, self.dir) if p.parent == self.dir or self.dir in p.parents else str(p)}
            for fid, p in self.files.items()]}
        tmp = self.index_path.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, indent=1))
        tmp.replace(self.index_path)

    def _open(self, fid: str) -> FarmService:
        db = Database(self.files[fid])
        backfill = self.backfill_days if fid == self.default_id else self.extra_backfill_days
        s = FarmService(db, backfill_days=backfill)
        s.farm_ref = fid
        s.farm_list = self.summary
        self.services[fid] = s
        if self.bridges:
            s.start_bridges()
        return s

    # ------------------------------------------------------------------ lookup
    def get(self, fid: Optional[str] = None) -> FarmService:
        if not fid:
            return self.services[self.default_id]
        s = self.services.get(fid)
        if s is None:
            raise KeyError("Farm not found")
        return s

    def default(self) -> FarmService:
        return self.services[self.default_id]

    def all(self) -> list[FarmService]:
        return list(self.services.values())

    def find_by_kv(self, key: str, value: Any) -> Optional[FarmService]:
        for s in self.services.values():
            if value and s.db.get_kv(key) == value:
                return s
        return None

    def summary(self) -> list[dict[str, Any]]:
        out = []
        for fid, s in self.services.items():
            counts = {"critical": 0, "warning": 0}
            for a in s.alerts.open.values():
                if a.severity in counts:
                    counts[a.severity] += 1
            out.append({"id": fid, "name": s.farm.name, "is_demo": s.farm.is_demo, "zones": len(s.zones),
                        "devices": len(s.devices), "alerts": counts, "default": fid == self.default_id,
                        "located": bool(s.farm.geo_origin)})
        return out

    # ------------------------------------------------------------------ changes
    def create(self, name: str, kind: str = "blank", timezone: str = "UTC") -> str:
        fid = "f-" + secrets.token_hex(3)
        path = self.dir / "farms" / f"{fid}.db"
        path.parent.mkdir(parents=True, exist_ok=True)
        self.files[fid] = path
        if kind == "blank":
            db = Database(path)
            db.put_entity("farm", Farm(id="farm-" + secrets.token_hex(3), name=name, timezone=timezone,
                                       width_m=200, height_m=200, boundary=[[0, 0], [200, 0], [200, 200], [0, 200]],
                                       is_demo=False))
            for c in seed.make_crops():
                db.put_entity("crop", c)
            for u in seed.make_users():
                db.put_entity("user", u)
            db.set_kv("settings", Settings().model_dump())
            db.commit()
            db.close()
        s = self._open(fid)
        if kind != "blank" and name:
            s.farm.name = name
            s.persist_config("farm", s.farm)
        self._write_index()
        self._changed()
        return fid

    def rename(self, fid: str, name: str) -> None:
        s = self.get(fid)
        s.farm.name = name
        s.persist_config("farm", s.farm)
        s.version += 1
        self._changed()

    def delete(self, fid: str) -> None:
        if fid not in self.services:
            raise KeyError("Farm not found")
        if len(self.services) == 1:
            raise ValueError("The last farm cannot be deleted")
        s = self.services.pop(fid)
        s.stop_bridges()
        s.db.close()
        path = self.files.pop(fid)
        for suffix in ("", "-wal", "-shm"):
            try:
                Path(str(path) + suffix).unlink()
            except FileNotFoundError:
                pass
        if self.default_id == fid:
            self.default_id = next(iter(self.services))
        self._write_index()
        self._changed()

    def set_default(self, fid: str) -> None:
        self.get(fid)
        self.default_id = fid
        self._write_index()
        self._changed()

    def _changed(self) -> None:
        for s in self.services.values():
            s.version += 1
        if self.on_change:
            self.on_change()

    def save_all(self) -> None:
        for s in self.services.values():
            s.save_state()

    def close(self) -> None:
        for s in self.services.values():
            s.stop_bridges()
            s.save_state()
            s.db.close()

    def file_list(self) -> list[dict[str, str]]:
        return [{"id": fid, "path": str(p)} for fid, p in self.files.items()]

