"""Libelium Waspmote connector: data frames in, device messages out.

Formats accepted (all end up in the same parser):

* **Waspmote data frames**, ASCII and binary, as defined in Libelium's *Waspmote Data Frame
  Programming Guide* (v4.1): ``<=>`` start delimiter, frame-type byte (bit 7 set = ASCII), number of
  fields, then header and sensor fields. ASCII example::

      <=>\\x80\\x03#35690284#NODE_001#214#TCB:23.50#HUMB:61.2#BAT:87#

  Frames can arrive raw, hex-encoded (``3C3D3E80…``, as the Waspmote 4G/WiFi libraries send them to
  a Meshlium) or base64-encoded (LoRaWAN payloads).
* **Meshlium rows** as Meshlium's cloud connectors forward them: one object per measurement with
  ``id_wasp``, ``id_secret``, ``sensor``, ``value`` and ``timestamp`` (or ``datetime``).
* **LoRaWAN network-server webhooks** carrying a frame as payload: The Things Stack v3
  (``uplink_message.frm_payload``) and ChirpStack v4 (``data``).

ASCII frames carry the sensor tag as text, so any tag works (the v12 tags below, the renamed tags
of v15/v30 boards, or your own). Binary frames carry a numeric sensor id whose meaning depends on
the library version; only the v12 table published in the guide is decoded here. A binary frame with
an id outside that table is rejected with a clear reason rather than guessed.
"""

from __future__ import annotations

import base64
import binascii
import json
import re
import struct
from dataclasses import dataclass, field
from typing import Any, Optional

START = b"<=>"

# Binary sensor table of the Data Frame Programming Guide v4.1 (Waspmote API v12):
# binary id -> (ASCII tag, number of fields, field type). Types: f=float32 LE, b=uint8,
# h=int16 LE, L=uint32 LE, s=length-prefixed string.
BINARY_V12: dict[int, tuple[str, int, str]] = {
    0: ("CO", 1, "f"), 1: ("CO2", 1, "f"), 2: ("O2", 1, "f"), 3: ("CH4", 1, "f"), 4: ("LPG", 1, "f"),
    5: ("NH3", 1, "f"), 6: ("AP1", 1, "f"), 7: ("AP2", 1, "f"), 8: ("SV", 1, "f"), 9: ("NO2", 1, "f"),
    10: ("O3", 1, "f"), 11: ("VOC", 1, "f"), 12: ("TCA", 1, "f"), 13: ("TFA", 1, "f"), 14: ("HUMA", 1, "f"),
    15: ("PA", 1, "f"), 16: ("PW", 1, "f"), 17: ("BEND", 1, "f"), 18: ("VBR", 1, "b"), 19: ("HALL", 1, "b"),
    20: ("LP", 1, "b"), 21: ("LL", 1, "b"), 22: ("LUM", 1, "f"), 23: ("PIR", 1, "b"), 24: ("ST", 1, "f"),
    25: ("MCP", 1, "b"), 26: ("CDG", 1, "b"), 27: ("CPG", 1, "f"), 28: ("LD", 1, "f"), 29: ("DUST", 1, "f"),
    30: ("US", 1, "f"), 31: ("MF", 3, "h"), 32: ("PS", 1, "b"),
    33: ("TCB", 1, "f"), 34: ("TFB", 1, "f"), 35: ("HUMB", 1, "f"), 36: ("SOILT", 1, "f"), 37: ("SOIL", 1, "f"),
    38: ("LW", 1, "b"), 39: ("PAR", 1, "f"), 40: ("UV", 1, "f"), 41: ("TD", 1, "f"), 42: ("SD", 1, "f"),
    43: ("FD", 1, "f"), 44: ("ANE", 1, "f"), 45: ("WV", 1, "b"), 46: ("PLV", 1, "f"), 47: ("RAD", 1, "f"),
    48: ("CU", 1, "f"), 49: ("WF", 1, "f"), 50: ("LC", 1, "f"), 51: ("DF", 1, "f"),
    52: ("BAT", 1, "b"), 53: ("GPS", 2, "f"), 54: ("RSSI", 1, "h"), 55: ("MAC", 1, "s"), 56: ("NA", 1, "s"),
    57: ("NID", 1, "s"), 58: ("DATE", 3, "b"), 61: ("RAM", 1, "h"), 62: ("IN_TEMP", 1, "f"), 63: ("ACC", 3, "h"),
    64: ("MILLIS", 1, "L"), 65: ("STR", 1, "s"), 66: ("MBT", 1, "s"), 67: ("MWIFI", 1, "s"), 68: ("UID", 1, "s"),
    69: ("RB", 1, "s"),
}
TAG_TO_BINARY = {tag: (bid, n, t) for bid, (tag, n, t) in BINARY_V12.items()}
_SIZE = {"f": 4, "b": 1, "h": 2, "L": 4}

