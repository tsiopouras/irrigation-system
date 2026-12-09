"""Several farms in one installation: separation, per-farm device keys, persistence."""

from __future__ import annotations

from .conftest import Api, make_client
from .test_setup import SETUP


def test_farms_are_separate_and_survive_restart(tmp_path):
    path = str(tmp_path / "irrigation.db")
    with make_client(path, backfill_days=0) as c:
        a = Api(c)
        assert [f["id"] for f in a.get("/api/farms")["farms"]] == ["main"]
        fid = a.post("/api/farms", {"name": "Olive farm", "kind": "blank", "timezone": "Europe/Athens"})["id"]
        h = {"X-Farm-Id": fid}
        st = c.get("/api/state", headers=h).json()
        assert st["farm"]["name"] == "Olive farm" and st["farm_ref"] == fid and st["devices"] == []
        assert {f["id"] for f in st["farms"]} == {"main", fid}
        # set the new farm up; the demo farm is untouched
        r = c.post("/api/setup", json=dict(SETUP, name="Olive farm"), headers=h)
        assert r.status_code == 200, r.text
        assert len(c.get("/api/state", headers=h).json()["zones"]) == 2
        assert len(a.get("/api/state")["zones"]) == 7
        # each farm has its own device key, and data goes to the farm the key belongs to
        k_main = a.get("/api/integration")["device_key"]
        k_new = c.get("/api/integration", headers=h).json()["device_key"]
        assert k_main != k_new
        r = c.post("/api/device-api/messages", headers={"X-Device-Key": k_new},
                   json={"device_id": "SM-03", "readings": {"soil_moisture": 33.3}})
        assert r.json()["accepted"] == 1, r.text
        sm3 = next(d for d in c.get("/api/state", headers=h).json()["devices"] if d["id"] == "SM-03")
        assert sm3["runtime"]["value"] == 33.3
        # the demo farm's key is refused for the new farm's real devices (they are not on the demo farm)
        r = c.post("/api/device-api/messages", headers={"X-Device-Key": k_main},
                   json={"device_id": "SM-03", "readings": {"soil_moisture": 10}}).json()
        assert r["accepted"] == 0
        # all farms keep running when the clock moves
        before = c.get("/api/state", headers=h).json()["sim"]["now"]
        for s in c.app.state.registry.all():
            s.advance(120)
        assert c.get("/api/state", headers=h).json()["sim"]["now"] > before
        # live updates per farm
        with c.websocket_connect(f"/api/ws?farm={fid}") as ws:
            assert ws.receive_json()["data"]["farm_ref"] == fid
        a.post("/api/farms", {"name": "Demo copy", "kind": "demo"})
    with make_client(path, backfill_days=0) as c:
        a = Api(c)
        farms = a.get("/api/farms")["farms"]
        assert [f["name"] for f in farms] == ["Green Valley Demo Farm", "Olive farm", "Demo copy"]
        demo2 = next(f for f in farms if f["name"] == "Demo copy")
        assert demo2["is_demo"] and demo2["zones"] == 7
        assert c.get("/api/state", headers={"X-Farm-Id": fid}).json()["farm"]["name"] == "Olive farm"


def test_rename_default_and_delete(tmp_path):
    with make_client(str(tmp_path / "irrigation.db"), backfill_days=0) as c:
        a = Api(c)
        assert a.c.delete("/api/farms/main").status_code == 400
        fid = a.post("/api/farms", {"name": "Second", "kind": "blank"})["id"]
        assert c.put(f"/api/farms/{fid}", json={"name": "Second farm", "default": True}).status_code == 200
        farms = a.get("/api/farms")
        assert farms["default"] == fid and a.get("/api/state")["farm"]["name"] == "Second farm"
        assert c.delete("/api/farms/main").status_code == 200
        assert [f["id"] for f in a.get("/api/farms")["farms"]] == [fid]
        r = c.delete(f"/api/farms/{fid}")
        assert r.status_code == 400 and "last farm" in r.json()["detail"]
        assert c.get("/api/state", headers={"X-Farm-Id": "nope"}).status_code == 404
        viewer = {"X-User-Id": "u-viewer"}
        assert c.post("/api/farms", json={"name": "x"}, headers=viewer).status_code == 403
