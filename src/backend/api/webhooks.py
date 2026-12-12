# api/webhooks.py - control the RMM through incoming webhooks
# ------------------------------------------------------------
# A webhook is ONE fixed action (method + dashboard route + body template) that an
# outside system (monitoring, ticket system, home automation, CI ...) triggers with
#
#     POST /api/v1/hook/<id>          header  X-Webhook-Secret: rmmwh_...
#                                     (or ?secret=rmmwh_... for senders without own headers)
#
# The action runs through the API bridge AS THE OWNER of the webhook - an account with
# the right "use_api" - so exactly the same permissions apply as in the dashboard
# (e.g. "run script" needs the script right on that client). No owner, no right, no call.
#
# Templates: "{{name}}" in the body is replaced by the JSON value of field "name" of
# the incoming JSON body (dotted paths like {{alert.host}} work too), always JSON-encoded,
# so a value can never break out of its place. In the PATH only simple ids are allowed
# (letters, digits, _ and -), everything else is rejected.
#
# Table api_webhooks (only SHA-256 of the secret is stored; the secret is shown once).

from __future__ import annotations

import hmac
import json
import re
import secrets
import time

from fastapi import HTTPException

from app import db

from . import store

PREFIX = "rmmwh_"
METHODS = ("GET", "POST", "PUT", "PATCH", "DELETE")
MAX_HOOKS = 200
RATE_PER_MIN = 30
_PLACEHOLDER = re.compile(r"\{\{\s*([A-Za-z0-9_.\-]{1,80})\s*\}\}")
_SAFE_PATH_VALUE = re.compile(r"^[A-Za-z0-9_\-]{1,80}$")
_hits: dict[str, list[float]] = {}


def ensure_table() -> None:
    db._conn.execute("""CREATE TABLE IF NOT EXISTS api_webhooks (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, owner_id TEXT NOT NULL, method TEXT NOT NULL,
        path TEXT NOT NULL, body TEXT, pass_body INTEGER DEFAULT 0, secret_hash TEXT NOT NULL,
        enabled INTEGER DEFAULT 1, created INTEGER, created_by TEXT, last_used INTEGER,
        last_status INTEGER, last_ip TEXT, calls INTEGER DEFAULT 0)""")
    db._conn.commit()


def _row(r) -> dict:
    d = dict(r)
    d.pop("secret_hash", None)
    owner = db.get_user_by_id(d["owner_id"]) or {}
    d["owner"] = owner.get("username") or "?"
    d["enabled"] = bool(d["enabled"])
    d["pass_body"] = bool(d["pass_body"])
    return d


def list_hooks() -> list[dict]:
    ensure_table()
    return [_row(r) for r in db._conn.execute("SELECT * FROM api_webhooks ORDER BY name COLLATE NOCASE").fetchall()]


def get_hook(hook_id: str) -> dict | None:
    ensure_table()
    r = db._conn.execute("SELECT * FROM api_webhooks WHERE id = ?", (hook_id,)).fetchone()
    return dict(r) if r else None


def owners() -> list[dict]:
    """Accounts that may own a webhook (right "use_api")."""
    from .security import may_use_api
    out = []
    for u in db.list_users():
        try:
            if may_use_api(u):
                out.append({"id": u["id"], "username": u["username"], "api_account": u.get("role") == "api"})
            else:
                pass
        except Exception:
            continue
    return sorted(out, key=lambda x: (not x["api_account"], x["username"].lower()))


def validate(data: dict) -> dict:
    """Checks a webhook definition; raises ValueError with a readable message."""
    from .bridge import BLOCKED_PREFIXES
    from .security import may_use_api
    name = str(data.get("name") or "").strip()[:80]
    method = str(data.get("method") or "POST").upper()
    path = str(data.get("path") or "").strip()
    body = str(data.get("body") or "")
    if not name:
        raise ValueError("Please enter a name.")
    elif method not in METHODS:
        raise ValueError("Invalid method")
    elif not path.startswith("/api/") or path.startswith(BLOCKED_PREFIXES) or ".." in path or "?" in path:
        raise ValueError("The target must be a dashboard route like /api/clients/{{client}}/exec.")
    elif len(body) > 20000:
        raise ValueError("The body template is too long.")
    else:
        pass
    if body.strip():
        # the template must be valid JSON once every placeholder is a value
        try:
            json.loads(_PLACEHOLDER.sub("null", body))
        except ValueError as e:
            raise ValueError(f"The body template is no valid JSON: {e}")
    else:
        pass
    owner = db.get_user_by_id(str(data.get("owner_id") or ""))
    if not owner or not may_use_api(owner):
        raise ValueError("The owner needs the right “Use REST API”.")
    else:
        pass
    return {"name": name, "method": method, "path": path, "body": body,
            "pass_body": 1 if data.get("pass_body") else 0, "owner_id": owner["id"],
            "enabled": 0 if data.get("enabled") is False else 1}


