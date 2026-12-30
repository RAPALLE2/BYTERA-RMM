"""
routers/chat_routes.py
----------------------
Chat system (WhatsApp-like) between dashboard users:
  - direct messages (dm): exactly 2 participants, deduplicated per pair
  - groups (group): name, any number of members, group admins
    (the creator is automatically admin; admins can rename, add/remove
    members, grant admin status and delete the group)
  - unread counter via chat_members.last_read_at (for the login notice
    "X new messages" and the badges in the app)

Permission: ALL chat routes require the global right 'use_chat'
(super admins implicitly). New messages are distributed live via the socket event
"chat:message" to all dashboards; the clients filter themselves whether
they are members of the conversation (the content only comes via REST anyway,
the event only carries metadata for badge/toast).
"""

import time
import re
import uuid

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from app import db
from app.auth import get_current_user, require_perm, is_super_admin

router = APIRouter(prefix="/api/chat", tags=["chat"])

MAX_TEXT = 4000


def _conn():
    return db._conn


def _now() -> int:
    return int(time.time() * 1000)


def _require_chat(user: dict) -> None:
    require_perm(user, "use_chat")


def _member_row(conv_id: str, user_id: str):
    return _conn().execute(
        "SELECT * FROM chat_members WHERE conversation_id = ? AND user_id = ?",
        (conv_id, user_id)).fetchone()


def _require_member(conv_id: str, user: dict) -> dict:
    conv = _conn().execute(
        "SELECT * FROM chat_conversations WHERE id = ?", (conv_id,)).fetchone()
    if not conv:
        raise HTTPException(404, "Conversation not found")
    m = _member_row(conv_id, user["id"])
    if not m and not is_super_admin(user):
        raise HTTPException(403, "Not a member of this conversation")
    return dict(conv)


def _require_group_admin(conv: dict, user: dict) -> None:
    if is_super_admin(user):
        return
    m = _member_row(conv["id"], user["id"])
    if not m or not m["is_admin"]:
        raise HTTPException(403, "Only group admins may do that")


def _usernames() -> dict:
    return {u["id"]: u["username"] for u in db.list_users()}


def _members_of(conv_id: str) -> list[dict]:
    names = _usernames()
    rows = _conn().execute(
        "SELECT user_id, is_admin FROM chat_members WHERE conversation_id = ?"
        " ORDER BY joined_at", (conv_id,)).fetchall()
    return [{"user_id": r["user_id"], "username": names.get(r["user_id"], "?"),
             "is_admin": bool(r["is_admin"])} for r in rows]


def _conv_summary(conv: dict, me: dict) -> dict:
    """List entry: display name, last message, unread counter."""
    members = _members_of(conv["id"])
    last = _conn().execute(
        "SELECT m.*, u.username AS sender_name FROM chat_messages m"
        " LEFT JOIN users u ON u.id = m.sender_id"
        " WHERE m.conversation_id = ? ORDER BY m.created_at DESC LIMIT 1",
        (conv["id"],)).fetchone()
    my = _member_row(conv["id"], me["id"])
    last_read = my["last_read_at"] if my else 0
    unread = _conn().execute(
        "SELECT COUNT(*) AS c FROM chat_messages"
        " WHERE conversation_id = ? AND created_at > ? AND sender_id != ?",
        (conv["id"], last_read, me["id"])).fetchone()["c"]
    if conv["type"] == "dm":
        other = next((m for m in members if m["user_id"] != me["id"]), None)
        display = other["username"] if other else "(deleted user)"
    else:
        display = conv["name"] or "Group"
    return {
        "id": conv["id"], "type": conv["type"], "name": display,
        "members": members,
        "is_admin": bool(my and my["is_admin"]) or is_super_admin(me),
        "unread": unread,
        "last_message": ({"text": _preview(last["text"]), "sender": last["sender_name"],
                          "created_at": last["created_at"]} if last else None),
    }


async def _emit_chat_event(event: str, payload: dict) -> None:
    try:
        from app.sockets import sio
        await sio.emit(event, payload, namespace="/dashboard")
    except Exception:
        pass


# ------------------------------------------------------------------
# User/conversation lists
# ------------------------------------------------------------------

@router.get("/users")
def chat_users(user: dict = Depends(get_current_user)):
    """All users as a selection of chat partners (without yourself)."""
    _require_chat(user)
    return [{"id": u["id"], "username": u["username"]}
            for u in db.list_users() if u["id"] != user["id"]]


