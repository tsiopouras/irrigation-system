"""MQTT and Modbus TCP connections for real devices (server version).

Both run in background threads and only talk to the farm through a queue (`inbox`): the farm's
main loop takes messages out every step (`FarmService.process_inbox`) and feeds them through the
same validation, monitoring and alerts as the HTTP device API. Commands for real valves are
handed to the bridges when they are queued.

MQTT topics (prefix configurable, default ``irrigation/<farm id>``)::

    <prefix>/devices/<device_id>/telemetry   device -> farm   {"readings": {...}, "battery": 80}
    <prefix>/devices/<device_id>/commands    farm -> device   {"id": "...", "action": "open"}
    <prefix>/devices/<device_id>/ack         device -> farm   {"id": "...", "ok": true, "position": "open"}
    <prefix>/libelium                        Meshlium/Waspmote frames or Meshlium rows

Modbus TCP: each connection polls holding/input registers on an interval and turns them into
readings (int16/uint16/int32/uint32/float32, word order, scale and offset); valves are switched
by writing a coil and their position is read back from a coil.
"""

from __future__ import annotations

import json
import queue
import secrets
import struct
import threading
import time
from typing import Any, Literal, Optional

from pydantic import BaseModel, Field

Inbox = "queue.Queue[tuple[str, dict[str, Any]]]"


# ---------------------------------------------------------------------- settings
class MqttSettings(BaseModel):
    enabled: bool = False
    host: str = ""
    port: int = Field(default=1883, ge=1, le=65535)
    tls: bool = False
    username: str = ""
    password: str = ""
    topic_prefix: str = ""  # empty: irrigation/<farm id>


class ModbusRegister(BaseModel):
    device_id: str
    metric: str  # soil_moisture, temperature, humidity, flow, pressure, level, running, ...
    address: int = Field(ge=0, le=65535)
    kind: Literal["holding", "input"] = "holding"
    data_type: Literal["int16", "uint16", "int32", "uint32", "float32"] = "uint16"
    word_order: Literal["big", "little"] = "big"
    scale: float = 1.0
    offset: float = 0.0


class ModbusValve(BaseModel):
    device_id: str
    coil: int = Field(ge=0, le=65535)  # written to open (1) / close (0)
    position_coil: Optional[int] = Field(default=None, ge=0, le=65535)  # read back; default: the same coil


class ModbusConnection(BaseModel):
    id: str = Field(default_factory=lambda: "mb-" + secrets.token_hex(3))
    name: str = "Modbus device"
    enabled: bool = True
    host: str
    port: int = Field(default=502, ge=1, le=65535)
    unit_id: int = Field(default=1, ge=0, le=255)
    interval_s: float = Field(default=30, ge=1, le=3600)
    registers: list[ModbusRegister] = Field(default_factory=list)
    valves: list[ModbusValve] = Field(default_factory=list)


