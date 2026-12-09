"""Automatic irrigation: start a zone when its soil is dry enough, within the rules set for it.

Checked every simulation step for every zone with automatic irrigation switched on. A zone starts
when all of these hold:

* at least one moisture sensor gives a valid reading (never water blind: without one an alert
  is raised instead, see monitoring), and the average is below the start level;
* the zone is not paused or already irrigating, and the local time is inside a watering window;
* fewer runs than the daily maximum, the minimum gap since the last automatic run has passed,
  and the daily water cap is not reached;
* no significant rain is forecast for the next 24 hours.

The run lasts the fixed duration, or ("to target") as long as the zone needs to reach its moisture
target, estimated from the gain learned from earlier runs and capped at the maximum duration. A run
started automatically stops early when the target is reached.
"""

from __future__ import annotations

from datetime import datetime
from typing import TYPE_CHECKING, Any, Optional

from ..models import AutoIrrigation, Zone

if TYPE_CHECKING:  # pragma: no cover
    from ..service import FarmService

HOUR = 3600.0
DAY = 86400.0


def _minutes(hhmm: str) -> int:
    h, m = hhmm.split(":")
    return int(h) * 60 + int(m)


def in_window(rule: AutoIrrigation, local: datetime) -> bool:
    if not rule.windows:
        return True
    now = local.hour * 60 + local.minute
    for w in rule.windows:
        a, b = _minutes(w.start), _minutes(w.end)
        if (a <= now < b) if a <= b else (now >= a or now < b):  # windows may cross midnight
            return True
    return False


def next_window(rule: AutoIrrigation, local: datetime) -> Optional[str]:
    now = local.hour * 60 + local.minute
    starts = sorted(_minutes(w.start) for w in rule.windows)
    for st in starts:
        if st > now:
            return f"{st // 60:02d}:{st % 60:02d}"
    return f"{starts[0] // 60:02d}:{starts[0] % 60:02d}" if starts else None


def start_level(s: "FarmService", z: Zone) -> float:
    return z.auto.start_below if z.auto.start_below is not None else s.zone_thresholds(z.id)["moisture_low"]


def evaluate_zone(s: "FarmService", z: Zone) -> tuple[bool, str, Optional[int]]:
    """(start now?, status text, minutes) for one zone."""
    rule = z.auto
    zrt = s.zone_rt[z.id]
    st = zrt.setdefault("auto", {})
    local = datetime.fromtimestamp(s.now, s.tz)
    day = local.strftime("%Y-%m-%d")
    if st.get("day") != day:
        st.update(day=day, runs=0)
    m = s.zone_metrics.get(z.id, {}).get("moisture")
    level = start_level(s, z)
    target = s.zone_thresholds(z.id)["moisture_target"]
    if zrt.get("paused"):
        return False, "Zone paused", None
    if zrt.get("run"):
        return False, "Irrigating now", None
    if m is None:
        return False, "No valid moisture reading: not watering blind", None
    if m >= level:
        return False, f"Soil moisture {m:.0f}% is above the start level of {level:.0f}%", None
    if st.get("runs", 0) >= rule.max_runs_per_day:
        return False, f"Already ran {st['runs']} times today (maximum {rule.max_runs_per_day})", None
    last = st.get("last_start")
    if last and s.now - last < rule.min_interval_h * HOUR:
        return False, f"Waiting: at least {rule.min_interval_h:g} h between automatic runs", None
    if rule.max_litres_per_day is not None:
        used = s.zone_metrics.get(z.id, {}).get("litres_today", 0)
        if used >= rule.max_litres_per_day:
            return False, f"Daily water cap reached ({used:,.0f} of {rule.max_litres_per_day:,.0f} L)", None
    if rule.respect_budget and (z.budget_m3_month or z.budget_m3_season):
        from . import water
        for b in water.budget_conditions(s):
            if b["zone"].id == z.id and b["pct"] >= 100:
                period = "monthly" if b["kind"] == "month" else "season"
                return False, f"Stopped: the {period} water budget is used up ({b['used']:,.0f} of {b['budget']:,.0f} m³)", None
    if rule.skip_rain_mm is not None:
        rain = s.weather.rain_expected(s.now, 24)
        if rain["mm"] >= rule.skip_rain_mm and rain["probability"] >= rule.rain_probability:
            if st.get("skip_day") != day:
                st["skip_day"] = day
                s.log_event("auto_skipped", f"Automatic irrigation skipped: {z.name}",
                            f"Soil moisture is {m:.0f}%, but about {rain['mm']:.0f} mm of rain is forecast in the "
                            f"next 24 hours ({rain['probability']:.0f}% chance).", zone_id=z.id)
            return False, f"Skipped: {rain['mm']:.0f} mm of rain forecast", None
    if not in_window(rule, local):
        nxt = next_window(rule, local)
        return False, f"Dry ({m:.0f}%), waiting for the watering window at {nxt}", None
    if rule.mode == "fixed":
        minutes = rule.duration_min
    else:
        minutes = s.suggest_duration(z.id, target - m) or rule.duration_min
    minutes = int(max(1, min(minutes, rule.max_duration_min)))
    if rule.max_litres_per_day is not None:  # do not plan past the daily cap
        flow = sum(s.expected_valve_flow(v) for v in s.valves() if v.zone_id == z.id)
        left = rule.max_litres_per_day - s.zone_metrics.get(z.id, {}).get("litres_today", 0)
        if flow > 0:
            minutes = int(max(1, min(minutes, left / flow)))
    return True, f"Starting: soil moisture {m:.0f}% below {level:.0f}%", minutes