@router.get("/conversations")
def list_conversations(user: dict = Depends(get_current_user)):
    _require_chat(user)
    rows = _conn().execute(
        "SELECT c.* FROM chat_conversations c"
        " JOIN chat_members m ON m.conversation_id = c.id"
        " WHERE m.user_id = ?", (user["id"],)).fetchall()
    out = [_conv_summary(dict(r), user) for r in rows]
    # Newest activity first
    out.sort(key=lambda c: (c["last_message"] or {}).get("created_at", 0), reverse=True)
    return out


@router.get("/unread")
def unread_summary(user: dict = Depends(get_current_user)):
    """For the display at login: how many unread messages, from whom."""
    _require_chat(user)
    # list_conversations() now runs synchronously in the worker thread
    # (see app/unblock_routes.py) - no 'await' may stand here anymore.
    convs = list_conversations(user)
    items = [{"conversation_id": c["id"], "name": c["name"], "unread": c["unread"],
              "last_message": c["last_message"]}
             for c in convs if c["unread"] > 0]
    return {"total": sum(i["unread"] for i in items), "conversations": items}


# ------------------------------------------------------------------
# Create conversations
# ------------------------------------------------------------------

class CreateConversationBody(BaseModel):
    type: str = "dm"                      # 'dm' | 'group'
    user_id: str | None = None            # dm: the conversation partner
    name: str | None = None               # group: Gruppenname
    member_ids: list[str] | None = None   # group: starting members


@router.post("/conversations")
async def create_conversation(body: CreateConversationBody,
                              user: dict = Depends(get_current_user)):
    _require_chat(user)
    now = _now()
    if body.type == "dm":
        if not body.user_id or not db.get_user_by_id(body.user_id):
            raise HTTPException(400, "Conversation partner not found")
        if body.user_id == user["id"]:
            raise HTTPException(400, "Talking to yourself is not supported")
        # Reuse an existing DM pair
        row = _conn().execute(
            "SELECT c.id FROM chat_conversations c"
            " JOIN chat_members a ON a.conversation_id = c.id AND a.user_id = ?"
            " JOIN chat_members b ON b.conversation_id = c.id AND b.user_id = ?"
            " WHERE c.type = 'dm'", (user["id"], body.user_id)).fetchone()
        if row:
            conv = _conn().execute("SELECT * FROM chat_conversations WHERE id = ?",
                                   (row["id"],)).fetchone()
            return _conv_summary(dict(conv), user)
        cid = str(uuid.uuid4())
        _conn().execute(
            "INSERT INTO chat_conversations (id, type, name, created_by, created_at)"
            " VALUES (?, 'dm', NULL, ?, ?)", (cid, user["id"], now))
        for uid in (user["id"], body.user_id):
            _conn().execute(
                "INSERT INTO chat_members (conversation_id, user_id, is_admin, joined_at)"
                " VALUES (?, ?, 0, ?)", (cid, uid, now))
    elif body.type == "group":
        name = (body.name or "").strip()
        if not name:
            raise HTTPException(400, "Group name required")
        cid = str(uuid.uuid4())
        _conn().execute(
            "INSERT INTO chat_conversations (id, type, name, created_by, created_at)"
            " VALUES (?, 'group', ?, ?, ?)", (cid, name, user["id"], now))
        # The creator is automatically group admin
        _conn().execute(
            "INSERT INTO chat_members (conversation_id, user_id, is_admin, joined_at)"
            " VALUES (?, ?, 1, ?)", (cid, user["id"], now))
        for uid in set(body.member_ids or []):
            if uid != user["id"] and db.get_user_by_id(uid):
                _conn().execute(
                    "INSERT OR IGNORE INTO chat_members"
                    " (conversation_id, user_id, is_admin, joined_at)"
                    " VALUES (?, ?, 0, ?)", (cid, uid, now))
    else:
        raise HTTPException(400, "Invalid type (dm|group)")
    _conn().commit()
    conv = _conn().execute("SELECT * FROM chat_conversations WHERE id = ?", (cid,)).fetchone()
    await _emit_chat_event("chat:changed", {"conversation_id": cid})
    return _conv_summary(dict(conv), user)


# ------------------------------------------------------------------
# Messages
# ------------------------------------------------------------------

