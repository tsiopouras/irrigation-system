"""Setting up a real farm: map coordinates, device defaults and replacing the demo farm.

A farm set up by a user is anchored to the real world: `Farm.geo_origin` holds the latitude
and longitude of the local (0, 0) point (the south-west corner of the farm's bounding box,
less a small margin). Everything inside the platform keeps using local metres (x east,
y north), so monitoring, the simulator and reports work unchanged; positions also keep their
lat/lng so the map can draw them on satellite imagery.
"""

from __future__ import annotations

import math
import secrets
from typing import TYPE_CHECKING, Any, Iterable, Literal, Optional

from pydantic import BaseModel, Field

from .models import Device, DeviceType, Farm, Position, Zone
from .seed import polygon_area_ha

if TYPE_CHECKING:  # pragma: no cover
    from .service import FarmService

M_PER_DEG_LAT = 110_574.0
M_PER_DEG_LNG_EQ = 111_320.0
MAX_SIDE_M = 20_000  # a farm up to 20 km across

PREFIX: dict[str, str] = {
    "valve": "V", "soil_moisture_sensor": "SM", "temperature_sensor": "TS", "humidity_sensor": "HS",
    "flow_meter": "FM", "pressure_sensor": "PS", "pump": "P", "tank": "T", "weather_station": "WS",
    "gateway": "GW",
}
LABEL: dict[str, str] = {
    "valve": "Valve", "soil_moisture_sensor": "Soil moisture", "temperature_sensor": "Temperature",
    "humidity_sensor": "Humidity", "flow_meter": "Flow meter", "pressure_sensor": "Pressure",
    "pump": "Pump", "tank": "Water tank", "weather_station": "Weather station", "gateway": "Gateway",
}


# ---------------------------------------------------------------------- geometry
def to_local(lat: float, lng: float, origin: dict[str, float]) -> tuple[float, float]:
    lat0, lng0 = origin["lat"], origin["lng"]
    x = (lng - lng0) * M_PER_DEG_LNG_EQ * math.cos(math.radians(lat0))
    y = (lat - lat0) * M_PER_DEG_LAT
    return round(x, 2), round(y, 2)


def to_geo(x: float, y: float, origin: dict[str, float]) -> tuple[float, float]:
    lat0, lng0 = origin["lat"], origin["lng"]
    lat = lat0 + y / M_PER_DEG_LAT
    lng = lng0 + x / (M_PER_DEG_LNG_EQ * math.cos(math.radians(lat0)))
    return round(lat, 7), round(lng, 7)


def point_in_polygon(x: float, y: float, poly: list[list[float]]) -> bool:
    inside = False
    n = len(poly)
    for i in range(n):
        x1, y1 = poly[i]
        x2, y2 = poly[(i + 1) % n]
        if (y1 > y) != (y2 > y) and x < (x2 - x1) * (y - y1) / ((y2 - y1) or 1e-12) + x1:
            inside = not inside
    return inside


def zone_at(x: float, y: float, zones: Iterable[Zone]) -> Optional[str]:
    hits = [z for z in zones if point_in_polygon(x, y, z.polygon)]
    hits.sort(key=lambda z: z.area_ha)  # the smallest zone wins where zones overlap
    return hits[0].id if hits else None


def centroid(poly: list[list[float]]) -> tuple[float, float]:
    return sum(p[0] for p in poly) / len(poly), sum(p[1] for p in poly) / len(poly)


# ---------------------------------------------------------------------- request bodies
class GeoPoint(BaseModel):
    lat: float = Field(ge=-85, le=85)
    lng: float = Field(ge=-180, le=180)


class SetupZone(BaseModel):
    name: str = Field(min_length=1, max_length=60)
    crop_id: str
    polygon: list[GeoPoint] = Field(min_length=3, max_length=200)
    environment: Literal["open_field", "greenhouse"] = "open_field"
    soil_type: str = "Loam"
    daily_water_target_l: Optional[float] = Field(default=None, ge=0)


