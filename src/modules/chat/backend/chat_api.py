# chat_api.py (module "chat") - REST interface, prefix /api/chat
# ------------------------------------------------------------------------
# Everything needs the right "use_chat". Visibility: a channel is visible to
# members of its server, a DM / group conversation to its members.
# Managing a server (channels, members, roles) needs role owner or admin.
#
#   POST   /bind                         {sid} bind the dashboard socket to the login
#   GET    /state                        servers, DMs, unread, online users, voice, users
#   GET    /config                       ICE servers (STUN/TURN) for WebRTC
#   POST   /servers                      {name, icon}
#   GET    /servers/{id}                 server + channels + members + voice
#   PATCH  /servers/{id}                 {name, icon}
#   DELETE /servers/{id}                 (owner)
#   POST   /servers/{id}/members         {user_id, role}
#   DELETE /servers/{id}/members/{uid}   (admin; or yourself = leave)
#   POST   /servers/{id}/channels        {kind text|voice|stage, name, category, topic}
#   PATCH  /channels/{cid}               {name, topic, category, position}
#   DELETE /channels/{cid}
#   POST   /dms                          {users:[ids], name} -> DM (2 people) or group
#   GET    /channels/{cid}/messages      ?before=&thread=
#   POST   /channels/{cid}/messages      {text, reply_to, thread, files:[{id,name,size,mime}]}
#   PATCH  /messages/{mid}               {text}       (author)
#   DELETE /messages/{mid}                            (author or server admin)
#   POST   /messages/{mid}/react         {emoji}
#   POST   /messages/{mid}/thread        {name}       -> thread
#   GET    /channels/{cid}/threads
#   POST   /read                         {target}     channel or thread id
#   POST   /channels/{cid}/upload        multipart file -> {id,name,size,mime}
#   GET    /files/{fid}                  (members of the channel)
#   POST   /voice/{cid}/join             {sid}
#   POST   /voice/leave
#   POST   /voice/{cid}/stage            {action: raise|lower|speak|audience, user}
from __future__ import annotations

import json
import re
import time

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel

from app import db, modules
from app.auth import get_current_user, require_perm, user_has_permission

from . import live, store

router = APIRouter(prefix="/api/chat", tags=["chat"])
RIGHT = "use_chat"


# Channel kinds that hold messages (unread counters). In a forum the "messages"
# of the channel itself are the starter posts; replies live in the post's thread.
MSG_KINDS = ("text", "forum")
CHANNEL_KINDS = ("text", "forum", "voice", "stage")


def _u(user: dict) -> str:
    require_perm(user, RIGHT)
    return user["id"]


def _settings() -> dict:
    try:
        return modules.get_settings("chat") or {}
    except Exception:
        return {}


def _users() -> list[dict]:
    out = []
    for u in db.list_users():
        try:
            if not user_has_permission(u, RIGHT):
                continue
        except Exception:
            pass
        out.append({"id": u["id"], "username": u["username"], "name": u.get("display_name") or u["username"]})
    return out


def _channel(cid: str, uid: str) -> dict:
    ch = store.get_channel(cid)
    if not ch:
        raise HTTPException(404, "Channel not found")
    if uid not in live.audience(ch):
        raise HTTPException(403, "No access to this channel")
    return ch


def _manager(server_id: str, uid: str) -> None:
    if store.role(server_id, uid) not in ("owner", "admin"):
        raise HTTPException(403, "Only owners and admins of the server may do this")


def _manages_channel(ch: dict, uid: str) -> bool:
    return bool(ch.get("server_id")) and store.role(ch["server_id"], uid) in ("owner", "admin")


# ------------------------------------------------------------------ state
class Bind(BaseModel):
    sid: str


@router.post("/bind")
async def bind(body: Bind, user: dict = Depends(get_current_user)):
    uid = _u(user)
    if not await live.bind(body.sid, uid):
        raise HTTPException(409, "Socket not connected")
    return {"ok": True}


