"""Water use and its cost, per zone and period, against monthly and season budgets.

Volumes come from the recorded water usage (litres per zone, every five minutes). Cost is the
water price per m³ plus the electricity the pumps need (kWh per m³ × price per kWh); water that
left the pumps without passing a zone valve ("unaccounted", e.g. leaks) is costed too.
"""

from __future__ import annotations

from datetime import datetime
from typing import TYPE_CHECKING, Any, Optional

if TYPE_CHECKING:  # pragma: no cover
    from ..service import FarmService

DAY = 86400.0


def month_start(s: "FarmService", ts: Optional[float] = None) -> float:
    d = datetime.fromtimestamp(ts if ts is not None else s.now, s.tz)
    return d.replace(day=1, hour=0, minute=0, second=0, microsecond=0).timestamp()


def season_start(s: "FarmService", ts: Optional[float] = None) -> float:
    d = datetime.fromtimestamp(ts if ts is not None else s.now, s.tz)
    try:
        mm, dd = (int(x) for x in s.settings.season_start.split("-"))
        start = d.replace(month=mm, day=dd, hour=0, minute=0, second=0, microsecond=0)
    except ValueError:
        start = d.replace(month=1, day=1, hour=0, minute=0, second=0, microsecond=0)
    if start > d:
        start = start.replace(year=start.year - 1)
    return start.timestamp()


def period_bounds(s: "FarmService", period: str, start: Optional[float] = None,
                  end: Optional[float] = None) -> tuple[float, float]:
    now = s.now
    if period == "month":
        return month_start(s), now
    if period == "season":
        return season_start(s), now
    if period == "year":
        d = datetime.fromtimestamp(now, s.tz)
        return d.replace(month=1, day=1, hour=0, minute=0, second=0, microsecond=0).timestamp(), now
    if period == "week":
        return now - 7 * DAY, now
    if period == "custom" and start is not None and end is not None and end > start:
        return start, min(end, now)
    raise ValueError("Unknown period")


def usage_by_zone(s: "FarmService", start: float, end: float) -> dict[str, float]:
    rows = s.db.query("SELECT zone_id, SUM(litres) AS l FROM usage WHERE ts >= ? AND ts < ? GROUP BY zone_id",
                      (start, end))
    out = {r["zone_id"]: float(r["l"] or 0) for r in rows}
    for (bucket, zid), litres in s.usage_buffer.items():  # not yet written to the database
        ts = bucket * 300
        if start <= ts < end:
            out[zid] = out.get(zid, 0.0) + litres
    return out


def cost(s: "FarmService", litres: float) -> dict[str, float]:
    m3 = litres / 1000
    st = s.settings
    water = m3 * st.water_price_per_m3
    kwh = m3 * st.pump_kwh_per_m3
    energy = kwh * st.electricity_price_per_kwh
    return {"m3": round(m3, 2), "water_cost": round(water, 2), "kwh": round(kwh, 1),
            "energy_cost": round(energy, 2), "total_cost": round(water + energy, 2)}


def summary(s: "FarmService", period: str = "month", start: Optional[float] = None,
            end: Optional[float] = None) -> dict[str, Any]:
    t0, t1 = period_bounds(s, period, start, end)
    use = usage_by_zone(s, t0, t1)
    month = usage_by_zone(s, month_start(s), s.now)
    season = usage_by_zone(s, season_start(s), s.now)
    zones = []
    for zid, z in s.zones.items():
        litres = use.get(zid, 0.0)
        c = cost(s, litres)
        zones.append({
            "zone_id": zid, "zone_name": z.name, "crop": s.crops[z.crop_id].name if z.crop_id in s.crops else z.crop_id,
            "area_ha": z.area_ha, "litres": round(litres), **c,
            "m3_per_ha": round(c["m3"] / max(z.area_ha, 0.01), 1),
            "budget_m3_month": z.budget_m3_month, "budget_m3_season": z.budget_m3_season,
            "month_m3": round(month.get(zid, 0.0) / 1000, 2), "season_m3": round(season.get(zid, 0.0) / 1000, 2),
            "month_pct": round(month.get(zid, 0.0) / 1000 / z.budget_m3_month * 100) if z.budget_m3_month else None,
            "season_pct": round(season.get(zid, 0.0) / 1000 / z.budget_m3_season * 100) if z.budget_m3_season else None,
        })
    lost = use.get("_unmetered", 0.0)
    total_l = sum(use.get(z, 0.0) for z in s.zones) + lost
    days: dict[str, dict[str, float]] = {}
    for r in s.db.query("SELECT zone_id, CAST(ts / 86400 AS INTEGER) AS d, SUM(litres) AS l FROM usage "
                        "WHERE ts >= ? AND ts < ? GROUP BY zone_id, d ORDER BY d", (t0, t1)):
        key = datetime.fromtimestamp(r["d"] * DAY, s.tz).strftime("%Y-%m-%d")
        days.setdefault(key, {})[r["zone_id"]] = round(float(r["l"] or 0) / 1000, 2)
    st = s.settings
    return {
        "period": period, "start": t0, "end": t1,
        "prices": {"currency": st.currency, "water_price_per_m3": st.water_price_per_m3,
                   "pump_kwh_per_m3": st.pump_kwh_per_m3, "electricity_price_per_kwh": st.electricity_price_per_kwh,
                   "season_start": st.season_start},
        "season_start_ts": season_start(s), "month_start_ts": month_start(s),
        "zones": zones,
        "unaccounted": {"litres": round(lost), **cost(s, lost)},
        "total": {"litres": round(total_l), **cost(s, total_l)},
        "daily_m3": [{"date": d, **v} for d, v in sorted(days.items())],
    }


def budget_conditions(s: "FarmService") -> list[dict[str, Any]]:
    """Zones at or over 90% of a budget (checked from cached figures, refreshed every 10 min)."""
    cache = getattr(s, "_budget_cache", None)
    if not any(z.budget_m3_month or z.budget_m3_season for z in s.zones.values()):
        return []
    if cache is None or s.now - cache[0] >= 600 or cache[2] != getattr(s, "config_version", 0):
        month = usage_by_zone(s, month_start(s), s.now)
        season = usage_by_zone(s, season_start(s), s.now)
        cache = (s.now, (month, season), getattr(s, "config_version", 0))
        s._budget_cache = cache
    month, season = cache[1]
    out = []
    for zid, z in s.zones.items():
        for kind, budget, used in (("month", z.budget_m3_month, month.get(zid, 0.0) / 1000),
                                   ("season", z.budget_m3_season, season.get(zid, 0.0) / 1000)):
            if budget and used >= 0.9 * budget:
                out.append({"zone": z, "kind": kind, "budget": budget, "used": used, "pct": used / budget * 100})
    return out

