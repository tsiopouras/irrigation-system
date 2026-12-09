"""User accounts: first administrator, sign-in, roles per farm, password changes."""

from __future__ import annotations

from app.accounts import hash_password, verify_password

from .conftest import make_client


def test_password_hashing():
    h = hash_password("olive-grove-77")
    assert h.startswith("pbkdf2_sha256$") and "olive-grove-77" not in h
    assert verify_password("olive-grove-77", h) and not verify_password("olive-grove-78", h)


def test_accounts_switch_on_with_the_first_admin(tmp_path):
    with make_client(str(tmp_path / "irrigation.db"), backfill_days=0) as c:
        assert c.get("/api/session").json()["mode"] == "open"
        # a viewer (demo user) may not create accounts
        r = c.post("/api/accounts", json={"username": "maria", "password": "olive-grove-77"}, headers={"X-User-Id": "u-viewer"})
        assert r.status_code == 403
        assert c.post("/api/accounts", json={"username": "maria", "password": "short"}).status_code == 400
        r = c.post("/api/accounts", json={"username": "Maria", "name": "Maria P.", "password": "olive-grove-77"})
        assert r.status_code == 200 and r.json()["first"] and r.json()["account"]["is_admin"]
        # the creator is signed in; everyone else now has to sign in
        s = c.get("/api/session").json()
        assert s["mode"] == "accounts" and s["signed_in"] and s["account"]["username"] == "maria"
        assert c.get("/api/state").status_code == 200
        c.cookies.clear()
        assert c.get("/api/state").status_code == 401
        assert c.get("/api/state", headers={"X-User-Id": "u-admin"}).status_code == 401  # demo switching is off
        assert c.post("/api/login", json={"username": "maria", "password": "nope-nope-1"}).status_code == 401
        assert c.post("/api/login", json={"username": "MARIA", "password": "olive-grove-77"}).status_code == 200
        st = c.get("/api/state").json()
        assert st["farm"]["name"]
        # actions are recorded under the account's name
        c.post("/api/control/valves/V-19/open", json={"confirm": True})
        audit = c.get("/api/audit").json()
        assert any(a["user_id"] == "Maria P." and a["action"] == "valve.open" for a in audit)


def test_roles_per_farm(tmp_path):
    with make_client(str(tmp_path / "irrigation.db"), backfill_days=0) as c:
        c.post("/api/accounts", json={"username": "owner", "password": "owner-pass-1"})
        second = c.post("/api/farms", json={"name": "Second", "kind": "blank"}).json()["id"]
        r = c.post("/api/accounts", json={"username": "nikos", "name": "Nikos", "password": "nikos-pass-1",
                                          "access": {"main": "technician"}})
        assert r.status_code == 200, r.text
        nikos = r.json()["account"]["id"]
        r = c.post("/api/accounts", json={"username": "eleni", "password": "eleni-pass-1", "access": {"*": "viewer"}})
        assert r.status_code == 200
        c.cookies.clear()
        c.post("/api/login", json={"username": "nikos", "password": "nikos-pass-1"})
        s = c.get("/api/session").json()
        assert s["farms"] == ["main"]
        st = c.get("/api/state").json()
        assert [f["id"] for f in st["farms"]] == ["main"]  # other farms are not listed
        assert c.get("/api/state", headers={"X-Farm-Id": second}).status_code == 403
        assert c.post("/api/control/valves/V-19/open", json={"confirm": True}).status_code == 200  # technician
        assert c.put("/api/settings", json={"offline_after_min": 9}).status_code == 403  # needs admin
        assert c.get("/api/accounts").status_code == 403
        with c.websocket_connect("/api/ws") as ws:
            assert ws.receive_json()["data"]["farm_ref"] == "main"
        c.cookies.clear()
        c.post("/api/login", json={"username": "eleni", "password": "eleni-pass-1"})
        assert c.get("/api/state", headers={"X-Farm-Id": second}).status_code == 200  # "*" covers every farm
        assert c.post("/api/control/valves/V-19/open", json={"confirm": True}).status_code == 403  # viewer
        # the administrator gives Nikos the second farm too, then disables him
        c.cookies.clear()
        c.post("/api/login", json={"username": "owner", "password": "owner-pass-1"})
        c.put(f"/api/accounts/{nikos}", json={"access": {"main": "technician", second: "manager"}})
        c.cookies.clear()
        c.post("/api/login", json={"username": "nikos", "password": "nikos-pass-1"})
        assert c.get("/api/state", headers={"X-Farm-Id": second}).status_code == 200
        c.cookies.clear()
        c.post("/api/login", json={"username": "owner", "password": "owner-pass-1"})
        c.put(f"/api/accounts/{nikos}", json={"disabled": True})
        c.cookies.clear()
        assert c.post("/api/login", json={"username": "nikos", "password": "nikos-pass-1"}).status_code == 401


def test_password_change_and_last_admin(tmp_path):
    with make_client(str(tmp_path / "irrigation.db"), backfill_days=0) as c:
        owner = c.post("/api/accounts", json={"username": "owner", "password": "owner-pass-1"}).json()["account"]["id"]
        old_cookie = c.cookies.get("irr_session")
        assert c.post("/api/account/password", json={"current": "wrong", "new": "owner-pass-2"}).status_code == 400
        assert c.post("/api/account/password", json={"current": "owner-pass-1", "new": "owner-pass-2"}).status_code == 200
        assert c.get("/api/state").status_code == 200  # still signed in here
        c.cookies.clear()
        c.cookies.set("irr_session", old_cookie)
        assert c.get("/api/state").status_code == 401  # the old session ended with the password change
        c.cookies.clear()
        c.post("/api/login", json={"username": "owner", "password": "owner-pass-2"})
        r = c.delete(f"/api/accounts/{owner}")
        assert r.status_code == 400 and "administrator" in r.json()["detail"]
        assert c.put(f"/api/accounts/{owner}", json={"is_admin": False}).status_code == 400
