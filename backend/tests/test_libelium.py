"""Libelium Waspmote connector: frame parsing (from the Data Frame Programming Guide) and the API."""

from __future__ import annotations

import base64
import json
import struct

import pytest

from app.connectors import libelium as lb

from .conftest import Api, make_client
from .test_setup import SETUP, setup_farm


# ---------------------------------------------------------------------- parser
def test_ascii_frame_from_the_guide():
    # Figure 2 of the guide: <=> 0x80 0x03 # 35690284 # NODE_001 # 214 # Temp:35 # GPS:31.200;42.100 # DATE:12-01-01 #
    raw = b"<=>\x80\x03#35690284#NODE_001#214#Temp:35#GPS:31.200;42.100#DATE:12-01-01#"
    (f,) = lb.parse_frames(raw)
    assert (f.waspmote_id, f.serial_id, f.sequence, f.frame_type) == ("NODE_001", "35690284", 214, 0x80)
    assert f.values() == {"Temp": 35, "GPS": [31.2, 42.1], "DATE": "12-01-01"}


def test_binary_float_from_the_guide():
    # Figure 5: SENSOR_TCA (id 12) 27 °C = 0x00 0x00 0xD8 0x41
    raw = b"<=>\x00\x02" + (0x74F94515).to_bytes(4, "big") + b"NODE_001#" + bytes([7]) + bytes([12, 0x00, 0x00, 0xD8, 0x41]) + bytes([52, 87])
    (f,) = lb.parse_frames(raw)
    assert f.encoding == "binary" and f.sequence == 7 and f.waspmote_id == "NODE_001"
    assert f.values() == {"TCA": 27.0, "BAT": 87}


def test_round_trips_and_envelopes():
    fields = [("SOIL", 2410.5), ("SOILT", 18.25), ("TCB", 24.5), ("HUMB", 58.0), ("BAT", 86)]
    a = lb.build_ascii("AGR_01", fields, 12)
    b = lb.build_binary("AGR_01", fields, 12)
    for data in (a, b, a + b, a.hex().upper().encode(), base64.b64encode(b)):
        frames, _ = lb.parse_request(data)
        assert frames[0].waspmote_id == "AGR_01"
        assert frames[0].values()["SOILT"] == pytest.approx(18.25)
    assert len(lb.parse_request(a + b)[0]) == 2
    ttn = {"end_device_ids": {"device_id": "agr-01"}, "uplink_message": {"frm_payload": base64.b64encode(b).decode()}}
    frames, fmt = lb.parse_request(json.dumps(ttn).encode(), "application/json")
    assert fmt == "The Things Stack uplink" and frames[0].values()["BAT"] == 86
    cs = {"deviceInfo": {"deviceName": "agr-01"}, "data": base64.b64encode(a).decode()}
    assert lb.parse_request(json.dumps(cs).encode())[1] == "ChirpStack uplink"
    rows = lb.meshlium_rows("AGR_01", fields, 12, "2026-12-09 10:00:00")
    frames, fmt = lb.parse_request(json.dumps(rows).encode(), "application/json")
    assert fmt == "Meshlium rows" and frames[0].values()["HUMB"] == 58
    assert lb.parse_request(json.dumps({"frame": a.hex()}).encode())[0][0].sequence == 12


def test_bad_frames_are_explained():
    with pytest.raises(lb.FrameError, match="Unknown binary sensor id 200"):
        lb.parse_frames(b"<=>\x00\x01" + bytes(4) + b"N#" + bytes([1, 200, 0, 0, 0, 0]))
    with pytest.raises(lb.FrameError, match="ended early"):
        lb.parse_frames(b"<=>\x80\x03#1#N#1#TC:20#")
    with pytest.raises(lb.FrameError, match="Not a Waspmote frame"):
        lb.parse_request(b"hello")
    with pytest.raises(lb.FrameError):
        lb.parse_request(b'{"foo": 1}', "application/json")


# ---------------------------------------------------------------------- API
@pytest.fixture
def farm(tmp_path):
    with make_client(str(tmp_path / "lib.db"), backfill_days=0) as client:
        a = Api(client)
        setup_farm(a)
        yield a


def add_node(a: Api, wid="AGR_01", template="smart_agriculture", zone="Z-01"):
    return a.post("/api/connectors/libelium/nodes", {"template": template, "waspmote_id": wid,
                                                     "name": "Grove probe", "zone_id": zone})


def test_node_from_template_creates_real_devices(farm: Api):
    node = add_node(farm)
    st = farm.get("/api/state")
    devs = {d["id"]: d for d in st["devices"]}
    bound = [devs[b["device_id"]] for b in node["bindings"]]
    assert [b["tag"] for b in node["bindings"]] == ["SOIL", "SOILT", "TCB", "HUMB"]
    assert all(d["source"] == "external" and d["zone_id"] == "Z-01" for d in bound)
    assert {d["type"] for d in bound} == {"soil_moisture_sensor", "temperature_sensor", "humidity_sensor"}
    assert node["bindings"][0]["note"] == "example calibration"
    farm.post("/api/connectors/libelium/nodes", {"template": "smart_agriculture", "waspmote_id": "AGR_01",
                                                 "name": "x"}, expect=400)


