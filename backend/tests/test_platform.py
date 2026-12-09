"""End-to-end tests of the platform through its HTTP API (simulation clock driven manually)."""

from __future__ import annotations

from collections import Counter
from datetime import datetime, timedelta

import pytest

from app.engine.scenarios import ALERT_TESTS, SCENARIOS

from .conftest import Api, make_client


# ---------------------------------------------------------------------- inventory & dashboard
def test_demo_inventory(api: Api):
    st = api.get("/api/state")
    types = Counter(d["type"] for d in st["devices"])
    sensors = sum(types[t] for t in ("soil_moisture_sensor", "temperature_sensor", "humidity_sensor",
                                     "flow_meter", "pressure_sensor"))
    assert len(st["zones"]) == 7
    assert types["valve"] == 20 and sensors == 25
    assert types["pump"] == 2 and types["tank"] == 1 and types["weather_station"] == 1 and types["gateway"] == 1
    assert {z["name"] for z in st["zones"]} == {"North Field", "South Field", "Greenhouse A", "Greenhouse B",
                                                "Orchard", "Vegetable Field", "Vineyard"}
    assert st["sim"]["mode"] == "simulation"
    # every device position is local/schematic, no invented GPS coordinates
    assert all(d["position"]["lat"] is None for d in st["devices"])


def test_baseline_has_mixed_conditions(api: Api):
    st = api.get("/api/state")
    sev = Counter(a["severity"] for a in st["alerts"])
    assert sev["critical"] >= 1 and sev["warning"] >= 3
    assert st["overview"]["devices"]["ok"] > 30


def test_dashboard_values_follow_simulated_data(normal_api: Api):
    before = normal_api.get("/api/state")["overview"]
    sm = next(d for d in normal_api.s.devices.values() if d.id == "SM-03")
    normal_api.post(f"/api/admin/sensors/{sm.id}", {"value": 15})
    normal_api.advance(2)
    after = normal_api.get("/api/state")
    assert after["overview"]["avg_moisture"] < before["avg_moisture"]
    sf = next(z for z in after["zones"] if z["id"] == "Z-SF")
    assert sf["metrics"]["moisture"] < 20
    assert "soil_moisture_low" in {a["rule"] for a in after["alerts"] if a["zone_id"] == "Z-SF"}


def test_history_endpoints(api: Api):
    for r in ("1h", "24h", "7d", "30d"):
        pts = api.get(f"/api/history/zones?range={r}")["points"]
        assert pts, r
    pts = api.get("/api/history/devices?devices=SM-01,PS-01&metric=soil_moisture&range=24h")["points"]
    assert pts and "SM-01" in pts[-1]
    assert api.get("/api/history/usage?range=7d")["points"]
    assert api.get("/api/history/weather?range=24h")["points"]


# ---------------------------------------------------------------------- control
def test_valve_requires_confirmation(normal_api: Api):
    normal_api.post("/api/control/valves/V-01/open", {}, expect=428)


def test_open_and_close_valve(normal_api: Api):
    res = normal_api.post("/api/control/valves/V-01/open", {"confirm": True})
    assert res["ok"], res
    normal_api.advance(3)
    v = next(d for d in normal_api.get("/api/state")["devices"] if d["id"] == "V-01")
    assert v["runtime"]["readings"]["position"] == "open" and v["runtime"]["readings"]["flow"] > 100
    res = normal_api.post("/api/control/valves/V-01/close", {"confirm": True})
    assert res["ok"]
    normal_api.advance(2)
    v = next(d for d in normal_api.get("/api/state")["devices"] if d["id"] == "V-01")
    assert v["runtime"]["readings"]["position"] == "closed" and v["runtime"]["readings"]["flow"] == 0


