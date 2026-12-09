"""Provider interfaces.

The application core (FarmService, monitoring engine, UI) talks to equipment only through
these interfaces:

* `DataProvider`   - produces `DeviceMessage`s and executes `DeviceCommand`s.
                     `SimulationProvider` today, `HardwareProvider` later.
* `WeatherProvider` - current conditions and forecast.

Swapping the simulator for real equipment means providing another implementation of these
classes; the rest of the application does not change.
"""

from __future__ import annotations

from abc import ABC, abstractmethod
from typing import Any, Literal

from .messages import CommandResult, DeviceCommand, DeviceMessage


class DataProvider(ABC):
    name: str = "provider"
    mode: Literal["simulation", "hardware"] = "simulation"

    @abstractmethod
    def step(self, now: float, dt: float) -> list[DeviceMessage]:
        """Advance to `now` (dt seconds after the previous call) and return new messages."""

    @abstractmethod
    def send_command(self, command: DeviceCommand, now: float) -> CommandResult:
        """Execute a command on a device and report what actually happened."""

    def describe(self) -> dict[str, Any]:
        return {"name": self.name, "mode": self.mode}


class WeatherProvider(ABC):
    name: str = "weather"
    mode: Literal["simulation", "external"] = "simulation"

    @abstractmethod
    def current(self) -> dict[str, Any]:
        """Current conditions (temperature, humidity, wind, rain...)."""

    @abstractmethod
    def forecast_hourly(self, now: float, hours: int = 48) -> list[dict[str, Any]]:
        """Hourly forecast entries with rain probability and expected rainfall."""

    @abstractmethod
    def forecast_daily(self, now: float, days: int = 7) -> list[dict[str, Any]]:
        """Daily forecast entries."""

    def describe(self) -> dict[str, Any]:
        return {"name": self.name, "mode": self.mode}
