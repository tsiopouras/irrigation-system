"""FastAPI application: REST API, WebSocket live state and the built frontend.

Run:  python -m app            (serves API + built frontend on http://localhost:8000)
"""

from __future__ import annotations

import asyncio
from datetime import datetime
import base64
import contextlib
import hmac
import json
import logging
import re
import time
import uuid
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Literal, Optional
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import auth, backup, config, farmsetup
from .accounts import RANK as ACCOUNT_RANK, AccountStore, verify_password
from .connectors import libelium as lb
from .delivery import merge_secrets, recent as delivery_recent
from .connectors import nodes as lbn
from .db import Database
from .engine import monitoring, scenarios
from .engine.controller import ControlError
from .engine.scheduler import describe_repeat
from .models import (
    AutoIrrigation,
    ChannelConfig,
    CropProfile,
    Position,
    Schedule,
    ScheduleRepeat,
    ThresholdOverrides,
    User,
    Zone,
)
from .providers.hardware import integration_status
from .providers.messages import MessageValidationError, normalize_message
from .seed import polygon_area_ha
from .registry import FarmRegistry
from .service import SPEEDS, FarmService

log = logging.getLogger("irrigation")
RANGES = {"1h": 3600, "24h": 86400, "7d": 7 * 86400, "30d": 30 * 86400}
ROLE_RANK = {"viewer": 0, "technician": 1, "manager": 2, "admin": 3}


# ====================================================================== live updates
class Hub:
    """Live-update sockets, each watching one farm."""

    def __init__(self) -> None:
        self.clients: dict[WebSocket, str] = {}
        self.accounts: dict[WebSocket, str] = {}  # signed-in account per socket (accounts mode)
        self.account_store: Optional[AccountStore] = None

    async def send_farm(self, farm_id: str, snapshot: dict[str, Any]) -> None:
        dead = []
        cache: dict[Optional[str], str] = {}
        for ws, fid in list(self.clients.items()):
            if fid != farm_id:
                continue
            aid = self.accounts.get(ws)
            if aid not in cache:
                acc = self.account_store.get(aid) if (aid and self.account_store) else None
                cache[aid] = json.dumps({"type": "state", "data": visible_snapshot(snapshot, acc)})
            try:
                await ws.send_text(cache[aid])
            except Exception:  # noqa: BLE001
                dead.append(ws)
        for ws in dead:
            self.clients.pop(ws, None)


def visible_snapshot(snap: dict[str, Any], acc: Any) -> dict[str, Any]:
    """Only list the farms this account may open."""
    if acc is None:
        return snap
    return {**snap, "farms": [f for f in snap.get("farms", []) if acc.role_for(f["id"])]}


def advance_realtime(service: FarmService, elapsed: float) -> None:
    if not service.running:
        return
    gap = service.realtime_gap()
    if gap > 900:  # the machine slept: jump instead of replaying hours of physics
        service.now = time.time() - 60
        gap = 60
    service.advance(gap if gap > 1 else service.speed * elapsed)


def _fetch_text(url: str, timeout: float = 20) -> str:
    import urllib.request
    req = urllib.request.Request(url, headers={"User-Agent": "smart-irrigation/1.0"})
    with urllib.request.urlopen(req, timeout=timeout) as r:  # noqa: S310 - fixed https address
        return r.read().decode()


async def refresh_weather(service: FarmService, url: str) -> None:
    try:
        text = await asyncio.to_thread(_fetch_text, url)
        service.weather_loaded(text)
    except Exception as exc:  # noqa: BLE001 - network problems are reported, never fatal
        service.weather_loaded(error=f"Forecast not reachable: {exc}")


async def housekeeping(app: FastAPI) -> None:
    registry: FarmRegistry = app.state.registry
    for fid, s in list(registry.services.items()):
        if backup.backup_due(s):
            await asyncio.to_thread(backup.make_backup, registry, fid)
            if fid == registry.default_id:
                await asyncio.to_thread(backup.backup_accounts, registry, app.state.accounts.db)
        if backup.weekly_due(s):
            try:
                backup.send_weekly(s)
            except ValueError as exc:
                s.log_event("report_sent", "Weekly report not sent", str(exc), severity="warning")
                year, week, _ = datetime.fromtimestamp(s.now, s.tz).isocalendar()
                s.db.set_kv("weekly_report_week", f"{year}-{week}")  # tried this week; not again until next


async def tick_loop(app: FastAPI) -> None:
    registry: FarmRegistry = app.state.registry
    hub: Hub = app.state.hub
    last = time.monotonic()
    last_save = last
    weather_tasks: set[asyncio.Task] = set()
    last_housekeeping = last
    while True:
        await asyncio.sleep(config.TICK_SECONDS)
        now = time.monotonic()
        elapsed = min(now - last, 5.0)
        last = now
        for fid, service in list(registry.services.items()):  # every farm keeps running
            try:
                url = service.weather_due()
                if url:
                    t = asyncio.create_task(refresh_weather(service, url))
                    weather_tasks.add(t)
                    t.add_done_callback(weather_tasks.discard)
                advance_realtime(service, elapsed)
                if fid in hub.clients.values():
                    await hub.send_farm(fid, service.snapshot())
            except Exception:  # noqa: BLE001 - keep the loop alive, report the error
                log.exception("Simulation tick failed for farm %s", fid)
        if now - last_housekeeping > 60:  # daily backups and weekly reports
            last_housekeeping = now
            try:
                await housekeeping(app)
            except Exception:  # noqa: BLE001
                log.exception("Housekeeping failed")
        if now - last_save > 30:
            try:
                registry.save_all()
            except Exception:  # noqa: BLE001
                log.exception("Saving state failed")
            last_save = now


def create_app(db_path: Optional[str] = None, autostart: Optional[bool] = None,
               backfill_days: Optional[int] = None) -> FastAPI:
    autostart = config.AUTOSTART if autostart is None else autostart

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        path = Path(db_path or config.DB_PATH)
        if backfill_days is None and not path.exists():
            log.warning("First launch: generating %s days of simulated history (takes a few seconds)…",
                        config.BACKFILL_DAYS)
        registry = FarmRegistry(path, backfill_days=backfill_days, bridges=not config.BROWSER)
        app.state.registry = registry
        app.state.accounts = AccountStore(registry.dir)
        app.state.service = registry.default()  # the default farm (kept for tools and tests)
        app.state.hub = Hub()
        app.state.hub.account_store = app.state.accounts
        task = asyncio.create_task(tick_loop(app)) if autostart else None
        try:
            yield
        finally:
            if task:
                task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await task
            registry.close()
            app.state.accounts.close()

    app = FastAPI(title="Smart Irrigation Platform (demo)", version="0.1.0", lifespan=lifespan)

    @app.exception_handler(ControlError)
    async def _control_error(_: Request, exc: ControlError):
        return JSONResponse(status_code=409, content={"detail": str(exc)})

    @app.exception_handler(ValueError)
    async def _value_error(_: Request, exc: ValueError):
        return JSONResponse(status_code=400, content={"detail": str(exc)})

    @app.exception_handler(KeyError)
    async def _key_error(_: Request, exc: KeyError):
        return JSONResponse(status_code=404, content={"detail": str(exc).strip("'\"")})

    @app.middleware("http")
    async def _sign_in(request: Request, call_next):
        path = request.url.path
        accounts: AccountStore = request.app.state.accounts
        if not auth.is_open(path):
            if accounts.active():
                acc = accounts.account_for(request.cookies.get(auth.COOKIE))
                if acc is None:
                    return JSONResponse(status_code=401, content={"detail": "Sign in required", "code": "login_required"})
                registry: FarmRegistry = request.app.state.registry
                fid = farm_id_of(request) or registry.default_id
                if (fid in registry.services and acc.role_for(fid) is None
                        and not path.startswith(("/api/accounts", "/api/account/", "/api/farms"))):
                    return JSONResponse(status_code=403, content={"detail": "You have no access to this farm",
                                                                  "code": "no_farm_access"})
                request.state.account = acc
            elif auth.enabled():
                if not auth.valid(request.app.state.registry.default().db, request.cookies.get(auth.COOKIE)):
                    return JSONResponse(status_code=401, content={"detail": "Sign in required", "code": "login_required"})
        return await call_next(request)

    register_routes(app)
    mount_frontend(app)
    return app


# ====================================================================== auth (demo)
def farm_id_of(request: Request | WebSocket) -> Optional[str]:
    return request.headers.get("x-farm-id") or request.query_params.get("farm") or None


def svc(request: Request) -> FarmService:
    """The farm this request is about (X-Farm-Id header, ?farm=, or the default farm)."""
    return request.app.state.registry.get(farm_id_of(request))


async def current_user(request: Request, x_user_id: Optional[str] = Header(default=None)) -> User:
    """The signed-in account with its role on this farm; without accounts, the demo user chosen
    in the interface (`X-User-Id`)."""
    acc = getattr(request.state, "account", None)
    if acc is not None:
        fid = farm_id_of(request) or request.app.state.registry.default_id
        role = acc.role_for(fid)
        if role is None:
            raise HTTPException(403, "You have no access to this farm")
        return User(id=acc.id, name=acc.name, role=role, title="Administrator" if acc.is_admin else "")
    s = svc(request)
    user = s.users.get(x_user_id or "u-admin")
    if user is None:
        raise HTTPException(401, "Unknown user")
    return user


def require(role: str):
    async def dep(user: User = Depends(current_user)) -> User:  # async: no thread pool (also runs in Pyodide)
        if ROLE_RANK[user.role] < ROLE_RANK[role]:
            raise HTTPException(403, f"Your role ({user.role}) cannot do this. Requires {role} or higher.")
        return user
    return dep


# ====================================================================== request bodies
class Confirm(BaseModel):
    confirm: bool = False
    reason: str = ""


class StartZone(Confirm):
    duration_min: float = 20
    valve_ids: Optional[list[str]] = None


