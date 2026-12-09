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


def _baseline(s: "FarmService") -> None:
    _moisture(s, {"Z-NF": 26, "Z-SF": 69, "Z-GHA": 60, "Z-GHB": 47, "Z-OR": 43, "Z-VG": 50, "Z-VY": 37})
    p = s.provider
    p.inject_fault("SM-07", "low_battery", {"level": 11.0})
    p.inject_fault("V-13", "unexpected_flow", {"lpm": 22.0})
    p.inject_fault("TS-02", "intermittent", {"drop": 0.6})
    p.inject_fault("HS-04", "disconnected", {})
    p.inject_fault("V-10", "comm_loss", {})


def _drought(s: "FarmService") -> None:
    s.weather.apply_preset("drought", s.now)
    _moisture(s, {"Z-NF": 17, "Z-SF": 22, "Z-GHA": 31, "Z-GHB": 28, "Z-OR": 19, "Z-VG": 21, "Z-VY": 16})
    s.provider.set_tank_level(32)


def _heavy_rain(s: "FarmService") -> None:
    s.weather.apply_preset("heavy_rain", s.now)
    s.weather.rain_today = 18.0
    _moisture(s, {"Z-NF": 71, "Z-SF": 79, "Z-OR": 68, "Z-VG": 72, "Z-VY": 63})


def _disconnected(s: "FarmService") -> None:
    for did in ("SM-02", "SM-05", "TS-03", "HS-03", "HS-01"):
        s.provider.inject_fault(did, "disconnected", {})
    s.provider.inject_fault("SM-06", "intermittent", {"drop": 0.6})


def _leak(s: "FarmService") -> None:
    s.provider.inject_fault(None, "leak", {"lpm": 140.0, "pipe_id": "PIPE-MAIN-W"})


def _pump_failure(s: "FarmService") -> None:
    s.provider.inject_fault("P-01", "pump_failure", {})
    _start(s, "Z-SF", 30)


def _valve_stuck_open(s: "FarmService") -> None:
    s.provider.inject_fault("V-06", "stuck_open", {})


def _low_battery(s: "FarmService") -> None:
    for did, lvl in (("SM-01", 9), ("SM-06", 6), ("TS-01", 14), ("HS-02", 11), ("V-03", 12),
                     ("V-15", 7), ("WS-01", 15)):
        s.provider.inject_fault(did, "low_battery", {"level": float(lvl)})


def _abnormal_consumption(s: "FarmService") -> None:
    s.provider.inject_fault("V-12", "high_flow", {"factor": 2.6})
    s.provider.inject_fault("V-19", "high_flow", {"factor": 3.0})
    _start(s, "Z-VG", 45)
    _start(s, "Z-GHB", 30)


def _multiple(s: "FarmService") -> None:
    p = s.provider
    p.inject_fault(None, "leak", {"lpm": 110.0, "pipe_id": "PIPE-MAIN-E"})
    p.inject_fault("P-02", "overheating", {})
    p.inject_fault("V-17", "stuck_closed", {})
    p.inject_fault("SM-08", "malfunction", {})
    p.inject_fault("HS-02", "disconnected", {})
    p.inject_fault("V-14", "comm_loss", {})
    p.inject_fault("SM-03", "low_battery", {"level": 6.0})
    _start(s, "Z-GHA", 40)


