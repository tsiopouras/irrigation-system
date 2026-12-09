"""Standardised device messages, commands, validation and de-duplication.

Every data source (the simulator today, MQTT / REST / Modbus / ESP32 devices later) must
produce `DeviceMessage` objects. The platform only ever reads device state through these
messages, so the UI and the monitoring rules never depend on where data comes from.
"""

from __future__ import annotations

import math
from collections import OrderedDict
from typing import Any, Literal, Optional

from pydantic import BaseModel, Field

ReadingValue = float | str | bool | None

# Physically plausible range per metric. Values outside are kept but marked "out_of_range"
# so the monitoring engine can raise a "sensor malfunction" alert instead of trusting them.
METRIC_RANGES: dict[str, tuple[float, float]] = {
    "soil_moisture": (0, 100),
    "temperature": (-30, 70),
    "humidity": (0, 100),
    "flow": (0, 3000),
    "pressure": (0, 12),
    "level": (0, 100),
    "volume": (0, 1_000_000),
    "wind_speed": (0, 200),
    "rain_rate": (0, 300),
    "rain_today": (0, 1000),
    "solar": (0, 1500),
    "connected_devices": (0, 10_000),
    "uptime": (0, 1e10),
    "signal": (-150, 0),
}

# Metrics each device type is allowed to report.
TYPE_METRICS: dict[str, set[str]] = {
    "soil_moisture_sensor": {"soil_moisture"},
    "temperature_sensor": {"temperature"},
    "humidity_sensor": {"humidity"},
    "flow_meter": {"flow"},
    "pressure_sensor": {"pressure"},
    "valve": {"position", "flow"},
    "pump": {"running", "pressure", "flow", "temperature"},
    "tank": {"level", "volume"},
    "weather_station": {"temperature", "humidity", "wind_speed", "rain_rate", "rain_today", "solar"},
    "gateway": {"connected_devices", "uptime", "signal"},
}

ENUM_METRICS: dict[str, set[str]] = {"position": {"open", "closed", "moving", "unknown"}}
BOOL_METRICS = {"running"}

# Device error codes and their plain-language meaning.
ERROR_CODES: dict[str, str] = {
    "E_SENSOR_FAULT": "The sensor reported an internal fault.",
    "E_LOW_BATTERY": "The device reported a low battery.",
    "E_MOTOR_FAULT": "The pump motor did not start.",
    "E_OVERTEMP": "The pump shut down to protect itself from overheating.",
    "E_DRY_RUN": "The pump stopped because the tank is nearly empty.",
    "E_POSITION_MISMATCH": "The valve position does not match the last command.",
}


class DeviceMessage(BaseModel):
    device_id: str
    device_type: str
    ts: float
    seq: Optional[int] = None
    readings: dict[str, ReadingValue] = Field(default_factory=dict)
    battery: Optional[float] = None
    signal: Optional[float] = None
    error_codes: list[str] = Field(default_factory=list)
    source: str = "simulation"
    # Filled in by `normalize_message`.
    quality: dict[str, Literal["ok", "out_of_range", "invalid"]] = Field(default_factory=dict)


class DeviceCommand(BaseModel):
    device_id: str
    action: Literal["open", "close", "start", "stop"]
    requested_by: str = "system"
    reason: str = ""
    params: dict[str, Any] = Field(default_factory=dict)


class CommandResult(BaseModel):
    ok: bool
    code: str = "OK"
    message: str = ""
    device_id: str = ""
    action: str = ""
    details: dict[str, Any] = Field(default_factory=dict)


class MessageValidationError(ValueError):
    pass


def normalize_message(
    raw: dict[str, Any] | DeviceMessage,
    known_devices: dict[str, str],
    now: float,
    max_future_s: float = 300,
) -> DeviceMessage:
    """Validate and normalise an incoming message.

    `known_devices` maps device id -> device type. Raises MessageValidationError for messages
    that cannot be trusted at all (unknown device, wrong type, bad timestamp). Individual
    readings that are implausible are kept but flagged in `quality`.
    """
    try:
        msg = raw if isinstance(raw, DeviceMessage) else DeviceMessage.model_validate(raw)
    except Exception as exc:  # pydantic error -> plain validation error
        raise MessageValidationError(f"Malformed message: {exc}") from exc

    expected_type = known_devices.get(msg.device_id)
    if expected_type is None:
        raise MessageValidationError(f"Unknown device '{msg.device_id}'")
    if msg.device_type != expected_type:
        raise MessageValidationError(
            f"Device '{msg.device_id}' is registered as {expected_type}, message says {msg.device_type}"
        )
    if not math.isfinite(msg.ts) or msg.ts > now + max_future_s:
        raise MessageValidationError("Timestamp is in the future or invalid")

    allowed = TYPE_METRICS.get(msg.device_type, set())
    readings: dict[str, ReadingValue] = {}
    quality: dict[str, Literal["ok", "out_of_range", "invalid"]] = {}
    for key, value in msg.readings.items():
        if key not in allowed:
            continue  # ignore unknown metrics instead of rejecting the whole message
        if value is None:
            readings[key] = None
            quality[key] = "invalid"
        elif key in ENUM_METRICS:
            sval = str(value).lower()
            readings[key] = sval if sval in ENUM_METRICS[key] else "unknown"
            quality[key] = "ok" if sval in ENUM_METRICS[key] else "invalid"
        elif key in BOOL_METRICS:
            readings[key] = bool(value)
            quality[key] = "ok"
        else:
            try:
                fval = float(value)  # type: ignore[arg-type]
            except (TypeError, ValueError):
                readings[key] = None
                quality[key] = "invalid"
                continue
            if not math.isfinite(fval):
                readings[key] = None
                quality[key] = "invalid"
                continue
            readings[key] = round(fval, 3)
            lo, hi = METRIC_RANGES.get(key, (-math.inf, math.inf))
            quality[key] = "ok" if lo <= fval <= hi else "out_of_range"

    battery = msg.battery
    if battery is not None:
        battery = max(0.0, min(100.0, float(battery))) if math.isfinite(battery) else None

    return msg.model_copy(
        update={
            "readings": readings,
            "quality": quality,
            "battery": battery,
            "error_codes": [c for c in msg.error_codes if isinstance(c, str)],
        }
    )


class Deduplicator:
    """Drops repeated deliveries (same device + sequence number, or same device + timestamp).

    Unreliable networks (LoRaWAN, MQTT QoS 1) can deliver the same message more than once.
    """

    def __init__(self, capacity: int = 5000):
        self.capacity = capacity
        self._seen: OrderedDict[tuple[str, Any], None] = OrderedDict()

    def is_duplicate(self, msg: DeviceMessage) -> bool:
        key = (msg.device_id, msg.seq if msg.seq is not None else round(msg.ts, 3))
        if key in self._seen:
            return True
        self._seen[key] = None
        if len(self._seen) > self.capacity:
            self._seen.popitem(last=False)
        return False

    def clear(self) -> None:
        self._seen.clear()
