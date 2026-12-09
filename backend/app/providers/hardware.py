"""HardwareProvider and integration adapters (placeholders - NOT functional in this demo).

These classes document how real equipment will connect. None of them talk to real devices
yet; each reports `status = "not_configured"` and raises `NotImplementedError` if used.

How a real integration plugs in
-------------------------------
1. An adapter receives raw payloads (MQTT topic, HTTP POST, WebSocket frame, Modbus register
   poll...) and converts them into `DeviceMessage` dictionaries:

       {"device_id": "SM-01", "device_type": "soil_moisture_sensor", "ts": 1733740000,
        "seq": 812, "readings": {"soil_moisture": 34.2}, "battery": 81, "error_codes": []}

2. `HardwareProvider.step()` drains the adapters' queues. The platform then runs every
   message through `normalize_message()` (validation, unit/range checks) and the
   `Deduplicator` (repeated deliveries), exactly as it does for simulated messages.
3. Missing readings are handled by the platform: a device that stops reporting is marked
   offline after `Settings.offline_after_min`, and alerts are raised by the monitoring engine.
4. Commands (`DeviceCommand`) are only sent after the API has checked the user's role and the
   user has confirmed the action. Adapters must report the *confirmed* device state (position
   feedback), never assume a command succeeded. Every command is written to the audit log.

Security requirements for production
------------------------------------
* Device authentication: per-device keys / X.509 certificates (MQTT TLS client certs,
  LoRaWAN AppKeys), never shared credentials.
* API: authenticated users with role-based access (viewer / technician / manager / admin),
  HTTPS only, input validation on every endpoint, rate limiting on command endpoints.
* Safe command handling: idempotent command IDs, timeouts, position feedback verification,
  automatic valve close on lost connectivity (configured in the field controller), and
  interlocks so a pump never runs against closed valves.
"""

from __future__ import annotations

from abc import ABC, abstractmethod
from typing import Any

from .base import DataProvider
from .messages import CommandResult, DeviceCommand, DeviceMessage


class IntegrationAdapter(ABC):
    """Base class for a transport that brings device data into the platform."""

    kind: str = "adapter"
    title: str = ""
    description: str = ""
    planned_for: list[str] = []

    def status(self) -> dict[str, Any]:
        return {
            "kind": self.kind,
            "title": self.title,
            "description": self.description,
            "planned_for": self.planned_for,
            "status": "not_configured",
            "note": "Placeholder only - no real connection exists in this demo.",
        }

    @abstractmethod
    def poll(self) -> list[dict[str, Any]]:
        """Return raw message dicts received since the last poll."""

    @abstractmethod
    def send(self, command: DeviceCommand) -> CommandResult:
        """Deliver a command to the device and return its confirmed result."""


class _NotConfigured(IntegrationAdapter):
    def poll(self) -> list[dict[str, Any]]:
        raise NotImplementedError(f"{self.title} adapter is not implemented in this demo")

    def send(self, command: DeviceCommand) -> CommandResult:
        raise NotImplementedError(f"{self.title} adapter is not implemented in this demo")


class MQTTAdapter(_NotConfigured):
    kind = "mqtt"
    title = "MQTT broker"
    description = ("Subscribe to farm/<farm_id>/devices/<device_id>/telemetry and publish "
                   "commands to .../commands with QoS 1 and per-device TLS credentials.")
    planned_for = ["ESP32 sensor nodes", "LoRaWAN network server (via MQTT integration)"]


class RestApiAdapter(_NotConfigured):
    kind = "http"
    title = "HTTP REST API"
    description = ("Devices or third-party controllers POST DeviceMessage JSON to "
                   "/api/ingest with an API key; commands are polled or pushed via webhook.")
    planned_for = ["Industrial irrigation controllers with REST APIs", "Cloud-to-cloud integrations"]


class WebSocketAdapter(_NotConfigured):
    kind = "websocket"
    title = "WebSocket stream"
    description = "Persistent bidirectional connection for gateways that stream telemetry."
    planned_for = ["Gateways with streaming firmware"]


class ModbusGatewayAdapter(_NotConfigured):
    kind = "modbus"
    title = "Modbus TCP/RTU gateway"
    description = ("Poll holding/input registers of pump VFDs, flow meters, pressure "
                   "transducers and tank level sensors; map registers to metrics.")
    planned_for = ["Pump VFDs", "Flow meters", "Pressure transducers", "Tank level sensor"]


class ESP32DeviceAdapter(_NotConfigured):
    kind = "esp32"
    title = "ESP32 sensor nodes"
    description = ("Low-power ESP32 nodes publishing soil moisture / temperature / humidity "
                   "over Wi-Fi (MQTT) or LoRa; includes battery voltage and firmware version.")
    planned_for = ["Soil moisture probes", "Temperature and humidity sensors"]


class IrrigationControllerAdapter(_NotConfigured):
    kind = "controller"
    title = "Industrial irrigation controller"
    description = ("Vendor controller (field valve controller / fertigation unit) driven via "
                   "its API or Modbus; executes valve commands and reports position feedback.")
    planned_for = ["Valve control", "Programme synchronisation"]


class WeatherStationAdapter(_NotConfigured):
    kind = "weather"
    title = "External weather station / forecast API"
    description = "Physical station via Modbus/LoRaWAN or a forecast API for 7-day outlook."
    planned_for = ["Weather station WS-01", "Rain forecast"]


ADAPTERS: list[IntegrationAdapter] = [
    MQTTAdapter(),
    RestApiAdapter(),
    WebSocketAdapter(),
    ModbusGatewayAdapter(),
    ESP32DeviceAdapter(),
    IrrigationControllerAdapter(),
    WeatherStationAdapter(),
]


class HardwareProvider(DataProvider):
    """Real-equipment provider. Collects messages from adapters and routes commands.

    Not active in the demo. Selecting it would make the platform read real devices only.
    """

    name = "HardwareProvider"
    mode = "hardware"

    def __init__(self, adapters: list[IntegrationAdapter] | None = None):
        self.adapters = adapters or []
        self.routes: dict[str, IntegrationAdapter] = {}  # device_id -> adapter

    def step(self, now: float, dt: float) -> list[DeviceMessage]:
        messages: list[DeviceMessage] = []
        for adapter in self.adapters:
            for raw in adapter.poll():
                messages.append(DeviceMessage.model_validate(raw))
        return messages

    def send_command(self, command: DeviceCommand, now: float) -> CommandResult:
        adapter = self.routes.get(command.device_id)
        if adapter is None:
            return CommandResult(ok=False, code="NO_ROUTE", device_id=command.device_id,
                                 action=command.action,
                                 message="No hardware integration is configured for this device.")
        return adapter.send(command)


def integration_status() -> list[dict[str, Any]]:
    return [a.status() for a in ADAPTERS]
