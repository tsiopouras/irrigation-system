"""Domain models.

Persistent configuration (farm, zones, devices, crops, schedules, users, settings) is kept
separate from volatile simulated state (readings, valve positions, faults). Configuration
survives restarts and simulation resets; simulated state does not.

Positions use local schematic metres (x east, y north from the farm's south-west corner).
`lat`/`lng` are reserved for real GPS coordinates once equipment is surveyed. The demo farm
is fictional and deliberately has no real-world coordinates.
"""

from __future__ import annotations

from typing import Any, Literal, Optional

from pydantic import BaseModel, Field

from .connectors.bridges import ModbusConnection, MqttSettings

Severity = Literal["info", "warning", "critical"]
HealthStatus = Literal["ok", "warning", "critical", "offline", "unknown"]
DeviceType = Literal[
    "valve",
    "soil_moisture_sensor",
    "temperature_sensor",
    "humidity_sensor",
    "flow_meter",
    "pressure_sensor",
    "pump",
    "tank",
    "weather_station",
    "gateway",
]
Measurement = Literal[
    "soil_moisture", "soil_temperature", "air_temperature", "humidity", "flow", "pressure"
]
Role = Literal["admin", "manager", "technician", "viewer"]

SENSOR_TYPES = {
    "soil_moisture_sensor",
    "temperature_sensor",
    "humidity_sensor",
    "flow_meter",
    "pressure_sensor",
}


class Position(BaseModel):
    x: float
    y: float
    lat: Optional[float] = None
    lng: Optional[float] = None


class Farm(BaseModel):
    id: str
    name: str
    description: str = ""
    timezone: str = "UTC"
    width_m: float
    height_m: float
    boundary: list[list[float]]
    is_demo: bool = True
    # Real-world anchor of the local (0,0) point once surveyed. None for the fictional demo.
    geo_origin: Optional[dict[str, float]] = None


class CropProfile(BaseModel):
    id: str
    name: str
    moisture_critical_low: float = 20
    moisture_low: float = 30
    moisture_high: float = 65
    moisture_target: float = 45
    crop_coefficient: float = 1.0
    daily_water_target_l_per_ha: float = 4000
    notes: str = ""


class ThresholdOverrides(BaseModel):
    moisture_critical_low: Optional[float] = None
    moisture_low: Optional[float] = None
    moisture_high: Optional[float] = None
    moisture_target: Optional[float] = None


class TimeWindow(BaseModel):
    start: str = "05:00"  # local farm time, HH:MM
    end: str = "09:00"


class AutoIrrigation(BaseModel):
    """Automatic irrigation for one zone, driven by its soil moisture sensors."""
    enabled: bool = False
    start_below: Optional[float] = Field(default=None, ge=1, le=95)  # None: the zone's "low" threshold
    mode: Literal["to_target", "fixed"] = "to_target"
    duration_min: int = Field(default=20, ge=1, le=360)  # fixed mode; fallback while learning
    max_duration_min: int = Field(default=60, ge=1, le=360)
    windows: list[TimeWindow] = Field(default_factory=lambda: [TimeWindow(start="05:00", end="09:00"),
                                                               TimeWindow(start="19:00", end="22:00")])
    skip_rain_mm: Optional[float] = Field(default=5.0, ge=0, le=200)  # None: never skip for rain
    rain_probability: float = Field(default=60, ge=0, le=100)
    max_runs_per_day: int = Field(default=2, ge=1, le=24)
    min_interval_h: float = Field(default=4, ge=0, le=72)
    max_litres_per_day: Optional[float] = Field(default=None, ge=0)
    stop_at_target: bool = True
    respect_budget: bool = True  # stop watering automatically once a water budget is used up


class Zone(BaseModel):
    id: str
    name: str
    crop_id: str
    polygon: list[list[float]]
    area_ha: float
    soil_type: str = "Loam"
    environment: Literal["open_field", "greenhouse"] = "open_field"
    thresholds: ThresholdOverrides = Field(default_factory=ThresholdOverrides)
    daily_water_target_l: Optional[float] = None
    pressure_min_bar: float = 1.8
    pressure_max_bar: float = 4.2
    user_created: bool = False
    notes: str = ""
    auto: AutoIrrigation = Field(default_factory=AutoIrrigation)
    budget_m3_month: Optional[float] = Field(default=None, ge=0)
    budget_m3_season: Optional[float] = Field(default=None, ge=0)


class Device(BaseModel):
    id: str
    name: str
    type: DeviceType
    zone_id: Optional[str] = None
    position: Position
    install_location: str = ""
    battery_powered: bool = False
    measurement: Optional[Measurement] = None
    unit: Optional[str] = None
    normal_min: Optional[float] = None
    normal_max: Optional[float] = None
    comm: str = "LoRaWAN"
    model: str = ""
    firmware: str = ""
    installed_at: float = 0
    maintenance_interval_days: int = 180
    last_maintenance_at: Optional[float] = None
    nominal_flow_lpm: Optional[float] = None  # valves
    circuit: Optional[str] = None  # pump that feeds this device
    capacity_l: Optional[float] = None  # tanks
    critical_device: bool = False
    notes: str = ""
    # "simulated": the built-in simulator plays this device. "external": a real device that
    # reports through the device API and receives queued commands.
    source: Literal["simulated", "external"] = "simulated"
    report_interval_s: Optional[float] = None  # expected reporting interval (external devices)