def unread_summary(user: dict) -> dict:
    """For "My home": conversations / channels with unread messages."""
    uid = _u(user)
    items = []
    names = {u["id"]: u["name"] for u in _users()}
    dms = store.dm_list(uid)
    un = store.unread(uid, [d["id"] for d in dms])
    for d in dms:
        if d["id"] in un:
            other = [names.get(m, "?") for m in d["members"] if m != uid]
            items.append({"name": d["name"] or ", ".join(other) or "—", "unread": un[d["id"]]["unread"],
                          "mention": True, "target": d["id"]})
    for srv in store.my_servers(uid):
        chs = [c for c in store.channels(srv["id"]) if c["kind"] in MSG_KINDS]
        u2 = store.unread(uid, [c["id"] for c in chs])
        for c in chs:
            if c["id"] in u2 and u2[c["id"]]["mentions"]:
                items.append({"name": f"{srv['name']} · #{c['name']}", "unread": u2[c["id"]]["mentions"],
                              "mention": True, "target": c["id"]})
    return {"items": items, "total": sum(i["unread"] for i in items)}


@router.get("/state")
def state(user: dict = Depends(get_current_user)):
    uid = _u(user)
    servers = store.my_servers(uid)
    dms = store.dm_list(uid)
    ids = [d["id"] for d in dms]
    srv_unread = {}
    for s in servers:
        chs = [c["id"] for c in store.channels(s["id"]) if c["kind"] in MSG_KINDS]
        u = store.unread(uid, chs)
        srv_unread[s["id"]] = {"unread": sum(x["unread"] for x in u.values()),
                               "mentions": sum(x["mentions"] for x in u.values())}
    vis = set(ids) | {c["id"] for s in servers for c in store.channels(s["id"])}
    return {"me": uid, "servers": servers, "dms": dms, "dm_unread": store.unread(uid, ids),
            "server_unread": srv_unread, "online": live.online(), "users": _users(),
            "voice": {cid: live.voice_view(cid) for cid in list(live.voice) if cid in vis},
            "my_voice": live.voice_of(uid)}


@router.get("/config")
def config(user: dict = Depends(get_current_user)):
    _u(user)
    raw = str(_settings().get("ice_servers") or "")
    ice = [{"urls": x.strip()} for x in re.split(r"[\s,]+", raw) if x.strip()]
    tu, tp = str(_settings().get("turn_username") or ""), str(_settings().get("turn_password") or "")
    for s in ice:
        if s["urls"].startswith("turn") and tu:
            s.update(username=tu, credential=tp)
    return {"iceServers": ice, "max_upload_mb": int(_settings().get("max_upload_mb") or 25)}


# ------------------------------------------------------------------ servers
class ServerBody(BaseModel):
    name: str | None = None
    icon: str | None = None


@router.post("/servers")
async def create_server(body: ServerBody, user: dict = Depends(get_current_user)):
    uid = _u(user)
    name = (body.name or "").strip()[:60]
    if not name:
        raise HTTPException(400, "Name missing")
    return store.create_server(name, (body.icon or "").strip()[:8], uid)


@router.get("/servers/{sid}")
def get_server(sid: str, user: dict = Depends(get_current_user)):
    uid = _u(user)
    srv = store.get_server(sid)
    if not srv or not store.role(sid, uid):
        raise HTTPException(404, "Server not found")
    chs = store.channels(sid)
    un = store.unread(uid, [c["id"] for c in chs if c["kind"] in MSG_KINDS])
    return {"server": srv, "role": store.role(sid, uid), "channels": chs, "members": store.members(sid),
            "unread": un, "threads": store.active_threads([c["id"] for c in chs if c["kind"] == "text"], uid), "voice": {c["id"]: live.voice_view(c["id"]) for c in chs if c["id"] in live.voice}}


@router.patch("/servers/{sid}")
async def edit_server(sid: str, body: ServerBody, user: dict = Depends(get_current_user)):
    uid = _u(user)
    _manager(sid, uid)
    if body.name is not None and body.name.strip():
        store.run("UPDATE servers SET name=? WHERE id=?", (body.name.strip()[:60], sid))
    if body.icon is not None:
        store.run("UPDATE servers SET icon=? WHERE id=?", (body.icon.strip()[:8], sid))
    await live.to_users([m["user_id"] for m in store.members(sid)], "chat:server", {"server": sid})
    return store.get_server(sid)


@router.delete("/servers/{sid}")
async def delete_server(sid: str, user: dict = Depends(get_current_user)):
    uid = _u(user)
    if store.role(sid, uid) != "owner":
        raise HTTPException(403, "Only the owner may delete the server")
    ms = [m["user_id"] for m in store.members(sid)]
    store.run("DELETE FROM servers WHERE id=?", (sid,))
    await live.to_users(ms, "chat:server", {"server": sid, "deleted": True})
    return {"ok": True}


