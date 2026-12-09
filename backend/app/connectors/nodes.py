"""Registered Waspmotes, their sensor bindings and the ingest pipeline for Libelium data.

A *node* is one Waspmote (or Plug & Sense! unit), recognised by the Waspmote ID it puts in every
frame (Meshlium calls it ``id_wasp``). Each *binding* sends one sensor tag of that node to one real
device on the map, optionally converting the value (scale/offset, or a two-point calibration for
sensors such as Watermark probes that report a raw frequency). The battery tag (BAT) applies to
every device of the node.
"""

from __future__ import annotations

import hashlib
import time
import uuid
from collections import deque
from typing import TYPE_CHECKING, Any, Literal, Optional

from pydantic import BaseModel, Field

from . import libelium as lb

if TYPE_CHECKING:  # pragma: no cover
    from ..service import FarmService


class Calibration(BaseModel):
    """Two known points: the raw value read in two conditions and the value it means."""
    raw_a: float
    value_a: float
    raw_b: float
    value_b: float

    def apply(self, raw: float) -> float:
        if self.raw_b == self.raw_a:
            return self.value_a
        return self.value_a + (raw - self.raw_a) * (self.value_b - self.value_a) / (self.raw_b - self.raw_a)


class Binding(BaseModel):
    tag: str = Field(min_length=1, max_length=24)
    device_id: str
    metric: Optional[str] = None  # needed for weather stations (temperature, humidity, wind_speed, rain_rate, solar)
    index: int = Field(default=0, ge=0, le=3)  # which value of a multi-value field
    scale: float = 1.0
    offset: float = 0.0
    calibration: Optional[Calibration] = None
    clamp: Optional[tuple[float, float]] = None
    note: str = ""  # e.g. "example calibration": shown next to the binding until someone edits it

    def convert(self, raw: float) -> float:
        v = self.calibration.apply(raw) if self.calibration else raw * self.scale + self.offset
        if self.clamp:
            v = max(self.clamp[0], min(self.clamp[1], v))
        return round(v, 3)


class LibeliumNode(BaseModel):
    id: str
    waspmote_id: str = Field(min_length=1, max_length=40)
    name: str = Field(min_length=1, max_length=80)
    model: str = "Waspmote Plug & Sense! Smart Agriculture"
    connection: Literal["meshlium", "4g", "wifi", "lorawan", "other"] = "meshlium"
    bindings: list[Binding] = Field(default_factory=list)
    notes: str = ""


# ---------------------------------------------------------------------- templates
TEMPLATES: dict[str, dict[str, Any]] = {
    "smart_agriculture": {
        "title": "Plug & Sense! Smart Agriculture",
        "model": "Waspmote Plug & Sense! Smart Agriculture",
        "sensors": [  # (tag, device type, extra binding settings)
            # Watermark probes report a frequency (Hz) that falls as the soil dries. The two points
            # below are only an example: read your probe in wet and in dry soil and enter both.
            ("SOIL", "soil_moisture_sensor", {"calibration": {"raw_a": 6000.0, "value_a": 50.0,
                                                              "raw_b": 300.0, "value_b": 10.0},
                                              "clamp": (0.0, 100.0), "note": "example calibration"}),
            ("SOILT", "temperature_sensor", {"measurement": "soil_temperature"}),
            ("TCB", "temperature_sensor", {"measurement": "air_temperature"}),
            ("HUMB", "humidity_sensor", {}),
        ],
    },
    "weather": {
        "title": "Plug & Sense! Smart Agriculture with weather station",
        "model": "Waspmote Plug & Sense! Smart Agriculture + Weather Station WS-3000",
        "sensors": [
            ("TCB", "weather_station", {"metric": "temperature"}),
            ("HUMB", "weather_station", {"metric": "humidity"}),
            ("ANE", "weather_station", {"metric": "wind_speed"}),
            ("PLV", "weather_station", {"metric": "rain_rate", "scale": 60.0}),  # mm/min -> mm/h
            ("PAR", "weather_station", {"metric": "solar", "scale": 0.5}),  # µmol·m⁻²·s⁻¹ -> ~W/m²
        ],
    },
    "water": {
        "title": "Waspmote with water flow meter",
        "model": "Waspmote + water flow sensor",
        "sensors": [("WF", "flow_meter", {})],
    },
}
EXAMPLE_VALUES = {"SOIL": 2400.0, "SOILT": 18.5, "TCB": 24.0, "HUMB": 58.0, "ANE": 9.5, "PLV": 0.0, "PAR": 900.0,
                  "WF": 0.0, "BAT": 86}


