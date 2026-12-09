"""Weather providers.

`SimulatedWeatherProvider` models a daily temperature cycle, humidity, wind, solar radiation
and discrete rain events. The forecast is derived from the same rain events (with a
confidence value), so "rain expected" in the forecast is what will actually happen in the
simulation unless an administrator changes the forecast.

`ExternalWeatherStationProvider` is a documented placeholder for a real weather station or
weather API. It is intentionally not functional.
"""

from __future__ import annotations

import math
import random
from datetime import datetime
from typing import Any, Optional
from zoneinfo import ZoneInfo

from .base import WeatherProvider

HOUR = 3600.0
DAY = 86400.0

CLIMATE_PRESETS: dict[str, dict[str, float]] = {
    "normal": {"mean": 21, "amp": 6, "humidity": 60, "wind": 9, "rain_chance": 0.2},
    "drought": {"mean": 33, "amp": 8, "humidity": 26, "wind": 14, "rain_chance": 0.0},
    "heat": {"mean": 36, "amp": 7, "humidity": 30, "wind": 10, "rain_chance": 0.02},
    "cold": {"mean": 5, "amp": 5, "humidity": 78, "wind": 8, "rain_chance": 0.25},
    "high_humidity": {"mean": 24, "amp": 4, "humidity": 90, "wind": 5, "rain_chance": 0.3},
    "strong_wind": {"mean": 20, "amp": 5, "humidity": 50, "wind": 48, "rain_chance": 0.15},
    "wet": {"mean": 17, "amp": 4, "humidity": 85, "wind": 16, "rain_chance": 0.6},
}