def test_zone_start_stop_pause_resume(normal_api: Api):
    res = normal_api.post("/api/control/zones/Z-GHB/start", {"confirm": True, "duration_min": 10})
    assert res["ok"]
    normal_api.advance(2)
    z = next(z for z in normal_api.get("/api/state")["zones"] if z["id"] == "Z-GHB")
    assert z["metrics"]["status"] == "irrigating" and z["metrics"]["flow"] > 0
    assert normal_api.post("/api/control/zones/Z-GHB/stop", {"confirm": True})["ok"]
    normal_api.post("/api/control/zones/Z-GHB/pause", {"confirm": True})
    r = normal_api.c.post("/api/control/zones/Z-GHB/start", json={"confirm": True, "duration_min": 5})
    assert r.status_code == 409 and "paused" in r.json()["detail"]
    normal_api.post("/api/control/zones/Z-GHB/resume", {})
    assert normal_api.post("/api/control/zones/Z-GHB/start", {"confirm": True, "duration_min": 5})["ok"]
    normal_api.advance(8)
    ev = normal_api.get("/api/events?zone_id=Z-GHB&type=irrigation_completed")
    assert ev, "run should complete on its own"


def test_hardware_failure_is_reported_not_hidden(normal_api: Api):
    normal_api.post("/api/admin/faults", {"device_id": "V-02", "fault": "stuck_closed"})
    res = normal_api.post("/api/control/valves/V-02/open", {"confirm": True})
    assert not res["ok"]
    assert res["results"][0]["code"] == "POSITION_MISMATCH"
    assert any(a["rule"] == "valve_stuck_closed" and "V-02" in a["device_ids"] for a in normal_api.open_alerts())

    normal_api.post("/api/admin/faults", {"device_id": "V-03", "fault": "comm_loss"})
    res = normal_api.post("/api/control/zones/Z-NF/start", {"confirm": True, "duration_min": 10})
    assert not res["ok"] and res["partial"]  # V-01/V-04 opened, V-02 stuck, V-03 unreachable


def test_viewer_cannot_control(normal_api: Api):
    r = normal_api.c.post("/api/control/valves/V-01/open", json={"confirm": True}, headers={"X-User-Id": "u-viewer"})
    assert r.status_code == 403


# ---------------------------------------------------------------------- alerts
def test_alerts_are_deduplicated_and_auto_resolved(normal_api: Api):
    normal_api.post("/api/admin/sensors/SM-04", {"battery": 12})
    for _ in range(6):
        normal_api.advance(5)
    keys = [a["key"] for a in normal_api.open_alerts()]
    assert keys.count("battery:SM-04") == 1
    normal_api.post("/api/admin/sensors/SM-04", {"battery": 90})
    normal_api.advance(10)
    assert "battery:SM-04" not in [a["key"] for a in normal_api.open_alerts()]
    hist = normal_api.get("/api/alerts?q=SM-04")
    resolved = [a for a in hist if a["key"] == "battery:SM-04"]
    assert resolved and resolved[0]["status"] == "resolved" and "returned to normal" in resolved[0]["resolution_note"]


def test_alert_escalates_instead_of_duplicating(normal_api: Api):
    normal_api.post("/api/admin/sensors/SM-05", {"value": 28})  # lettuce low 32 -> warning
    normal_api.advance(3)
    a = [x for x in normal_api.open_alerts() if x["key"] == "moisture_low:Z-VG"]
    assert len(a) == 1 and a[0]["severity"] == "warning"
    normal_api.post("/api/admin/sensors/SM-05", {"value": 15})  # below 22 -> critical
    normal_api.advance(3)
    a = [x for x in normal_api.open_alerts() if x["key"] == "moisture_low:Z-VG"]
    assert len(a) == 1 and a[0]["severity"] == "critical"


def test_acknowledge_and_manual_resolve(normal_api: Api):
    normal_api.post("/api/admin/faults", {"device_id": "V-05", "fault": "stuck_open"})
    normal_api.advance(2)
    a = next(x for x in normal_api.open_alerts() if x["rule"] == "valve_stuck_open")
    assert normal_api.post(f"/api/alerts/{a['id']}/acknowledge")["status"] == "acknowledged"
    res = normal_api.post(f"/api/alerts/{a['id']}/resolve", {"note": "isolated manually"})
    assert res["status"] == "resolved" and res["condition_still_active"]
    normal_api.advance(5)
    # still stuck: no duplicate alert while suppressed
    assert not [x for x in normal_api.open_alerts() if x["rule"] == "valve_stuck_open"]


