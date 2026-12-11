# api/keys.py - API keys for API accounts (template "API user")
# ---------------------------------------------------------------------
# API accounts have NO password and NO first login. When the account is created the
# server generates an API key and shows it EXACTLY ONCE:
#
#   rmmak_<JWT>      JWT = {typ: "rmm-apikey", sub: <user_id>, jti: <key-id>, rnd: <random>, iat}
#                    signed (HS256) with an own key derived from the server secret
#
# The database (table api_keys) only holds SHA-256(key) + key ID.
# Check: signature -> type -> look up ID -> compare hash -> not revoked ->
#           user exists, is an API account and the name matches.
# Only ONE key is valid per account at a time; "New key" revokes the old one at once.
#
# ROTATION (module settings "key_rotation" + "key_grace_minutes"):
#   If the key is older than the interval (or marked due via "Rotate all keys"),
#   the login additionally returns a NEW key
#   ("new_api_key"). The old one stays valid for the grace period so that the
#   script can store the new one - after that it is invalid.
#
# Login to the API: POST /api/v1/auth/login {"username": "...", "api_key": "rmmak_..."}
# After that the configured operating mode (session or secure code) applies as for every account.

from __future__ import annotations

import hashlib
import hmac
import secrets
import time

import jwt
from fastapi import HTTPException

from app import db
from app.config import JWT_SECRET

PREFIX = "rmmak_"
API_ROLE = "api"


def _key() -> bytes:
    return hashlib.sha256(("rmm-api-key:" + JWT_SECRET).encode()).digest()


def _sha(s: str) -> str:
    return hashlib.sha256(s.encode()).hexdigest()


def ensure_table() -> None:
    db._conn.execute("""CREATE TABLE IF NOT EXISTS api_keys (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL, key_hash TEXT NOT NULL, created INTEGER,
        last_used INTEGER, last_ip TEXT, revoked INTEGER DEFAULT 0)""")
    db._conn.execute("CREATE INDEX IF NOT EXISTS idx_api_keys_user ON api_keys(user_id)")
    cols = {r["name"] for r in db._conn.execute("PRAGMA table_info(api_keys)").fetchall()}
    if "rotate_due" not in cols:          # rotation marked as due (button "Rotate all keys")
        db._conn.execute("ALTER TABLE api_keys ADD COLUMN rotate_due INTEGER DEFAULT 0")
    if "valid_until" not in cols:         # superseded key: only valid until this point (grace period)
        db._conn.execute("ALTER TABLE api_keys ADD COLUMN valid_until INTEGER")
    db._conn.commit()


def _setting(key: str, default):
    try:
        from app import modules
        v = modules.setting("api", key, default)
        return default if v in (None, "") else v
    except Exception:
        return default


def is_api_account(user: dict | None) -> bool:
    return bool(user) and user.get("role") == API_ROLE


def generate(user: dict, keep_old_until: int | None = None) -> str:
    """Create a new key. Plain text only as return value.
    keep_old_until=None -> old keys revoked at once; otherwise they stay valid until then (rotation)."""
    ensure_table()
    kid = secrets.token_hex(12)
    token = jwt.encode({"typ": "rmm-apikey", "sub": user["id"], "jti": kid, "rnd": secrets.token_urlsafe(32),
                        "iat": int(time.time())}, _key(), algorithm="HS256")
    key = PREFIX + token
    if keep_old_until:
        db._conn.execute("UPDATE api_keys SET valid_until = ?, rotate_due = 0 WHERE user_id = ? AND revoked = 0 "
                         "AND valid_until IS NULL", (keep_old_until, user["id"]))
    else:
        db._conn.execute("UPDATE api_keys SET revoked = 1 WHERE user_id = ? AND revoked = 0", (user["id"],))
    db._conn.execute("INSERT INTO api_keys (id,user_id,key_hash,created,last_used,last_ip,revoked) VALUES (?,?,?,?,?,?,0)",
                     (kid, user["id"], _sha(key), int(time.time()), None, ""))
    db._conn.commit()
    return key


