"""Satellite crop health: saving NDVI scans per zone, history, trend and the drop alert."""

from __future__ import annotations

from .conftest import Api
from .test_setup import farm  # noqa: F401 - fixture

DAY = 86400


def scan(farm: Api, sid: str, days_ago: float, olive: float, tomato: float, valid=100.0):
    zones = {z["id"]: z["name"] for z in farm.get("/api/state")["zones"]}
    ids = {v: k for k, v in zones.items()}
    body = {"scene_id": sid, "date": farm.s.now - days_ago * DAY, "cloud_pct": 3, "satellite": "Sentinel-2A",
            "farm_mean": (olive + tomato) / 2,
            "zones": {ids["Olive grove"]: {"mean": olive, "p10": olive - 0.1, "valid_pct": valid, "pixels": 400, "weak_pct": 4},
                      ids["Tomato plot"]: {"mean": tomato, "p10": tomato - 0.1, "valid_pct": 100, "pixels": 200, "weak_pct": 30}}}
    return farm.post("/api/crop-health", body)


def test_scans_history_trend_and_drop_alert(farm: Api):
    assert farm.get("/api/crop-health")["scans"] == []
    scan(farm, "S2A_A", 20, 0.62, 0.70)
    scan(farm, "S2B_B", 10, 0.60, 0.71)
    assert "crop_health_drop" not in farm.rules()
    scan(farm, "S2A_C", 2, 0.58, 0.55)  # tomatoes fell by 0.16
    h = farm.get("/api/crop-health")
    assert [x["scene_id"] for x in h["scans"]] == ["S2A_A", "S2B_B", "S2A_C"]
    alerts = [a for a in farm.open_alerts() if a["rule"] == "crop_health_drop"]
    assert len(alerts) == 1 and "Tomato plot" in alerts[0]["title"] and "30%" in alerts[0]["description"]
    tom = next(z for z in farm.get("/api/state")["zones"] if z["name"] == "Tomato plot")
    assert tom["runtime"]["ndvi"]["mean"] == 0.55 and tom["runtime"]["ndvi"]["change"] == -0.16
    # a cloudy scan does not count; a recovered clear scan clears the alert
    scan(farm, "S2B_D", 1.5, 0.30, 0.20, valid=20)
    farm.advance(1)
    assert {a["rule"] for a in farm.open_alerts()} >= {"crop_health_drop"}
    scan(farm, "S2B_E", 1, 0.59, 0.66)
    farm.advance(15)
    assert "crop_health_drop" not in farm.rules()
    # saving the same scene again replaces it; deleting removes it
    scan(farm, "S2B_E", 1, 0.59, 0.67)
    assert len(farm.get("/api/crop-health")["scans"]) == 5
    assert farm.c.delete("/api/crop-health/S2B_E").status_code == 200
    assert farm.c.delete("/api/crop-health/S2B_E").status_code == 404


def test_scan_validation(farm: Api):
    r = farm.c.post("/api/crop-health", json={"scene_id": "x", "date": farm.s.now, "zones": {"Z-99": {"mean": 0.5}}})
    assert r.status_code == 400 and "Z-99" in r.text
    r = farm.c.post("/api/crop-health", json={"scene_id": "x", "date": farm.s.now, "zones": {}, "farm_mean": 3})
    assert r.status_code == 400


def test_viewers_cannot_save(farm: Api):
    r = farm.c.post("/api/crop-health", json={"scene_id": "x", "date": farm.s.now}, headers={"X-User-Id": "u-viewer"})
    assert r.status_code == 403