class SimulatedWeatherProvider(WeatherProvider):
    name = "Simulated weather (WS-01)"
    mode = "simulation"

    def __init__(self, seed: int = 7, timezone: str = "UTC"):
        self.rng = random.Random(seed)
        self.tz = ZoneInfo(timezone)
        self.preset = "normal"
        self.climate = dict(CLIMATE_PRESETS["normal"])
        self.rain_events: list[dict[str, float]] = []  # {start, end, rate (mm/h), confidence}
        self.generated_until = 0.0
        self.rain_today = 0.0
        self.day_key = ""
        self.raining = False
        self._current: dict[str, Any] = {}
        self.overrides: dict[str, float] = {}  # admin fixed values (temperature, humidity, wind)

    # ------------------------------------------------------------------ state io
    def to_dict(self) -> dict[str, Any]:
        return {
            "preset": self.preset,
            "climate": self.climate,
            "rain_events": self.rain_events,
            "generated_until": self.generated_until,
            "rain_today": self.rain_today,
            "day_key": self.day_key,
            "overrides": self.overrides,
        }

    def load_dict(self, data: dict[str, Any]) -> None:
        self.preset = data.get("preset", "normal")
        self.climate = data.get("climate", dict(CLIMATE_PRESETS["normal"]))
        self.rain_events = data.get("rain_events", [])
        self.generated_until = data.get("generated_until", 0.0)
        self.rain_today = data.get("rain_today", 0.0)
        self.day_key = data.get("day_key", "")
        self.overrides = data.get("overrides", {})

    def set_timezone(self, timezone: str) -> None:
        self.tz = ZoneInfo(timezone)

    # ------------------------------------------------------------------ model
    def _local_hour(self, ts: float) -> float:
        dt = datetime.fromtimestamp(ts, self.tz)
        return dt.hour + dt.minute / 60

    def _day_key(self, ts: float) -> str:
        return datetime.fromtimestamp(ts, self.tz).strftime("%Y-%m-%d")

    def rain_rate_at(self, ts: float) -> float:
        return sum(e["rate"] for e in self.rain_events if e["start"] <= ts < e["end"])

    def _ensure_events(self, now: float) -> None:
        """Generate random rain events up to 8 days ahead according to the climate."""
        horizon = now + 8 * DAY
        t = max(self.generated_until, now)
        # one chance of rain per whole day window, so the result does not depend on step size
        while t + DAY <= horizon:
            if self.rng.random() < self.climate["rain_chance"]:
                start = t + self.rng.uniform(0, DAY)
                dur = self.rng.uniform(1.5, 6) * HOUR
                heavy = self.rng.random() < 0.2
                rate = self.rng.uniform(2.5, 6) if heavy else self.rng.uniform(0.3, 1.8)
                self.rain_events.append({
                    "start": start, "end": start + dur, "rate": round(rate, 2),
                    "confidence": round(self.rng.uniform(55, 90)),
                })
            t += DAY
        self.generated_until = t
        # forget old events
        self.rain_events = [e for e in self.rain_events if e["end"] > now - 2 * DAY]

    def _model(self, ts: float, noise: bool) -> dict[str, Any]:
        c = self.climate
        hour = self._local_hour(ts)
        rain = self.rain_rate_at(ts)
        amp = c["amp"] * (0.5 if rain > 0 else 1.0)
        # slow day-to-day variation (deterministic, so the forecast matches what happens)
        day = ts / DAY
        drift = 2.2 * math.sin(day * 0.9) + 1.3 * math.sin(day * 2.3 + 1.0)
        temp = (c["mean"] + drift + amp * math.sin(2 * math.pi * (hour - 9) / 24)
                - (2.5 if rain > 0 else 0))
        humidity = c["humidity"] - 2.0 * (temp - c["mean"]) + (30 if rain > 0 else 0)
        wind = c["wind"] * (1 + 0.35 * math.sin(2 * math.pi * (hour - 6) / 24)) + (8 if rain > 2 else 0)
        if noise:
            temp += self.rng.gauss(0, 0.3)
            humidity += self.rng.gauss(0, 1.2)
            wind = max(0.0, wind + self.rng.gauss(0, 1.5))
        temp = self.overrides.get("temperature", temp)
        humidity = self.overrides.get("humidity", humidity)
        wind = self.overrides.get("wind_speed", wind)
        humidity = max(5.0, min(100.0, humidity))
        cloud = 0.25 if rain > 0 else (0.75 if humidity > 85 else 1.0)
        solar = max(0.0, math.sin(math.pi * (hour - 6) / 12)) * 900 * cloud
        if rain >= 6:
            cond = "Heavy rain"
        elif rain >= 2:
            cond = "Rain"
        elif rain > 0:
            cond = "Light rain"
        elif temp <= 1:
            cond = "Frost risk"
        elif wind >= 35:
            cond = "Windy"
        elif humidity >= 85:
            cond = "Overcast"
        elif solar > 0 and temp >= 33:
            cond = "Hot and sunny"
        elif solar > 0:
            cond = "Sunny" if humidity < 55 else "Partly cloudy"
        else:
            cond = "Clear night" if humidity < 70 else "Cloudy night"
        return {
            "temperature": round(temp, 1),
            "humidity": round(humidity, 1),
            "wind_speed": round(wind, 1),
            "rain_rate": round(rain, 2),
            "solar": round(solar),
            "condition": cond,
        }

    def et0_mm_per_hour(self, w: dict[str, Any]) -> float:
        """Simplified reference evapotranspiration (demo model, not an agronomic standard)."""
        et = (w["solar"] / 900) * 0.5
        et *= 1 + (w["temperature"] - 20) * 0.03
        et *= 1 + w["wind_speed"] / 60
        et *= 1 - (w["humidity"] - 50) / 220
        return max(0.0, et) + 0.01

    def update(self, now: float, dt: float) -> list[dict[str, Any]]:
        """Advance weather; returns notable weather events (rain started / stopped)."""
        self._ensure_events(now)
        events: list[dict[str, Any]] = []
        key = self._day_key(now)
        if key != self.day_key:
            self.day_key = key
            self.rain_today = 0.0
        w = self._model(now, noise=True)
        self.rain_today += w["rain_rate"] * dt / HOUR
        raining = w["rain_rate"] > 0
        if raining and not self.raining:
            events.append({"type": "rain_started", "rate": w["rain_rate"]})
        if not raining and self.raining:
            events.append({"type": "rain_stopped", "total_today": round(self.rain_today, 1)})
        self.raining = raining
        w["rain_today"] = round(self.rain_today, 1)
        w["et0"] = round(self.et0_mm_per_hour(w), 3)
        self._current = w
        return events

    # ------------------------------------------------------------------ interface
    def current(self) -> dict[str, Any]:
        return dict(self._current)

    def forecast_hourly(self, now: float, hours: int = 48) -> list[dict[str, Any]]:
        out = []
        base = now - (now % HOUR) + HOUR
        for i in range(hours):
            ts = base + i * HOUR
            m = self._model(ts + HOUR / 2, noise=False)
            prob, mm = 5.0, 0.0
            for e in self.rain_events:
                overlap = max(0.0, min(e["end"], ts + HOUR) - max(e["start"], ts))
                if overlap > 0:
                    prob = max(prob, e["confidence"])
                    mm += e["rate"] * overlap / HOUR
                elif abs(e["start"] - ts) < 3 * HOUR or abs(e["end"] - ts) < 3 * HOUR:
                    prob = max(prob, 25.0)
            if self.climate["rain_chance"] == 0:
                prob = min(prob, 5.0) if mm == 0 else prob
            out.append({
                "ts": ts,
                "temperature": m["temperature"],
                "humidity": m["humidity"],
                "wind_speed": m["wind_speed"],
                "rain_probability": round(prob),
                "rain_mm": round(mm, 1),
                "condition": m["condition"] if mm == 0 else
                ("Heavy rain" if mm >= 6 else "Rain" if mm >= 2 else "Light rain"),
            })
        return out

    def forecast_daily(self, now: float, days: int = 7) -> list[dict[str, Any]]:
        start_local = datetime.fromtimestamp(now, self.tz).replace(hour=0, minute=0, second=0,
                                                                     microsecond=0)
        day0 = start_local.timestamp()
        out = []
        for d in range(days):
            ts0 = day0 + d * DAY
            temps, hums, winds = [], [], []
            mm, prob = 0.0, 5.0
            for h in range(24):
                m = self._model(ts0 + h * HOUR + HOUR / 2, noise=False)
                temps.append(m["temperature"])
                hums.append(m["humidity"])
                winds.append(m["wind_speed"])
            for e in self.rain_events:
                overlap = max(0.0, min(e["end"], ts0 + DAY) - max(e["start"], ts0))
                if overlap > 0:
                    mm += e["rate"] * overlap / HOUR
                    prob = max(prob, e["confidence"])
            cond = ("Heavy rain" if mm >= 15 else "Rain" if mm >= 4 else "Showers" if mm > 0
                    else "Hot" if max(temps) >= 33 else "Windy" if max(winds) >= 35
                    else "Sunny" if sum(hums) / 24 < 60 else "Partly cloudy")
            out.append({
                "date": datetime.fromtimestamp(ts0, self.tz).strftime("%Y-%m-%d"),
                "ts": ts0,
                "temp_min": round(min(temps), 1),
                "temp_max": round(max(temps), 1),
                "humidity": round(sum(hums) / 24),
                "wind_max": round(max(winds), 1),
                "rain_probability": round(prob),
                "rain_mm": round(mm, 1),
                "condition": cond,
            })
        return out

    def rain_expected(self, now: float, hours: float) -> dict[str, float]:
        """Forecast rain total and highest probability in the next `hours`."""
        mm, prob, first = 0.0, 0.0, None
        for e in self.rain_events:
            overlap = max(0.0, min(e["end"], now + hours * HOUR) - max(e["start"], now))
            if overlap > 0:
                mm += e["rate"] * overlap / HOUR
                prob = max(prob, e["confidence"])
                start = max(e["start"], now)
                first = start if first is None else min(first, start)
        return {"mm": round(mm, 1), "probability": prob, "starts_at": first or 0.0}

    # ------------------------------------------------------------------ admin controls
    def apply_preset(self, preset: str, now: float) -> str:
        """Apply a weather test preset. Returns a human description."""
        self.overrides = {}
        future = [e for e in self.rain_events if e["start"] > now]
        if preset in CLIMATE_PRESETS:
            self.preset = preset
            self.climate = dict(CLIMATE_PRESETS[preset])
            # regenerate the future according to the new climate
            self.rain_events = [] if preset in ("drought", "heat") else [
                e for e in self.rain_events if e["start"] <= now
            ]
            self.generated_until = now
            self._ensure_events(now)
            return f"Weather set to '{preset.replace('_', ' ')}' conditions"
        if preset == "heavy_rain":
            self.climate = dict(CLIMATE_PRESETS["wet"])
            self.preset = "heavy_rain"
            self.rain_events = [e for e in self.rain_events if e["end"] <= now]
            self.rain_events.append({"start": now, "end": now + 6 * HOUR, "rate": 9.0,
                                     "confidence": 95})
            self.rain_events.append({"start": now + 20 * HOUR, "end": now + 26 * HOUR,
                                     "rate": 4.0, "confidence": 80})
            self.generated_until = now + 2 * DAY
            return "Heavy rain started (about 9 mm/h for 6 hours)"
        if preset == "light_rain":
            self.rain_events = [e for e in self.rain_events if e["end"] <= now] + future
            self.rain_events.append({"start": now, "end": now + 3 * HOUR, "rate": 1.2,
                                     "confidence": 90})
            return "Light rain started (about 1.2 mm/h for 3 hours)"
        if preset == "rain_forecast":
            self.rain_events = [e for e in self.rain_events if e["end"] <= now]
            self.rain_events.append({"start": now + 10 * HOUR, "end": now + 16 * HOUR,
                                     "rate": 4.0, "confidence": 85})
            self.generated_until = now + 2 * DAY
            return "Forecast changed: about 24 mm of rain expected in 10–16 hours"
        if preset == "clear_forecast":
            self.rain_events = [e for e in self.rain_events if e["start"] <= now < e["end"]]
            self.generated_until = now + 8 * DAY
            return "Forecast changed: no rain expected for the next 8 days"
        if preset == "change_forecast":
            self.rain_events = [e for e in self.rain_events if e["start"] <= now]
            self.generated_until = now
            self.rng.seed(self.rng.random())
            self._ensure_events(now)
            return "Forecast regenerated with new random rain events"
        if preset == "stop_rain":
            for e in self.rain_events:
                if e["start"] <= now < e["end"]:
                    e["end"] = now
            return "Current rain stopped"
        raise ValueError(f"Unknown weather preset '{preset}'")

    def set_override(self, field: str, value: Optional[float]) -> None:
        if field not in ("temperature", "humidity", "wind_speed"):
            raise ValueError(f"Cannot override '{field}'")
        if value is None:
            self.overrides.pop(field, None)
        else:
            self.overrides[field] = float(value)


