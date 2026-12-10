"""MQTT broker and Modbus TCP connections for real devices, against a local broker and a fake Modbus server."""

from __future__ import annotations

import asyncio
import json
import socket
import struct
import threading
import time

import pytest

from app.connectors.bridges import decode, encode

from .conftest import Api
from .fake_modbus import FakeModbusServer
from .test_setup import farm  # noqa: F401 - fixture


def free_port() -> int:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def wait_for(cond, timeout=10.0, step=0.1):
    end = time.time() + timeout
    while time.time() < end:
        v = cond()
        if v:
            return v
        time.sleep(step)
    raise AssertionError("condition not met in time")


def device(farm: Api, did: str) -> dict:
    return next(d for d in farm.get("/api/state")["devices"] if d["id"] == did)


def put_settings(farm: Api, body: dict) -> dict:
    r = farm.c.put("/api/settings", json=body)
    assert r.status_code == 200, r.text
    return r.json()


# ---------------------------------------------------------------- register decoding
def test_register_round_trips():
    for dt in ("int16", "uint16", "int32", "uint32", "float32"):
        for order in ("big", "little"):
            v = -12 if dt.startswith("int") else 1234.5 if dt == "float32" else 70000 if dt == "uint32" else 512
            assert decode(encode(v, dt, order), dt, order) == pytest.approx(v)
    assert decode([0xFFFF], "int16", "big") == -1
    assert decode([0x4148, 0x0000], "float32", "big") == pytest.approx(12.5)
    assert decode([0x0000, 0x4148], "float32", "little") == pytest.approx(12.5)


# ---------------------------------------------------------------- Modbus TCP
@pytest.fixture
def plc():
    srv = FakeModbusServer()
    yield srv
    srv.close()


def modbus_conn(port: int, **kw) -> dict:
    return {"name": "Pump house PLC", "host": "127.0.0.1", "port": port, "unit_id": 1, "interval_s": 1,
            "registers": [{"device_id": "SM-03", "metric": "soil_moisture", "address": 100, "scale": 0.1}],
            "valves": [{"device_id": "V-04", "coil": 5}], **kw}


def test_modbus_polls_registers_and_switches_valves(farm: Api, plc: FakeModbusServer):
    plc.holding[100] = 315  # 31.5 %
    put_settings(farm, {"modbus": [modbus_conn(plc.port)]})
    st = wait_for(lambda: (x := farm.get("/api/connectors/status"))["modbus"] and x["modbus"][0]["polls"] and x)
    assert st["modbus"][0]["connected"] and st["modbus"][0]["error"] == ""
    farm.s.process_inbox()
    sm = device(farm, "SM-03")
    assert sm["runtime"]["value"] == pytest.approx(31.5) and sm["runtime"]["connection"] == "online"
    assert device(farm, "V-04")["runtime"]["readings"]["position"] == "closed"

    # opening the valve in the app writes the coil and the read-back confirms it
    r = farm.post("/api/control/valves/V-04/open", {"confirm": True})
    assert r["results"][0]["code"] == "QUEUED"
    wait_for(lambda: plc.coils.get(5))
    wait_for(lambda: farm.s.process_inbox() or device(farm, "V-04")["runtime"]["pending_command"] is None)
    assert device(farm, "V-04")["runtime"]["readings"]["position"] == "open"
    log = farm.get("/api/integration")["commands"]
    assert log[0]["status"] == "done"

    # a coil that does not follow is reported as a failed command
    plc.stuck_coils.add(5)
    farm.post("/api/control/valves/V-04/close", {"confirm": True})
    time.sleep(1.5)
    farm.s.process_inbox()
    v = device(farm, "V-04")
    assert v["runtime"]["command_failed"] and "position reads open" in v["runtime"]["command_failed"]["message"]

    # settings never leak; removing the connection stops polling
    assert farm.get("/api/settings")["settings"]["modbus"][0]["host"] == "127.0.0.1"
    put_settings(farm, {"modbus": []})
    assert farm.get("/api/connectors/status")["modbus"] == []


def test_modbus_unreachable_shows_an_error(farm: Api):
    put_settings(farm, {"modbus": [modbus_conn(free_port())]})
    st = wait_for(lambda: (x := farm.get("/api/connectors/status")["modbus"][0])["error"] and x)
    assert not st["connected"]
    put_settings(farm, {"modbus": []})