def test_leak_detected_from_water_balance(normal_api: Api):
    normal_api.post("/api/admin/faults", {"fault": "leak", "params": {"lpm": 120}})
    normal_api.advance(5)
    leak = [a for a in normal_api.open_alerts() if a["rule"] == "suspected_leak"]
    assert leak and leak[0]["severity"] == "critical"
    assert any(e["type"] == "fault_injected" for e in normal_api.get("/api/events?limit=20"))


@pytest.mark.parametrize("test_id", list(ALERT_TESTS))
def test_every_alert_test_produces_its_alert(normal_api: Api, test_id: str):
    expected = {
        "soil_dry": "soil_moisture_low", "soil_critical": "soil_moisture_low", "soil_wet": "soil_moisture_high",
        "sensor_disconnected": "device_offline", "multi_disconnected": "multiple_offline",
        "low_battery": "low_battery", "sensor_malfunction": "sensor_malfunction",
        "incorrect_reading": "abnormal_reading", "frozen_reading": "frozen_reading",
        "intermittent": "intermittent_comm", "valve_stuck_open": "valve_stuck_open",
        "valve_stuck_closed": "valve_stuck_closed", "valve_no_response": "valve_no_response",
        "unexpected_flow": "unexpected_flow", "no_flow": "no_flow", "leak": "suspected_leak",
        "pump_failure": "pump_not_responding", "pump_overheat": "pump_overheat",
        "pressure_low": "pressure_low", "pressure_high": "pressure_high", "tank_low": "tank_low",
        "high_consumption": "high_consumption", "gateway_offline": "gateway_offline",
        "maintenance_due": "maintenance_due", "rain_detected": "rain_detected",
        "irrigation_completed": "irrigation_completed", "sensor_reconnected": "device_reconnected",
    }[test_id]
    wait = {"frozen_reading": 40, "intermittent": 35, "pump_overheat": 45, "gateway_offline": 20,
            "high_consumption": 40, "irrigation_completed": 6}.get(test_id, 8)
    if test_id == "sensor_reconnected":
        normal_api.post("/api/admin/sensors/SM-01", {"connection": "offline"})
        normal_api.advance(10)
    normal_api.post(f"/api/admin/alert-tests/{test_id}")
    want_critical = ALERT_TESTS[test_id]["severity"] == "critical"
    seen: dict[str, str] = {}
    for _ in range(int(wait)):
        normal_api.advance(1)
        for a in normal_api.open_alerts():
            if seen.get(a["rule"]) != "critical":
                seen[a["rule"]] = a["severity"]
        if expected in seen and (not want_critical or seen[expected] == "critical"):
            break
    assert expected in seen, f"{test_id}: expected {expected}, got {sorted(seen)}"
    if want_critical:
        assert seen[expected] == "critical", f"{test_id}: {expected} never escalated to critical"


# ---------------------------------------------------------------------- scenarios & reset
@pytest.mark.parametrize("scenario_id", list(SCENARIOS))
def test_scenarios_load_and_generate_results(api: Api, scenario_id: str):
    expected = {
        "normal": set(), "baseline": {"unexpected_flow", "low_battery"},
        "drought": {"soil_moisture_low"}, "heavy_rain": {"soil_moisture_high", "rain_detected"},
        "disconnected": {"multiple_offline", "device_offline"}, "leak": {"suspected_leak"},
        "pump_failure": {"pump_not_responding"}, "valve_stuck_open": {"valve_stuck_open"},
        "low_battery": {"low_battery"}, "abnormal_consumption": {"high_flow"},
        "multiple_failures": {"suspected_leak", "valve_stuck_closed", "sensor_malfunction", "device_offline"},
    }[scenario_id]
    api.post(f"/api/admin/scenarios/{scenario_id}")
    api.advance(10)
    rules = api.rules()
    assert expected <= rules, f"{scenario_id}: missing {expected - rules}"
    if scenario_id == "normal":
        assert not [a for a in api.open_alerts() if a["severity"] != "info"]


