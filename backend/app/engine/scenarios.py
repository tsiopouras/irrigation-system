"""Scenario presets, alert test triggers and the baseline demo timeline.

All of these work by changing the *simulated physical world* (faults, weather, moisture),
never by inserting alerts directly. Alerts then appear through the normal pipeline:
telemetry -> monitoring rules -> AlertEngine, which is what the admin tests verify.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, Callable

if TYPE_CHECKING:  # pragma: no cover
    from ..service import FarmService

HOUR = 3600.0
DAY = 86400.0


# ---------------------------------------------------------------------- baseline history
def baseline_timeline(now0: float) -> list[tuple[float, Callable[["FarmService"], Any]]]:
    """Faults that happen during generated history, so the demo starts in a believable
    mixed state (mostly normal, some warnings, one critical) with resolved incidents in its past."""

    def inject(dev, code, **params):
        return lambda s: s.provider.inject_fault(dev, code, params)

    def clear(dev, code):
        return lambda s: s.provider.clear_fault(dev, code)

    return [
        # resolved incidents in the history
        (now0 - 20 * DAY, inject(None, "leak", lpm=70.0, pipe_id="PIPE-MAIN-E")),
        (now0 - 20 * DAY + 5 * HOUR, clear(None, "leak")),
        (now0 - 15 * DAY, inject("V-07", "stuck_closed")),
        (now0 - 14 * DAY, clear("V-07", "stuck_closed")),
        (now0 - 9 * DAY, inject("SM-04", "disconnected")),
        (now0 - 9 * DAY + 7 * HOUR, clear("SM-04", "disconnected")),
        (now0 - 4 * DAY, inject("PS-03", "frozen")),
        (now0 - 4 * DAY + 5 * HOUR, clear("PS-03", "frozen")),
        # ongoing issues at "now"
        (now0 - 6 * DAY, inject("SM-07", "low_battery", level=17.0)),
        (now0 - 2 * DAY, inject("V-13", "unexpected_flow", lpm=22.0)),
        (now0 - 1 * DAY, inject("TS-02", "intermittent", drop=0.6)),
        (now0 - 5 * HOUR, inject("HS-04", "disconnected")),
        (now0 - 3 * HOUR, inject("V-10", "comm_loss")),
    ]


# ---------------------------------------------------------------------- helpers
TYPE_LABEL = {
    "valve": "valve", "soil_moisture_sensor": "soil moisture sensor", "temperature_sensor": "temperature sensor",
    "humidity_sensor": "humidity sensor", "flow_meter": "flow meter", "pressure_sensor": "pressure sensor",
    "pump": "pump", "tank": "tank", "weather_station": "weather station", "gateway": "gateway",
}


def _sim(s: "FarmService", dtype: str, prefer: tuple[str, ...] = (), n: int = 1,
         pred: Callable[[Any], bool] | None = None, required: bool = True) -> list[str]:
    """Simulated devices of a type: the demo farm's usual ones first, then any other."""
    def ok(did: str) -> bool:
        d = s.devices.get(did)
        return d is not None and d.type == dtype and d.source == "simulated" and (pred is None or pred(d))

    ids = [p for p in prefer if ok(p)]
    ids += sorted(d for d in s.devices if d not in ids and ok(d))
    if not ids and required:
        raise ValueError(f"This needs a simulated {TYPE_LABEL[dtype]} on the farm. Add one on the map first.")
    return ids[:n]


def _one(s: "FarmService", dtype: str, prefer: str = "", **kw: Any) -> str:
    return _sim(s, dtype, (prefer,) if prefer else (), 1, **kw)[0]


def _zone_with(s: "FarmService", dtype: str, prefer: str = "") -> str:
    """A zone that has a simulated device of this type (soil sensors, valves ...)."""
    zones = [prefer] if prefer in s.zones else []
    zones += sorted(z for z in s.zones if z not in zones)
    for zid in zones:
        if any(d.zone_id == zid and d.type == dtype and d.source == "simulated" for d in s.devices.values()):
            return zid
    raise ValueError(f"This needs a zone with a simulated {TYPE_LABEL[dtype]}. Add one on the map first.")


def _start(s: "FarmService", zid: str, minutes: float) -> None:
    try:
        s.controller.start_zone(zid, minutes, user="scenario", source="manual")
    except Exception:  # noqa: BLE001 - a scenario should still load if a start is refused
        pass


