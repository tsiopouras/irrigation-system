"""Farm setup, map placement, real devices (device API + queued commands) and demo restore."""

from __future__ import annotations

import math

import pytest

from app import farmsetup

from .conftest import Api, make_client

LAT0, LNG0 = 38.10, 23.70
M_LAT = 110_574.0
M_LNG = 111_320.0 * math.cos(math.radians(LAT0))


def pt(x: float, y: float) -> dict[str, float]:
    """Metres east/north of (LAT0, LNG0) as lat/lng."""
    return {"lat": LAT0 + y / M_LAT, "lng": LNG0 + x / M_LNG}


def rect(x0, y0, x1, y1):
    return [pt(x0, y0), pt(x1, y0), pt(x1, y1), pt(x0, y1)]


def dev(dtype, x, y, **kw):
    return {"type": dtype, **pt(x, y), **kw}


SETUP = {
    "name": "Kalyvia Olive Farm",
    "timezone": "Europe/Athens",
    "boundary": rect(0, 0, 400, 300),
    "zones": [
        {"name": "Olive grove", "crop_id": "olives", "polygon": rect(20, 20, 190, 280)},
        {"name": "Tomato plot", "crop_id": "tomatoes", "polygon": rect(210, 20, 380, 140)},
    ],
    "devices": [
        dev("pump", 200, 200), dev("tank", 215, 210), dev("flow_meter", 205, 190),
        dev("pressure_sensor", 210, 190), dev("weather_station", 300, 250), dev("gateway", 220, 220),
        dev("valve", 100, 150), dev("valve", 150, 150), dev("soil_moisture_sensor", 100, 100),
        dev("temperature_sensor", 120, 100),
        dev("valve", 300, 80), dev("soil_moisture_sensor", 300, 60),
        dev("valve", 330, 80, source="external"), dev("soil_moisture_sensor", 340, 60, source="external"),
    ],
}


def setup_farm(api: Api, body=None) -> dict:
    res = api.post("/api/setup", body or SETUP)
    api.advance(5)
    return res


@pytest.fixture
def farm(tmp_path):
    with make_client(str(tmp_path / "farm.db"), backfill_days=0) as client:
        a = Api(client)
        crops = {c["id"] for c in a.get("/api/state")["crops"]}
        assert {"olives", "tomatoes"} <= crops
        setup_farm(a)
        yield a


def test_setup_replaces_demo_with_located_farm(farm: Api):
    st = farm.get("/api/state")
    assert st["farm"]["name"] == "Kalyvia Olive Farm" and st["farm"]["is_demo"] is False
    assert st["farm"]["geo_origin"]["lat"] < LAT0 and st["farm"]["geo_origin"]["lng"] < LNG0
    assert {z["name"] for z in st["zones"]} == {"Olive grove", "Tomato plot"}
    devs = {d["id"]: d for d in st["devices"]}
    assert len(devs) == len(SETUP["devices"])
    # ids and zones are assigned from the map
    assert devs["V-01"]["zone_id"] == "Z-01" and devs["V-03"]["zone_id"] == "Z-02"
    assert devs["P-01"]["zone_id"] is None
    assert all(d["position"]["lat"] is not None for d in devs.values())
    # local metres match the drawn layout (origin is the boundary corner less a margin)
    dx = devs["V-02"]["position"]["x"] - devs["V-01"]["position"]["x"]
    assert abs(dx - 50) < 0.5
    # simulated devices report, real ones wait for their first message
    assert devs["SM-01"]["runtime"]["connection"] == "online" and devs["SM-01"]["runtime"]["value"] is not None
    assert devs["V-04"]["source"] == "external" and devs["V-04"]["runtime"]["connection"] == "unknown"
    assert st["sim"]["speed"] == 1
    # no demo history or demo faults came along
    assert not farm.get("/api/reports")
    assert all("Demo" not in e["title"] for e in st["events"])


def test_setup_validation(tmp_path):
    with make_client(str(tmp_path / "v.db"), backfill_days=0) as client:
        a = Api(client)
        bad = dict(SETUP, zones=[{"name": "Outside", "crop_id": "olives", "polygon": rect(500, 500, 600, 600)}])
        assert "inside the farm" in a.post("/api/setup", bad, expect=400)["detail"]
        bad = dict(SETUP, timezone="Mars/Olympus")
        a.post("/api/setup", bad, expect=400)
        bad = dict(SETUP, boundary=rect(0, 0, 40000, 300))
        assert "20 km" in a.post("/api/setup", bad, expect=400)["detail"]
        viewer = {"X-User-Id": "u-viewer"}
        r = client.post("/api/setup", json=SETUP, headers=viewer)
        assert r.status_code == 403
        assert a.get("/api/state")["farm"]["is_demo"] is True  # nothing changed


