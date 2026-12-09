"""Water use, costs and budgets."""

from __future__ import annotations

import pytest

from .conftest import Api, make_client
from .test_setup import SETUP, setup_farm


@pytest.fixture
def farm(tmp_path):
    with make_client(str(tmp_path / "water.db"), backfill_days=0) as client:
        a = Api(client)
        setup_farm(a, dict(SETUP, devices=[d for d in SETUP["devices"] if d.get("source") != "external"]))
        a.post("/api/admin/sim", {"action": "reset"})
        yield a


def test_costs_follow_usage_and_prices(farm: Api):
    farm.c.put("/api/settings", json={"water_price_per_m3": 0.5, "pump_kwh_per_m3": 0.4, "electricity_price_per_kwh": 0.25})
    farm.post("/api/control/zones/Z-01/start", {"duration_min": 20, "confirm": True})
    farm.advance(25)
    w = farm.get("/api/water?period=week")
    z = next(x for x in w["zones"] if x["zone_id"] == "Z-01")
    assert 4000 < z["litres"] < 6000  # two valves of ~120 L/min for 20 minutes
    assert z["water_cost"] == pytest.approx(z["m3"] * 0.5, abs=0.01)
    assert z["energy_cost"] == pytest.approx(z["m3"] * 0.4 * 0.25, abs=0.01)
    assert z["total_cost"] == pytest.approx(z["water_cost"] + z["energy_cost"], abs=0.01)
    assert w["total"]["litres"] >= z["litres"] and w["prices"]["currency"] == "€"
    assert w["daily_m3"] and "Z-01" in w["daily_m3"][-1]
    for p in ("month", "season", "year"):
        assert farm.get(f"/api/water?period={p}")["start"] <= farm.s.now
    assert farm.c.get("/api/water?period=decade").status_code == 400
    # reports carry the cost too
    rep = farm.post("/api/reports", {"kind": "daily"})
    zr = next(x for x in rep["zones"] if x["zone_id"] == "Z-01")
    assert zr["cost"]["total_cost"] > 0 and rep["totals"]["total_cost"] >= zr["cost"]["total_cost"]
    assert farm.c.get(f"/api/reports/{rep['id']}/export.csv").status_code == 200
    assert farm.c.get(f"/api/reports/{rep['id']}/export.pdf").status_code == 200


def test_budget_alerts_and_automatic_irrigation(farm: Api):
    farm.post("/api/control/zones/Z-01/start", {"duration_min": 20, "confirm": True})
    farm.advance(25)
    used = next(x for x in farm.get("/api/water?period=month")["zones"] if x["zone_id"] == "Z-01")["month_m3"]
    # a budget a little above what was used: "almost used"
    farm.c.put("/api/zones/Z-01/budget", json={"month_m3": round(used / 0.95, 2), "season_m3": None})
    farm.advance(1)
    alert = next(a for a in farm.get("/api/state")["alerts"] if a["rule"] == "water_budget")
    assert "almost used" in alert["title"]
    # a budget below what was used: "exceeded", and automatic irrigation holds off
    farm.c.put("/api/zones/Z-01/budget", json={"month_m3": round(used / 2, 2), "season_m3": None})
    farm.advance(1)
    alert = next(a for a in farm.get("/api/state")["alerts"] if a["rule"] == "water_budget")
    assert "exceeded" in alert["title"]
    farm.c.put("/api/zones/Z-01/auto", json={"enabled": True, "start_below": 25, "windows": []})
    farm.s.provider.set_zone_moisture("Z-01", 12)
    farm.s.apply_now()
    farm.advance(2)
    z = next(x for x in farm.get("/api/state")["zones"] if x["id"] == "Z-01")
    assert z["runtime"]["run"] is None and "budget is used up" in z["runtime"]["auto"]["status"]
    # removing the budget lets it water again
    farm.c.put("/api/zones/Z-01/budget", json={"month_m3": None, "season_m3": None})
    farm.advance(2)
    assert next(x for x in farm.get("/api/state")["zones"] if x["id"] == "Z-01")["runtime"]["run"]


def test_price_validation(farm: Api):
    assert farm.c.put("/api/settings", json={"water_price_per_m3": -1}).status_code == 400
    assert farm.c.put("/api/settings", json={"season_start": "13-01"}).status_code == 400
    assert farm.c.put("/api/settings", json={"season_start": "10-15", "currency": "$"}).status_code == 200
    assert farm.get("/api/water")["prices"]["season_start"] == "10-15"