SCENARIOS: dict[str, dict[str, Any]] = {
    "baseline": {"title": "Demo baseline (mixed conditions)", "fn": _baseline,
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


def apply_scenario(s: "FarmService", scenario_id: str, user: str) -> str:
    sc = SCENARIOS.get(scenario_id)
    if sc is None:
        raise ValueError("Unknown scenario")
    s.reset_simulation(user, log=False)
    sc["fn"](s)
    s.log_event("scenario_loaded", f"Scenario loaded: {sc['title']}", sc["description"],
                severity="info", data={"scenario": scenario_id, "by": user})
    s.audit(user, "admin.scenario", scenario_id, True, sc["title"])
    s.after_command()
    return f"{sc['title']} loaded."


# ---------------------------------------------------------------------- alert tests
def _t(fn: Callable[["FarmService"], Any]) -> Callable[["FarmService"], Any]:
    return fn


ALERT_TESTS: dict[str, dict[str, Any]] = {
    "soil_dry": {"title": "Soil moisture below target", "severity": "warning",
                 "fn": _t(lambda s: _moisture(s, {"Z-OR": 25}))},
    "soil_critical": {"title": "Critical dryness", "severity": "critical",
                      "fn": _t(lambda s: _moisture(s, {"Z-VG": 15}))},
    "soil_wet": {"title": "High soil moisture", "severity": "warning",
                 "fn": _t(lambda s: _moisture(s, {"Z-GHB": 74}))},
    "sensor_disconnected": {"title": "Sensor disconnected", "severity": "warning",
                            "fn": _t(lambda s: s.provider.inject_fault("SM-03", "disconnected"))},
    "multi_disconnected": {"title": "Multiple critical sensors disconnected", "severity": "critical",
                           "fn": _t(lambda s: [s.provider.inject_fault(d, "disconnected")
                                               for d in ("SM-04", "SM-09", "TS-04")])},
    "low_battery": {"title": "Low sensor battery", "severity": "warning",
                    "fn": _t(lambda s: s.provider.inject_fault("SM-05", "low_battery", {"level": 14.0}))},
    "sensor_malfunction": {"title": "Sensor malfunction", "severity": "warning",
                           "fn": _t(lambda s: s.provider.inject_fault("TS-01", "malfunction"))},
    "incorrect_reading": {"title": "Incorrect / abnormal reading", "severity": "warning",
                          "fn": _t(lambda s: s.provider.inject_fault("SM-06", "incorrect", {"offset": 28.0}))},
    "frozen_reading": {"title": "Frozen reading (appears after ~30 simulated minutes)", "severity": "warning",
                       "fn": _t(lambda s: s.provider.inject_fault("HS-03", "frozen"))},
    "intermittent": {"title": "Intermittent communication (appears after ~20 simulated minutes)",
                     "severity": "warning",
                     "fn": _t(lambda s: s.provider.inject_fault("SM-09", "intermittent", {"drop": 0.6}))},
    "valve_stuck_open": {"title": "Valve stuck open", "severity": "critical",
                         "fn": _t(lambda s: s.provider.inject_fault("V-05", "stuck_open"))},
    "valve_stuck_closed": {"title": "Valve stuck closed (tries to open it)", "severity": "warning",
                           "fn": _t(lambda s: (s.provider.inject_fault("V-11", "stuck_closed"),
                                               s.controller.open_valve("V-11", "alert-test", "alert test")))},
    "valve_no_response": {"title": "Valve not responding (tries to open it)", "severity": "warning",
                          "fn": _t(lambda s: (s.provider.inject_fault("V-09", "no_response"),
                                              s.controller.open_valve("V-09", "alert-test", "alert test")))},
    "unexpected_flow": {"title": "Unexpected water flow", "severity": "critical",
                        "fn": _t(lambda s: s.provider.inject_fault("V-04", "unexpected_flow", {"lpm": 30.0}))},
    "no_flow": {"title": "No flow during irrigation (pipe blockage)", "severity": "warning",
                "fn": _t(lambda s: (s.provider.inject_fault("Z-OR", "pipe_blockage"), _start(s, "Z-OR", 30)))},
    "leak": {"title": "Suspected water leak", "severity": "critical",
             "fn": _t(lambda s: s.provider.inject_fault(None, "leak", {"lpm": 120.0}))},
    "pump_failure": {"title": "Main pump not responding", "severity": "critical",
                     "fn": _t(lambda s: (s.provider.inject_fault("P-01", "pump_failure"), _start(s, "Z-VY", 30)))},
    "pump_overheat": {"title": "Pump overheating (builds up over ~20 simulated minutes)", "severity": "critical",
                      "fn": _t(lambda s: (s.provider.inject_fault("P-02", "overheating"), _start(s, "Z-GHA", 60)))},
    "pressure_low": {"title": "Pressure outside range (low)", "severity": "warning",
                     "fn": _t(lambda s: s.provider.inject_fault(None, "low_pressure"))},
    "pressure_high": {"title": "Pressure outside range (high)", "severity": "critical",
                      "fn": _t(lambda s: s.provider.inject_fault(None, "high_pressure"))},
    "tank_low": {"title": "Low water tank", "severity": "warning",
                 "fn": _t(lambda s: s.provider.inject_fault(None, "low_tank", {"level": 0.15}))},
    "high_consumption": {"title": "Unusually high water consumption", "severity": "warning",
                         "fn": _t(lambda s: (s.provider.inject_fault("V-02", "high_flow", {"factor": 2.5}),
                                             _start(s, "Z-NF", 60)))},
    "gateway_offline": {"title": "Gateway offline", "severity": "critical",
                        "fn": _t(lambda s: s.provider.inject_fault("GW-01", "offline"))},
    "maintenance_due": {"title": "Maintenance approaching (informational)", "severity": "info",
                        "fn": _t(lambda s: s.set_last_maintenance("FM-03", s.now - 176 * DAY))},
    "rain_detected": {"title": "Rainfall detected (informational)", "severity": "info",
                      "fn": _t(lambda s: s.weather.apply_preset("light_rain", s.now))},
    "irrigation_completed": {"title": "Irrigation completed (informational, after 3 min)", "severity": "info",
                             "fn": _t(lambda s: _start(s, "Z-GHB", 3))},
    "sensor_reconnected": {"title": "Sensor reconnected (informational)", "severity": "info",
                           "fn": _t(lambda s: s.reconnect_all())},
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
    s.after_command()
    return f"Test condition created: {t['title']}. The alert appears once the monitoring engine detects it."