def test_irrigation_and_alerts_work_on_a_user_farm(farm: Api):
    farm.post("/api/admin/sim", {"action": "reset"})
    farm.advance(10)
    r = farm.post("/api/control/zones/Z-01/start", {"duration_min": 15, "confirm": True})
    assert r["ok"], r
    farm.advance(5)
    z = next(z for z in farm.get("/api/state")["zones"] if z["id"] == "Z-01")
    assert z["metrics"]["flow"] > 100 and z["metrics"]["status"] == "irrigating"
    farm.advance(15)
    z = next(z for z in farm.get("/api/state")["zones"] if z["id"] == "Z-01")
    assert z["metrics"]["status"] == "idle" and z["metrics"]["litres_today"] > 1000


@pytest.mark.parametrize("test_id,rule", [
    ("soil_dry", "soil_moisture_low"), ("soil_critical", "soil_moisture_low"),
    ("valve_stuck_open", "valve_stuck_open"), ("leak", "suspected_leak"),
    ("pump_failure", "pump_not_responding"), ("gateway_offline", "gateway_offline"),
    ("tank_low", "tank_low"), ("sensor_disconnected", "device_offline"),
])
def test_alert_tests_pick_equipment_on_a_user_farm(farm: Api, test_id: str, rule: str):
    farm.post("/api/admin/sim", {"action": "reset"})
    farm.advance(10)
    farm.post(f"/api/admin/alert-tests/{test_id}")
    farm.advance(20)
    assert rule in farm.rules(), (test_id, farm.rules())


def test_alert_test_explains_missing_equipment(tmp_path):
    with make_client(str(tmp_path / "m.db"), backfill_days=0) as client:
        a = Api(client)
        body = dict(SETUP, devices=[dev("soil_moisture_sensor", 100, 100)])
        setup_farm(a, body)
        msg = a.post("/api/admin/alert-tests/valve_stuck_open", expect=400)["detail"]
        assert "valve" in msg and "map" in msg
        cat = a.get("/api/admin/catalog")
        assert "baseline" not in {s["id"] for s in cat["scenarios"]}


def test_real_device_messages_need_the_key(farm: Api):
    c = farm.c
    msg = {"device_id": "SM-03", "readings": {"soil_moisture": 41.5}, "battery": 88}
    assert c.post("/api/device-api/messages", json=msg).status_code == 401
    assert c.post("/api/device-api/messages", json=msg, headers={"X-Device-Key": "nope"}).status_code == 401
    key = farm.get("/api/integration")["device_key"]
    r = c.post("/api/device-api/messages", json=msg, headers={"X-Device-Key": key})
    assert r.status_code == 200 and r.json()["accepted"] == 1, r.text
    d = next(d for d in farm.get("/api/state")["devices"] if d["id"] == "SM-03")
    assert d["runtime"]["value"] == 41.5 and d["runtime"]["battery"] == 88
    assert d["runtime"]["connection"] == "online"
    # simulated and unknown devices are refused with a reason
    r = c.post("/api/device-api/messages", headers={"Authorization": f"Bearer {key}"},
               json={"messages": [{"device_id": "SM-01", "readings": {"soil_moisture": 30}},
                                  {"device_id": "XX-99", "readings": {}}]}).json()
    assert r["accepted"] == 0 and len(r["rejected"]) == 2
    assert "simulated" in r["rejected"][0]["error"] and "Unknown" in r["rejected"][1]["error"]
    # a real device that stops reporting goes offline
    farm.advance(40)
    d = next(d for d in farm.get("/api/state")["devices"] if d["id"] == "SM-03")
    assert d["runtime"]["connection"] == "offline"
    # rotating the key locks out the old one
    new = farm.post("/api/integration/rotate-key")["device_key"]
    assert new != key
    assert c.post("/api/device-api/messages", json=msg, headers={"X-Device-Key": key}).status_code == 401


