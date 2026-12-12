"""
service_watch.py (Core)
-----------------------
Per-client watch list of important system services.

Every CHECK_INTERVAL_S seconds the backend asks each ONLINE client that has a
watch list for the state of exactly those services. It uses the normal
command execution (request_exec), so no agent update is needed:
  Windows: Get-Service
  Linux:   systemctl is-active

On a change the notification triggers fire (module "notify"):
  service_down -> a watched service stopped, failed or is missing
  service_up   -> it is running again

Storage (settings table):
  svc_watch       {"<client_id>": ["Spooler", "sshd", ...]}
  svc_watch_last  {"<client_id>": {"<service>": "running"|"stopped"|...}}
                  last reported state, so a backend restart does not report
                  the same stopped service again.
"""

import asyncio
import json
import re
import shlex
import time

from app import db

CHECK_INTERVAL_S = 60
MAX_WATCH = 50
DOWN_STATES = ("stopped", "failed", "missing")

# Service names: Windows service names and systemd unit names.
_NAME_RE = re.compile(r"^[A-Za-z0-9_.@:+\- ]{1,120}$")

# Live state per client (memory): {cid: {name: {"state", "since", "checked"}}}
_state: dict[str, dict[str, dict]] = {}
_running = True


def valid_name(name: str) -> bool:
    return bool(_NAME_RE.match(name or "")) and not name.startswith("-")


def _load(key: str) -> dict:
    try:
        data = json.loads(db.get_setting(key, "{}") or "{}")
    except (TypeError, ValueError):
        data = {}
    return data if isinstance(data, dict) else {}


def get_all() -> dict:
    """All watch lists {client_id: [names]}."""
    out = {}
    for cid, names in _load("svc_watch").items():
        if isinstance(names, list):
            out[str(cid)] = [str(n) for n in names if valid_name(str(n))][:MAX_WATCH]
        else:
            pass
    return out


def get_watch(client_id: str) -> list:
    return get_all().get(client_id, [])


def set_watch(client_id: str, names: list) -> list:
    """Stores the watch list of a client (invalid names are dropped)."""
    clean = []
    for n in names or []:
        n = str(n).strip()
        if valid_name(n) and n not in clean:
            clean.append(n)
        else:
            pass
    clean = clean[:MAX_WATCH]
    data = get_all()
    if clean:
        data[client_id] = clean
    else:
        data.pop(client_id, None)
    db.set_setting("svc_watch", json.dumps(data))
    # Forget state of services that are no longer watched.
    cur = _state.get(client_id, {})
    for n in list(cur):
        if n not in clean:
            cur.pop(n, None)
        else:
            pass
    last = _load("svc_watch_last")
    if client_id in last and isinstance(last[client_id], dict):
        last[client_id] = {k: v for k, v in last[client_id].items() if k in clean}
        if not last[client_id]:
            last.pop(client_id, None)
        else:
            pass
        db.set_setting("svc_watch_last", json.dumps(last))
    else:
        pass
    return clean


def get_state(client_id: str) -> dict:
    return dict(_state.get(client_id, {}))


# ------------------------------------------------------------------
# Status commands and parsers
# ------------------------------------------------------------------

def _ps_quote(s: str) -> str:
    return "'" + s.replace("'", "''") + "'"


def win_status_script(names: list) -> str:
    arr = ",".join(_ps_quote(n) for n in names)
    return (
        "$ErrorActionPreference='SilentlyContinue'\n"
        f"$names=@({arr})\n"
        "$out=foreach($x in $names){ $s=Get-Service -Name $x -ErrorAction SilentlyContinue;"
        " if($s){[pscustomobject]@{n=$x;s=[string]$s.Status}} else {[pscustomobject]@{n=$x;s='Missing'}} }\n"
        "ConvertTo-Json -Compress -InputObject @($out)\n"
    )


def linux_status_cmd(names: list) -> str:
    units = " ".join(shlex.quote(n) for n in names)
    return (f'for u in {units}; do printf "%s\\t%s\\n" "$u" '
            f'"$(systemctl is-active -- "$u" 2>/dev/null || true)"; done')


_WIN_MAP = {"running": "running", "stopped": "stopped", "missing": "missing", "paused": "stopped"}
_LINUX_MAP = {"active": "running", "inactive": "stopped", "failed": "failed", "unknown": "missing", "": "missing"}