def _moisture(s: "FarmService", values: dict[str, float]) -> None:
    for zid, v in values.items():
        if zid in s.zones:
            s.provider.set_zone_moisture(zid, v)
            for d in s.devices.values():
                if d.zone_id == zid and d.type == "soil_moisture_sensor":
                    s.dev_rt[d.id]["skip_jump"] = True


def _moisture_all(s: "FarmService", demo: dict[str, float], fn: Callable[[dict[str, float]], float]) -> None:
    """Demo zones get their tuned value; any other zone a value derived from its thresholds."""
    _moisture(s, {zid: demo.get(zid, fn(s.zone_thresholds(zid))) for zid in s.zones
                  if zid in s.provider.zone_state})


def _set_zone_relative(s: "FarmService", zid: str, fn: Callable[[dict[str, float]], float]) -> None:
    _moisture(s, {zid: fn(s.zone_thresholds(zid))})


def _inject_each(s: "FarmService", ids: list[str], code: str, params: dict[str, Any] | None = None) -> None:
    for did in ids:
        s.provider.inject_fault(did, code, dict(params or {}))


def _baseline(s: "FarmService") -> None:
    if not s.farm.is_demo:
        return
    _moisture(s, {"Z-NF": 26, "Z-SF": 69, "Z-GHA": 60, "Z-GHB": 47, "Z-OR": 43, "Z-VG": 50, "Z-VY": 37})
    p = s.provider
    p.inject_fault("SM-07", "low_battery", {"level": 11.0})
    p.inject_fault("V-13", "unexpected_flow", {"lpm": 22.0})
    p.inject_fault("TS-02", "intermittent", {"drop": 0.6})
    p.inject_fault("HS-04", "disconnected", {})
    p.inject_fault("V-10", "comm_loss", {})


def _drought(s: "FarmService") -> None:
    s.weather.apply_preset("drought", s.now)
    _moisture_all(s, {"Z-NF": 17, "Z-SF": 22, "Z-GHA": 31, "Z-GHB": 28, "Z-OR": 19, "Z-VG": 21, "Z-VY": 16},
                  lambda t: t["moisture_critical_low"] - 3)
    if s.tank_id() and s.is_simulated(s.tank_id() or ""):
        s.provider.set_tank_level(32)


def _heavy_rain(s: "FarmService") -> None:
    s.weather.apply_preset("heavy_rain", s.now)
    s.weather.rain_today = 18.0
    _moisture_all(s, {"Z-NF": 71, "Z-SF": 79, "Z-OR": 68, "Z-VG": 72, "Z-VY": 63, "Z-GHA": 58, "Z-GHB": 50},
                  lambda t: t["moisture_high"] + 8)


def _disconnected(s: "FarmService") -> None:
    sensors: list[str] = []
    for dtype, prefer in (("soil_moisture_sensor", ("SM-02", "SM-05")), ("temperature_sensor", ("TS-03",)),
                          ("humidity_sensor", ("HS-03", "HS-01"))):
        sensors += _sim(s, dtype, prefer, n=len(prefer), required=False)
    if len(sensors) < 5:  # smaller farms: take whatever sensors exist
        extra = [d.id for d in sorted(s.devices.values(), key=lambda d: d.id)
                 if d.source == "simulated" and d.type in ("soil_moisture_sensor", "temperature_sensor",
                                                           "humidity_sensor", "flow_meter", "pressure_sensor")
                 and d.id not in sensors]
        sensors += extra[:5 - len(sensors)]
    if len(sensors) < 3:
        raise ValueError("This scenario needs at least three simulated sensors. Add more on the map first.")
    flaky = "SM-06" if s.is_simulated("SM-06") else None
    if flaky in sensors:
        flaky = None
    _inject_each(s, sensors, "disconnected")
    if flaky:
        s.provider.inject_fault(flaky, "intermittent", {"drop": 0.6})


def _leak(s: "FarmService") -> None:
    params: dict[str, Any] = {"lpm": 140.0}
    if s.farm.is_demo:
        params["pipe_id"] = "PIPE-MAIN-W"
    s.provider.inject_fault(None, "leak", params)


def _pump_failure(s: "FarmService") -> None:
    pump = _one(s, "pump", "P-01")
    s.provider.inject_fault(pump, "pump_failure", {})
    zone = "Z-SF" if s.farm.is_demo else _zone_on_circuit(s, pump)
    if zone:
        _start(s, zone, 30)