class ZoneBody(BaseModel):
    name: str = Field(min_length=1, max_length=60)
    crop_id: str
    polygon: Optional[list[list[float]]] = None
    environment: Literal["open_field", "greenhouse"] = "open_field"
    soil_type: str = "Loam"
    daily_water_target_l: Optional[float] = Field(default=None, ge=0)
    thresholds: ThresholdOverrides = Field(default_factory=ThresholdOverrides)
    pressure_min_bar: float = 1.8
    pressure_max_bar: float = 4.2
    notes: str = ""


class DeviceBody(BaseModel):
    name: Optional[str] = Field(default=None, min_length=1, max_length=80)
    zone_id: Optional[str] = None
    clear_zone: bool = False
    auto_zone: bool = False  # put the device in whichever zone its new position falls in
    position: Optional[Position] = None
    source: Optional[Literal["simulated", "external"]] = None
    nominal_flow_lpm: Optional[float] = Field(default=None, gt=0, le=5000)
    capacity_l: Optional[float] = Field(default=None, gt=0, le=50_000_000)
    report_interval_s: Optional[float] = Field(default=None, ge=10, le=86_400)
    install_location: Optional[str] = None
    normal_min: Optional[float] = None
    normal_max: Optional[float] = None
    maintenance_interval_days: Optional[int] = Field(default=None, ge=1, le=3650)
    notes: Optional[str] = None