@router.get("/conversations/{conv_id}/messages")
def get_messages(conv_id: str, before: int | None = None, limit: int = 50,
                       user: dict = Depends(get_current_user)):
    _require_chat(user)
    _require_member(conv_id, user)
    limit = max(1, min(int(limit or 50), 200))
    params: list = [conv_id]
    where = "conversation_id = ?"
    if before:
        where += " AND created_at < ?"
        params.append(int(before))
    rows = _conn().execute(
        f"SELECT m.*, u.username AS sender_name FROM chat_messages m"
        f" LEFT JOIN users u ON u.id = m.sender_id"
        f" WHERE {where} ORDER BY m.created_at DESC LIMIT ?",
        (*params, limit)).fetchall()
    return [dict(r) for r in reversed(rows)]


class MessageBody(BaseModel):
    text: str


# Images (module "spaces") are in the text as [[space-img:<token>|<name>]].
_IMG = re.compile(r"\[\[space-img:[A-Za-z0-9_-]+\|([^\]]*)\]\]")


_VOICE = re.compile(r"\[\[voice:[a-f0-9]+(?:\|(\d+))?\]\]")
_CALL = re.compile(r"\[\[call:(\w+)\|([av])\|(\d+)\]\]")
_CALL_TXT = {"ringing": "Call", "answered": "Call", "ended": "Call", "missed": "Missed call", "declined": "Declined call"}


def _preview(text: str) -> str:
    text = _VOICE.sub(lambda m: f"🎤 Voice message{(' ' + m.group(1) + ' s') if m.group(1) else ''}", text)
    text = _CALL.sub(lambda m: f"{'📹' if m.group(2) == 'v' else '📞'} {_CALL_TXT.get(m.group(1), 'Call')}", text)
    return _IMG.sub(lambda m: f"🖼️ {m.group(1) or 'Image'}", text)[:140]


@router.post("/conversations/{conv_id}/messages")
async def send_message(conv_id: str, body: MessageBody,
                       user: dict = Depends(get_current_user)):
    _require_chat(user)
    conv = _require_member(conv_id, user)
    text = (body.text or "").strip()
    if not text:
        raise HTTPException(400, "Empty message")
    if len(text) > MAX_TEXT:
        raise HTTPException(400, f"Message too long (max. {MAX_TEXT} characters)")
    mid = str(uuid.uuid4())
    now = _now()
    _conn().execute(
        "INSERT INTO chat_messages (id, conversation_id, sender_id, text, created_at)"
        " VALUES (?, ?, ?, ?, ?)", (mid, conv_id, user["id"], text, now))
    # An own message counts as read immediately
    _conn().execute(
        "UPDATE chat_members SET last_read_at = ? WHERE conversation_id = ? AND user_id = ?",
        (now, conv_id, user["id"]))
    _conn().commit()
    member_ids = [m["user_id"] for m in _members_of(conv_id)]
    display = conv["name"] if conv["type"] == "group" else user["username"]
    await _emit_chat_event("chat:message", {
        "conversation_id": conv_id, "conversation_type": conv["type"],
        "conversation_name": display,
        "sender_id": user["id"], "sender_name": user["username"],
        "member_ids": member_ids,
        "preview": _preview(text), "created_at": now,
    })
    return {"id": mid, "created_at": now}


@router.post("/conversations/{conv_id}/read")
def mark_read(conv_id: str, user: dict = Depends(get_current_user)):
    _require_chat(user)
    _require_member(conv_id, user)
    _conn().execute(
        "UPDATE chat_members SET last_read_at = ? WHERE conversation_id = ? AND user_id = ?",
        (_now(), conv_id, user["id"]))
    _conn().commit()
    return {"ok": True}


# ------------------------------------------------------------------
# Group management (group admins only)
# ------------------------------------------------------------------

class RenameBody(BaseModel):
    name: str


@router.patch("/conversations/{conv_id}")
async def rename_group(conv_id: str, body: RenameBody,
                       user: dict = Depends(get_current_user)):
    _require_chat(user)
    conv = _require_member(conv_id, user)
    if conv["type"] != "group":
        raise HTTPException(400, "Only groups can be renamed")
    _require_group_admin(conv, user)
    name = (body.name or "").strip()
    if not name:
        raise HTTPException(400, "Name required")
    _conn().execute("UPDATE chat_conversations SET name = ? WHERE id = ?", (name, conv_id))
    _conn().commit()
    await _emit_chat_event("chat:changed", {"conversation_id": conv_id})
    return {"ok": True}


class MemberBody(BaseModel):
    user_id: str


