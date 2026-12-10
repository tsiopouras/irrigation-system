"""Satellite crop health (Sentinel-2 NDVI) per zone.

The browser reads the Sentinel-2 bands straight from the public archive (Element 84 Earth Search
and the sentinel-cogs bucket), computes NDVI per zone and saves the result here. Keeping only the
per-zone figures (not the images) makes the history small, works the same in the server and the
browser-only version, and lets the monitoring raise an alert when a zone's NDVI drops.
"""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any, Optional

from pydantic import BaseModel, Field

if TYPE_CHECKING:
    from ..service import FarmService

DROP = 0.10          # NDVI fall between two clear scans that raises an alert
MIN_VALID_PCT = 50   # a zone needs at least this share of cloud-free pixels to count
MAX_AGE_S = 30 * 86400


class ZoneNdvi(BaseModel):
    mean: float = Field(ge=-1, le=1)
    p10: Optional[float] = Field(default=None, ge=-1, le=1)
    min: Optional[float] = Field(default=None, ge=-1, le=1)
    max: Optional[float] = Field(default=None, ge=-1, le=1)
    valid_pct: float = Field(default=100, ge=0, le=100)
    pixels: int = Field(default=0, ge=0)
    weak_pct: float = Field(default=0, ge=0, le=100)  # share of pixels well below the zone's own mean


class Scan(BaseModel):
    scene_id: str = Field(min_length=1, max_length=120)
    date: float  # unix seconds of the satellite pass
    cloud_pct: float = Field(default=0, ge=0, le=100)  # cloud cover over the farm
    satellite: str = Field(default="", max_length=40)
    farm_mean: Optional[float] = Field(default=None, ge=-1, le=1)
    zones: dict[str, ZoneNdvi] = Field(default_factory=dict)


def save(s: "FarmService", scan: Scan) -> dict[str, Any]:
    unknown = [z for z in scan.zones if z not in s.zones]
    if unknown:
        raise ValueError(f"Unknown zone(s): {', '.join(unknown)}")
    data = {**scan.model_dump(), "saved_at": s.now}
    s.db.execute("INSERT OR REPLACE INTO ndvi (id, ts, data) VALUES (?, ?, ?)",
                 (scan.scene_id, scan.date, json.dumps(data)))
    s.db.commit()
    return data


def history(s: "FarmService", limit: int = 60) -> list[dict[str, Any]]:
    rows = s.db.query("SELECT data FROM ndvi ORDER BY ts DESC LIMIT ?", (limit,))
    return [json.loads(r["data"]) for r in reversed(rows)]


def delete(s: "FarmService", scene_id: str) -> bool:
    n = s.db.execute("DELETE FROM ndvi WHERE id = ?", (scene_id,)).rowcount
    s.db.commit()
    return n > 0


def zone_trend(s: "FarmService") -> dict[str, dict[str, Any]]:
    """Latest clear NDVI per zone and the change since the clear scan before it."""
    out: dict[str, dict[str, Any]] = {}
    for scan in reversed(history(s, 60)):  # newest first
        for zid, z in scan["zones"].items():
            if zid not in s.zones or z["valid_pct"] < MIN_VALID_PCT:
                continue
            t = out.setdefault(zid, {})
            if "mean" not in t:
                t.update(mean=z["mean"], weak_pct=z.get("weak_pct", 0), date=scan["date"], scene_id=scan["scene_id"])
            elif "prev_mean" not in t:
                t.update(prev_mean=z["mean"], prev_date=scan["date"], change=round(t["mean"] - z["mean"], 3))
    return out


def conditions(s: "FarmService") -> list[dict[str, Any]]:
    out = []
    for zid, t in zone_trend(s).items():
        if zid in s.zones and "change" in t and t["change"] <= -DROP and s.now - t["date"] <= MAX_AGE_S:
            out.append({"zone": s.zones[zid], **t})
    return out