class MemberBody(BaseModel):
    user_id: str
    role: str = "member"


@router.post("/servers/{sid}/members")
async def add_member(sid: str, body: MemberBody, user: dict = Depends(get_current_user)):
    uid = _u(user)
    _manager(sid, uid)
    if body.role not in ("member", "admin"):
        raise HTTPException(400, "Role must be member or admin")
    if store.role(sid, body.user_id) == "owner":
        raise HTTPException(400, "The owner keeps the role owner")
    if not any(u["id"] == body.user_id for u in _users()):
        raise HTTPException(404, "User not found or without the chat right")
    store.set_member(sid, body.user_id, body.role)
    await live.to_users([m["user_id"] for m in store.members(sid)], "chat:server", {"server": sid})
    return {"ok": True}


@router.delete("/servers/{sid}/members/{member}")
async def remove_member(sid: str, member: str, user: dict = Depends(get_current_user)):
    uid = _u(user)
    if member != uid:
        _manager(sid, uid)
    if store.role(sid, member) == "owner":
        raise HTTPException(400, "The owner cannot leave - delete the server instead")
    ms = [m["user_id"] for m in store.members(sid)]
    store.set_member(sid, member, None)
    await live.to_users(ms, "chat:server", {"server": sid})
    return {"ok": True}


# ------------------------------------------------------------------ channels
class ChannelBody(BaseModel):
    kind: str = "text"
    name: str | None = None
    category: str | None = None
    topic: str | None = None
    position: int | None = None


@router.post("/servers/{sid}/channels")
async def add_channel(sid: str, body: ChannelBody, user: dict = Depends(get_current_user)):
    uid = _u(user)
    _manager(sid, uid)
    if body.kind not in CHANNEL_KINDS:
        raise HTTPException(400, "kind must be text, forum, voice or stage")
    name = (body.name or "").strip()[:60]
    if body.kind in MSG_KINDS:
        name = re.sub(r"\s+", "-", name.lower())
    if not name:
        raise HTTPException(400, "Name missing")
    ch = store.add_channel(sid, body.kind, name, (body.category or "").strip()[:40], uid)
    if body.topic:
        store.run("UPDATE channels SET topic=? WHERE id=?", (body.topic.strip()[:300], ch["id"]))
    await live.to_users([m["user_id"] for m in store.members(sid)], "chat:server", {"server": sid})
    return store.get_channel(ch["id"])


@router.patch("/channels/{cid}")
async def edit_channel(cid: str, body: ChannelBody, user: dict = Depends(get_current_user)):
    uid = _u(user)
    ch = _channel(cid, uid)
    if ch["server_id"]:
        _manager(ch["server_id"], uid)
    for k, lim in (("name", 60), ("topic", 300), ("category", 40)):
        v = getattr(body, k)
        if v is not None:
            store.run(f"UPDATE channels SET {k}=? WHERE id=?", (v.strip()[:lim], cid))
    if body.position is not None:
        store.run("UPDATE channels SET position=? WHERE id=?", (int(body.position), cid))
    await live.to_users(live.audience(ch), "chat:server", {"server": ch["server_id"], "channel": cid})
    return store.get_channel(cid)


@router.delete("/channels/{cid}")
async def delete_channel(cid: str, user: dict = Depends(get_current_user)):
    uid = _u(user)
    ch = _channel(cid, uid)
    if not ch["server_id"]:
        raise HTTPException(400, "Direct conversations cannot be deleted")
    _manager(ch["server_id"], uid)
    aud = live.audience(ch)
    store.run("DELETE FROM channels WHERE id=?", (cid,))
    await live.to_users(aud, "chat:server", {"server": ch["server_id"]})
    return {"ok": True}


class DmBody(BaseModel):
    users: list[str] = []
    name: str = ""
    group: bool = False      # True: always a group, also with one other person or only yourself


@router.post("/dms")
async def open_dm(body: DmBody, user: dict = Depends(get_current_user)):
    uid = _u(user)
    known = {u["id"] for u in _users()}
    others = [u for u in body.users if u in known and u != uid]
    group = body.group or bool(body.name.strip()) or not others
    ch = store.find_or_create_dm([uid, *others], uid, body.name.strip()[:60], group=group)
    ch["members"] = store.dm_members(ch["id"])
    await live.to_users(ch["members"], "chat:dms", {"channel": ch["id"]})
    return ch