def _zone_on_circuit(s: "FarmService", circuit: str) -> str | None:
    for v in sorted(s.valves(), key=lambda v: v.id):
        if v.zone_id and v.source == "simulated" and s.circuit_of(v) == circuit:
            return v.zone_id
    return None


def _valve_stuck_open(s: "FarmService") -> None:
    s.provider.inject_fault(_one(s, "valve", "V-06"), "stuck_open", {})


def _low_battery(s: "FarmService") -> None:
    demo = (("SM-01", 9), ("SM-06", 6), ("TS-01", 14), ("HS-02", 11), ("V-03", 12), ("V-15", 7), ("WS-01", 15))
    done = 0
    for did, lvl in demo:
        if s.is_simulated(did) and s.devices[did].battery_powered:
            s.provider.inject_fault(did, "low_battery", {"level": float(lvl)})
            done += 1
    if done:
        return
    battery = sorted(d.id for d in s.devices.values() if d.source == "simulated" and d.battery_powered)
    if not battery:
        raise ValueError("This scenario needs simulated battery-powered devices. Add some on the map first.")
    for i, did in enumerate(battery[:7]):
        s.provider.inject_fault(did, "low_battery", {"level": float((6, 9, 11, 14, 7, 12, 15)[i])})


def _abnormal_consumption(s: "FarmService") -> None:
    valves = _sim(s, "valve", ("V-12", "V-19"), n=2, pred=lambda d: d.zone_id is not None)
    factors = (2.6, 3.0)
    for i, vid in enumerate(valves):
        s.provider.inject_fault(vid, "high_flow", {"factor": factors[i]})
    zones = ("Z-VG", "Z-GHB") if s.farm.is_demo else tuple(dict.fromkeys(s.devices[v].zone_id for v in valves))
    for zid, mins in zip(zones, (45, 30)):
        if zid:
            _start(s, zid, mins)


def _multiple(s: "FarmService") -> None:
    p = s.provider
    if s.farm.is_demo:
        p.inject_fault(None, "leak", {"lpm": 110.0, "pipe_id": "PIPE-MAIN-E"})
        p.inject_fault("P-02", "overheating", {})
        p.inject_fault("V-17", "stuck_closed", {})
        p.inject_fault("SM-08", "malfunction", {})
        p.inject_fault("HS-02", "disconnected", {})
        p.inject_fault("V-14", "comm_loss", {})
        p.inject_fault("SM-03", "low_battery", {"level": 6.0})
        _start(s, "Z-GHA", 40)
        return
    done = 0
    steps: list[Callable[[], Any]] = [
        lambda: p.inject_fault(None, "leak", {"lpm": 110.0}),
        lambda: p.inject_fault(_one(s, "pump"), "overheating", {}),
        lambda: p.inject_fault(_one(s, "valve"), "stuck_closed", {}),
        lambda: p.inject_fault(_one(s, "soil_moisture_sensor"), "malfunction", {}),
        lambda: p.inject_fault(_sim(s, "soil_moisture_sensor", n=2)[-1], "disconnected", {}),
        lambda: p.inject_fault(_sim(s, "valve", n=2)[-1], "comm_loss", {}),
    ]
    for step in steps:
        try:
            step()
            done += 1
        except ValueError:
            pass
    if done < 2:
        raise ValueError("This scenario needs more simulated equipment (valves, sensors, a pump). Add some on the map first.")
    zid = _zone_on_circuit(s, s.main_circuit())
    if zid:
        _start(s, zid, 40)