@router.post("/conversations/{conv_id}/members")
async def add_member(conv_id: str, body: MemberBody,
                     user: dict = Depends(get_current_user)):
    _require_chat(user)
    conv = _require_member(conv_id, user)
    if conv["type"] != "group":
        raise HTTPException(400, "Only groups have members")
    _require_group_admin(conv, user)
    if not db.get_user_by_id(body.user_id):
        raise HTTPException(404, "User not found")
    _conn().execute(
        "INSERT OR IGNORE INTO chat_members (conversation_id, user_id, is_admin, joined_at)"
        " VALUES (?, ?, 0, ?)", (conv_id, body.user_id, _now()))
    _conn().commit()
    await _emit_chat_event("chat:changed", {"conversation_id": conv_id})
    return {"ok": True}


@router.delete("/conversations/{conv_id}/members/{member_id}")
async def remove_member(conv_id: str, member_id: str,
                        user: dict = Depends(get_current_user)):
    _require_chat(user)
    conv = _require_member(conv_id, user)
    if conv["type"] != "group":
        raise HTTPException(400, "Only groups have members")
    if member_id != user["id"]:          # removing yourself = leaving the group
        _require_group_admin(conv, user)
    _conn().execute(
        "DELETE FROM chat_members WHERE conversation_id = ? AND user_id = ?",
        (conv_id, member_id))
    # Orphaned group without an admin: the longest-standing member becomes admin.
    admins = _conn().execute(
        "SELECT COUNT(*) AS c FROM chat_members WHERE conversation_id = ? AND is_admin = 1",
        (conv_id,)).fetchone()["c"]
    if admins == 0:
        oldest = _conn().execute(
            "SELECT user_id FROM chat_members WHERE conversation_id = ?"
            " ORDER BY joined_at LIMIT 1", (conv_id,)).fetchone()
        if oldest:
            _conn().execute(
                "UPDATE chat_members SET is_admin = 1 WHERE conversation_id = ? AND user_id = ?",
                (conv_id, oldest["user_id"]))
        else:
            _conn().execute("DELETE FROM chat_conversations WHERE id = ?", (conv_id,))
    _conn().commit()
    await _emit_chat_event("chat:changed", {"conversation_id": conv_id})
    return {"ok": True}


class AdminBody(BaseModel):
    user_id: str
    is_admin: bool


@router.post("/conversations/{conv_id}/admins")
async def set_group_admin(conv_id: str, body: AdminBody,
                          user: dict = Depends(get_current_user)):
    _require_chat(user)
    conv = _require_member(conv_id, user)
    if conv["type"] != "group":
        raise HTTPException(400, "Only groups have admins")
    _require_group_admin(conv, user)
    _conn().execute(
        "UPDATE chat_members SET is_admin = ? WHERE conversation_id = ? AND user_id = ?",
        (int(body.is_admin), conv_id, body.user_id))
    _conn().commit()
    await _emit_chat_event("chat:changed", {"conversation_id": conv_id})
    return {"ok": True}


@router.delete("/conversations/{conv_id}")
async def delete_conversation(conv_id: str, user: dict = Depends(get_current_user)):
    """Delete a group (group admin) or remove a DM for BOTH (participant)."""
    _require_chat(user)
    conv = _require_member(conv_id, user)
    if conv["type"] == "group":
        _require_group_admin(conv, user)
    _conn().execute("DELETE FROM chat_conversations WHERE id = ?", (conv_id,))
    _conn().commit()
    await _emit_chat_event("chat:changed", {"conversation_id": conv_id})
    return {"ok": True}


# ------------------------------------------------------------------
# Voice messages (like WhatsApp) + calls in the chat
# ------------------------------------------------------------------
# A voice message is an audio file (webm/ogg/mp4 from the browser's
# MediaRecorder) stored under data/chat_voice/<id>.<ext>; the message text is
# [[voice:<id>|<seconds>]]. Only members of the conversation may load it.
# Calls (module "calls") write a line into the direct chat of caller and
# callee: [[call:<status>|<a|v>|<seconds>]] - status ringing / answered /
# ended / missed / declined; the line is updated while the call goes on.

from fastapi import File, Form, UploadFile          # noqa: E402
from fastapi.responses import FileResponse          # noqa: E402

VOICE_MAX = 8 * 1024 * 1024
_VOICE_TYPES = {"audio/webm": "webm", "audio/ogg": "ogg", "audio/mp4": "m4a", "audio/mpeg": "mp3",
                "audio/x-m4a": "m4a", "audio/wav": "wav"}