def test_reset_restores_normal_operation(api: Api):
    api.post("/api/admin/scenarios/multiple_failures")
    api.advance(10)
    assert api.get("/api/state")["alert_counts"]["critical"] > 0
    api.post("/api/admin/sim", {"action": "reset"})
    api.advance(15)
    st = api.get("/api/state")
    assert st["alert_counts"]["critical"] == 0 and st["alert_counts"]["warning"] == 0
    assert st["overview"]["health"] == "ok"


def test_sim_controls(api: Api):
    t0 = api.s.now
    api.post("/api/admin/sim", {"action": "advance", "minutes": 120})
    assert api.s.now - t0 >= 7200
    api.post("/api/admin/sim", {"action": "pause"})
    assert api.get("/api/state")["sim"]["running"] is False
    api.post("/api/admin/sim", {"action": "speed", "speed": 300})
    assert api.get("/api/state")["sim"]["speed"] == 300
    api.post("/api/admin/sim", {"action": "speed", "speed": 7}, expect=400)


# ---------------------------------------------------------------------- weather & recommendations
def test_weather_influences_recommendations(normal_api: Api):
    normal_api.post("/api/admin/weather", {"preset": "clear_forecast"})
    normal_api.post("/api/admin/sensors/SM-01", {"value": 22})
    normal_api.post("/api/admin/sensors/SM-02", {"value": 22})
    normal_api.advance(2)
    recs = {r["id"]: r for r in normal_api.get("/api/state")["recommendations"]}
    assert "irrigate:Z-NF" in recs and recs["irrigate:Z-NF"]["reasons"]
    normal_api.post("/api/admin/weather", {"preset": "rain_forecast"})
    normal_api.advance(1)
    recs = {r["id"]: r for r in normal_api.get("/api/state")["recommendations"]}
    assert "delay_rain:Z-NF" in recs
    assert any("rain" in reason.lower() for reason in recs["delay_rain:Z-NF"]["reasons"])


# ---------------------------------------------------------------------- schedules
def test_schedule_runs_on_simulation_clock(normal_api: Api):
    s = normal_api.s
    start = datetime.fromtimestamp(s.now, s.tz) + timedelta(minutes=10)
    body = {"name": "Test GHB", "zone_id": "Z-GHB", "start_time": start.strftime("%H:%M"), "duration_min": 5,
            "repeat": {"type": "weekly", "days": list(range(7))}}
    sc = normal_api.post("/api/schedules", body)
    st = normal_api.get("/api/state")
    assert next(x for x in st["schedules"] if x["id"] == sc["id"])["next_run"]
    normal_api.advance(20)
    ev = normal_api.get("/api/events?zone_id=Z-GHB&limit=50")
    assert any(e["type"] == "irrigation_started" and e["data"].get("schedule_id") == sc["id"] for e in ev)
    assert any(e["type"] == "irrigation_completed" for e in ev)
    # paused schedules don't run
    normal_api.post(f"/api/schedules/{sc['id']}/pause")
    normal_api.advance(24 * 60)
    ev2 = [e for e in normal_api.get("/api/events?zone_id=Z-GHB&type=irrigation_started&limit=50")
           if e["data"].get("schedule_id") == sc["id"]]
    assert len(ev2) == 1
    assert normal_api.c.delete(f"/api/schedules/{sc['id']}").status_code == 200


def test_schedule_validation(normal_api: Api):
    bad = {"name": "x", "zone_id": "Z-NF", "start_time": "25:00", "duration_min": 5,
           "repeat": {"type": "weekly", "days": [0]}}
    normal_api.post("/api/schedules", bad, expect=400)
    bad["start_time"] = "06:00"
    bad["valve_ids"] = ["V-20"]
    normal_api.post("/api/schedules", bad, expect=400)