# What common tags measure, for the interface (units as in the guide; v15/v30 names included where
# the meaning is clear from Libelium's examples).
TAG_INFO: dict[str, tuple[str, str]] = {
    "TCA": ("Air temperature", "°C"), "TCB": ("Air temperature (Sensirion)", "°C"), "TC": ("Air temperature", "°C"),
    "HUMA": ("Air humidity", "%RH"), "HUMB": ("Air humidity (Sensirion)", "%RH"), "HUM": ("Air humidity", "%RH"),
    "PA": ("Atmospheric pressure", "kPa"), "PRES": ("Atmospheric pressure", "Pa"),
    "SOILT": ("Soil temperature", "°C"), "SOILTC": ("Soil temperature (PT1000)", "°C"),
    "SOIL": ("Soil moisture, Watermark (frequency)", "Hz"),
    "LW": ("Leaf wetness", "%"), "PAR": ("Solar radiation", "µmol·m⁻²·s⁻¹"), "UV": ("Ultraviolet radiation", "µmol·m⁻²·s⁻¹"),
    "TD": ("Trunk diameter", "mm"), "SD": ("Stem diameter", "mm"), "FD": ("Fruit diameter", "mm"),
    "ANE": ("Wind speed (anemometer)", "km/h"), "WV": ("Wind direction (vane)", ""), "PLV": ("Rainfall (pluviometer)", "mm/min"),
    "WF": ("Water flow", "L/min"), "BAT": ("Battery", "%"), "IN_TEMP": ("Board temperature", "°C"),
    "RSSI": ("Signal strength", "dBm"),
}

# device type -> readings key; weather stations take the metric from the binding
DEVICE_METRIC = {"soil_moisture_sensor": "soil_moisture", "temperature_sensor": "temperature",
                 "humidity_sensor": "humidity", "flow_meter": "flow", "pressure_sensor": "pressure", "tank": "level"}
WEATHER_METRICS = ("temperature", "humidity", "wind_speed", "rain_rate", "solar")


class FrameError(ValueError):
    pass


@dataclass
class Frame:
    waspmote_id: str
    serial_id: str = ""
    sequence: Optional[int] = None
    frame_type: int = 0x80
    fields: list[tuple[str, Any]] = field(default_factory=list)  # (tag, value or list of values)
    encoding: str = "ascii"  # ascii | binary | meshlium
    ts: Optional[float] = None
    raw: str = ""  # printable copy for the log

    def values(self) -> dict[str, Any]:
        return {t: v for t, v in self.fields}


# ---------------------------------------------------------------------- decoding
def printable(data: bytes) -> str:
    return "".join(chr(b) if 32 <= b < 127 else f"\\x{b:02X}" for b in data)


def _num(text: str) -> Any:
    text = text.strip()
    try:
        return int(text) if re.fullmatch(r"-?\d+", text) else float(text)
    except ValueError:
        return text


def parse_ascii(data: bytes, start: int = 0) -> tuple[Frame, int]:
    """Parse one ASCII frame starting at data[start]; returns the frame and the index after it."""
    if data[start:start + 3] != START:
        raise FrameError("A frame must start with <=>")
    if len(data) < start + 6:
        raise FrameError("Frame too short")
    ftype, nfields = data[start + 3], data[start + 4]
    if not ftype & 0x80:
        raise FrameError("Not an ASCII frame")
    if data[start + 5:start + 6] != b"#":
        raise FrameError("Missing '#' after the frame header")
    pos = start + 6
    parts: list[str] = []
    # header: serial id, waspmote id, sequence; then nfields sensor fields, each ended by '#'
    for _ in range(3 + nfields):
        end = data.find(b"#", pos)
        if end < 0:
            raise FrameError(f"Frame ended early: expected {nfields} sensor fields")
        parts.append(data[pos:end].decode("latin-1"))
        pos = end + 1
    serial, wid, seq = parts[0], parts[1], parts[2]
    fields: list[tuple[str, Any]] = []
    for p in parts[3:]:
        if ":" not in p:
            raise FrameError(f"Sensor field '{p}' has no TAG:value")
        tag, val = p.split(":", 1)
        values = [_num(v) for v in val.split(";")]
        fields.append((tag.strip(), values[0] if len(values) == 1 else values))
    return Frame(waspmote_id=wid, serial_id=serial, sequence=int(seq) if seq.isdigit() else None,
                 frame_type=ftype, fields=fields, encoding="ascii", raw=printable(data[start:pos])), pos


