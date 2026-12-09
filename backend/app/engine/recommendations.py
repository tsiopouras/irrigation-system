"""Explainable irrigation recommendations (decision support, not automation).

Each recommendation lists the data that triggered it under `reasons`, so users can see
exactly *why* it was generated. Recommendations never change schedules or valves on their
own. They are not agronomic advice and do not diagnose plant health.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from .scheduler import next_run

if TYPE_CHECKING:  # pragma: no cover
    from ..service import FarmService

HOUR = 3600.0


def generate(s: "FarmService") -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    now = s.now
    w = s.weather.current()
    rain24 = s.weather.rain_expected(now, 24)
    for zid, zone in s.zones.items():
        zm = s.zone_metrics.get(zid, {})
        zrt = s.zone_rt.get(zid, {})
        m = zm.get("moisture")
        th = s.zone_thresholds(zid)
        crop = s.crops.get(zone.crop_id)
        crop_name = crop.name if crop else zone.crop_id
        gh = zone.environment == "greenhouse"
        temp = zm.get("temperature") if zm.get("temperature") is not None else w.get("temperature")
        hum = zm.get("humidity") if zm.get("humidity") is not None else w.get("humidity")
        used24 = zm.get("litres_24h", 0.0)
        target = s.zone_water_target(zid)
        last_end = zrt.get("last_irrigation_end")
        upcoming = [x for x in (next_run(sc, now, s.tz) for sc in s.schedules.values()
                                if sc.zone_id == zid and sc.enabled) if x]
        next_sched = min(upcoming) if upcoming else None

        common = [f"Crop: {crop_name} (target {th['moisture_target']:.0f}%, "
                  f"normal {th['moisture_low']:.0f}–{th['moisture_high']:.0f}%)"]
        if last_end:
            common.append(f"Last irrigation ended {s.ago(last_end)}"
                          + (f" ({zrt.get('last_irrigation_litres', 0):,.0f} L)" if zrt.get("last_irrigation_litres") else ""))
        else:
            common.append("No irrigation recorded recently")

        def rec(kind: str, priority: str, title: str, message: str, reasons: list[str], action: str) -> None:
            out.append({
                "id": f"{kind}:{zid}", "zone_id": zid, "zone_name": zone.name, "type": kind,
                "priority": priority, "title": title, "message": message,
                "reasons": reasons + common, "suggested_action": action, "generated_at": now,
                "inputs": {"moisture": m, "temperature": temp, "humidity": hum,
                           "rain_24h_mm": rain24["mm"], "rain_probability": rain24["probability"],
                           "litres_24h": round(used24), "target_l": target},
            })

        if m is None:
            rec("no_data", "medium", f"{zone.name}: no moisture data",
                f"No valid soil moisture readings are available for {zone.name}, so no irrigation "
                "recommendation can be made.",
                ["All moisture sensors in this zone are offline, faulty or not installed"],
                "Restore the zone's moisture sensors or check the soil manually.")
            continue

        rain_soon = (not gh) and rain24["mm"] >= 5 and rain24["probability"] >= 60
        if m < th["moisture_low"]:
            deficit = th["moisture_target"] - m
            reasons = [f"Soil moisture is {m:.1f}%, below the {th['moisture_low']:.0f}% threshold"]
            if rain_soon:
                reasons.append(f"Forecast: {rain24['mm']:.0f} mm of rain in the next 24 h "
                               f"({rain24['probability']:.0f}% probability), starting around "
                               f"{s.fmt_time(rain24['starts_at'])}")
                rec("delay_rain", "medium", f"{zone.name}: rain expected — consider delaying irrigation",
                    f"{zone.name} is drier than its target, but significant rain is expected soon. "
                    "Consider waiting for the rain before irrigating.",
                    reasons, "Check moisture again after the rain; irrigate if it stays below target.")
            else:
                if temp is not None and temp >= 30:
                    reasons.append(f"Temperature is high ({temp:.0f} °C), increasing water demand")
                if not gh and rain24["mm"] > 0:
                    reasons.append(f"Only {rain24['mm']:.1f} mm of rain forecast in 24 h")
                elif not gh:
                    reasons.append("No significant rain forecast in the next 24 h")
                minutes = s.suggest_duration(zid, deficit)
                if next_sched and next_sched - now < 6 * HOUR:
                    reasons.append(f"A scheduled run starts {s.until(next_sched)}")
                rec("irrigate", "high" if m < th["moisture_critical_low"] else "medium",
                    f"{zone.name}: moisture below target — consider irrigation",
                    f"{zone.name} moisture is below its configured target. "
                    + (f"A run of about {minutes} minutes would bring it close to {th['moisture_target']:.0f}%."
                       if minutes else ""),
                    reasons,
                    (f"Start irrigation for about {minutes} min, or let the next scheduled run go ahead."
                     if minutes else "Start irrigation and check the valves deliver water."))
        elif m > th["moisture_high"]:
            reasons = [f"Soil moisture is {m:.1f}%, above the {th['moisture_high']:.0f}% limit"]
            if last_end and now - last_end < 12 * HOUR:
                reasons.append("The zone was irrigated within the last 12 hours")
            if not gh and w.get("rain_today", 0) > 2:
                reasons.append(f"{w.get('rain_today', 0):.0f} mm of rain fell today")
            rec("too_wet", "medium", f"{zone.name}: moisture unusually high — check drainage",
                f"{zone.name} is wetter than its configured limit. Check drainage and irrigation "
                "activity, and consider skipping the next scheduled run.",
                reasons, "Inspect drainage and valves; consider pausing the zone's schedule.")
        elif rain_soon and next_sched and next_sched - now < 24 * HOUR:
            rec("skip_rain", "low", f"{zone.name}: rain expected before the next scheduled run",
                f"{rain24['mm']:.0f} mm of rain is expected before {zone.name}'s next scheduled run. "
                "Consider skipping that run.",
                [f"Soil moisture is {m:.1f}% (within the normal range)",
                 f"Next scheduled run {s.until(next_sched)}",
                 f"Forecast: {rain24['mm']:.0f} mm in 24 h ({rain24['probability']:.0f}% probability)"],
                "Pause the schedule for one run, or enable 'skip if rain is expected' on it.")
        elif (temp is not None and temp >= 32 and (hum or 100) < 35
              and m < th["moisture_target"]):
            rec("heat", "low", f"{zone.name}: hot and dry — monitor closely",
                f"High temperature and low humidity will dry {zone.name} faster than usual.",
                [f"Temperature {temp:.0f} °C and humidity {hum:.0f}%",
                 f"Moisture {m:.1f}% is below the {th['moisture_target']:.0f}% target"],
                "Check moisture again in a few hours; a short extra run may be needed.")

        avg7 = zm.get("litres_7d", 0.0) / 7
        if target and avg7 > target * 1.2:
            rec("over_target", "medium", f"{zone.name}: receiving more water than its target",
                f"{zone.name} has averaged {avg7:,.0f} L per day over the last 7 days, "
                f"{avg7 / target * 100:.0f}% of its configured daily target ({target:,.0f} L).",
                [f"7-day average use: {avg7:,.0f} L/day", f"Water used in the last 24 h: {used24:,.0f} L",
                 f"Daily target: {target:,.0f} L", f"Soil moisture: {m:.1f}%"],
                "Review this zone's schedules and run times; check for leaks or valves not sealing.")

    order = {"high": 0, "medium": 1, "low": 2}
    out.sort(key=lambda r: order.get(r["priority"], 3))
    return out