# ---------------------------------------------------------------------- MQTT
class MqttBridge:
    kind = "mqtt"

    def __init__(self, cfg: MqttSettings, prefix: str, inbox: "queue.Queue"):
        self.cfg = cfg
        self.prefix = prefix.rstrip("/")
        self.inbox = inbox
        self.client: Any = None
        self.status: dict[str, Any] = {"connected": False, "error": "", "received": 0, "last_message": None,
                                       "prefix": self.prefix}

    def start(self) -> None:
        import paho.mqtt.client as mqtt

        c = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=f"irrigation-{secrets.token_hex(4)}")
        if self.cfg.username:
            c.username_pw_set(self.cfg.username, self.cfg.password or None)
        if self.cfg.tls:
            c.tls_set()
        c.reconnect_delay_set(1, 60)

        def on_connect(client, userdata, flags, reason, props=None):  # noqa: ANN001
            ok = not getattr(reason, "is_failure", False)
            self.status.update(connected=ok, error="" if ok else f"Connection refused: {reason}")
            if ok:
                client.subscribe([(f"{self.prefix}/devices/+/telemetry", 1), (f"{self.prefix}/devices/+/ack", 1),
                                  (f"{self.prefix}/libelium", 1)])

        def on_disconnect(client, userdata, flags, reason, props=None):  # noqa: ANN001
            self.status["connected"] = False
            if getattr(reason, "is_failure", False):
                self.status["error"] = f"Disconnected: {reason}"

        def on_message(client, userdata, msg):  # noqa: ANN001
            self.status["received"] += 1
            self.status["last_message"] = time.time()
            parts = msg.topic[len(self.prefix) + 1:].split("/")
            if parts[:1] == ["libelium"]:
                self.inbox.put(("libelium", {"body": msg.payload, "source": "MQTT"}))
            elif len(parts) == 3 and parts[0] == "devices":
                try:
                    payload = json.loads(msg.payload or b"{}")
                except ValueError:
                    payload = {"_invalid": msg.payload[:200].decode(errors="replace")}
                kind = "telemetry" if parts[2] == "telemetry" else "ack" if parts[2] == "ack" else None
                if kind:
                    self.inbox.put((kind, {"device_id": parts[1], "payload": payload, "source": "MQTT"}))

        c.on_connect, c.on_disconnect, c.on_message = on_connect, on_disconnect, on_message
        try:
            c.connect_async(self.cfg.host, self.cfg.port, keepalive=30)
            c.loop_start()
        except Exception as exc:  # noqa: BLE001
            self.status["error"] = f"Cannot connect: {exc}"
        self.client = c

    def stop(self) -> None:
        if self.client is not None:
            try:
                self.client.disconnect()
                self.client.loop_stop()
            except Exception:  # noqa: BLE001
                pass
            self.client = None

    def handles(self, device_id: str) -> bool:
        return True  # any real device may listen on its MQTT command topic

    def send_command(self, device_id: str, cmd: dict[str, Any]) -> bool:
        if self.client is None or not self.status.get("connected"):
            return False
        r = self.client.publish(f"{self.prefix}/devices/{device_id}/commands", json.dumps(cmd), qos=1)
        return r.rc == 0


# ---------------------------------------------------------------------- Modbus
def decode(regs: list[int], data_type: str, word_order: str) -> float:
    if data_type in ("int16", "uint16"):
        v = regs[0]
        return float(v - 0x10000 if data_type == "int16" and v >= 0x8000 else v)
    words = regs[:2] if word_order == "big" else regs[1::-1]
    raw = struct.pack(">HH", *words)
    fmt = {"int32": ">i", "uint32": ">I", "float32": ">f"}[data_type]
    return float(struct.unpack(fmt, raw)[0])


def encode(value: float, data_type: str, word_order: str) -> list[int]:
    """The registers a value occupies (used by tests and the Modbus simulator)."""
    if data_type in ("int16", "uint16"):
        return [int(value) & 0xFFFF]
    fmt = {"int32": ">i", "uint32": ">I", "float32": ">f"}[data_type]
    raw = struct.pack(fmt, int(value) if data_type != "float32" else float(value))
    words = list(struct.unpack(">HH", raw))
    return words if word_order == "big" else words[::-1]