def test_modbus_only_for_real_devices(farm: Api, plc: FakeModbusServer):
    r = farm.c.put("/api/settings", json={"modbus": [modbus_conn(plc.port, registers=[
        {"device_id": "SM-01", "metric": "soil_moisture", "address": 1}])]})
    assert r.status_code == 400 and "SM-01" in r.text


# ---------------------------------------------------------------- MQTT
@pytest.fixture(scope="module")
def broker():
    from amqtt.broker import Broker

    port = free_port()
    loop = asyncio.new_event_loop()
    cfg = {"listeners": {"default": {"type": "tcp", "bind": f"127.0.0.1:{port}"}},
           "auth": {"allow-anonymous": True, "plugins": ["auth_anonymous"]}, "topic-check": {"enabled": False}}
    b = Broker(cfg, loop=loop)
    loop.run_until_complete(b.start())
    t = threading.Thread(target=loop.run_forever, daemon=True)
    t.start()
    yield port
    try:
        asyncio.run_coroutine_threadsafe(b.shutdown(), loop).result(10)
    except Exception:  # noqa: BLE001 - the test broker may hang on shutdown; it is a daemon thread
        pass
    loop.call_soon_threadsafe(loop.stop)


def mqtt_client(port: int, received: list):
    import paho.mqtt.client as mqtt

    c = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2)
    c.on_message = lambda cl, u, m: received.append((m.topic, json.loads(m.payload)))
    c.connect("127.0.0.1", port)
    c.loop_start()
    return c


def test_mqtt_telemetry_commands_and_acks(farm: Api, broker: int):
    put_settings(farm, {"mqtt": {"enabled": True, "host": "127.0.0.1", "port": broker, "username": "u",
                                 "password": "secret-pass"}})
    st = wait_for(lambda: (x := farm.get("/api/connectors/status"))["mqtt"]["connected"] and x)
    assert st["mqtt_prefix"] == "irrigation/main"
    # the password is masked when read back, and kept when the masked value is sent back
    shown = farm.get("/api/settings")["settings"]["mqtt"]
    assert shown["password"] != "secret-pass"
    put_settings(farm, {"mqtt": shown})
    assert farm.s.settings.mqtt.password == "secret-pass"
    wait_for(lambda: farm.get("/api/connectors/status")["mqtt"]["connected"])

    got: list = []
    dev = mqtt_client(broker, got)
    dev.subscribe("irrigation/main/devices/+/commands", qos=1)
    time.sleep(0.5)
    dev.publish("irrigation/main/devices/SM-03/telemetry", json.dumps({"readings": {"soil_moisture": 27.25},
                                                                       "battery": 71}), qos=1)
    dev.publish("irrigation/main/devices/V-04/telemetry", json.dumps({"readings": {"position": "closed"}}), qos=1)
    wait_for(lambda: farm.s.process_inbox() or device(farm, "SM-03")["runtime"]["value"] == 27.25)
    assert device(farm, "SM-03")["runtime"]["battery"] == 71

    farm.post("/api/control/valves/V-04/open", {"confirm": True})
    topic, cmd = wait_for(lambda: got and got[0])
    assert topic == "irrigation/main/devices/V-04/commands" and cmd["action"] == "open"
    dev.publish("irrigation/main/devices/V-04/ack", json.dumps({"id": cmd["id"], "ok": True, "position": "open"}), qos=1)
    wait_for(lambda: farm.s.process_inbox() or device(farm, "V-04")["runtime"]["pending_command"] is None)
    assert device(farm, "V-04")["runtime"]["readings"]["position"] == "open"

    # bad messages are logged, not applied; simulated devices are refused
    dev.publish("irrigation/main/devices/SM-01/telemetry", json.dumps({"readings": {"soil_moisture": 5}}), qos=1)
    dev.publish("irrigation/main/devices/SM-03/telemetry", b"not json", qos=1)
    time.sleep(1)
    farm.s.process_inbox()
    assert device(farm, "SM-01")["runtime"]["value"] != 5
    rejected = farm.get("/api/events", params={"type": "message_rejected", "limit": 20})
    rejected = rejected["events"] if isinstance(rejected, dict) else rejected
    assert len(rejected) >= 2, rejected

    dev.loop_stop()
    dev.disconnect()
    put_settings(farm, {"mqtt": {"enabled": False}})
    wait_for(lambda: farm.get("/api/connectors/status")["mqtt"] is None)
