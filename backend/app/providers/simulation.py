"""SimulationProvider: a physical model of the demo farm.

This class plays the role of the real world: soil, water, pipes, pumps and the devices
installed on them. It only communicates with the platform the way real equipment would:

* it emits `DeviceMessage`s (telemetry) on a reporting interval, and
* it executes `DeviceCommand`s and reports what physically happened.

Faults injected by the administrator change the physical behaviour (a stuck valve keeps
flowing, a frozen sensor repeats its value, a leak adds unmetered flow). The platform must
detect these from the telemetry alone, exactly as it would with real hardware.
"""

from __future__ import annotations

import math
import random
from typing import Any, Optional

from ..layout import MAINS, circuits, first_of, main_circuit
from ..models import CropProfile, Device, Zone
from ..seed import DEFAULT_ZONE_SIM_PARAMS, ZONE_SIM_PARAMS
from .base import DataProvider
from .messages import CommandResult, DeviceCommand, DeviceMessage
from .weather import SimulatedWeatherProvider

HOUR = 3600.0
DAY = 86400.0

PUMP_SETPOINT = {"P-01": 3.3, "P-02": 2.6}
PUMP_LOSS_COEF = {"P-01": 0.55e-6, "P-02": 3.0e-5}  # bar per (L/min)^2
DEFAULT_SETPOINT = 3.2  # pumps placed by a user
MAINS_SETPOINT = 3.0  # farms without a pump are fed from the mains
DEFAULT_LOSS_COEF = 1.5e-6
REFILL_LPM = 650.0
REPORT_INTERVAL = {"gateway": 300.0}
DEFAULT_REPORT_INTERVAL = 60.0

SENSOR_FAULTS = {"disconnected", "frozen", "incorrect", "low_battery", "malfunction", "intermittent"}
VALVE_FAULTS = {"stuck_open", "stuck_closed", "no_response", "comm_loss", "unexpected_flow",
                "high_flow", "low_battery"}
PUMP_FAULTS = {"pump_failure", "overheating", "disconnected"}
SYSTEM_FAULTS = {"leak", "low_pressure", "high_pressure", "low_tank", "pipe_blockage"}