def test_frames_over_http_update_devices(farm: Api):
    node = add_node(farm)
    c = farm.c
    key = farm.get("/api/integration")["device_key"]
    frame = lb.build_ascii("AGR_01", [("SOIL", 3150.0), ("SOILT", 17.5), ("TCB", 26.25), ("HUMB", 61.0), ("BAT", 77)], 5)
    assert c.post("/api/connectors/libelium/data", content=frame).status_code == 401
    r = c.post(f"/api/connectors/libelium/data?key={key}", content=frame)
    assert r.status_code == 200, r.text
    assert r.json()["devices_updated"] == 4
    devs = {d["id"]: d for d in farm.get("/api/state")["devices"]}
    sm = devs[node["bindings"][0]["device_id"]]
    # example calibration 6000 Hz -> 50 %, 300 Hz -> 10 %: 3150 Hz -> 30 %
    assert sm["runtime"]["value"] == pytest.approx(30.0, abs=0.01)
    assert sm["runtime"]["battery"] == 77 and sm["runtime"]["connection"] == "online"
    assert devs[node["bindings"][2]["device_id"]]["runtime"]["value"] == 26.25
    # the same frame delivered twice is ignored; a new sequence number is not
    r = c.post(f"/api/connectors/libelium/data?key={key}", content=frame).json()
    assert r["results"][0]["status"] == "duplicate"
    frame2 = lb.build_ascii("AGR_01", [("SOILT", 17.0)], 6)
    assert c.post("/api/connectors/libelium/data", content=frame2, headers={"X-Device-Key": key}).json()["devices_updated"] == 1
    # an unknown Waspmote is logged so it can be added
    c.post(f"/api/connectors/libelium/data?key={key}", content=lb.build_ascii("NEW_9", [("TCB", 20)], 1))
    log = farm.get("/api/connectors/libelium")["log"]
    assert log[0]["status"] == "unknown_node" and log[0]["waspmote_id"] == "NEW_9"
    # garbage is refused with a reason and logged
    r = c.post(f"/api/connectors/libelium/data?key={key}", content=b"not a frame")
    assert r.status_code == 400 and "Waspmote frame" in r.json()["detail"]
    assert farm.get("/api/connectors/libelium")["log"][0]["status"] == "invalid"


def test_meshlium_compatible_address(farm: Api):
    add_node(farm)
    c = farm.c
    hexframe = lb.build_ascii("AGR_01", [("TCB", 22.5)], 9).hex().upper()
    assert c.get(f"/getpost_frame_parser.php?frame={hexframe}").status_code == 401
    farm.c.put("/api/connectors/libelium/settings", json={"open_meshlium_endpoint": True})
    r = c.get(f"/getpost_frame_parser.php?frame={hexframe}")
    assert r.status_code == 200 and r.json()["devices_updated"] == 1, r.text
    r = c.post("/getpost_frame_parser.php", content=f"frame={lb.build_ascii('AGR_01', [('TCB', 23)], 10).hex()}")
    assert r.json()["devices_updated"] == 1


@pytest.mark.parametrize("encoding", ["ascii", "binary", "hex", "meshlium", "lorawan"])
def test_virtual_waspmote_sends_every_format(farm: Api, encoding: str):
    node = add_node(farm)
    r = farm.post(f"/api/connectors/libelium/nodes/{node['id']}/test", {"encoding": encoding, "values": {"SOILT": 21.5}})
    assert r["devices_updated"] == 4, r
    assert r["sent"]
    devs = {d["id"]: d for d in farm.get("/api/state")["devices"]}
    assert devs[node["bindings"][1]["device_id"]]["runtime"]["value"] == 21.5


def test_weather_template_and_alerts_from_libelium_data(farm: Api):
    node = add_node(farm, "WS_01", "weather", None)
    ws = node["bindings"][0]["device_id"]
    assert {b["device_id"] for b in node["bindings"]} == {ws}
    r = farm.post(f"/api/connectors/libelium/nodes/{node['id']}/test", {"values": {"PLV": 0.2, "ANE": 30}})
    assert r["devices_updated"] == 1
    d = next(d for d in farm.get("/api/state")["devices"] if d["id"] == ws)
    assert d["runtime"]["readings"]["rain_rate"] == pytest.approx(12.0) and d["runtime"]["readings"]["wind_speed"] == 30
    # a dry soil reading from a Waspmote raises the normal alert
    soil = add_node(farm, "AGR_02", "smart_agriculture", "Z-01")
    farm.post(f"/api/connectors/libelium/nodes/{soil['id']}/test", {"values": {"SOIL": 300}})
    # Z-01 also has a simulated probe near target, so the platform flags the two disagreeing
    assert {"soil_moisture_low", "sensor_disagreement"} & farm.rules()


def test_editing_bindings(farm: Api):
    node = add_node(farm)
    sm = node["bindings"][0]["device_id"]
    node["bindings"][0]["calibration"] = {"raw_a": 5000, "value_a": 40, "raw_b": 1000, "value_b": 20}
    node["bindings"][0]["note"] = ""
    node["bindings"].append({"tag": "IN_TEMP", "device_id": "WS-01", "metric": "nonsense"})
    assert farm.c.put(f"/api/connectors/libelium/nodes/{node['id']}", json=node).status_code == 400
    node["bindings"][-1]["metric"] = "temperature"
    farm.c.put("/api/devices/WS-01", json={"source": "external"})
    r = farm.c.put(f"/api/connectors/libelium/nodes/{node['id']}", json=node)
    assert r.status_code == 200, r.text
    farm.post(f"/api/connectors/libelium/nodes/{node['id']}/test", {"values": {"SOIL": 3000, "IN_TEMP": 31}})
    devs = {d["id"]: d for d in farm.get("/api/state")["devices"]}
    assert devs[sm]["runtime"]["value"] == pytest.approx(30.0) and devs["WS-01"]["runtime"]["readings"]["temperature"] == 31
    assert farm.c.delete(f"/api/connectors/libelium/nodes/{node['id']}").status_code == 200
    assert sm in devs  # devices stay


def test_binary_floats_are_little_endian():
    assert struct.pack("<f", 27.0) == bytes([0x00, 0x00, 0xD8, 0x41])