def revoke_user(user_id: str) -> int:
    ensure_table()
    cur = db._conn.execute("UPDATE api_keys SET revoked = 1 WHERE user_id = ? AND revoked = 0", (user_id,))
    db._conn.commit()
    return cur.rowcount


def verify(username: str, key: str, ip: str = "") -> dict:
    """-> user. Every error yields the same generic message (no probing)."""
    return verify_with_row(username, key, ip)[0]


def verify_with_row(username: str, key: str, ip: str = "") -> tuple[dict, dict]:
    """-> (user, key record)."""
    fail = HTTPException(401, "Login failed")
    key = (key or "").strip()
    if not key.startswith(PREFIX):
        raise fail
    try:
        payload = jwt.decode(key[len(PREFIX):], _key(), algorithms=["HS256"])
    except jwt.InvalidTokenError:
        raise fail
    if payload.get("typ") != "rmm-apikey":
        raise fail
    ensure_table()
    row = db._conn.execute("SELECT * FROM api_keys WHERE id = ?", (payload.get("jti", ""),)).fetchone()
    if not row or row["revoked"] or not hmac.compare_digest(row["key_hash"], _sha(key)):
        raise fail
    if row["valid_until"] and row["valid_until"] <= int(time.time()):    # replaced, transition time over
        raise fail
    user = db.get_user_by_id(row["user_id"])
    if (not user or user["id"] != payload.get("sub") or not is_api_account(user)
            or user["username"].lower() != (username or "").strip().lower()):
        raise fail
    db._conn.execute("UPDATE api_keys SET last_used = ?, last_ip = ? WHERE id = ?", (int(time.time()), ip, row["id"]))
    db._conn.commit()
    return user, dict(row)


# ------------------------------------------------------------------ Rotation
def rotation_interval() -> int | None:
    from .store import LIFETIMES
    return LIFETIMES.get(str(_setting("key_rotation", "never")), None)


def grace_seconds() -> int:
    try:
        return max(0, int(_setting("key_grace_minutes", 60))) * 60
    except (TypeError, ValueError):
        return 3600


def rotation_due(row: dict) -> bool:
    """Must this (valid, not yet superseded) key be rotated now?"""
    if row.get("valid_until"):                 # already superseded -> a new key exists
        return False
    if row.get("rotate_due"):
        return True
    iv = rotation_interval()
    return bool(iv) and int(time.time()) - int(row.get("created") or 0) >= iv


def may_rotate(user: dict) -> bool:
    return is_api_account(user)


def rotate_on_login(user: dict) -> tuple[str, int]:
    """Issue a new key; the old one stays valid for the grace period. -> (new key, old valid until)"""
    grace = grace_seconds()
    if grace <= 0:                       # no grace period: old key invalid at once
        return generate(user), int(time.time())
    until = int(time.time()) + grace
    return generate(user, keep_old_until=until), until


def force_rotation_all() -> int:
    """Mark all active keys as due: new key at the next login."""
    ensure_table()
    cur = db._conn.execute("UPDATE api_keys SET rotate_due = 1 WHERE revoked = 0 AND valid_until IS NULL")
    db._conn.commit()
    return cur.rowcount


def accounts() -> list[dict]:
    """All API accounts with the state of their key."""
    ensure_table()
    out = []
    for u in db.list_users():
        if not is_api_account(u):
            continue
        k = db._conn.execute("SELECT * FROM api_keys WHERE user_id = ? AND revoked = 0 AND valid_until IS NULL "
                             "ORDER BY created DESC LIMIT 1", (u["id"],)).fetchone()
        k = dict(k) if k else None
        iv = rotation_interval()
        nxt = None
        if k:
            nxt = "at next login" if rotation_due(k) else (k["created"] + iv if iv else None)
        out.append({"id": u["id"], "username": u["username"], "display_name": u.get("display_name") or "",
                    "key_active": bool(k), "key_created": k["created"] if k else None,
                    "key_last_used": k["last_used"] if k else None, "key_last_ip": k["last_ip"] if k else "",
                    "next_rotation": nxt})
    return sorted(out, key=lambda x: x["username"].lower())