class SimulationProvider(DataProvider):
    name = "SimulationProvider"
    mode = "simulation"

    def __init__(self, weather: SimulatedWeatherProvider, seed: int = 42):
        self.weather = weather
        self.rng = random.Random(seed)
        self.zones: dict[str, Zone] = {}
        self.devices: dict[str, Device] = {}
        self.crops: dict[str, CropProfile] = {}
        self.zone_state: dict[str, dict[str, Any]] = {}
        self.dev_state: dict[str, dict[str, Any]] = {}
        self.system: dict[str, Any] = {}
        self.pressure: dict[str, float] = {}
        self.nudge: dict[str, float] = {}
        self.reset_system()

    # ------------------------------------------------------------------ setup
    def configure(self, zones: list[Zone], devices: list[Device], crops: list[CropProfile]) -> None:
        """Sync the physical model with the configured layout (keeps existing state)."""
        self.zones = {z.id: z for z in zones}
        # real (external) devices report through the device API; the simulator ignores them
        self.devices = {d.id: d for d in devices if d.source == "simulated"}
        self.crops = {c.id: c for c in crops}
        for z in zones:
            if z.id not in self.zone_state:
                self.zone_state[z.id] = self._new_zone_state(z)
        for zid in list(self.zone_state):
            if zid not in self.zones:
                del self.zone_state[zid]
        for d in self.devices.values():
            if d.id not in self.dev_state:
                self.dev_state[d.id] = self._new_dev_state(d)
        for did in list(self.dev_state):
            if did not in self.devices:
                del self.dev_state[did]

    def _params(self, zid: str) -> dict[str, float]:
        return ZONE_SIM_PARAMS.get(zid, DEFAULT_ZONE_SIM_PARAMS)

    def _new_zone_state(self, z: Zone, moisture: Optional[float] = None) -> dict[str, Any]:
        p = self._params(z.id)
        return {
            "moisture": moisture if moisture is not None else p["start"],
            "soil_temp": 17.0,
            "air_temp": 22.0,
            "humidity": 65.0,
            "blockage": False,
        }

    def _new_dev_state(self, d: Device) -> dict[str, Any]:
        st: dict[str, Any] = {
            "battery": round(self.rng.uniform(62, 99), 1) if d.battery_powered else None,
            "seq": 0,
            "faults": {},
            "override": None,
            "frozen_value": None,
            "last_report": 0.0,
            "bias": self.rng.uniform(-1.2, 1.2),
        }
        if d.type == "valve":
            st.update({"position": "closed", "commanded": "closed", "flow": 0.0})
        if d.type == "pump":
            st.update({"running": False, "temperature": 34.0, "tripped": False, "flow": 0.0})
        return st

    def reset_system(self) -> None:
        self.system = {
            "faults": {},
            "tank_l": 120_000.0,
            "refilling": False,
            "uptime": 0.0,
        }
        self.pressure = {}

    def reset(self, healthy_moisture: bool = True) -> None:
        """Restore normal operation: clear every fault, close valves, healthy readings."""
        self.reset_system()
        for zid, z in self.zones.items():
            crop = self.crops.get(z.crop_id)
            target = crop.moisture_target if crop else 45
            self.zone_state[zid] = self._new_zone_state(
                z, moisture=target + self.rng.uniform(-3, 3) if healthy_moisture else None
            )
        for did, d in self.devices.items():
            old = self.dev_state.get(did, {})
            st = self._new_dev_state(d)
            st["seq"] = old.get("seq", 0)
            st["bias"] = old.get("bias", st["bias"])
            self.dev_state[did] = st

    # ------------------------------------------------------------------ persistence
    def to_dict(self) -> dict[str, Any]:
        return {
            "zone_state": self.zone_state,
            "dev_state": self.dev_state,
            "system": self.system,
            "pressure": self.pressure,
        }

    def load_dict(self, data: dict[str, Any]) -> None:
        self.zone_state.update(data.get("zone_state", {}))
        for did, st in data.get("dev_state", {}).items():
            if did in self.dev_state:
                self.dev_state[did].update(st)
        self.system.update(data.get("system", {}))
        self.pressure.update(data.get("pressure", {}))
        # drop state for things that no longer exist
        self.zone_state = {k: v for k, v in self.zone_state.items() if k in self.zones}

    # ------------------------------------------------------------------ physics
    def _tank(self) -> Optional[Device]:
        return first_of(self.devices.values(), "tank")

    def _main(self) -> str:
        return main_circuit(self.devices.values())

    def _circuit(self, d: Device) -> str:
        return d.circuit or self._main()

    def _setpoint(self, circuit: str) -> float:
        if circuit in PUMP_SETPOINT:
            return PUMP_SETPOINT[circuit]
        return MAINS_SETPOINT if circuit == MAINS else DEFAULT_SETPOINT

    def _tank_empty(self) -> bool:
        tank = self._tank()
        return tank is not None and self.system["tank_l"] < (tank.capacity_l or 1) * 0.03

    def _valves(self) -> list[Device]:
        return [d for d in self.devices.values() if d.type == "valve"]

    def _gateway_down(self) -> bool:
        return any("offline" in st["faults"] for did, st in self.dev_state.items()
                   if self.devices[did].type == "gateway")

    def _pump_available(self, pid: str) -> bool:
        d = self.devices.get(pid)
        if d is None or d.type != "pump":
            return pid == MAINS  # mains supply is always there; an unknown pump is not
        st = self.dev_state[pid]
        if "pump_failure" in st["faults"] or st.get("tripped"):
            return False
        return not self._tank_empty()

    def _valve_flow(self, v: Device, pressure: float) -> float:
        st = self.dev_state[v.id]
        nominal = v.nominal_flow_lpm or 0.0
        pfac = math.sqrt(max(pressure, 0.0) / 3.0)
        if st["position"] == "open":
            flow = nominal * pfac
            if "high_flow" in st["faults"]:
                flow *= st["faults"]["high_flow"].get("factor", 2.4)
            zs = self.zone_state.get(v.zone_id or "")
            if zs and zs.get("blockage"):
                flow *= 0.08
            return flow
        if "unexpected_flow" in st["faults"] and pressure > 0.4:
            return st["faults"]["unexpected_flow"].get("lpm", 25.0) * pfac
        return 0.0

    def _leak_lpm(self, circuit: str, pressure: float) -> float:
        leak = self.system["faults"].get("leak")
        if not leak or leak.get("circuit", self._main()) != circuit:
            return 0.0
        return leak.get("lpm", 90.0) * math.sqrt(max(pressure, 0.0) / 3.0)

    def _update_hydraulics(self, dt: float) -> dict[str, float]:
        totals: dict[str, float] = {}
        faults = self.system["faults"]
        main = self._main()
        for circuit in circuits(self.devices.values()):
            pump = self.dev_state.get(circuit) if circuit in self.devices else None
            valves = [v for v in self._valves() if self._circuit(v) == circuit]
            setpoint = self._setpoint(circuit)
            p = self.pressure.get(circuit, setpoint)
            available = self._pump_available(circuit)
            # flows depend on pressure; two passes are enough for this simple model
            for _ in range(2):
                total = sum(self._valve_flow(v, p) for v in valves) + self._leak_lpm(circuit, p)
                if available:
                    target = setpoint - PUMP_LOSS_COEF.get(circuit, DEFAULT_LOSS_COEF) * total ** 2
                    if faults.get("leak", {}).get("circuit", main) == circuit and "leak" in faults:
                        target -= 0.55
                    if "low_pressure" in faults and faults["low_pressure"].get("circuit", main) == circuit:
                        target = 1.1
                    if "high_pressure" in faults and faults["high_pressure"].get("circuit", main) == circuit:
                        target = 5.4
                    p = target
                else:
                    # pressure bleeds off when the pump cannot run
                    p = p + (0.15 - p) * min(1.0, dt / 600)
                p = max(0.0, p)
            for v in valves:
                self.dev_state[v.id]["flow"] = self._valve_flow(v, p)
            total = sum(self.dev_state[v.id]["flow"] for v in valves) + self._leak_lpm(circuit, p)
            self.pressure[circuit] = p
            totals[circuit] = total
            if pump is not None:
                demand = total > 1.0
                pump["running"] = available and demand
                pump["flow"] = total if available else 0.0
                ambient = self.weather.current().get("temperature", 20.0)
                if "overheating" in pump["faults"] and pump["running"]:
                    target_t = 108.0
                elif pump["running"]:
                    target_t = ambient + 32
                else:
                    target_t = ambient + 4
                pump["temperature"] += (target_t - pump["temperature"]) * min(1.0, dt / 900)
                if pump["temperature"] >= 98:
                    pump["tripped"] = True
                elif pump.get("tripped") and pump["temperature"] < 70 and "overheating" not in pump["faults"]:
                    pump["tripped"] = False
        # tank (feeds the pumps; a mains-fed line does not draw from it)
        tank = self._tank()
        if tank is not None:
            cap = tank.capacity_l or 150_000
            level = self.system["tank_l"] / cap
            if "low_tank" in faults:
                self.system["refilling"] = False
            elif level < 0.7:
                self.system["refilling"] = True
            elif level > 0.95:
                self.system["refilling"] = False
            inflow = REFILL_LPM if self.system["refilling"] else 0.0
            outflow = sum(v for c, v in totals.items() if c != MAINS)
            self.system["tank_l"] = max(0.0, min(cap, self.system["tank_l"] + (inflow - outflow) * dt / 60))
        return totals

    def _update_zones(self, w: dict[str, Any], dt: float) -> None:
        hours = dt / HOUR
        et0 = self.weather.et0_mm_per_hour(w)
        for zid, z in self.zones.items():
            zs = self.zone_state[zid]
            p = self._params(zid)
            crop = self.crops.get(z.crop_id)
            kc = crop.crop_coefficient if crop else 1.0
            gh = z.environment == "greenhouse"
            litres = sum(self.dev_state[v.id]["flow"] for v in self._valves() if v.zone_id == zid) * dt / 60
            gain = p["gain"] if zid in ZONE_SIM_PARAMS else 0.4 / max(z.area_ha, 0.1)
            m = zs["moisture"]
            m += litres / 1000 * gain
            if not gh:
                m += w["rain_rate"] * hours * 0.35
            m -= et0 * kc * p["et"] * 0.35 * hours
            if m > p["fc"]:
                m -= (m - p["fc"]) * 0.05 * p["drain"] * hours
            m += self.nudge.get(zid, 0.0) * dt  # slow drift used only while generating history
            zs["moisture"] = max(3.0, min(92.0, m))
            # temperatures / humidity
            if gh:
                air = w["temperature"] + 4 + w["solar"] / 900 * 6
                hum = min(98.0, 68 + (w["humidity"] - 60) * 0.3 + (8 if litres > 0 else 0))
            else:
                air = w["temperature"]
                hum = w["humidity"]
            zs["air_temp"] += (air - zs["air_temp"]) * min(1.0, dt / 1200)
            zs["humidity"] += (hum - zs["humidity"]) * min(1.0, dt / 1200)
            soil_target = 0.55 * zs["air_temp"] + 0.45 * self.weather.climate["mean"] + 1.5
            zs["soil_temp"] += (soil_target - zs["soil_temp"]) * min(1.0, dt / (5 * HOUR))

    def _true_value(self, d: Device) -> Optional[float]:
        st = self.dev_state[d.id]
        zs = self.zone_state.get(d.zone_id or "")
        w = self.weather.current()
        if d.type == "soil_moisture_sensor":
            return zs["moisture"] + st["bias"] if zs else None
        if d.type == "temperature_sensor":
            if d.measurement == "soil_temperature":
                return zs["soil_temp"] + st["bias"] * 0.3 if zs else None
            return (zs["air_temp"] if zs else w.get("temperature", 20)) + st["bias"] * 0.3
        if d.type == "humidity_sensor":
            return (zs["humidity"] if zs else w.get("humidity", 60)) + st["bias"]
        if d.type == "flow_meter":
            if d.zone_id:
                return sum(self.dev_state[v.id]["flow"] for v in self._valves() if v.zone_id == d.zone_id)
            circuit = self._circuit(d)
            return (sum(self.dev_state[v.id]["flow"] for v in self._valves() if self._circuit(v) == circuit)
                    + self._leak_lpm(circuit, self.pressure.get(circuit, 0)))
        if d.type == "pressure_sensor":
            circuit = self._circuit(d)
            p = self.pressure.get(circuit, 0.0)
            if d.zone_id and circuit == self._main():
                zone_flow = sum(self.dev_state[v.id]["flow"] for v in self._valves() if v.zone_id == d.zone_id)
                p = p - 0.2 - 0.0012 * zone_flow
            return max(0.0, p)
        return None

    def _sensor_reading(self, d: Device, now: float) -> tuple[Optional[float], list[str]]:
        st = self.dev_state[d.id]
        faults = st["faults"]
        errors: list[str] = []
        if st["override"] is not None:
            value: Optional[float] = st["override"]
        else:
            value = self._true_value(d)
            if value is not None:
                noise = {"flow_meter": 0.4, "pressure_sensor": 0.02}.get(d.type, 0.15)
                value += self.rng.gauss(0, noise)
                if d.type in ("flow_meter",) and value < 0.6:
                    value = 0.0
                if d.measurement in ("soil_moisture", "humidity"):
                    value = max(0.0, min(100.0, value))
                if d.type == "pressure_sensor":
                    value = max(0.0, value)
        if "incorrect" in faults and value is not None:
            value += faults["incorrect"].get("offset", 25.0)
        if "malfunction" in faults:
            errors.append("E_SENSOR_FAULT")
            wild = {"soil_moisture_sensor": (-8, 140), "temperature_sensor": (-45, 95),
                    "humidity_sensor": (-10, 130), "flow_meter": (0, 4000),
                    "pressure_sensor": (0, 15)}.get(d.type, (0, 100))
            value = self.rng.uniform(*wild)
        if "frozen" in faults:
            if st["frozen_value"] is None:
                st["frozen_value"] = value
            value = st["frozen_value"]
        else:
            st["frozen_value"] = None
        return (round(value, 2) if value is not None else None), errors

    def _drain_battery(self, d: Device, dt: float) -> None:
        st = self.dev_state[d.id]
        if st["battery"] is None:
            return
        if "low_battery" in st["faults"]:
            cap = st["faults"]["low_battery"].get("level", 9.0)
            st["battery"] = min(st["battery"], cap)
            st["battery"] -= 1.0 * dt / DAY
        else:
            st["battery"] -= 0.03 * dt / DAY
        st["battery"] = max(0.0, st["battery"])

    def _can_report(self, d: Device, gateway_down: bool) -> bool:
        st = self.dev_state[d.id]
        f = st["faults"]
        if gateway_down and d.type != "gateway":
            return False
        if "disconnected" in f or "comm_loss" in f or "offline" in f:
            return False
        if st["battery"] is not None and st["battery"] <= 1.0:
            return False
        if "intermittent" in f and self.rng.random() < f["intermittent"].get("drop", 0.55):
            return False
        return True

    def step(self, now: float, dt: float) -> list[DeviceMessage]:
        weather_events = self.weather.update(now, dt)
        self.last_weather_events = weather_events
        w = self.weather.current()
        self._update_hydraulics(dt)
        self._update_zones(w, dt)
        self.system["uptime"] += dt
        gateway_down = self._gateway_down()
        messages: list[DeviceMessage] = []
        for d in self.devices.values():
            st = self.dev_state[d.id]
            self._drain_battery(d, dt)
            interval = REPORT_INTERVAL.get(d.type, DEFAULT_REPORT_INTERVAL)
            if now - st["last_report"] < interval - 1:
                continue
            st["last_report"] = now
            if not self._can_report(d, gateway_down):
                continue
            msg = self._build_message(d, now, w)
            if msg is not None:
                messages.append(msg)
                if "intermittent" in st["faults"] and self.rng.random() < 0.3:
                    messages.append(msg.model_copy())  # duplicate delivery on a flaky link
        return messages

    def _build_message(self, d: Device, now: float, w: dict[str, Any]) -> Optional[DeviceMessage]:
        st = self.dev_state[d.id]
        st["seq"] += 1
        readings: dict[str, Any] = {}
        errors: list[str] = []
        if d.type in ("soil_moisture_sensor", "temperature_sensor", "humidity_sensor",
                      "flow_meter", "pressure_sensor"):
            value, errors = self._sensor_reading(d, now)
            key = {"soil_moisture_sensor": "soil_moisture", "temperature_sensor": "temperature",
                   "humidity_sensor": "humidity", "flow_meter": "flow",
                   "pressure_sensor": "pressure"}[d.type]
            readings[key] = value
        elif d.type == "valve":
            readings["position"] = st["position"]
            flow = st["flow"] + (self.rng.gauss(0, 0.3) if st["flow"] > 0 else 0)
            readings["flow"] = round(max(0.0, flow), 1)
        elif d.type == "pump":
            readings["running"] = st["running"]
            readings["pressure"] = round(self.pressure.get(d.id, 0.0) + self.rng.gauss(0, 0.02), 2)
            readings["flow"] = round(st["flow"], 1)
            readings["temperature"] = round(st["temperature"], 1)
            if "pump_failure" in st["faults"]:
                errors.append("E_MOTOR_FAULT")
            if st.get("tripped"):
                errors.append("E_OVERTEMP")
            if self._tank_empty():
                errors.append("E_DRY_RUN")
        elif d.type == "tank":
            cap = d.capacity_l or 150_000
            readings["level"] = round(self.system["tank_l"] / cap * 100, 1)
            readings["volume"] = round(self.system["tank_l"])
        elif d.type == "weather_station":
            for k in ("temperature", "humidity", "wind_speed", "rain_rate", "solar"):
                readings[k] = w.get(k)
            readings["rain_today"] = w.get("rain_today", 0.0)
        elif d.type == "gateway":
            online = sum(1 for o in self.devices.values() if o.id != d.id
                         and not ({"disconnected", "comm_loss"} & set(self.dev_state[o.id]["faults"])))
            readings["connected_devices"] = online
            readings["uptime"] = round(self.system["uptime"])
            readings["signal"] = round(-71 + self.rng.gauss(0, 2), 1)
        if st["battery"] is not None and st["battery"] < 10:
            errors.append("E_LOW_BATTERY")
        return DeviceMessage(
            device_id=d.id,
            device_type=d.type,
            ts=now,
            seq=st["seq"],
            readings=readings,
            battery=round(st["battery"], 1) if st["battery"] is not None else None,
            signal=round(-90 + self.rng.gauss(0, 4), 1) if d.comm == "LoRaWAN" else None,
            error_codes=errors,
            source="simulation",
        )

    # ------------------------------------------------------------------ commands
    def send_command(self, command: DeviceCommand, now: float) -> CommandResult:
        d = self.devices.get(command.device_id)
        base = {"device_id": command.device_id, "action": command.action}
        if d is None:
            return CommandResult(ok=False, code="UNKNOWN_DEVICE",
                                 message="This device is not simulated, so the simulator cannot carry out the command.",
                                 **base)
        st = self.dev_state[d.id]
        f = st["faults"]
        if self._gateway_down():
            return CommandResult(ok=False, code="GATEWAY_OFFLINE",
                                 message="The central gateway is offline, so the command could not be delivered.",
                                 **base)
        if d.type != "valve":
            return CommandResult(ok=False, code="UNSUPPORTED",
                                 message="This device does not accept direct commands.", **base)
        want = "open" if command.action == "open" else "closed"
        if "comm_loss" in f or "disconnected" in f or (st["battery"] is not None and st["battery"] <= 1):
            return CommandResult(ok=False, code="TIMEOUT",
                                 message=f"{d.name} did not respond: communication with the valve is lost.",
                                 **base)
        if "no_response" in f:
            return CommandResult(ok=False, code="NO_ACK",
                                 message=f"{d.name} is reachable but did not carry out the command (no acknowledgement).",
                                 **base)
        st["commanded"] = want
        if want == "open" and "stuck_closed" in f:
            return CommandResult(ok=False, code="POSITION_MISMATCH",
                                 message=f"{d.name} acknowledged the command but its position sensor still reports CLOSED. The valve may be stuck closed.",
                                 details={"reported_position": "closed"}, **base)
        if want == "closed" and "stuck_open" in f:
            return CommandResult(ok=False, code="POSITION_MISMATCH",
                                 message=f"{d.name} acknowledged the command but its position sensor still reports OPEN. The valve may be stuck open.",
                                 details={"reported_position": "open"}, **base)
        st["position"] = want
        st["last_report"] = 0.0  # report the new position on the next step
        return CommandResult(ok=True, code="OK",
                             message=f"{d.name} is now {'open' if want == 'open' else 'closed'}.",
                             details={"reported_position": want}, **base)

    # ------------------------------------------------------------------ admin / testing
    def inject_fault(self, target: Optional[str], code: str, params: Optional[dict[str, Any]] = None) -> str:
        params = dict(params or {})
        if code in SYSTEM_FAULTS:
            if code == "pipe_blockage":
                zid = target or params.get("zone_id")
                if zid not in self.zone_state:
                    raise ValueError("Pipe blockage needs a valid zone")
                self.zone_state[zid]["blockage"] = True
                return f"Pipe blockage simulated in {self.zones[zid].name}"
            if code == "low_tank":
                tank = self._tank()
                if tank is None:
                    raise ValueError("Low tank needs a simulated tank on the farm")
                cap = tank.capacity_l or 150_000
                self.system["tank_l"] = min(self.system["tank_l"], cap * params.get("level", 0.12))
            if code in ("leak", "low_pressure", "high_pressure"):
                if not self._valves():
                    raise ValueError("This test needs at least one simulated valve on the farm")
                params.setdefault("circuit", self._main())
            if code == "leak":
                params.setdefault("lpm", 90.0)
                if params["circuit"] == "P-01":
                    params.setdefault("pipe_id", "PIPE-MAIN-W")
            self.system["faults"][code] = params
            return {
                "leak": f"Water leak simulated on {params.get('pipe_id') or params.get('circuit')} (~{params.get('lpm')} L/min)",
                "low_pressure": "Low supply pressure simulated",
                "high_pressure": "High supply pressure simulated",
                "low_tank": "Low tank level simulated (refill supply stopped)",
            }[code]
        if target is None or target not in self.devices:
            raise ValueError("A valid simulated device is required for this fault")
        d = self.devices[target]
        st = self.dev_state[target]
        allowed = (VALVE_FAULTS if d.type == "valve" else PUMP_FAULTS if d.type == "pump"
                   else {"offline"} if d.type == "gateway"
                   else {"disconnected", "low_battery"} if d.type in ("weather_station", "tank")
                   else SENSOR_FAULTS)
        if code not in allowed:
            raise ValueError(f"Fault '{code}' does not apply to a {d.type.replace('_', ' ')}")
        if code == "low_battery":
            if st["battery"] is None:
                raise ValueError("This device is not battery powered")
            params.setdefault("level", 9.0)
            st["battery"] = min(st["battery"], params["level"])
        if code == "incorrect":
            params.setdefault("offset", {"soil_moisture_sensor": 28.0, "temperature_sensor": 14.0,
                                         "humidity_sensor": 30.0, "flow_meter": 140.0,
                                         "pressure_sensor": 1.8}.get(d.type, 10.0))
        if code == "unexpected_flow":
            params.setdefault("lpm", 25.0)
        if code == "high_flow":
            params.setdefault("factor", 2.4)
        if code == "intermittent":
            params.setdefault("drop", 0.6)
        if code == "stuck_open":
            st["position"] = "open"
        if code == "stuck_closed":
            st["position"] = "closed"
        if code == "pump_failure":
            st["running"] = False
        st["faults"][code] = params
        return f"{code.replace('_', ' ').capitalize()} injected on {d.name}"

    def clear_fault(self, target: Optional[str], code: str) -> None:
        if code in SYSTEM_FAULTS:
            if code == "pipe_blockage":
                if target in self.zone_state:
                    self.zone_state[target]["blockage"] = False
                return
            self.system["faults"].pop(code, None)
            return
        if target in self.dev_state:
            st = self.dev_state[target]
            st["faults"].pop(code, None)
            if code in ("stuck_open", "stuck_closed"):
                st["position"] = st.get("commanded", "closed")
            if code == "low_battery" and st["battery"] is not None:
                st["battery"] = max(st["battery"], 85.0)
            if code == "overheating":
                pass  # pump cools down and resets itself once below 70 °C

    def clear_all_faults(self) -> None:
        self.system["faults"] = {}
        for zs in self.zone_state.values():
            zs["blockage"] = False
        for did, st in self.dev_state.items():
            for code in list(st["faults"]):
                self.clear_fault(did, code)
            st["override"] = None
            if st.get("tripped"):
                st["tripped"] = False
                st["temperature"] = 45.0

    def set_sensor_value(self, device_id: str, value: Optional[float], hold: bool = False) -> str:
        d = self.devices[device_id]
        st = self.dev_state[device_id]
        if value is None:
            st["override"] = None
            return f"Manual value cleared on {d.name}"
        zs = self.zone_state.get(d.zone_id or "")
        if not hold and zs is not None and d.type == "soil_moisture_sensor":
            zs["moisture"] = max(0.0, min(100.0, float(value) - st["bias"]))
            st["override"] = None
            return f"{self.zones[d.zone_id].name} soil moisture set to {value:.1f}% (evolves naturally from here)"
        if not hold and zs is not None and d.measurement == "soil_temperature":
            zs["soil_temp"] = float(value)
            st["override"] = None
            return f"{self.zones[d.zone_id].name} soil temperature set to {value:.1f} °C"
        st["override"] = float(value)
        return f"{d.name} now reports a fixed value of {value} {d.unit or ''} (manual override)"

    def set_battery(self, device_id: str, value: float) -> None:
        st = self.dev_state[device_id]
        if st["battery"] is None:
            raise ValueError("This device is not battery powered")
        st["battery"] = max(0.0, min(100.0, float(value)))
        if value > 20:
            st["faults"].pop("low_battery", None)

    def set_connection(self, device_id: str, state: str) -> None:
        d = self.devices[device_id]
        st = self.dev_state[device_id]
        offline_code = "offline" if d.type == "gateway" else ("comm_loss" if d.type == "valve" else "disconnected")
        for code in ("disconnected", "comm_loss", "offline", "intermittent"):
            st["faults"].pop(code, None)
        if state == "offline":
            st["faults"][offline_code] = {}
        elif state == "intermittent":
            if d.type in ("valve", "gateway", "pump"):
                raise ValueError("Intermittent communication can be simulated on sensors only")
            st["faults"]["intermittent"] = {"drop": 0.6}
        elif state != "online":
            raise ValueError("Connection must be online, offline or intermittent")

    def set_zone_moisture(self, zone_id: str, value: float) -> None:
        self.zone_state[zone_id]["moisture"] = max(0.0, min(100.0, float(value)))

    def set_tank_level(self, pct: float) -> None:
        tank = self._tank()
        if tank is None:
            raise ValueError("There is no simulated tank on this farm")
        cap = tank.capacity_l or 150_000
        self.system["tank_l"] = cap * max(0.0, min(100.0, pct)) / 100

    def truth(self) -> dict[str, Any]:
        """Ground truth of the simulated world (shown on the admin page only)."""
        tank = self._tank()
        cap = tank.capacity_l if tank and tank.capacity_l else 150_000
        return {
            "zones": {zid: {"moisture": round(zs["moisture"], 1), "soil_temp": round(zs["soil_temp"], 1),
                            "blockage": zs.get("blockage", False)}
                      for zid, zs in self.zone_state.items()},
            "pressure": {k: round(v, 2) for k, v in self.pressure.items()},
            "tank_pct": round(self.system["tank_l"] / cap * 100, 1) if tank else None,
            "refilling": self.system.get("refilling", False),
            "system_faults": self.system["faults"],
            "device_faults": {did: st["faults"] for did, st in self.dev_state.items() if st["faults"]},
            "overrides": {did: st["override"] for did, st in self.dev_state.items()
                          if st.get("override") is not None},
            "valve_positions": {did: st["position"] for did, st in self.dev_state.items()
                                if "position" in st},
        }