SCENARIOS: dict[str, dict[str, Any]] = {
    "baseline": {"title": "Demo baseline (mixed conditions)", "fn": _baseline, "demo_only": True,
                 "description": "The default demo state: most equipment normal, a dry North Field, a wet South "
                                "Field, a leaking valve, a low battery, an offline humidity sensor and a valve that "
                                "lost communication."},
    "normal": {"title": "1. Normal operating farm", "fn": lambda s: None,
               "description": "Every device healthy, moisture near target in every zone, normal weather."},
    "drought": {"title": "2. Severe drought", "fn": _drought,
                "description": "Hot, dry weather with no rain forecast; soil moisture low across the farm; tank at 32%."},
    "heavy_rain": {"title": "3. Heavy rainfall", "fn": _heavy_rain,
                   "description": "Heavy rain falling now and more forecast; open fields waterlogged."},
    "disconnected": {"title": "4. Multiple disconnected sensors", "fn": _disconnected,
                     "description": "Five sensors stop reporting at once; one more has an unreliable link."},
    "leak": {"title": "5. Main water leak", "fn": _leak,
             "description": "A burst on the main line west branch loses about 140 L/min."},
    "pump_failure": {"title": "6. Pump failure", "fn": _pump_failure,
                     "description": "The main pump fails while South Field is being irrigated."},
    "valve_stuck_open": {"title": "7. Valve stuck open", "fn": _valve_stuck_open,
                         "description": "Valve 06 in South Field is stuck open and cannot be closed."},
    "low_battery": {"title": "8. Low battery across several devices", "fn": _low_battery,
                    "description": "Seven battery-powered devices drop to 6–15% battery."},
    "abnormal_consumption": {"title": "9. Abnormal water consumption", "fn": _abnormal_consumption,
                             "description": "Burst driplines double the flow in the Vegetable Field and Greenhouse B "
                                            "while they irrigate."},
    "multiple_failures": {"title": "10. Multiple simultaneous equipment failures", "fn": _multiple,
                          "description": "Leak, overheating greenhouse pump, stuck valve, failed probe, disconnected "
                                         "sensor, valve communication loss and a nearly empty battery."},
}

# Wording for farms set up by a user (the demo descriptions name demo zones and devices).
GENERIC_DESCRIPTIONS = {
    "leak": "A burst on the main line loses about 140 L/min.",
    "pump_failure": "The main pump fails while a zone on its line is being irrigated.",
    "valve_stuck_open": "A valve is stuck open and cannot be closed.",
    "low_battery": "Several battery-powered devices drop to 6–15% battery.",
    "abnormal_consumption": "Burst driplines more than double the flow in up to two zones while they irrigate.",
    "multiple_failures": "Leak, overheating pump, stuck valve, failed probe, disconnected sensor and valve "
                         "communication loss, as far as the farm's simulated equipment allows.",
    "disconnected": "Up to five simulated sensors stop reporting at once.",
}


def catalog(s: "FarmService") -> list[dict[str, Any]]:
    out = []
    for k, v in SCENARIOS.items():
        if v.get("demo_only") and not s.farm.is_demo:
            continue
        desc = v["description"] if s.farm.is_demo else GENERIC_DESCRIPTIONS.get(k, v["description"])
        out.append({"id": k, "title": v["title"], "description": desc})
    return out


def apply_scenario(s: "FarmService", scenario_id: str, user: str) -> str:
    sc = SCENARIOS.get(scenario_id)
    if sc is None or (sc.get("demo_only") and not s.farm.is_demo):
        raise ValueError("Unknown scenario")
    s.reset_simulation(user, log=False)
    sc["fn"](s)
    desc = sc["description"] if s.farm.is_demo else GENERIC_DESCRIPTIONS.get(scenario_id, sc["description"])
    s.log_event("scenario_loaded", f"Scenario loaded: {sc['title']}", desc,
                severity="info", data={"scenario": scenario_id, "by": user})
    s.audit(user, "admin.scenario", scenario_id, True, sc["title"])
    s.apply_now()
    return f"{sc['title']} loaded."


# ---------------------------------------------------------------------- alert tests
def _t(fn: Callable[["FarmService"], Any]) -> Callable[["FarmService"], Any]:
    return fn


def _valve_open_test(s: "FarmService", prefer: str, code: str) -> None:
    vid = _one(s, "valve", prefer, pred=lambda d: d.zone_id is not None)
    s.provider.inject_fault(vid, code)
    s.controller.open_valve(vid, "alert-test", "alert test")


def _irrigate_test(s: "FarmService", prefer_zone: str, minutes: float) -> None:
    _start(s, _zone_with(s, "valve", prefer_zone), minutes)


def _blockage_test(s: "FarmService") -> None:
    zid = _zone_with(s, "valve", "Z-OR")
    s.provider.inject_fault(zid, "pipe_blockage")
    _start(s, zid, 30)
    for v in s.valves():  # the run has been going for a few minutes without water arriving
        if v.zone_id == zid and s.dev_rt[v.id].get("open_since"):
            s.dev_rt[v.id]["open_since"] -= 240


