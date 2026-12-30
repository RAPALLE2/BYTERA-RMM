"""
calls_routes.py (module "calls") - signaling for audio/video calls
------------------------------------------------------------------------
The MEDIA (sound, camera, screen) runs via WebRTC DIRECTLY between the
participants and is end-to-end encrypted (DTLS-SRTP) - the backend
never sees it. Only the SIGNALING runs here (who calls whom, SDP offers,
ICE candidates), and deliberately via REST + the dashboard socket:

  * Sending ALWAYS via REST (hard login check via the JWT) - the sender
    of a message is thereby VERIFIED by the backend, never self-claimed.
  * Delivery via the dashboard socket, but ONLY to the socket sessions of the
    target user (the mapping user -> socket is registered via REST,
    also with a login check).
  * EVERY delivered message carries an HMAC-SHA256 SIGNATURE of the backend
    over (event|room|from|to|time|content hash). Only signed-in users get the
    verification key (GET /api/calls/verify-key). The recipient checks
    the signature before taking over an SDP/ICE - forged signaling or signaling
    injected by third parties is discarded.

Group calls run as a mesh (everyone with everyone) - meant for small rounds.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import secrets
import time
import uuid

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from app import db
from app.auth import get_current_user

router = APIRouter(prefix="/api/calls", tags=["calls"])

# A fresh signing key per backend start (signaling is
# volatile - after a restart there are no running calls anyway).
_SIGN_KEY = secrets.token_bytes(32)

# username -> {sid: last registration time}
_user_sids: dict[str, dict[str, float]] = {}
# room_id -> {"members": {username}, "video": bool, "by": str, "ts": float}
_rooms: dict[str, dict] = {}
_SID_TTL = 6 * 3600


def _sign(event: str, room: str, frm: str, to: str, ts: int, payload) -> str:
    # ensure_ascii=False so the canonicalization matches EXACTLY that of the frontend
    # (JS leaves umlauts etc. unchanged).
    blob = json.dumps(payload or {}, sort_keys=True, separators=(",", ":"),
                      ensure_ascii=False).encode()
    msg = f"{event}|{room}|{frm}|{to}|{ts}|{hashlib.sha256(blob).hexdigest()}".encode()
    return hmac.new(_SIGN_KEY, msg, hashlib.sha256).hexdigest()


def _sids_of(username: str) -> list[str]:
    now = time.time()
    entry = _user_sids.get(username) or {}
    live = {sid: ts for sid, ts in entry.items() if now - ts < _SID_TTL}
    _user_sids[username] = live
    return list(live)


async def _deliver(event: str, room: str, frm: str, to: str, payload: dict) -> int:
    """Signed message to all dashboard sockets of the target user."""
    from app.sockets import sio
    ts = int(time.time() * 1000)
    envelope = {"event": event, "room": room, "from": frm, "to": to, "ts": ts,
                "payload": payload or {},
                "sig": _sign(event, room, frm, to, ts, payload or {})}
    n = 0
    for sid in _sids_of(to):
        try:
            await sio.emit("call-msg", envelope, to=sid, namespace="/dashboard")
            n += 1
        except Exception:
            pass
    return n


def _room(room_id: str) -> dict:
    r = _rooms.get(room_id)
    if not r:
        raise HTTPException(404, "This call does not exist (any more)")
    return r


def _member(room_id: str, user: dict) -> dict:
    r = _room(room_id)
    if user["username"] not in r["members"]:
        raise HTTPException(403, "You are not a participant of this call")
    return r


# ------------------------------------------------------------------
# Registration + key
# ------------------------------------------------------------------

class RegisterBody(BaseModel):
    sid: str


@router.post("/register")
def register(body: RegisterBody, user: dict = Depends(get_current_user)):
    """Register the dashboard socket of this (signed-in!) user - only that way
    do ringing and signaling reach them. The mapping comes via REST,
    so nobody can claim foreign user names at the socket."""
    sid = (body.sid or "").strip()
    if not sid or len(sid) > 64:
        raise HTTPException(400, "Invalid socket ID")
    _user_sids.setdefault(user["username"], {})[sid] = time.time()
    return {"ok": True}


@router.get("/verify-key")
def verify_key(user: dict = Depends(get_current_user)):
    """Verification key for the signatures (only available when signed in)."""
    return {"key": _SIGN_KEY.hex(), "algo": "HMAC-SHA256",
            "format": "event|room|from|to|ts|sha256(payload-json sorted)"}


@router.get("/users")
def call_users(user: dict = Depends(get_current_user)):
    """Callable users (all active ones except yourself)."""
    out = []
    for u in db.list_users():
        if u.get("username") == user["username"]:
            continue
        if u.get("active") in (0, False):
            continue
        out.append({"username": u["username"],
                    "display_name": u.get("display_name") or u["username"],
                    "online": bool(_sids_of(u["username"]))})
    out.sort(key=lambda x: (not x["online"], x["display_name"].lower()))
    return out


# ------------------------------------------------------------------
# Call flow
# ------------------------------------------------------------------

class InviteBody(BaseModel):
    to: list[str]
    video: bool = False
    room: str = ""      # set: invite another person into a running call


# ------------------------------------------------------------------ call log
# Who called whom and what came of it - for "missed calls" (personal home).
#   ringing -> answered (joined) | declined | missed (caller hung up / nobody
#   answered within RING_TIMEOUT / callee was offline)
RING_TIMEOUT = 60
_log_ready = False


def _log_init():
    global _log_ready
    if _log_ready:
        return
    db._conn.execute("""CREATE TABLE IF NOT EXISTS calls_log (
        id TEXT PRIMARY KEY, room TEXT, caller TEXT, callee TEXT, ts INTEGER,
        status TEXT, video INTEGER, seen INTEGER DEFAULT 0)""")
    db._migrate_add_column("calls_log", "chat_msg", "TEXT")      # line in the direct chat (module collab)
    db._migrate_add_column("calls_log", "answered_at", "INTEGER")
    db._conn.commit()
    _log_ready = True


def _chat():
    """Chat helper of the module "collab" (None if it is off)."""
    try:
        from app import modules
        return modules.use("collab", "chat_routes") if modules.is_enabled("collab") else None
    except Exception:
        return None


def _log_set(room: str, callee: str | None, status: str, only_ringing: bool = True):
    """Change the status of call log rows - and the matching line in the chat."""
    _log_init()
    q = "SELECT * FROM calls_log WHERE room = ?"
    args = [room]
    if callee:
        q += " AND callee = ?"
        args.append(callee)
    if only_ringing:
        q += " AND status = 'ringing'"
    rows = [dict(r) for r in db._conn.execute(q, args).fetchall()]
    now = int(time.time())
    for r in rows:
        db._conn.execute("UPDATE calls_log SET status = ?, answered_at = COALESCE(answered_at, ?) WHERE id = ?",
                         (status, now if status == "answered" else None, r["id"]))
    db._conn.commit()
    _chat_update(rows, status, now)


def _chat_update(rows: list, status: str, now: int):
    ch = _chat()
    if not ch:
        return
    import asyncio
    for r in rows:
        secs = (now - r["answered_at"]) if status == "ended" and r.get("answered_at") else 0
        try:
            asyncio.get_running_loop().create_task(
                ch.call_event(r["caller"], r["callee"], status, bool(r.get("video")), secs, mid=r.get("chat_msg")))
        except RuntimeError:
            pass


@router.get("/missed")
def missed_calls(user: dict = Depends(get_current_user)):
    """Missed calls of ME that I have not looked at yet (newest first)."""
    _log_init()
    now = int(time.time())
    stale = [dict(r) for r in db._conn.execute(
        "SELECT * FROM calls_log WHERE status = 'ringing' AND ts < ?", (now - RING_TIMEOUT,)).fetchall()]
    for r in stale:
        db._conn.execute("UPDATE calls_log SET status = 'missed' WHERE id = ?", (r["id"],))
    db._conn.commit()
    _chat_update(stale, "missed", now)
    rows = db._conn.execute(
        "SELECT id, caller, ts, video FROM calls_log WHERE callee = ? AND status = 'missed' AND seen = 0 "
        "ORDER BY ts DESC LIMIT 50", (user["username"],)).fetchall()
    return {"missed": [dict(r) for r in rows]}


@router.post("/missed/seen")
def missed_seen(user: dict = Depends(get_current_user)):
    _log_init()
    db._conn.execute("UPDATE calls_log SET seen = 1 WHERE callee = ? AND status = 'missed'", (user["username"],))
    db._conn.commit()
    return {"ok": True}


@router.post("/invite")
async def invite(body: InviteBody, user: dict = Depends(get_current_user)):
    targets = [t for t in dict.fromkeys(body.to or []) if t and t != user["username"]]
    if not targets:
        raise HTTPException(400, "Please choose at least one user")
    known = {u["username"] for u in db.list_users()}
    for t in targets:
        if t not in known:
            raise HTTPException(404, f"User {t} not found")
    if body.room:
        r = _member(body.room, user)
        room_id = body.room
    else:
        room_id = uuid.uuid4().hex[:12]
        r = _rooms[room_id] = {"members": {user["username"]}, "video": bool(body.video),
                               "by": user["username"], "ts": time.time()}
    rang = []
    for t in targets:
        n = await _deliver("ring", room_id, user["username"], t,
                           {"video": r["video"], "group": len(targets) > 1 or len(r["members"]) > 1,
                            "members": sorted(r["members"])})
        rang.append({"user": t, "online": n > 0})
        try:
            _log_init()
            st = "ringing" if n > 0 else "missed"
            mid = None
            ch = _chat()
            if ch:
                try:
                    mid = await ch.call_event(user["username"], t, st, bool(r["video"]))
                except Exception as e:
                    print(f"[calls] chat line: {e}")
            db._conn.execute("INSERT INTO calls_log (id, room, caller, callee, ts, status, video, chat_msg) VALUES (?,?,?,?,?,?,?,?)",
                             (uuid.uuid4().hex, room_id, user["username"], t, int(time.time()),
                              st, 1 if r["video"] else 0, mid))
            db._conn.commit()
        except Exception:
            pass
    db.add_audit_entry(user["username"], "calls.invite", None,
                       f"{', '.join(targets)} ({'Video' if r['video'] else 'Audio'})")
    return {"room": room_id, "video": r["video"], "rang": rang}


class RoomBody(BaseModel):
    room: str


@router.post("/join")
async def join(body: RoomBody, user: dict = Depends(get_current_user)):
    r = _room(body.room)
    others = sorted(r["members"] - {user["username"]})
    r["members"].add(user["username"])
    try:
        _log_set(body.room, user["username"], "answered")
    except Exception:
        pass
    # Existing participants build the connection TO the new one (they send the
    # offer) - the new one waits for offers. That way there are no glare conflicts.
    for o in others:
        await _deliver("peer-join", body.room, user["username"], o, {})
    return {"room": body.room, "video": r["video"], "members": sorted(r["members"])}


@router.post("/decline")
async def decline(body: RoomBody, user: dict = Depends(get_current_user)):
    r = _rooms.get(body.room)
    try:
        _log_set(body.room, user["username"], "declined")
    except Exception:
        pass
    if r:
        for m in sorted(r["members"]):
            await _deliver("declined", body.room, user["username"], m, {})
    return {"ok": True}


@router.post("/leave")
async def leave(body: RoomBody, user: dict = Depends(get_current_user)):
    r = _rooms.get(body.room)
    if not r:
        return {"ok": True}
    r["members"].discard(user["username"])
    for m in sorted(r["members"]):
        await _deliver("peer-leave", body.room, user["username"], m, {})
    if not r["members"] or user["username"] == r.get("by"):
        try:                                # caller hung up: whoever still rings missed it
            _log_set(body.room, None, "missed")
        except Exception:
            pass
    if len(r["members"]) <= 1:
        try:                                # call is over: answered lines get their duration
            _log_init()
            rows = [dict(x) for x in db._conn.execute(
                "SELECT * FROM calls_log WHERE room = ? AND status = 'answered'", (body.room,)).fetchall()]
            for x in rows:
                db._conn.execute("UPDATE calls_log SET status = 'ended' WHERE id = ?", (x["id"],))
            db._conn.commit()
            _chat_update(rows, "ended", int(time.time()))
        except Exception:
            pass
    if not r["members"]:
        _rooms.pop(body.room, None)
    return {"ok": True}


class SignalBody(BaseModel):
    room: str
    to: str
    data: dict          # {type: offer|answer|ice, ...} - the content is up to the clients


@router.post("/signal")
async def signal(body: SignalBody, user: dict = Depends(get_current_user)):
    """Pass SDP/ICE on to ONE participant of the same room. The sender is
    the signed-in user (never from the body), delivery is signed."""
    r = _member(body.room, user)
    if body.to not in r["members"]:
        raise HTTPException(403, "The target is not a participant of this call")
    if len(json.dumps(body.data)) > 256 * 1024:
        raise HTTPException(413, "Signaling message too big")
    n = await _deliver("signal", body.room, user["username"], body.to, body.data)
    return {"delivered": n > 0}
