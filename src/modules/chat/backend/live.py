# live.py (module "chat") - realtime: sockets, presence, voice, signaling
# ------------------------------------------------------------------------
# The dashboard socket namespace has no login of its own. Therefore a browser
# binds its socket to its login via REST (POST /api/chat/bind {sid}); only
# bound sockets get chat events and may send signaling. Sender identities
# always come from this binding, never from the message.
#
# Rooms: "cu:<user id>" per user (all tabs of a user).
# Voice / stage channels and calls in DMs: who is inside, muted, camera,
# screen; on stage channels additionally speaker / raised hand.
# WebRTC runs directly between the browsers (mesh); the backend only relays
# the signaling ("chat:rtc") between two participants of the SAME channel.
from __future__ import annotations

import asyncio
import time

from . import store

_bound: dict[str, str] = {}             # socket id -> user id
_sids: dict[str, set[str]] = {}         # user id -> socket ids
voice: dict[str, dict[str, dict]] = {}  # channel id -> user id -> state
_sio = None


def sio():
    global _sio
    if _sio is None:
        from app.sockets import sio as s
        _sio = s
    return _sio


def online() -> list[str]:
    return [u for u, s in _sids.items() if s]


def user_of(sid: str) -> str | None:
    return _bound.get(sid)


async def bind(sid: str, uid: str) -> bool:
    s = sio()
    try:
        if not s.manager.is_connected(sid, "/dashboard"):
            return False
    except Exception:
        pass
    old = _bound.get(sid)
    if old and old != uid:
        _sids.get(old, set()).discard(sid)
    first = not _sids.get(uid)
    _bound[sid] = uid
    _sids.setdefault(uid, set()).add(sid)
    await s.enter_room(sid, f"cu:{uid}", namespace="/dashboard")
    # reconnected while in a voice channel: keep the participant alive on the new socket
    cid = voice_of(uid)
    if cid and uid in voice.get(cid, {}):
        st = voice[cid][uid]
        try:
            alive = s.manager.is_connected(st.get("sid"), "/dashboard")
        except Exception:
            alive = False
        if not alive:
            st["sid"] = sid
    if first:
        await broadcast_presence(uid, True)
    return True


async def to_users(uids, event: str, data: dict) -> None:
    s = sio()
    for u in set(uids):
        try:
            await s.emit(event, data, room=f"cu:{u}", namespace="/dashboard")
        except Exception:
            pass


def audience(channel: dict) -> list[str]:
    if channel.get("server_id"):
        return [m["user_id"] for m in store.members(channel["server_id"])]
    return store.dm_members(channel["id"])


async def broadcast_presence(uid: str, on: bool) -> None:
    # everybody who shares a server or a DM with the user
    peers = {uid}
    for srv in store.my_servers(uid):
        peers.update(m["user_id"] for m in store.members(srv["id"]))
    for dm in store.dm_list(uid):
        peers.update(dm["members"])
    await to_users(peers, "chat:presence", {"user": uid, "online": on})


# ------------------------------------------------------------------ voice
def voice_of(uid: str) -> str | None:
    for cid, parts in voice.items():
        if uid in parts:
            return cid
    return None


def voice_view(cid: str) -> list[dict]:
    return [{"user": u, **st} for u, st in (voice.get(cid) or {}).items()]


async def voice_changed(cid: str) -> None:
    ch = store.get_channel(cid)
    if not ch:
        return
    await to_users(audience(ch), "chat:voice", {"channel": cid, "participants": voice_view(cid)})


async def voice_join(cid: str, uid: str, sid: str, stage_mod: bool) -> list[dict]:
    old = voice_of(uid)
    if old and old != cid:
        await voice_leave(uid)
    ch = store.get_channel(cid)
    parts = voice.setdefault(cid, {})
    speaker = True
    if ch and ch["kind"] == "stage":
        speaker = stage_mod and not parts       # the first moderator opens the stage as speaker
    parts[uid] = {"sid": sid, "muted": False, "deaf": False, "video": False, "screen": False,
                  "speaker": speaker, "hand": False, "since": time.time()}
    await voice_changed(cid)
    return voice_view(cid)


async def voice_leave(uid: str) -> str | None:
    cid = voice_of(uid)
    if not cid:
        return None
    voice[cid].pop(uid, None)
    if not voice[cid]:
        voice.pop(cid, None)
    await voice_changed(cid)
    return cid


# ------------------------------------------------------------------ socket events
async def on_rtc(sid, data):
    """WebRTC signaling between two participants of the same voice channel."""
    me = user_of(sid)
    d = data or {}
    cid, to = str(d.get("channel") or ""), str(d.get("to") or "")
    parts = voice.get(cid) or {}
    if not me or me not in parts or to not in parts:
        return
    # To ALL sockets of the user, not to the socket id from the moment of joining:
    # behind a reverse proxy the socket reconnects (new id) and signals sent to the
    # old id were silently lost (picture/sound captured but never transmitted).
    # Tabs that are not in this voice channel ignore the signal.
    await sio().emit("chat:rtc", {"from": me, "channel": cid, "data": d.get("data")},
                     room=f"cu:{to}", namespace="/dashboard")


async def on_voice_state(sid, data):
    me = user_of(sid)
    d = data or {}
    cid = voice_of(me) if me else None
    if not cid:
        return
    st = voice[cid][me]
    for k in ("muted", "deaf", "video", "screen"):
        if k in d:
            st[k] = bool(d[k])
    await voice_changed(cid)


async def on_typing(sid, data):
    me = user_of(sid)
    cid = str((data or {}).get("channel") or "")
    ch = store.get_channel(cid) if me else None
    if not ch or me not in audience(ch):
        return
    await to_users([u for u in audience(ch) if u != me], "chat:typing",
                   {"channel": cid, "thread": (data or {}).get("thread"), "user": me})


GRACE = 15          # seconds a voice participant may be without a socket (reconnect)


async def prune_loop(ctx=None):
    """Remove sockets that are gone (tab closed): presence + voice."""
    while True:
        await asyncio.sleep(5)
        s = sio()
        for sid, uid in list(_bound.items()):
            try:
                alive = s.manager.is_connected(sid, "/dashboard")
            except Exception:
                alive = True
            if alive:
                continue
            _bound.pop(sid, None)
            _sids.get(uid, set()).discard(sid)
            if not _sids.get(uid):
                _sids.pop(uid, None)
                await broadcast_presence(uid, False)
        # Voice participants whose socket is gone: move to another live socket of the
        # same user (reconnect behind a proxy), otherwise drop them after a grace time.
        now_ = time.time()
        for cid, parts in list(voice.items()):
            for uid, st in list(parts.items()):
                try:
                    alive = s.manager.is_connected(st.get("sid"), "/dashboard")
                except Exception:
                    alive = True
                if alive:
                    st.pop("lost", None)
                    continue
                other = next(iter(_sids.get(uid) or ()), None)
                if other:
                    st["sid"] = other
                    st.pop("lost", None)
                    continue
                st.setdefault("lost", now_)
                if now_ - st["lost"] > GRACE:
                    await voice_leave(uid)


def register() -> None:
    s = sio()
    s.on("chat:rtc", on_rtc, namespace="/dashboard")
    s.on("chat:voice-state", on_voice_state, namespace="/dashboard")
    s.on("chat:typing", on_typing, namespace="/dashboard")