@router.delete("/dms/{cid}")
async def close_dm(cid: str, leave: bool = False, user: dict = Depends(get_current_user)):
    """DM: close (hidden until a new message, messages are kept).
    Group: close the same way, or leave=1 to leave the group for good."""
    uid = _u(user)
    ch = _channel(cid, uid)
    if ch.get("server_id") or ch["kind"] not in ("dm", "group"):
        raise HTTPException(400, "Only direct messages and groups can be closed")
    if live.voice_of(uid) == cid:
        await live.voice_leave(uid)
    if ch["kind"] == "group" and leave:
        members = store.dm_members(cid)
        left = store.leave_group(cid, uid)
        if left:
            names = {u["id"]: u["name"] for u in _users()}
            msg = store.add_message(cid, None, uid, f"{names.get(uid, '?')} left the group", None, [], [], system=True)
            await live.to_users(store.dm_members(cid), "chat:message", {"channel": cid, "server": None, "kind": "group", "message": msg})
        await live.to_users(members, "chat:dms", {"channel": cid})
        return {"ok": True, "left": True}
    store.close_dm(cid, uid)
    await live.to_users([uid], "chat:dms", {"channel": cid})
    return {"ok": True, "closed": True}


# ------------------------------------------------------------------ messages
class MsgBody(BaseModel):
    text: str = ""
    reply_to: str | None = None
    thread: str | None = None
    files: list[dict] = []


def _mentions(text: str, ch: dict, uid: str) -> list[str]:
    users = {u["username"].lower(): u["id"] for u in _users()}
    found = []
    for name in re.findall(r"@([\w.\-]+)", text):
        n = name.lower()
        if n in ("everyone", "here") and (not ch["server_id"] or _manages_channel(ch, uid)):
            found.append("@everyone")
        elif n in users:
            found.append(users[n])
    return sorted(set(found))


@router.get("/channels/{cid}/messages")
def list_messages(cid: str, before: float | None = None, thread: str | None = None,
                  user: dict = Depends(get_current_user)):
    uid = _u(user)
    ch = _channel(cid, uid)
    if thread:
        th = store.get_thread(thread)
        if not th or th["channel_id"] != cid:
            raise HTTPException(404, "Thread not found")
    th = store.get_thread(thread) if thread else None
    return {"channel": ch, "messages": store.messages(cid, thread, before), "thread": th,
            "root": store.get_message(th["root_id"]) if th and not before else None}


@router.post("/channels/{cid}/messages")
async def send_message(cid: str, body: MsgBody, user: dict = Depends(get_current_user)):
    uid = _u(user)
    ch = _channel(cid, uid)
    text = (body.text or "").strip()[:4000]
    files = [{"id": str(f.get("id")), "name": str(f.get("name"))[:200], "size": int(f.get("size") or 0),
              "mime": str(f.get("mime") or "")[:100]} for f in (body.files or [])[:10] if f.get("id")]
    if not text and not files:
        raise HTTPException(400, "Empty message")
    if body.thread:
        th = store.get_thread(body.thread)
        if not th or th["channel_id"] != cid:
            raise HTTPException(404, "Thread not found")
    elif ch["kind"] == "forum":
        raise HTTPException(400, "In a forum, write inside a post or create a new post")
    msg = store.add_message(cid, body.thread, uid, text, body.reply_to, files, _mentions(text, ch, uid))
    await live.to_users(live.audience(ch), "chat:message", {"channel": cid, "server": ch["server_id"],
                                                            "kind": ch["kind"], "message": msg})
    return msg


class EditBody(BaseModel):
    text: str


def _msg(mid: str, uid: str):
    m = store.get_message(mid)
    if not m:
        raise HTTPException(404, "Message not found")
    ch = _channel(m["channel_id"], uid)
    return m, ch


@router.patch("/messages/{mid}")
async def edit_message(mid: str, body: EditBody, user: dict = Depends(get_current_user)):
    uid = _u(user)
    m, ch = _msg(mid, uid)
    if m["author_id"] != uid:
        raise HTTPException(403, "Only the author may edit")
    store.edit_message(mid, body.text.strip()[:4000])
    msg = store.get_message(mid)
    await live.to_users(live.audience(ch), "chat:message-edit", {"channel": ch["id"], "message": msg})
    return msg