class ExternalWeatherStationProvider(WeatherProvider):
    """Placeholder for a physical weather station or a weather API (not implemented).

    Expected integration: poll the station (Modbus / HTTP) or a forecast API, convert to the
    dictionaries returned by `SimulatedWeatherProvider`. Until configured this provider
    reports itself as not connected and returns no data.
    """

    name = "External weather station (not configured)"
    mode = "external"

    def current(self) -> dict[str, Any]:
        raise NotImplementedError("External weather integration is not configured in this demo")

    def forecast_hourly(self, now: float, hours: int = 48) -> list[dict[str, Any]]:
        raise NotImplementedError("External weather integration is not configured in this demo")

    def forecast_daily(self, now: float, days: int = 7) -> list[dict[str, Any]]:
        raise NotImplementedError("External weather integration is not configured in this demo")


# ---------------------------------------------------------------------- real forecast
# WMO weather interpretation codes (as used by Open-Meteo) -> the conditions shown in the app
WMO = {0: "Sunny", 1: "Mostly sunny", 2: "Partly cloudy", 3: "Overcast", 45: "Fog", 48: "Fog",
       51: "Drizzle", 53: "Drizzle", 55: "Drizzle", 56: "Freezing drizzle", 57: "Freezing drizzle",
       61: "Light rain", 63: "Rain", 65: "Heavy rain", 66: "Freezing rain", 67: "Freezing rain",
       71: "Light snow", 73: "Snow", 75: "Heavy snow", 77: "Snow", 80: "Showers", 81: "Showers",
       82: "Heavy showers", 85: "Snow showers", 86: "Snow showers", 95: "Thunderstorm",
       96: "Thunderstorm with hail", 99: "Thunderstorm with hail"}
