"""Layout helpers shared by the simulator, the service and the monitoring rules.

The demo farm uses fixed ids (P-01, T-01, WS-01 ...). A farm set up by a user has whatever
equipment they placed, so code must find equipment by *role* instead of by id:

* water circuits: every pump feeds a circuit named after the pump id; valves on a farm
  without pumps are fed from the mains (`MAINS`).
* the main circuit is P-01 when present (demo), otherwise the first pump, otherwise mains.
"""

from __future__ import annotations

from typing import Iterable, Optional

from .models import Device

MAINS = "MAINS"


def _sorted(devices: Iterable[Device]) -> list[Device]:
    return sorted(devices, key=lambda d: d.id)


def first_of(devices: Iterable[Device], dtype: str, simulated_only: bool = False) -> Optional[Device]:
    for d in _sorted(devices):
        if d.type == dtype and (not simulated_only or d.source == "simulated"):
            return d
    return None


def first_id(devices: Iterable[Device], dtype: str) -> Optional[str]:
    d = first_of(devices, dtype)
    return d.id if d else None


def pump_ids(devices: Iterable[Device]) -> list[str]:
    return [d.id for d in _sorted(devices) if d.type == "pump"]


def main_circuit(devices: Iterable[Device]) -> str:
    devices = list(devices)
    pumps = pump_ids(devices)
    if "P-01" in pumps:
        return "P-01"
    return pumps[0] if pumps else MAINS


def circuit_of(d: Device, devices: Iterable[Device]) -> str:
    """The circuit a valve/meter/sensor belongs to (falls back to the main circuit)."""
    return d.circuit or main_circuit(devices)


def circuits(devices: Iterable[Device]) -> list[str]:
    devices = list(devices)
    out = pump_ids(devices)
    main = main_circuit(devices)
    for d in devices:
        if d.type in ("valve", "flow_meter", "pressure_sensor"):
            c = d.circuit or main
            if c not in out:
                out.append(c)
    return out


def circuit_label(circuit: str, devices: Iterable[Device]) -> str:
    if circuit == MAINS:
        return "mains supply line"
    if circuit == "P-01":
        return "main line"
    if circuit == "P-02":
        return "greenhouse line"
    for d in devices:
        if d.id == circuit:
            return f"line of {d.name}"
    return f"line {circuit}"
