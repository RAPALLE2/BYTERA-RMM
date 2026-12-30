"""
emergency.py - emergency stop ("Notaus") (Core)
================================================

One button for the case "something is wrong - stop everything NOW"
(compromised account, leaked agent token, server about to be moved):

    1. EVERY agent connection is cut, and while the emergency stop is active
       no agent is let in again (agents keep retrying in the background and
       come back on their own once it is released),
    2. EVERY user session is ended (new signing key for every user, see
       app/auth.py) - including all client apps. While active, only full
       administrators can sign in; the admin who triggered it keeps a fresh
       session so they can act,
    3. a complete MIGRATION PACKAGE (app/migrate.py, with secrets) is prepared
       in data/emergency/ - ready to move the installation to a clean server.

Triggering and releasing both require the administrator's password again.
The state survives a restart (setting "emergency_stop").
"""
from __future__ import annotations

import json
import time
from pathlib import Path

from app import db
from app.paths import DATA_DIR

EMERGENCY_DIR = DATA_DIR / "emergency"
_KEY = "emergency_stop"
_cache: dict | None = None
_cache_at = 0.0


def state() -> dict | None:
    """{"by", "at", "reason", "package"} while active, otherwise None."""
    global _cache, _cache_at
    if time.time() - _cache_at < 2.0:
        return _cache
    try:
        raw = db.get_setting(_KEY)
        _cache = json.loads(raw) if raw else None
    except Exception:
        _cache = None
    _cache_at = time.time()
    return _cache


def active() -> bool:
    return bool(state())


def _store(value: dict | None) -> None:
    global _cache, _cache_at
    db.set_setting(_KEY, json.dumps(value) if value else "")
    _cache, _cache_at = value, time.time()


def set_package(name: str | None, error: str | None = None) -> None:
    st = state()
    if not st:
        return
    st = dict(st)
    st["package"] = name
    st["package_error"] = error
    _store(st)


def packages() -> list[dict]:
    if not EMERGENCY_DIR.is_dir():
        return []
    out = []
    for f in sorted(EMERGENCY_DIR.glob("*.zip"), reverse=True):
        try:
            out.append({"name": f.name, "size": f.stat().st_size, "mtime": int(f.stat().st_mtime)})
        except OSError:
            pass
    return out


def package_path(name: str) -> Path | None:
    p = (EMERGENCY_DIR / Path(name).name)
    return p if p.is_file() and p.suffix == ".zip" else None


def _rotate_all_sessions() -> int:
    from app.auth import rotate_user_sessions
    n = 0
    for row in db._conn.execute("SELECT id FROM users").fetchall():
        try:
            rotate_user_sessions(row["id"])
            n += 1
        except Exception as e:
            print(f"[emergency] session key of {row['id']} not renewed: {e}")
    return n


async def _disconnect_agents() -> int:
    from app.sockets import sio, state as conn_state
    sids = list(conn_state.sid_to_client_id.keys())
    # also sockets that are connected but not (yet) registered
    try:
        for room_sid in list(sio.manager.get_participants("/agent", None)):
            s = room_sid[0] if isinstance(room_sid, tuple) else room_sid
            if s not in sids:
                sids.append(s)
    except Exception:
        pass
    for sid in sids:
        try:
            await sio.disconnect(sid, namespace="/agent")
        except Exception:
            pass
    return len(sids)


async def trigger(user: dict, reason: str = "") -> dict:
    """Executes the emergency stop. Returns a summary."""
    st = {"by": user.get("username"), "at": int(time.time()), "reason": (reason or "")[:300],
          "package": None, "package_error": None}
    _store(st)                                  # from now on: no agent, no non-admin login
    agents = await _disconnect_agents()
    sessions = await db.call(_rotate_all_sessions)
    try:
        from app.sockets import sio
        await sio.emit("emergency:stop", {"by": st["by"], "at": st["at"]}, namespace="/dashboard")
    except Exception:
        pass
    db.add_audit_entry(user.get("username") or "?", "emergency.stop",
                       details=f"agents={agents}, sessions={sessions}, reason={st['reason']}")
    _start_package(user)
    return {"agents": agents, "sessions": sessions}


def _start_package(user: dict) -> None:
    from app import bgjobs, migrate

    async def work(job):
        import asyncio
        EMERGENCY_DIR.mkdir(parents=True, exist_ok=True)
        stamp = time.strftime("%Y%m%d-%H%M%S")
        target = EMERGENCY_DIR / f"bytera-emergency-migration-{stamp}.zip"
        job.update(pct=10, detail="Building the migration package …")
        try:
            await asyncio.to_thread(migrate.build_export, target, include_secrets=True)
        except Exception as e:
            set_package(None, str(e))
            raise
        try:
            target.chmod(0o600)
        except OSError:
            pass
        set_package(target.name)
        job.update(pct=100, detail=target.name)
        return {"package": target.name}

    try:
        bgjobs.start("emergency.package", "emergency", title="Emergency stop: migration package",
                     user=user, runner=work, private=True)
    except Exception as e:
        set_package(None, f"could not start: {e}")


def release(user: dict) -> None:
    _store(None)
    db.add_audit_entry(user.get("username") or "?", "emergency.release")