def test_real_valve_gets_queued_commands_and_confirms(farm: Api):
    c = farm.c
    key = farm.get("/api/integration")["device_key"]
    h = {"X-Device-Key": key}
    c.post("/api/device-api/messages", headers=h, json={"device_id": "V-04", "readings": {"position": "closed", "flow": 0}})
    r = farm.post("/api/control/valves/V-04/open", {"confirm": True})
    assert r["ok"] and r["results"][0]["code"] == "QUEUED"
    farm.advance(1)
    assert "valve_stuck_closed" not in farm.rules()  # not judged while the device has not confirmed
    cmds = c.get("/api/device-api/commands", headers=h, params={"device_id": "V-04"}).json()["commands"]
    assert [x["action"] for x in cmds] == ["open"]
    ack = c.post(f"/api/device-api/commands/{cmds[0]['id']}/ack", headers=h, json={"ok": True, "position": "open"})
    assert ack.json()["status"] == "done"
    c.post("/api/device-api/messages", headers=h, json={"device_id": "V-04", "readings": {"position": "open", "flow": 118}})
    v = next(d for d in farm.get("/api/state")["devices"] if d["id"] == "V-04")
    assert v["runtime"]["readings"]["position"] == "open" and v["runtime"]["pending_command"] is None
    # telemetry responses carry new commands too
    farm.post("/api/control/valves/V-04/close", {"confirm": True})
    r = c.post("/api/device-api/messages", headers=h,
               json={"device_id": "V-04", "readings": {"position": "open", "flow": 117}}).json()
    assert [x["action"] for x in r["commands"]] == ["close"]
    # ... and a command that is never confirmed times out with an alert
    farm.advance(5)
    v = next(d for d in farm.get("/api/state")["devices"] if d["id"] == "V-04")
    assert v["runtime"]["command_failed"]["code"] == "TIMEOUT"
    c.post("/api/device-api/messages", headers=h, json={"device_id": "V-04", "readings": {"position": "open", "flow": 117}})
    farm.advance(1)
    assert {"valve_no_response", "valve_stuck_open"} & farm.rules()
    log = farm.get("/api/integration")["commands"]
    assert {x["status"] for x in log} >= {"done", "expired"}


def test_add_move_and_remove_devices_on_the_map(farm: Api):
    d = farm.post("/api/devices", {"type": "soil_moisture_sensor", **pt(260, 100)})
    assert d["id"] == "SM-04" and d["zone_id"] == "Z-02" and d["source"] == "simulated"
    real = farm.post("/api/devices", {"type": "valve", "source": "external", **pt(60, 60), "nominal_flow_lpm": 90})
    assert real["zone_id"] == "Z-01" and real["nominal_flow_lpm"] == 90 and real["comm"] == "Device API (HTTP)"
    farm.post("/api/devices", {"type": "valve", **pt(900, 900)}, expect=400)
    # drag into the other zone
    r = farm.c.put(f"/api/devices/{d['id']}", json={"position": {"x": 0, "y": 0, **pt(100, 200)}, "auto_zone": True})
    assert r.status_code == 200 and r.json()["zone_id"] == "Z-01"
    # switch a simulated device to real and back
    r = farm.c.put("/api/devices/SM-01", json={"source": "external"})
    assert r.json()["source"] == "external"
    farm.advance(2)
    sm1 = next(x for x in farm.get("/api/state")["devices"] if x["id"] == "SM-01")
    assert sm1["runtime"]["connection"] == "unknown"
    # remove
    assert farm.c.delete(f"/api/devices/{d['id']}").status_code == 200
    assert d["id"] not in {x["id"] for x in farm.get("/api/state")["devices"]}
    farm.advance(3)  # the simulator and monitoring keep running without it


def test_user_farm_survives_restart_and_demo_can_be_restored(tmp_path):
    path = str(tmp_path / "keep.db")
    with make_client(path, backfill_days=0) as client:
        a = Api(client)
        setup_farm(a)
        key = a.get("/api/integration")["device_key"]
    with make_client(path, backfill_days=0) as client:
        a = Api(client)
        st = a.get("/api/state")
        assert st["farm"]["name"] == "Kalyvia Olive Farm" and len(st["zones"]) == 2
        assert a.get("/api/integration")["device_key"] == key
        a.post("/api/setup/restore-demo")
        st = a.get("/api/state")
        assert st["farm"]["is_demo"] is True and len(st["zones"]) == 7
        assert a.get("/api/integration")["device_key"] == key


def test_geo_round_trip():
    origin = {"lat": 37.9, "lng": 23.6}
    x, y = farmsetup.to_local(37.91, 23.62, origin)
    lat, lng = farmsetup.to_geo(x, y, origin)
    assert abs(lat - 37.91) < 1e-6 and abs(lng - 23.62) < 1e-6
    assert 1700 < x < 1800 and 1100 < y < 1110