class SetupDevice(BaseModel):
    type: DeviceType
    lat: float = Field(ge=-85, le=85)
    lng: float = Field(ge=-180, le=180)
    name: Optional[str] = Field(default=None, max_length=80)
    source: Literal["simulated", "external"] = "simulated"
    zone: Optional[int] = None  # index into `zones`; None = find the zone under the point
    nominal_flow_lpm: Optional[float] = Field(default=None, gt=0, le=5000)
    capacity_l: Optional[float] = Field(default=None, gt=0, le=50_000_000)
    report_interval_s: Optional[float] = Field(default=None, ge=10, le=86_400)
    measurement: Optional[Literal["soil_temperature", "air_temperature"]] = None


class SetupBody(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    timezone: str = "UTC"
    description: str = Field(default="", max_length=400)
    boundary: list[GeoPoint] = Field(min_length=3, max_length=400)
    zones: list[SetupZone] = Field(default_factory=list, max_length=60)
    devices: list[SetupDevice] = Field(default_factory=list, max_length=400)


class NewDevice(BaseModel):
    """A device added after setup (map palette)."""
    type: DeviceType
    name: Optional[str] = Field(default=None, max_length=80)
    source: Literal["simulated", "external"] = "simulated"
    lat: Optional[float] = Field(default=None, ge=-85, le=85)
    lng: Optional[float] = Field(default=None, ge=-180, le=180)
    x: Optional[float] = None
    y: Optional[float] = None
    zone_id: Optional[str] = None
    nominal_flow_lpm: Optional[float] = Field(default=None, gt=0, le=5000)
    capacity_l: Optional[float] = Field(default=None, gt=0, le=50_000_000)
    report_interval_s: Optional[float] = Field(default=None, ge=10, le=86_400)
    measurement: Optional[Literal["soil_temperature", "air_temperature"]] = None


# ---------------------------------------------------------------------- devices
def next_id(dtype: str, taken: Iterable[str]) -> str:
    taken = set(taken)
    prefix = PREFIX[dtype]
    n = 1
    while f"{prefix}-{n:02d}" in taken:
        n += 1
    return f"{prefix}-{n:02d}"


def make_device(dtype: str, did: str, x: float, y: float, *, now: float, zone: Optional[Zone] = None,
                name: Optional[str] = None, source: str = "simulated", lat: Optional[float] = None,
                lng: Optional[float] = None, nominal_flow_lpm: Optional[float] = None,
                capacity_l: Optional[float] = None, report_interval_s: Optional[float] = None,
                measurement: Optional[str] = None, crop_thresholds: Optional[dict[str, float]] = None) -> Device:
    """A device with sensible defaults for its type."""
    gh = zone is not None and zone.environment == "greenhouse"
    place = zone.name if zone else "Farm"
    num = did.split("-", 1)[1]
    base: dict[str, Any] = dict(
        id=did, type=dtype, zone_id=zone.id if zone else None,
        position=Position(x=round(x, 2), y=round(y, 2), lat=lat, lng=lng),
        name=name or f"{LABEL[dtype]} {num} — {place}", source=source,
        install_location=f"{place} (placed on the map)", installed_at=now, last_maintenance_at=now,
        comm="Device API (HTTP)" if source == "external" else "LoRaWAN", model="",
        firmware="", report_interval_s=report_interval_s if report_interval_s else (300 if source == "external" else None),
    )
    if dtype == "valve":
        base.update(nominal_flow_lpm=nominal_flow_lpm or (70.0 if gh else 120.0), battery_powered=not gh,
                    unit="L/min", maintenance_interval_days=365)
    elif dtype == "soil_moisture_sensor":
        t = crop_thresholds or {"moisture_low": 30, "moisture_high": 65}
        base.update(measurement="soil_moisture", unit="%", normal_min=t["moisture_low"],
                    normal_max=t["moisture_high"], battery_powered=True, maintenance_interval_days=180)
    elif dtype == "temperature_sensor":
        meas = measurement or ("air_temperature" if gh else "soil_temperature")
        lo, hi = (12, 34) if meas == "air_temperature" else (5, 32)
        base.update(measurement=meas, unit="°C", normal_min=lo, normal_max=hi, battery_powered=True,
                    maintenance_interval_days=180)
    elif dtype == "humidity_sensor":
        lo, hi = (45, 85) if gh else (30, 85)
        base.update(measurement="humidity", unit="%", normal_min=lo, normal_max=hi, battery_powered=True,
                    maintenance_interval_days=180)
    elif dtype == "flow_meter":
        base.update(measurement="flow", unit="L/min", normal_min=0, normal_max=1600, battery_powered=False,
                    comm=base["comm"] if source == "external" else "Modbus RTU via gateway",
                    maintenance_interval_days=180)
    elif dtype == "pressure_sensor":
        lo, hi = (zone.pressure_min_bar, zone.pressure_max_bar) if zone else (1.8, 4.2)
        base.update(measurement="pressure", unit="bar", normal_min=lo, normal_max=hi, battery_powered=False,
                    comm=base["comm"] if source == "external" else "Modbus RTU via gateway",
                    maintenance_interval_days=180)
    elif dtype == "pump":
        base.update(unit="bar", normal_min=2.0, normal_max=4.0, critical_device=True, battery_powered=False,
                    comm=base["comm"] if source == "external" else "Modbus RTU via gateway",
                    maintenance_interval_days=90)
    elif dtype == "tank":
        base.update(capacity_l=capacity_l or 50_000, unit="%", normal_min=20, normal_max=100,
                    critical_device=True, battery_powered=False, maintenance_interval_days=365)
    elif dtype == "weather_station":
        base.update(battery_powered=True, maintenance_interval_days=180)
    elif dtype == "gateway":
        base.update(critical_device=True, battery_powered=False,
                    comm=base["comm"] if source == "external" else "4G / Ethernet backhaul",
                    maintenance_interval_days=365)
    return Device(**base)


def assign_circuits(devices: list[Device]) -> None:
    """With two or more pumps, each valve/meter/pressure sensor joins the nearest pump's line.
    With one pump (or none) circuits stay empty and fall back to the main line."""
    pumps = [d for d in devices if d.type == "pump"]
    for d in devices:
        if d.type not in ("valve", "flow_meter", "pressure_sensor"):
            continue
        if len(pumps) < 2:
            d.circuit = None
            continue
        near = min(pumps, key=lambda p: (p.position.x - d.position.x) ** 2 + (p.position.y - d.position.y) ** 2)
        d.circuit = near.id


# ---------------------------------------------------------------------- building a farm
def build(body: SetupBody, crops: dict[str, Any], now: float) -> tuple[Farm, list[Zone], list[Device]]:
    lats = [p.lat for p in body.boundary]
    lngs = [p.lng for p in body.boundary]
    lat_mid = (min(lats) + max(lats)) / 2
    w = (max(lngs) - min(lngs)) * M_PER_DEG_LNG_EQ * math.cos(math.radians(lat_mid))
    h = (max(lats) - min(lats)) * M_PER_DEG_LAT
    if w < 5 or h < 5:
        raise ValueError("The farm boundary is too small. Draw it around the whole farm.")
    if w > MAX_SIDE_M or h > MAX_SIDE_M:
        raise ValueError("The farm boundary is larger than 20 km across. Draw a smaller area.")
    margin = max(15.0, 0.06 * max(w, h))
    origin = {"lat": min(lats) - margin / M_PER_DEG_LAT,
              "lng": min(lngs) - margin / (M_PER_DEG_LNG_EQ * math.cos(math.radians(lat_mid)))}
    origin["lat"] = round(origin["lat"], 7)
    origin["lng"] = round(origin["lng"], 7)
    boundary = [list(to_local(p.lat, p.lng, origin)) for p in body.boundary]
    width = round(w + 2 * margin, 1)
    height = round(h + 2 * margin, 1)

    def inside(x: float, y: float) -> bool:
        return -1 <= x <= width + 1 and -1 <= y <= height + 1

    farm = Farm(id="farm-" + secrets.token_hex(3), name=body.name.strip(), description=body.description.strip(),
                timezone=body.timezone, width_m=width, height_m=height, boundary=boundary,
                is_demo=False, geo_origin=origin)

    zones: list[Zone] = []
    used_ids: set[str] = set()
    for i, sz in enumerate(body.zones):
        if sz.crop_id not in crops:
            raise ValueError(f"Zone '{sz.name}': unknown crop")
        poly = [list(to_local(p.lat, p.lng, origin)) for p in sz.polygon]
        if not all(inside(x, y) for x, y in poly):
            raise ValueError(f"Zone '{sz.name}' must be inside the farm boundary")
        area = polygon_area_ha(poly)
        if area <= 0.0001:
            raise ValueError(f"Zone '{sz.name}' is too small")
        zid = f"Z-{i + 1:02d}"
        used_ids.add(zid)
        zones.append(Zone(id=zid, name=sz.name.strip(), crop_id=sz.crop_id, polygon=poly, area_ha=area,
                          environment=sz.environment, soil_type=sz.soil_type,
                          daily_water_target_l=sz.daily_water_target_l, user_created=True))

    devices: list[Device] = []
    for sd in body.devices:
        x, y = to_local(sd.lat, sd.lng, origin)
        if not inside(x, y):
            raise ValueError(f"A {LABEL[sd.type].lower()} is outside the farm boundary")
        if sd.zone is not None:
            if not 0 <= sd.zone < len(zones):
                raise ValueError("A device refers to a zone that does not exist")
            zone: Optional[Zone] = zones[sd.zone]
        else:
            zid = zone_at(x, y, zones)
            zone = next((z for z in zones if z.id == zid), None)
        thresholds = None
        if zone is not None and zone.crop_id in crops:
            c = crops[zone.crop_id]
            thresholds = {"moisture_low": c.moisture_low, "moisture_high": c.moisture_high}
        did = next_id(sd.type, [d.id for d in devices])
        devices.append(make_device(sd.type, did, x, y, now=now, zone=zone, name=(sd.name or "").strip() or None,
                                   source=sd.source, lat=round(sd.lat, 7), lng=round(sd.lng, 7),
                                   nominal_flow_lpm=sd.nominal_flow_lpm, capacity_l=sd.capacity_l,
                                   report_interval_s=sd.report_interval_s, measurement=sd.measurement,
                                   crop_thresholds=thresholds))
    assign_circuits(devices)
    return farm, zones, devices


def apply(s: "FarmService", farm: Farm, zones: list[Zone], devices: list[Device], user: str) -> None:
    """Replace the current farm (demo or not) with a new one. Users, crops, settings and the
    device key are kept; configuration, history and simulated state are replaced."""
    db = s.db
    db.wipe(keep_kv=("settings", "device_key"), keep_kinds=("user", "crop"))
    db.put_entity("farm", farm)
    for z in zones:
        db.put_entity("zone", z)
    for d in devices:
        db.put_entity("device", d)
    db.commit()
    s.reboot(backfill_days=0)
    s.speed = 1
    s.audit(user, "farm.setup", farm.id, True, f"{farm.name}: {len(zones)} zones, {len(devices)} devices")
    s.db.commit()


def restore_demo(s: "FarmService", user: str) -> None:
    s.db.wipe(keep_kv=("device_key",), keep_kinds=("user",))
    s.reboot()
    s.audit(user, "farm.restore_demo", s.farm.id, True, "Demo farm restored")
    s.db.commit()


def add_device(s: "FarmService", body: NewDevice, user: str) -> Device:
    origin = s.farm.geo_origin
    if body.lat is not None and body.lng is not None:
        if not origin:
            raise ValueError("This farm has no map location; place devices with x/y metres instead")
        x, y = to_local(body.lat, body.lng, origin)
        lat, lng = round(body.lat, 7), round(body.lng, 7)
    elif body.x is not None and body.y is not None:
        x, y = body.x, body.y
        lat, lng = to_geo(x, y, origin) if origin else (None, None)
    else:
        raise ValueError("Give the device's position (lat/lng or x/y)")
    if not (0 <= x <= s.farm.width_m and 0 <= y <= s.farm.height_m):
        raise ValueError("Place the device inside the farm map")
    if body.zone_id is not None and body.zone_id not in s.zones:
        raise ValueError("Unknown zone")
    zid = body.zone_id or zone_at(x, y, s.zones.values())
    zone = s.zones.get(zid) if zid else None
    thresholds = None
    if zone is not None:
        t = s.zone_thresholds(zone.id)
        thresholds = {"moisture_low": t["moisture_low"], "moisture_high": t["moisture_high"]}
    did = next_id(body.type, s.devices)
    d = make_device(body.type, did, x, y, now=s.now, zone=zone, name=(body.name or "").strip() or None,
                    source=body.source, lat=lat, lng=lng, nominal_flow_lpm=body.nominal_flow_lpm,
                    capacity_l=body.capacity_l, report_interval_s=body.report_interval_s,
                    measurement=body.measurement, crop_thresholds=thresholds)
    pumps = [p for p in s.devices.values() if p.type == "pump"] + ([d] if d.type == "pump" else [])
    if len(pumps) >= 2 and d.type in ("valve", "flow_meter", "pressure_sensor"):
        d.circuit = min(pumps, key=lambda p: (p.position.x - x) ** 2 + (p.position.y - y) ** 2).id
    s.devices[d.id] = d
    s.persist_config("device", d)
    s.reconfigure()
    s.log_event("config_changed", f"Device added: {d.name}",
                f"{'Real device' if d.source == 'external' else 'Simulated device'} added by {user}.",
                zone_id=d.zone_id, device_id=d.id)
    s.audit(user, "device.create", d.id, True, d.name)
    s.db.commit()
    return d


def delete_device(s: "FarmService", device_id: str, user: str) -> None:
    d = s.devices.get(device_id)
    if d is None:
        raise KeyError("Device not found")
    if d.type == "valve" and s.dev_rt[d.id].get("desired") == "open":
        raise ValueError("Close the valve before removing it")
    for sc in s.schedules.values():
        if device_id in sc.valve_ids:
            sc.valve_ids = [v for v in sc.valve_ids if v != device_id]
            s.db.put_entity("schedule", sc)
    for zrt in s.zone_rt.values():
        run = zrt.get("run")
        if run and device_id in run.get("valve_ids", []):
            run["valve_ids"] = [v for v in run["valve_ids"] if v != device_id]
    del s.devices[device_id]
    s.db.delete_entity("device", device_id)
    s.reconfigure()
    s.log_event("config_changed", f"Device removed: {d.name}", f"Removed by {user}.", zone_id=d.zone_id)
    s.audit(user, "device.delete", device_id, True, d.name)
    s.after_command()


# ---------------------------------------------------------------------- device API key
def device_key(s: "FarmService") -> str:
    key = s.db.get_kv("device_key")
    if not key:
        key = "dk_" + secrets.token_urlsafe(24)
        s.db.set_kv("device_key", key)
        s.db.commit()
    return key


def rotate_device_key(s: "FarmService", user: str) -> str:
    key = "dk_" + secrets.token_urlsafe(24)
    s.db.set_kv("device_key", key)
    s.audit(user, "integration.rotate_key", "device_key", True, "")
    s.log_event("config_changed", "Device key replaced",
                f"{user} created a new device key. Devices using the old key are refused until updated.")
    s.db.commit()
    return key


def external_message(s: "FarmService", raw: dict[str, Any]) -> dict[str, Any]:
    """Prepare a message from a real device for `FarmService.ingest`."""
    if not isinstance(raw, dict):
        raise ValueError("Each message must be a JSON object")
    did = raw.get("device_id")
    d = s.devices.get(did) if isinstance(did, str) else None
    if d is None:
        raise ValueError(f"Unknown device '{did}'. Register it on the map first.")
    if d.source != "external":
        raise ValueError(f"{d.id} is a simulated device. Switch it to 'real device' to accept its data.")
    msg = dict(raw)
    msg.setdefault("device_type", d.type)
    ts = msg.get("ts")
    if not isinstance(ts, (int, float)) or abs(float(ts) - s.now) > 600:
        msg["ts"] = s.now  # devices without a reliable clock: use the time the message arrived
    msg["source"] = "device-api"
    if msg.get("seq") is None:
        # without a sequence number, two messages in the same second would look like one repeated
        msg["seq"] = s.next_seq()
    return msg

