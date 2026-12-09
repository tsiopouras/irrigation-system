"""Run the platform inside a web browser (Pyodide / WebAssembly).

The same FastAPI application, services and simulation as the server, without a network:
requests from the web interface are passed straight to the ASGI app, and the page calls
`tick()` once a second to move the simulation clock, exactly like `main.tick_loop`.

Used by the self-contained artifact build (frontend `npm run build:live`).
"""

from __future__ import annotations

import json
import time
import os
from typing import Any, Optional

os.environ.setdefault("IRRIGATION_SQLITE_WAL", "0")  # the browser file system has no shared memory
os.environ.setdefault("IRRIGATION_FRONTEND_DIST", "/nonexistent")

from .db import Database  # noqa: E402
from .main import Hub, create_app  # noqa: E402
from .service import FarmService  # noqa: E402


class BrowserRuntime:
    def __init__(self, db_path: str, backfill_days: Optional[int] = None) -> None:
        self.app = create_app(db_path=db_path, autostart=False, backfill_days=backfill_days)
        self.db = Database(db_path)
        self.service = FarmService(self.db, backfill_days=backfill_days)
        # what the lifespan handler does on the server
        self.app.state.service = self.service
        self.app.state.hub = Hub()

    async def request(self, method: str, url: str, body: str = "", user: str = "u-admin") -> str:
        """Handle one API call. Returns JSON: {"status": int, "body": str}."""
        path, _, query = url.partition("?")
        payload = body.encode() if body else b""
        scope: dict[str, Any] = {
            "type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1",
            "method": method.upper(), "scheme": "http", "path": path, "raw_path": path.encode(),
            "root_path": "", "query_string": query.encode(),
            "headers": [(b"content-type", b"application/json"), (b"x-user-id", user.encode()),
                        (b"content-length", str(len(payload)).encode()), (b"host", b"browser")],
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

    def tick(self, real_seconds: float) -> str:
        """Advance the simulation by the real time that passed; return the new snapshot as JSON."""
        s = self.service
        if s.running:
            gap = s.realtime_gap()  # a real farm keeps real time, also after a throttled background tab
            if gap > 900:
                s.now = time.time() - 60
                gap = 60
            s.advance(gap if gap > 1 else s.speed * min(max(real_seconds, 0.0), 5.0))
        return json.dumps(s.snapshot())

    def snapshot(self) -> str:
        return json.dumps(self.service.snapshot())

    def save(self) -> None:
        """Write the simulation state so the database file can be stored by the page."""
        self.service.save_state()
        self.db.commit()