@router.delete("/messages/{mid}")
async def delete_message(mid: str, user: dict = Depends(get_current_user)):
    uid = _u(user)
    m, ch = _msg(mid, uid)
    if m["author_id"] != uid and not _manages_channel(ch, uid):
        raise HTTPException(403, "Only the author or a server admin may delete")
    store.delete_message(mid)
    await live.to_users(live.audience(ch), "chat:message-edit", {"channel": ch["id"], "message": store.get_message(mid)})
    return {"ok": True}


class ReactBody(BaseModel):
    emoji: str


@router.post("/messages/{mid}/react")
async def react(mid: str, body: ReactBody, user: dict = Depends(get_current_user)):
    uid = _u(user)
    m, ch = _msg(mid, uid)
    e = body.emoji.strip()[:16]
    if not e:
        raise HTTPException(400, "Emoji missing")
    store.toggle_reaction(mid, uid, e)
    msg = store.get_message(mid)
    await live.to_users(live.audience(ch), "chat:message-edit", {"channel": ch["id"], "message": msg})
    return msg


class ThreadBody(BaseModel):
    name: str = ""


@router.post("/messages/{mid}/thread")
async def start_thread(mid: str, body: ThreadBody, user: dict = Depends(get_current_user)):
    uid = _u(user)
    m, ch = _msg(mid, uid)
    if m.get("thread_id"):
        raise HTTPException(400, "Threads cannot be nested")
    name = (body.name or m["text"][:40] or "Thread").strip()[:80]
    th = store.create_thread(ch["id"], mid, name, uid)
    await live.to_users(live.audience(ch), "chat:message-edit", {"channel": ch["id"], "message": store.get_message(mid)})
    await live.to_users(live.audience(ch), "chat:thread", {"channel": ch["id"], "server": ch["server_id"], "thread": th})
    return th


@router.get("/channels/{cid}/threads")
def list_threads(cid: str, user: dict = Depends(get_current_user)):
    uid = _u(user)
    _channel(cid, uid)
    return {"threads": store.threads_overview(cid, uid)}


@router.get("/search")
def search(q: str, server: str | None = None, channel: str | None = None, user: dict = Depends(get_current_user)):
    """Full-text search in a server (all text/forum channels incl. threads) or in one DM/group."""
    uid = _u(user)
    text = q.strip()[:100]
    if len(text) < 2:
        return {"results": []}
    if server:
        if not store.role(server, uid):
            raise HTTPException(404, "Server not found")
        chs = [c for c in store.channels(server) if c["kind"] in MSG_KINDS]
    elif channel:
        chs = [_channel(channel, uid)]
    else:
        chs = [c for c in store.dm_list(uid)]
    names = {c["id"]: (("#" + c["name"]) if c.get("server_id") else (c.get("name") or "DM")) for c in chs}
    res = store.search([c["id"] for c in chs], text)
    for m in res:
        th = store.get_thread(m["thread_id"]) if m.get("thread_id") else None
        m["where"] = names.get(m["channel_id"], "") + (f" › {th['name']}" if th else "")
    return {"results": res}


class PostBody(BaseModel):
    title: str
    text: str = ""
    files: list[dict] = []


@router.post("/channels/{cid}/posts")
async def create_post(cid: str, body: PostBody, user: dict = Depends(get_current_user)):
    """Forum: new post = starter message + thread with the title."""
    uid = _u(user)
    ch = _channel(cid, uid)
    if ch["kind"] != "forum":
        raise HTTPException(400, "Posts only exist in forum channels")
    title = (body.title or "").strip()[:100]
    if not title:
        raise HTTPException(400, "Title missing")
    text = (body.text or "").strip()[:4000]
    files = [{"id": str(f.get("id")), "name": str(f.get("name"))[:200], "size": int(f.get("size") or 0),
              "mime": str(f.get("mime") or "")[:100]} for f in (body.files or [])[:10] if f.get("id")]
    msg = store.add_message(cid, None, uid, text or title, None, files, _mentions(text, ch, uid))
    th = store.create_thread(cid, msg["id"], title, uid)
    await live.to_users(live.audience(ch), "chat:message", {"channel": cid, "server": ch["server_id"],
                                                            "kind": ch["kind"], "message": store.get_message(msg["id"])})
    await live.to_users(live.audience(ch), "chat:thread", {"channel": cid, "server": ch["server_id"], "thread": th})
    return th


class ReadBody(BaseModel):
    target: str