# ---------------------------------------------------------------------- persistence
def load_nodes(s: "FarmService") -> dict[str, LibeliumNode]:
    return {n.id: n for n in s.db.load_entities("libelium_node", LibeliumNode)}


def save_node(s: "FarmService", node: LibeliumNode) -> None:
    s.db.put_entity("libelium_node", node)
    s.db.commit()


def delete_node(s: "FarmService", node_id: str) -> None:
    s.db.delete_entity("libelium_node", node_id)
    s.db.commit()


def settings(s: "FarmService") -> dict[str, Any]:
    return s.db.get_kv("libelium_settings", {"open_meshlium_endpoint": False})


# ---------------------------------------------------------------------- frame log
_LOG: dict[int, deque[dict[str, Any]]] = {}
_SEEN: dict[int, dict[str, float]] = {}


def frame_log(s: "FarmService") -> deque[dict[str, Any]]:
    return _LOG.setdefault(id(s.db), deque(maxlen=60))


def _duplicate(s: "FarmService", frame: lb.Frame) -> bool:
    """LoRaWAN and Meshlium can deliver the same frame twice: drop exact repeats for 10 minutes."""
    seen = _SEEN.setdefault(id(s.db), {})
    key = hashlib.sha1(f"{frame.waspmote_id}|{frame.sequence}|{frame.fields}".encode()).hexdigest()
    now = time.time()
    for k in [k for k, t in seen.items() if now - t > 600]:
        del seen[k]
    if frame.sequence is not None and key in seen:
        return True
    seen[key] = now
    return False


# ---------------------------------------------------------------------- ingest
def ingest_frames(s: "FarmService", frames: list[lb.Frame], source: str) -> dict[str, Any]:
    nodes = load_nodes(s)
    by_wid = {n.waspmote_id: n for n in nodes.values()}
    results = []
    accepted_devices = 0
    for f in frames:
        entry: dict[str, Any] = {"id": uuid.uuid4().hex[:10], "ts": s.now, "source": source, "encoding": f.encoding,
                                 "waspmote_id": f.waspmote_id, "sequence": f.sequence, "raw": f.raw[:400],
                                 "fields": [{"tag": t, "value": v} for t, v in f.fields], "updated": [],
                                 "problems": [], "node_id": None, "status": "ok"}
        node = by_wid.get(f.waspmote_id)
        if node is None:
            entry["status"] = "unknown_node"
            entry["problems"].append(f"No Waspmote with ID '{f.waspmote_id}' is registered. Add it to map its sensors.")
        elif _duplicate(s, f):
            entry["status"] = "duplicate"
            entry["node_id"] = node.id
            entry["problems"].append("Same frame received again (repeated delivery); ignored.")
        else:
            entry["node_id"] = node.id
            values = f.values()
            battery = values.get("BAT")
            battery = float(battery) if isinstance(battery, (int, float)) else None
            per_device: dict[str, dict[str, Any]] = {}
            for b in node.bindings:
                if b.tag not in values:
                    continue
                d = s.devices.get(b.device_id)
                if d is None:
                    entry["problems"].append(f"{b.tag}: device {b.device_id} no longer exists")
                    continue
                if d.source != "external":
                    entry["problems"].append(f"{b.tag}: {d.id} is simulated; switch it to a real device to use this data")
                    continue
                raw = values[b.tag]
                if isinstance(raw, list):
                    raw = raw[b.index] if b.index < len(raw) else None
                if not isinstance(raw, (int, float)):
                    entry["problems"].append(f"{b.tag}: value '{raw}' is not a number")
                    continue
                metric = b.metric if d.type == "weather_station" else lb.DEVICE_METRIC.get(d.type)
                if not metric:
                    entry["problems"].append(f"{b.tag}: {d.id} ({d.type}) cannot take sensor readings")
                    continue
                per_device.setdefault(d.id, {})[metric] = b.convert(float(raw))
            if battery is not None:
                for b in node.bindings:
                    if b.device_id in per_device or (b.device_id in s.devices and s.devices[b.device_id].source == "external"):
                        per_device.setdefault(b.device_id, {})
            for did, readings in per_device.items():
                msg = {"device_id": did, "device_type": s.devices[did].type, "ts": s.now, "readings": readings,
                       "battery": battery, "seq": s.next_seq(), "source": f"libelium:{node.waspmote_id}"}
                try:
                    if s.ingest(msg, raise_errors=True):
                        accepted_devices += 1
                        entry["updated"].append({"device_id": did, "readings": readings})
                except ValueError as exc:
                    entry["problems"].append(f"{did}: {exc}")
            unmapped = [t for t in values if t not in {b.tag for b in node.bindings} and t != "BAT"]
            if unmapped:
                entry["unmapped"] = unmapped
            if not entry["updated"]:
                entry["status"] = "nothing_mapped" if not entry["problems"] else "rejected"
            elif entry["problems"]:
                entry["status"] = "partial"
        frame_log(s).appendleft(entry)
        results.append(entry)
    if accepted_devices:
        s.after_command()
    s.version += 1
    return {"frames": len(frames), "devices_updated": accepted_devices,
            "results": [{k: r[k] for k in ("waspmote_id", "status", "updated", "problems")} for r in results]}


