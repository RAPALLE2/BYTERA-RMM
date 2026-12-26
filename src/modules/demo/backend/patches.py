"""
patches.py - small, reversible patches inside the running core.

Why patches: the core must not depend on a module and a module may not change
core files. What the demo needs happens at a few well defined places, so it is
done there at runtime and put back on disabling:

  1. sockets.send_to_agent  - every "screen-start" goes to the agent with
     require_consent = False. The agent then connects right away: no dialog,
     no 30 second wait, no session window. (Rights are still checked by the
     core before; this only removes the question to the person at the device.)
  2. sio.handlers["/dashboard"][event] - dashboard socket events that would
     execute, change or reveal too much are answered instead of run:
       * terminal: a READ-ONLY terminal. term-open opens a window with a
         notice, but no shell is ever started on the agent; typed keys are
         dropped. (Setting allow_terminal switches this off.)
       * screen-input (mouse/keyboard) is dropped - view only
         (setting allow_screen_control).
       * file upload in the remote screen, registry writes, Windows update
         switch, virtual display install/remove, RDP start, live backend log.
"""
from __future__ import annotations

import time

from app import modules

MSG = "Demo mode: this action is disabled so the demo stays usable for everyone."
TERMINAL_MSG = "Demo mode: the terminal is read-only. Nothing you type is executed here."

_ALWAYS_BLOCKED = {"vdisplay-install", "vdisplay-remove", "wu-auto", "backend-log-open", "rdp-start"}
_TERMINAL_OPEN = "term-open"
_TERMINAL_INPUT = "term-input"
_TERMINAL_OTHER = {"term-share", "term-join"}
_SCREEN_CONTROL = "screen-input"
_FILE_EVENTS = {"screen-file-chunk"}
_REGISTRY_READ = {"list", "get"}
_WRAPPED = (_ALWAYS_BLOCKED | _TERMINAL_OTHER | _FILE_EVENTS
            | {"registry", _TERMINAL_OPEN, _TERMINAL_INPUT, _SCREEN_CONTROL})
_NS = "/dashboard"

_toasted: dict[tuple, float] = {}          # (sid, event) -> last toast, so mouse moves do not spam
_fake_sessions: dict[str, bool] = {}       # session -> "input notice already shown"


def _flag(key: str, default: bool = True) -> bool:
    v = modules.setting("demo", key, default)
    if isinstance(v, str):
        return v.strip().lower() in ("1", "true", "yes", "on")
    return bool(v)


def _banner() -> str:
    text = str(modules.setting("demo", "terminal_message", TERMINAL_MSG) or TERMINAL_MSG)
    return f"\r\n\x1b[33m{text}\x1b[0m\r\n"


def _first_arg(args: tuple) -> dict:
    return args[0] if args and isinstance(args[0], dict) else {}


def _blocked(event: str, args: tuple) -> bool:
    if event in _ALWAYS_BLOCKED:
        return True
    if event in (_TERMINAL_OPEN, _TERMINAL_INPUT) or event in _TERMINAL_OTHER:
        return not _flag("allow_terminal", False)
    if event == _SCREEN_CONTROL:
        return not _flag("allow_screen_control", False)
    if event in _FILE_EVENTS:
        return not _flag("allow_files", False)
    if event == "registry":                       # reading is fine, writing is not
        return (_first_arg(args).get("op") or "list") not in _REGISTRY_READ
    return False


def install(ctx) -> None:
    from app import sockets
    sio = sockets.sio

    # ---- 1. remote screen without a prompt --------------------------------
    cur = sockets.send_to_agent
    orig_send = getattr(cur, "_bytera_demo_orig", cur)      # reload-safe

    async def send_to_agent_demo(client_id, event, data):
        try:
            if event == "screen-start" and isinstance(data, dict) and _flag("instant_screen", True):
                data = {**data, "require_consent": False}
        except Exception:                                   # never block the screen because of us
            pass
        return await orig_send(client_id, event, data)

    send_to_agent_demo._bytera_demo_orig = orig_send
    sockets.send_to_agent = send_to_agent_demo

    # ---- 2. dashboard socket events ----------------------------------------
    async def toast(sid, ev, every: float = 0.0):
        now = time.monotonic()
        if every and now - _toasted.get((sid, ev), 0.0) < every:
            return
        _toasted[(sid, ev)] = now
        if len(_toasted) > 5000:                            # bounded
            _toasted.clear()
        await sio.emit("notify", {"message": MSG, "level": "warning"}, to=sid, namespace=_NS)

    async def fake_terminal(sid, ev, args):
        """The read-only terminal: a window with a notice, no shell on the agent."""
        data = _first_arg(args)
        session, cid = data.get("session"), data.get("clientId")
        if ev == _TERMINAL_OPEN:
            if len(_fake_sessions) > 5000:
                _fake_sessions.clear()
            _fake_sessions[session] = False
            await sio.emit("term-ack", {"session": session, "agent_online": True}, to=sid, namespace=_NS)
            await sio.emit("term-output", {"id": cid, "session": session, "data": _banner()},
                           to=sid, namespace=_NS)
        elif _fake_sessions.get(session) is False:          # keys typed: remind once, then stay quiet
            _fake_sessions[session] = True
            await sio.emit("term-output", {"id": cid, "session": session, "data": _banner()},
                           to=sid, namespace=_NS)

    table = sio.handlers.setdefault(_NS, {})
    for ev in _WRAPPED:
        cur_h = table.get(ev)
        if cur_h is None:
            continue
        orig = getattr(cur_h, "_bytera_demo_orig", cur_h)

        async def guarded(sid, *args, _orig=orig, _ev=ev, **kw):
            try:
                if _blocked(_ev, args):
                    if _ev in (_TERMINAL_OPEN, _TERMINAL_INPUT):
                        await fake_terminal(sid, _ev, args)
                    elif _ev == _SCREEN_CONTROL:
                        await toast(sid, _ev, every=15.0)   # one hint, not one per mouse move
                    else:
                        await toast(sid, _ev)
                    return None
            except Exception:
                pass
            return await _orig(sid, *args, **kw)

        guarded._bytera_demo_orig = orig
        table[ev] = guarded


def uninstall(ctx) -> None:
    from app import sockets
    cur = sockets.send_to_agent
    orig = getattr(cur, "_bytera_demo_orig", None)
    if orig is not None:
        sockets.send_to_agent = orig
    table = sockets.sio.handlers.get(_NS, {})
    for ev, h in list(table.items()):
        o = getattr(h, "_bytera_demo_orig", None)
        if o is not None:
            table[ev] = o
    _toasted.clear()
    _fake_sessions.clear()