# ---------------------------------------------------------------------- reports
def test_reports_reflect_recorded_events(normal_api: Api):
    normal_api.post("/api/control/zones/Z-GHB/start", {"confirm": True, "duration_min": 10})
    normal_api.post("/api/admin/faults", {"device_id": "SM-09", "fault": "disconnected"})
    normal_api.advance(30)
    r = normal_api.post("/api/reports", {"kind": "daily"})
    ghb = next(z for z in r["zones"] if z["zone_id"] == "Z-GHB")
    assert ghb["irrigation_events"] >= 1 and ghb["litres"] > 0
    assert ghb["faults"] >= 1
    assert "Greenhouse B" in ghb["summary"] and "litres" in ghb["summary"]
    assert r["totals"]["water_litres"] > 0
    csv = normal_api.c.get(f"/api/reports/{r['id']}/export.csv")
    assert csv.status_code == 200 and "Greenhouse B" in csv.text
    pdf = normal_api.c.get(f"/api/reports/{r['id']}/export.pdf")
    assert pdf.status_code == 200 and pdf.content[:4] == b"%PDF"
    assert any(x["id"] == r["id"] for x in normal_api.get("/api/reports"))
    for kind in ("weekly", "monthly"):
        assert normal_api.post("/api/reports", {"kind": kind})["zones"]
    custom = normal_api.post("/api/reports", {"kind": "custom", "start": normal_api.s.now - 3600 * 6,
                                              "end": normal_api.s.now})
    assert custom["totals"]["days"] == 0.25


# ---------------------------------------------------------------------- persistence
def test_configuration_survives_restart_and_reset(tmp_path):
    db = str(tmp_path / "persist.db")
    with make_client(db) as c:
        a = Api(c)
        z = a.post("/api/zones", {"name": "Test Plot", "crop_id": "olives",
                                  "polygon": [[100, 100], [150, 100], [150, 150]]})
        a.post("/api/schedules", {"name": "Olive sched", "zone_id": "Z-GHA", "start_time": "07:15",
                                  "duration_min": 9, "repeat": {"type": "interval", "every_days": 3}})
        crop = a.get("/api/state")["crops"]
        tomatoes = next(x for x in crop if x["id"] == "tomatoes")
        a.c.put("/api/crops/tomatoes", json={**tomatoes, "moisture_low": 33})
        a.c.put("/api/devices/SM-01", json={"position": {"x": 123, "y": 555}})
        a.post("/api/admin/sim", {"action": "reset"})
        alert_count = len(a.get("/api/alerts?limit=2000"))
        sim_time = a.s.now
    with make_client(db) as c:
        a = Api(c)
        st = a.get("/api/state")
        assert any(x["id"] == z["id"] for x in st["zones"])
        assert any(x["name"] == "Olive sched" for x in st["schedules"])
        assert next(x for x in st["crops"] if x["id"] == "tomatoes")["moisture_low"] == 33
        sm = next(d for d in st["devices"] if d["id"] == "SM-01")
        assert sm["position"]["x"] == 123
        assert len(a.get("/api/alerts?limit=2000")) >= alert_count
        assert a.s.now >= sim_time


def test_zone_crud_and_device_assignment(normal_api: Api):
    z = normal_api.post("/api/zones", {"name": "New Block", "crop_id": "lettuce",
                                       "polygon": [[200, 200], [260, 200], [260, 250], [200, 250]]})
    r = normal_api.c.put("/api/devices/SM-03", json={"zone_id": z["id"]})
    assert r.status_code == 200
    normal_api.advance(2)
    zone = next(x for x in normal_api.get("/api/state")["zones"] if x["id"] == z["id"])
    assert zone["metrics"]["moisture"] is not None
    r = normal_api.c.delete(f"/api/zones/{z['id']}")
    assert r.status_code == 200 and "SM-03" in r.json()["unassigned_devices"]
    bad = normal_api.c.post("/api/zones", json={"name": "Out", "crop_id": "lettuce",
                                                "polygon": [[0, 0], [5000, 0], [0, 10]]})
    assert bad.status_code == 400