def test_password_sign_in(tmp_path, monkeypatch):
    from app import config

    monkeypatch.setattr(config, "PASSWORD", "olive-2026")
    with make_client(str(tmp_path / "pw.db"), backfill_days=0) as client:
        assert client.get("/api/health").status_code == 200
        sess = client.get("/api/session").json()
        assert sess["required"] is True and sess["signed_in"] is False and sess["mode"] == "password"
        r = client.get("/api/state")
        assert r.status_code == 401 and r.json()["code"] == "login_required"
        assert client.post("/api/login", json={"password": "wrong"}).status_code == 401
        assert client.post("/api/login", json={"password": "olive-2026"}).status_code == 200
        assert client.get("/api/session").json()["signed_in"] is True
        assert client.get("/api/state").status_code == 200
        # devices use the device key, not the password
        client.cookies.clear()
        key = client.app.state.service.db.get_kv("device_key") or __import__("app.farmsetup", fromlist=["x"]).device_key(
            client.app.state.service)
        r = client.get("/api/device-api/devices", headers={"X-Device-Key": key})
        assert r.status_code == 200
        assert client.get("/api/state").status_code == 401
        # a forged or expired cookie is refused
        client.cookies.set("irr_session", "v1.9999999999.deadbeef")
        assert client.get("/api/state").status_code == 401
        # repeated wrong passwords are slowed down
        for _ in range(10):
            client.post("/api/login", json={"password": "nope"})
        assert client.post("/api/login", json={"password": "olive-2026"}).status_code == 429


def test_real_devices_keep_the_clock_at_real_time(farm: Api):
    farm.post("/api/devices", {"type": "soil_moisture_sensor", "source": "external", **pt(100, 120)})
    r = farm.c.post("/api/admin/sim", json={"action": "speed", "speed": 60})
    assert r.status_code == 400 and "real time" in r.json()["detail"]


def test_every_alert_test_shows_its_alert_at_once_on_a_user_farm(tmp_path):
    """On a real-time (1x) farm nobody can wait 30 minutes: each test alert must show straight away."""
    from app.engine.scenarios import ALERT_TESTS

    expect = {
        "soil_dry": "soil_moisture_low", "soil_critical": "soil_moisture_low", "soil_wet": "soil_moisture_high",
        "sensor_disconnected": "device_offline", "multi_disconnected": "multiple_offline", "low_battery": "low_battery",
        "sensor_malfunction": "sensor_malfunction", "incorrect_reading": "abnormal_reading",
        "frozen_reading": "frozen_reading", "intermittent": "intermittent_comm", "valve_stuck_open": "valve_stuck_open",
        "valve_stuck_closed": "valve_stuck_closed", "valve_no_response": "valve_no_response",
        "unexpected_flow": "unexpected_flow", "no_flow": "no_flow", "leak": "suspected_leak",
        "pump_failure": "pump_not_responding", "pump_overheat": "pump_overheat", "pressure_low": "pressure_low",
        "pressure_high": "pressure_high", "tank_low": "tank_low", "high_consumption": "high_flow",
        "gateway_offline": "gateway_offline", "maintenance_due": "maintenance_due", "rain_detected": "rain_detected",
        "irrigation_completed": "irrigation_completed", "sensor_reconnected": "device_reconnected",
    }
    assert set(expect) == set(ALERT_TESTS)
    body = dict(SETUP, devices=[d for d in SETUP["devices"] if d.get("source") != "external"])
    with make_client(str(tmp_path / "now.db"), backfill_days=0) as client:
        a = Api(client)
        setup_farm(a, body)
        for tid, rule in expect.items():
            a.post("/api/admin/sim", {"action": "reset"})
            a.advance(3)
            a.post(f"/api/admin/alert-tests/{tid}")
            if tid == "irrigation_completed":
                a.advance(1.5)  # a one-minute run
            assert rule in a.rules(), (tid, a.rules())
            if tid != "irrigation_completed":
                assert "suspected_leak" not in a.rules() or tid == "leak", tid


def test_short_irrigation_at_real_time_raises_no_false_leak(farm: Api):
    """At 1x the outlet meter reports once a minute: its last reading must not count as a leak after valves close."""
    farm.post("/api/admin/sim", {"action": "reset"})
    farm.advance(3)
    farm.post("/api/control/zones/Z-01/start", {"duration_min": 1, "confirm": True})
    for _ in range(240):  # 4 minutes in one-second steps, like the live clock at 1x
        farm.s.step(1)
    assert "suspected_leak" not in farm.rules()


def test_device_api_messages_in_the_same_second_are_both_kept(farm: Api):
    key = farm.get("/api/integration")["device_key"]
    h = {"X-Device-Key": key}
    farm.c.post("/api/device-api/messages", headers=h, json={"device_id": "SM-03", "readings": {"soil_moisture": 30}})
    farm.c.post("/api/device-api/messages", headers=h, json={"device_id": "SM-03", "readings": {"soil_moisture": 31}})
    d = next(d for d in farm.get("/api/state")["devices"] if d["id"] == "SM-03")
    assert d["runtime"]["value"] == 31