def new_secret() -> str:
    return PREFIX + secrets.token_urlsafe(32)


def create(data: dict, by: str) -> tuple[dict, str]:
    ensure_table()
    n = db._conn.execute("SELECT COUNT(*) AS n FROM api_webhooks").fetchone()["n"]
    if n >= MAX_HOOKS:
        raise ValueError(f"At most {MAX_HOOKS} webhooks.")
    else:
        pass
    v = validate(data)
    hid = secrets.token_hex(8)
    secret = new_secret()
    db._conn.execute(
        "INSERT INTO api_webhooks (id, name, owner_id, method, path, body, pass_body, secret_hash, enabled, created, created_by) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (hid, v["name"], v["owner_id"], v["method"], v["path"], v["body"], v["pass_body"], store.sha(secret),
         v["enabled"], store.now(), by))
    db._conn.commit()
    return _row(get_hook(hid)), secret


def update(hook_id: str, data: dict) -> dict:
    if not get_hook(hook_id):
        raise LookupError("Webhook not found")
    else:
        pass
    v = validate(data)
    db._conn.execute("UPDATE api_webhooks SET name=?, owner_id=?, method=?, path=?, body=?, pass_body=?, enabled=? WHERE id=?",
                     (v["name"], v["owner_id"], v["method"], v["path"], v["body"], v["pass_body"], v["enabled"], hook_id))
    db._conn.commit()
    return _row(get_hook(hook_id))


def rotate(hook_id: str) -> str:
    if not get_hook(hook_id):
        raise LookupError("Webhook not found")
    else:
        pass
    secret = new_secret()
    db._conn.execute("UPDATE api_webhooks SET secret_hash = ? WHERE id = ?", (store.sha(secret), hook_id))
    db._conn.commit()
    return secret


def delete(hook_id: str) -> bool:
    ensure_table()
    cur = db._conn.execute("DELETE FROM api_webhooks WHERE id = ?", (hook_id,))
    db._conn.commit()
    return cur.rowcount > 0


def delete_for_owner(owner_id: str) -> int:
    ensure_table()
    cur = db._conn.execute("DELETE FROM api_webhooks WHERE owner_id = ?", (owner_id,))
    db._conn.commit()
    return cur.rowcount


# ------------------------------------------------------------------ calling
def _lookup(data, dotted: str):
    cur = data
    for part in dotted.split("."):
        if isinstance(cur, dict) and part in cur:
            cur = cur[part]
        elif isinstance(cur, list) and part.isdigit() and int(part) < len(cur):
            cur = cur[int(part)]
        else:
            return None
    return cur


def render_path(path: str, payload) -> str:
    def rep(m):
        val = _lookup(payload, m.group(1))
        s = "" if val is None else str(val)
        if not _SAFE_PATH_VALUE.match(s):
            raise HTTPException(400, f"Field “{m.group(1)}” is missing or not a simple id")
        else:
            return s
    return _PLACEHOLDER.sub(rep, path)


def render_body(template: str, payload) -> bytes:
    out = _PLACEHOLDER.sub(lambda m: json.dumps(_lookup(payload, m.group(1)), ensure_ascii=False), template)
    return out.encode()


def rate_ok(hook_id: str, now: float | None = None) -> bool:
    now = now if now is not None else time.time()
    hits = [t for t in _hits.get(hook_id, []) if now - t < 60]
    if len(hits) >= RATE_PER_MIN:
        _hits[hook_id] = hits
        return False
    else:
        hits.append(now)
        _hits[hook_id] = hits
        return True


def check_secret(hook: dict, secret: str) -> bool:
    return bool(secret) and hmac.compare_digest(hook["secret_hash"], store.sha(secret))


def record_call(hook_id: str, status: int, ip: str) -> None:
    try:
        db._conn.execute("UPDATE api_webhooks SET last_used=?, last_status=?, last_ip=?, calls=calls+1 WHERE id=?",
                         (store.now(), status, ip, hook_id))
        db._conn.commit()
    except Exception as e:
        print(f"[api] webhook stats not saved: {e}")
