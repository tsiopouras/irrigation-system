"""Real weather (Open-Meteo) for farms with a location."""

from __future__ import annotations

import json
import time

import pytest

from .conftest import Api, make_client
from .test_setup import SETUP, setup_farm

HOUR = 3600


def forecast(now: float, rain_from_h: int = 10, rain_hours: int = 4, rain_mm: float = 3.0) -> dict:
    """An Open-Meteo answer (timeformat=unixtime): yesterday plus 8 days, rain in a few hours."""
    t0 = int(now // HOUR * HOUR) - 24 * HOUR
    times = [t0 + i * HOUR for i in range(24 * 9)]
    rel = [(t - now) / HOUR for t in times]
    rain = [rain_mm if rain_from_h <= r < rain_from_h + rain_hours else 0.0 for r in rel]
    return {"hourly": {
        "time": times,
        "temperature_2m": [14.0 + (i % 24) * 0.25 for i in range(len(times))],
        "relative_humidity_2m": [70.0] * len(times),
        "precipitation": rain,
        "precipitation_probability": [90.0 if r > 0 else 10.0 for r in rain],
        "wind_speed_10m": [12.0] * len(times),
        "shortwave_radiation": [300.0] * len(times),
        "et0_fao_evapotranspiration": [0.12] * len(times),
        "weather_code": [63 if r > 0 else 2 for r in rain],
    }}


@pytest.fixture
def farm(tmp_path):
    with make_client(str(tmp_path / "w.db"), backfill_days=0) as client:
        a = Api(client)
        setup_farm(a)
        yield a


def test_located_farm_uses_the_real_forecast(farm: Api):
    s = farm.s
    url = s.weather_due(real_now=time.time())
    assert url and "api.open-meteo.com" in url and "latitude=38.10" in url and "longitude=23.70" in url
    assert s.weather_due(real_now=time.time()) is None  # not again for 30 minutes
    s.weather_loaded(json.dumps(forecast(s.now)))
    s.step(1)  # the weather station reports on its next step
    st = farm.get("/api/state")
    w = st["weather"]
    assert w["source"] == "open-meteo" and st["sim"]["weather_provider"] == "Open-Meteo forecast"
    assert 14 <= w["current"]["temperature"] <= 20 and w["current"]["humidity"] == 70
    assert w["rain_next_24h"]["mm"] == pytest.approx(12.0, abs=0.5) and w["rain_next_24h"]["probability"] == 90
    assert any(h["rain_mm"] == 3.0 and h["condition"] == "Rain" for h in w["hourly"])
    assert len(w["daily"]) == 7 and "et0_mm" in w["daily"][0]
    assert w["et0"] == pytest.approx(0.12)
    # schedules and recommendations see the real rain: a rain-skip schedule skips
    assert s.weather.rain_expected(s.now, 24)["mm"] > 5


def test_real_rain_wets_simulated_soil_and_raises_rain_alert(farm: Api):
    s = farm.s
    farm.post("/api/admin/sim", {"action": "reset"})
    s.weather_loaded(forecast(s.now, rain_from_h=0, rain_hours=6, rain_mm=8.0))
    before = farm.get("/api/state")["zones"][0]["metrics"]["moisture"]
    farm.advance(120)
    st = farm.get("/api/state")
    assert st["zones"][0]["metrics"]["moisture"] > before
    assert "rain_detected" in farm.rules()


def test_test_presets_switch_to_simulated_and_back(farm: Api):
    s = farm.s
    s.weather_loaded(forecast(s.now))
    farm.post("/api/admin/weather", {"preset": "drought"})
    w = farm.get("/api/state")["weather"]
    assert w["source"] == "simulated" and w["testing"]
    farm.post("/api/admin/weather", {"preset": "normal"})
    assert farm.get("/api/state")["weather"]["source"] == "open-meteo"
    farm.post("/api/admin/sim", {"action": "reset"})  # a reset keeps the real forecast
    assert farm.get("/api/state")["weather"]["source"] == "open-meteo"


def test_simulated_source_and_errors(farm: Api, tmp_path):
    s = farm.s
    s.weather_loaded(error="Forecast not reachable: timeout")
    w = farm.get("/api/state")["weather"]
    assert w["source"] == "simulated" and "timeout" in w["error"] and w["available"]
    s.weather_loaded(forecast(s.now))
    farm.c.put("/api/settings", json={"weather_source": "simulated"})
    assert s.weather_due() is None
    assert farm.get("/api/state")["weather"]["source"] == "simulated"
    with make_client(str(tmp_path / "demo" / "demo.db"), backfill_days=0) as c:
        demo = Api(c)
        assert demo.s.weather_due() is None  # the demo farm has no location
        assert demo.get("/api/state")["weather"]["available"] is False


def test_forecast_survives_restart(tmp_path):
    path = str(tmp_path / "r.db")
    with make_client(path, backfill_days=0) as c:
        a = Api(c)
        setup_farm(a)
        a.s.weather_loaded(forecast(a.s.now))
        a.s.save_state()
    with make_client(path, backfill_days=0) as c:
        assert Api(c).get("/api/state")["weather"]["source"] == "open-meteo"


_ = SETUP
