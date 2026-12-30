"""
announce_routes.py - announcements to users (Core)
==================================================

An admin writes to the team, e.g. "The RMM is down for 30 min for maintenance".
  level    info | success | warn | error      (colour + icon)
  display  "banner" -> popup at the top with an X; it closes by itself after a
                       while unless the mouse is on it
           "modal"  -> big popup in the middle with an OK button
  audience everybody, or chosen users and/or groups
  expires  optional (minutes) - after that it is no longer shown

Every user sees an announcement ONCE (OK / X = read). The dashboards are
pinged via socket ("announce:changed") and fetch their own list - the list is
filtered on the server, so nobody gets announcements meant for others.
Permission: send_announcements (admins automatically).
"""

from __future__ import annotations

import time
import uuid

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from app import db
from app.auth import get_current_user, require_perm, user_has_permission

router = APIRouter(prefix="/api/announcements", tags=["announcements"])

LEVELS = ("info", "success", "warn", "error")
DISPLAYS = ("banner", "modal")
_ready = False


def _init():
    global _ready
    if _ready:
        return
    db._conn.executescript("""
        CREATE TABLE IF NOT EXISTS announcements (
            id TEXT PRIMARY KEY, title TEXT, message TEXT NOT NULL, level TEXT NOT NULL,
            display TEXT NOT NULL, audience TEXT NOT NULL, created_by TEXT, created_at INTEGER,
            expires_at INTEGER, withdrawn INTEGER DEFAULT 0, banner_seconds INTEGER DEFAULT 12);
        CREATE TABLE IF NOT EXISTS announcement_reads (
            announcement_id TEXT NOT NULL, user_id TEXT NOT NULL, read_at INTEGER,
            PRIMARY KEY (announcement_id, user_id));
    """)
    db._conn.commit()
    _ready = True


class AnnounceBody(BaseModel):
    title: str = ""
    message: str
    level: str = "info"
    display: str = "banner"
    users: list[str] = []          # user ids
    groups: list[str] = []         # group ids  (both empty = everybody)
    expires_minutes: int | None = None
    banner_seconds: int = 12


def _for_user(a: dict, user: dict) -> bool:
    import json
    aud = json.loads(a.get("audience") or "{}")
    if not aud.get("users") and not aud.get("groups"):
        return True
    if user.get("id") in (aud.get("users") or []):
        return True
    gids = set(db.get_user_group_ids(user.get("id") or ""))
    return bool(gids & set(aud.get("groups") or []))


async def _ping():
    try:
        from app.sockets import sio
        await sio.emit("announce:changed", {}, namespace="/dashboard")
    except Exception:
        pass


@router.post("")
async def create(body: AnnounceBody, user: dict = Depends(get_current_user)):
    require_perm(user, "send_announcements")
    _init()
    import json
    msg = (body.message or "").strip()
    if not msg:
        raise HTTPException(400, "The message is empty.")
    if body.level not in LEVELS:
        raise HTTPException(400, "Unknown status (info, success, warn, error).")
    if body.display not in DISPLAYS:
        raise HTTPException(400, "Unknown display (banner, modal).")
    now = int(time.time())
    exp = now + int(body.expires_minutes) * 60 if body.expires_minutes and body.expires_minutes > 0 else None
    aid = uuid.uuid4().hex
    db._conn.execute(
        "INSERT INTO announcements (id, title, message, level, display, audience, created_by, created_at, "
        "expires_at, banner_seconds) VALUES (?,?,?,?,?,?,?,?,?,?)",
        (aid, body.title.strip()[:120], msg[:4000], body.level, body.display,
         json.dumps({"users": body.users[:500], "groups": body.groups[:200]}), user["username"], now, exp,
         max(4, min(int(body.banner_seconds or 12), 120))))
    db._conn.commit()
    db.add_audit_entry(user["username"], "announcement.sent", target=aid,
                       details=f"{body.level}/{body.display}: {(body.title or msg)[:120]}")
    await _ping()
    return {"ok": True, "id": aid}


@router.get("/active")
def active(user: dict = Depends(get_current_user)):
    """Unread, not expired announcements for ME (oldest first)."""
    _init()
    now = int(time.time())
    rows = db._conn.execute(
        "SELECT a.* FROM announcements a WHERE a.withdrawn = 0 AND (a.expires_at IS NULL OR a.expires_at > ?) "
        "AND NOT EXISTS (SELECT 1 FROM announcement_reads r WHERE r.announcement_id = a.id AND r.user_id = ?) "
        "ORDER BY a.created_at ASC LIMIT 20", (now, user.get("id") or "")).fetchall()
    out = []
    for r in rows:
        a = dict(r)
        if _for_user(a, user):
            a.pop("audience", None)
            out.append(a)
    return {"announcements": out}


@router.post("/{aid}/read")
def mark_read(aid: str, user: dict = Depends(get_current_user)):
    _init()
    db._conn.execute("INSERT OR IGNORE INTO announcement_reads (announcement_id, user_id, read_at) VALUES (?,?,?)",
                     (aid, user.get("id") or "", int(time.time())))
    db._conn.commit()
    return {"ok": True}


@router.get("")
def list_sent(user: dict = Depends(get_current_user)):
    """All announcements (management) with read counts."""
    require_perm(user, "send_announcements")
    _init()
    import json
    rows = db._conn.execute(
        "SELECT a.*, (SELECT COUNT(*) FROM announcement_reads r WHERE r.announcement_id = a.id) AS reads "
        "FROM announcements a ORDER BY a.created_at DESC LIMIT 200").fetchall()
    out = []
    for r in rows:
        a = dict(r)
        a["audience"] = json.loads(a.get("audience") or "{}")
        out.append(a)
    return {"announcements": out}


@router.delete("/{aid}")
async def withdraw(aid: str, user: dict = Depends(get_current_user)):
    require_perm(user, "send_announcements")
    _init()
    db._conn.execute("UPDATE announcements SET withdrawn = 1 WHERE id = ?", (aid,))
    db._conn.commit()
    db.add_audit_entry(user["username"], "announcement.withdrawn", target=aid)
    await _ping()
    return {"ok": True}


@router.get("/audience")
def audience_options(user: dict = Depends(get_current_user)):
    require_perm(user, "send_announcements")
    users = [{"id": u["id"], "name": u.get("username")} for u in db.list_users() if u.get("id")]
    groups = [{"id": g["id"], "name": g.get("name")} for g in db.list_groups() if g.get("id")]
    return {"users": users, "groups": groups}