OPEN_METEO_URL = "https://api.open-meteo.com/v1/forecast"
HOURLY_FIELDS = ("temperature_2m", "relative_humidity_2m", "precipitation", "precipitation_probability",
                 "wind_speed_10m", "shortwave_radiation", "et0_fao_evapotranspiration", "weather_code")


class OpenMeteoWeatherProvider(SimulatedWeatherProvider):
    """Real weather from the Open-Meteo forecast API for farms with a map location.

    Holds the hourly series (yesterday plus 8 days) and answers every weather question from it:
    current conditions, hourly and daily forecast, rain expected and ET0. Without data (no
    location, no network, or the simulated source chosen) it behaves exactly like the simulator.
    The administrator's weather test presets switch to the simulator for testing; the "normal"
    preset switches back to the real forecast.
    """

    def __init__(self, seed: int = 7, timezone: str = "UTC"):
        super().__init__(seed=seed, timezone=timezone)
        self.series: dict[str, list[float]] = {}
        self.fetched_at: Optional[float] = None
        self.last_attempt: float = 0.0
        self.last_error: str = ""
        self.testing = False  # an admin test preset is active: use the simulator

    # ------------------------------------------------------------------ state
    @property
    def real(self) -> bool:
        return bool(self.series) and not self.testing

    @property
    def name(self) -> str:  # type: ignore[override]
        return "Open-Meteo forecast" if self.real else "Simulated weather (WS-01)"

    @property
    def mode(self) -> str:  # type: ignore[override]
        return "forecast" if self.real else "simulation"

    def to_dict(self) -> dict[str, Any]:
        d = super().to_dict()
        d.update(series=self.series, fetched_at=self.fetched_at, testing=self.testing, last_error=self.last_error)
        return d

    def load_dict(self, data: dict[str, Any]) -> None:
        super().load_dict(data)
        self.series = data.get("series") or {}
        self.fetched_at = data.get("fetched_at")
        self.testing = data.get("testing", False)
        self.last_error = data.get("last_error", "")

    def forget(self) -> None:
        self.series = {}
        self.fetched_at = None

    # ------------------------------------------------------------------ fetching
    @staticmethod
    def url_for(lat: float, lng: float) -> str:
        return (f"{OPEN_METEO_URL}?latitude={lat:.4f}&longitude={lng:.4f}&hourly={','.join(HOURLY_FIELDS)}"
                "&past_days=1&forecast_days=8&timezone=UTC&timeformat=unixtime&wind_speed_unit=kmh")

    def load_open_meteo(self, payload: dict[str, Any], fetched_at: float) -> None:
        h = payload.get("hourly") or {}
        if not h.get("time"):
            raise ValueError("The forecast has no hourly data")
        series = {"time": [float(t) for t in h["time"]]}
        for f in HOURLY_FIELDS:
            series[f] = [float(v) if v is not None else None for v in h.get(f, [])]  # type: ignore[misc]
        self.series = series
        self.fetched_at = fetched_at
        self.last_error = ""

    # ------------------------------------------------------------------ lookups
    def _index(self, ts: float) -> Optional[int]:
        times = self.series.get("time") or []
        if not times or ts < times[0] or ts >= times[-1] + HOUR:
            return None
        i = int((ts - times[0]) // HOUR)
        return min(max(i, 0), len(times) - 1)

    def _val(self, field: str, i: int, default: float = 0.0) -> float:
        v = (self.series.get(field) or [None] * (i + 1))[i]
        return default if v is None else v

    def _interp(self, field: str, ts: float) -> Optional[float]:
        i = self._index(ts)
        if i is None:
            return None
        times = self.series["time"]
        a = self._val(field, i)
        if i + 1 < len(times):
            frac = (ts - times[i]) / HOUR
            return a + (self._val(field, i + 1) - a) * frac
        return a

    def _model(self, ts: float, noise: bool) -> dict[str, Any]:
        i = self._index(ts) if self.real else None
        if i is None:
            return super()._model(ts, noise)
        temp = self._interp("temperature_2m", ts) or 0.0
        hum = self._interp("relative_humidity_2m", ts) or 0.0
        wind = self._interp("wind_speed_10m", ts) or 0.0
        temp = self.overrides.get("temperature", temp)
        hum = self.overrides.get("humidity", hum)
        wind = self.overrides.get("wind_speed", wind)
        rain = self._val("precipitation", i)  # mm in that hour = mm/h
        code = int(self._val("weather_code", i))
        cond = WMO.get(code, "Partly cloudy")
        solar = self._val("shortwave_radiation", i)
        if solar <= 0 and cond in ("Sunny", "Mostly sunny"):
            cond = "Clear night"
        elif solar <= 0 and cond in ("Partly cloudy", "Overcast"):
            cond = "Cloudy night"
        return {"temperature": round(temp, 1), "humidity": round(max(0.0, min(100.0, hum)), 1),
                "wind_speed": round(wind, 1), "rain_rate": round(rain, 2), "solar": round(solar),
                "condition": cond}

    def rain_rate_at(self, ts: float) -> float:
        i = self._index(ts) if self.real else None
        return super().rain_rate_at(ts) if i is None else self._val("precipitation", i)

    def et0_mm_per_hour(self, w: dict[str, Any]) -> float:
        i = self._index(self._now) if (self.real and getattr(self, "_now", None)) else None
        if i is None:
            return super().et0_mm_per_hour(w)
        return max(0.0, self._val("et0_fao_evapotranspiration", i))

    def update(self, now: float, dt: float) -> list[dict[str, Any]]:
        self._now = now
        return super().update(now, dt)

    def forecast_hourly(self, now: float, hours: int = 48) -> list[dict[str, Any]]:
        if not self.real or self._index(now) is None:
            return super().forecast_hourly(now, hours)
        out = []
        base = now - (now % HOUR) + HOUR
        for k in range(hours):
            ts = base + k * HOUR
            i = self._index(ts)
            if i is None:
                break
            m = self._model(ts, noise=False)
            out.append({"ts": ts, "temperature": m["temperature"], "humidity": m["humidity"],
                        "wind_speed": m["wind_speed"], "rain_probability": round(self._val("precipitation_probability", i)),
                        "rain_mm": round(self._val("precipitation", i), 1), "condition": m["condition"]})
        return out

    def forecast_daily(self, now: float, days: int = 7) -> list[dict[str, Any]]:
        if not self.real or self._index(now) is None:
            return super().forecast_daily(now, days)
        day0 = datetime.fromtimestamp(now, self.tz).replace(hour=0, minute=0, second=0, microsecond=0).timestamp()
        out = []
        for d in range(days):
            ts0 = day0 + d * DAY
            idx = [self._index(ts0 + h * HOUR) for h in range(24)]
            idx = [i for i in idx if i is not None]
            if len(idx) < 12:
                break
            temps = [self._val("temperature_2m", i) for i in idx]
            hums = [self._val("relative_humidity_2m", i) for i in idx]
            winds = [self._val("wind_speed_10m", i) for i in idx]
            mm = sum(self._val("precipitation", i) for i in idx)
            prob = max(self._val("precipitation_probability", i) for i in idx)
            codes = [int(self._val("weather_code", i)) for i in idx if 7 <= datetime.fromtimestamp(
                self.series["time"][i], self.tz).hour <= 19] or [0]
            code = max(codes, key=lambda c: (c >= 51, c))  # the most significant daytime weather
            out.append({"date": datetime.fromtimestamp(ts0, self.tz).strftime("%Y-%m-%d"), "ts": ts0,
                        "temp_min": round(min(temps), 1), "temp_max": round(max(temps), 1),
                        "humidity": round(sum(hums) / len(hums)), "wind_max": round(max(winds), 1),
                        "rain_probability": round(prob), "rain_mm": round(mm, 1),
                        "condition": WMO.get(code, "Partly cloudy"),
                        "et0_mm": round(sum(self._val("et0_fao_evapotranspiration", i) for i in idx), 1)})
        return out

    def rain_expected(self, now: float, hours: float) -> dict[str, float]:
        if not self.real or self._index(now) is None:
            return super().rain_expected(now, hours)
        mm, prob, first = 0.0, 0.0, None
        t = now
        while t < now + hours * HOUR:
            i = self._index(t)
            if i is None:
                break
            r = self._val("precipitation", i)
            frac = min(HOUR, now + hours * HOUR - t) / HOUR
            if r > 0.05:
                mm += r * frac
                if first is None:
                    first = t
            prob = max(prob, self._val("precipitation_probability", i))
            t += HOUR
        return {"mm": round(mm, 1), "probability": prob, "starts_at": first or 0.0}

    # ------------------------------------------------------------------ admin presets
    def apply_preset(self, preset: str, now: float) -> str:
        if preset == "normal" and self.series:
            self.testing = False
            self.overrides = {}
            return "Back to the real forecast (Open-Meteo)"
        if self.series and preset != "stop_rain":
            self.testing = True
        if self.series and preset == "stop_rain" and not self.testing:
            return "Real weather: rain cannot be stopped (test presets switch to simulated weather)"
        return super().apply_preset(preset, now)
