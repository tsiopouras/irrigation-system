"""Run the platform inside a web browser (Pyodide / WebAssembly).

The same FastAPI application, services and simulation as the server, without a network:
requests from the web interface are passed straight to the ASGI app, and the page calls
`tick()` once a second to move the simulation clock, exactly like `main.tick_loop`.

Used by the self-contained artifact build (frontend `npm run build:live`).
"""

from __future__ import annotations

import json
import os
from typing import Any, Optional

os.environ.setdefault("IRRIGATION_SQLITE_WAL", "0")  # the browser file system has no shared memory
os.environ.setdefault("IRRIGATION_FRONTEND_DIST", "/nonexistent")
os.environ.setdefault("IRRIGATION_BROWSER", "1")

from .db import Database  # noqa: E402
from .main import Hub, advance_realtime, create_app  # noqa: E402
from .registry import FarmRegistry  # noqa: E402
from .accounts import AccountStore  # noqa: E402
from .service import FarmService  # noqa: E402


class BrowserRuntime:
    def __init__(self, db_path: str, backfill_days: Optional[int] = None) -> None:
        self.app = create_app(db_path=db_path, autostart=False, backfill_days=backfill_days)
        # what the lifespan handler does on the server; farms added later get 3 days of history
        self.registry = FarmRegistry(db_path, backfill_days=backfill_days, extra_backfill_days=3)
        self.app.state.registry = self.registry
        self.app.state.accounts = AccountStore(self.registry.dir)
        self.app.state.service = self.registry.default()
        self.app.state.hub = Hub()
        self.app.state.hub.account_store = self.app.state.accounts

    def _farm(self, farm: str) -> FarmService:
        return self.registry.services.get(farm) or self.registry.default()

    async def request(self, method: str, url: str, body: str = "", user: str = "u-admin", farm: str = "") -> str:
        """Handle one API call. Returns JSON: {"status": int, "body": str}."""
        path, _, query = url.partition("?")
        payload = body.encode() if body else b""
        headers = [(b"content-type", b"application/json"), (b"x-user-id", user.encode()),
                   (b"content-length", str(len(payload)).encode()), (b"host", b"browser")]
        if farm and farm in self.registry.services:
            headers.append((b"x-farm-id", farm.encode()))
        scope: dict[str, Any] = {
            "type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1",
            "method": method.upper(), "scheme": "http", "path": path, "raw_path": path.encode(),
            "root_path": "", "query_string": query.encode(), "headers": headers,
            "client": ("browser", 0), "server": ("browser", 80), "state": {},
        }
        inbox = [{"type": "http.request", "body": payload, "more_body": False}]
        status = 500
        chunks: list[bytes] = []

        async def receive() -> dict[str, Any]:
            return inbox.pop(0) if inbox else {"type": "http.disconnect"}

        async def send(message: dict[str, Any]) -> None:
            nonlocal status
            if message["type"] == "http.response.start":
                status = message["status"]
            elif message["type"] == "http.response.body":
                chunks.append(message.get("body", b""))

        await self.app(scope, receive, send)
        return json.dumps({"status": status, "body": b"".join(chunks).decode("utf-8", "replace")})

    def tick(self, real_seconds: float, farm: str = "") -> str:
        """Advance the farm on screen by the real time that passed; return its snapshot as JSON.
        Other farms catch up when they are opened (farms on real time) or continue where they were."""
        s = self._farm(farm)
        advance_realtime(s, min(max(real_seconds, 0.0), 5.0))
        return json.dumps(s.snapshot())

    def weather_due(self, farm: str = "") -> str:
        """The forecast address the page should fetch for this farm now ('' when not due)."""
        return self._farm(farm).weather_due() or ""

    def weather_loaded(self, farm: str, text: str, error: str = "") -> None:
        self._farm(farm).weather_loaded(text or None, error)

    def snapshot(self, farm: str = "") -> str:
        return json.dumps(self._farm(farm).snapshot())

    def save(self) -> None:
        """Write every farm's state so the database files can be stored by the page."""
        self.registry.save_all()
        for s in self.registry.all():
            s.db.commit()

    def files(self) -> str:
        """The farm list file and every farm database, for the page to store."""
        return json.dumps({"index": str(self.registry.index_path), "farms": self.registry.file_list()})