def log_error(s: "FarmService", source: str, message: str, raw: str = "") -> None:
    frame_log(s).appendleft({"id": uuid.uuid4().hex[:10], "ts": s.now, "source": source, "status": "invalid",
                             "waspmote_id": None, "fields": [], "updated": [], "problems": [message],
                             "raw": raw[:400]})
    s.version += 1


# ---------------------------------------------------------------------- creating a node with its devices
def create_from_template(s: "FarmService", template: str, waspmote_id: str, name: str, connection: str,
                         x: float, y: float, user: str) -> LibeliumNode:
    from ..farmsetup import NewDevice, add_device

    t = TEMPLATES.get(template)
    if t is None:
        raise ValueError("Unknown template")
    if any(n.waspmote_id == waspmote_id for n in load_nodes(s).values()):
        raise ValueError(f"A Waspmote with ID '{waspmote_id}' is already registered")
    bindings: list[Binding] = []
    made: dict[str, str] = {}  # device type -> id (one weather station per node)
    for i, (tag, dtype, extra) in enumerate(t["sensors"]):
        if dtype == "weather_station" and dtype in made:
            did = made[dtype]
        else:
            dx, dy = (i % 3) * 3 - 3, (i // 3) * 3
            d = add_device(s, NewDevice(type=dtype, source="external", x=max(0, min(s.farm.width_m, x + dx)),
                                        y=max(0, min(s.farm.height_m, y + dy)), report_interval_s=900,
                                        measurement=extra.get("measurement")), user)
            d.comm = f"Libelium {dict(meshlium='Meshlium', lorawan='LoRaWAN', wifi='WiFi', other='').get(connection, connection.upper())}".strip()
            d.model = t["model"]
            d.name = f"{d.name.split(' — ')[0]} ({waspmote_id}) — {d.name.split(' — ')[-1]}"
            s.persist_config("device", d)
            did = made[dtype] = d.id
        binding = {k: v for k, v in extra.items() if k in ("metric", "scale", "offset", "calibration", "clamp", "note")}
        bindings.append(Binding(tag=tag, device_id=did, **binding))
    node = LibeliumNode(id="LN-" + uuid.uuid4().hex[:6].upper(), waspmote_id=waspmote_id, name=name,
                        model=t["model"], connection=connection, bindings=bindings)  # type: ignore[arg-type]
    save_node(s, node)
    s.log_event("config_changed", f"Waspmote added: {name}",
                f"{waspmote_id}: {len(bindings)} sensors mapped to {len(set(made.values()))} devices by {user}.")
    s.audit(user, "libelium.node.create", node.id, True, waspmote_id)
    s.reconfigure()
    return node


def example_fields(node: LibeliumNode, overrides: Optional[dict[str, Any]] = None) -> list[tuple[str, Any]]:
    tags = list(dict.fromkeys([b.tag for b in node.bindings] + ["BAT"]))
    vals = dict(EXAMPLE_VALUES)
    vals.update(overrides or {})
    return [(t, vals.get(t, 0.0)) for t in tags]
