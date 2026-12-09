"""Alert delivery: Telegram, email, SMS and webhook, against local stand-ins for the services."""

from __future__ import annotations

import hashlib
import hmac
import json
import threading
import urllib.parse
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest

from app import delivery

from .conftest import Api, make_client


class Capture(BaseHTTPRequestHandler):
    calls: list[dict] = []

    def do_POST(self):  # noqa: N802
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        Capture.calls.append({"path": self.path, "body": body, "headers": {k.lower(): v for k, v in self.headers.items()}})
        status = 500 if "fail" in self.path else 200
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(b'{"ok": true}')

    def log_message(self, *a):  # quiet
        pass


class FakeSMTP:
    sent: list = []

    def __init__(self, host, port, timeout=None, **kw):
        self.host, self.port, self.logged = host, port, None

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def starttls(self, context=None):
        self.tls = True

    def login(self, user, pw):
        self.logged = (user, pw)

    def send_message(self, msg):
        FakeSMTP.sent.append({"msg": msg, "host": self.host, "login": self.logged})


@pytest.fixture
def server():
    Capture.calls = []
    httpd = HTTPServer(("127.0.0.1", 0), Capture)
    t = threading.Thread(target=httpd.serve_forever, daemon=True)
    t.start()
    yield f"http://127.0.0.1:{httpd.server_address[1]}"
    httpd.shutdown()


@pytest.fixture
def farm(tmp_path, server, monkeypatch):
    monkeypatch.setattr(delivery, "TELEGRAM_API", server)
    monkeypatch.setattr(delivery, "TWILIO_API", server)
    monkeypatch.setattr(delivery.smtplib, "SMTP", FakeSMTP)
    monkeypatch.setattr(delivery.DISPATCHER, "sync", True)
    FakeSMTP.sent = []
    with make_client(str(tmp_path / "n.db"), backfill_days=0) as client:
        a = Api(client)
        a.post("/api/admin/sim", {"action": "reset"})
        a.advance(5)
        yield a


def configure(a: Api, server: str):
    r = a.c.put("/api/settings", json={"public_url": "https://farm.example.com", "notification_channels": {
        "telegram": {"enabled": True, "min_severity": "warning", "target": "123456, -1009", "config": {"bot_token": "TOKEN:abc"}},
        "email": {"enabled": True, "min_severity": "critical", "target": "maria@example.com",
                  "config": {"smtp_host": "smtp.example.com", "smtp_port": "587", "security": "starttls",
                             "username": "farm@example.com", "password": "smtp-secret", "sender": "farm@example.com"}},
        "sms": {"enabled": True, "min_severity": "critical", "target": "+306900000000",
                "config": {"account_sid": "AC123", "auth_token": "twilio-secret", "from_number": "+15550001111"}},
        "webhook": {"enabled": True, "min_severity": "warning", "target": f"{server}/hook", "config": {"secret": "hook-secret"}},
    }})
    assert r.status_code == 200, r.text


def test_critical_alert_reaches_every_channel(farm: Api, server: str):
    configure(farm, server)
    farm.post("/api/admin/alert-tests/leak")
    tg = [c for c in Capture.calls if "/botTOKEN:abc/sendMessage" in c["path"]]
    assert len(tg) == 2 and {json.loads(c["body"])["chat_id"] for c in tg} == {"123456", "-1009"}
    text = json.loads(tg[0]["body"])["text"]
    assert "[CRITICAL]" in text and "Suspected water leak" in text and "https://farm.example.com/alerts" in text
    sms = [c for c in Capture.calls if "/Accounts/AC123/Messages.json" in c["path"]]
    form = urllib.parse.parse_qs(sms[0]["body"].decode())
    assert form["To"] == ["+306900000000"] and form["From"] == ["+15550001111"] and "leak" in form["Body"][0]
    assert sms[0]["headers"]["authorization"].startswith("Basic ")
    hook = next(c for c in Capture.calls if c["path"] == "/hook")
    sig = hmac.new(b"hook-secret", hook["body"], hashlib.sha256).hexdigest()
    assert hook["headers"]["x-signature-sha256"] == sig
    assert json.loads(hook["body"])["event"] == "alert.new"
    mail = FakeSMTP.sent[0]
    assert mail["host"] == "smtp.example.com" and mail["login"] == ("farm@example.com", "smtp-secret")
    assert "Suspected water leak" in mail["msg"]["Subject"] and mail["msg"]["To"] == "maria@example.com"
    log = farm.get("/api/settings")["deliveries"]
    assert {d["channel"] for d in log if d["status"] == "sent"} == {"telegram", "email", "sms", "webhook"}


def test_severity_filters(farm: Api, server: str):
    configure(farm, server)
    farm.post("/api/admin/alert-tests/soil_dry")  # a warning: Telegram and webhook only
    channels = {("telegram" if "/bot" in c["path"] else "sms" if "Accounts" in c["path"] else "webhook")
                for c in Capture.calls}
    assert channels == {"telegram", "webhook"} and FakeSMTP.sent == []


def test_secrets_are_masked_and_kept(farm: Api, server: str):
    configure(farm, server)
    st = farm.get("/api/settings")
    tg = next(c for c in st["channels"] if c["key"] == "telegram")
    assert tg["config"]["bot_token"] == delivery.MASK
    assert "TOKEN:abc" not in json.dumps(st) and "smtp-secret" not in json.dumps(farm.get("/api/state"))
    # saving the form back with the mask keeps the real token
    farm.c.put("/api/settings", json={"notification_channels": {"telegram": {"target": "999", "config": {"bot_token": delivery.MASK}}}})
    assert farm.s.settings.notification_channels["telegram"].config["bot_token"] == "TOKEN:abc"
    assert farm.s.settings.notification_channels["telegram"].target == "999"


def test_test_button_and_failures(farm: Api, server: str):
    configure(farm, server)
    r = farm.post("/api/notifications/test/telegram")
    assert "sent to 2" in r["message"] or "sent to 1" in r["message"]
    assert "[TEST]" in json.loads(Capture.calls[-1]["body"])["text"]
    farm.c.put("/api/settings", json={"notification_channels": {"webhook": {"target": f"{server}/fail"}}})
    r = farm.c.post("/api/notifications/test/webhook")
    assert r.status_code == 400 and "HTTP 500" in r.json()["detail"]
    farm.c.put("/api/settings", json={"notification_channels": {"sms": {"config": {"account_sid": ""}}}})
    r = farm.c.post("/api/notifications/test/sms")
    assert r.status_code == 400 and "Twilio" in r.json()["detail"]
    log = farm.get("/api/settings")["deliveries"]
    assert log[0]["status"] == "failed"
    assert farm.c.post("/api/notifications/test/telegram", headers={"X-User-Id": "u-viewer"}).status_code == 403