class ScheduleBody(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    zone_id: str
    valve_ids: list[str] = Field(default_factory=list)
    start_time: str
    duration_min: int = Field(ge=1, le=720)
    repeat: ScheduleRepeat
    enabled: bool = True
    skip_if_rain: bool = False
    rain_skip_mm: float = Field(default=5.0, ge=0, le=200)


class ReportBody(BaseModel):
    kind: Literal["daily", "weekly", "monthly", "custom"]
    start: Optional[float] = None
    end: Optional[float] = None


class FaultBody(BaseModel):
    fault: str
    device_id: Optional[str] = None
    zone_id: Optional[str] = None
    params: dict[str, Any] = Field(default_factory=dict)


class SensorBody(BaseModel):
    value: Optional[float] = None
    clear_value: bool = False
    hold: bool = False
    battery: Optional[float] = Field(default=None, ge=0, le=100)
    connection: Optional[Literal["online", "offline", "intermittent"]] = None


class WeatherBody(BaseModel):
    preset: Optional[str] = None
    temperature: Optional[float] = Field(default=None, ge=-30, le=55)
    humidity: Optional[float] = Field(default=None, ge=0, le=100)
    wind_speed: Optional[float] = Field(default=None, ge=0, le=150)
    clear_overrides: bool = False


class MaintenanceBody(BaseModel):
    kind: str = Field(min_length=1, max_length=80)
    note: str = ""


class ResolveBody(BaseModel):
    note: str = ""


class SimBody(BaseModel):
    action: Literal["start", "pause", "reset", "speed", "advance"]
    speed: Optional[float] = None
    minutes: Optional[float] = Field(default=None, gt=0, le=7 * 24 * 60)


class TankBody(BaseModel):
    level: float = Field(ge=0, le=100)


class LoginBody(BaseModel):
    username: Optional[str] = Field(default=None, max_length=60)
    password: str = Field(max_length=500)


class AccountBody(BaseModel):
    username: str = Field(min_length=2, max_length=40)
    name: str = Field(default="", max_length=80)
    email: str = Field(default="", max_length=120)
    password: str = Field(min_length=1, max_length=200)
    is_admin: bool = False
    access: dict[str, str] = Field(default_factory=dict)


class AccountUpdate(BaseModel):
    name: Optional[str] = Field(default=None, max_length=80)
    email: Optional[str] = Field(default=None, max_length=120)
    password: Optional[str] = Field(default=None, max_length=200)
    is_admin: Optional[bool] = None
    disabled: Optional[bool] = None
    access: Optional[dict[str, str]] = None


class PasswordBody(BaseModel):
    current: str = Field(max_length=200)
    new: str = Field(max_length=200)


class LibeliumNodeBody(BaseModel):
    template: str
    waspmote_id: str = Field(min_length=1, max_length=40, pattern=r"^[^#\s]+$")
    name: str = Field(min_length=1, max_length=80)
    connection: Literal["meshlium", "4g", "wifi", "lorawan", "other"] = "meshlium"
    zone_id: Optional[str] = None
    x: Optional[float] = None
    y: Optional[float] = None

class LibeliumTestBody(BaseModel):
    encoding: Literal["ascii", "binary", "meshlium", "lorawan", "hex"] = "ascii"
    values: dict[str, float] = Field(default_factory=dict)

class LibeliumSettingsBody(BaseModel):
    open_meshlium_endpoint: bool = False


class NewFarmBody(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    kind: Literal["blank", "demo"] = "blank"
    timezone: str = "UTC"


class RenameFarmBody(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    default: bool = False


class BudgetBody(BaseModel):
    month_m3: Optional[float] = Field(default=None, ge=0, le=10_000_000)
    season_m3: Optional[float] = Field(default=None, ge=0, le=100_000_000)


class AckBody(BaseModel):
    ok: bool = True
    position: Optional[Literal["open", "closed"]] = None
    message: str = Field(default="", max_length=300)


class FarmBody(BaseModel):
    name: Optional[str] = Field(default=None, min_length=1, max_length=80)
    timezone: Optional[str] = None


def _need_confirm(body: Confirm) -> None:
    if not body.confirm:
        raise HTTPException(428, "This action changes equipment and must be confirmed (confirm=true).")


def _range(r: str, s: FarmService) -> tuple[float, float]:
    if r not in RANGES:
        raise HTTPException(400, f"range must be one of {list(RANGES)}")
    return s.now - RANGES[r], s.now


HHMM = re.compile(r"^([01]\d|2[0-3]):[0-5]\d$")


def _validate_schedule(s: FarmService, body: ScheduleBody) -> None:
    if body.zone_id not in s.zones:
        raise HTTPException(400, "Unknown zone")
    if not HHMM.match(body.start_time):
        raise HTTPException(400, "Start time must be HH:MM (24-hour)")
    zone_valves = {v.id for v in s.valves() if v.zone_id == body.zone_id}
    bad = [v for v in body.valve_ids if v not in zone_valves]
    if bad:
        raise HTTPException(400, f"Valves {', '.join(bad)} are not in this zone")
    if not zone_valves:
        raise HTTPException(400, "This zone has no valves, so it cannot be scheduled")
    rep = body.repeat
    if rep.type == "weekly" and (not rep.days or any(d not in range(7) for d in rep.days)):
        raise HTTPException(400, "Choose at least one day of the week")
    if rep.type == "interval" and not 1 <= rep.every_days <= 60:
        raise HTTPException(400, "Repeat interval must be 1–60 days")
    if rep.type == "once" and not rep.start_date:
        raise HTTPException(400, "A one-off schedule needs a date")
    if rep.start_date and not re.match(r"^\d{4}-\d{2}-\d{2}$", rep.start_date):
        raise HTTPException(400, "Date must be YYYY-MM-DD")


def _validate_polygon(s: FarmService, poly: list[list[float]]) -> None:
    if len(poly) < 3 or any(len(p) != 2 for p in poly):
        raise HTTPException(400, "A zone boundary needs at least 3 points")
    for x, y in poly:
        if not (0 <= x <= s.farm.width_m and 0 <= y <= s.farm.height_m):
            raise HTTPException(400, "Zone boundary must be inside the farm map")
    if polygon_area_ha(poly) <= 0.001:
        raise HTTPException(400, "Zone boundary has no area")


# ====================================================================== routes
def register_routes(app: FastAPI) -> None:
    # ------------------------------------------------------------ state & live
    @app.get("/api/health")
    async def health(request: Request):
        s = svc(request)
        return {"ok": True, "mode": s.provider.mode, "sim_time": s.now}

    @app.get("/api/state")
    async def state(request: Request):
        return visible_snapshot(svc(request).snapshot(), getattr(request.state, "account", None))

    @app.get("/api/session")
    async def session(request: Request):
        accounts: AccountStore = request.app.state.accounts
        registry: FarmRegistry = request.app.state.registry
        if accounts.active():
            acc = accounts.account_for(request.cookies.get(auth.COOKIE))
            return {"mode": "accounts", "required": True, "signed_in": acc is not None,
                    "account": acc.public() if acc else None,
                    "farms": [f["id"] for f in registry.summary() if acc and acc.role_for(f["id"])],
                    "default": registry.default_id, "browser": config.BROWSER}
        return {"mode": "password" if auth.enabled() else "open", "required": auth.enabled(),
                "signed_in": not auth.enabled() or auth.valid(registry.default().db, request.cookies.get(auth.COOKIE)),
                "account": None, "farms": None, "default": registry.default_id, "browser": config.BROWSER}

    def _set_session(request: Request, res: JSONResponse, token: str) -> None:
        secure = request.url.scheme == "https" or request.headers.get("x-forwarded-proto") == "https"
        res.set_cookie(auth.COOKIE, token, max_age=config.SESSION_DAYS * 86400,
                       httponly=True, samesite="lax", secure=secure, path="/")

    @app.post("/api/login")
    async def login(request: Request, body: LoginBody):
        accounts: AccountStore = request.app.state.accounts
        ip = request.client.host if request.client else "?"
        if accounts.active():
            if auth.too_many_failures(ip):
                raise HTTPException(429, "Too many wrong passwords. Wait ten minutes and try again.")
            acc = accounts.by_username(body.username or "")
            if acc is None or acc.disabled or not verify_password(body.password, acc.password_hash):
                auth.record_failure(ip)
                raise HTTPException(401, "Wrong username or password")
            accounts.touch_login(acc)
            res = JSONResponse({"ok": True, "account": acc.public()})
            _set_session(request, res, accounts.make_token(acc))
            return res
        if not auth.enabled():
            return {"ok": True}
        if auth.too_many_failures(ip):
            raise HTTPException(429, "Too many wrong passwords. Wait ten minutes and try again.")
        if not auth.check_password(ip, body.password):
            raise HTTPException(401, "Wrong password")
        res = JSONResponse({"ok": True})
        _set_session(request, res, auth.make_token(request.app.state.registry.default().db))
        return res

    # ------------------------------------------------------------ accounts
    def _account_admin(request: Request, x_user_id: Optional[str]) -> str:
        """Who may manage accounts: an installation administrator, or (before accounts exist) the
        demo administrator. Returns the name for the audit log."""
        if config.BROWSER:
            raise HTTPException(400, "Accounts need the server version: this copy runs only in your browser")
        acc = getattr(request.state, "account", None)
        if acc is not None:
            if not acc.is_admin:
                raise HTTPException(403, "Only an installation administrator can manage accounts")
            return acc.name
        demo = svc(request).users.get(x_user_id or "u-admin")
        if demo is None or demo.role != "admin":
            raise HTTPException(403, "Only an administrator can manage accounts")
        return demo.name

    @app.get("/api/accounts")
    async def list_accounts(request: Request, x_user_id: Optional[str] = Header(default=None)):
        _account_admin(request, x_user_id)
        return {"accounts": [a.public() for a in request.app.state.accounts.all()],
                "farms": [{"id": f["id"], "name": f["name"]} for f in request.app.state.registry.summary()],
                "roles": list(ACCOUNT_RANK)}

    @app.post("/api/accounts")
    async def create_account(request: Request, body: AccountBody, x_user_id: Optional[str] = Header(default=None)):
        by = _account_admin(request, x_user_id)
        accounts: AccountStore = request.app.state.accounts
        first = not accounts.active()
        acc = accounts.create(body.username, body.name, body.password, body.email, body.is_admin or first,
                              _check_access(request, body.access))
        request.app.state.registry.default().audit(by, "account.create", acc.username, True, acc.name)
        res = JSONResponse({"ok": True, "account": acc.public(), "first": first,
                            "message": f"Account {acc.username} created."})
        if first:  # accounts are on from now: sign the person who created the first one in
            _set_session(request, res, accounts.make_token(acc))
        return res

    @app.put("/api/accounts/{account_id}")
    async def update_account(request: Request, account_id: str, body: AccountUpdate,
                             x_user_id: Optional[str] = Header(default=None)):
        by = _account_admin(request, x_user_id)
        changes = body.model_dump(exclude_none=True)
        if "access" in changes:
            changes["access"] = _check_access(request, changes["access"])
        acc = request.app.state.accounts.update(account_id, **changes)
        request.app.state.registry.default().audit(by, "account.update", acc.username, True,
                                                   ", ".join(k for k in changes if k != "password"))
        return {"ok": True, "account": acc.public()}

    @app.delete("/api/accounts/{account_id}")
    async def delete_account(request: Request, account_id: str, x_user_id: Optional[str] = Header(default=None)):
        by = _account_admin(request, x_user_id)
        request.app.state.accounts.delete(account_id)
        request.app.state.registry.default().audit(by, "account.delete", account_id, True, "")
        return {"ok": True, "message": "Account deleted."}

    @app.post("/api/account/password")
    async def change_own_password(request: Request, body: PasswordBody):
        acc = getattr(request.state, "account", None)
        if acc is None:
            raise HTTPException(400, "Sign in with an account first")
        if not verify_password(body.current, acc.password_hash):
            raise HTTPException(400, "The current password is wrong")
        acc = request.app.state.accounts.update(acc.id, password=body.new)
        res = JSONResponse({"ok": True, "message": "Password changed."})
        _set_session(request, res, request.app.state.accounts.make_token(acc))  # stay signed in here
        return res

    def _check_access(request: Request, access: dict[str, str]) -> dict[str, str]:
        registry: FarmRegistry = request.app.state.registry
        out = {}
        for fid, role in access.items():
            if fid != "*" and fid not in registry.services:
                raise HTTPException(400, f"Unknown farm {fid}")
            if role not in ACCOUNT_RANK:
                raise HTTPException(400, f"Unknown role {role}")
            out[fid] = role
        return out

    @app.post("/api/logout")
    async def logout():
        res = JSONResponse({"ok": True})
        res.delete_cookie(auth.COOKIE, path="/")
        return res

    @app.websocket("/api/ws")
    async def ws_endpoint(ws: WebSocket):
        registry: FarmRegistry = ws.app.state.registry
        accounts: AccountStore = ws.app.state.accounts
        acc = None
        if accounts.active():
            acc = accounts.account_for(ws.cookies.get(auth.COOKIE))
            if acc is None:
                await ws.close(code=4401)
                return
        elif auth.enabled() and not auth.valid(registry.default().db, ws.cookies.get(auth.COOKIE)):
            await ws.close(code=4401)
            return
        fid = ws.query_params.get("farm") or registry.default_id
        if fid not in registry.services:
            fid = registry.default_id
        if acc is not None and acc.role_for(fid) is None:
            await ws.close(code=4403)
            return
        await ws.accept()
        hub: Hub = ws.app.state.hub
        hub.clients[ws] = fid
        try:
            await ws.send_text(json.dumps({"type": "state", "data": registry.get(fid).snapshot()}))
            if acc is not None:
                hub.accounts[ws] = acc.id
            while True:
                await ws.receive_text()  # keep-alive pings from the client
        except WebSocketDisconnect:
            pass
        finally:
            hub.clients.pop(ws, None)
            hub.accounts.pop(ws, None)

    # ------------------------------------------------------------ history
    @app.get("/api/history/devices")
    async def history_devices(request: Request, devices: str, metric: str, range: str = "24h"):
        s = svc(request)
        start, end = _range(range, s)
        ids = [d for d in devices.split(",") if d in s.devices]
        return {"start": start, "end": end, "points": s.history(ids, metric, start, end)}

    @app.get("/api/history/zones")
    async def history_zones(request: Request, range: str = "24h", metric: str = "soil_moisture"):
        s = svc(request)
        start, end = _range(range, s)
        dev_type = {"soil_moisture": "soil_moisture_sensor", "temperature": "temperature_sensor",
                    "humidity": "humidity_sensor"}.get(metric)
        if dev_type is None:
            raise HTTPException(400, "metric must be soil_moisture, temperature or humidity")
        by_zone: dict[str, list[str]] = {}
        for d in s.devices.values():
            if d.type == dev_type and d.zone_id:
                by_zone.setdefault(d.zone_id, []).append(d.id)
        points = s.history([x for ids in by_zone.values() for x in ids], metric, start, end)
        out = []
        for p in points:
            row: dict[str, Any] = {"ts": p["ts"]}
            for zid, ids in by_zone.items():
                vals = [p[i] for i in ids if i in p and (metric != "soil_moisture" or 0 <= p[i] <= 100)]
                if vals:
                    row[zid] = round(sum(vals) / len(vals), 1)
            out.append(row)
        return {"start": start, "end": end, "points": out}

    @app.get("/api/history/usage")
    async def history_usage(request: Request, range: str = "24h"):
        s = svc(request)
        start, end = _range(range, s)
        return {"start": start, "end": end, "points": s.usage_history(start, end)}

    @app.get("/api/history/weather")
    async def history_weather(request: Request, range: str = "24h"):
        s = svc(request)
        start, end = _range(range, s)
        size = max(config.STORE_INTERVAL_SECONDS, (end - start) / 240)
        rows = s.db.query(
            "SELECT CAST(ts / ? AS INTEGER) AS b, AVG(temp) AS t, AVG(humidity) AS h, AVG(wind) AS w, "
            "SUM(rain_mm) AS r FROM weather_history WHERE ts >= ? AND ts <= ? GROUP BY b ORDER BY b",
            (size, start, end))
        return {"start": start, "end": end, "points": [
            {"ts": r["b"] * size, "temperature": round(r["t"], 1), "humidity": round(r["h"]),
             "wind_speed": round(r["w"], 1), "rain_mm": round(r["r"], 2)} for r in rows]}

    @app.get("/api/events")
    async def events(request: Request, limit: int = Query(100, le=1000), zone_id: Optional[str] = None,
                     device_id: Optional[str] = None, type: Optional[str] = None, before: Optional[float] = None):
        return svc(request).events(limit, zone_id, device_id, type, before)

    # ------------------------------------------------------------ devices
    @app.get("/api/devices/{device_id}")
    async def device_detail(request: Request, device_id: str):
        s = svc(request)
        d = s.devices.get(device_id)
        if d is None:
            raise HTTPException(404, "Device not found")
        alerts = [a for a in s.alerts.query(limit=500) if device_id in a.get("device_ids", [])][:50]
        return {
            "device": d.model_dump(),
            "maintenance": s.maintenance(device_id),
            "alerts": alerts,
            "events": s.events(50, device_id=device_id),
            "maintenance_due": (d.last_maintenance_at or d.installed_at) + d.maintenance_interval_days * 86400,
        }

    @app.put("/api/devices/{device_id}")
    async def update_device(request: Request, device_id: str, body: DeviceBody,
                            user: User = Depends(require("manager"))):
        s = svc(request)
        d = s.devices.get(device_id)
        if d is None:
            raise HTTPException(404, "Device not found")
        if body.position is not None:
            p = body.position
            origin = s.farm.geo_origin
            if origin and p.lat is not None and p.lng is not None:
                p.x, p.y = farmsetup.to_local(p.lat, p.lng, origin)
            elif origin:
                p.lat, p.lng = farmsetup.to_geo(p.x, p.y, origin)
            if not (0 <= p.x <= s.farm.width_m and 0 <= p.y <= s.farm.height_m):
                raise HTTPException(400, "Position must be inside the farm map")
            if p.lat is not None and not -90 <= p.lat <= 90 or p.lng is not None and not -180 <= p.lng <= 180:
                raise HTTPException(400, "Latitude must be -90..90 and longitude -180..180")
            d.position = p
            if body.auto_zone:
                new_zone = farmsetup.zone_at(p.x, p.y, s.zones.values())
                if new_zone != d.zone_id:
                    if d.type == "valve" and s.dev_rt[d.id].get("desired") == "open":
                        raise HTTPException(409, "Close the valve before moving it to another zone")
                    d.zone_id = new_zone
        if body.clear_zone:
            if d.type == "valve" and s.dev_rt[d.id].get("desired") == "open":
                raise HTTPException(409, "Close the valve before moving it to another zone")
            d.zone_id = None
        elif body.zone_id is not None:
            if body.zone_id not in s.zones:
                raise HTTPException(400, "Unknown zone")
            if d.type == "valve" and s.dev_rt[d.id].get("desired") == "open":
                raise HTTPException(409, "Close the valve before moving it to another zone")
            d.zone_id = body.zone_id
        for field in ("name", "install_location", "normal_min", "normal_max", "maintenance_interval_days", "notes",
                      "report_interval_s"):
            v = getattr(body, field)
            if v is not None:
                setattr(d, field, v)
        if body.nominal_flow_lpm is not None and d.type == "valve":
            d.nominal_flow_lpm = body.nominal_flow_lpm
        if body.capacity_l is not None and d.type == "tank":
            d.capacity_l = body.capacity_l
        switched = body.source is not None and body.source != d.source
        if switched:
            if d.type == "valve" and s.dev_rt[d.id].get("desired") == "open":
                raise HTTPException(409, "Close the valve before switching between real and simulated")
            d.source = body.source  # type: ignore[assignment]
            if d.source == "external":
                d.comm = "Device API (HTTP)"
                d.report_interval_s = d.report_interval_s or 300
            s.dev_rt[d.id] = s._new_dev_rt(d)
        if d.normal_min is not None and d.normal_max is not None and d.normal_min >= d.normal_max:
            raise HTTPException(400, "Normal minimum must be below the maximum")
        s.persist_config("device", d)
        s.reconfigure()
        s.audit(user.name, "device.update", device_id, True, "")
        s.log_event("config_changed", f"Device updated: {d.name}", f"Changed by {user.name}", device_id=device_id)
        return d.model_dump()

    @app.post("/api/devices")
    async def create_device(request: Request, body: farmsetup.NewDevice, user: User = Depends(require("manager"))):
        s = svc(request)
        if len(s.devices) >= 600:
            raise HTTPException(400, "This farm already has the maximum of 600 devices")
        return farmsetup.add_device(s, body, user.name).model_dump()

    @app.delete("/api/devices/{device_id}")
    async def remove_device(request: Request, device_id: str, user: User = Depends(require("manager"))):
        s = svc(request)
        if device_id not in s.devices:
            raise HTTPException(404, "Device not found")
        farmsetup.delete_device(s, device_id, user.name)
        return {"ok": True, "message": "Device removed."}

    # ------------------------------------------------------------ farms
    @app.get("/api/farms")
    async def farms(request: Request):
        return {"farms": request.app.state.registry.summary(), "default": request.app.state.registry.default_id}

    @app.post("/api/farms")
    async def create_farm(request: Request, body: NewFarmBody, user: User = Depends(require("admin"))):
        registry: FarmRegistry = request.app.state.registry
        if len(registry.services) >= 50:
            raise HTTPException(400, "An installation holds at most 50 farms")
        try:
            ZoneInfo(body.timezone)
        except (ZoneInfoNotFoundError, ValueError):
            raise HTTPException(400, "Unknown timezone (use an IANA name such as Europe/Athens)")
        fid = registry.create(body.name.strip(), body.kind, body.timezone)
        registry.get(fid).audit(user.name, "farm.create", fid, True, body.name)
        acc = getattr(request.state, "account", None)
        if acc is not None and not acc.is_admin and acc.role_for(fid) != "admin":
            request.app.state.accounts.update(acc.id, access={**acc.access, fid: "admin"})
        return {"ok": True, "id": fid, "message": f"{body.name} was added."}

    @app.put("/api/farms/{farm_id}")
    async def rename_farm(request: Request, farm_id: str, body: RenameFarmBody, user: User = Depends(require("admin"))):
        registry: FarmRegistry = request.app.state.registry
        registry.rename(farm_id, body.name.strip())
        if body.default:
            registry.set_default(farm_id)
        return {"ok": True, "message": "Farm updated."}

    @app.delete("/api/farms/{farm_id}")
    async def delete_farm(request: Request, farm_id: str, user: User = Depends(require("admin"))):
        registry: FarmRegistry = request.app.state.registry
        name = registry.get(farm_id).farm.name
        registry.delete(farm_id)
        request.app.state.accounts.forget_farm(farm_id)
        return {"ok": True, "message": f"{name} was deleted."}

    # ------------------------------------------------------------ farm setup
    @app.post("/api/setup")
    async def setup_farm(request: Request, body: farmsetup.SetupBody, user: User = Depends(require("admin"))):
        s = svc(request)
        try:
            ZoneInfo(body.timezone)
        except (ZoneInfoNotFoundError, ValueError):
            raise HTTPException(400, "Unknown timezone (use an IANA name such as Europe/Athens)")
        farm, zones, devices = farmsetup.build(body, s.crops, s.now)
        farmsetup.apply(s, farm, zones, devices, user.name)
        return {"ok": True, "message": f"{farm.name} is set up.", "farm": s.farm.model_dump(),
                "zones": len(zones), "devices": len(devices)}

    @app.post("/api/setup/restore-demo")
    async def restore_demo(request: Request, user: User = Depends(require("admin"))):
        s = svc(request)
        farmsetup.restore_demo(s, user.name)
        return {"ok": True, "message": "The demo farm was restored."}

    # ------------------------------------------------------------ connecting real devices
    @app.get("/api/integration")
    async def integration_info(request: Request, user: User = Depends(require("admin"))):
        s = svc(request)
        real = [d for d in s.devices.values() if d.source == "external"]
        return {
            "device_key": farmsetup.device_key(s),
            "endpoints": {
                "messages": "/api/device-api/messages",
                "commands": "/api/device-api/commands",
                "ack": "/api/device-api/commands/{command_id}/ack",
                "devices": "/api/device-api/devices",
            },
            "real_devices": [{"id": d.id, "name": d.name, "type": d.type,
                              "connection": s.dev_rt[d.id]["connection"],
                              "last_seen": s.dev_rt[d.id]["last_seen"]} for d in real],
            "commands": s.commands_log(30),
        }

    @app.post("/api/integration/rotate-key")
    async def rotate_key(request: Request, user: User = Depends(require("admin"))):
        return {"device_key": farmsetup.rotate_device_key(svc(request), user.name)}

    def device_auth(request: Request, x_device_key: Optional[str], authorization: Optional[str]) -> FarmService:
        """The farm whose device key the request carries (each farm has its own key)."""
        key = x_device_key or (authorization[7:].strip() if authorization and authorization.lower().startswith("bearer ")
                               else None) or request.query_params.get("key")
        if key:
            for s in request.app.state.registry.all():
                if hmac.compare_digest(key.encode(), farmsetup.device_key(s).encode()):
                    return s
        raise HTTPException(401, "Missing or wrong device key (send it in the X-Device-Key header)")

    @app.post("/api/device-api/messages")
    async def device_messages(request: Request, x_device_key: Optional[str] = Header(default=None),
                              authorization: Optional[str] = Header(default=None)):
        s = device_auth(request, x_device_key, authorization)
        try:
            body = await request.json()
        except ValueError:
            raise HTTPException(400, "The body must be JSON")
        items = body.get("messages") if isinstance(body, dict) and "messages" in body else body
        items = items if isinstance(items, list) else [items]
        if len(items) > 500:
            raise HTTPException(413, "Send at most 500 messages per request")
        accepted, rejected, ids = 0, [], []
        for raw in items:
            try:
                msg = farmsetup.external_message(s, raw)
                if s.ingest(msg, raise_errors=True):
                    accepted += 1
                ids.append(msg["device_id"])
            except (ValueError, MessageValidationError) as exc:
                rejected.append({"device_id": raw.get("device_id") if isinstance(raw, dict) else None,
                                 "error": str(exc)})
        if accepted:
            s.after_command()
        return {"accepted": accepted, "rejected": rejected,
                "commands": s.take_commands(sorted(set(ids)))}

    @app.get("/api/device-api/commands")
    async def device_commands(request: Request, device_id: list[str] = Query(default=[]),
                              x_device_key: Optional[str] = Header(default=None),
                              authorization: Optional[str] = Header(default=None)):
        s = device_auth(request, x_device_key, authorization)
        ids = device_id or [d.id for d in s.devices.values() if d.source == "external"]
        return {"commands": s.take_commands(ids)}

    @app.post("/api/device-api/commands/{command_id}/ack")
    async def device_ack(request: Request, command_id: str, body: AckBody,
                         x_device_key: Optional[str] = Header(default=None),
                         authorization: Optional[str] = Header(default=None)):
        s = device_auth(request, x_device_key, authorization)
        return s.ack_command(command_id, body.ok, body.position, body.message)

    @app.get("/api/device-api/devices")
    async def device_list(request: Request, x_device_key: Optional[str] = Header(default=None),
                          authorization: Optional[str] = Header(default=None)):
        s = device_auth(request, x_device_key, authorization)
        return {"devices": [{"id": d.id, "type": d.type, "name": d.name, "zone_id": d.zone_id,
                             "report_interval_s": d.report_interval_s}
                            for d in s.devices.values() if d.source == "external"]}

    # ------------------------------------------------------------ Libelium Waspmote connector
    async def _libelium_in(request: Request, source: str) -> dict[str, Any]:
        s = svc(request)
        body = await request.body()
        if len(body) > 256_000:
            raise HTTPException(413, "Request too large")
        try:
            frames, fmt = lb.parse_request(body, request.headers.get("content-type", ""))
        except lb.FrameError as exc:
            lbn.log_error(s, source, str(exc), body[:300].decode("latin-1"))
            raise HTTPException(400, str(exc))
        out = lbn.ingest_frames(s, frames, f"{source} ({fmt})")
        return {"ok": True, "format": fmt, **out}

    @app.post("/api/connectors/libelium/data")
    async def libelium_data(request: Request, x_device_key: Optional[str] = Header(default=None),
                            authorization: Optional[str] = Header(default=None)):
        """Waspmote frames, Meshlium rows or LoRaWAN uplinks. Key in X-Device-Key, Bearer or ?key=."""
        device_auth(request, x_device_key, authorization)
        return await _libelium_in(request, "HTTP")

    @app.api_route("/getpost_frame_parser.php", methods=["GET", "POST"])
    async def meshlium_compatible(request: Request, x_device_key: Optional[str] = Header(default=None),
                                  authorization: Optional[str] = Header(default=None)):
        """Meshlium-compatible address: Waspmote 4G/WiFi boards send frames here as hex in `frame`."""
        registry: FarmRegistry = request.app.state.registry
        has_key = bool(x_device_key or authorization or request.query_params.get("key"))
        open_farms = [f for f in registry.all() if lbn.settings(f).get("open_meshlium_endpoint")]
        if has_key or not open_farms:
            s = device_auth(request, x_device_key, authorization)
            open_farms = []
        frame = request.query_params.get("frame")
        if frame is None and request.method == "POST":
            form = (await request.body()).decode("latin-1")
            m = re.search(r"(?:^|&)frame=([0-9A-Fa-f]+)", form)
            frame = m.group(1) if m else form.strip()
        if not frame:
            raise HTTPException(400, "Missing frame parameter")
        try:
            frames = lb.parse_frames(lb.decode_text(frame))
        except lb.FrameError as exc:
            if not open_farms:
                lbn.log_error(s, "Meshlium-compatible", str(exc), frame[:300])
            raise HTTPException(400, str(exc))
        if open_farms:  # no key: the farm that registered this Waspmote ID (open address enabled)
            ids = {f.waspmote_id for f in frames}
            match = [f for f in open_farms if ids & {n.waspmote_id for n in lbn.load_nodes(f).values()}]
            if not match:
                raise HTTPException(401, "Unknown Waspmote, or a device key is required")
            s = match[0]
        return lbn.ingest_frames(s, frames, "Meshlium-compatible (hex frame)")

    @app.get("/api/connectors/libelium")
    async def libelium_info(request: Request, user: User = Depends(require("manager"))):
        s = svc(request)
        return {
            "nodes": [n.model_dump() for n in lbn.load_nodes(s).values()],
            "templates": [{"id": k, "title": v["title"], "model": v["model"],
                           "sensors": [{"tag": t, "device_type": d} for t, d, _ in v["sensors"]]}
                          for k, v in lbn.TEMPLATES.items()],
            "tags": {k: {"label": a, "unit": b} for k, (a, b) in lb.TAG_INFO.items()},
            "binary_tags": sorted(lb.TAG_TO_BINARY),
            "log": list(lbn.frame_log(s))[:40],
            "settings": lbn.settings(s),
            "weather_metrics": list(lb.WEATHER_METRICS),
        }

    @app.post("/api/connectors/libelium/nodes")
    async def libelium_add(request: Request, body: LibeliumNodeBody, user: User = Depends(require("manager"))):
        s = svc(request)
        if body.x is not None and body.y is not None:
            x, y = body.x, body.y
        elif body.zone_id in s.zones:
            x, y = farmsetup.centroid(s.zones[body.zone_id].polygon)
        elif body.zone_id:
            raise HTTPException(400, "Unknown zone")
        else:
            x, y = s.farm.width_m / 2, s.farm.height_m / 2
        node = lbn.create_from_template(s, body.template, body.waspmote_id.strip(), body.name.strip(),
                                        body.connection, x, y, user.name)
        return node.model_dump()

    @app.put("/api/connectors/libelium/nodes/{node_id}")
    async def libelium_update(request: Request, node_id: str, body: lbn.LibeliumNode,
                              user: User = Depends(require("manager"))):
        s = svc(request)
        nodes = lbn.load_nodes(s)
        if node_id not in nodes:
            raise HTTPException(404, "Waspmote not found")
        if any(n.waspmote_id == body.waspmote_id and n.id != node_id for n in nodes.values()):
            raise HTTPException(400, f"Another Waspmote already uses the ID '{body.waspmote_id}'")
        for b in body.bindings:
            d = s.devices.get(b.device_id)
            if d is None:
                raise HTTPException(400, f"{b.tag}: unknown device {b.device_id}")
            if d.type == "weather_station" and b.metric not in lb.WEATHER_METRICS:
                raise HTTPException(400, f"{b.tag}: choose what the weather station measures with it")
            if d.type != "weather_station" and d.type not in lb.DEVICE_METRIC:
                raise HTTPException(400, f"{b.tag}: {d.id} cannot take sensor readings")
        node = body.model_copy(update={"id": node_id})
        lbn.save_node(s, node)
        s.audit(user.name, "libelium.node.update", node_id, True, node.waspmote_id)
        s.version += 1
        return node.model_dump()

    @app.delete("/api/connectors/libelium/nodes/{node_id}")
    async def libelium_delete(request: Request, node_id: str, user: User = Depends(require("manager"))):
        s = svc(request)
        if node_id not in lbn.load_nodes(s):
            raise HTTPException(404, "Waspmote not found")
        lbn.delete_node(s, node_id)
        s.audit(user.name, "libelium.node.delete", node_id, True, "")
        s.version += 1
        return {"ok": True, "message": "Waspmote removed. Its devices stay on the map."}

    @app.post("/api/connectors/libelium/nodes/{node_id}/test")
    async def libelium_test(request: Request, node_id: str, body: LibeliumTestBody,
                            user: User = Depends(require("manager"))):
        """Virtual Waspmote: build a real frame with these values and feed it through the same parser."""
        s = svc(request)
        node = lbn.load_nodes(s).get(node_id)
        if node is None:
            raise HTTPException(404, "Waspmote not found")
        fields = lbn.example_fields(node, body.values)
        seq = int(s.now) % 256
        if body.encoding == "meshlium":
            stamp = datetime.fromtimestamp(s.now, ZoneInfo("UTC")).strftime("%Y-%m-%d %H:%M:%S")
            payload = json.dumps(lb.meshlium_rows(node.waspmote_id, fields, seq, stamp)).encode()
            sent, ctype = payload.decode(), "application/json"
        elif body.encoding == "lorawan":
            frame = lb.build_binary(node.waspmote_id, [(t, v) for t, v in fields if t in lb.TAG_TO_BINARY], seq)
            payload = json.dumps({"end_device_ids": {"device_id": node.waspmote_id.lower()},
                                  "uplink_message": {"f_port": 3, "frm_payload": base64.b64encode(frame).decode()}}).encode()
            sent, ctype = payload.decode(), "application/json"
        elif body.encoding == "binary":
            frame = lb.build_binary(node.waspmote_id, [(t, v) for t, v in fields if t in lb.TAG_TO_BINARY], seq)
            payload, sent, ctype = frame, frame.hex().upper(), "application/octet-stream"
        elif body.encoding == "hex":
            frame = lb.build_ascii(node.waspmote_id, fields, seq)
            payload, sent, ctype = frame.hex().upper().encode(), frame.hex().upper(), "text/plain"
        else:
            frame = lb.build_ascii(node.waspmote_id, fields, seq)
            payload, sent, ctype = frame, lb.printable(frame), "application/octet-stream"
        try:
            frames, fmt = lb.parse_request(payload, ctype)
        except lb.FrameError as exc:
            raise HTTPException(400, str(exc))
        out = lbn.ingest_frames(s, frames, f"virtual Waspmote ({fmt})")
        return {"ok": True, "sent": sent, "format": fmt, **out}

    @app.put("/api/connectors/libelium/settings")
    async def libelium_settings(request: Request, body: LibeliumSettingsBody, user: User = Depends(require("admin"))):
        s = svc(request)
        s.db.set_kv("libelium_settings", body.model_dump())
        s.db.commit()
        s.audit(user.name, "libelium.settings", "settings", True, json.dumps(body.model_dump()))
        return body.model_dump()

    @app.post("/api/devices/{device_id}/maintenance")
    async def add_maintenance(request: Request, device_id: str, body: MaintenanceBody,
                              user: User = Depends(require("technician"))):
        return svc(request).add_maintenance(device_id, body.kind, body.note, user.name)

    # ------------------------------------------------------------ control
    @app.post("/api/control/valves/{valve_id}/{action}")
    async def valve_action(request: Request, valve_id: str, action: Literal["open", "close"], body: Confirm,
                           user: User = Depends(require("technician"))):
        _need_confirm(body)
        s = svc(request)
        if action == "open":
            return s.controller.open_valve(valve_id, user.name, body.reason or "manual")
        return s.controller.close_valve(valve_id, user.name, body.reason or "manual")

    @app.post("/api/control/zones/{zone_id}/start")
    async def zone_start(request: Request, zone_id: str, body: StartZone,
                         user: User = Depends(require("technician"))):
        _need_confirm(body)
        return svc(request).controller.start_zone(zone_id, body.duration_min, user.name, valve_ids=body.valve_ids)

    @app.post("/api/control/zones/{zone_id}/{action}")
    async def zone_action(request: Request, zone_id: str, action: Literal["stop", "pause", "resume"], body: Confirm,
                          user: User = Depends(require("technician"))):
        if action != "resume":
            _need_confirm(body)
        c = svc(request).controller
        if action == "stop":
            return c.stop_zone(zone_id, user.name, body.reason or "stopped manually")
        if action == "pause":
            return c.pause_zone(zone_id, user.name)
        return c.resume_zone(zone_id, user.name)

    # ------------------------------------------------------------ alerts & notifications
    @app.get("/api/alerts")
    async def list_alerts(request: Request, status: Optional[str] = None, severity: Optional[str] = None,
                          zone_id: Optional[str] = None, q: Optional[str] = None,
                          since: Optional[float] = None, until: Optional[float] = None,
                          limit: int = Query(200, le=2000)):
        return svc(request).alerts.query(status, severity, zone_id, q, limit, since, until)

    @app.post("/api/alerts/{alert_id}/acknowledge")
    async def ack_alert(request: Request, alert_id: str, user: User = Depends(require("technician"))):
        s = svc(request)
        a = s.alerts.acknowledge(alert_id, user.name, s.now)
        s.after_command()
        return a.model_dump()

    @app.post("/api/alerts/{alert_id}/resolve")
    async def resolve_alert(request: Request, alert_id: str, body: ResolveBody,
                            user: User = Depends(require("technician"))):
        s = svc(request)
        a = s.alerts.get(alert_id)
        if a is None:
            raise HTTPException(404, "Alert not found")
        active = any(c.key == a.key for c in monitoring.evaluate(s))
        res = s.alerts.resolve(alert_id, user.name, s.now, body.note, condition_active=active)
        s.after_command()
        return {**res.model_dump(), "condition_still_active": active}

    @app.post("/api/notifications/read")
    async def read_notifications(request: Request):
        s = svc(request)
        s.notifier.mark_all_read()
        s.version += 1
        return {"ok": True}

    @app.get("/api/notifications")
    async def notifications(request: Request, limit: int = Query(50, le=500)):
        return svc(request).notifier.list(limit)

    # ------------------------------------------------------------ zones & crops
    @app.post("/api/zones")
    async def create_zone(request: Request, body: ZoneBody, user: User = Depends(require("manager"))):
        s = svc(request)
        if body.crop_id not in s.crops:
            raise HTTPException(400, "Unknown crop")
        if not body.polygon:
            raise HTTPException(400, "Draw the zone boundary on the map first")
        _validate_polygon(s, body.polygon)
        z = Zone(id=f"Z-{uuid.uuid4().hex[:5].upper()}", user_created=True,
                 area_ha=polygon_area_ha(body.polygon), **body.model_dump())
        s.zones[z.id] = z
        s.persist_config("zone", z)
        s.reconfigure()
        s.log_event("config_changed", f"Zone created: {z.name}", f"Created by {user.name}", zone_id=z.id)
        s.audit(user.name, "zone.create", z.id, True, z.name)
        return z.model_dump()

    @app.put("/api/zones/{zone_id}")
    async def update_zone(request: Request, zone_id: str, body: ZoneBody, user: User = Depends(require("manager"))):
        s = svc(request)
        z = s.zones.get(zone_id)
        if z is None:
            raise HTTPException(404, "Zone not found")
        if body.crop_id not in s.crops:
            raise HTTPException(400, "Unknown crop")
        th = body.thresholds
        vals = [th.moisture_critical_low, th.moisture_low, th.moisture_target, th.moisture_high]
        if any(v is not None and not 0 <= v <= 100 for v in vals):
            raise HTTPException(400, "Thresholds must be between 0 and 100%")
        data = body.model_dump()
        if body.polygon:
            _validate_polygon(s, body.polygon)
            data["area_ha"] = polygon_area_ha(body.polygon)
        else:
            data.pop("polygon")
        # re-validate so nested models (thresholds) stay models, not plain dicts
        updated = Zone.model_validate({**z.model_dump(), **data})
        s.zones[zone_id] = updated
        eff = s.zone_thresholds(zone_id)
        if not eff["moisture_critical_low"] < eff["moisture_low"] < eff["moisture_target"] < eff["moisture_high"]:
            s.zones[zone_id] = z
            raise HTTPException(400, "Thresholds must satisfy: critical < low < target < high")
        s.persist_config("zone", updated)
        s.reconfigure()
        s.after_command()
        s.log_event("config_changed", f"Zone updated: {updated.name}", f"Changed by {user.name}", zone_id=zone_id)
        s.audit(user.name, "zone.update", zone_id, True, "")
        return updated.model_dump()

    @app.put("/api/zones/{zone_id}/auto")
    async def zone_auto(request: Request, zone_id: str, body: AutoIrrigation, user: User = Depends(require("manager"))):
        s = svc(request)
        z = s.zones.get(zone_id)
        if z is None:
            raise HTTPException(404, "Zone not found")
        for w in body.windows:
            for t in (w.start, w.end):
                if not re.fullmatch(r"([01]\d|2[0-3]):[0-5]\d", t):
                    raise HTTPException(400, "Times must be HH:MM (24-hour)")
        if body.max_duration_min < (body.duration_min if body.mode == "fixed" else 1):
            raise HTTPException(400, "The maximum duration must be at least the fixed duration")
        target = s.zone_thresholds(zone_id)["moisture_target"]
        if body.mode == "to_target" and body.start_below is not None and body.start_below >= target:
            raise HTTPException(400, f"The start level must be below the zone's moisture target ({target:.0f}%)")
        was = z.auto.enabled
        z.auto = body
        s.persist_config("zone", z)
        if body.enabled != was:
            s.log_event("config_changed", f"Automatic irrigation {'on' if body.enabled else 'off'}: {z.name}",
                        f"By {user.name}.", zone_id=zone_id)
        s.audit(user.name, "zone.auto", zone_id, True, json.dumps(body.model_dump())[:400])
        s.after_command()
        return z.model_dump()

    @app.get("/api/water")
    async def water_summary(request: Request, period: str = "month", start: Optional[float] = None,
                            end: Optional[float] = None):
        from .engine import water
        s = svc(request)
        s.flush()
        return water.summary(s, period, start, end)

    @app.get("/api/crop-health")
    async def crop_health(request: Request, limit: int = Query(60, ge=1, le=500)):
        from .engine import crophealth
        s = svc(request)
        return {"scans": crophealth.history(s, limit), "zones": crophealth.zone_trend(s),
                "drop_threshold": crophealth.DROP, "min_valid_pct": crophealth.MIN_VALID_PCT}

    @app.post("/api/crop-health")
    async def crop_health_save(request: Request, body: dict[str, Any], user: User = Depends(require("manager"))):
        from .engine import crophealth
        s = svc(request)
        try:
            scan = crophealth.Scan.model_validate(body)
            data = crophealth.save(s, scan)
        except ValueError as exc:  # includes pydantic's ValidationError
            raise HTTPException(400, str(exc)[:400])
        s.audit(user.name, "crop_health.scan", scan.scene_id, True, f"Satellite crop health saved ({len(scan.zones)} zones)")
        s.after_command()
        return {"ok": True, "scan": data}

    @app.delete("/api/crop-health/{scene_id}")
    async def crop_health_delete(request: Request, scene_id: str, user: User = Depends(require("manager"))):
        from .engine import crophealth
        s = svc(request)
        if not crophealth.delete(s, scene_id):
            raise HTTPException(404, "No such scan")
        s.after_command()
        return {"ok": True}

    @app.put("/api/zones/{zone_id}/budget")
    async def zone_budget(request: Request, zone_id: str, body: BudgetBody, user: User = Depends(require("manager"))):
        s = svc(request)
        z = s.zones.get(zone_id)
        if z is None:
            raise HTTPException(404, "Zone not found")
        z.budget_m3_month, z.budget_m3_season = body.month_m3, body.season_m3
        s.persist_config("zone", z)
        s._budget_cache = None
        s.audit(user.name, "zone.budget", zone_id, True, f"month {body.month_m3} m³, season {body.season_m3} m³")
        s.after_command()
        return z.model_dump()

    @app.delete("/api/zones/{zone_id}")
    async def delete_zone(request: Request, zone_id: str, user: User = Depends(require("manager"))):
        s = svc(request)
        z = s.zones.get(zone_id)
        if z is None:
            raise HTTPException(404, "Zone not found")
        if s.zone_rt[zone_id].get("run") or any(
                s.dev_rt[v.id].get("desired") == "open" for v in s.valves() if v.zone_id == zone_id):
            raise HTTPException(409, "Stop irrigation in this zone before deleting it")
        moved = []
        for d in s.devices.values():
            if d.zone_id == zone_id:
                d.zone_id = None
                s.persist_config("device", d)
                moved.append(d.id)
        removed = [sc.id for sc in s.schedules.values() if sc.zone_id == zone_id]
        for sid in removed:
            del s.schedules[sid]
            s.db.delete_entity("schedule", sid)
        del s.zones[zone_id]
        s.db.delete_entity("zone", zone_id)
        s.db.commit()
        s.reconfigure()
        s.log_event("config_changed", f"Zone deleted: {z.name}",
                    f"Deleted by {user.name}. {len(moved)} devices unassigned, {len(removed)} schedules removed.")
        s.audit(user.name, "zone.delete", zone_id, True, z.name)
        return {"ok": True, "unassigned_devices": moved, "removed_schedules": removed}

    @app.put("/api/crops/{crop_id}")
    async def update_crop(request: Request, crop_id: str, body: CropProfile, user: User = Depends(require("manager"))):
        s = svc(request)
        if not body.moisture_critical_low < body.moisture_low < body.moisture_target < body.moisture_high:
            raise HTTPException(400, "Thresholds must satisfy: critical < low < target < high")
        if body.moisture_critical_low < 0 or body.moisture_high > 100:
            raise HTTPException(400, "Thresholds must be between 0 and 100%")
        crop = body.model_copy(update={"id": crop_id})
        s.crops[crop_id] = crop
        s.persist_config("crop", crop)
        s.reconfigure()
        s.after_command()
        s.log_event("config_changed", f"Crop thresholds updated: {crop.name}", f"Changed by {user.name}")
        s.audit(user.name, "crop.update", crop_id, True, "")
        return crop.model_dump()

    @app.post("/api/crops")
    async def create_crop(request: Request, body: CropProfile, user: User = Depends(require("manager"))):
        s = svc(request)
        cid = re.sub(r"[^a-z0-9]+", "-", body.name.lower()).strip("-") or uuid.uuid4().hex[:6]
        if cid in s.crops:
            raise HTTPException(409, "A crop with this name already exists")
        if not body.moisture_critical_low < body.moisture_low < body.moisture_target < body.moisture_high:
            raise HTTPException(400, "Thresholds must satisfy: critical < low < target < high")
        crop = body.model_copy(update={"id": cid})
        s.crops[cid] = crop
        s.persist_config("crop", crop)
        s.audit(user.name, "crop.create", cid, True, "")
        return crop.model_dump()

    # ------------------------------------------------------------ schedules
    @app.post("/api/schedules")
    async def create_schedule(request: Request, body: ScheduleBody, user: User = Depends(require("manager"))):
        s = svc(request)
        _validate_schedule(s, body)
        sc = Schedule(id=f"S-{uuid.uuid4().hex[:6]}", created_at=s.now, **body.model_dump())
        s.schedules[sc.id] = sc
        s.persist_config("schedule", sc)
        s.log_event("config_changed", f"Schedule created: {sc.name}",
                    f"{describe_repeat(sc)} at {sc.start_time} for {sc.duration_min} min (by {user.name})",
                    zone_id=sc.zone_id)
        s.audit(user.name, "schedule.create", sc.id, True, sc.name)
        s.version += 1
        return sc.model_dump()

    @app.put("/api/schedules/{schedule_id}")
    async def update_schedule(request: Request, schedule_id: str, body: ScheduleBody,
                              user: User = Depends(require("manager"))):
        s = svc(request)
        sc = s.schedules.get(schedule_id)
        if sc is None:
            raise HTTPException(404, "Schedule not found")
        _validate_schedule(s, body)
        updated = Schedule.model_validate({**sc.model_dump(), **body.model_dump()})
        s.schedules[schedule_id] = updated
        s.persist_config("schedule", updated)
        s.log_event("config_changed", f"Schedule updated: {updated.name}", f"Changed by {user.name}",
                    zone_id=updated.zone_id)
        s.audit(user.name, "schedule.update", schedule_id, True, "")
        s.version += 1
        return updated.model_dump()

    @app.post("/api/schedules/{schedule_id}/{action}")
    async def schedule_toggle(request: Request, schedule_id: str, action: Literal["pause", "resume"],
                              user: User = Depends(require("technician"))):
        s = svc(request)
        sc = s.schedules.get(schedule_id)
        if sc is None:
            raise HTTPException(404, "Schedule not found")
        sc.enabled = action == "resume"
        s.persist_config("schedule", sc)
        s.log_event("config_changed", f"Schedule {'resumed' if sc.enabled else 'paused'}: {sc.name}",
                    f"By {user.name}", zone_id=sc.zone_id)
        s.audit(user.name, f"schedule.{action}", schedule_id, True, "")
        s.version += 1
        return sc.model_dump()

    @app.delete("/api/schedules/{schedule_id}")
    async def delete_schedule(request: Request, schedule_id: str, user: User = Depends(require("manager"))):
        s = svc(request)
        sc = s.schedules.pop(schedule_id, None)
        if sc is None:
            raise HTTPException(404, "Schedule not found")
        s.db.delete_entity("schedule", schedule_id)
        s.db.commit()
        s.log_event("config_changed", f"Schedule deleted: {sc.name}", f"By {user.name}", zone_id=sc.zone_id)
        s.audit(user.name, "schedule.delete", schedule_id, True, sc.name)
        s.version += 1
        return {"ok": True}

    # ------------------------------------------------------------ reports
    @app.post("/api/reports")
    async def create_report(request: Request, body: ReportBody, user: User = Depends(current_user)):
        return svc(request).reporting.generate(body.kind, body.start, body.end, user.name)

    @app.get("/api/reports")
    async def list_reports(request: Request):
        return svc(request).reporting.list()

    @app.get("/api/reports/{report_id}")
    async def get_report(request: Request, report_id: str):
        r = svc(request).reporting.get(report_id)
        if r is None:
            raise HTTPException(404, "Report not found")
        return r

    @app.delete("/api/reports/{report_id}")
    async def delete_report(request: Request, report_id: str, user: User = Depends(require("manager"))):
        svc(request).reporting.delete(report_id)
        return {"ok": True}

    @app.get("/api/reports/{report_id}/export.{fmt}")
    async def export_report(request: Request, report_id: str, fmt: Literal["csv", "pdf"]):
        s = svc(request)
        r = s.reporting.get(report_id)
        if r is None:
            raise HTTPException(404, "Report not found")
        name = s.reporting.filename(r, fmt)
        headers = {"Content-Disposition": f'attachment; filename="{name}"'}
        if fmt == "csv":
            return Response(s.reporting.to_csv(r), media_type="text/csv", headers=headers)
        return Response(s.reporting.to_pdf(r), media_type="application/pdf", headers=headers)

    # ------------------------------------------------------------ settings & config
    @app.get("/api/settings")
    async def get_settings(request: Request):
        s = svc(request)
        from .service import public_settings
        return {"settings": public_settings(s.settings), "channels": s.notifier.describe(), "farm": s.farm.model_dump(),
                "deliveries": delivery_recent(s.db, 25), "browser": config.BROWSER}

    @app.put("/api/settings")
    async def put_settings(request: Request, body: dict[str, Any], user: User = Depends(require("admin"))):
        s = svc(request)
        merged = {**s.settings.model_dump(), **body}
        if "notification_channels" in body:
            old = s.settings.model_dump()["notification_channels"]
            new_ch = {}
            for k, v in body["notification_channels"].items():
                cfg = ChannelConfig.model_validate({**old.get(k, {}), **v})
                cfg.config = merge_secrets(cfg.config, (old.get(k) or {}).get("config") or {})
                new_ch[k] = cfg.model_dump()
            merged["notification_channels"] = {**old, **new_ch}
        from .models import Settings
        if "mqtt" in body and isinstance(body["mqtt"], dict) and body["mqtt"].get("password") == "••••••••":
            merged["mqtt"] = {**merged["mqtt"], "password": s.settings.mqtt.password}
        new = Settings.model_validate(merged)
        for conn in new.modbus:
            for ref in [r.device_id for r in conn.registers] + [v.device_id for v in conn.valves]:
                d = s.devices.get(ref)
                if d is None or d.source != "external":
                    raise HTTPException(400, f"{conn.name}: {ref} must be a real device on the map")
        if not 0 < new.low_battery_critical < new.low_battery_warning <= 100:
            raise HTTPException(400, "Battery thresholds must satisfy 0 < critical < warning ≤ 100")
        if min(new.water_price_per_m3, new.pump_kwh_per_m3, new.electricity_price_per_kwh) < 0:
            raise HTTPException(400, "Prices cannot be negative")
        if not re.fullmatch(r"(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])", new.season_start):
            raise HTTPException(400, "The season start is MM-DD, e.g. 03-01")
        s._budget_cache = None
        s.settings = new
        s.save_settings()
        if "mqtt" in body or "modbus" in body:
            s.start_bridges()  # reconnect with the new settings
        if "weather_source" in body:  # fetch (or drop) the real forecast now
            s.weather.last_attempt = 0.0
            if new.weather_source == "simulated":
                s.weather.forget()
        s.log_event("config_changed", "Settings updated", f"By {user.name}")
        safe = {k: v for k, v in body.items() if k != "notification_channels"}
        s.audit(user.name, "settings.update", "settings", True, json.dumps(safe)[:500] if safe else "notification channels")
        s.version += 1
        from .service import public_settings
        return public_settings(s.settings)

    # ------------------------------------------------------------ backups & weekly report
    @app.get("/api/backups")
    async def backups(request: Request, user: User = Depends(require("admin"))):
        registry: FarmRegistry = request.app.state.registry
        s = svc(request)
        fid = s.farm_ref
        return {"backups": [] if config.BROWSER else backup.list_backups(registry, fid),
                "last_backup": s.db.get_kv("last_backup"), "keep": backup.KEEP, "browser": config.BROWSER}

    @app.post("/api/backups")
    async def make_backup_now(request: Request, user: User = Depends(require("admin"))):
        if config.BROWSER:
            raise HTTPException(400, "Backups are made by the server version")
        s = svc(request)
        b = await asyncio.to_thread(backup.make_backup, request.app.state.registry, s.farm_ref, f"by {user.name}")
        s.audit(user.name, "backup.create", b["name"], True, "")
        return {"ok": True, "message": f"Backup {b['name']} made.", "backup": b}

    @app.get("/api/backups/{name}")
    async def download_backup(request: Request, name: str, user: User = Depends(require("admin"))):
        s = svc(request)
        p = backup.backup_file(request.app.state.registry, s.farm_ref, name)
        if p is None:
            raise HTTPException(404, "Backup not found")
        s.audit(user.name, "backup.download", name, True, "")
        return FileResponse(p, media_type="application/octet-stream", filename=name)

    @app.post("/api/reports/weekly/send")
    async def send_weekly_now(request: Request, user: User = Depends(require("admin"))):
        if config.BROWSER:
            raise HTTPException(400, "Email needs the server version")
        s = svc(request)
        to = backup.send_weekly(s, user.name)
        return {"ok": True, "message": f"Weekly report sent to {to}."}

    @app.get("/api/connectors/status")
    async def connectors_status(request: Request, user: User = Depends(require("manager"))):
        s = svc(request)
        prefix = s.settings.mqtt.topic_prefix.strip() or f"irrigation/{s.farm_ref}"
        return {**s.bridge_status(), "mqtt_prefix": prefix}

    @app.post("/api/notifications/test/{channel}")
    async def test_channel(request: Request, channel: str, user: User = Depends(require("admin"))):
        s = svc(request)
        result = s.notifier.send_test(channel) if config.BROWSER else await asyncio.to_thread(s.notifier.send_test, channel)
        s.audit(user.name, "notifications.test", channel, True, result)
        return {"ok": True, "message": f"Test message {result}."}

    @app.put("/api/farm")
    async def put_farm(request: Request, body: FarmBody, user: User = Depends(require("admin"))):
        s = svc(request)
        if body.timezone:
            try:
                ZoneInfo(body.timezone)
            except (ZoneInfoNotFoundError, ValueError):
                raise HTTPException(400, "Unknown timezone (use an IANA name such as Europe/Athens)")
            s.farm.timezone = body.timezone
            s.tz = ZoneInfo(body.timezone)
            s.weather.set_timezone(body.timezone)
        if body.name:
            s.farm.name = body.name
        s.persist_config("farm", s.farm)
        s.log_event("config_changed", "Farm settings updated", f"By {user.name}")
        s.version += 1
        return s.farm.model_dump()

    @app.get("/api/integrations")
    async def integrations(request: Request):
        s = svc(request)
        return {
            "active_provider": s.provider.describe(),
            "weather_provider": s.weather.describe(),
            "adapters": integration_status(),
            "notification_channels": s.notifier.describe(),
        }

    @app.post("/api/ingest/validate")
    async def ingest_validate(request: Request, body: dict[str, Any]):
        """Validate/normalise a device message without applying it (for integration testing)."""
        s = svc(request)
        try:
            msg = normalize_message(body, {d.id: d.type for d in s.devices.values()}, s.now + 10 ** 9)
        except MessageValidationError as exc:
            raise HTTPException(422, str(exc))
        return {"valid": True, "normalized": msg.model_dump()}

    @app.post("/api/ingest")
    async def ingest(request: Request):
        s = svc(request)
        raise HTTPException(409, "Send real device data to /api/device-api/messages with the farm's device key. "
                                 f"Simulated devices are played by '{s.provider.name}'.")

    @app.get("/api/audit")
    async def audit(request: Request, limit: int = Query(100, le=1000), user: User = Depends(require("manager"))):
        rows = svc(request).db.query("SELECT * FROM audit_log ORDER BY id DESC LIMIT ?", (limit,))
        return [dict(r) for r in rows]

    # ------------------------------------------------------------ admin / testing
    @app.get("/api/admin/catalog")
    async def admin_catalog(request: Request):
        return {
            "scenarios": scenarios.catalog(svc(request)),
            "alert_tests": [{"id": k, "title": v["title"], "severity": v["severity"]}
                            for k, v in scenarios.ALERT_TESTS.items()],
            "speeds": SPEEDS,
            "weather_presets": ["normal", "light_rain", "heavy_rain", "stop_rain", "drought", "heat", "cold",
                                "high_humidity", "strong_wind", "rain_forecast", "clear_forecast", "change_forecast"],
        }

    @app.get("/api/admin/truth")
    async def admin_truth(request: Request, user: User = Depends(require("admin"))):
        return svc(request).provider.truth()

    @app.post("/api/admin/sim")
    async def admin_sim(request: Request, body: SimBody, user: User = Depends(require("admin"))):
        s = svc(request)
        msg = ""
        if body.action == "start":
            s.running = True
            msg = "Simulation running"
        elif body.action == "pause":
            s.running = False
            msg = "Simulation paused"
        elif body.action == "reset":
            s.reset_simulation(user.name)
            msg = "Simulation reset to normal operation. Configuration and history were kept."
        elif body.action == "speed":
            if body.speed is None:
                raise HTTPException(400, "speed is required")
            s.set_speed(body.speed)
            msg = f"Simulation speed set to {body.speed:g}×"
        elif body.action == "advance":
            if not body.minutes:
                raise HTTPException(400, "minutes is required")
            if any(d.source == "external" for d in s.devices.values()):
                raise HTTPException(400, "The clock runs at real time (1×) while the farm has real devices.")
            s.advance(body.minutes * 60)
            s.save_state()
            msg = f"Simulation advanced by {body.minutes:g} minutes"
        if body.action != "reset":
            s.log_event("sim_control", msg, f"By {user.name}")
        s.audit(user.name, f"admin.sim.{body.action}", "simulation", True, msg)
        s.version += 1
        return {"ok": True, "message": msg}

    @app.post("/api/admin/faults")
    async def admin_fault(request: Request, body: FaultBody, user: User = Depends(require("admin"))):
        s = svc(request)
        msg = s.provider.inject_fault(body.zone_id if body.fault == "pipe_blockage" else body.device_id,
                                      body.fault, body.params)
        if body.device_id and body.device_id in s.dev_rt:
            s.dev_rt[body.device_id]["skip_jump"] = body.fault not in ("incorrect", "malfunction")
        s.log_event("fault_injected", "Simulated fault injected", msg,
                    zone_id=body.zone_id or (s.devices[body.device_id].zone_id if body.device_id in s.devices else None),
                    device_id=body.device_id, data={"fault": body.fault, "by": user.name})
        s.audit(user.name, "admin.fault", body.device_id or body.zone_id or "system", True, msg)
        s.apply_now([body.device_id] if body.device_id else None)
        if body.fault in ("stuck_closed", "no_response", "high_flow") and s.dev_rt[body.device_id].get("desired") != "open":
            msg += ". Open the valve to see the effect."
        elif body.fault == "pipe_blockage" and not s.zone_rt.get(body.zone_id or "", {}).get("run"):
            msg += ". Start irrigating the zone to see the effect."
        return {"ok": True, "message": msg}

    @app.post("/api/admin/faults/clear")
    async def admin_clear_fault(request: Request, body: FaultBody, user: User = Depends(require("admin"))):
        s = svc(request)
        s.provider.clear_fault(body.zone_id if body.fault == "pipe_blockage" else body.device_id, body.fault)
        if body.device_id in s.provider.dev_state:
            s.provider.dev_state[body.device_id]["last_report"] = 0.0
            s.dev_rt[body.device_id]["skip_jump"] = True
        s.log_event("fault_cleared", "Simulated fault cleared", f"{body.fault} on {body.device_id or body.zone_id or 'system'}",
                    device_id=body.device_id, data={"by": user.name})
        s.apply_now([])
        return {"ok": True, "message": "Fault cleared. Alerts resolve once readings return to normal."}

    @app.post("/api/admin/faults/reset")
    async def admin_reset_faults(request: Request, user: User = Depends(require("admin"))):
        s = svc(request)
        s.provider.clear_all_faults()
        for did, st in s.provider.dev_state.items():
            st["last_report"] = 0.0
            s.dev_rt[did]["skip_jump"] = True
        s.log_event("fault_cleared", "All simulated faults cleared", f"By {user.name}")
        s.audit(user.name, "admin.faults.reset", "all", True, "")
        s.apply_now([])
        return {"ok": True, "message": "All simulated faults cleared. Alerts resolve as readings return to normal."}

    @app.post("/api/admin/sensors/{device_id}")
    async def admin_sensor(request: Request, device_id: str, body: SensorBody, user: User = Depends(require("admin"))):
        s = svc(request)
        if device_id not in s.devices:
            raise HTTPException(404, "Device not found")
        msgs = []
        if body.value is not None or body.clear_value:
            msgs.append(s.admin_set_sensor(device_id, None if body.clear_value else body.value, body.hold, user.name))
        if s.devices[device_id].source != "simulated":
            raise HTTPException(400, "This is a real device: its readings come from the device itself")
        if body.battery is not None:
            s.provider.set_battery(device_id, body.battery)
            msgs.append(f"Battery set to {body.battery:.0f}%")
        if body.connection is not None:
            s.provider.set_connection(device_id, body.connection)
            s.provider.dev_state[device_id]["last_report"] = 0.0
            msgs.append(f"Connection set to {body.connection}")
        if not msgs:
            raise HTTPException(400, "Nothing to change")
        text = "; ".join(msgs)
        s.log_event("admin_change", f"Simulated device changed: {s.devices[device_id].name}", text,
                    device_id=device_id, zone_id=s.devices[device_id].zone_id, data={"by": user.name})
        s.audit(user.name, "admin.device", device_id, True, text)
        s.apply_now([device_id])
        return {"ok": True, "message": text}

    @app.post("/api/admin/weather")
    async def admin_weather(request: Request, body: WeatherBody, user: User = Depends(require("admin"))):
        s = svc(request)
        msgs = []
        if body.preset:
            msgs.append(s.weather.apply_preset(body.preset, s.now))
        if body.clear_overrides:
            s.weather.overrides = {}
            msgs.append("Weather overrides cleared")
        for field in ("temperature", "humidity", "wind_speed"):
            v = getattr(body, field)
            if v is not None:
                s.weather.set_override(field, v)
                msgs.append(f"{field.replace('_', ' ').capitalize()} fixed at {v:g}")
        if not msgs:
            raise HTTPException(400, "Nothing to change")
        text = "; ".join(msgs)
        for ev in s.weather.update(s.now, 0) or []:
            s._weather_event(ev)  # e.g. rain starting must still raise "rainfall detected"
        s.log_event("weather_changed", "Simulated weather changed", text, device_id=s.weather_station_id(),
                    data={"by": user.name})
        s.audit(user.name, "admin.weather", "weather", True, text)
        s.apply_now([])
        return {"ok": True, "message": text}

    @app.post("/api/admin/tank")
    async def admin_tank(request: Request, body: TankBody, user: User = Depends(require("admin"))):
        s = svc(request)
        s.provider.set_tank_level(body.level)
        s.log_event("admin_change", "Simulated tank level changed", f"Set to {body.level:.0f}%", device_id=s.tank_id())
        s.apply_now([])
        return {"ok": True, "message": f"Tank level set to {body.level:.0f}%"}

    @app.post("/api/admin/scenarios/{scenario_id}")
    async def admin_scenario(request: Request, scenario_id: str, user: User = Depends(require("admin"))):
        return {"ok": True, "message": scenarios.apply_scenario(svc(request), scenario_id, user.name)}

    @app.post("/api/admin/alert-tests/{test_id}")
    async def admin_alert_test(request: Request, test_id: str, user: User = Depends(require("admin"))):
        return {"ok": True, "message": scenarios.trigger_alert_test(svc(request), test_id, user.name)}

    @app.post("/api/admin/clear-history")
    async def admin_clear_history(request: Request, user: User = Depends(require("admin"))):
        s = svc(request)
        s.db.clear_history()
        s.alerts.load()
        s.usage_hours = {}
        s.events_recent.clear()
        s.log_event("admin_change", "History cleared", f"Readings, events, alerts and reports deleted by {user.name}. "
                    "Configuration was kept.")
        s.version += 1
        return {"ok": True, "message": "History cleared. Configuration was kept."}


def mount_frontend(app: FastAPI) -> None:
    dist = Path(config.FRONTEND_DIST)
    if not (dist / "index.html").exists():
        @app.get("/")
        async def no_frontend():
            return JSONResponse({"message": "API is running. Build the frontend (cd frontend && npm run build) "
                                            "or run the Vite dev server on http://localhost:5173."})
        return
    if (dist / "assets").exists():
        app.mount("/assets", StaticFiles(directory=dist / "assets"), name="assets")

    @app.get("/{path:path}")
    async def spa(path: str):
        if path.startswith("api/"):
            raise HTTPException(404, "Not found")
        f = dist / path
        if path and f.is_file() and dist in f.resolve().parents:
            return FileResponse(f)
        return FileResponse(dist / "index.html")


app = create_app()
