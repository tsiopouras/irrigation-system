"""Automatic irrigation rules."""

from __future__ import annotations

from datetime import datetime, timedelta

import pytest

from .conftest import Api, make_client
from .test_setup import SETUP, setup_farm
from .test_weather import forecast


@pytest.fixture
def farm(tmp_path):
    with make_client(str(tmp_path / "auto.db"), backfill_days=0) as client:
        a = Api(client)
        setup_farm(a, dict(SETUP, devices=[d for d in SETUP["devices"] if d.get("source") != "external"]))
        a.post("/api/admin/sim", {"action": "reset"})
        a.advance(5)
        yield a


def window_now(a: Api, before_h=1, after_h=3):
    local = datetime.fromtimestamp(a.s.now, a.s.tz)
    f = lambda d: d.strftime("%H:%M")  # noqa: E731
    return [{"start": f(local - timedelta(hours=before_h)), "end": f(local + timedelta(hours=after_h))}]


def rule(a: Api, **kw):
    body = {"enabled": True, "start_below": 22, "mode": "to_target", "duration_min": 10, "max_duration_min": 40,
            "windows": window_now(a), "skip_rain_mm": 5, "rain_probability": 60, "max_runs_per_day": 2,
            "min_interval_h": 4, "max_litres_per_day": None, "stop_at_target": True}
    body.update(kw)
    r = a.c.put("/api/zones/Z-01/auto", json=body)
    assert r.status_code == 200, r.text
    return r.json()


def dry(a: Api, pct=14):
    a.s.provider.set_zone_moisture("Z-01", pct)
    for d in a.s.devices.values():
        if d.zone_id == "Z-01":
            a.s.dev_rt[d.id]["skip_jump"] = True
    a.s.apply_now()


def zone(a: Api):
    return next(z for z in a.get("/api/state")["zones"] if z["id"] == "Z-01")


def test_starts_when_dry_and_stops_at_target(farm: Api):
    rule(farm)
    farm.advance(2)
    assert zone(farm)["metrics"]["status"] == "idle"  # moist enough
    dry(farm)
    farm.advance(2)
    z = zone(farm)
    assert z["runtime"]["run"] and z["runtime"]["run"]["source"] == "auto"
    assert z["runtime"]["auto"]["last_start"]  # (the daily count restarts at local midnight)
    assert any(e["type"] == "auto_started" for e in farm.get("/api/state")["events"])
    assert z["runtime"]["run"]["duration_min"] == 40  # a big, very dry zone: capped at the maximum
    farm.advance(45)
    assert zone(farm)["runtime"]["run"] is None
    assert any(e["type"] == "irrigation_completed" for e in farm.get("/api/state")["events"])


def test_stops_early_when_the_target_is_reached(farm: Api):
    target = farm.s.zone_thresholds("Z-01")["moisture_target"]
    rule(farm, start_below=target - 0.1, max_duration_min=180)
    dry(farm, target - 0.6)
    farm.advance(2)
    assert zone(farm)["runtime"]["run"]["source"] == "auto"
    farm.advance(110)
    assert zone(farm)["runtime"]["run"] is None
    assert any(e["type"] == "auto_target" for e in farm.get("/api/state")["events"])


def test_waits_for_window_and_respects_limits(farm: Api):
    local = datetime.fromtimestamp(farm.s.now, farm.s.tz)
    later = (local + timedelta(hours=5)).strftime("%H:%M")
    end = (local + timedelta(hours=6)).strftime("%H:%M")
    rule(farm, windows=[{"start": later, "end": end}])
    dry(farm)
    farm.advance(3)
    z = zone(farm)
    assert z["runtime"]["run"] is None and "watering window" in z["runtime"]["auto"]["status"]
    # inside the window, fixed 5-minute runs, at most one a day
    rule(farm, mode="fixed", duration_min=5, max_runs_per_day=1, stop_at_target=False)
    farm.advance(2)
    assert zone(farm)["runtime"]["run"]["duration_min"] == 5
    farm.advance(10)
    dry(farm)
    farm.advance(3)
    z = zone(farm)
    status = z["runtime"]["auto"]["status"]
    # blocked by the daily maximum (or, just after local midnight, by the gap between runs)
    assert z["runtime"]["run"] is None and ("maximum 1" in status or "between automatic runs" in status)


def test_skips_when_rain_is_forecast(farm: Api):
    farm.s.weather_loaded(forecast(farm.s.now, rain_from_h=3, rain_hours=5, rain_mm=4.0))
    rule(farm)
    dry(farm)
    farm.advance(2)
    z = zone(farm)
    assert z["runtime"]["run"] is None and "rain forecast" in z["runtime"]["auto"]["status"]
    assert sum(e["type"] == "auto_skipped" for e in farm.get("/api/state")["events"]) == 1


def test_never_waters_blind(farm: Api):
    dry(farm)
    for d in list(farm.s.devices.values()):
        if d.zone_id == "Z-01" and d.type == "soil_moisture_sensor":
            farm.s.provider.inject_fault(d.id, "disconnected")
    farm.s.apply_now()
    rule(farm)
    farm.advance(3)
    z = zone(farm)
    assert z["runtime"]["run"] is None
    assert "auto_irrigation_blocked" in farm.rules()


def test_daily_water_cap_and_validation(farm: Api):
    rule(farm, max_litres_per_day=100, mode="fixed", duration_min=60, max_duration_min=60)
    dry(farm)
    farm.advance(2)
    started = [e for e in farm.get("/api/state")["events"] if e["type"] == "auto_started"]
    assert started and started[0]["data"]["minutes"] == 1  # ~250 L/min: the cap allows under a minute
    bad = farm.c.put("/api/zones/Z-01/auto", json={"enabled": True, "windows": [{"start": "25:00", "end": "26:00"}]})
    assert bad.status_code == 400
    too_high = farm.c.put("/api/zones/Z-01/auto", json={"enabled": True, "start_below": 90})
    assert too_high.status_code == 400 and "target" in too_high.json()["detail"]
    viewer = farm.c.put("/api/zones/Z-01/auto", json={"enabled": False}, headers={"X-User-Id": "u-viewer"})
    assert viewer.status_code == 403
