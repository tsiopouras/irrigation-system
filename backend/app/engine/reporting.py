"""ReportingService: reports and plain-language summaries built from recorded history.

Every number and sentence is computed from the stored readings, water usage, events,
weather history and alerts for the requested period - nothing is hard-coded.
"""

from __future__ import annotations

import csv
import io
import json
import uuid
from datetime import datetime
from typing import TYPE_CHECKING, Any, Optional

from . import water

if TYPE_CHECKING:  # pragma: no cover
    from ..service import FarmService

DAY = 86400.0
FAULT_RULES = {
    "device_offline", "gateway_offline", "intermittent_comm", "low_battery", "sensor_malfunction",
    "frozen_reading", "abnormal_reading", "valve_no_response", "valve_stuck_open", "valve_stuck_closed",
    "unexpected_flow", "no_flow", "high_flow", "suspected_leak", "pump_overheat", "pump_dry_run",
    "pump_not_responding", "pressure_low", "pressure_high", "tank_low", "multiple_offline",
    "sensor_disagreement",
}


def _plural(n: int, word: str) -> str:
    return f"{n} {word}{'' if n == 1 else 's'}"


class ReportingService:
    def __init__(self, service: "FarmService"):
        self.s = service

    # ------------------------------------------------------------------ build
    def generate(self, kind: str, start: Optional[float] = None, end: Optional[float] = None,
                 user: str = "system") -> dict[str, Any]:
        s = self.s
        now = s.now
        if kind == "daily":
            start, end = now - DAY, now
        elif kind == "weekly":
            start, end = now - 7 * DAY, now
        elif kind == "monthly":
            start, end = now - 30 * DAY, now
        elif kind == "custom":
            if start is None or end is None or end <= start:
                raise ValueError("A custom report needs a start and an end date (end after start).")
            end = min(end, now)
            if end <= start:
                raise ValueError("The selected period is in the future of the simulation clock.")
        else:
            raise ValueError("Unknown report type")
        assert start is not None and end is not None
        days = max((end - start) / DAY, 1 / 24)
        db = s.db

        usage = {r["zone_id"]: r["l"] for r in db.query(
            "SELECT zone_id, SUM(litres) AS l FROM usage WHERE ts >= ? AND ts < ? GROUP BY zone_id",
            (start, end))}
        events = [json.loads(r["data"]) | {"ts": r["ts"], "type": r["type"], "zone_id": r["zone_id"]}
                  for r in db.query("SELECT ts, type, zone_id, data FROM events WHERE ts >= ? AND ts < ? "
                                    "ORDER BY ts", (start, end))]
        alerts = s.alerts.query(since=start, until=end, limit=5000)
        weather = db.query(
            "SELECT MIN(temp) AS tmin, MAX(temp) AS tmax, AVG(temp) AS tavg, AVG(humidity) AS h, "
            "SUM(rain_mm) AS rain, MAX(wind) AS wind FROM weather_history WHERE ts >= ? AND ts < ?",
            (start, end))[0]

        zones_out = []
        total_zone_l = 0.0
        for zid, zone in s.zones.items():
            litres = usage.get(zid, 0.0) or 0.0
            total_zone_l += litres
            zev = [e for e in events if e["zone_id"] == zid]
            runs = [e for e in zev if e["type"] in ("irrigation_completed", "irrigation_stopped")]
            starts = [e for e in zev if e["type"] == "irrigation_started"]
            minutes = sum((e.get("data") or {}).get("minutes", 0) for e in runs)
            sensors = [d.id for d in s.devices.values()
                       if d.zone_id == zid and d.type == "soil_moisture_sensor"]
            trend = self._moisture_trend(sensors, start, end)
            th = s.zone_thresholds(zid)
            wet_runs = 0
            for e in starts:
                m_at = self._zone_moisture_at(sensors, e["ts"])
                if m_at is not None and m_at > th["moisture_high"]:
                    wet_runs += 1
            zalerts = [a for a in alerts if a.get("zone_id") == zid]
            faults = [a for a in zalerts if a["rule"] in FAULT_RULES]
            unresolved = [a for a in faults if a["status"] != "resolved"]
            target = s.zone_water_target(zid)
            pct_target = (litres / (target * days) * 100) if target else None
            zones_out.append({
                "zone_id": zid, "zone_name": zone.name, "crop": s.crops[zone.crop_id].name if zone.crop_id in s.crops else zone.crop_id,
                "area_ha": zone.area_ha, "litres": round(litres), "cost": water.cost(s, litres),
                "irrigation_events": len(starts),
                "irrigation_minutes": round(minutes), "moisture": trend,
                "alerts": len([a for a in zalerts if a["severity"] != "info"]),
                "faults": len(faults), "unresolved_faults": len(unresolved),
                "fault_titles": sorted({a["title"] for a in faults})[:5],
                "litres_per_ha_per_day": round(litres / max(zone.area_ha, 0.01) / days),
                "percent_of_target": round(pct_target) if pct_target is not None else None,
                "runs_when_wet": wet_runs,
                "summary": self._zone_summary(zone.name, trend, len(starts), minutes, litres, faults,
                                              unresolved, pct_target, wet_runs),
            })

        unmetered = usage.get("_unmetered", 0.0) or 0.0
        total = total_zone_l + unmetered
        sev_counts = {sev: len([a for a in alerts if a["severity"] == sev]) for sev in ("info", "warning", "critical")}
        faults_all = [a for a in alerts if a["rule"] in FAULT_RULES]
        device_faults: dict[str, int] = {}
        for a in faults_all:
            for did in a.get("device_ids", [])[:1]:
                device_faults[did] = device_faults.get(did, 0) + 1
        top_devices = sorted(device_faults.items(), key=lambda kv: -kv[1])[:8]
        rain_total = weather["rain"] or 0.0
        top_zone = max(zones_out, key=lambda z: z["litres"]) if zones_out else None

        overall = self._overall_summary(start, end, total, unmetered, rain_total, weather,
                                        sev_counts, faults_all, top_zone, zones_out)
        report = {
            "id": uuid.uuid4().hex[:10],
            "kind": kind,
            "title": f"{kind.capitalize()} report — {s.fmt_date(start)} to {s.fmt_date(end)}",
            "start": start,
            "end": end,
            "generated_at": now,
            "generated_by": user,
            "farm": s.farm.name,
            "simulated": True,
            "totals": {
                "water_litres": round(total),
                "metered_to_zones_litres": round(total_zone_l),
                "unaccounted_litres": round(unmetered),
                "unaccounted_percent": round(unmetered / total * 100, 1) if total else 0.0,
                "total_cost": water.cost(s, total)["total_cost"],
                "unaccounted_cost": water.cost(s, unmetered)["total_cost"],
                "currency": s.settings.currency,
                "irrigation_events": sum(z["irrigation_events"] for z in zones_out),
                "irrigation_minutes": sum(z["irrigation_minutes"] for z in zones_out),
                "days": round(days, 2),
            },
            "zones": zones_out,
            "weather": {
                "rain_mm": round(rain_total, 1),
                "temp_min": round(weather["tmin"], 1) if weather["tmin"] is not None else None,
                "temp_max": round(weather["tmax"], 1) if weather["tmax"] is not None else None,
                "temp_avg": round(weather["tavg"], 1) if weather["tavg"] is not None else None,
                "humidity_avg": round(weather["h"]) if weather["h"] is not None else None,
                "wind_max": round(weather["wind"], 1) if weather["wind"] is not None else None,
            },
            "alerts": {
                "by_severity": sev_counts,
                "total": len(alerts),
                "resolved": len([a for a in alerts if a["status"] == "resolved"]),
                "unresolved": len([a for a in alerts if a["status"] != "resolved"]),
                "list": [{k: a.get(k) for k in ("id", "title", "severity", "status", "created_at",
                                                "resolved_at", "zone_id", "rule")}
                         for a in alerts[:200]],
            },
            "equipment": {
                "faults_detected": len(faults_all),
                "faults_resolved": len([a for a in faults_all if a["status"] == "resolved"]),
                "faults_unresolved": len([a for a in faults_all if a["status"] != "resolved"]),
                "devices_with_most_faults": [{"device_id": d, "name": s.devices[d].name if d in s.devices else d,
                                              "faults": n} for d, n in top_devices],
            },
            "efficiency": {
                "litres_per_ha_per_day": round(total_zone_l / max(sum(z.area_ha for z in s.zones.values()), 0.01) / days),
                "percent_of_target": round(total_zone_l / max(sum(s.zone_water_target(z) or 0 for z in s.zones) * days, 1) * 100),
                "unaccounted_percent": round(unmetered / total * 100, 1) if total else 0.0,
                "runs_when_soil_already_wet": sum(z["runs_when_wet"] for z in zones_out),
            },
            "summary": overall,
        }
        db.execute("INSERT INTO reports (id, created_at, data) VALUES (?, ?, ?)",
                   (report["id"], now, json.dumps(report)))
        db.commit()
        s.log_event("report_generated", f"{kind.capitalize()} report generated", report["title"],
                    data={"report_id": report["id"]})
        return report

    def _moisture_trend(self, sensors: list[str], start: float, end: float) -> dict[str, Any]:
        if not sensors:
            return {"start": None, "end": None, "avg": None, "min": None, "max": None, "trend": "no data"}
        ph = ",".join("?" * len(sensors))
        rows = self.s.db.query(
            f"SELECT ts, value FROM readings WHERE metric = 'soil_moisture' AND device_id IN ({ph}) "
            f"AND ts >= ? AND ts < ? AND value BETWEEN 0 AND 100 ORDER BY ts", (*sensors, start, end))
        if not rows:
            return {"start": None, "end": None, "avg": None, "min": None, "max": None, "trend": "no data"}
        vals = [r["value"] for r in rows]
        span = max(end - start, 1)
        window = max(span * 0.1, 1800)
        first = [r["value"] for r in rows if r["ts"] < start + window] or vals[:3]
        last = [r["value"] for r in rows if r["ts"] >= end - window] or vals[-3:]
        a, b = sum(first) / len(first), sum(last) / len(last)
        delta = b - a
        trend = "rising" if delta > 3 else "declining" if delta < -3 else "stable"
        return {"start": round(a, 1), "end": round(b, 1), "avg": round(sum(vals) / len(vals), 1),
                "min": round(min(vals), 1), "max": round(max(vals), 1), "trend": trend,
                "change": round(delta, 1)}

    def _zone_moisture_at(self, sensors: list[str], ts: float) -> Optional[float]:
        if not sensors:
            return None
        ph = ",".join("?" * len(sensors))
        rows = self.s.db.query(
            f"SELECT AVG(value) AS v FROM readings WHERE metric = 'soil_moisture' AND device_id IN ({ph}) "
            f"AND ts BETWEEN ? AND ? AND value BETWEEN 0 AND 100", (*sensors, ts - 900, ts + 60))
        return rows[0]["v"] if rows and rows[0]["v"] is not None else None

    @staticmethod
    def _zone_summary(name: str, trend: dict[str, Any], runs: int, minutes: float, litres: float,
                      faults: list[dict], unresolved: list[dict], pct_target: Optional[float],
                      wet_runs: int) -> str:
        parts = []
        if trend["trend"] == "no data":
            parts.append(f"No soil moisture data was recorded for {name} during the reporting period.")
        else:
            word = {"rising": "rising", "declining": "declining", "stable": "stable"}[trend["trend"]]
            parts.append(f"{name} experienced {word} soil moisture during the reporting period "
                         f"({trend['start']:.0f}% to {trend['end']:.0f}%).")
        if runs == 0:
            parts.append("Irrigation was not activated.")
        else:
            times = "once" if runs == 1 else "twice" if runs == 2 else f"{runs} times"
            parts.append(f"Irrigation was activated {times} for a total of {minutes:.0f} minutes.")
        parts.append(f"Total water consumption was {litres:,.0f} litres"
                     + (f" ({pct_target:.0f}% of target)." if pct_target is not None else "."))
        if wet_runs:
            parts.append(f"{_plural(wet_runs, 'run')} started while the soil was already above its upper limit.")
        if not faults:
            parts.append("No equipment faults were detected.")
        else:
            parts.append(f"{_plural(len(faults), 'equipment fault')} {'was' if len(faults) == 1 else 'were'} recorded"
                         + (f", {len(unresolved)} still unresolved." if unresolved else ", all resolved."))
        return " ".join(parts)

    def _overall_summary(self, start, end, total, unmetered, rain, weather, sev, faults, top_zone,
                         zones) -> str:
        s = self.s
        parts = [f"Between {s.fmt_date(start)} and {s.fmt_date(end)} the farm used {total:,.0f} litres of water"]
        if top_zone and top_zone["litres"] > 0:
            parts[-1] += f", with {top_zone['zone_name']} the largest consumer ({top_zone['litres']:,.0f} L)."
        else:
            parts[-1] += "."
        if total and unmetered / total > 0.03:
            parts.append(f"{unmetered:,.0f} L ({unmetered / total * 100:.0f}%) could not be attributed to any zone, "
                         "which points to leakage or unmetered use.")
        parts.append(f"{rain:.0f} mm of rain was recorded" + (
            f"; temperatures ranged from {weather['tmin']:.0f} to {weather['tmax']:.0f} °C." if weather["tmin"] is not None else "."))
        declining = [z["zone_name"] for z in zones if z["moisture"]["trend"] == "declining"]
        if declining:
            parts.append("Soil moisture declined in " + ", ".join(declining) + ".")
        crit, warn = sev["critical"], sev["warning"]
        if crit or warn:
            parts.append(f"{_plural(crit, 'critical alert')} and {_plural(warn, 'warning')} were raised; "
                         f"{len([f for f in faults if f['status'] != 'resolved'])} equipment faults remain unresolved.")
        else:
            parts.append("No warnings or critical alerts were raised.")
        return " ".join(parts)

    # ------------------------------------------------------------------ storage
    def list(self) -> list[dict[str, Any]]:
        out = []
        for r in self.s.db.query("SELECT data FROM reports ORDER BY created_at DESC LIMIT 50"):
            d = json.loads(r["data"])
            out.append({k: d[k] for k in ("id", "kind", "title", "start", "end", "generated_at", "totals")})
        return out

    def get(self, report_id: str) -> Optional[dict[str, Any]]:
        rows = self.s.db.query("SELECT data FROM reports WHERE id = ?", (report_id,))
        return json.loads(rows[0]["data"]) if rows else None

    def delete(self, report_id: str) -> None:
        self.s.db.execute("DELETE FROM reports WHERE id = ?", (report_id,))
        self.s.db.commit()

    # ------------------------------------------------------------------ export
    def to_csv(self, r: dict[str, Any]) -> str:
        buf = io.StringIO()
        w = csv.writer(buf)
        w.writerow(["Report", r["title"]])
        w.writerow(["Farm", r["farm"], "Simulated data", "yes"])
        w.writerow(["Generated", self.s.fmt_time(r["generated_at"])])
        w.writerow([])
        w.writerow(["Summary", r["summary"]])
        w.writerow([])
        w.writerow(["Totals"])
        for k, v in r["totals"].items():
            w.writerow([k, v])
        w.writerow([])
        w.writerow(["Zone", "Crop", "Area (ha)", "Water (L)", "Cost", "% of target", "Irrigation events",
                    "Irrigation minutes", "Moisture start %", "Moisture end %", "Trend", "Faults",
                    "Unresolved faults", "Summary"])
        for z in r["zones"]:
            m = z["moisture"]
            w.writerow([z["zone_name"], z["crop"], z["area_ha"], z["litres"], (z.get("cost") or {}).get("total_cost"),
                        z["percent_of_target"],
                        z["irrigation_events"], z["irrigation_minutes"], m["start"], m["end"], m["trend"],
                        z["faults"], z["unresolved_faults"], z["summary"]])
        w.writerow([])
        w.writerow(["Weather"])
        for k, v in r["weather"].items():
            w.writerow([k, v])
        w.writerow([])
        w.writerow(["Efficiency"])
        for k, v in r["efficiency"].items():
            w.writerow([k, v])
        w.writerow([])
        w.writerow(["Alert", "Severity", "Status", "Raised", "Resolved"])
        for a in r["alerts"]["list"]:
            w.writerow([a["title"], a["severity"], a["status"], self.s.fmt_time(a["created_at"]),
                        self.s.fmt_time(a["resolved_at"]) if a.get("resolved_at") else ""])
        return buf.getvalue()

    def to_pdf(self, r: dict[str, Any]) -> bytes:
        from reportlab.lib import colors
        from reportlab.lib.pagesizes import A4
        from reportlab.lib.styles import getSampleStyleSheet
        from reportlab.lib.units import mm
        from reportlab.platypus import Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle

        buf = io.BytesIO()
        doc = SimpleDocTemplate(buf, pagesize=A4, leftMargin=16 * mm, rightMargin=16 * mm,
                                topMargin=14 * mm, bottomMargin=14 * mm, title=r["title"])
        ss = getSampleStyleSheet()
        green = colors.HexColor("#166534")
        h1 = ss["Heading1"]
        h1.textColor = green
        h1.fontSize = 16
        h2 = ss["Heading2"]
        h2.textColor = green
        h2.fontSize = 12
        body = ss["BodyText"]
        body.fontSize = 9
        small = ss["BodyText"].clone("small", fontSize=7.5, leading=9)

        def table(rows, widths=None):
            t = Table(rows, colWidths=widths, repeatRows=1)
            t.setStyle(TableStyle([
                ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#f1f5f2")),
                ("TEXTCOLOR", (0, 0), (-1, 0), green),
                ("FONTSIZE", (0, 0), (-1, -1), 7.5),
                ("GRID", (0, 0), (-1, -1), 0.25, colors.HexColor("#d4d9d6")),
                ("VALIGN", (0, 0), (-1, -1), "TOP"),
            ]))
            return t

        story = [
            Paragraph(r["title"], h1),
            Paragraph(f"{r['farm']} — generated {self.s.fmt_time(r['generated_at'])}. "
                      "<b>All data in this report comes from the simulation, not from real equipment.</b>", body),
            Spacer(1, 6),
            Paragraph("Summary", h2), Paragraph(r["summary"], body), Spacer(1, 6),
        ]
        t = r["totals"]
        story += [Paragraph("Totals", h2), table([
            ["Total water", "Attributed to zones", "Unaccounted", "Water + energy cost", "Irrigation events",
             "Irrigation time"],
            [f"{t['water_litres']:,} L", f"{t['metered_to_zones_litres']:,} L",
             f"{t['unaccounted_litres']:,} L ({t['unaccounted_percent']}%)",
             f"{t.get('currency', '')}{t.get('total_cost', 0):,.2f}", t["irrigation_events"],
             f"{t['irrigation_minutes']:,} min"],
        ]), Spacer(1, 6)]
        rows = [["Zone", "Water (L)", "Cost", "% target", "Runs", "Moisture", "Faults"]]
        for z in r["zones"]:
            m = z["moisture"]
            mt = "no data" if m["start"] is None else f"{m['start']:.0f}% → {m['end']:.0f}% ({m['trend']})"
            rows.append([z["zone_name"], f"{z['litres']:,}",
                         f"{t.get('currency', '')}{(z.get('cost') or {}).get('total_cost', 0):,.2f}",
                         f"{z['percent_of_target']}%" if z["percent_of_target"] is not None else "—",
                         z["irrigation_events"], mt, f"{z['faults']} ({z['unresolved_faults']} open)"])
        story += [Paragraph("Zones", h2), table(rows), Spacer(1, 6)]
        for z in r["zones"]:
            story.append(Paragraph(f"<b>{z['zone_name']}:</b> {z['summary']}", small))
        wx = r["weather"]
        story += [Spacer(1, 6), Paragraph("Weather", h2), table([
            ["Rain", "Min temp", "Max temp", "Avg humidity", "Max wind"],
            [f"{wx['rain_mm']} mm", f"{wx['temp_min']} °C", f"{wx['temp_max']} °C",
             f"{wx['humidity_avg']}%", f"{wx['wind_max']} km/h"],
        ])]
        e = r["equipment"]
        story += [Spacer(1, 6), Paragraph("Equipment health", h2), Paragraph(
            f"{e['faults_detected']} equipment faults detected, {e['faults_resolved']} resolved, "
            f"{e['faults_unresolved']} unresolved.", body)]
        if e["devices_with_most_faults"]:
            story.append(table([["Device", "Faults"]] + [[d["name"], d["faults"]] for d in e["devices_with_most_faults"]]))
        ef = r["efficiency"]
        story += [Spacer(1, 6), Paragraph("Efficiency indicators", h2), table([
            ["L / ha / day", "% of target", "Unaccounted water", "Runs when soil already wet"],
            [f"{ef['litres_per_ha_per_day']:,}", f"{ef['percent_of_target']}%", f"{ef['unaccounted_percent']}%",
             ef["runs_when_soil_already_wet"]],
        ])]
        al = r["alerts"]
        story += [Spacer(1, 6), Paragraph("Alerts", h2), Paragraph(
            f"{al['total']} alerts ({al['by_severity']['critical']} critical, {al['by_severity']['warning']} warnings, "
            f"{al['by_severity']['info']} informational); {al['resolved']} resolved, {al['unresolved']} open.", body)]
        rows = [["Raised", "Severity", "Alert", "Status"]]
        for a in al["list"][:60]:
            rows.append([self.s.fmt_time(a["created_at"]), a["severity"],
                         Paragraph(a["title"], small), a["status"]])
        if len(rows) > 1:
            story.append(table(rows, widths=[30 * mm, 18 * mm, 110 * mm, 20 * mm]))
        doc.build(story)
        return buf.getvalue()

    def filename(self, r: dict[str, Any], ext: str) -> str:
        d = datetime.fromtimestamp(r["end"]).strftime("%Y%m%d")
        return f"irrigation-{r['kind']}-report-{d}.{ext}"
