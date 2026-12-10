"""FarmService: orchestrates providers, engines, persistence and the simulation clock.

Data flow for every simulation step::

    DataProvider.step()  ->  DeviceMessage[]  ->  normalize + de-duplicate  ->  observed device state
                                                                                   |
    ScheduleRunner / IrrigationController (commands via DataProvider) <-----------+
                                                                                   v
    zone metrics -> monitoring rules -> AlertEngine -> notifications / events -> snapshot (WebSocket)

The service never reads the simulator's internal state for monitoring: it only uses what
devices reported, so the same code will work with `HardwareProvider`.
"""

from __future__ import annotations

import json
import math
import queue
import time
import uuid
from collections import deque
from datetime import datetime
from typing import Any, Optional
from zoneinfo import ZoneInfo

from . import config, seed
from .db import Database
from .layout import MAINS, first_id, main_circuit
from .engine import autoirrigation, monitoring, recommendations
from .engine.alerts import AlertEngine
from .engine.controller import IrrigationController
from .engine.reporting import ReportingService
from .engine.scheduler import ScheduleRunner, describe_repeat, next_run, runs_on, occurrence
from .models import (
    SENSOR_TYPES,
    CropProfile,
    Device,
    Event,
    Farm,
    MaintenanceRecord,
    Pipe,
    Schedule,
    Settings,
    User,
    Zone,
)
from .notifications import NotificationService
from .providers.messages import (
    CommandResult,
    Deduplicator,
    DeviceMessage,
    MessageValidationError,
    normalize_message,
)
from .providers.simulation import DEFAULT_REPORT_INTERVAL, REPORT_INTERVAL, SimulationProvider
from .providers.weather import OpenMeteoWeatherProvider

HOUR = 3600.0
DAY = 86400.0
COMMAND_TIMEOUT_S = 180.0  # a real device must confirm a queued command within this time
SPEEDS = [1, 10, 60, 300, 900, 3600]
JUMP_LIMITS = {"soil_moisture": 18.0, "temperature": 12.0, "humidity": 30.0, "pressure": 3.0}
SEVERITY_RANK = {"info": 0, "warning": 1, "critical": 2}


def public_settings(settings: Settings) -> dict[str, Any]:
    """Settings as sent to the browser: channel secrets are masked."""
    from .delivery import mask
    d = settings.model_dump()
    for ch in d.get("notification_channels", {}).values():
        ch["config"] = mask(ch.get("config") or {})
    if d.get("mqtt", {}).get("password"):
        d["mqtt"]["password"] = "••••••••"
    return d


