import os
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
os.environ.setdefault("IRRIGATION_AUTOSTART", "0")

from app.main import create_app  # noqa: E402


class Api:
    """Small helper around TestClient that drives the simulation clock directly."""

    def __init__(self, client: TestClient):
        self.c = client

    @property
    def s(self):
        return self.c.app.state.service

    def get(self, url, **kw):
        r = self.c.get(url, **kw)
        assert r.status_code == 200, r.text
        return r.json()

    def post(self, url, json=None, expect=200, **kw):
        r = self.c.post(url, json=json if json is not None else {}, **kw)
        assert r.status_code == expect, r.text
        return r.json()

    def advance(self, minutes: float):
        self.s.advance(minutes * 60)

    def open_alerts(self):
        return self.get("/api/state")["alerts"]

    def rules(self):
        return {a["rule"] for a in self.open_alerts()}


def make_client(db_path: str, backfill_days: int = 1) -> TestClient:
    return TestClient(create_app(db_path=db_path, autostart=False, backfill_days=backfill_days))


@pytest.fixture
def api(tmp_path):
    with make_client(str(tmp_path / "test.db")) as client:
        yield Api(client)


@pytest.fixture
def normal_api(tmp_path):
    """A farm reset to normal operation (no faults)."""
    with make_client(str(tmp_path / "test.db")) as client:
        a = Api(client)
        a.post("/api/admin/sim", {"action": "reset"})
        a.advance(10)
        yield a