# ---------------------------------------------------------------------- hardware integration layer
def test_message_validation_and_dedup(api: Api):
    ok = api.post("/api/ingest/validate", {"device_id": "SM-01", "device_type": "soil_moisture_sensor",
                                           "ts": api.s.now, "readings": {"soil_moisture": 140, "junk": 1}})
    assert ok["normalized"]["quality"]["soil_moisture"] == "out_of_range"
    assert "junk" not in ok["normalized"]["readings"]
    api.post("/api/ingest/validate", {"device_id": "NOPE", "device_type": "valve", "ts": 0}, expect=422)
    api.post("/api/ingest/validate", {"device_id": "SM-01", "device_type": "valve", "ts": 0}, expect=422)
    api.post("/api/ingest", {}, expect=409)  # simulation mode: real ingest disabled, says why
    integ = api.get("/api/integrations")
    assert all(a["status"] == "not_configured" for a in integ["adapters"])
    # duplicate deliveries are ignored
    from app.providers.messages import DeviceMessage
    m = DeviceMessage(device_id="SM-01", device_type="soil_moisture_sensor", ts=api.s.now, seq=999999,
                      readings={"soil_moisture": 40})
    assert api.s.ingest(m) is True
    assert api.s.ingest(m.model_copy()) is False


def test_closing_valves_does_not_raise_unexpected_flow(normal_api: Api):
    """Residual flow reported in the step a valve closes is not a leak."""
    normal_api.post("/api/control/zones/Z-NF/start", {"confirm": True, "duration_min": 3})
    for _ in range(8):
        normal_api.advance(1)
        assert "unexpected_flow" not in normal_api.rules()
    normal_api.post("/api/control/zones/Z-SF/start", {"confirm": True, "duration_min": 30})
    normal_api.advance(2)
    normal_api.post("/api/control/zones/Z-SF/stop", {"confirm": True})
    for _ in range(6):
        normal_api.advance(1)
        assert "unexpected_flow" not in normal_api.rules()


def test_intermittent_link_raises_one_alert_not_repeated_disconnects(normal_api: Api):
    start = normal_api.s.now
    normal_api.post("/api/admin/faults", {"fault": "intermittent", "device_id": "SM-05"})
    assert "intermittent_comm" in normal_api.rules()  # shows straight away, not after 20 minutes
    normal_api.advance(12 * 60)
    raised = [a for a in normal_api.get("/api/alerts?limit=500")
              if "SM-05" in a["device_ids"] and a["created_at"] >= start]
    rules = [a["rule"] for a in raised]
    assert "intermittent_comm" in rules
    assert rules.count("device_offline") <= 1, rules


def test_editing_zone_and_schedule_keeps_them_usable(normal_api: Api):
    """Edits must keep nested settings as proper models so monitoring, reset and snapshots keep working."""
    zone = next(z for z in normal_api.get("/api/state")["zones"] if z["id"] == "Z-OR")
    body = {k: zone[k] for k in ("name", "crop_id", "environment", "soil_type", "daily_water_target_l",
                                 "pressure_min_bar", "pressure_max_bar", "notes")}
    body["thresholds"] = {"moisture_low": 33}
    r = normal_api.c.put("/api/zones/Z-OR", json=body)
    assert r.status_code == 200, r.text
    sched = next(s for s in normal_api.get("/api/state")["schedules"] if s["zone_id"] == "Z-OR")
    upd = {k: sched[k] for k in ("name", "zone_id", "valve_ids", "start_time", "duration_min", "repeat",
                                 "enabled", "skip_if_rain", "rain_skip_mm")}
    upd["duration_min"] = 33
    r = normal_api.c.put(f"/api/schedules/{sched['id']}", json=upd)
    assert r.status_code == 200, r.text
    normal_api.advance(5)
    normal_api.post("/api/admin/sim", {"action": "reset"})
    st = normal_api.get("/api/state")
    z = next(z for z in st["zones"] if z["id"] == "Z-OR")
    assert z["thresholds_effective"]["moisture_low"] == 33
    s2 = next(s for s in st["schedules"] if s["id"] == sched["id"])
    assert s2["duration_min"] == 33 and s2["repeat_text"]


def test_recording_maintenance_closes_the_reminder(normal_api: Api):
    def fm03_reminder():
        return [a for a in normal_api.open_alerts() if a["rule"] == "maintenance_due" and "FM-03" in a["device_ids"]]

    normal_api.s.set_last_maintenance("FM-03", normal_api.s.now - 176 * 86400)
    normal_api.advance(2)
    assert fm03_reminder()
    normal_api.post("/api/devices/FM-03/maintenance", {"kind": "Meter recalibrated"})
    assert not fm03_reminder()
    normal_api.advance(10)
    assert not fm03_reminder()
