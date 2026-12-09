"""Sending alerts outside the app: Telegram, email (SMTP), SMS (Twilio) and webhooks.

Messages are queued and sent by one background thread with retries (1 s, 10 s, 60 s), so a slow
mail server never holds up the farm's clock. Every attempt is written to the `deliveries` table
and shown in Settings > Notifications. Only the Python standard library is used.

Secrets (bot token, SMTP password, Twilio token, webhook secret) stay on the server: settings
responses replace them with a mask, and saving the mask keeps the stored value.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import queue
import smtplib
import ssl
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from email.message import EmailMessage
from typing import TYPE_CHECKING, Any, Callable, Optional

from . import config

if TYPE_CHECKING:  # pragma: no cover
    from .db import Database

MASK = "••••••••"
SECRET_FIELDS = {"bot_token", "password", "auth_token", "secret"}
TELEGRAM_API = "https://api.telegram.org"
TWILIO_API = "https://api.twilio.com"
RETRIES = (1, 10, 60)

# Fields each channel needs (besides "target", the recipients).
FIELDS: dict[str, list[str]] = {
    "telegram": ["bot_token"],
    "email": ["smtp_host", "smtp_port", "security", "username", "password", "sender"],
    "sms": ["account_sid", "auth_token", "from_number"],
    "webhook": ["secret"],
}


def mask(cfg: dict[str, str]) -> dict[str, str]:
    return {k: (MASK if k in SECRET_FIELDS and v else v) for k, v in cfg.items()}


def merge_secrets(new: dict[str, str], old: dict[str, str]) -> dict[str, str]:
    """Keep stored secrets when the form sends the mask back unchanged."""
    out = dict(new)
    for k in SECRET_FIELDS:
        if out.get(k) == MASK:
            out[k] = old.get(k, "")
    return out


def targets(target: str) -> list[str]:
    return [t.strip() for t in target.replace(";", ",").split(",") if t.strip()]


# ---------------------------------------------------------------------- senders
def _http(url: str, data: bytes, headers: dict[str, str], timeout: float = 15) -> str:
    req = urllib.request.Request(url, data=data, method="POST", headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:  # noqa: S310 - configured https endpoints
            return r.read().decode(errors="replace")[:300]
    except urllib.error.HTTPError as e:
        body = e.read().decode(errors="replace")[:300]
        raise RuntimeError(f"HTTP {e.code}: {body}") from e


def send_telegram(cfg: dict[str, str], target: str, subject: str, text: str, payload: dict[str, Any]) -> str:
    token = cfg.get("bot_token", "").strip()
    chats = targets(target)
    if not token or not chats:
        raise ValueError("Telegram needs the bot token and at least one chat id")
    for chat in chats:
        body = json.dumps({"chat_id": chat, "text": f"{subject}\n\n{text}", "disable_web_page_preview": True}).encode()
        _http(f"{TELEGRAM_API}/bot{token}/sendMessage", body, {"Content-Type": "application/json"})
    return f"sent to {len(chats)} chat(s)"


def send_email(cfg: dict[str, str], target: str, subject: str, text: str, payload: dict[str, Any],
               attachments: Optional[list[tuple[str, bytes, str]]] = None) -> str:
    host = cfg.get("smtp_host", "").strip()
    to = targets(target)
    if not host or not to:
        raise ValueError("Email needs the SMTP server and at least one recipient")
    port = int(cfg.get("smtp_port") or 587)
    security = cfg.get("security") or ("ssl" if port == 465 else "starttls")
    msg = EmailMessage()
    msg["Subject"] = subject
    msg["From"] = cfg.get("sender") or cfg.get("username") or "irrigation@localhost"
    msg["To"] = ", ".join(to)
    msg.set_content(text)
    for name, data, mime in attachments or []:
        main, _, sub = mime.partition("/")
        msg.add_attachment(data, maintype=main, subtype=sub, filename=name)
    ctx = ssl.create_default_context()
    smtp = smtplib.SMTP_SSL(host, port, timeout=20, context=ctx) if security == "ssl" else smtplib.SMTP(host, port, timeout=20)
    with smtp:
        if security == "starttls":
            smtp.starttls(context=ctx)
        if cfg.get("username"):
            smtp.login(cfg["username"], cfg.get("password", ""))
        smtp.send_message(msg)
    return f"sent to {len(to)} recipient(s)"


def send_sms(cfg: dict[str, str], target: str, subject: str, text: str, payload: dict[str, Any]) -> str:
    sid, token, sender = cfg.get("account_sid", "").strip(), cfg.get("auth_token", "").strip(), cfg.get("from_number", "").strip()
    to = targets(target)
    if not (sid and token and sender and to):
        raise ValueError("SMS needs the Twilio account SID, auth token, sender number and recipients")
    auth = base64.b64encode(f"{sid}:{token}".encode()).decode()
    body = (subject if len(subject) > 60 else f"{subject}: {text}")[:600]
    for number in to:
        data = urllib.parse.urlencode({"To": number, "From": sender, "Body": body}).encode()
        _http(f"{TWILIO_API}/2010-04-01/Accounts/{sid}/Messages.json", data,
              {"Authorization": f"Basic {auth}", "Content-Type": "application/x-www-form-urlencoded"})
    return f"sent to {len(to)} number(s)"


def send_webhook(cfg: dict[str, str], target: str, subject: str, text: str, payload: dict[str, Any]) -> str:
    url = target.strip()
    if not url.startswith(("https://", "http://")):
        raise ValueError("The webhook needs an http(s) address")
    body = json.dumps(payload).encode()
    headers = {"Content-Type": "application/json", "User-Agent": "smart-irrigation/1.0"}
    if cfg.get("secret"):
        headers["X-Signature-SHA256"] = hmac.new(cfg["secret"].encode(), body, hashlib.sha256).hexdigest()
    _http(url, body, headers)
    return "delivered"


SENDERS: dict[str, Callable[..., str]] = {"telegram": send_telegram, "email": send_email, "sms": send_sms,
                                          "webhook": send_webhook}


# ---------------------------------------------------------------------- queue
class Dispatcher:
    """One background thread per process; jobs carry their own database for the log."""

    def __init__(self) -> None:
        self.q: "queue.Queue[dict[str, Any]]" = queue.Queue()
        self._thread: Optional[threading.Thread] = None
        self.sync = False  # tests: send at once, without the thread

    def submit(self, job: dict[str, Any]) -> None:
        job.setdefault("id", uuid.uuid4().hex[:12])
        log(job["db"], job, "queued", "")
        if self.sync:
            self._run(job, retries=())
            return
        if self._thread is None or not self._thread.is_alive():
            self._thread = threading.Thread(target=self._loop, name="alert-delivery", daemon=True)
            self._thread.start()
        self.q.put(job)

    def _loop(self) -> None:
        while True:
            job = self.q.get()
            try:
                self._run(job, RETRIES)
            except Exception:  # noqa: BLE001 - never let the thread die
                pass

    def _run(self, job: dict[str, Any], retries: tuple[int, ...]) -> None:
        attempts = (0,) + tuple(retries)
        for i, wait in enumerate(attempts):
            if wait:
                time.sleep(wait)
            try:
                result = SENDERS[job["channel"]](job["cfg"], job["target"], job["subject"], job["text"], job["payload"],
                                                 **({"attachments": job["attachments"]} if job.get("attachments") else {}))
                log(job["db"], job, "sent", result)
                return
            except ValueError as exc:  # incomplete settings: retrying will not help
                log(job["db"], job, "failed", str(exc)[:300])
                return
            except Exception as exc:  # noqa: BLE001 - reported in the log
                log(job["db"], job, "failed" if i == len(attempts) - 1 else "retrying", str(exc)[:300])


DISPATCHER = Dispatcher()


def log(db: "Database", job: dict[str, Any], status: str, detail: str) -> None:
    data = {"id": job["id"], "ts": time.time(), "channel": job["channel"], "subject": job["subject"],
            "target": job["target"], "status": status, "detail": detail, "alert_id": job.get("alert_id")}
    db.execute("INSERT OR REPLACE INTO deliveries (id, ts, data) VALUES (?, ?, ?)",
               (job["id"], data["ts"], json.dumps(data)))
    db.commit()


def recent(db: "Database", limit: int = 30) -> list[dict[str, Any]]:
    return [json.loads(r["data"]) for r in db.query("SELECT data FROM deliveries ORDER BY ts DESC LIMIT ?", (limit,))]


def browser() -> bool:
    return config.BROWSER
