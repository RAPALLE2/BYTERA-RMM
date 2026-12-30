"""
agentkeys.py - own, constantly changing key per agent (Core)
============================================================

Before: every agent logged in with the SAME global AGENT_TOKEN. Whoever had
it (any agent .env, any installer) could pretend to be ANY device.

Now every device gets its own random key after a successful registration:
    * the server stores only a hash (table agent_keys) - current + previous,
    * the agent keeps the key in ".agent-key" next to agent.py and logs in with
      {cid, key} (inside the end-to-end encrypted handshake),
    * the key is replaced on EVERY registration and every ROTATE_SEC while
      connected ("changes constantly"); the previous one stays valid until the
      agent confirmed the new one (a lost message never locks it out),
    * as soon as a device confirmed a key, the global token alone is no longer
      accepted for THAT device id - copied tokens are useless for impersonation.
The global AGENT_TOKEN remains only for the first contact of new devices
(enrollment) and for agents that do not know keys yet (older versions).

Keys are only sent over an end-to-end encrypted or TLS-pinned connection.
"""
from __future__ import annotations

import hashlib
import hmac
import secrets
import threading
import time

ROTATE_SEC = 6 * 3600          # rotate connected agents every 6 hours

_lock = threading.Lock()
_ready = False


def _db():
    from app import db
    return db


def _ensure() -> None:
    global _ready
    if _ready:
        return
    with _lock:
        if _ready:
            return
        c = _db()._conn
        c.execute("""CREATE TABLE IF NOT EXISTS agent_keys (
            client_id  TEXT PRIMARY KEY,
            cur_hash   TEXT,
            prev_hash  TEXT,
            rotated_at INTEGER,
            confirmed  INTEGER DEFAULT 0
        )""")
        c.commit()
        _ready = True


def _h(key: str) -> str:
    return hashlib.sha256(("bytera-agent-key:" + key).encode()).hexdigest()


def state(client_id: str) -> dict | None:
    _ensure()
    row = _db()._conn.execute("SELECT * FROM agent_keys WHERE client_id = ?", (client_id,)).fetchone()
    return dict(row) if row else None


def verify(client_id: str, key: str) -> str | None:
    """'cur' / 'prev' if the key belongs to this device, otherwise None."""
    if not client_id or not key:
        return None
    st = state(client_id)
    if not st:
        return None
    h = _h(key)
    if st.get("cur_hash") and hmac.compare_digest(h, st["cur_hash"]):
        return "cur"
    if st.get("prev_hash") and hmac.compare_digest(h, st["prev_hash"]):
        return "prev"
    return None


def has_confirmed_key(client_id: str) -> bool:
    st = state(client_id)
    return bool(st and st.get("confirmed"))


def new_key(client_id: str, agent_holds: str | None) -> str:
    """Creates the next key and returns it in plain text (only for sending).
    agent_holds: which key the agent has right now ('cur', 'prev' or None) -
    exactly that one stays valid as 'prev' until the new one is confirmed."""
    _ensure()
    key = secrets.token_urlsafe(32)
    st = state(client_id) or {}
    if agent_holds == "prev":
        prev = st.get("prev_hash")            # the agent never got the last one
    elif agent_holds == "cur":
        prev = st.get("cur_hash")
    else:
        prev = st.get("cur_hash") if not st.get("confirmed") else None
    c = _db()._conn
    c.execute("""INSERT INTO agent_keys (client_id, cur_hash, prev_hash, rotated_at, confirmed)
                 VALUES (?, ?, ?, ?, COALESCE((SELECT confirmed FROM agent_keys WHERE client_id = ?), 0))
                 ON CONFLICT(client_id) DO UPDATE SET cur_hash = excluded.cur_hash,
                     prev_hash = excluded.prev_hash, rotated_at = excluded.rotated_at""",
              (client_id, _h(key), prev, int(time.time()), client_id))
    c.commit()
    return key


def confirm(client_id: str, key_hint: str) -> bool:
    """Agent saved the new key (sends the first 16 hex chars of its hash)."""
    st = state(client_id)
    if not st or not st.get("cur_hash") or not key_hint:
        return False
    if not hmac.compare_digest(st["cur_hash"][:16], str(key_hint)[:16]):
        return False
    c = _db()._conn
    c.execute("UPDATE agent_keys SET confirmed = 1, prev_hash = NULL WHERE client_id = ?", (client_id,))
    c.commit()
    return True


def hint_of(key: str) -> str:
    return _h(key)[:16]


def forget(client_id: str) -> None:
    """Device deleted / reset: next contact needs the global token again."""
    _ensure()
    c = _db()._conn
    c.execute("DELETE FROM agent_keys WHERE client_id = ?", (client_id,))
    c.commit()


def due_for_rotation(client_id: str) -> bool:
    st = state(client_id)
    return not st or (time.time() - int(st.get("rotated_at") or 0)) >= ROTATE_SEC