def parse_windows_status(stdout: str) -> dict:
    try:
        data = json.loads((stdout or "").strip() or "[]")
    except ValueError:
        return {}
    if isinstance(data, dict):
        data = [data]
    else:
        pass
    out = {}
    for r in data if isinstance(data, list) else []:
        if isinstance(r, dict) and r.get("n"):
            out[str(r["n"])] = _WIN_MAP.get(str(r.get("s") or "").lower(), "other")
        else:
            pass
    return out


def parse_linux_status(stdout: str) -> dict:
    out = {}
    for line in (stdout or "").splitlines():
        if "\t" not in line:
            continue
        name, st = line.split("\t", 1)
        out[name.strip()] = _LINUX_MAP.get(st.strip().lower(), "other")
    return out


# ------------------------------------------------------------------
# Check + notify
# ------------------------------------------------------------------

async def _notify(client_id: str, name: str, new: str) -> None:
    from app import notifier
    from router.admin_routes import build_notification
    try:
        c = await db.call(db.get_client, client_id)
    except Exception:
        c = None
    host = (c or {}).get("hostname") or client_id
    if new in DOWN_STATES:
        word = {"stopped": "stopped", "failed": "failed", "missing": "is not installed / not found"}[new]
        n = build_notification(f"Service '{name}' on {host} {word}.",
                               head=f"Service down - {host}", client=host, service=name, level="error")
        await notifier.fire_event("service_down", client_id=client_id, notification=n,
                                  dedupe_key=f"{client_id}:{name}")
    else:
        n = build_notification(f"Service '{name}' on {host} is running again.",
                               head=f"Service up - {host}", client=host, service=name, level="info")
        await notifier.fire_event("service_up", client_id=client_id, notification=n,
                                  dedupe_key=f"{client_id}:{name}")


async def check_client(client_id: str) -> dict:
    """Reads the state of the watched services of one client and reports
    changes. Returns the current state dict. Raises if the client is offline."""
    from app.sockets import request_exec
    names = get_watch(client_id)
    if not names:
        _state.pop(client_id, None)
        return {}
    c = await db.call(db.get_client, client_id)
    is_win = str((c or {}).get("platform") or "").lower().startswith("win")
    if is_win:
        res = await request_exec(client_id, win_status_script(names), timeout_seconds=40, shell="powershell")
        states = parse_windows_status((res or {}).get("stdout") or "")
    else:
        res = await request_exec(client_id, linux_status_cmd(names), timeout_seconds=30)
        states = parse_linux_status((res or {}).get("stdout") or "")
    now = int(time.time())
    cur = _state.setdefault(client_id, {})
    last_all = _load("svc_watch_last")
    last = last_all.get(client_id) if isinstance(last_all.get(client_id), dict) else {}
    changed_last = False
    for name in names:
        new = states.get(name)
        if new is None:
            continue                      # no answer for this one: keep the old state
        old = cur.get(name, {}).get("state")
        if old != new:
            cur[name] = {"state": new, "since": now, "checked": now}
        else:
            cur[name]["checked"] = now
        if new == "other":
            continue                      # starting/stopping: wait for the next check
        reported = last.get(name)
        was_down = reported in DOWN_STATES
        if new in DOWN_STATES and not was_down:
            await _notify(client_id, name, new)
        elif new == "running" and was_down:
            await _notify(client_id, name, new)
        else:
            pass
        if reported != new:
            last[name] = new
            changed_last = True
        else:
            pass
    if changed_last:
        last_all[client_id] = last
        db.set_setting("svc_watch_last", json.dumps(last_all))
    else:
        pass
    return dict(cur)


async def watch_loop() -> None:
    """Background loop (supervised in main.py)."""
    from app.sockets import state as _sock_state
    while _running:
        await asyncio.sleep(CHECK_INTERVAL_S)
        try:
            watch = get_all()
        except Exception as e:
            print(f"[svc-watch] could not read watch lists: {e}")
            continue
        for cid in watch:
            if cid not in _sock_state.client_id_to_sid:
                continue                  # offline: the offline alarm covers it
            try:
                await check_client(cid)
            except Exception as e:
                print(f"[svc-watch] check of {cid} failed: {e}")