class FarmService:
    def __init__(self, db: Database, backfill_days: Optional[int] = None,
                 real_now: Optional[float] = None):
        self.db = db
        self.default_backfill_days = config.BACKFILL_DAYS if backfill_days is None else backfill_days
        self.version = 0
        self.events_recent: deque[dict[str, Any]] = deque(maxlen=60)
        self.backfilling = False
        self._load_config(real_now or time.time())
        self.tz = ZoneInfo(self.farm.timezone)
        self.weather = OpenMeteoWeatherProvider(seed=7, timezone=self.farm.timezone)
        self.provider = SimulationProvider(self.weather, seed=42)
        self.provider.configure(list(self.zones.values()), list(self.devices.values()),
                                list(self.crops.values()))
        self.dedup = Deduplicator()
        self.notifier = NotificationService(db, self.settings, lambda: self.farm.name)
        self.alerts = AlertEngine(db, self.notifier, self.log_event)
        self.alerts.resolve_delay_s = self.settings.alert_resolve_delay_min * 60
        self.controller = IrrigationController(self)
        self.scheduler = ScheduleRunner(self)
        self.reporting = ReportingService(self)
        self.dev_rt: dict[str, dict[str, Any]] = {}
        self.zone_rt: dict[str, dict[str, Any]] = {}
        self.zone_metrics: dict[str, dict[str, Any]] = {}
        self.leak_estimate: dict[str, dict[str, Any]] = {}
        self.usage_hours: dict[int, dict[str, float]] = {}
        self.usage_buffer: dict[tuple[int, str], float] = {}
        self.rain_buffer = 0.0
        self.last_store = 0.0
        self.last_message_at: Optional[float] = None
        self.rate_epoch = 0.0
        self.last_dt = config.SIM_STEP_SECONDS
        self.speed = config.DEFAULT_SPEED
        self.running = True
        self.recs: list[dict[str, Any]] = []
        self.inbox: "queue.Queue[tuple[str, dict[str, Any]]]" = queue.Queue()
        self.bridges: list[Any] = []
        self._gain_cache: dict[str, tuple[float, float]] = {}
        self._sync_runtime()

        saved = db.get_kv("sim_state")
        if saved:
            self._restore(saved)
        else:
            self._first_run(real_now or time.time(),
                            self.default_backfill_days if self.farm.is_demo else 0)

    def reboot(self, backfill_days: Optional[int] = None) -> None:
        """Start again from the configuration now in the database (after a farm was replaced)."""
        running = bool(self.bridges)
        self.stop_bridges()
        default = self.default_backfill_days
        keep = {k: getattr(self, k) for k in ("farm_ref", "farm_list") if hasattr(self, k)}
        self.__init__(self.db, backfill_days=default if backfill_days is None else backfill_days,  # type: ignore[misc]
                      real_now=time.time())
        self.default_backfill_days = default
        for k, v in keep.items():
            setattr(self, k, v)
        if running:
            self.start_bridges()

    # ================================================================== MQTT / Modbus
    def start_bridges(self) -> None:
        """(Re)connect the MQTT broker and Modbus devices from the settings (server version only)."""
        from .connectors.bridges import ModbusBridge, MqttBridge
        self.stop_bridges()
        if config.BROWSER:
            return
        st = self.settings
        for conn in st.modbus:
            if conn.enabled and conn.host:
                self.bridges.append(ModbusBridge(conn, self.inbox))
        if st.mqtt.enabled and st.mqtt.host:
            prefix = st.mqtt.topic_prefix.strip() or f"irrigation/{getattr(self, 'farm_ref', 'main')}"
            self.bridges.append(MqttBridge(st.mqtt, prefix, self.inbox))
        for b in self.bridges:
            b.start()

    def stop_bridges(self) -> None:
        for b in self.bridges:
            b.stop()
        self.bridges = []

    def bridge_status(self) -> dict[str, Any]:
        return {"mqtt": next((b.status for b in self.bridges if b.kind == "mqtt"), None),
                "modbus": [b.status for b in self.bridges if b.kind == "modbus"], "browser": config.BROWSER}

    def process_inbox(self, limit: int = 2000) -> int:
        """Apply what the MQTT/Modbus threads received (on the farm's own thread)."""
        from .connectors import libelium as lb
        from .connectors import nodes as lbn
        from .farmsetup import external_message
        n = 0
        while n < limit:
            try:
                kind, item = self.inbox.get_nowait()
            except queue.Empty:
                break
            n += 1
            try:
                if kind == "telemetry":
                    if not isinstance(item["payload"], dict) or "_invalid" in item["payload"]:
                        raise ValueError(f"Not a JSON object: {str(item['payload'])[:120]}")
                    raw = {**item["payload"], "device_id": item["device_id"]}
                    self.ingest(external_message(self, raw), raise_errors=True)
                elif kind == "ack":
                    p = item["payload"]
                    self.ack_command(str(p.get("id", "")), bool(p.get("ok", True)), p.get("position"),
                                     str(p.get("message", ""))[:300])
                elif kind == "libelium":
                    frames, fmt = lb.parse_request(item["body"])
                    lbn.ingest_frames(self, frames, f"{item.get('source', 'MQTT')} ({fmt})")
            except (ValueError, KeyError, MessageValidationError) as exc:
                self.log_event("message_rejected", f"Message rejected ({item.get('source', kind)})", str(exc)[:300],
                               severity="warning", device_id=item.get("device_id"))
        if n:
            self.after_command()
        return n

    # ================================================================== equipment roles
    def main_circuit(self) -> str:
        return main_circuit(self.devices.values())

    def circuit_of(self, d: Device) -> str:
        return d.circuit or self.main_circuit()

    def weather_station_id(self) -> Optional[str]:
        return first_id(self.devices.values(), "weather_station")

    def tank_id(self) -> Optional[str]:
        return first_id(self.devices.values(), "tank")

    def main_pressure_id(self) -> Optional[str]:
        main = self.main_circuit()
        cands = [d for d in self.devices.values() if d.type == "pressure_sensor"]
        cands.sort(key=lambda d: (self.circuit_of(d) != main, d.zone_id is not None, d.id))
        return cands[0].id if cands else None

    # ================================================================== real weather
    def weather_location(self) -> Optional[tuple[float, float]]:
        """Where to ask for the forecast: the farm's centre, if the farm is on the map."""
        origin = self.farm.geo_origin
        if not origin or self.settings.weather_source == "simulated":
            return None
        from .farmsetup import to_geo
        return to_geo(self.farm.width_m / 2, self.farm.height_m / 2, origin)

    def weather_due(self, real_now: Optional[float] = None) -> Optional[str]:
        """The forecast address when a refresh is due (every 30 min; 5 min after a failure)."""
        loc = self.weather_location()
        if loc is None:
            if self.weather.series:
                self.weather.forget()
            return None
        real_now = real_now or time.time()
        wait = 1800 if self.weather.fetched_at and not self.weather.last_error else 300
        if real_now - self.weather.last_attempt < wait:
            return None
        self.weather.last_attempt = real_now
        return self.weather.url_for(*loc)

    def weather_loaded(self, payload: Any = None, error: str = "") -> None:
        if error or payload is None:
            self.weather.last_error = error or "No answer from the forecast service"
            return
        try:
            data = json.loads(payload) if isinstance(payload, (str, bytes)) else payload
            first = not self.weather.series
            self.weather.load_open_meteo(data, time.time())
            if first:
                self.log_event("weather_changed", "Real weather forecast connected",
                               "Open-Meteo forecast for the farm's location is now used for weather, "
                               "rain skipping and recommendations.")
        except (ValueError, KeyError, TypeError) as exc:
            self.weather.last_error = f"Unreadable forecast: {exc}"
        self.weather.update(self.now, 0)
        for d in self.devices.values():  # simulated weather stations report the new weather right away
            if d.type == "weather_station" and d.id in self.provider.dev_state:
                self.provider.dev_state[d.id]["last_report"] = 0.0
        self.version += 1

    def is_simulated(self, device_id: str) -> bool:
        d = self.devices.get(device_id)
        return d is not None and d.source == "simulated"

    # ================================================================== configuration
    def _load_config(self, now: float) -> None:
        db = self.db
        if not db.has_entities("farm"):
            db.put_entity("farm", seed.make_farm())
            for c in seed.make_crops():
                db.put_entity("crop", c)
            for z in seed.make_zones():
                db.put_entity("zone", z)
            devices = seed.make_devices(now)
            for d in devices:
                db.put_entity("device", d)
            for p in seed.make_pipes():
                db.put_entity("pipe", p)
            for sc in seed.make_schedules(now):
                db.put_entity("schedule", sc)
            for u in seed.make_users():
                db.put_entity("user", u)
            for m in seed.make_maintenance(devices, now):
                db.execute("INSERT INTO maintenance (id, device_id, ts, data) VALUES (?, ?, ?, ?)",
                           (m.id, m.device_id, m.ts, m.model_dump_json()))
            db.set_kv("settings", Settings().model_dump())
            db.commit()
        self.farm: Farm = db.load_entities("farm", Farm)[0]
        self.crops: dict[str, CropProfile] = {c.id: c for c in db.load_entities("crop", CropProfile)}
        self.zones: dict[str, Zone] = {z.id: z for z in db.load_entities("zone", Zone)}
        self.devices: dict[str, Device] = {d.id: d for d in db.load_entities("device", Device)}
        self.pipes: dict[str, Pipe] = {p.id: p for p in db.load_entities("pipe", Pipe)}
        self.schedules: dict[str, Schedule] = {s.id: s for s in db.load_entities("schedule", Schedule)}
        self.users: dict[str, User] = {u.id: u for u in db.load_entities("user", User)}
        self.settings = Settings.model_validate(db.get_kv("settings", {}))

    def _sync_runtime(self) -> None:
        for did, d in self.devices.items():
            if did not in self.dev_rt:
                self.dev_rt[did] = self._new_dev_rt(d)
        for did in list(self.dev_rt):
            if did not in self.devices:
                del self.dev_rt[did]
        for zid in self.zones:
            self.zone_rt.setdefault(zid, {"paused": False, "run": None, "litres_total": 0.0,
                                          "last_irrigation_start": None, "last_irrigation_end": None})
        for zid in list(self.zone_rt):
            if zid not in self.zones:
                del self.zone_rt[zid]

    @staticmethod
    def _new_dev_rt(d: Device) -> dict[str, Any]:
        rt: dict[str, Any] = {
            "connection": "unknown", "last_seen": None, "battery": None, "signal": None,
            "readings": {}, "quality": {}, "error_codes": [], "value": None, "valid": True,
            "same_count": 0, "recv": deque(maxlen=400), "missed_pct": 0.0, "status": "unknown",
            "status_text": "Waiting for first reading", "issues": [],
        }
        if d.type == "valve":
            rt.update({"desired": "closed", "open_since": None, "last_activation": None,
                       "runtime_today_s": 0.0, "runtime_day": "", "command_failed": None,
                       "pending_command": None})
        return rt

    def persist_config(self, kind: str, obj: Any) -> None:
        self.db.put_entity(kind, obj)
        self.db.commit()

    def persist_schedule(self, sched: Schedule) -> None:
        if not self.backfilling:
            self.db.put_entity("schedule", sched)
        else:
            self._dirty_schedules = True

    def save_settings(self) -> None:
        self.db.set_kv("settings", self.settings.model_dump())
        self.notifier.settings = self.settings
        self.alerts.resolve_delay_s = self.settings.alert_resolve_delay_min * 60
        self.db.commit()

    def reconfigure(self) -> None:
        """Call after zones/devices/crops change."""
        self.provider.configure(list(self.zones.values()), list(self.devices.values()),
                                list(self.crops.values()))
        self._sync_runtime()
        self._compute_zone_metrics()
        self._apply_statuses()  # so new/changed zones have a health value before the next tick
        self.version += 1

    # ================================================================== lifecycle
    def _first_run(self, real_now: float, backfill_days: int) -> None:
        now0 = real_now - (real_now % 300)
        start = now0 - backfill_days * DAY
        self.now = start
        self.provider.reset(healthy_moisture=False)
        self.weather.update(start, 60)
        timeline = scenario_timeline(now0) if self.farm.is_demo else []
        if backfill_days > 0:
            self._backfill(start, now0, timeline)
        else:
            for _, fn in timeline:
                fn(self)
        self.now = now0
        self.rate_epoch = now0
        self.step(60)  # first live step so every device has reported
        if self.farm.is_demo:
            self.log_event("system", "Demo farm ready",
                           f"Simulation started with {backfill_days} days of generated history. "
                           "All devices and readings are simulated.")
        else:
            real = sum(1 for d in self.devices.values() if d.source == "external")
            self.log_event("system", "Farm set up",
                           f"{self.farm.name} is ready with {len(self.zones)} zones and {len(self.devices)} devices "
                           f"({real} real, {len(self.devices) - real} simulated).")
        self.save_state()

    def _backfill(self, start: float, end: float, timeline: list[tuple[float, Any]]) -> None:
        self.backfilling = True
        self.notifier.muted = True
        pending = sorted(timeline, key=lambda t: t[0])
        dt = 300.0
        self.rate_epoch = start
        t = start
        drift_from = end - 2 * DAY
        while t < end:
            while pending and pending[0][0] <= t:
                pending.pop(0)[1](self)
            if self.farm.is_demo and not self.provider.nudge and t >= drift_from and end - start > 3 * DAY:
                # steer the last two days towards the baseline demo state (weather is random)
                for zid, target in seed.BASELINE_MOISTURE.items():
                    if zid in self.provider.zone_state:
                        delta = target - self.provider.zone_state[zid]["moisture"]
                        self.provider.nudge[zid] = delta / (end - t)
            self.step(dt, evaluate=True)
            t = self.now
        self.provider.nudge = {}
        for _, fn in pending:
            fn(self)
        self.backfilling = False
        self.notifier.muted = False
        for sc in self.schedules.values():
            self.db.put_entity("schedule", sc)
        self.db.commit()

    def save_state(self) -> None:
        def rt_dump(rt: dict[str, Any]) -> dict[str, Any]:
            out = dict(rt)
            out["recv"] = list(rt.get("recv", []))[-120:]
            return out

        self.db.set_kv("sim_state", {
            "now": self.now, "speed": self.speed, "running": self.running,
            "provider": self.provider.to_dict(), "weather": self.weather.to_dict(),
            "dev_rt": {k: rt_dump(v) for k, v in self.dev_rt.items()},
            "zone_rt": self.zone_rt, "usage_hours": {str(k): v for k, v in self.usage_hours.items()},
            "leak": self.leak_estimate, "last_store": self.last_store,
            "last_message_at": self.last_message_at,
        })
        self.flush()

    def _restore(self, st: dict[str, Any]) -> None:
        self.now = st["now"]
        self.speed = st.get("speed", config.DEFAULT_SPEED)
        self.running = st.get("running", True)
        self.provider.load_dict(st.get("provider", {}))
        self.weather.load_dict(st.get("weather", {}))
        for did, rt in st.get("dev_rt", {}).items():
            if did in self.dev_rt:
                rt["recv"] = deque(rt.get("recv", []), maxlen=400)
                self.dev_rt[did].update(rt)
        for zid, zr in st.get("zone_rt", {}).items():
            if zid in self.zone_rt:
                self.zone_rt[zid].update(zr)
        self.usage_hours = {int(k): v for k, v in st.get("usage_hours", {}).items()}
        self.leak_estimate = st.get("leak", {})
        self.last_store = st.get("last_store", 0.0)
        self.last_message_at = st.get("last_message_at")
        if not self.farm.is_demo and self.running:
            # a real farm runs on real time: after downtime the clock jumps to now (devices that
            # stayed silent show as offline until they report again) instead of replaying the gap
            self.now = max(self.now, time.time())
        self.rate_epoch = self.now
        self.weather.update(self.now, 60)
        self._compute_zone_metrics()
        self.log_event("system", "Application restarted",
                       "Configuration and history were restored; the simulation continues from where it stopped.")

    # ================================================================== simulation step
    def realtime_gap(self) -> float:
        """Seconds the clock of a real farm (not the demo) is behind real time at 1× speed."""
        if self.farm.is_demo or self.speed != 1 or not self.running:
            return 0.0
        return time.time() - self.now

    def advance(self, sim_seconds: float) -> None:
        """Advance the simulation by `sim_seconds` in 60-second physics steps."""
        remaining = sim_seconds
        while remaining > 1e-6:
            dt = min(config.SIM_STEP_SECONDS, remaining)
            self.step(dt)
            remaining -= dt

    def step(self, dt: float, evaluate: bool = True) -> None:
        if abs(dt - self.last_dt) > 1:
            self.rate_epoch = self.now
            self.last_dt = dt
        if not self.inbox.empty():
            self.process_inbox()
        prev = self.now
        self.now = prev + dt
        messages = self.provider.step(self.now, dt)
        for ev in getattr(self.provider, "last_weather_events", []):
            self._weather_event(ev)
        for m in messages:
            self.ingest(m)
        self._update_connections()
        self._account_usage(dt)
        self.scheduler.tick(prev, self.now)
        self.controller.tick()
        if not self.backfilling:
            autoirrigation.tick(self)
        self._expire_commands()
        self._update_valve_runtime()
        self._compute_zone_metrics()
        self._update_leak_estimate()
        if evaluate:
            self.evaluate()
        self.rain_buffer += self.weather.current().get("rain_rate", 0.0) * dt / HOUR
        if self.now - self.last_store >= config.STORE_INTERVAL_SECONDS - 1:
            self._store_readings()
            self.last_store = self.now
        self.version += 1

    def evaluate(self) -> None:
        conditions = monitoring.evaluate(self)
        self.alerts.process(conditions, self.now)
        self._apply_statuses()

    def after_command(self) -> None:
        """Re-evaluate right after a user command so results and alerts show immediately."""
        self._compute_zone_metrics()
        self.evaluate()
        self.version += 1
        self.db.commit()

    # ================================================================== ingest
    def next_seq(self) -> int:
        """A unique sequence number for messages from sources that do not number their messages."""
        self._seq = getattr(self, "_seq", int(time.time() * 1000)) + 1
        return self._seq

    def ingest(self, raw: DeviceMessage | dict[str, Any], raise_errors: bool = False) -> bool:
        known = {d.id: d.type for d in self.devices.values()}
        try:
            msg = normalize_message(raw, known, self.now)
        except MessageValidationError as exc:
            self.log_event("message_rejected", "Device message rejected", str(exc), severity="warning")
            if raise_errors:
                raise
            return False
        if self.dedup.is_duplicate(msg):
            return False
        d = self.devices[msg.device_id]
        rt = self.dev_rt[d.id]
        was_offline = rt["connection"] == "offline"
        rt["last_seen"] = msg.ts
        rt["recv"].append(msg.ts)
        self.last_message_at = max(self.last_message_at or 0, msg.ts)
        if msg.battery is not None:
            rt["battery"] = msg.battery
        rt["signal"] = msg.signal
        rt["error_codes"] = msg.error_codes
        rt["quality"] = msg.quality
        rt["readings"].update(msg.readings)
        if rt["connection"] == "unknown":
            rt["connection"] = "online"
        if was_offline:
            rt["connection"] = "online"
            self.log_event("device_reconnected", f"Reconnected: {d.name}",
                           "The device is sending data again.", zone_id=d.zone_id, device_id=d.id)
            # one open notice per device; repeated reconnections update it instead of piling up
            self.alerts.raise_event_alert(f"reconnected:{d.id}", f"Sensor reconnected: {d.name}"
                                          if d.type in SENSOR_TYPES else f"Device reconnected: {d.name}",
                                          f"{d.name} is reporting again after a communication loss "
                                          f"(back at {self.fmt_time(self.now)}).", self.now,
                                          zone_id=d.zone_id, device_ids=[d.id], rule="device_reconnected")
        metric = {"soil_moisture_sensor": "soil_moisture", "temperature_sensor": "temperature",
                  "humidity_sensor": "humidity", "flow_meter": "flow", "pressure_sensor": "pressure"}.get(d.type)
        if metric:
            value = msg.readings.get(metric)
            valid = value is not None and msg.quality.get(metric) == "ok" and "E_SENSOR_FAULT" not in msg.error_codes
            prev_value, prev_valid = rt.get("value"), rt.get("valid", True)
            if not valid:
                rt["bad_at"] = msg.ts
                rt["bad_value"] = value
            if value is not None and prev_value is not None and value == prev_value:
                rt["same_count"] = rt.get("same_count", 0) + 1
            else:
                rt["same_count"] = 0
            limit = JUMP_LIMITS.get(metric)
            recent = rt.get("prev_ts") is not None and msg.ts - rt["prev_ts"] <= 900
            expected_change = rt.pop("skip_jump", False)  # admin/scenario changed the value on purpose
            if (limit and valid and prev_valid and prev_value is not None and recent
                    and not expected_change and abs(value - prev_value) > limit):  # type: ignore[operator]
                rt["jump_at"] = msg.ts
                rt["jump_from"] = prev_value
                rt["jump_to"] = value
            rt["value"] = value
            rt["valid"] = valid
            rt["prev_ts"] = msg.ts
        elif d.type == "valve":
            pos = msg.readings.get("position")
            rt["value"] = msg.readings.get("flow")
            if pos == "open" and rt.get("open_since") is None:
                rt["open_since"] = msg.ts
            if pos == rt.get("desired"):
                rt["command_failed"] = None
                rt["pending_command"] = None
        elif d.type == "pump":
            rt["value"] = msg.readings.get("pressure")
        elif d.type == "tank":
            rt["value"] = msg.readings.get("level")
        elif d.type == "weather_station":
            rt["value"] = msg.readings.get("temperature")
        elif d.type == "gateway":
            rt["value"] = msg.readings.get("connected_devices")
        return True

    def _weather_event(self, ev: dict[str, Any]) -> None:
        if ev["type"] == "rain_started":
            self.log_event("rain_started", "Rainfall detected",
                           f"Weather station reports rain ({ev['rate']:.1f} mm/h).", device_id=self.weather_station_id())
            day = datetime.fromtimestamp(self.now, self.tz).strftime("%Y%m%d")
            self.alerts.raise_event_alert(f"rain:{day}", "Rainfall detected",
                                          f"Rain started at {self.fmt_time(self.now)} ({ev['rate']:.1f} mm/h).",
                                          self.now, device_ids=[x for x in [self.weather_station_id()] if x],
                                          rule="rain_detected",
                                          suggested_action="Consider whether scheduled irrigation is still needed.")
        elif ev["type"] == "rain_stopped":
            self.log_event("rain_stopped", "Rain stopped", f"{ev['total_today']:.1f} mm recorded today.",
                           device_id=self.weather_station_id())

    def _interval(self, d: Device) -> float:
        if d.report_interval_s:
            return d.report_interval_s
        return REPORT_INTERVAL.get(d.type, DEFAULT_REPORT_INTERVAL)

    def _update_connections(self) -> None:
        offline_after = max(self.settings.offline_after_min * 60, 0)
        for did, d in self.devices.items():
            rt = self.dev_rt[did]
            if rt["last_seen"] is None:
                rt["connection"] = "unknown"
                continue
            interval = max(self._interval(d), self.last_dt)
            limit = max(offline_after, 2.5 * interval)
            if rt["connection"] == "intermittent":
                # A known-flaky link gets much more tolerance before it is called offline, so it
                # raises one "unreliable communication" alert instead of repeated disconnects.
                limit = max(limit * 6, 30 * 60)
            prev = rt["connection"]
            if self.now - rt["last_seen"] > limit:
                rt["connection"] = "offline"
                if prev != "offline":
                    self.log_event("device_offline", f"Lost contact: {d.name}",
                                   f"No data since {self.fmt_time(rt['last_seen'])}.", severity="warning",
                                   zone_id=d.zone_id, device_id=did)
                continue
            window_start = max(self.now - HOUR, self.rate_epoch)
            span = self.now - window_start
            if span >= 20 * 60 and interval <= 600:
                received = sum(1 for t in rt["recv"] if t > window_start)
                expected = span / interval
                rt["missed_pct"] = max(0.0, (1 - received / expected) * 100) if expected else 0.0
                if self.now - rt["last_seen"] <= interval + self.last_dt:
                    # only a device that is still talking (with gaps) is "intermittent"; one that
                    # has gone silent keeps its state until it crosses the offline limit
                    rt["connection"] = "intermittent" if rt["missed_pct"] > 25 else "online"
                elif prev in ("unknown", "offline"):
                    rt["connection"] = "online"
            else:
                rt["connection"] = "online" if prev in ("unknown", "offline") else prev

    def _account_usage(self, dt: float) -> None:
        hour = int(self.now // HOUR)
        bucket = int(self.now // config.STORE_INTERVAL_SECONDS)
        hourly = self.usage_hours.setdefault(hour, {})
        by_circuit: dict[str, float] = {}
        for v in self.valves():
            rt = self.dev_rt[v.id]
            if rt["connection"] == "offline":
                flow = self.expected_valve_flow(v) if rt.get("desired") == "open" else 0.0
            else:
                flow = rt["readings"].get("flow") or 0.0
            litres = flow * dt / 60
            if litres <= 0:
                continue
            c = self.circuit_of(v)
            by_circuit[c] = by_circuit.get(c, 0.0) + litres
            zid = v.zone_id or "_unassigned"
            hourly[zid] = hourly.get(zid, 0.0) + litres
            self.usage_buffer[(bucket, zid)] = self.usage_buffer.get((bucket, zid), 0.0) + litres
            if v.zone_id in self.zone_rt:
                self.zone_rt[v.zone_id]["litres_total"] = self.zone_rt[v.zone_id].get("litres_total", 0.0) + litres
        # water measured at the pump outlets but not passing through any valve
        for meter in self._outlet_meters():
            rt = self.dev_rt[meter.id]
            if rt["connection"] == "offline" or not rt.get("valid", True) or rt["value"] is None:
                continue
            extra = rt["value"] * dt / 60 - by_circuit.get(self.circuit_of(meter), 0.0)
            if extra > 0.5 * dt / 60 * 5:  # ignore meter noise below ~5 L/min
                hourly["_unmetered"] = hourly.get("_unmetered", 0.0) + extra
                self.usage_buffer[(bucket, "_unmetered")] = self.usage_buffer.get((bucket, "_unmetered"), 0.0) + extra
        cutoff = hour - 8 * 24
        for h in [h for h in self.usage_hours if h < cutoff]:
            del self.usage_hours[h]

    def _update_valve_runtime(self) -> None:
        day = datetime.fromtimestamp(self.now, self.tz).strftime("%Y-%m-%d")
        for v in self.valves():
            rt = self.dev_rt[v.id]
            if rt.get("runtime_day") != day:
                rt["runtime_day"] = day
                rt["runtime_today_s"] = 0.0
            if rt["readings"].get("position") == "open":
                rt["runtime_today_s"] = rt.get("runtime_today_s", 0.0) + self.last_dt
            elif rt["readings"].get("position") == "closed" and rt.get("desired") == "closed":
                rt["open_since"] = None
        for p in [d for d in self.devices.values() if d.type == "pump"]:
            rt = self.dev_rt[p.id]
            demand = any(self.dev_rt[v.id].get("desired") == "open" for v in self.valves() if self.circuit_of(v) == p.id)
            if demand and not rt["readings"].get("running"):
                rt["demand_since"] = rt.get("demand_since") or self.now
            else:
                rt["demand_since"] = None

    def close_valve_runtime(self, valve_id: str) -> None:
        self.dev_rt[valve_id]["open_since"] = None

    def _outlet_meters(self) -> list[Device]:
        return [d for d in self.devices.values() if d.type == "flow_meter" and not d.zone_id]

    def _update_leak_estimate(self) -> None:
        for meter in self._outlet_meters():
            circuit = self.circuit_of(meter)
            rt = self.dev_rt[meter.id]
            est = self.leak_estimate.setdefault(circuit, {"persist": 0})
            if rt["connection"] == "offline" or rt["value"] is None or not rt.get("valid", True):
                est.update({"persist": 0, "diff": 0.0})
                continue
            line = [v for v in self.valves() if self.circuit_of(v) == circuit]
            changed = max([max(self.dev_rt[v.id].get("closed_at") or 0, self.dev_rt[v.id].get("last_activation") or 0)
                           for v in line] or [0])
            if (rt["last_seen"] or 0) <= changed:
                # the meter has not reported since a valve on its line opened or closed: its value is stale
                est.update({"persist": 0, "diff": 0.0})
                continue
            if est.get("meter_ts") == rt["last_seen"]:
                continue  # judge each meter message once, whatever the clock speed
            est["meter_ts"] = rt["last_seen"]
            valves_sum = 0.0
            for v in line:
                vrt = self.dev_rt[v.id]
                if vrt["connection"] == "offline":
                    valves_sum += self.expected_valve_flow(v) if vrt.get("desired") == "open" else 0.0
                else:
                    valves_sum += vrt["readings"].get("flow") or 0.0
            diff = rt["value"] - valves_sum
            est.update({"meter": rt["value"], "valves": valves_sum, "diff": diff, "meter_id": meter.id})
            est["persist"] = est["persist"] + 1 if diff > self.settings.leak_threshold_lpm else 0

    # ================================================================== real-device commands
    def queue_command(self, d: Device, action: str, user: str, reason: str) -> CommandResult:
        """Queue a command for a real device. It is delivered when the device next polls
        (or sends telemetry) and must be confirmed within COMMAND_TIMEOUT_S."""
        # a newer command replaces any that the device has not picked up yet
        for row in self.db.query("SELECT id, data FROM commands WHERE device_id = ? AND status IN ('pending', 'delivered')",
                                 (d.id,)):
            data = json.loads(row["data"])
            data.update(status="superseded", finished_at=self.now)
            self.db.execute("UPDATE commands SET status = 'superseded', data = ? WHERE id = ?",
                            (json.dumps(data), row["id"]))
        cmd = {"id": uuid.uuid4().hex[:12], "device_id": d.id, "action": action, "created_at": self.now,
               "requested_by": user, "reason": reason, "status": "pending"}
        self.db.execute("INSERT INTO commands (id, device_id, created_at, status, data) VALUES (?, ?, ?, ?, ?)",
                        (cmd["id"], d.id, self.now, "pending", json.dumps(cmd)))
        self.db.commit()
        if d.type == "valve":
            self.dev_rt[d.id]["pending_command"] = {"id": cmd["id"], "action": action, "ts": self.now}
        # straight to the device when it is connected by Modbus or MQTT (Modbus first: it is specific)
        for b in sorted(self.bridges, key=lambda b: b.kind != "modbus"):
            if b.handles(d.id) and b.send_command(d.id, {"id": cmd["id"], "action": action}):
                cmd.update(status="delivered", delivered_at=self.now, via=b.kind)
                self.db.execute("UPDATE commands SET status = 'delivered', data = ? WHERE id = ?",
                                (json.dumps(cmd), cmd["id"]))
                self.db.commit()
                break
        return CommandResult(ok=True, code="QUEUED", device_id=d.id, action=action,
                             message=f"Command sent to {d.name}. Waiting for the device to confirm.",
                             details={"command_id": cmd["id"]})

    def take_commands(self, device_ids: list[str]) -> list[dict[str, Any]]:
        """Pending commands for these devices; they are marked as delivered."""
        if not device_ids:
            return []
        ph = ",".join("?" * len(device_ids))
        rows = self.db.query(f"SELECT id, data FROM commands WHERE device_id IN ({ph}) "
                             "AND status IN ('pending', 'delivered') ORDER BY created_at", device_ids)
        out = []
        for row in rows:
            data = json.loads(row["data"])
            if data["status"] == "pending":
                data.update(status="delivered", delivered_at=self.now)
                self.db.execute("UPDATE commands SET status = 'delivered', data = ? WHERE id = ?",
                                (json.dumps(data), row["id"]))
            out.append({k: data[k] for k in ("id", "device_id", "action", "created_at")})
        self.db.commit()
        return out

    def ack_command(self, command_id: str, ok: bool, position: Optional[str], message: str) -> dict[str, Any]:
        rows = self.db.query("SELECT data FROM commands WHERE id = ?", (command_id,))
        if not rows:
            raise KeyError("Command not found")
        data = json.loads(rows[0]["data"])
        if data["status"] not in ("pending", "delivered"):
            return {"ok": True, "status": data["status"], "message": "The command was already closed."}
        data.update(status="done" if ok else "failed", finished_at=self.now, result_message=message)
        self.db.execute("UPDATE commands SET status = ?, data = ? WHERE id = ?",
                        (data["status"], json.dumps(data), command_id))
        d = self.devices.get(data["device_id"])
        if d is not None and d.type == "valve":
            rt = self.dev_rt[d.id]
            if (rt.get("pending_command") or {}).get("id") == command_id:
                rt["pending_command"] = None
            if position in ("open", "closed"):
                rt["readings"]["position"] = position
                rt["last_seen"] = self.now
                if position == "open" and rt.get("open_since") is None:
                    rt["open_since"] = self.now
            if ok:
                rt["command_failed"] = None
                self.log_event("valve_opened" if data["action"] == "open" else "valve_closed",
                               f"{d.name} {'opened' if data['action'] == 'open' else 'closed'}",
                               "Confirmed by the device.", zone_id=d.zone_id, device_id=d.id)
            else:
                rt["command_failed"] = {"code": "NO_ACK", "message": message or f"{d.name} could not carry out the command.",
                                        "action": data["action"], "ts": self.now}
                self.log_event("command_failed", f"Command failed: {data['action']} {d.name}",
                               message or "The device reported that it could not carry out the command.",
                               severity="warning", zone_id=d.zone_id, device_id=d.id, data={"code": "DEVICE_ERROR"})
        self.after_command()
        return {"ok": True, "status": data["status"]}

    def _expire_commands(self) -> None:
        for v in self.valves():
            rt = self.dev_rt[v.id]
            pc = rt.get("pending_command")
            if not pc or self.now - pc["ts"] < COMMAND_TIMEOUT_S:
                continue
            rt["pending_command"] = None
            rows = self.db.query("SELECT data FROM commands WHERE id = ?", (pc["id"],))
            if rows:
                data = json.loads(rows[0]["data"])
                data.update(status="expired", finished_at=self.now)
                self.db.execute("UPDATE commands SET status = 'expired', data = ? WHERE id = ?",
                                (json.dumps(data), pc["id"]))
            if rt["readings"].get("position") != rt.get("desired"):
                msg = (f"{v.name} did not confirm the command within {COMMAND_TIMEOUT_S / 60:.0f} minutes; "
                       "check that the device is powered and polling for commands.")
                rt["command_failed"] = {"code": "TIMEOUT", "message": msg, "action": pc["action"], "ts": self.now}
                self.log_event("command_failed", f"Command failed: {pc['action']} {v.name}", msg,
                               severity="warning", zone_id=v.zone_id, device_id=v.id, data={"code": "TIMEOUT"})

    def commands_log(self, limit: int = 50) -> list[dict[str, Any]]:
        return [json.loads(r["data"]) for r in
                self.db.query("SELECT data FROM commands ORDER BY created_at DESC LIMIT ?", (limit,))]

    # ================================================================== metrics
    def valves(self) -> list[Device]:
        return [d for d in self.devices.values() if d.type == "valve"]

    def zone_name(self, zid: Optional[str]) -> str:
        return self.zones[zid].name if zid in self.zones else (zid or "")

    def zone_thresholds(self, zid: str) -> dict[str, float]:
        z = self.zones[zid]
        crop = self.crops.get(z.crop_id) or CropProfile(id="default", name="Default")
        o = z.thresholds
        return {
            "moisture_critical_low": o.moisture_critical_low if o.moisture_critical_low is not None else crop.moisture_critical_low,
            "moisture_low": o.moisture_low if o.moisture_low is not None else crop.moisture_low,
            "moisture_high": o.moisture_high if o.moisture_high is not None else crop.moisture_high,
            "moisture_target": o.moisture_target if o.moisture_target is not None else crop.moisture_target,
        }

    def zone_water_target(self, zid: str) -> Optional[float]:
        z = self.zones.get(zid)
        if z is None:
            return None
        if z.daily_water_target_l:
            return z.daily_water_target_l
        crop = self.crops.get(z.crop_id)
        return round(z.area_ha * crop.daily_water_target_l_per_ha) if crop else None

    def line_pressure(self, circuit: str) -> Optional[float]:
        sensors = [d for d in self.devices.values() if d.type == "pressure_sensor" and self.circuit_of(d) == circuit]
        sensors.sort(key=lambda d: d.zone_id is not None)
        for d in sensors:
            rt = self.dev_rt[d.id]
            if rt["connection"] != "offline" and rt["value"] is not None and rt.get("valid", True):
                return rt["value"]
        return None

    def expected_valve_flow(self, v: Device) -> float:
        p = self.line_pressure(self.circuit_of(v))
        p = 3.0 if p is None else p
        return (v.nominal_flow_lpm or 0) * math.sqrt(max(p, 0.0) / 3.0)

    def pump_available(self, circuit: str) -> bool:
        rt = self.dev_rt.get(circuit) if circuit != MAINS else None
        if rt is None:
            return True
        if rt["connection"] == "offline":
            return False
        return not ({"E_MOTOR_FAULT", "E_OVERTEMP", "E_DRY_RUN"} & set(rt.get("error_codes", [])))

    def _sensor_ok(self, did: str) -> bool:
        rt = self.dev_rt[did]
        return (rt["connection"] in ("online", "intermittent") and rt["value"] is not None
                and rt.get("valid", True) and not (rt.get("bad_at") and self.now - rt["bad_at"] < 1800)
                and rt.get("same_count", 0) < 30)

    def _usage_sum(self, zid: Optional[str], since: float) -> float:
        h0 = int(since // HOUR)
        total = 0.0
        for h, zones in self.usage_hours.items():
            if h >= h0:
                total += sum(zones.values()) if zid is None else zones.get(zid, 0.0)
        return total

    def local_midnight(self, ts: Optional[float] = None) -> float:
        dt = datetime.fromtimestamp(ts if ts is not None else self.now, self.tz)
        return dt.replace(hour=0, minute=0, second=0, microsecond=0).timestamp()

    def _compute_zone_metrics(self) -> None:
        ws = self.dev_rt.get(self.weather_station_id() or "")
        ws_ok = ws is not None and ws["connection"] != "offline"
        midnight = self.local_midnight()
        for zid, z in self.zones.items():
            devs = [d for d in self.devices.values() if d.zone_id == zid]
            sm = [d.id for d in devs if d.type == "soil_moisture_sensor"]
            sm_ok = [self.dev_rt[x]["value"] for x in sm if self._sensor_ok(x)]
            st = [self.dev_rt[d.id]["value"] for d in devs
                  if d.type == "temperature_sensor" and d.measurement == "soil_temperature" and self._sensor_ok(d.id)]
            at = [self.dev_rt[d.id]["value"] for d in devs
                  if d.type == "temperature_sensor" and d.measurement == "air_temperature" and self._sensor_ok(d.id)]
            hs = [self.dev_rt[d.id]["value"] for d in devs if d.type == "humidity_sensor" and self._sensor_ok(d.id)]
            valves = [d for d in devs if d.type == "valve"]
            flow = sum((self.dev_rt[v.id]["readings"].get("flow") or 0.0) for v in valves
                       if self.dev_rt[v.id]["connection"] != "offline")
            ps = [d for d in devs if d.type == "pressure_sensor" and self._sensor_ok(d.id)]
            circuit = self.circuit_of(valves[0]) if valves else self.main_circuit()
            pressure = self.dev_rt[ps[0].id]["value"] if ps else self.line_pressure(circuit)
            open_valves = [v.id for v in valves if self.dev_rt[v.id]["readings"].get("position") == "open"]
            zrt = self.zone_rt[zid]
            self.zone_metrics[zid] = {
                "moisture": round(sum(sm_ok) / len(sm_ok), 1) if sm_ok else None,
                "moisture_sensors": sm,
                "moisture_sensors_ok": len(sm_ok),
                "soil_temperature": round(sum(st) / len(st), 1) if st else None,
                "temperature": round(sum(at) / len(at), 1) if at else (
                    ws["readings"].get("temperature") if ws_ok and ws else None),
                "temperature_source": "zone sensor" if at else "weather station",
                "humidity": round(sum(hs) / len(hs), 1) if hs else (
                    ws["readings"].get("humidity") if ws_ok and ws else None),
                "humidity_source": "zone sensor" if hs else "weather station",
                "flow": round(flow, 1),
                "pressure": round(pressure, 2) if pressure is not None else None,
                "open_valves": open_valves,
                "valve_count": len(valves),
                "litres_today": round(self._usage_sum(zid, midnight)),
                "litres_24h": round(self._usage_sum(zid, self.now - DAY + HOUR)),
                "litres_7d": round(self._usage_sum(zid, self.now - 7 * DAY + HOUR)),
                "status": "paused" if zrt.get("paused") else (
                    "irrigating" if zrt.get("run") or open_valves else "idle"),
            }

    # ================================================================== statuses
    def _apply_statuses(self) -> None:
        by_device: dict[str, list[Any]] = {}
        by_zone: dict[str, list[Any]] = {}
        for a in self.alerts.open.values():
            if a.severity == "info":
                continue
            for did in a.device_ids:
                by_device.setdefault(did, []).append(a)
            if a.zone_id:
                by_zone.setdefault(a.zone_id, []).append(a)
        for did, rt in self.dev_rt.items():
            alerts = sorted(by_device.get(did, []), key=lambda a: -SEVERITY_RANK[a.severity])
            if rt["connection"] == "offline":
                rt["status"] = "offline"
                rt["status_text"] = f"No data since {self.fmt_time(rt['last_seen'])}"
            elif rt["connection"] == "unknown":
                rt["status"] = "unknown"
                rt["status_text"] = "Waiting for first reading"
            elif alerts:
                rt["status"] = alerts[0].severity
                rt["status_text"] = alerts[0].title
            else:
                rt["status"] = "ok"
                rt["status_text"] = "Operating normally"
            rt["issues"] = [{"id": a.id, "title": a.title, "severity": a.severity} for a in alerts]
        for zid in self.zones:
            alerts = sorted(by_zone.get(zid, []), key=lambda a: -SEVERITY_RANK[a.severity])
            zm = self.zone_metrics.setdefault(zid, {})
            if alerts:
                zm["health"] = alerts[0].severity
                zm["health_text"] = alerts[0].title
            elif zm.get("moisture") is None:
                zm["health"] = "unknown"
                zm["health_text"] = "No moisture data"
            else:
                zm["health"] = "ok"
                zm["health_text"] = "Within normal range"
            zm["issues"] = [{"id": a.id, "title": a.title, "severity": a.severity} for a in alerts]

    # ================================================================== storage
    def _store_readings(self) -> None:
        rows = []
        for did, d in self.devices.items():
            rt = self.dev_rt[did]
            if rt["connection"] == "offline" or rt["last_seen"] is None or self.now - rt["last_seen"] > 600:
                continue
            r = rt["readings"]
            if d.type in SENSOR_TYPES and rt["value"] is not None:
                metric = {"soil_moisture_sensor": "soil_moisture", "temperature_sensor": "temperature",
                          "humidity_sensor": "humidity", "flow_meter": "flow", "pressure_sensor": "pressure"}[d.type]
                rows.append((did, metric, self.now, float(rt["value"])))
            elif d.type == "valve" and r.get("flow") is not None:
                rows.append((did, "flow", self.now, float(r["flow"])))
            elif d.type == "pump":
                for k in ("pressure", "flow", "temperature"):
                    if r.get(k) is not None:
                        rows.append((did, k, self.now, float(r[k])))
            elif d.type == "tank" and r.get("level") is not None:
                rows.append((did, "level", self.now, float(r["level"])))
            elif d.type == "weather_station":
                for k in ("temperature", "humidity", "wind_speed", "rain_rate"):
                    if r.get(k) is not None:
                        rows.append((did, k, self.now, float(r[k])))
            if rt.get("battery") is not None and int(self.now) % 3600 < config.STORE_INTERVAL_SECONDS:
                rows.append((did, "battery", self.now, float(rt["battery"])))
        self.db.executemany("INSERT INTO readings (device_id, metric, ts, value) VALUES (?, ?, ?, ?)", rows)
        w = self.weather.current()
        self.db.execute(
            "INSERT OR REPLACE INTO weather_history (ts, temp, humidity, wind, rain_mm, condition) VALUES (?, ?, ?, ?, ?, ?)",
            (self.now, w.get("temperature"), w.get("humidity"), w.get("wind_speed"), round(self.rain_buffer, 3),
             w.get("condition")))
        self.rain_buffer = 0.0
        self.flush()

    def flush(self) -> None:
        if self.usage_buffer:
            rows = [(b * config.STORE_INTERVAL_SECONDS, zid, l) for (b, zid), l in self.usage_buffer.items()]
            self.db.executemany("INSERT INTO usage (ts, zone_id, litres) VALUES (?, ?, ?)", rows)
            self.usage_buffer = {}
        if not self.backfilling:
            self.db.commit()

    # ================================================================== events & audit
    def log_event(self, etype: str, title: str, message: str = "", severity: str = "info",
                  zone_id: Optional[str] = None, device_id: Optional[str] = None,
                  data: Optional[dict[str, Any]] = None) -> dict[str, Any]:
        ev = Event(id=uuid.uuid4().hex[:12], ts=getattr(self, "now", time.time()), type=etype,
                   severity=severity, title=title, message=message, zone_id=zone_id,  # type: ignore[arg-type]
                   device_id=device_id, data=data or {})
        d = ev.model_dump()
        self.db.execute("INSERT INTO events (id, ts, type, severity, zone_id, device_id, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
                        (ev.id, ev.ts, etype, severity, zone_id, device_id, json.dumps(d)))
        self.events_recent.appendleft(d)
        return d

    def audit(self, user: str, action: str, target: str, ok: bool, message: str = "",
              data: Optional[dict[str, Any]] = None) -> None:
        self.db.execute("INSERT INTO audit_log (ts, user_id, action, target, ok, message, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
                        (self.now, user, action, target, int(ok), message, json.dumps(data or {})))

    def events(self, limit: int = 100, zone_id: Optional[str] = None, device_id: Optional[str] = None,
               etype: Optional[str] = None, before: Optional[float] = None) -> list[dict[str, Any]]:
        sql = "SELECT data FROM events WHERE 1=1"
        p: list[Any] = []
        if zone_id:
            sql += " AND zone_id = ?"
            p.append(zone_id)
        if device_id:
            sql += " AND device_id = ?"
            p.append(device_id)
        if etype:
            sql += " AND type = ?"
            p.append(etype)
        if before:
            sql += " AND ts < ?"
            p.append(before)
        sql += " ORDER BY ts DESC LIMIT ?"
        p.append(limit)
        return [json.loads(r["data"]) for r in self.db.query(sql, p)]

    # ================================================================== formatting helpers
    def fmt_time(self, ts: Optional[float]) -> str:
        if not ts:
            return "never"
        return datetime.fromtimestamp(ts, self.tz).strftime("%d %b %H:%M")

    def fmt_date(self, ts: float) -> str:
        return datetime.fromtimestamp(ts, self.tz).strftime("%d %b %Y")

    def ago(self, ts: float) -> str:
        delta = self.now - ts
        if delta < 90:
            return "just now"
        if delta < 2 * HOUR:
            return f"{delta / 60:.0f} min ago"
        if delta < 2 * DAY:
            return f"{delta / HOUR:.0f} h ago"
        return f"{delta / DAY:.0f} days ago"

    def until(self, ts: float) -> str:
        delta = ts - self.now
        if delta < 90:
            return "now"
        if delta < 2 * HOUR:
            return f"in {delta / 60:.0f} min"
        if delta < 2 * DAY:
            return f"in {delta / HOUR:.0f} h ({self.fmt_time(ts)})"
        return f"on {self.fmt_time(ts)}"

    # ================================================================== decision support
    def learned_gain(self, zid: str) -> tuple[float, str]:
        """Moisture points gained per 1000 L, learned from the zone's recent irrigation runs."""
        cached = self._gain_cache.get(zid)
        if cached and self.now - cached[1] < 6 * HOUR:
            return cached[0], "learned"
        sensors = [d.id for d in self.devices.values() if d.zone_id == zid and d.type == "soil_moisture_sensor"]
        runs = [e for e in self.events(limit=6, zone_id=zid, etype="irrigation_completed")
                if (e.get("data") or {}).get("litres", 0) > 100]
        gains = []
        for e in runs:
            litres = e["data"]["litres"]
            mins = e["data"].get("minutes", 0)
            start = e["ts"] - mins * 60
            m0 = self.reporting._zone_moisture_at(sensors, start)
            m1 = self.reporting._zone_moisture_at(sensors, e["ts"] + 900)
            if m0 is not None and m1 is not None and m1 > m0:
                gains.append((m1 - m0) / litres * 1000)
        if gains:
            g = sum(gains) / len(gains)
            self._gain_cache[zid] = (g, self.now)
            return g, "learned"
        return 0.2, "default"

    def suggest_duration(self, zid: str, deficit_points: float) -> Optional[int]:
        gain, _ = self.learned_gain(zid)
        flow = sum(self.expected_valve_flow(v) for v in self.valves() if v.zone_id == zid)
        if gain <= 0 or flow <= 0 or deficit_points <= 0:
            return None
        minutes = deficit_points / gain * 1000 / flow
        return int(max(5, min(180, round(minutes / 5) * 5)))

    # ================================================================== snapshot
    def snapshot(self) -> dict[str, Any]:
        now = self.now
        self.recs = recommendations.generate(self)
        open_alerts = sorted(self.alerts.open.values(),
                             key=lambda a: (-SEVERITY_RANK[a.severity], -a.created_at))
        counts = {"critical": 0, "warning": 0, "info": 0}
        for a in open_alerts:
            counts[a.severity] += 1
        devices = []
        for d in self.devices.values():
            rt = self.dev_rt[d.id]
            devices.append({
                **d.model_dump(),
                "runtime": {k: rt.get(k) for k in (
                    "connection", "last_seen", "battery", "signal", "readings", "quality", "error_codes",
                    "value", "valid", "status", "status_text", "issues", "missed_pct", "desired",
                    "open_since", "last_activation", "runtime_today_s", "command_failed", "pending_command")},
            })
        from .engine import crophealth
        ndvi_trend = crophealth.zone_trend(self)
        zones = []
        for zid, z in self.zones.items():
            zrt = self.zone_rt[zid]
            zm = self.zone_metrics.get(zid, {})
            sched_next = [x for x in (next_run(s, now, self.tz) for s in self.schedules.values()
                                      if s.zone_id == zid and s.enabled) if x]
            zones.append({
                **z.model_dump(),
                "crop_name": self.crops[z.crop_id].name if z.crop_id in self.crops else z.crop_id,
                "thresholds_effective": self.zone_thresholds(zid),
                "water_target_l": self.zone_water_target(zid),
                "metrics": {k: v for k, v in zm.items()},
                "runtime": {
                    "paused": zrt.get("paused", False),
                    "run": zrt.get("run"),
                    "last_irrigation_start": zrt.get("last_irrigation_start"),
                    "last_irrigation_end": zrt.get("last_irrigation_end"),
                    "last_irrigation_litres": zrt.get("last_irrigation_litres"),
                    "next_scheduled": min(sched_next) if sched_next else None,
                    "auto": autoirrigation.status(self, z) if z.auto.enabled else None,
                    "ndvi": ndvi_trend.get(z.id),
                },
            })
        schedules = []
        for s in self.schedules.values():
            schedules.append({**s.model_dump(), "next_run": next_run(s, now, self.tz) if s.enabled else None,
                              "repeat_text": describe_repeat(s), "zone_name": self.zone_name(s.zone_id)})
        ws = self.dev_rt.get(self.weather_station_id() or "", {})
        weather_now = dict(ws.get("readings", {}))
        weather_now["condition"] = self.weather.current().get("condition")
        weather_now["station_online"] = ws.get("connection") not in ("offline", "unknown")
        weather_now["last_seen"] = ws.get("last_seen")
        rain24 = self.weather.rain_expected(now, 24)
        return {
            "version": self.version,
            "sim": {
                "now": now, "speed": self.speed, "running": self.running, "speeds": SPEEDS,
                "timezone": self.farm.timezone, "mode": self.provider.mode,
                "provider": self.provider.name, "weather_provider": self.weather.name,
                "real_time": time.time(),
            },
            "farm": self.farm.model_dump(),
            "farm_ref": getattr(self, "farm_ref", "main"),
            "farms": self.farm_list() if getattr(self, "farm_list", None) else [],
            "crops": [c.model_dump() for c in self.crops.values()],
            "zones": zones,
            "devices": devices,
            "pipes": [p.model_dump() for p in self.pipes.values()],
            "schedules": sorted(schedules, key=lambda s: s["next_run"] or 1e18),
            "alerts": [a.model_dump() for a in open_alerts],
            "alert_counts": counts,
            "recommendations": self.recs,
            "weather": {
                "current": weather_now,
                "et0": self.weather.current().get("et0"),
                "rain_today": self.weather.current().get("rain_today"),
                "hourly": self.weather.forecast_hourly(now, 48),
                "daily": self.weather.forecast_daily(now, 7),
                "rain_next_24h": rain24,
                "preset": self.weather.preset,
                "source": "open-meteo" if self.weather.real else "simulated",
                "testing": self.weather.testing,
                "fetched_at": self.weather.fetched_at,
                "error": self.weather.last_error,
                "available": self.weather_location() is not None,
            },
            "overview": self._overview(open_alerts),
            "events": list(self.events_recent)[:30],
            "notifications": {"unread": self.notifier.unread_count(), "items": self.notifier.list(15)},
            "users": [u.model_dump() for u in self.users.values()],
            "settings": public_settings(self.settings),
        }

    def _overview(self, open_alerts: list[Any]) -> dict[str, Any]:
        now = self.now
        statuses = {"ok": 0, "warning": 0, "critical": 0, "offline": 0, "unknown": 0}
        for rt in self.dev_rt.values():
            statuses[rt["status"]] = statuses.get(rt["status"], 0) + 1
        crit = [a for a in open_alerts if a.severity == "critical"]
        warn = [a for a in open_alerts if a.severity == "warning"]
        if crit:
            health, text = "critical", (f"{len(crit)} critical issue{'s need' if len(crit) != 1 else ' needs'} attention now"
                                  + (f", plus {len(warn)} warning{'s' if len(warn) != 1 else ''}" if warn else ""))
        elif warn:
            health, text = "warning", f"{len(warn)} warning{'s' if len(warn) != 1 else ''} to review"
        else:
            health, text = "ok", "All systems operating normally"
        midnight = self.local_midnight()
        flow_now = sum((self.dev_rt[m.id]["value"] or 0.0) for m in self._outlet_meters()
                       if self.dev_rt[m.id]["connection"] != "offline" and self.dev_rt[m.id].get("valid", True))
        today = self._usage_sum(None, midnight)
        # estimate: today so far + remaining scheduled runs today + remainder of running zones
        remaining = 0.0
        end_of_day = midnight + DAY
        for s in self.schedules.values():
            if not s.enabled or self.zone_rt.get(s.zone_id, {}).get("paused"):
                continue
            day = datetime.fromtimestamp(now, self.tz).date()
            if runs_on(s, day, self.tz):
                ts = occurrence(s, day, self.tz)
                if now < ts < end_of_day:
                    zflow = sum(self.expected_valve_flow(v) for v in self.valves() if v.zone_id == s.zone_id)
                    remaining += zflow * s.duration_min
        running = []
        for zid, zrt in self.zone_rt.items():
            run = zrt.get("run")
            if run:
                zflow = self.zone_metrics.get(zid, {}).get("flow", 0.0)
                remaining += zflow * max(0.0, (run["ends_at"] - now) / 60)
                running.append({"zone_id": zid, "zone_name": self.zone_name(zid), **run, "flow": zflow})
        upcoming = []
        for s in self.schedules.values():
            nr = next_run(s, now, self.tz) if s.enabled else None
            if nr:
                upcoming.append({"schedule_id": s.id, "name": s.name, "zone_id": s.zone_id,
                                 "zone_name": self.zone_name(s.zone_id), "at": nr, "duration_min": s.duration_min,
                                 "zone_paused": self.zone_rt.get(s.zone_id, {}).get("paused", False)})
        upcoming.sort(key=lambda u: u["at"])
        moist = [m["moisture"] for m in self.zone_metrics.values() if m.get("moisture") is not None]
        soilt = [m["soil_temperature"] for m in self.zone_metrics.values() if m.get("soil_temperature") is not None]
        ws = self.dev_rt.get(self.weather_station_id() or "", {})
        ps = self.dev_rt.get(self.main_pressure_id() or "", {})
        attention = [{"zone_id": zid, "zone_name": self.zone_name(zid), "health": zm.get("health"),
                      "text": zm.get("health_text")}
                     for zid, zm in self.zone_metrics.items() if zm.get("health") in ("warning", "critical")]
        return {
            "health": health,
            "health_text": text,
            "devices": statuses,
            "device_total": len(self.devices),
            "last_update": self.last_message_at,
            "water": {
                "flow_now_lpm": round(flow_now, 1),
                "today_l": round(today),
                "week_l": round(self._usage_sum(None, now - 7 * DAY + HOUR)),
                "estimated_today_l": round(today + remaining),
                "yesterday_l": round(self._usage_sum(None, midnight - DAY) - today),
            },
            "pressure_main": ps.get("value") if ps.get("connection") != "offline" else None,
            "zones_active": len(running),
            "zones_total": len(self.zones),
            "avg_moisture": round(sum(moist) / len(moist), 1) if moist else None,
            "avg_soil_temperature": round(sum(soilt) / len(soilt), 1) if soilt else None,
            "air_temperature": ws.get("readings", {}).get("temperature") if ws.get("connection") != "offline" else None,
            "air_humidity": ws.get("readings", {}).get("humidity") if ws.get("connection") != "offline" else None,
            "rain_today": self.weather.current().get("rain_today"),
            "condition": self.weather.current().get("condition"),
            "running": running,
            "upcoming": upcoming[:6],
            "paused": [{"zone_id": zid, "zone_name": self.zone_name(zid), "since": zrt.get("paused_at"),
                        "by": zrt.get("paused_by")}
                       for zid, zrt in self.zone_rt.items() if zrt.get("paused")],
            "attention": attention,
            "tank_level": self.dev_rt.get(self.tank_id() or "", {}).get("readings", {}).get("level"),
        }

    # ================================================================== admin / testing
    def reset_simulation(self, user: str, log: bool = True) -> None:
        """Restore normal operation. Configuration, layout, schedules and history are kept."""
        self.provider.reset(healthy_moisture=True)
        self.weather.apply_preset("stop_rain", self.now)
        self.weather.apply_preset("normal", self.now)
        self.dedup.clear()
        for did, d in self.devices.items():
            if d.source != "simulated":
                continue  # real devices keep what they last reported
            old = self.dev_rt[did]
            rt = self._new_dev_rt(d)
            rt["last_seen"] = old.get("last_seen")
            rt["connection"] = "online" if old.get("last_seen") else "unknown"
            rt["skip_jump"] = True
            self.dev_rt[did] = rt
        for zid, zrt in self.zone_rt.items():
            zrt["paused"] = False
            zrt["run"] = None
        self.leak_estimate = {}
        self.rate_epoch = self.now
        for a in list(self.alerts.open.values()):
            self.alerts._close(a, self.now, by=user, note="Closed because the simulation was reset.", log=False)
        self.alerts.reset_runtime()
        # one step so every device reports fresh, healthy telemetry
        self.step(60)
        if log:
            self.log_event("sim_reset", "Simulation reset to normal operation",
                           f"All simulated faults cleared by {user}. Configuration and history were kept.")
            self.audit(user, "admin.reset", "simulation", True, "")
        self.after_command()

    def set_speed(self, speed: float) -> None:
        if speed not in SPEEDS:
            raise ValueError(f"Speed must be one of {SPEEDS}")
        if speed != 1 and any(d.source == "external" for d in self.devices.values()):
            raise ValueError("The clock runs at real time (1×) while the farm has real devices.")
        self.speed = speed

    def set_last_maintenance(self, device_id: str, ts: float) -> None:
        d = self.devices[device_id]
        d.last_maintenance_at = ts
        self.persist_config("device", d)

    def reconnect_all(self) -> None:
        for did, st in self.provider.dev_state.items():
            for code in ("disconnected", "comm_loss", "offline", "intermittent"):
                st["faults"].pop(code, None)
            st["last_report"] = 0.0

    def admin_set_sensor(self, device_id: str, value: Optional[float], hold: bool, user: str) -> str:
        d = self.devices.get(device_id)
        if d is None:
            raise KeyError("Device not found")
        if d.type not in SENSOR_TYPES:
            raise ValueError("Readings can only be set on sensors")
        if d.source != "simulated":
            raise ValueError("This is a real device: its readings come from the device itself")
        msg = self.provider.set_sensor_value(device_id, value, hold)
        if d.type == "soil_moisture_sensor" and d.zone_id:
            for o in self.devices.values():
                if o.zone_id == d.zone_id and o.type == "soil_moisture_sensor":
                    self.dev_rt[o.id]["skip_jump"] = True
        else:
            self.dev_rt[device_id]["skip_jump"] = True
        self.provider.dev_state[device_id]["last_report"] = 0.0
        self.log_event("admin_change", "Simulated reading changed", msg, zone_id=d.zone_id, device_id=device_id,
                       data={"by": user})
        self.audit(user, "admin.set_value", device_id, True, msg)
        return msg

    def apply_now(self, device_ids: Optional[list[str]] = None) -> None:
        """Make a simulated change show up immediately, whatever the clock speed.

        Simulated devices report straight away instead of at their next interval, and faults that
        are only recognisable after a while (a silent device, a frozen value, an unreliable link,
        an overheating pump, a leak in the water balance) are treated as having already lasted long
        enough. Real devices are never touched: their state only comes from their own messages.
        """
        ids = [d for d in (device_ids if device_ids is not None else list(self.provider.dev_state))
               if d in self.provider.dev_state]
        for did in ids:  # physical state that normally builds up over time
            st = self.provider.dev_state[did]
            if self.devices[did].type == "pump" and "overheating" in st["faults"]:
                st["temperature"] = max(st["temperature"], 99.0)
                st["tripped"] = True
        for st in self.provider.dev_state.values():
            st["last_report"] = 0.0
        self.step(1)
        for did in ids:
            st = self.provider.dev_state[did]
            rt = self.dev_rt[did]
            d = self.devices[did]
            faults = set(st["faults"])
            if faults & {"disconnected", "comm_loss", "offline"} and rt.get("last_seen"):
                limit = max(self.settings.offline_after_min * 60, 2.5 * self._interval(d), self.last_dt)
                rt["last_seen"] = min(rt["last_seen"], self.now - limit - 61)
            if "frozen" in faults and rt.get("value") is not None:
                rt["same_count"] = max(rt.get("same_count", 0), 30)
            if "intermittent" in faults:
                rt["connection"] = "intermittent"
                rt["missed_pct"] = max(rt.get("missed_pct", 0.0), 60.0)
        # two more fresh reports: connection checks and the water balance need consecutive samples
        for _ in range(2):
            for st in self.provider.dev_state.values():
                st["last_report"] = 0.0
            self.step(1)
        self.after_command()

    def maintenance(self, device_id: str) -> list[dict[str, Any]]:
        rows = self.db.query("SELECT data FROM maintenance WHERE device_id = ? ORDER BY ts DESC", (device_id,))
        return [json.loads(r["data"]) for r in rows]

    def add_maintenance(self, device_id: str, kind: str, note: str, user: str) -> dict[str, Any]:
        d = self.devices.get(device_id)
        if d is None:
            raise KeyError("Device not found")
        rec = MaintenanceRecord(id=uuid.uuid4().hex[:10], device_id=device_id, ts=self.now, kind=kind,
                                note=note, performed_by=user)
        self.db.execute("INSERT INTO maintenance (id, device_id, ts, data) VALUES (?, ?, ?, ?)",
                        (rec.id, device_id, rec.ts, rec.model_dump_json()))
        d.last_maintenance_at = self.now
        self.persist_config("device", d)
        if d.battery_powered and "battery" in kind.lower() and d.source == "simulated":
            try:
                self.provider.set_battery(device_id, 100)
            except ValueError:
                pass
        self.log_event("maintenance", f"Maintenance recorded: {d.name}", f"{kind}. {note}".strip(),
                       zone_id=d.zone_id, device_id=device_id, data={"by": user})
        reminder = self.alerts.open.get(f"maintenance:{device_id}")
        if reminder is not None:  # recorded work is an explicit "done": close the reminder now
            self.alerts.resolve(reminder.id, user, self.now, f"Maintenance recorded: {kind}", condition_active=False)
        self.after_command()
        return rec.model_dump()

    # ================================================================== history queries
    def history(self, device_ids: list[str], metric: str, start: float, end: float,
                buckets: int = 240) -> list[dict[str, Any]]:
        if not device_ids:
            return []
        size = max(config.STORE_INTERVAL_SECONDS, (end - start) / buckets)
        ph = ",".join("?" * len(device_ids))
        rows = self.db.query(
            f"SELECT device_id, CAST(ts / ? AS INTEGER) AS b, AVG(value) AS v FROM readings "
            f"WHERE metric = ? AND device_id IN ({ph}) AND ts >= ? AND ts <= ? GROUP BY device_id, b ORDER BY b",
            (size, metric, *device_ids, start, end))
        series: dict[int, dict[str, Any]] = {}
        for r in rows:
            point = series.setdefault(r["b"], {"ts": r["b"] * size})
            point[r["device_id"]] = round(r["v"], 2)
        return list(series.values())

    def usage_history(self, start: float, end: float, buckets: int = 120) -> list[dict[str, Any]]:
        size = max(config.STORE_INTERVAL_SECONDS, (end - start) / buckets)
        if size > 3600:
            size = math.ceil(size / 3600) * 3600
        rows = self.db.query(
            "SELECT zone_id, CAST(ts / ? AS INTEGER) AS b, SUM(litres) AS l FROM usage "
            "WHERE ts >= ? AND ts <= ? GROUP BY zone_id, b ORDER BY b", (size, start, end))
        series: dict[int, dict[str, Any]] = {}
        for r in rows:
            point = series.setdefault(r["b"], {"ts": r["b"] * size, "bucket_s": size})
            point[r["zone_id"]] = round(r["l"])
        return list(series.values())


# ====================================================================== baseline timeline
def scenario_timeline(now0: float) -> list[tuple[float, Any]]:
    """Events that shape the generated history into the realistic baseline demo state."""
    from .engine import scenarios

    return scenarios.baseline_timeline(now0)