def parse_binary(data: bytes, start: int = 0) -> tuple[Frame, int]:
    """Parse one binary frame (v12 layout: 4-byte serial id, big-endian; waspmote id ended by '#')."""
    if data[start:start + 3] != START:
        raise FrameError("A frame must start with <=>")
    ftype, nfields = data[start + 3], data[start + 4]
    if ftype & 0x80:
        raise FrameError("Not a binary frame")
    pos = start + 5
    if len(data) < pos + 6:
        raise FrameError("Frame too short")
    serial = str(int.from_bytes(data[pos:pos + 4], "big"))
    pos += 4
    end = data.find(b"#", pos, pos + 17)
    if end < 0:
        raise FrameError("Waspmote ID not ended by '#' within 16 bytes (only the v12 binary layout is supported)")
    wid = data[pos:end].decode("latin-1")
    pos = end + 1
    seq = data[pos]
    pos += 1
    fields: list[tuple[str, Any]] = []
    for _ in range(nfields):
        if pos >= len(data):
            raise FrameError(f"Frame ended early: expected {nfields} sensor fields")
        bid = data[pos]
        pos += 1
        if bid not in BINARY_V12:
            raise FrameError(f"Unknown binary sensor id {bid}. Only the Waspmote v12 table is decoded; "
                             "send ASCII frames (or Meshlium rows) from newer boards.")
        tag, n, typ = BINARY_V12[bid]
        if typ == "s":
            ln = data[pos]
            fields.append((tag, data[pos + 1:pos + 1 + ln].decode("latin-1")))
            pos += 1 + ln
            continue
        size = _SIZE[typ]
        fmt = "<" + {"f": "f", "b": "B", "h": "h", "L": "I"}[typ]
        vals = []
        for _ in range(n):
            if pos + size > len(data):
                raise FrameError(f"Frame ended inside field {tag}")
            v = struct.unpack(fmt, data[pos:pos + size])[0]
            vals.append(round(v, 4) if typ == "f" else v)
            pos += size
        fields.append((tag, vals[0] if n == 1 else vals))
    return Frame(waspmote_id=wid, serial_id=serial, sequence=seq, frame_type=ftype, fields=fields,
                 encoding="binary", raw=printable(data[start:pos])), pos


def parse_frames(data: bytes) -> list[Frame]:
    """All frames in a buffer (several frames may be concatenated)."""
    frames: list[Frame] = []
    pos = data.find(START)
    if pos < 0:
        raise FrameError("No Waspmote frame found (frames start with <=>)")
    while pos >= 0 and pos < len(data):
        if len(data) < pos + 5:
            break
        frame, pos = (parse_ascii if data[pos + 3] & 0x80 else parse_binary)(data, pos)
        frames.append(frame)
        pos = data.find(START, pos)
    return frames


def decode_text(text: str) -> bytes:
    """A frame given as text: raw, hex (3C3D3E…) or base64."""
    t = text.strip()
    if t.startswith("<=>"):
        return t.encode("latin-1")
    compact = re.sub(r"\s+", "", t)
    if re.fullmatch(r"(?:[0-9A-Fa-f]{2})+", compact) and compact[:6].upper() == "3C3D3E":
        return binascii.unhexlify(compact)
    try:
        data = base64.b64decode(compact, validate=True)
        if data.startswith(START):
            return data
    except (binascii.Error, ValueError):
        pass
    raise FrameError("Not a Waspmote frame: expected <=>…, hex starting 3C3D3E, or base64 of a frame")


# ---------------------------------------------------------------------- envelopes
def from_meshlium_rows(rows: list[dict[str, Any]]) -> list[Frame]:
    """Meshlium cloud-connector rows (one measurement each) grouped into frames per Waspmote."""
    by_node: dict[tuple[str, str], Frame] = {}
    for r in rows:
        low = {str(k).lower(): v for k, v in r.items()}
        wid = str(low.get("id_wasp") or low.get("waspmote_id") or "").strip()
        tag = str(low.get("sensor") or "").strip()
        if not wid or not tag:
            raise FrameError("Each Meshlium row needs id_wasp and sensor")
        frame_no = low.get("frame_number")
        key = (wid, str(frame_no))
        f = by_node.setdefault(key, Frame(waspmote_id=wid, serial_id=str(low.get("id_secret") or ""),
                                          sequence=int(frame_no) if str(frame_no).isdigit() else None,
                                          encoding="meshlium"))
        val = low.get("value")
        values = [_num(v) for v in str(val).split(";")] if isinstance(val, str) else [val]
        f.fields.append((tag, values[0] if len(values) == 1 else values))
        f.raw += f"{wid}:{tag}={val} "
    return list(by_node.values())