@router.post("/read")
def mark_read(body: ReadBody, user: dict = Depends(get_current_user)):
    uid = _u(user)
    th = store.get_thread(body.target)
    _channel(th["channel_id"] if th else body.target, uid)
    store.mark_read(uid, body.target)
    return {"ok": True}


# ------------------------------------------------------------------ files
@router.post("/channels/{cid}/upload")
async def upload(cid: str, file: UploadFile = File(...), user: dict = Depends(get_current_user)):
    uid = _u(user)
    _channel(cid, uid)
    limit = int(_settings().get("max_upload_mb") or 25) * 1024 * 1024
    data = await file.read(limit + 1)
    if len(data) > limit:
        raise HTTPException(413, f"File larger than {limit // 1024 // 1024} MB")
    fid = store.new_id()
    store.FILES.mkdir(parents=True, exist_ok=True)
    (store.FILES / fid).write_bytes(data)
    meta = {"id": fid, "name": (file.filename or "file")[:200], "size": len(data),
            "mime": (file.content_type or "application/octet-stream")[:100], "channel": cid, "by": uid, "at": time.time()}
    (store.FILES / f"{fid}.json").write_text(json.dumps(meta), encoding="utf-8")
    return {k: meta[k] for k in ("id", "name", "size", "mime")}


@router.get("/files/{fid}")
def get_file(fid: str, user: dict = Depends(get_current_user)):
    uid = _u(user)
    if not re.fullmatch(r"[0-9a-f]{16}", fid):
        raise HTTPException(404, "File not found")
    try:
        meta = json.loads((store.FILES / f"{fid}.json").read_text(encoding="utf-8"))
    except OSError:
        raise HTTPException(404, "File not found") from None
    _channel(meta["channel"], uid)
    inline = str(meta.get("mime", "")).startswith(("image/", "video/", "audio/"))
    return FileResponse(str(store.FILES / fid), media_type=meta.get("mime") or "application/octet-stream",
                        filename=meta.get("name") or "file",
                        content_disposition_type="inline" if inline else "attachment")


# ------------------------------------------------------------------ voice / stage
class JoinBody(BaseModel):
    sid: str


@router.post("/voice/{cid}/join")
async def voice_join(cid: str, body: JoinBody, user: dict = Depends(get_current_user)):
    uid = _u(user)
    ch = _channel(cid, uid)
    if ch["kind"] not in ("voice", "stage", "dm", "group"):
        raise HTTPException(400, "Not a voice channel")
    if live.user_of(body.sid) != uid:
        if not await live.bind(body.sid, uid):
            raise HTTPException(409, "Socket not connected")
    was_empty = not live.voice.get(cid)
    parts = await live.voice_join(cid, uid, body.sid, _manages_channel(ch, uid))
    if ch["kind"] in ("dm", "group") and was_empty:
        # a call in a direct conversation: let the others' dashboards ring
        await live.to_users([m for m in store.dm_members(cid) if m != uid], "chat:ring",
                            {"channel": cid, "from": uid})
    return {"participants": parts, "channel": ch}


@router.post("/voice/leave")
async def voice_leave(user: dict = Depends(get_current_user)):
    uid = _u(user)
    cid = await live.voice_leave(uid)
    return {"ok": True, "channel": cid}


class StageBody(BaseModel):
    action: str
    user: str | None = None


@router.post("/voice/{cid}/stage")
async def stage(cid: str, body: StageBody, user: dict = Depends(get_current_user)):
    uid = _u(user)
    ch = _channel(cid, uid)
    if ch["kind"] != "stage":
        raise HTTPException(400, "Not a stage channel")
    parts = live.voice.get(cid) or {}
    if uid not in parts:
        raise HTTPException(409, "Join the stage first")
    target = body.user or uid
    if target not in parts:
        raise HTTPException(404, "User not on the stage")
    mod = _manages_channel(ch, uid)
    if body.action == "raise" and target == uid:
        parts[uid]["hand"] = True
    elif body.action == "lower" and (target == uid or mod):
        parts[target]["hand"] = False
    elif body.action == "speak" and mod:
        parts[target].update(speaker=True, hand=False)
    elif body.action == "audience" and (target == uid or mod):
        parts[target].update(speaker=False, video=False, screen=False)
    else:
        raise HTTPException(403, "Only stage moderators (server admins) may do this")
    await live.voice_changed(cid)
    return {"participants": live.voice_view(cid)}