def tick(s: "FarmService") -> None:
    for z in list(s.zones.values()):
        if not z.auto.enabled:
            s.zone_rt[z.id].pop("auto_status", None)
            continue
        zrt = s.zone_rt[z.id]
        run = zrt.get("run")
        # an automatic run stops early once the target is reached
        if run and run.get("source") == "auto" and z.auto.stop_at_target:
            m = s.zone_metrics.get(z.id, {}).get("moisture")
            target = s.zone_thresholds(z.id)["moisture_target"]
            if m is not None and m >= target and s.now - run["started_at"] >= 300:
                s.log_event("auto_target", f"Target reached: {z.name}",
                            f"Soil moisture {m:.0f}% reached the target of {target:.0f}%; automatic irrigation stopped.",
                            zone_id=z.id)
                s.controller.stop_zone(z.id, "automatic", "target reached")
                continue
        go, text, minutes = evaluate_zone(s, z)
        zrt["auto_status"] = text
        if not go or minutes is None:
            continue
        m = s.zone_metrics[z.id]["moisture"]
        try:
            res = s.controller.start_zone(z.id, minutes, user="automatic", source="auto")
        except Exception as exc:  # noqa: BLE001 - report and wait for the next window
            zrt["auto_status"] = f"Could not start: {exc}"
            continue
        st = zrt.setdefault("auto", {})
        st["runs"] = st.get("runs", 0) + 1
        st["last_start"] = s.now
        s.log_event("auto_started", f"Automatic irrigation started: {z.name}",
                    f"Soil moisture {m:.0f}% was below {start_level(s, z):.0f}%; watering for {minutes} min "
                    f"({'to reach the target' if z.auto.mode == 'to_target' else 'fixed duration'}).",
                    zone_id=z.id, data={"minutes": minutes, "ok": res.get("ok")})
        zrt["auto_status"] = f"Started {minutes} min run"


def status(s: "FarmService", z: Zone) -> dict[str, Any]:
    st = s.zone_rt.get(z.id, {}).get("auto", {})
    return {"status": s.zone_rt.get(z.id, {}).get("auto_status"), "runs_today": st.get("runs", 0),
            "last_start": st.get("last_start"), "start_level": start_level(s, z)}