class ModbusBridge:
    kind = "modbus"

    def __init__(self, conn: ModbusConnection, inbox: "queue.Queue"):
        self.conn = conn
        self.inbox = inbox
        self.commands: "queue.Queue[tuple[str, dict[str, Any]]]" = queue.Queue()
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self.status: dict[str, Any] = {"connected": False, "error": "", "polls": 0, "last_poll": None,
                                       "name": conn.name, "id": conn.id}

    def start(self) -> None:
        self._thread = threading.Thread(target=self._run, name=f"modbus-{self.conn.id}", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()

    def handles(self, device_id: str) -> bool:
        return any(v.device_id == device_id for v in self.conn.valves)

    def send_command(self, device_id: str, cmd: dict[str, Any]) -> bool:
        if not self.handles(device_id):
            return False
        self.commands.put((device_id, cmd))
        return True

    # -------------------------------------------------------------- thread
    def _client(self) -> Any:
        from pymodbus.client import ModbusTcpClient
        return ModbusTcpClient(self.conn.host, port=self.conn.port, timeout=5)

    def _unit(self) -> dict[str, int]:
        return {"device_id": self.conn.unit_id}

    def _run(self) -> None:
        client = self._client()
        next_poll = 0.0
        while not self._stop.is_set():
            try:
                if not client.connected:
                    client.connect()
                if not client.connected:
                    raise ConnectionError(f"Cannot reach {self.conn.host}:{self.conn.port}")
                self.status.update(connected=True)
                while True:  # commands first: valves should react at once
                    try:
                        device_id, cmd = self.commands.get_nowait()
                    except queue.Empty:
                        break
                    self._command(client, device_id, cmd)
                if time.time() >= next_poll:
                    self._poll(client)
                    next_poll = time.time() + self.conn.interval_s
                    self.status.update(error="", polls=self.status["polls"] + 1, last_poll=time.time())
            except Exception as exc:  # noqa: BLE001 - shown in the interface, retried
                self.status.update(connected=False, error=str(exc)[:200])
                try:
                    client.close()
                except Exception:  # noqa: BLE001
                    pass
                self._stop.wait(5)
                continue
            self._stop.wait(0.2)
        try:
            client.close()
        except Exception:  # noqa: BLE001
            pass

    def _poll(self, client: Any) -> None:
        readings: dict[str, dict[str, Any]] = {}
        for reg in self.conn.registers:
            count = 1 if reg.data_type in ("int16", "uint16") else 2
            fn = client.read_holding_registers if reg.kind == "holding" else client.read_input_registers
            r = self._read(fn, reg.address, count)
            value = decode(r.registers, reg.data_type, reg.word_order) * reg.scale + reg.offset
            if reg.metric == "running":
                readings.setdefault(reg.device_id, {})[reg.metric] = bool(value)
            else:
                readings.setdefault(reg.device_id, {})[reg.metric] = round(value, 4)
        for v in self.conn.valves:
            addr = v.position_coil if v.position_coil is not None else v.coil
            r = self._read(client.read_coils, addr, 1)
            readings.setdefault(v.device_id, {})["position"] = "open" if r.bits[0] else "closed"
        for device_id, values in readings.items():
            self.inbox.put(("telemetry", {"device_id": device_id, "payload": {"readings": values},
                                          "source": f"Modbus {self.conn.name}"}))

    def _read(self, fn: Any, address: int, count: int) -> Any:
        try:
            r = fn(address, count=count, **self._unit())
        except TypeError:
            r = fn(address, count=count, slave=self.conn.unit_id)
        if r.isError():
            raise RuntimeError(f"Read {address}: {r}")
        return r

    def _command(self, client: Any, device_id: str, cmd: dict[str, Any]) -> None:
        v = next(x for x in self.conn.valves if x.device_id == device_id)
        want = cmd["action"] == "open"
        try:
            try:
                w = client.write_coil(v.coil, want, **self._unit())
            except TypeError:
                w = client.write_coil(v.coil, want, slave=self.conn.unit_id)
            if w.isError():
                raise RuntimeError(str(w))
            addr = v.position_coil if v.position_coil is not None else v.coil
            pos = "open" if self._read(client.read_coils, addr, 1).bits[0] else "closed"
            ok = pos == ("open" if want else "closed")
            self.inbox.put(("ack", {"device_id": device_id, "source": f"Modbus {self.conn.name}",
                                    "payload": {"id": cmd["id"], "ok": ok, "position": pos,
                                                "message": "" if ok else f"Coil written but position reads {pos}"}}))
        except Exception as exc:  # noqa: BLE001
            self.inbox.put(("ack", {"device_id": device_id, "source": f"Modbus {self.conn.name}",
                                    "payload": {"id": cmd["id"], "ok": False, "message": f"Modbus write failed: {exc}"}}))