def _voice_dir():
    from app.paths import DATA_DIR
    d = DATA_DIR / "chat_voice"
    d.mkdir(parents=True, exist_ok=True)
    return d


@router.post("/conversations/{conv_id}/voice")
async def send_voice(conv_id: str, file: UploadFile = File(...), seconds: float = Form(0),
                     user: dict = Depends(get_current_user)):
    _require_chat(user)
    _require_member(conv_id, user)
    ctype = (file.content_type or "").split(";")[0].strip().lower()
    ext = _VOICE_TYPES.get(ctype)
    if not ext:
        raise HTTPException(400, f"Not an audio recording ({ctype or 'unknown type'})")
    data = await file.read(VOICE_MAX + 1)
    if len(data) > VOICE_MAX:
        raise HTTPException(413, "Voice message too long (max. 8 MB, about 10 minutes)")
    if not data:
        raise HTTPException(400, "Empty recording")
    vid = uuid.uuid4().hex
    (_voice_dir() / f"{vid}.{ext}").write_bytes(data)
    secs = max(0, min(int(round(seconds or 0)), 3600))
    return await send_message(conv_id, MessageBody(text=f"[[voice:{vid}|{secs}]]"), user=user)


@router.get("/voice/{vid}")
def get_voice(vid: str, user: dict = Depends(get_current_user)):
    _require_chat(user)
    if not re.fullmatch(r"[a-f0-9]{32}", vid or ""):
        raise HTTPException(404, "Not found")
    row = _conn().execute("SELECT conversation_id FROM chat_messages WHERE text = ? OR text LIKE ? LIMIT 1",
                          (f"[[voice:{vid}]]", f"[[voice:{vid}|%")).fetchone()
    if not row:
        raise HTTPException(404, "Not found")
    _require_member(row["conversation_id"], user)
    for p in _voice_dir().glob(f"{vid}.*"):
        mt = next((k for k, v in _VOICE_TYPES.items() if v == p.suffix[1:]), "audio/webm")
        return FileResponse(p, media_type=mt)
    raise HTTPException(404, "Recording no longer available")


def _dm_between(a_id: str, b_id: str, create: bool = True) -> str | None:
    row = _conn().execute(
        "SELECT c.id FROM chat_conversations c"
        " JOIN chat_members a ON a.conversation_id = c.id AND a.user_id = ?"
        " JOIN chat_members b ON b.conversation_id = c.id AND b.user_id = ?"
        " WHERE c.type = 'dm'", (a_id, b_id)).fetchone()
    if row:
        return row["id"]
    if not create:
        return None
    cid = str(uuid.uuid4())
    now = _now()
    _conn().execute("INSERT INTO chat_conversations (id, type, name, created_by, created_at) VALUES (?, 'dm', NULL, ?, ?)",
                    (cid, a_id, now))
    for uid in (a_id, b_id):
        _conn().execute("INSERT INTO chat_members (conversation_id, user_id, is_admin, joined_at) VALUES (?, ?, 0, ?)",
                        (cid, uid, now))
    _conn().commit()
    return cid


async def call_event(caller: str, callee: str, status: str, video: bool, seconds: int = 0,
                     mid: str | None = None) -> str | None:
    """Write/update the call line in the direct chat (called by module "calls")."""
    a = db.get_user_by_username(caller)
    b = db.get_user_by_username(callee)
    if not a or not b:
        return None
    conv_id = _dm_between(a["id"], b["id"])
    text = f"[[call:{status}|{'v' if video else 'a'}|{int(seconds or 0)}]]"
    now = _now()
    if mid:
        _conn().execute("UPDATE chat_messages SET text = ? WHERE id = ?", (text, mid))
        _conn().commit()
        await _emit_chat_event("chat:changed", {"conversation_id": conv_id})
        return mid
    mid = str(uuid.uuid4())
    _conn().execute("INSERT INTO chat_messages (id, conversation_id, sender_id, text, created_at) VALUES (?, ?, ?, ?, ?)",
                    (mid, conv_id, a["id"], text, now))
    _conn().execute("UPDATE chat_members SET last_read_at = ? WHERE conversation_id = ? AND user_id = ?",
                    (now, conv_id, a["id"]))
    _conn().commit()
    await _emit_chat_event("chat:message", {
        "conversation_id": conv_id, "conversation_type": "dm", "conversation_name": caller,
        "sender_id": a["id"], "sender_name": caller,
        "member_ids": [a["id"], b["id"]], "preview": _preview(text), "created_at": now,
    })
    return mid
