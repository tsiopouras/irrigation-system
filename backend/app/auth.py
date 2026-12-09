"""Password sign-in for servers that others can reach (IRRIGATION_PASSWORD).

One shared password protects the web interface and its API. A successful sign-in sets a signed,
HttpOnly cookie. Devices never use it: they authenticate with the farm's device key.
"""

from __future__ import annotations

import hashlib
import hmac
import secrets
import time
from collections import defaultdict, deque
from typing import Optional

from . import config

COOKIE = "irr_session"
OPEN_PATHS = {"/api/health", "/api/session", "/api/login", "/api/logout"}
OPEN_PREFIXES = ("/api/device-api/", "/api/connectors/libelium/data")
_failures: dict[str, deque[float]] = defaultdict(deque)
MAX_FAILURES = 8
FAILURE_WINDOW_S = 600


def enabled() -> bool:
    return bool(config.PASSWORD)


def is_open(path: str) -> bool:
    return path in OPEN_PATHS or path.startswith(OPEN_PREFIXES) or not path.startswith("/api/")


def _secret(db) -> bytes:
    key = db.get_kv("session_secret")
    if not key:
        key = secrets.token_hex(32)
        db.set_kv("session_secret", key)
        db.commit()
    return key.encode()


def _sign(db, exp: int) -> str:
    # the password is part of the signature, so changing it signs everyone out
    pw = hashlib.sha256(config.PASSWORD.encode()).hexdigest()[:16]
    return hmac.new(_secret(db), f"v1.{exp}.{pw}".encode(), hashlib.sha256).hexdigest()


def make_token(db) -> str:
    exp = int(time.time()) + config.SESSION_DAYS * 86400
    return f"v1.{exp}.{_sign(db, exp)}"


def valid(db, token: Optional[str]) -> bool:
    if not token:
        return False
    try:
        version, exp_s, sig = token.split(".", 2)
        exp = int(exp_s)
    except ValueError:
        return False
    if version != "v1" or exp < time.time():
        return False
    return hmac.compare_digest(sig, _sign(db, exp))


def too_many_failures(ip: str) -> bool:
    q = _failures[ip]
    while q and time.time() - q[0] > FAILURE_WINDOW_S:
        q.popleft()
    return len(q) >= MAX_FAILURES


def record_failure(ip: str) -> None:
    _failures[ip].append(time.time())


def check_password(ip: str, password: str) -> bool:
    ok = hmac.compare_digest(password.encode(), config.PASSWORD.encode())
    if not ok:
        _failures[ip].append(time.time())
    else:
        _failures.pop(ip, None)
    return ok