def _pump_test(s: "FarmService", prefer: str, code: str, prefer_zone: str, minutes: float) -> None:
    pump = _one(s, "pump", prefer)
    s.provider.inject_fault(pump, code)
    zid = prefer_zone if s.farm.is_demo else _zone_on_circuit(s, pump)
    if not zid:
        raise ValueError("This test needs a simulated valve in a zone on the pump's line.")
    _start(s, zid, minutes)


def _reconnect_test(s: "FarmService") -> None:
    """A sensor that lost contact comes back (one is taken offline first if none is)."""
    offline = [d for d, rt in s.dev_rt.items() if rt["connection"] == "offline" and s.is_simulated(d)]
    if not offline:
        did = _one(s, "soil_moisture_sensor", "SM-03")
        s.dev_rt[did]["connection"] = "offline"
        s.log_event("device_offline", f"Lost contact: {s.devices[did].name}", "Simulated for the reconnection test.",
                    severity="warning", zone_id=s.devices[did].zone_id, device_id=did)
    s.reconnect_all()


def _consumption_test(s: "FarmService") -> None:
    vid = _one(s, "valve", "V-02", pred=lambda d: d.zone_id is not None)
    s.provider.inject_fault(vid, "high_flow", {"factor": 2.5})
    _start(s, s.devices[vid].zone_id or "", 60)


def _maintenance_test(s: "FarmService") -> None:
    did = "FM-03" if "FM-03" in s.devices else sorted(s.devices)[0] if s.devices else None
    if did is None:
        raise ValueError("Add a device first.")
    s.set_last_maintenance(did, s.now - (s.devices[did].maintenance_interval_days - 4) * DAY)


def _sensor_multi_disconnect(s: "FarmService") -> None:
    ids = _sim(s, "soil_moisture_sensor", ("SM-04", "SM-09"), n=2, required=False)
    ids += _sim(s, "temperature_sensor", ("TS-04",), n=1, required=False)
    if len(ids) < 3:
        ids += [d.id for d in sorted(s.devices.values(), key=lambda d: d.id)
                if d.source == "simulated" and d.id not in ids
                and d.type in ("soil_moisture_sensor", "temperature_sensor", "humidity_sensor",
                               "flow_meter", "pressure_sensor")][:3 - len(ids)]
    if len(ids) < 3:
        raise ValueError("This test needs at least three simulated sensors. Add more on the map first.")
    _inject_each(s, ids, "disconnected")


