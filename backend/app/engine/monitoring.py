"""Rule-based monitoring engine.

Each rule inspects the *observed* state (what devices reported, what the controller asked
for, configured thresholds) and returns `Condition`s. A condition is a problem that exists
right now. The AlertEngine turns conditions into de-duplicated alerts and resolves them
when the condition disappears. No alert is ever generated at random.

Every condition carries a plain-language title/description, a suggested action and the
technical details (rule code and values) for the expandable "technical details" section.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Optional

from ..layout import circuit_label
from ..models import SENSOR_TYPES

if TYPE_CHECKING:  # pragma: no cover
    from ..service import FarmService

HOUR = 3600.0
DAY = 86400.0


# Seconds after a close command during which residual flow is expected and not a fault.
CLOSE_GRACE_S = 150

@dataclass
class Condition:
    key: str
    rule: str
    severity: str
    title: str
    description: str
    suggested_action: str
    target_type: str = "device"
    target_id: Optional[str] = None
    zone_id: Optional[str] = None
    device_ids: list[str] = field(default_factory=list)
    technical: dict[str, Any] = field(default_factory=dict)


def _fmt(v: Optional[float], unit: str = "", nd: int = 1) -> str:
    if v is None:
        return "no data"
    return f"{v:.{nd}f}{unit}"


def evaluate(s: "FarmService") -> list[Condition]:
    out: list[Condition] = []
    now = s.now
    settings = s.settings
    devices = s.devices
    rt = s.dev_rt
    gateway_offline = any(d.type == "gateway" and rt[d.id]["connection"] == "offline"
                          for d in devices.values())

    # ------------------------------------------------------------------ soil moisture
    for zid, zone in s.zones.items():
        zm = s.zone_metrics.get(zid, {})
        m = zm.get("moisture")
        if m is None:
            continue
        th = s.zone_thresholds(zid)
        crop = s.crops.get(zone.crop_id)
        crop_name = crop.name if crop else zone.crop_id
        sensors = zm.get("moisture_sensors", [])
        key_low = f"moisture_low:{zid}"
        margin = 1.0 if s.alerts.is_open(key_low) else 0.0  # hysteresis
        if m < th["moisture_low"] + margin:
            crit = m < th["moisture_critical_low"]
            rain = s.weather.rain_expected(now, 24)
            extra = ""
            if rain["mm"] >= 5 and rain["probability"] >= 60:
                extra = (f" About {rain['mm']:.0f} mm of rain is forecast in the next 24 hours "
                         f"({rain['probability']:.0f}% chance), so irrigation could be delayed.")
            out.append(Condition(
                key=key_low, rule="soil_moisture_low",
                severity="critical" if crit else "warning",
                title=(f"{zone.name}: soil critically dry" if crit else f"{zone.name}: soil moisture below target"),
                description=(f"Average soil moisture in {zone.name} is {m:.1f}%, below the "
                             f"{'critical ' if crit else ''}threshold of "
                             f"{th['moisture_critical_low'] if crit else th['moisture_low']:.0f}% configured for {crop_name}.{extra}"),
                suggested_action=("Consider starting irrigation for this zone, and check that its valves and "
                                  "schedule are working. Confirm the reading with a manual soil check if in doubt."),
                target_type="zone", target_id=zid, zone_id=zid, device_ids=sensors,
                technical={"code": "SOIL_MOISTURE_LOW", "moisture_pct": round(m, 1), "thresholds": th},
            ))
        key_high = f"moisture_high:{zid}"
        margin = 1.0 if s.alerts.is_open(key_high) else 0.0
        if m > th["moisture_high"] - margin:
            out.append(Condition(
                key=key_high, rule="soil_moisture_high", severity="warning",
                title=f"{zone.name}: soil moisture unusually high",
                description=(f"Average soil moisture in {zone.name} is {m:.1f}%, above the "
                             f"{th['moisture_high']:.0f}% limit configured for {crop_name}. "
                             "Waterlogged soil can damage roots and wastes water."),
                suggested_action=("Check drainage and recent irrigation activity. Look for valves that are "
                                  "passing water while closed, and consider skipping the next scheduled run."),
                target_type="zone", target_id=zid, zone_id=zid, device_ids=sensors,
                technical={"code": "SOIL_MOISTURE_HIGH", "moisture_pct": round(m, 1), "thresholds": th},
            ))

        # redundant sensors disagree
        vals = [(did, rt[did]["value"]) for did in sensors
                if rt[did]["value"] is not None and rt[did]["connection"] != "offline"]
        if len(vals) >= 2:
            (a, va), (b, vb) = vals[0], vals[1]
            if abs(va - vb) > 15:
                out.append(Condition(
                    key=f"disagree:{zid}", rule="sensor_disagreement", severity="warning",
                    title=f"{zone.name}: moisture sensors disagree",
                    description=(f"{devices[a].name} reads {va:.1f}% but {devices[b].name} reads {vb:.1f}%. "
                                 "A difference this large usually means one probe is faulty, poorly "
                                 "installed or in an unusual spot."),
                    suggested_action="Inspect both probes and compare with a manual soil check.",
                    target_type="zone", target_id=zid, zone_id=zid, device_ids=[a, b],
                    technical={"code": "SENSOR_DISAGREEMENT", "values": {a: va, b: vb}},
                ))

        # consumption vs target: 7-day average (schedules that skip days) or a sudden 24 h spike
        target = s.zone_water_target(zid)
        used24 = zm.get("litres_24h", 0.0)
        avg7 = zm.get("litres_7d", 0.0) / 7
        factor = settings.consumption_alert_factor
        if target and (avg7 > target * factor or used24 > target * factor * 2):
            spike = used24 > target * factor * 2
            out.append(Condition(
                key=f"consumption:{zid}", rule="high_consumption", severity="warning",
                title=f"{zone.name}: unusually high water consumption",
                description=(f"{zone.name} used {used24:,.0f} L in the last 24 hours "
                             f"({used24 / target * 100:.0f}% of its daily target of {target:,.0f} L)."
                             if spike else
                             f"{zone.name} has averaged {avg7:,.0f} L per day over the last 7 days, "
                             f"{avg7 / target * 100:.0f}% of its daily target of {target:,.0f} L."),
                suggested_action=("Review the zone's schedules and run times, and check for leaking "
                                  "emitters, burst driplines or valves that do not close fully."),
                target_type="zone", target_id=zid, zone_id=zid,
                technical={"code": "CONSUMPTION_HIGH", "litres_24h": round(used24),
                           "avg_7d": round(avg7), "target_l": target},
            ))

    # ------------------------------------------------------------------ device health
    offline_sensors: list[str] = []
    for did, d in devices.items():
        r = rt[did]
        name = d.name
        if r["last_seen"] is None and r["connection"] == "unknown":
            continue
        if d.type == "gateway":
            if r["connection"] == "offline":
                out.append(Condition(
                    key=f"offline:{did}", rule="gateway_offline", severity="critical",
                    title="Central gateway offline — no data from field equipment",
                    description=(f"{name} has not reported since {s.fmt_time(r['last_seen'])}. "
                                 "Sensors and valves cannot send readings or receive commands until it is back."),
                    suggested_action=("Check power and the network/4G connection at the pump house control "
                                      "cabinet, then restart the gateway."),
                    device_ids=[did], target_id=did,
                    technical={"code": "GATEWAY_OFFLINE", "last_seen": r["last_seen"]},
                ))
            continue
        if r["connection"] == "offline" and not gateway_offline:
            is_sensor = d.type in SENSOR_TYPES
            if is_sensor:
                offline_sensors.append(did)
            kind = {"valve": "Valve not responding", "pump": "Pump controller not responding",
                    "weather_station": "Weather station offline", "tank": "Tank level sensor offline"}.get(
                d.type, "Sensor disconnected")
            out.append(Condition(
                key=f"offline:{did}", rule="device_offline",
                severity="critical" if d.critical_device else "warning",
                title=f"{kind}: {name}",
                description=(f"No data received from {name} since {s.fmt_time(r['last_seen'])}. "
                             + ("Its readings are missing from zone averages." if is_sensor else
                                "It cannot report its state or receive commands.")),
                suggested_action=("Check the device's battery and antenna, look for physical damage, and "
                                  "confirm it is within range of the gateway."),
                zone_id=d.zone_id, device_ids=[did], target_id=did,
                technical={"code": "COMM_TIMEOUT", "last_seen": r["last_seen"],
                           "offline_after_min": settings.offline_after_min},
            ))
            continue
        if r["connection"] == "intermittent":
            out.append(Condition(
                key=f"intermittent:{did}", rule="intermittent_comm", severity="warning",
                title=f"Unreliable communication: {name}",
                description=(f"{name} missed {r['missed_pct']:.0f}% of its expected messages in the last hour. "
                             "Readings may be delayed or missing."),
                suggested_action="Check the antenna, battery and any new obstacles between the device and the gateway.",
                zone_id=d.zone_id, device_ids=[did], target_id=did,
                technical={"code": "COMM_INTERMITTENT", "missed_pct": round(r["missed_pct"])},
            ))
        # battery
        b = r["battery"]
        if b is not None:
            if b < settings.low_battery_warning:
                crit = b < settings.low_battery_critical
                out.append(Condition(
                    key=f"battery:{did}", rule="low_battery", severity="critical" if crit else "warning",
                    title=f"{'Battery almost empty' if crit else 'Low battery'}: {name}",
                    description=(f"{name} battery is at {b:.0f}%. "
                                 + ("The device will stop reporting soon." if crit else
                                    "Plan a replacement before it stops reporting.")),
                    suggested_action="Replace or recharge the battery.",
                    zone_id=d.zone_id, device_ids=[did], target_id=did,
                    technical={"code": "LOW_BATTERY", "battery_pct": round(b, 1)},
                ))
        # sensor data quality
        if d.type in SENSOR_TYPES:
            if r.get("bad_at") and now - r["bad_at"] < 30 * 60:
                out.append(Condition(
                    key=f"malfunction:{did}", rule="sensor_malfunction", severity="warning",
                    title=f"Sensor malfunction: {name}",
                    description=(f"{name} is sending impossible or invalid values "
                                 f"(last: {_fmt(r.get('bad_value'), ' ' + (d.unit or ''))}). Its readings are "
                                 "being ignored in zone averages."),
                    suggested_action="Inspect the probe and cable for damage or water ingress; recalibrate or replace it.",
                    zone_id=d.zone_id, device_ids=[did], target_id=did,
                    technical={"code": "SENSOR_FAULT", "last_value": r.get("bad_value"),
                               "error_codes": r.get("error_codes", [])},
                ))
            elif r.get("same_count", 0) >= 30 and d.type != "flow_meter":
                out.append(Condition(
                    key=f"frozen:{did}", rule="frozen_reading", severity="warning",
                    title=f"Reading not changing: {name}",
                    description=(f"{name} has reported exactly {_fmt(r['value'], ' ' + (d.unit or ''), 2)} for "
                                 f"{r['same_count']} consecutive messages. Real sensors always show small "
                                 "variations, so the reading may be stuck."),
                    suggested_action="Restart or inspect the sensor; do not rely on its value until it changes.",
                    zone_id=d.zone_id, device_ids=[did], target_id=did,
                    technical={"code": "READING_FROZEN", "value": r["value"], "count": r["same_count"]},
                ))
            elif r.get("jump_at") and now - r["jump_at"] < HOUR:
                out.append(Condition(
                    key=f"abnormal:{did}", rule="abnormal_reading", severity="warning",
                    title=f"Abnormal reading: {name}",
                    description=(f"{name} changed suddenly from {_fmt(r.get('jump_from'), ' ' + (d.unit or ''))} to "
                                 f"{_fmt(r.get('jump_to'), ' ' + (d.unit or ''))} in one reading, which is not "
                                 "physically plausible."),
                    suggested_action="Check the sensor installation and calibration; compare with a manual measurement.",
                    zone_id=d.zone_id, device_ids=[did], target_id=did,
                    technical={"code": "READING_JUMP", "from": r.get("jump_from"), "to": r.get("jump_to")},
                ))
        # pressure range
        if d.type == "pressure_sensor" and r["value"] is not None and r["connection"] != "offline" \
                and not (r.get("bad_at") and now - r["bad_at"] < 30 * 60):
            v = r["value"]
            lo, hi = d.normal_min or 1.5, d.normal_max or 4.0
            if v < lo:
                out.append(Condition(
                    key=f"pressure_low:{did}", rule="pressure_low",
                    severity="critical" if v < 1.0 else "warning",
                    title=f"Low water pressure: {d.name}",
                    description=(f"Pressure is {v:.2f} bar, below the normal range of {lo:.1f}–{hi:.1f} bar. "
                                 "Irrigation will deliver less water than planned."),
                    suggested_action="Check the pump, filters and the main line for leaks or a closed manual valve.",
                    zone_id=d.zone_id, device_ids=[did], target_id=did,
                    technical={"code": "PRESSURE_LOW", "pressure_bar": v, "range": [lo, hi]},
                ))
            elif v > hi:
                out.append(Condition(
                    key=f"pressure_high:{did}", rule="pressure_high",
                    severity="critical" if v > 5.0 else "warning",
                    title=f"High water pressure: {d.name}",
                    description=(f"Pressure is {v:.2f} bar, above the normal range of {lo:.1f}–{hi:.1f} bar. "
                                 "High pressure can burst pipes and damage emitters."),
                    suggested_action="Check the pressure regulator and pump speed setting; look for blocked or closed lines.",
                    zone_id=d.zone_id, device_ids=[did], target_id=did,
                    technical={"code": "PRESSURE_HIGH", "pressure_bar": v, "range": [lo, hi]},
                ))

    if len(offline_sensors) >= 3:
        out.append(Condition(
            key="multi_offline", rule="multiple_offline", severity="critical",
            title=f"{len(offline_sensors)} sensors disconnected",
            description=("Several sensors stopped reporting at the same time: "
                         + ", ".join(devices[x].name for x in offline_sensors[:6])
                         + ("…" if len(offline_sensors) > 6 else "") + ". Monitoring coverage is reduced."),
            suggested_action="Look for a common cause such as gateway problems, radio interference or a power issue.",
            target_type="system", device_ids=offline_sensors,
            technical={"code": "MULTI_OFFLINE", "count": len(offline_sensors)},
        ))

    # ------------------------------------------------------------------ valves
    for v in s.valves():
        r = rt[v.id]
        if r["connection"] == "offline" or gateway_offline:
            continue
        desired = r.get("desired", "closed")
        pos = r["readings"].get("position")
        if r.get("pending_command"):
            continue  # a real device has not confirmed its command yet; judge it once it has
        flow = r["readings"].get("flow") or 0.0
        expected = s.expected_valve_flow(v)
        failed = r.get("command_failed")
        if failed and failed.get("code") in ("NO_ACK", "TIMEOUT") and pos != desired:
            out.append(Condition(
                key=f"no_response:{v.id}", rule="valve_no_response", severity="warning",
                title=f"Valve not responding: {v.name}",
                description=(f"The last command to {v.name} ({failed['action']}) was not carried out: "
                             f"{failed['message']} The valve is still {pos}."),
                suggested_action="Check the valve controller's power and wiring, then retry the command.",
                zone_id=v.zone_id, device_ids=[v.id], target_id=v.id,
                technical={"code": f"VALVE_{failed['code']}", "desired": desired, "reported": pos},
            ))
        if desired == "closed" and pos == "open":
            out.append(Condition(
                key=f"stuck_open:{v.id}", rule="valve_stuck_open", severity="critical",
                title=f"Valve stuck open: {v.name}",
                description=(f"{v.name} should be closed but reports OPEN with {flow:.0f} L/min flowing. "
                             "Water is being applied without control."),
                suggested_action=("Close the manual isolation valve upstream of this valve, then inspect the "
                                  "solenoid and diaphragm for debris."),
                zone_id=v.zone_id, device_ids=[v.id], target_id=v.id,
                technical={"code": "VALVE_STUCK_OPEN", "desired": desired, "reported": pos, "flow_lpm": flow},
            ))
        elif desired == "closed" and pos == "closed" and flow > 3 and now - (r.get("closed_at") or 0) >= CLOSE_GRACE_S:
            out.append(Condition(
                key=f"unexpected_flow:{v.id}", rule="unexpected_flow", severity="critical",
                title=f"Unexpected water flow — {v.name.split(' — ')[0]} may be leaking or stuck open",
                description=(f"{v.name} reports CLOSED but {flow:.0f} L/min is flowing through it. "
                             "The valve may not be sealing, or the pipe after it may be leaking."),
                suggested_action="Inspect the valve seat and diaphragm, and walk the line downstream for wet spots.",
                zone_id=v.zone_id, device_ids=[v.id], target_id=v.id,
                technical={"code": "FLOW_ANOMALY", "flow_lpm": flow, "reported": pos},
            ))
        elif desired == "open" and pos == "closed":
            out.append(Condition(
                key=f"stuck_closed:{v.id}", rule="valve_stuck_closed", severity="warning",
                title=f"Valve did not open: {v.name}",
                description=(f"{v.name} was told to open but still reports CLOSED. "
                             f"Its part of {s.zone_name(v.zone_id)} is not being irrigated."),
                suggested_action="Check the solenoid coil and the valve for debris; try opening it manually at the valve.",
                zone_id=v.zone_id, device_ids=[v.id], target_id=v.id,
                technical={"code": "VALVE_STUCK_CLOSED", "desired": desired, "reported": pos},
            ))
        elif desired == "open" and pos == "open":
            opened = r.get("open_since") or now
            pump_ok = s.pump_available(s.circuit_of(v))
            if pump_ok and now - opened >= 180 and expected > 0 and flow < expected * 0.3:
                out.append(Condition(
                    key=f"no_flow:{v.id}", rule="no_flow", severity="warning",
                    title=f"Little or no flow during irrigation: {v.name}",
                    description=(f"{v.name} is open but only {flow:.0f} L/min is flowing "
                                 f"(about {expected:.0f} L/min expected). The pipe may be blocked or a "
                                 "manual valve closed."),
                    suggested_action="Check filters, the submain and any manual valves upstream; flush the line.",
                    zone_id=v.zone_id, device_ids=[v.id], target_id=v.id,
                    technical={"code": "NO_FLOW", "flow_lpm": flow, "expected_lpm": round(expected)},
                ))
            elif expected > 0 and flow > expected * 1.6:
                out.append(Condition(
                    key=f"high_flow:{v.id}", rule="high_flow", severity="warning",
                    title=f"Flow much higher than expected: {v.name}",
                    description=(f"{v.name} is delivering {flow:.0f} L/min, about {flow / expected * 100:.0f}% "
                                 f"of its expected {expected:.0f} L/min. A dripline or fitting may have burst."),
                    suggested_action="Walk the zone and look for burst driplines, missing emitters or broken fittings.",
                    zone_id=v.zone_id, device_ids=[v.id], target_id=v.id,
                    technical={"code": "FLOW_HIGH", "flow_lpm": flow, "expected_lpm": round(expected)},
                ))

    # ------------------------------------------------------------------ leaks (water balance)
    for circuit, leak in s.leak_estimate.items():
        if leak["persist"] >= 3 and not gateway_offline:
            pump = devices.get(circuit)
            out.append(Condition(
                key=f"leak:{circuit}", rule="suspected_leak", severity="critical",
                title=f"Suspected water leak on the {circuit_label(circuit, devices.values())}",
                description=(f"The outlet flow meter measures {leak['meter']:.0f} L/min but the open valves "
                             f"account for only {leak['valves']:.0f} L/min. About {leak['diff']:.0f} L/min is "
                             "unaccounted for, which usually means a leak or burst pipe."),
                suggested_action=("Walk the main line looking for wet ground or pooling water. If confirmed, stop "
                                  "the pump and isolate the damaged section."),
                target_type="system", target_id=circuit, device_ids=[x for x in (leak.get("meter_id"), circuit) if x],
                technical={"code": "WATER_BALANCE", **{k: round(v, 1) if isinstance(v, float) else v
                                                        for k, v in leak.items()}},
            ))
            _ = pump

    # ------------------------------------------------------------------ pumps & tank
    for p in [d for d in devices.values() if d.type == "pump"]:
        r = rt[p.id]
        if r["connection"] == "offline" or gateway_offline:
            continue
        codes = r.get("error_codes", [])
        rd = r["readings"]
        demand = any(rt[v.id].get("desired") == "open" for v in s.valves() if s.circuit_of(v) == p.id)
        temp = rd.get("temperature")
        if "E_OVERTEMP" in codes:
            out.append(Condition(
                key=f"pump_temp:{p.id}", rule="pump_overheat", severity="critical",
                title=f"{p.name} shut down: overheating",
                description=(f"{p.name} reached {_fmt(temp, ' °C')} and stopped to protect the motor. "
                             "Zones on this pump are not being irrigated."),
                suggested_action="Check ventilation, the cooling fan and for a blocked impeller; let it cool before restarting.",
                device_ids=[p.id], target_id=p.id,
                technical={"code": "PUMP_OVERTEMP", "temperature_c": temp, "error_codes": codes},
            ))
        elif temp is not None and temp > 80:
            out.append(Condition(
                key=f"pump_temp:{p.id}", rule="pump_overheat", severity="warning",
                title=f"{p.name} running hot",
                description=f"{p.name} motor temperature is {temp:.0f} °C (normal is below 80 °C).",
                suggested_action="Check ventilation and the cooling fan; reduce the load if possible.",
                device_ids=[p.id], target_id=p.id,
                technical={"code": "PUMP_HOT", "temperature_c": temp},
            ))
        if "E_DRY_RUN" in codes:
            out.append(Condition(
                key=f"pump_dry:{p.id}", rule="pump_dry_run", severity="critical",
                title=f"{p.name} stopped: tank nearly empty",
                description=f"{p.name} stopped to avoid running dry because the tank level is too low.",
                suggested_action="Restore the tank supply; the pump restarts automatically once there is water.",
                device_ids=[x for x in (p.id, s.tank_id()) if x], target_id=p.id,
                technical={"code": "PUMP_DRY_RUN", "error_codes": codes},
            ))
        elif "E_MOTOR_FAULT" in codes or (demand and not rd.get("running") and "E_OVERTEMP" not in codes
                                          and r.get("demand_since") and now - r["demand_since"] >= 120):
            out.append(Condition(
                key=f"pump_fail:{p.id}", rule="pump_not_responding", severity="critical",
                title=f"{p.name} not responding",
                description=(f"{p.name} is not running"
                             + (" although valves on its line are open." if demand else ".")
                             + " Pressure on its line will drop and irrigation cannot proceed."),
                suggested_action="Check the pump's power supply, motor protection breaker and VFD fault display.",
                device_ids=[p.id], target_id=p.id,
                technical={"code": "PUMP_NO_RUN", "error_codes": codes, "demand": demand},
            ))
    tank = devices.get(s.tank_id() or "")
    if tank is not None and rt[tank.id]["connection"] != "offline":
        level = rt[tank.id]["readings"].get("level")
        if level is not None and level < 20:
            out.append(Condition(
                key="tank_low", rule="tank_low", severity="critical" if level < 10 else "warning",
                title=f"Water tank low ({level:.0f}%)",
                description=(f"{tank.name} is at {level:.0f}%. "
                             + ("Pumps will stop soon to avoid running dry." if level < 10 else
                                "Long irrigation runs may empty it.")),
                suggested_action="Check the refill supply (borehole pump / mains valve) and reduce irrigation until it recovers.",
                device_ids=[tank.id], target_id=tank.id,
                technical={"code": "TANK_LOW", "level_pct": level},
            ))

    # ------------------------------------------------------------------ water budgets
    from . import water
    cur = s.settings.currency
    for b in water.budget_conditions(s):
        z, over = b["zone"], b["pct"] >= 100
        period = "this month" if b["kind"] == "month" else "this season"
        out.append(Condition(
            key=f"budget_{b['kind']}:{z.id}", rule="water_budget", severity="warning",
            title=(f"{z.name}: water budget exceeded ({period})" if over else f"{z.name}: water budget almost used ({period})"),
            description=(f"{z.name} has used {b['used']:,.1f} m³ of its {b['budget']:,.0f} m³ budget {period} "
                         f"({b['pct']:.0f}%, about {cur}{water.cost(s, b['used'] * 1000)['total_cost']:,.2f})."),
            suggested_action=("Check for leaks or over-long runs, shorten schedules or automatic irrigation, or raise "
                              "the budget if the crop needs more."),
            target_type="zone", target_id=z.id, zone_id=z.id,
            technical={"code": "WATER_BUDGET", "kind": b["kind"], "used_m3": round(b["used"], 2), "budget_m3": b["budget"]},
        ))

    # ------------------------------------------------------------------ satellite crop health
    from . import crophealth
    for c in crophealth.conditions(s):
        z = c["zone"]
        out.append(Condition(
            key=f"ndvi_drop:{z.id}", rule="crop_health_drop", severity="warning",
            title=f"{z.name}: crop health dropped (satellite)",
            description=(f"The satellite vegetation index (NDVI) of {z.name} fell from {c['prev_mean']:.2f} to "
                         f"{c['mean']:.2f} between the last two clear Sentinel-2 images."
                         + (f" About {c['weak_pct']:.0f}% of the zone is well below its average." if c.get("weak_pct", 0) >= 10 else "")),
            suggested_action=("Walk the zone: check for dry patches, blocked drippers or leaks, pests or disease. "
                              "A harvest or pruning also lowers NDVI; resolve the alert if that is the reason."),
            target_type="zone", target_id=z.id, zone_id=z.id,
            technical={"code": "NDVI_DROP", "ndvi": c["mean"], "previous": c["prev_mean"], "change": c["change"],
                       "scene_id": c["scene_id"]},
        ))

    # ------------------------------------------------------------------ automatic irrigation
    for zid, zone in s.zones.items():
        if zone.auto.enabled and s.zone_metrics.get(zid, {}).get("moisture") is None:
            out.append(Condition(
                key=f"auto_blind:{zid}", rule="auto_irrigation_blocked", severity="warning",
                title=f"{zone.name}: automatic irrigation on hold",
                description=(f"Automatic irrigation is switched on for {zone.name}, but none of its soil moisture "
                             "sensors gives a valid reading, so it will not water automatically."),
                suggested_action="Check the zone's moisture sensors, or water it by hand or with a schedule meanwhile.",
                target_type="zone", target_id=zid, zone_id=zid,
                technical={"code": "AUTO_NO_MOISTURE"},
            ))

    # ------------------------------------------------------------------ maintenance
    notice = settings.maintenance_notice_days * DAY
    for d in devices.values():
        if not d.last_maintenance_at:
            continue
        due = d.last_maintenance_at + d.maintenance_interval_days * DAY
        if due - now < notice:
            overdue = due < now
            out.append(Condition(
                key=f"maintenance:{d.id}", rule="maintenance_due",
                severity="warning" if overdue else "info",
                title=f"Maintenance {'overdue' if overdue else 'due soon'}: {d.name}",
                description=(f"Routine maintenance (every {d.maintenance_interval_days} days) "
                             f"{'was due' if overdue else 'is due'} on {s.fmt_date(due)}."),
                suggested_action="Plan the service visit and record it in the device's maintenance history.",
                zone_id=d.zone_id, device_ids=[d.id], target_id=d.id,
                technical={"code": "MAINT_DUE", "due": due},
            ))
    return out