def extract(payload: Any, raw_body: bytes = b"") -> tuple[list[Frame], str]:
    """Every frame in a request, plus the name of the format that was recognised."""
    if raw_body.startswith(START):
        return parse_frames(raw_body), "raw frame"
    if isinstance(payload, list):
        if payload and all(isinstance(x, dict) and ("id_wasp" in {k.lower() for k in x}) for x in payload):
            return from_meshlium_rows(payload), "Meshlium rows"
        frames: list[Frame] = []
        for x in payload:
            frames += extract(x)[0]
        return frames, "list"
    if isinstance(payload, dict):
        low = {k.lower(): v for k, v in payload.items()}
        if "id_wasp" in low:
            return from_meshlium_rows([payload]), "Meshlium row"
        if isinstance(low.get("rows"), list):
            return from_meshlium_rows(low["rows"]), "Meshlium rows"
        up = payload.get("uplink_message")
        if isinstance(up, dict) and up.get("frm_payload"):  # The Things Stack v3
            frames = parse_frames(base64.b64decode(up["frm_payload"]))
            dev = (payload.get("end_device_ids") or {}).get("device_id")
            _fill_ids(frames, dev)
            return frames, "The Things Stack uplink"
        if isinstance(payload.get("data"), str) and isinstance(payload.get("deviceInfo"), dict):  # ChirpStack v4
            frames = parse_frames(base64.b64decode(payload["data"]))
            _fill_ids(frames, payload["deviceInfo"].get("deviceName"))
            return frames, "ChirpStack uplink"
        if "frame" in low or "frames" in low:
            items = low.get("frames") if isinstance(low.get("frames"), list) else [low.get("frame")]
            frames = []
            for it in items:
                frames += parse_frames(decode_text(str(it)))
            return frames, "frame"
        raise FrameError("Unrecognised JSON: expected a frame, Meshlium rows, or a LoRaWAN uplink")
    if isinstance(payload, str):
        frames = []
        for line in [ln for ln in payload.splitlines() if ln.strip()] or [payload]:
            frames += parse_frames(decode_text(line))
        return frames, "frame text"
    raise FrameError("Empty request")


def _fill_ids(frames: list[Frame], device: Optional[str]) -> None:
    for f in frames:
        if not f.waspmote_id and device:
            f.waspmote_id = device


def parse_request(body: bytes, content_type: str = "") -> tuple[list[Frame], str]:
    if body.startswith(START):
        return extract(None, body)
    text = body.decode("utf-8", errors="replace").strip()
    if not text:
        raise FrameError("Empty request")
    if "json" in content_type or text[:1] in "[{":
        try:
            return extract(json.loads(text))
        except json.JSONDecodeError as exc:
            raise FrameError(f"Invalid JSON: {exc.msg}") from exc
    return extract(text)


# ---------------------------------------------------------------------- encoding (virtual Waspmote)
def build_ascii(waspmote_id: str, fields: list[tuple[str, Any]], sequence: int = 0, serial: str = "35690284",
                frame_type: int = 0x80) -> bytes:
    out = START + bytes([frame_type, len(fields)]) + b"#"
    out += f"{serial}#{waspmote_id}#{sequence % 256}#".encode()
    for tag, val in fields:
        if isinstance(val, (list, tuple)):
            text = ";".join(_fmt(v) for v in val)
        else:
            text = _fmt(val)
        out += f"{tag}:{text}#".encode("latin-1")
    return out


def build_binary(waspmote_id: str, fields: list[tuple[str, Any]], sequence: int = 0, serial: int = 0x74F94515,
                 frame_type: int = 0x00) -> bytes:
    out = START + bytes([frame_type, len(fields)]) + serial.to_bytes(4, "big")
    out += waspmote_id.encode("latin-1") + b"#" + bytes([sequence % 256])
    for tag, val in fields:
        if tag not in TAG_TO_BINARY:
            raise FrameError(f"Tag {tag} has no binary id in the v12 table; use an ASCII frame")
        bid, n, typ = TAG_TO_BINARY[tag]
        out += bytes([bid])
        if typ == "s":
            s = str(val).encode("latin-1")
            out += bytes([len(s)]) + s
            continue
        vals = list(val) if isinstance(val, (list, tuple)) else [val]
        if len(vals) != n:
            raise FrameError(f"Tag {tag} needs {n} values")
        fmt = "<" + {"f": "f", "b": "B", "h": "h", "L": "I"}[typ]
        for v in vals:
            out += struct.pack(fmt, float(v) if typ == "f" else int(round(float(v))))
    return out


def meshlium_rows(waspmote_id: str, fields: list[tuple[str, Any]], sequence: int, timestamp: str) -> list[dict[str, Any]]:
    return [{"id_wasp": waspmote_id, "id_secret": "35690284", "frame_number": sequence % 256, "sensor": tag,
             "value": ";".join(_fmt(v) for v in val) if isinstance(val, (list, tuple)) else _fmt(val),
             "timestamp": timestamp} for tag, val in fields]


def _fmt(v: Any) -> str:
    if isinstance(v, float):
        return f"{v:.2f}".rstrip("0").rstrip(".") if abs(v) < 1e6 else f"{v:.0f}"
    return str(v)
