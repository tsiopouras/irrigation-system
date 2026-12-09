"""User accounts: one sign-in per person, with a role on each farm.

Accounts live in ``accounts.db`` next to the farms. They switch on as soon as the first account
(always an installation administrator) exists; from then on every request to the web interface's
API needs a signed session cookie for an active account, and roles come from the account rather
than from the demo user switcher.

* Passwords are stored as PBKDF2-SHA256 hashes with a random salt (Python standard library).
* A session cookie is signed with a secret kept in the accounts database; it names the account,
  expires, and carries a fingerprint of the password hash, so changing a password signs that
  account out everywhere.
* ``access`` maps farm ids to roles; the key ``"*"`` gives a role on every farm (including farms
  added later). Installation administrators manage accounts and farms and are administrators on
  every farm.
"""

from __future__ import annotations

import hashlib
import hmac
import re
import secrets
import time
from pathlib import Path
from typing import Literal, Optional

from pydantic import BaseModel, Field

from . import config
from .db import Database

Role = Literal["admin", "manager", "technician", "viewer"]
RANK = {"viewer": 0, "technician": 1, "manager": 2, "admin": 3}
ITERATIONS = 200_000
USERNAME = re.compile(r"^[a-z0-9][a-z0-9._@-]{1,39}$")


class Account(BaseModel):
    id: str
    username: str
    name: str
    email: str = ""
    password_hash: str
    is_admin: bool = False
    access: dict[str, Role] = Field(default_factory=dict)
    disabled: bool = False
    created_at: float = 0
    last_login: Optional[float] = None

    def role_for(self, farm_id: str) -> Optional[str]:
        if self.disabled:
            return None
        if self.is_admin:
            return "admin"
        return self.access.get(farm_id) or self.access.get("*")

    def public(self) -> dict:
        d = self.model_dump(exclude={"password_hash"})
        return d


def hash_password(password: str, salt: Optional[bytes] = None) -> str:
    salt = salt or secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, ITERATIONS)
    return f"pbkdf2_sha256${ITERATIONS}${salt.hex()}${digest.hex()}"


def verify_password(password: str, stored: str) -> bool:
    try:
        algo, iters, salt, digest = stored.split("$")
    except ValueError:
        return False
    if algo != "pbkdf2_sha256":
        return False
    calc = hashlib.pbkdf2_hmac("sha256", password.encode(), bytes.fromhex(salt), int(iters))
    return hmac.compare_digest(calc.hex(), digest)


def check_password_strength(password: str) -> None:
    if len(password) < 8:
        raise ValueError("The password needs at least 8 characters")
    if password.lower() in {"password", "12345678", "irrigation", "qwertyui"}:
        raise ValueError("Choose a less common password")


class AccountStore:
    def __init__(self, directory: Path | str):
        self.db = Database(Path(directory) / "accounts.db")
        self._cache: dict[str, Account] = {a.id: a for a in self.db.load_entities("account", Account)}

    # ------------------------------------------------------------------ queries
    def active(self) -> bool:
        return bool(self._cache)

    def all(self) -> list[Account]:
        return sorted(self._cache.values(), key=lambda a: a.username)

    def get(self, account_id: str) -> Optional[Account]:
        return self._cache.get(account_id)

    def by_username(self, username: str) -> Optional[Account]:
        u = username.strip().lower()
        return next((a for a in self._cache.values() if a.username == u), None)

    def admins(self) -> list[Account]:
        return [a for a in self._cache.values() if a.is_admin and not a.disabled]

    # ------------------------------------------------------------------ changes
    def create(self, username: str, name: str, password: str, email: str = "", is_admin: bool = False,
               access: Optional[dict[str, str]] = None) -> Account:
        u = username.strip().lower()
        if not USERNAME.match(u):
            raise ValueError("Usernames use 2-40 lower-case letters, digits, dots, dashes, @ or underscores")
        if self.by_username(u):
            raise ValueError(f"The username '{u}' is taken")
        if not self._cache and not is_admin:
            raise ValueError("The first account must be an administrator")
        check_password_strength(password)
        acc = Account(id="a-" + secrets.token_hex(4), username=u, name=name.strip() or u, email=email.strip(),
                      password_hash=hash_password(password), is_admin=is_admin,
                      access=dict(access or {}), created_at=time.time())  # type: ignore[arg-type]
        self._save(acc)
        return acc

    def update(self, account_id: str, **changes) -> Account:
        acc = self._cache.get(account_id)
        if acc is None:
            raise KeyError("Account not found")
        data = acc.model_dump()
        if "password" in changes and changes["password"]:
            check_password_strength(changes["password"])
            data["password_hash"] = hash_password(changes.pop("password"))
        changes.pop("password", None)
        data.update({k: v for k, v in changes.items() if v is not None})
        new = Account.model_validate(data)
        if acc.is_admin and not (new.is_admin and not new.disabled) and len(self.admins()) <= 1:
            raise ValueError("Keep at least one active administrator")
        self._save(new)
        return new

    def delete(self, account_id: str) -> None:
        acc = self._cache.get(account_id)
        if acc is None:
            raise KeyError("Account not found")
        if acc.is_admin and not acc.disabled and len(self.admins()) <= 1:
            raise ValueError("Keep at least one active administrator")
        del self._cache[account_id]
        self.db.delete_entity("account", account_id)
        self.db.commit()

    def forget_farm(self, farm_id: str) -> None:
        for acc in list(self._cache.values()):
            if farm_id in acc.access:
                acc.access.pop(farm_id)
                self._save(acc)

    def touch_login(self, acc: Account) -> None:
        acc.last_login = time.time()
        self._save(acc)

    def _save(self, acc: Account) -> None:
        self._cache[acc.id] = acc
        self.db.put_entity("account", acc)
        self.db.commit()

    # ------------------------------------------------------------------ sessions
    def _secret(self) -> bytes:
        key = self.db.get_kv("session_secret")
        if not key:
            key = secrets.token_hex(32)
            self.db.set_kv("session_secret", key)
            self.db.commit()
        return key.encode()

    def _sign(self, account_id: str, exp: int, pw_hash: str) -> str:
        fp = hashlib.sha256(pw_hash.encode()).hexdigest()[:16]
        return hmac.new(self._secret(), f"v2.{account_id}.{exp}.{fp}".encode(), hashlib.sha256).hexdigest()

    def make_token(self, acc: Account) -> str:
        exp = int(time.time()) + config.SESSION_DAYS * 86400
        return f"v2.{acc.id}.{exp}.{self._sign(acc.id, exp, acc.password_hash)}"

    def account_for(self, token: Optional[str]) -> Optional[Account]:
        if not token:
            return None
        try:
            version, account_id, exp_s, sig = token.split(".", 3)
            exp = int(exp_s)
        except ValueError:
            return None
        if version != "v2" or exp < time.time():
            return None
        acc = self._cache.get(account_id)
        if acc is None or acc.disabled:
            return None
        if not hmac.compare_digest(sig, self._sign(acc.id, exp, acc.password_hash)):
            return None
        return acc

    def close(self) -> None:
        self.db.close()