class Pipe(BaseModel):
    id: str
    name: str
    kind: Literal["main", "submain", "greenhouse"]
    circuit: str
    path: list[list[float]]


class ScheduleRepeat(BaseModel):
    type: Literal["weekly", "interval", "once"] = "weekly"
    days: list[int] = Field(default_factory=list)  # 0 = Monday
    every_days: int = 1
    start_date: Optional[str] = None  # YYYY-MM-DD, anchor for interval / date for once


class Schedule(BaseModel):
    id: str
    name: str
    zone_id: str
    valve_ids: list[str] = Field(default_factory=list)  # empty = every valve in the zone
    start_time: str = "06:00"
    duration_min: int = 20
    repeat: ScheduleRepeat = Field(default_factory=ScheduleRepeat)
    enabled: bool = True
    # Only skips when the user explicitly enables it; never overrides schedules silently.
    skip_if_rain: bool = False
    rain_skip_mm: float = 5.0
    created_at: float = 0
    last_run_at: Optional[float] = None
    last_result: Optional[str] = None


class User(BaseModel):
    id: str
    name: str
    role: Role
    title: str = ""


class Alert(BaseModel):
    id: str
    key: str
    rule: str
    severity: Severity
    title: str
    description: str
    suggested_action: str
    target_type: Literal["zone", "device", "system"]
    target_id: Optional[str] = None
    zone_id: Optional[str] = None
    device_ids: list[str] = Field(default_factory=list)
    status: Literal["active", "acknowledged", "resolved"] = "active"
    created_at: float
    updated_at: float
    last_seen_at: float
    acknowledged_at: Optional[float] = None
    acknowledged_by: Optional[str] = None
    resolved_at: Optional[float] = None
    resolved_by: Optional[str] = None
    resolution_note: Optional[str] = None
    occurrences: int = 1
    technical: dict[str, Any] = Field(default_factory=dict)
    source: Literal["monitoring", "command", "event"] = "monitoring"


class Event(BaseModel):
    id: str
    ts: float
    type: str
    severity: Severity = "info"
    title: str
    message: str = ""
    zone_id: Optional[str] = None
    device_id: Optional[str] = None
    data: dict[str, Any] = Field(default_factory=dict)


class MaintenanceRecord(BaseModel):
    id: str
    device_id: str
    ts: float
    kind: str
    note: str = ""
    performed_by: str = ""


class ChannelConfig(BaseModel):
    enabled: bool = False
    min_severity: Severity = "warning"
    target: str = ""  # recipients: chat ids, email addresses, phone numbers or the webhook URL
    config: dict[str, str] = Field(default_factory=dict)  # server, tokens ... (secrets never leave the server)
    send_resolved: bool = True


class Settings(BaseModel):
    offline_after_min: int = 5
    weather_source: Literal["auto", "simulated"] = "auto"  # auto: real forecast for farms with a location
    # water and energy costs
    currency: str = "€"
    water_price_per_m3: float = 0.35
    pump_kwh_per_m3: float = 0.4  # electricity the pumps use per cubic metre delivered
    electricity_price_per_kwh: float = 0.20
    season_start: str = "03-01"  # MM-DD: the irrigation season used for season budgets
    public_url: str = ""  # the app's address, for links in messages (e.g. https://farm.example.com)
    weekly_report_enabled: bool = False
    weekly_report_day: int = Field(default=0, ge=0, le=6)  # 0 = Monday
    weekly_report_hour: int = Field(default=7, ge=0, le=23)
    weekly_report_to: str = ""  # empty: the email channel's recipients
    mqtt: MqttSettings = Field(default_factory=MqttSettings)
    modbus: list[ModbusConnection] = Field(default_factory=list)
    low_battery_warning: float = 20
    low_battery_critical: float = 8
    leak_threshold_lpm: float = 15
    consumption_alert_factor: float = 1.5
    alert_resolve_delay_min: int = 5
    maintenance_notice_days: int = 7
    notification_channels: dict[str, ChannelConfig] = Field(
        default_factory=lambda: {
            "in_app": ChannelConfig(enabled=True, min_severity="info"),
            "telegram": ChannelConfig(enabled=False, min_severity="warning"),
            "email": ChannelConfig(enabled=False, min_severity="critical"),
            "sms": ChannelConfig(enabled=False, min_severity="critical", send_resolved=False),
            "webhook": ChannelConfig(enabled=False, min_severity="warning"),
        }
    )