ALERT_TESTS: dict[str, dict[str, Any]] = {
    "soil_dry": {"title": "Soil moisture below target", "severity": "warning",
                 "fn": _t(lambda s: _set_zone_relative(s, _zone_with(s, "soil_moisture_sensor", "Z-OR"),
                                                       lambda t: (t["moisture_low"] + t["moisture_critical_low"]) / 2))},
    "soil_critical": {"title": "Critical dryness", "severity": "critical",
                      "fn": _t(lambda s: _set_zone_relative(s, _zone_with(s, "soil_moisture_sensor", "Z-VG"),
                                                            lambda t: t["moisture_critical_low"] - 5))},
    "soil_wet": {"title": "High soil moisture", "severity": "warning",
                 "fn": _t(lambda s: _set_zone_relative(s, _zone_with(s, "soil_moisture_sensor", "Z-GHB"),
                                                       lambda t: t["moisture_high"] + 9))},
    "sensor_disconnected": {"title": "Sensor disconnected", "severity": "warning",
                            "fn": _t(lambda s: s.provider.inject_fault(_one(s, "soil_moisture_sensor", "SM-03"),
                                                                       "disconnected"))},
    "multi_disconnected": {"title": "Multiple critical sensors disconnected", "severity": "critical",
                           "fn": _t(_sensor_multi_disconnect)},
    "low_battery": {"title": "Low sensor battery", "severity": "warning",
                    "fn": _t(lambda s: s.provider.inject_fault(
                        _one(s, "soil_moisture_sensor", "SM-05", pred=lambda d: d.battery_powered),
                        "low_battery", {"level": 14.0}))},
    "sensor_malfunction": {"title": "Sensor malfunction", "severity": "warning",
                           "fn": _t(lambda s: s.provider.inject_fault(
                               (_sim(s, "temperature_sensor", ("TS-01",), required=False)
                                or [_one(s, "soil_moisture_sensor")])[0], "malfunction"))},
    "incorrect_reading": {"title": "Incorrect / abnormal reading", "severity": "warning",
                          "fn": _t(lambda s: s.provider.inject_fault(_one(s, "soil_moisture_sensor", "SM-06"),
                                                                     "incorrect", {"offset": 28.0}))},
    "frozen_reading": {"title": "Frozen reading", "severity": "warning",
                       "fn": _t(lambda s: s.provider.inject_fault(
                           (_sim(s, "humidity_sensor", ("HS-03",), required=False)
                            or [_one(s, "soil_moisture_sensor")])[0], "frozen"))},
    "intermittent": {"title": "Intermittent communication",
                     "severity": "warning",
                     "fn": _t(lambda s: s.provider.inject_fault(_one(s, "soil_moisture_sensor", "SM-09"),
                                                                "intermittent", {"drop": 0.6}))},
    "valve_stuck_open": {"title": "Valve stuck open", "severity": "critical",
                         "fn": _t(lambda s: s.provider.inject_fault(_one(s, "valve", "V-05"), "stuck_open"))},
    "valve_stuck_closed": {"title": "Valve stuck closed (tries to open it)", "severity": "warning",
                           "fn": _t(lambda s: _valve_open_test(s, "V-11", "stuck_closed"))},
    "valve_no_response": {"title": "Valve not responding (tries to open it)", "severity": "warning",
                          "fn": _t(lambda s: _valve_open_test(s, "V-09", "no_response"))},
    "unexpected_flow": {"title": "Unexpected water flow", "severity": "critical",
                        "fn": _t(lambda s: s.provider.inject_fault(_one(s, "valve", "V-04"), "unexpected_flow",
                                                                   {"lpm": 30.0}))},
    "no_flow": {"title": "No flow during irrigation (pipe blockage)", "severity": "warning",
                "fn": _t(_blockage_test)},
    "leak": {"title": "Suspected water leak", "severity": "critical",
             "fn": _t(lambda s: s.provider.inject_fault(None, "leak", {"lpm": 120.0}))},
    "pump_failure": {"title": "Main pump not responding", "severity": "critical",
                     "fn": _t(lambda s: _pump_test(s, "P-01", "pump_failure", "Z-VY", 30))},
    "pump_overheat": {"title": "Pump overheating", "severity": "critical",
                      "fn": _t(lambda s: _pump_test(s, "P-02", "overheating", "Z-GHA", 60))},
    "pressure_low": {"title": "Pressure outside range (low)", "severity": "warning",
                     "fn": _t(lambda s: (_one(s, "pressure_sensor"), s.provider.inject_fault(None, "low_pressure")))},
    "pressure_high": {"title": "Pressure outside range (high)", "severity": "critical",
                      "fn": _t(lambda s: (_one(s, "pressure_sensor"), s.provider.inject_fault(None, "high_pressure")))},
    "tank_low": {"title": "Low water tank", "severity": "warning",
                 "fn": _t(lambda s: s.provider.inject_fault(None, "low_tank", {"level": 0.15}))},
    "high_consumption": {"title": "Unusually high water consumption", "severity": "warning",
                         "fn": _t(_consumption_test)},
    "gateway_offline": {"title": "Gateway offline", "severity": "critical",
                        "fn": _t(lambda s: s.provider.inject_fault(_one(s, "gateway", "GW-01"), "offline"))},
    "maintenance_due": {"title": "Maintenance approaching (informational)", "severity": "info",
                        "fn": _t(_maintenance_test)},
    "rain_detected": {"title": "Rainfall detected (informational)", "severity": "info",
                      "fn": _t(lambda s: s.weather.apply_preset("light_rain", s.now))},
    "irrigation_completed": {"title": "Irrigation completed (informational, after 1 min)", "severity": "info",
                             "fn": _t(lambda s: _irrigate_test(s, "Z-GHB", 1))},
    "sensor_reconnected": {"title": "Sensor reconnected (informational)", "severity": "info",
                           "fn": _t(_reconnect_test)},
}


def trigger_alert_test(s: "FarmService", test_id: str, user: str) -> str:
    t = ALERT_TESTS.get(test_id)
    if t is None:
        raise ValueError("Unknown alert test")
    t["fn"](s)
    s.log_event("alert_test", f"Alert test triggered: {t['title']}",
                "Simulated condition created from the administrator testing dashboard.",
                severity="info", data={"test": test_id, "by": user})
    s.audit(user, "admin.alert_test", test_id, True, t["title"])
    s.apply_now()
    return f"Test condition created: {t['title']}."
