"""
routers/clients_routes.py
----------------------------
Everything about the managed devices (clients) themselves.

Endpoints:
  GET    /api/clients                 -> all clients + online status + live metrics
  GET    /api/clients/{id}            -> a single client
  PUT    /api/clients/{id}            -> edit client (edit dialog:
                                          tenant/location/name/color/active/...)
  DELETE /api/clients/{id}            -> delete client
  POST   /api/clients/{id}/exec       -> run a shell command on the client (terminal)
  POST   /api/clients/bulk-exec       -> shell command on SEVERAL clients at once
  GET    /api/clients/{id}/fs         -> list folder contents on the client (file station)
"""

import asyncio
import base64
import json
import re
import time
from datetime import datetime

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import PlainTextResponse
from pydantic import BaseModel

from app import bgjobs, db
from app.auth import (
    get_current_user, require_perm, can_access_client,
    visible_client_ids, user_has_permission,
)
from app.sockets import state, request_exec, request_fs_list, request_proc_list, request_proc_view, request_proc_kill, request_fs_read, request_fs_op, send_to_agent, sio


def _perm(user: dict, perm: str, client_id: str) -> None:
    """Client permission check (argument order of the queue/blackbox routes)."""
    _require_client_perm(user, client_id, perm)


def _require_client_perm(user: dict, client_id: str, perm: str) -> None:
    """Checks a client-related permission; raises 404 instead of 403 if the
    client is not visible to the user at all (hidden clients stay hidden)."""
    if not can_access_client(user, client_id):
        raise HTTPException(404, "Client not found")
    require_perm(user, perm, client_id)

router = APIRouter(prefix="/api/clients", tags=["clients"])


# ==================================================================
# Client websites (quick access + favorites + uptime monitoring)
# ==================================================================

# Allowed notification modes for uptime monitoring:
#   'up'     -> notification when a scan SUCCEEDED (on status change)
#   'down'   -> notification when a scan FAILED (on status change)
#   'always' -> notification after EVERY scan (success and failure)
_NOTIFY_MODES = {"up", "down", "always"}


class WebsiteBody(BaseModel):
    name: str
    url: str
    favorite: bool = False
    monitor_enabled: bool = False
    monitor_notify: str = "down"              # 'up' | 'down' | 'always'
    monitor_interval_seconds: int = 300       # delay between scans
    open_mode: str = "external"               # 'external' tab | 'internal' browser window


class WebsiteUpdateBody(BaseModel):
    name: str | None = None
    url: str | None = None
    favorite: bool | None = None
    monitor_enabled: bool | None = None
    monitor_notify: str | None = None
    monitor_interval_seconds: int | None = None
    open_mode: str | None = None


def _validate_website(url: str | None, notify: str | None, interval: int | None) -> None:
    if url is not None and not (url.startswith("http://") or url.startswith("https://")):
        raise HTTPException(400, "The URL must start with http:// or https://")
    if notify is not None and notify not in _NOTIFY_MODES:
        raise HTTPException(400, "monitor_notify must be 'up', 'down' or 'always'")
    if interval is not None and interval < 10:
        raise HTTPException(400, "The scan interval must be at least 10 seconds")


def _validate_open_mode(mode: str | None) -> None:
    if mode is not None and mode not in ("external", "internal"):
        raise HTTPException(400, "open_mode must be 'external' or 'internal'")


# Important: define the literal route BEFORE the /{client_id}/... routes.
@router.get("/websites/favorites")
def get_favorite_websites(user: dict = Depends(get_current_user)):
    """All websites pinned as favorites - filtered to clients the user is
    allowed to see at all."""
    favs = db.list_favorite_websites()
    visible = visible_client_ids(user, [w["client_id"] for w in favs])
    return [w for w in favs if w["client_id"] in visible]


@router.get("/{client_id}/websites")
def get_client_websites(client_id: str, user: dict = Depends(get_current_user)):
    if not db.get_client(client_id) or not can_access_client(user, client_id):
        raise HTTPException(404, "Client not found")
    _require_client_perm(user, client_id, "c_websites_view")
    return db.list_client_websites(client_id)


@router.post("/{client_id}/websites")
def create_client_website(client_id: str, body: WebsiteBody,
                                user: dict = Depends(get_current_user)):
    if not db.get_client(client_id):
        raise HTTPException(404, "Client not found")
    _require_client_perm(user, client_id, "c_websites_edit")
    _validate_website(body.url, body.monitor_notify, body.monitor_interval_seconds)
    _validate_open_mode(body.open_mode)

    w = db.create_client_website(
        client_id, body.name.strip(), body.url.strip(),
        favorite=body.favorite, monitor_enabled=body.monitor_enabled,
        monitor_notify=body.monitor_notify,
        monitor_interval_seconds=body.monitor_interval_seconds,
        open_mode=body.open_mode,
    )
    db.add_audit_entry(user["username"], "website.created", target=client_id,
                       details=f"{body.name} ({body.url})")
    return w


@router.put("/{client_id}/websites/{website_id}")
def update_client_website(client_id: str, website_id: str, body: WebsiteUpdateBody,
                                user: dict = Depends(get_current_user)):
    _require_client_perm(user, client_id, "c_websites_edit")
    site = db.get_client_website(website_id)
    if not site or site["client_id"] != client_id:
        raise HTTPException(404, "Website not found")

    fields = body.model_dump(exclude_unset=True)
    _validate_website(fields.get("url"), fields.get("monitor_notify"),
                      fields.get("monitor_interval_seconds"))
    _validate_open_mode(fields.get("open_mode"))
    for key in ("favorite", "monitor_enabled"):
        if key in fields:
            fields[key] = int(fields[key])

    updated = db.update_client_website(website_id, fields)
    db.add_audit_entry(user["username"], "website.updated", target=client_id, details=str(fields))
    return updated


@router.delete("/{client_id}/websites/{website_id}")
def delete_client_website(client_id: str, website_id: str,
                                user: dict = Depends(get_current_user)):
    _require_client_perm(user, client_id, "c_websites_edit")
    site = db.get_client_website(website_id)
    if not site or site["client_id"] != client_id:
        raise HTTPException(404, "Website not found")
    db.delete_client_website(website_id)
    db.add_audit_entry(user["username"], "website.deleted", target=client_id,
                       details=site.get("name"))
    return {"ok": True}


@router.get("/{client_id}/screen-history")
def get_screen_history(client_id: str, user: dict = Depends(get_current_user)):
    """
    Session history of the remote maintenance (like the connection list in
    AnyDesk): assembled from the audit log - start, end, duration, who, and what
    happened in the session (files, permissions, audio). Newest first, max. 50.
    """
    _require_client_perm(user, client_id, "c_screen_view")
    rows = sorted(db.list_audit_for_target(client_id, "screen.", 600), key=lambda r: r["ts"])
    sessions: list[dict] = []
    cur: dict | None = None
    for r in rows:
        act = r["action"]
        if act == "screen.session_started":
            det = r.get("details") or ""
            cur = {"start": r["ts"], "end": None, "duration_s": None, "user": r.get("username"),
                   "ended_by": None, "rec_id": det[4:] if det.startswith("rec:") else None, "events": []}
            sessions.append(cur)
            continue
        if cur is None:
            continue
        if act == "screen.session_ended":
            by, _, secs = (r.get("details") or "").partition(";")
            cur.update(end=r["ts"], ended_by=by or None,
                       duration_s=int(secs) if secs.isdigit() else int((r["ts"] - cur["start"]) / 1000))
            cur = None
            continue
        cur["events"].append({"ts": r["ts"], "action": act, "user": r.get("username"),
                              "details": r.get("details") or ""})
    sessions.reverse()
    return {"sessions": sessions[:50]}


@router.get("/{client_id}/metrics/history")
def get_client_metrics_history(client_id: str, hours: int = 0,
                               user: dict = Depends(get_current_user)):
    if not db.get_client(client_id) or not can_access_client(user, client_id):
        raise HTTPException(404, "Client not found")
    """
    Returns the stored metric history of a client. The frontend uses it to
    fill the graphs with history data immediately after a page reload, instead
    of starting from 0.

    Time window: 'hours' from the request, otherwise the configured retention
    period, otherwise the default window of the database layer (24 hours).

    IMPORTANT - this was the crash of 23.08.: previously
    metrics_retention_hours = 0 (the shipping state) meant "return the COMPLETE
    history". With a table that grows with every heartbeat and is never cleaned
    up, after a few weeks this query took 125 seconds and froze the whole
    backend. "Keep indefinitely" is a sensible privacy setting - "READ OUT
    indefinitely" was simply a bug. Both are now separated.
    """
    retention_hours = db.get_int_setting("metrics_retention_hours")
    window = hours if hours and hours > 0 else retention_hours
    since_ts = None
    if window and window > 0:
        since_ts = int(time.time() * 1000) - window * 3600 * 1000
    points = db.get_metrics_history(client_id, since_ts)
    return {"points": points, "count": len(points),
            "window_hours": window or db.METRICS_DEFAULT_WINDOW_H,
            # Honestly report when thinned - otherwise one wonders about gaps
            # in the chart.
            "thinned": len(points) >= db.METRICS_MAX_POINTS}


class ExecBody(BaseModel):
    command: str
    session: str | None = None   # terminal session (for a persistent working directory)
    shell: str = "auto"          # 'cmd' | 'powershell' | 'auto'
    elevated: bool = False       # as administrator (Windows only)
    queue_offline: bool = False  # client offline -> into the offline queue instead of an error
    secrets: dict[str, str] = {}  # values for {{secret:Name}} (never logged, see app/scriptvars.py)


class PowerBody(BaseModel):
    action: str                  # 'reboot' | 'shutdown' | 'logoff'
    queue_offline: bool = False


class BulkExecBody(BaseModel):
    client_ids: list[str]
    command: str
    queue_offline: bool = False  # offline targets -> offline queue (run when they come back)
    secrets: dict[str, str] = {}  # values for {{secret:Name}} (never logged, see app/scriptvars.py)


class UpdateClientBody(BaseModel):
    hostname: str | None = None
    tenant_id: str | None = None
    location_id: str | None = None
    folder_id: str | None = None
    parent_client_id: str | None = None
    color: str | None = None
    notes: str | None = None
    status_override: str | None = None   # e.g. "maintenance" or null to reset
    active: bool | None = None
    # IMPORTANT: was missing before! Pydantic discards unknown fields - so
    # a VM/LXC classification chosen in the edit dialog was NEVER saved and
    # the dialog showed "Physical device" again after every reload.
    device_type: str | None = None       # physical | vm | lxc
    # Automatic agent update per client: 'global' (follows the settings),
    # 'on' (always) or 'off' (never).
    auto_update: str | None = None
    # Confirmation of the device-type auto-detection (1 = user has decided)
    device_type_ack: int | None = None
    # Icon in sidebar/panel/topology ('' = automatic from the detected kind)
    icon_type: str | None = None
    # Favorite working folder (appears in the web explorer in the root view)
    fav_dir: str | None = None
    # Warranty end (Unix ms). 0/None = no warranty stored.
    warranty_until: int | None = None
    # 1 = essential/critical device: the icon turns RED instead of gray when offline.
    essential: int | None = None
    # Short name for display (empty = hostname) and free tags (comma-separated).
    short_name: str | None = None
    tags: str | None = None


def _with_live_state(c: dict) -> dict:
    """Enriches a client record from the DB with online status + live metrics."""
    return {
        **c,
        # Debounced status: a short reconnect dropout is NOT shown as offline
        # (see ConnectionState.ui_online / disconnect).
        "online": state.ui_online(c["id"]),
        "metrics": state.live_metrics.get(c["id"]),
    }


@router.get("")
def get_clients(user: dict = Depends(get_current_user)):
    clients = db.list_clients()
    visible = visible_client_ids(user, [c["id"] for c in clients])
    # Hostname map over ALL clients (including invisible ones): a VM/LXC whose
    # physical host is not visible to the user is shown in the frontend in a
    # pseudo-folder with the name of the host - for that we need
    # the frontend needs the host name even if the host itself is filtered out.
    name_by_id = {c["id"]: c.get("hostname") for c in clients}
    out = []
    for c in clients:
        if c["id"] not in visible:
            continue
        item = _with_live_state(c)
        if c.get("parent_client_id"):
            item["parent_hostname"] = name_by_id.get(c["parent_client_id"])
        out.append(item)
    return out


@router.get("/{client_id}")
def get_client(client_id: str, user: dict = Depends(get_current_user)):
    c = db.get_client(client_id)
    if not c or not can_access_client(user, client_id):
        raise HTTPException(404, "Client not found")
    return _with_live_state(c)


@router.put("/{client_id}")
def update_client(client_id: str, body: UpdateClientBody, user: dict = Depends(get_current_user)):
    if not db.get_client(client_id):
        raise HTTPException(404, "Client not found")

    # Apply only the fields actually sent
    fields = body.model_dump(exclude_unset=True)

    # Permissions: the warranty date has its OWN permission ('set_warranty'), so
    # that e.g. purchasing/the warehouse can maintain it without otherwise being
    # able to edit the client. All other fields still require
    # 'manage_clients' (which automatically also covers 'set_warranty').
    if "warranty_until" in fields:
        _require_client_perm(user, client_id, "set_warranty")
    if any(k != "warranty_until" for k in fields):
        _require_client_perm(user, client_id, "manage_clients")
    if "active" in fields:
        fields["active"] = int(fields["active"])  # SQLite has no real bool
    if "device_type" in fields and fields["device_type"] not in ("physical", "vm", "lxc", "ct", None):
        raise HTTPException(400, "Invalid device type (physical|vm|lxc|ct)")
    if "icon_type" in fields:
        fields["icon_type"] = fields["icon_type"] or ""
        if fields["icon_type"] and fields["icon_type"] not in db.ICON_TYPES:
            raise HTTPException(400, "Invalid icon type")
    if "auto_update" in fields and fields["auto_update"] not in ("global", "on", "off", None):
        raise HTTPException(400, "Invalid auto-update mode (global|on|off)")
    if fields.get("auto_update") is None and "auto_update" in fields:
        fields["auto_update"] = "global"

    updated = db.update_client(client_id, fields)
    db.add_audit_entry(user["username"], "client.updated", target=client_id, details=str(fields))
    return _with_live_state(updated)


@router.delete("/{client_id}")
def remove_client(client_id: str, user: dict = Depends(get_current_user)):
    _require_client_perm(user, client_id, "c_delete")
    db.delete_client(client_id)
    db.add_audit_entry(user["username"], "client.deleted", target=client_id)
    return {"ok": True}


@router.post("/{client_id}/agent-key/reset")
def reset_agent_key(client_id: str, user: dict = Depends(get_current_user)):
    """Forgets the device's own agent key (app/agentkeys.py). Needed when the
    agent was re-installed with the same device id and lost its '.agent-key':
    the next login with the shared agent token is accepted again once."""
    _require_client_perm(user, client_id, "c_delete")
    from app import agentkeys
    agentkeys.forget(client_id)
    db.add_audit_entry(user["username"], "client.agent_key_reset", target=client_id)
    return {"ok": True}


@router.get("/{client_id}/agent-key")
def agent_key_state(client_id: str, user: dict = Depends(get_current_user)):
    _require_client_perm(user, client_id, "c_delete")
    from app import agentkeys
    st = agentkeys.state(client_id) or {}
    return {"has_key": bool(st.get("cur_hash")), "confirmed": bool(st.get("confirmed")),
            "rotated_at": st.get("rotated_at")}


def _hostname(client_id: str) -> str:
    return (db.get_client(client_id) or {}).get("hostname") or client_id


@router.post("/{client_id}/exec")
async def exec_on_client(client_id: str, body: ExecBody, background: bool = False,
                         user: dict = Depends(get_current_user)):
    """Run a command/script on the client - as a BACKEND JOB (app/bgjobs.py):
    reloading or closing the window does not abort it, the result stays in the
    task view. ?background=1 -> return the job immediately."""
    _require_client_perm(user, client_id, "c_terminal")
    from app import scriptvars
    try:
        # Client fields and secrets are inserted only here; logs keep the template.
        final_cmd = scriptvars.prepare(body.command, db.get_client(client_id), body.secrets)
    except ValueError as e:
        raise HTTPException(400, str(e))
    if body.queue_offline and not state.is_online(client_id):
        if scriptvars.has_secrets(body.command):
            raise HTTPException(409, "Commands with secrets are not queued - run them when the device is online.")
        else:
            pass
        _c = body.command.strip()
        return await _queue_add(client_id, "shell", _c[:60] + ("..." if len(_c) > 60 else ""), {
            "command": final_cmd, "elevated": bool(body.elevated), "timeout": 300}, user)
    # Every executed command lands in the audit log (as desired: "who did what and when")
    _mode = f"[{body.shell}{'/admin' if body.elevated else ''}] " if body.shell != "auto" or body.elevated else ""
    db.add_audit_entry(user["username"], "terminal.exec", target=client_id, details=_mode + body.command)
    first = (body.command.strip().splitlines() or [""])[0][:60]

    async def work(job):
        job.update(phase="exec", detail=f"running on {_hostname(client_id)}")
        job.log(f"$ {body.command[:2000]}")
        try:
            result = await request_exec(client_id, final_cmd, session=body.session,
                                        shell=body.shell, elevated=body.elevated)
        except Exception as e:
            raise HTTPException(504, str(e))
        r = result or {}
        if r.get("stdout"):
            job.log(str(r["stdout"])[-20000:])
        if r.get("stderr"):
            job.log("[stderr] " + str(r["stderr"])[-8000:])
        job.update(detail=f"exit code {r.get('code')}" if r.get("code") not in (None, 0) else "done")
        return result

    return await bgjobs.run("client.exec", None, title=f"Command on {_hostname(client_id)}: {first}",
                            user=user, work=work, background=background, client_id=client_id,
                            client_perm="c_terminal", on_cancel=bgjobs.hard_cancel,
                            meta={"client": client_id, "command": body.command[:500]})


@router.get("/{client_id}/last-state")
async def client_last_state(client_id: str, user: dict = Depends(get_current_user)):
    """Last known metrics of a device: live if online, otherwise the frozen state
    from the moment it went offline (or the newest stored snapshot after a
    backend restart). {"live": bool, "ts": ms | None, "metrics": {...} | None}"""
    _require_client_perm(user, client_id, "access_clients")
    live = state.live_metrics.get(client_id)
    if live:
        return {"live": True, "ts": live.get("ts"), "metrics": live}
    else:
        pass
    frozen = state.frozen_metrics.get(client_id)
    if not frozen:
        try:
            frozen = await db.call(db.get_last_metrics_snapshot, client_id)
        except Exception:
            frozen = None
        if frozen:
            state.frozen_metrics[client_id] = frozen
        else:
            pass
    else:
        pass
    return {"live": False, "ts": (frozen or {}).get("ts"), "metrics": (frozen or {}).get("metrics")}


@router.get("/{client_id}/script-vars")
async def client_script_vars(client_id: str, user: dict = Depends(get_current_user)):
    """Values of the {{client.*}} script placeholders of one device (used by the terminal)."""
    _require_client_perm(user, client_id, "c_terminal")
    from app import scriptvars
    return {"values": scriptvars.client_values(db.get_client(client_id)), "fields": list(scriptvars.CLIENT_FIELDS)}


@router.post("/bulk-exec")
async def bulk_exec(body: BulkExecBody, background: bool = False, user: dict = Depends(get_current_user)):
    """
    Runs the same command on several clients at once (bulk terminal).
    All requests run in parallel (asyncio.gather); the result is a mapping
    client ID -> result (or error message if one is offline).
    """
    # Global permission required for the bulk shell ...
    require_perm(user, "bulk_shell")
    # ... and per target client the terminal permission (the rest is discarded).
    # targets may contain "tag:<name>" / "cgroup:<id>"
    from app import localexec
    on_backend, targets = localexec.split_targets(body.client_ids)
    if on_backend:
        localexec.require_backend_target(user)
    allowed_ids = [cid for cid in db.expand_targets(targets)
                   if cid != localexec.TARGET and user_has_permission(user, "c_terminal", cid)]
    from app import scriptvars
    try:
        scriptvars.prepare(body.command, {}, body.secrets)   # check once: every secret/variable has a value
    except ValueError as e:
        raise HTTPException(400, str(e))
    with_secrets = scriptvars.has_secrets(body.command)

    db.add_audit_entry(
        user["username"], "terminal.bulk_exec",
        target=",".join(body.client_ids), details=body.command,
    )
    first = (body.command.strip().splitlines() or [""])[0][:50]
    queued_ids: list[str] = []
    if body.queue_offline and not with_secrets:   # commands with secrets are never stored in the queue
        for cid in [c for c in allowed_ids if not state.is_online(c)]:
            await _queue_add(cid, "shell", "Bulk: " + first, {"command": scriptvars.prepare(body.command, db.get_client(cid)),
                                                              "elevated": False,
                                                              "timeout": 300}, user, kick=False)
            queued_ids.append(cid)
        allowed_ids = [c for c in allowed_ids if c not in queued_ids]
    if on_backend:
        allowed_ids.insert(0, localexec.TARGET)

    async def work(job):
        total = len(allowed_ids)
        cnt = {"done": 0, "ok": 0, "failed": 0}
        job.update(phase="exec", pct=0, detail=f"0/{total} clients", total=total, **cnt)

        async def run_one(client_id: str) -> tuple[str, dict]:
            try:
                if client_id == localexec.TARGET:
                    result = await localexec.run(scriptvars.prepare(body.command, localexec.as_client(), body.secrets))
                else:
                    cmd = scriptvars.prepare(body.command, await db.call(db.get_client, client_id), body.secrets)
                    result = await request_exec(client_id, cmd)
                res = (client_id, {"ok": True, **result})
                cnt["ok"] += 1
            except Exception as e:
                res = (client_id, {"ok": False, "error": str(e)})
                cnt["failed"] += 1
            cnt["done"] += 1
            job.log(f"{_hostname(client_id)}: {'OK' if res[1]['ok'] else 'ERROR ' + res[1].get('error', '')}")
            job.update(pct=cnt["done"] / max(1, total) * 100,
                       detail=f"{cnt['done']}/{total} clients - {cnt['ok']} ok - {cnt['failed']} failed", **cnt)
            return res

        out = dict(await asyncio.gather(*(run_one(cid) for cid in allowed_ids)))
        for cid in queued_ids:
            out[cid] = {"ok": True, "queued": True, "stdout": "", "stderr": "",
                        "note": "client offline - queued, runs when it comes back"}
            job.log(f"{_hostname(cid)}: offline - queued")
        return out

    return await bgjobs.run("client.bulk_exec", None, title=f"Bulk command on {len(allowed_ids)} clients: {first}",
                            user=user, perm="bulk_shell", work=work, background=background,
                            private=on_backend,       # output of the server: administrators only
                            on_cancel=bgjobs.hard_cancel,
                            meta={"clients": allowed_ids, "command": body.command[:500]})


@router.get("/{client_id}/fs")
async def list_client_fs(client_id: str, path: str = "", user: dict = Depends(get_current_user)):
    _require_client_perm(user, client_id, "c_explorer_view")
    try:
        entries = await request_fs_list(client_id, path)
    except Exception as e:
        raise HTTPException(504, str(e))
    return {"path": path, "entries": entries}


@router.get("/{client_id}/processes")
async def list_client_processes(client_id: str, view: str = "", delta: bool = False,
                                user: dict = Depends(get_current_user)):
    """
    Returns the running process list of a client (task manager).
    view + delta=1: only the changes since the last call of this window
    ({"delta": true, "processes": changed, "removed": [pids]}).
    """
    _require_client_perm(user, client_id, "c_taskmanager_view")
    # Separate views per user, so two admins never get each other's delta.
    view_key = f"{user.get('username', '')}:{view}"[:80] if view else ""
    try:
        return await request_proc_view(client_id, view=view_key, delta=delta)
    except Exception as e:
        raise HTTPException(504, str(e))


# ------------------------------------------------------------------
# Login history of a client (who signed in at the device, when, from where)
# ------------------------------------------------------------------
# Runs a fixed, read-only command through the normal exec path - so it also
# works with agents that are already deployed (no agent update needed).
#   Windows: Security event log, 4624 (logon) / 4625 (failed logon), only
#            interactive kinds: 2 console, 7 unlock, 10 RDP, 11 cached.
#   Linux:   last (wtmp, sessions) and lastb (btmp, failed - root only).

_WIN_LOGIN_PS = r"""
$xp = "*[System[(EventID=4624 or EventID=4625)]] and *[EventData[Data[@Name='LogonType']='2' or Data[@Name='LogonType']='7' or Data[@Name='LogonType']='10' or Data[@Name='LogonType']='11']]"
try {
  $ev = Get-WinEvent -LogName Security -FilterXPath $xp -MaxEvents 150 -ErrorAction Stop
} catch {
  if ($_.FullyQualifiedErrorId -like '*NoMatchingEventsFound*') { '[]'; exit 0 }
  # Report the reason as JSON on stdout - stderr of PowerShell carries the whole script.
  @{ error = $_.Exception.Message } | ConvertTo-Json -Compress; exit 0
}
$rows = foreach ($e in $ev) {
  $x = [xml]$e.ToXml(); $d = @{}
  foreach ($n in $x.Event.EventData.Data) { $d[$n.Name] = $n.'#text' }
  [pscustomobject]@{ t = $e.TimeCreated.ToUniversalTime().ToString('o'); id = $e.Id;
    user = $d.TargetUserName; domain = $d.TargetDomainName; type = $d.LogonType; ip = $d.IpAddress }
}
@($rows) | ConvertTo-Json -Compress
"""

_LINUX_LOGIN_SH = ("LC_ALL=C last -F -w -i -n 150 2>/dev/null; echo '@@BAD@@'; "
                   "LC_ALL=C lastb -F -w -i -n 50 2>/dev/null; true")

_WIN_LOGON_KIND = {"2": "console", "7": "unlock", "10": "remote", "11": "cached"}
_LAST_RE = re.compile(
    r"^(?P<user>\S+)\s+(?P<tty>\S+)\s+(?P<host>\S+)\s+"
    r"(?P<start>\w{3} \w{3} +\d+ \d\d:\d\d:\d\d \d{4})\s*(?P<rest>.*)$")


def _parse_windows_logins(stdout: str) -> list[dict]:
    """Turns the JSON of _WIN_LOGIN_PS into uniform entries."""
    try:
        data = json.loads((stdout or "").strip() or "[]")
    except ValueError:
        return []
    if isinstance(data, dict):
        data = [data]            # ConvertTo-Json gives an object for a single event
    else:
        pass
    out = []
    for r in data if isinstance(data, list) else []:
        if not isinstance(r, dict):
            continue
        user = str(r.get("user") or "")
        # Skip technical accounts (computer accounts, window manager/font driver).
        if not user or user.endswith("$") or user.upper().startswith(("DWM-", "UMFD-")):
            continue
        else:
            pass
        ip = str(r.get("ip") or "")
        out.append({
            "time": str(r.get("t") or ""),
            "user": f"{r.get('domain')}\\{user}" if r.get("domain") else user,
            "kind": _WIN_LOGON_KIND.get(str(r.get("type")), str(r.get("type") or "")),
            "source": "" if ip in ("-", "::1", "127.0.0.1") else ip,
            "ok": r.get("id") == 4624,
            "end": "",
        })
    return out


def _parse_last_time(text: str) -> str:
    """'Fri Dec 12 10:00:01 2026' (local time of the client) -> ISO without zone."""
    try:
        return datetime.strptime(" ".join(text.split()), "%a %b %d %H:%M:%S %Y").isoformat()
    except ValueError:
        return ""


def _parse_linux_logins(stdout: str) -> list[dict]:
    """Parses the output of last/lastb (see _LINUX_LOGIN_SH)."""
    good, _, bad = (stdout or "").partition("@@BAD@@")
    out = []
    for block, ok in ((good, True), (bad, False)):
        for line in block.splitlines():
            m = _LAST_RE.match(line.strip())
            if not m or m.group("user") in ("reboot", "shutdown", "wtmp", "btmp"):
                continue
            else:
                pass
            rest = m.group("rest")
            end = ""
            if "still logged in" in rest:
                end = "active"
            elif rest.startswith("-"):
                end = _parse_last_time(rest[1:].split("(")[0]) or rest[1:].split("(")[0].strip()
            else:
                pass
            host = m.group("host")
            out.append({
                "time": _parse_last_time(m.group("start")),
                "user": m.group("user"),
                "kind": "remote" if host not in ("0.0.0.0", "-") else "console",
                "source": "" if host in ("0.0.0.0", "-") else host,
                "ok": ok,
                "end": end,
                "tty": m.group("tty"),
            })
    return out


@router.get("/{client_id}/logins")
async def list_client_logins(client_id: str, user: dict = Depends(get_current_user)):
    """Login history of a client: successful and failed sign-ins at the device."""
    _require_client_perm(user, client_id, "c_logins_view")
    client = db.get_client(client_id) or {}
    is_win = str(client.get("platform") or "").lower().startswith("win")
    try:
        if is_win:
            res = await request_exec(client_id, _WIN_LOGIN_PS, timeout_seconds=40, shell="powershell")
        else:
            res = await request_exec(client_id, _LINUX_LOGIN_SH, timeout_seconds=30)
    except Exception as e:
        raise HTTPException(504, str(e))
    else:
        pass
    stdout = (res or {}).get("stdout") or ""
    if is_win:
        try:
            parsed = json.loads(stdout.strip() or "[]")
        except ValueError:
            parsed = None
        if isinstance(parsed, dict) and parsed.get("error"):
            raise HTTPException(502, f"Could not read the Windows security log: {str(parsed['error'])[:200]}")
        elif parsed is None and (res or {}).get("code") not in (0, None):
            raise HTTPException(502, "Could not read the Windows security log "
                                     "(the agent needs administrator/SYSTEM rights)")
        else:
            pass
    else:
        pass
    entries = _parse_windows_logins(stdout) if is_win else _parse_linux_logins(stdout)
    entries.sort(key=lambda e: e.get("time") or "", reverse=True)
    db.add_audit_entry(user["username"], "client.logins_viewed", target=client_id)
    return {"entries": entries[:200], "platform": "windows" if is_win else "linux"}


# --- Event log of a client ----------------------------------------------
# Windows: Get-WinEvent (System / Application / Security / Setup),
# Linux:   journalctl -o json (whole journal, kernel only, or auth/authpriv).
# Every parameter is whitelisted or clamped before it goes into the command.
_EVT_WIN_LOGS = {"System", "Application", "Security", "Setup"}
_EVT_LINUX_LOGS = {"system", "kernel", "auth"}
# level -> Windows levels (1 critical, 2 error, 3 warning, 4/0 information)
_EVT_WIN_LEVELS = {"error": "1,2", "warning": "1,2,3", "all": "0,1,2,3,4"}
# level -> journald priority ceiling (0 emerg … 3 err, 4 warning, 6 info)
_EVT_LINUX_PRIO = {"error": "3", "warning": "4", "all": "6"}

_WIN_EVT_PS = r"""
$lv = @(__LEVELS__)
try {
  $ev = Get-WinEvent -FilterHashtable @{ LogName = '__LOG__'; Level = $lv; StartTime = (Get-Date).AddHours(-__HOURS__) } -MaxEvents __LIMIT__ -ErrorAction Stop
} catch {
  if ($_.FullyQualifiedErrorId -like '*NoMatchingEventsFound*') { '[]'; exit 0 }
  @{ error = $_.Exception.Message } | ConvertTo-Json -Compress; exit 0
}
$rows = foreach ($e in $ev) {
  $m = $e.Message; if (-not $m) { $m = '' }
  if ($m.Length -gt 2000) { $m = $m.Substring(0, 2000) + ' …' }
  [pscustomobject]@{ t = $e.TimeCreated.ToUniversalTime().ToString('o'); id = $e.Id; lv = [int]$e.Level;
    src = $e.ProviderName; msg = $m }
}
@($rows) | ConvertTo-Json -Compress
"""


def _evt_linux_cmd(log: str, prio: str, hours: int, limit: int) -> str:
    sel = {"system": "", "kernel": "-k", "auth": "SYSLOG_FACILITY=4 SYSLOG_FACILITY=10"}[log]
    return (f"if command -v journalctl >/dev/null 2>&1; then "
            f"LC_ALL=C journalctl --no-pager -o json -p {prio} --since '-{hours}h' -n {limit} -r {sel} 2>/dev/null; "
            f"else echo '@@NOJOURNAL@@'; tail -n {limit} /var/log/syslog /var/log/messages 2>/dev/null; fi; true")


_EVT_LV_NAME = {1: "critical", 2: "error", 3: "warning", 4: "info", 0: "info", 5: "verbose"}


def _parse_windows_events(stdout: str) -> list[dict]:
    try:
        data = json.loads(stdout.strip() or "[]")
    except ValueError:
        return []
    if isinstance(data, dict):
        data = [data]
    else:
        pass
    out = []
    for r in data if isinstance(data, list) else []:
        if not isinstance(r, dict):
            continue
        out.append({"time": r.get("t") or "", "level": _EVT_LV_NAME.get(int(r.get("lv") or 4), "info"),
                    "source": str(r.get("src") or ""), "id": r.get("id"),
                    "message": str(r.get("msg") or "").strip()})
    return out


def _parse_linux_events(stdout: str) -> list[dict]:
    out = []
    if stdout.startswith("@@NOJOURNAL@@"):
        # No systemd journal: plain syslog lines, newest last.
        for line in stdout.splitlines()[1:]:
            if line.strip() and not line.startswith("==>"):
                out.append({"time": "", "level": "info", "source": "syslog", "id": None, "message": line.strip()})
            else:
                pass
        return list(reversed(out))
    else:
        pass
    for line in stdout.splitlines():
        try:
            r = json.loads(line)
        except ValueError:
            continue
        try:
            from datetime import timezone as _tz
            us = int(r.get("__REALTIME_TIMESTAMP") or 0)
            ts = datetime.fromtimestamp(us / 1e6, _tz.utc).isoformat().replace("+00:00", "Z") if us else ""
        except (TypeError, ValueError, OverflowError, OSError):
            ts = ""
        try:
            prio = int(r.get("PRIORITY", 6))
        except (TypeError, ValueError):
            prio = 6
        msg = r.get("MESSAGE", "")
        if isinstance(msg, list):          # binary message: journald sends bytes
            try:
                msg = bytes(msg).decode("utf-8", "replace")
            except (TypeError, ValueError):
                msg = ""
        else:
            pass
        level = "critical" if prio <= 2 else "error" if prio == 3 else "warning" if prio == 4 else "info"
        out.append({"time": ts, "level": level,
                    "source": str(r.get("SYSLOG_IDENTIFIER") or r.get("_SYSTEMD_UNIT") or r.get("_COMM") or ""),
                    "id": r.get("_PID"), "message": str(msg)[:2000]})
    return out


@router.get("/{client_id}/eventlog")
async def list_client_events(client_id: str, log: str = "", level: str = "warning",
                             hours: int = 24, limit: int = 300,
                             user: dict = Depends(get_current_user)):
    """Event log of a client (Windows event viewer / Linux journal)."""
    _require_client_perm(user, client_id, "c_eventlog_view")
    client = db.get_client(client_id) or {}
    is_win = str(client.get("platform") or "").lower().startswith("win")
    hours = max(1, min(int(hours or 24), 24 * 30))
    limit = max(20, min(int(limit or 300), 1000))
    level = level if level in _EVT_WIN_LEVELS else "warning"
    try:
        if is_win:
            log = log if log in _EVT_WIN_LOGS else "System"
            script = (_WIN_EVT_PS.replace("__LEVELS__", _EVT_WIN_LEVELS[level]).replace("__LOG__", log)
                      .replace("__HOURS__", str(hours)).replace("__LIMIT__", str(limit)))
            res = await request_exec(client_id, script, timeout_seconds=60, shell="powershell")
        else:
            log = log if log in _EVT_LINUX_LOGS else "system"
            res = await request_exec(client_id, _evt_linux_cmd(log, _EVT_LINUX_PRIO[level], hours, limit),
                                     timeout_seconds=45)
    except Exception as e:
        raise HTTPException(504, str(e))
    else:
        pass
    stdout = (res or {}).get("stdout") or ""
    if is_win:
        try:
            parsed = json.loads(stdout.strip() or "[]")
        except ValueError:
            parsed = None
        if isinstance(parsed, dict) and parsed.get("error"):
            raise HTTPException(502, f"Could not read the event log: {str(parsed['error'])[:200]}")
        else:
            pass
        entries = _parse_windows_events(stdout)
    else:
        entries = _parse_linux_events(stdout)
    db.add_audit_entry(user["username"], "client.eventlog_viewed", target=client_id, details=f"{log} {level} {hours}h")
    return {"entries": entries[:limit], "log": log, "platform": "windows" if is_win else "linux",
            "logs": sorted(_EVT_WIN_LOGS) if is_win else ["system", "kernel", "auth"]}


# ------------------------------------------------------------------
# System services + watch list (alarm when a watched service stops)
# ------------------------------------------------------------------

_WIN_SVC_PS = r"""
$ErrorActionPreference = 'SilentlyContinue'
$out = Get-Service | ForEach-Object {
  [pscustomobject]@{ n = $_.Name; d = $_.DisplayName; s = [string]$_.Status; t = [string]$_.StartType }
}
ConvertTo-Json -Compress -InputObject @($out)
"""

_LINUX_SVC_CMD = (
    "command -v systemctl >/dev/null 2>&1 || { echo @@NOSYSTEMD@@; exit 0; }; "
    "systemctl list-units --type=service --all --no-legend --plain --no-pager 2>/dev/null; "
    "echo @@FILES@@; "
    "systemctl list-unit-files --type=service --no-legend --no-pager 2>/dev/null"
)

_SVC_WIN_STATE = {"running": "running", "stopped": "stopped", "paused": "stopped"}


def _parse_windows_services(stdout: str) -> list:
    try:
        data = json.loads((stdout or "").strip() or "[]")
    except ValueError:
        return []
    if isinstance(data, dict):
        data = [data]
    else:
        pass
    out = []
    for r in data if isinstance(data, list) else []:
        if not isinstance(r, dict) or not r.get("n"):
            continue
        raw = str(r.get("s") or "")
        out.append({"name": str(r["n"]), "display": str(r.get("d") or ""),
                    "state": _SVC_WIN_STATE.get(raw.lower(), "other"), "detail": raw,
                    "start": str(r.get("t") or "").lower()})
    return out


def _parse_linux_services(stdout: str) -> list:
    units_part, _, files_part = (stdout or "").partition("@@FILES@@")
    start = {}
    for line in files_part.splitlines():
        parts = line.split()
        if len(parts) >= 2 and parts[0].endswith(".service"):
            start[parts[0][:-8]] = parts[1].lower()
        else:
            pass
    out, seen = [], set()
    for line in units_part.splitlines():
        line = line.strip().lstrip("●*").strip()
        parts = line.split(None, 4)
        if len(parts) < 4 or not parts[0].endswith(".service"):
            continue
        name = parts[0][:-8]
        active, sub = parts[2].lower(), parts[3].lower()
        if active == "active":
            state = "running"
        elif active == "failed":
            state = "failed"
        elif active == "inactive":
            state = "stopped"
        else:
            state = "other"
        seen.add(name)
        out.append({"name": name, "display": parts[4] if len(parts) > 4 else "",
                    "state": state, "detail": f"{active} ({sub})", "start": start.get(name, "")})
    # Installed but never loaded units (e.g. disabled ones) only show up in list-unit-files.
    for name, st in start.items():
        if name not in seen and not name.endswith("@"):
            out.append({"name": name, "display": "", "state": "stopped", "detail": "inactive", "start": st})
        else:
            pass
    return out


def _svc_watch_info(client_id: str) -> dict:
    from app import service_watch
    return {"watched": service_watch.get_watch(client_id), "state": service_watch.get_state(client_id),
            "interval": service_watch.CHECK_INTERVAL_S,
            "can_watch": True}


@router.get("/{client_id}/services")
async def list_client_services(client_id: str, user: dict = Depends(get_current_user)):
    """All system services of a client + its watch list."""
    _require_client_perm(user, client_id, "c_services_view")
    client = db.get_client(client_id) or {}
    is_win = str(client.get("platform") or "").lower().startswith("win")
    try:
        if is_win:
            res = await request_exec(client_id, _WIN_SVC_PS, timeout_seconds=60, shell="powershell")
        else:
            res = await request_exec(client_id, _LINUX_SVC_CMD, timeout_seconds=45)
    except Exception as e:
        raise HTTPException(504, str(e))
    else:
        pass
    stdout = (res or {}).get("stdout") or ""
    if not is_win and "@@NOSYSTEMD@@" in stdout:
        raise HTTPException(501, "This device has no systemd - services cannot be listed.")
    else:
        pass
    services = _parse_windows_services(stdout) if is_win else _parse_linux_services(stdout)
    services.sort(key=lambda s: s["name"].lower())
    info = _svc_watch_info(client_id)
    info["can_watch"] = user_has_permission(user, "c_services_watch", client_id)
    return {"services": services, "platform": "windows" if is_win else "linux", **info}


@router.get("/{client_id}/services/watch")
async def get_client_service_watch(client_id: str, user: dict = Depends(get_current_user)):
    """Watch list + last known state (no device call)."""
    _require_client_perm(user, client_id, "c_services_view")
    info = _svc_watch_info(client_id)
    info["can_watch"] = user_has_permission(user, "c_services_watch", client_id)
    return info


class ServiceWatchBody(BaseModel):
    names: list[str] = []


@router.put("/{client_id}/services/watch")
async def set_client_service_watch(client_id: str, body: ServiceWatchBody, user: dict = Depends(get_current_user)):
    """Sets which services of the client are watched; checks them right away."""
    _require_client_perm(user, client_id, "c_services_watch")
    from app import service_watch
    before = set(service_watch.get_watch(client_id))
    names = service_watch.set_watch(client_id, body.names)
    added, removed = sorted(set(names) - before), sorted(before - set(names))
    if added or removed:
        db.add_audit_entry(user["username"], "client.services_watch", target=client_id,
                           details=("+" + ",".join(added) if added else "") + (" -" + ",".join(removed) if removed else ""))
    else:
        pass
    if names and client_id in state.client_id_to_sid:
        try:
            await service_watch.check_client(client_id)
        except Exception as e:
            print(f"[svc-watch] immediate check of {client_id} failed: {e}")
    else:
        pass
    info = _svc_watch_info(client_id)
    info["can_watch"] = True
    return info


# ------------------------------------------------------------------
# Process watchdog (end or report processes running amok)
# ------------------------------------------------------------------

def _proc_watch_info(client_id: str) -> dict:
    from app import proc_watch
    return {"rules": proc_watch.get_rules(client_id), "matches": proc_watch.get_matches(client_id),
            "log": list(reversed(proc_watch.get_log(client_id))), "interval": proc_watch.CHECK_INTERVAL_S,
            "protected": sorted(proc_watch.PROTECTED), "online": client_id in state.client_id_to_sid}


class ProcWatchBody(BaseModel):
    rules: list[dict] = []


@router.get("/{client_id}/procwatch")
async def get_client_proc_watch(client_id: str, user: dict = Depends(get_current_user)):
    """Rules, last measured matches and the action log of the process watchdog."""
    _require_client_perm(user, client_id, "c_proc_watch")
    return _proc_watch_info(client_id)


@router.put("/{client_id}/procwatch")
async def set_client_proc_watch(client_id: str, body: ProcWatchBody, user: dict = Depends(get_current_user)):
    """Replaces the watchdog rules of the client (invalid rules are dropped)."""
    _require_client_perm(user, client_id, "c_proc_watch")
    from app import proc_watch
    if len(body.rules) > proc_watch.MAX_RULES:
        raise HTTPException(400, f"At most {proc_watch.MAX_RULES} rules.")
    else:
        pass
    rules = proc_watch.set_rules(client_id, body.rules)
    db.add_audit_entry(user["username"], "client.proc_watch_rules", target=client_id,
                       details="; ".join(f"{r['name']} cpu>={r['cpu']}% ram>={r['mem_mb']}MB "
                                         f"{r['minutes']}min {r['action']}" for r in rules) or "no rules")
    return _proc_watch_info(client_id)


@router.post("/{client_id}/procwatch/check")
async def check_client_proc_watch(client_id: str, user: dict = Depends(get_current_user)):
    """Takes a sample now (the CPU value needs two samples, so the first one
    after a restart only shows memory)."""
    _require_client_perm(user, client_id, "c_proc_watch")
    if client_id not in state.client_id_to_sid:
        raise HTTPException(409, "The device is offline.")
    else:
        pass
    from app import proc_watch
    try:
        await proc_watch.check_client(client_id)
    except Exception as e:
        raise HTTPException(502, f"Process list could not be read: {e}")
    else:
        pass
    return _proc_watch_info(client_id)


# ------------------------------------------------------------------
# Live log (tail -f) of a text file on the client
# ------------------------------------------------------------------
# The window polls every few seconds with the last offset; the device only
# sends what was appended since then. Reads via the normal command execution
# (no agent update needed). Permission: "c_explorer_view" (reading files).

LOGTAIL_FIRST_BYTES = 32 * 1024     # first call: the end of the file
LOGTAIL_MAX_BYTES = 256 * 1024      # per poll at most


def _logtail_path_ok(path: str, is_win: bool) -> bool:
    if not path or len(path) > 500 or any(ch in path for ch in "\r\n\0"):
        return False
    if is_win:
        return bool(re.match(r"^[A-Za-z]:\\", path)) or path.startswith("\\\\")
    return path.startswith("/")


def _logtail_win_script(path: str, offset: int) -> str:
    q = "'" + path.replace("'", "''") + "'"
    return (
        "$ErrorActionPreference='Stop'\n"
        f"$f={q}\n"
        "if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { '@@NOFILE@@'; exit 0 }\n"
        "try { $fs=[IO.File]::Open($f,'Open','Read','ReadWrite,Delete') } catch { '@@NOREAD@@' + $_.Exception.Message; exit 0 }\n"
        "try {\n"
        "  $size=$fs.Length\n"
        f"  $off={int(offset)}\n"
        "  $reset=$false\n"
        f"  if ($off -lt 0) {{ $off=[Math]::Max(0,$size-{LOGTAIL_FIRST_BYTES}) }}\n"
        f"  elseif ($off -gt $size) {{ $off=[Math]::Max(0,$size-{LOGTAIL_FIRST_BYTES}); $reset=$true }}\n"
        f"  $n=[int][Math]::Min({LOGTAIL_MAX_BYTES},$size-$off)\n"
        "  $buf=New-Object byte[] $n\n"
        "  [void]$fs.Seek($off,'Begin'); $got=0\n"
        "  while ($got -lt $n) { $r=$fs.Read($buf,$got,$n-$got); if ($r -le 0) { break }; $got+=$r }\n"
        "  '@@SIZE@@' + $size + ' ' + ($off+$got) + ' ' + $reset\n"
        "  [Text.Encoding]::UTF8.GetString($buf,0,$got)\n"
        "} finally { $fs.Close() }\n"
    )


def _logtail_linux_cmd(path: str, offset: int) -> str:
    import shlex
    q = shlex.quote(path)
    off = int(offset)
    return (
        f"f={q}; [ -f \"$f\" ] || {{ echo @@NOFILE@@; exit 0; }}; [ -r \"$f\" ] || {{ echo @@NOREAD@@permission denied; exit 0; }}; "
        "size=$(stat -c %s \"$f\" 2>/dev/null || wc -c < \"$f\"); off=" + str(off) + "; reset=False; "
        f"if [ $off -lt 0 ]; then off=$((size>{LOGTAIL_FIRST_BYTES}?size-{LOGTAIL_FIRST_BYTES}:0)); "
        f"elif [ $off -gt $size ]; then off=$((size>{LOGTAIL_FIRST_BYTES}?size-{LOGTAIL_FIRST_BYTES}:0)); reset=True; fi; "
        f"n=$((size-off)); [ $n -gt {LOGTAIL_MAX_BYTES} ] && n={LOGTAIL_MAX_BYTES}; "
        "echo \"@@SIZE@@$size $((off+n)) $reset\"; "
        "[ $n -gt 0 ] && tail -c +$((off+1)) \"$f\" | head -c $n"
    )


def _parse_logtail(stdout: str) -> dict:
    text = stdout or ""
    if text.strip().startswith("@@NOFILE@@"):
        return {"missing": True}
    if text.strip().startswith("@@NOREAD@@"):
        return {"error": text.strip()[10:][:300] or "cannot read the file"}
    head, sep, rest = text.partition("\n")
    m = re.match(r"^\s*@@SIZE@@(\d+) (\d+) (\w+)", head)
    if not m:
        return {"error": (text.strip().splitlines() or ["no answer"])[-1][:300]}
    return {"size": int(m.group(1)), "offset": int(m.group(2)),
            "reset": m.group(3).lower() == "true", "data": rest.replace("\r\n", "\n")}


@router.get("/{client_id}/logtail")
async def tail_client_log(client_id: str, path: str, offset: int = -1, user: dict = Depends(get_current_user)):
    """Reads what was appended to a text file on the client since 'offset'
    (offset < 0: the end of the file). Returns {size, offset, reset, data}."""
    _require_client_perm(user, client_id, "c_explorer_view")
    client = db.get_client(client_id) or {}
    is_win = str(client.get("platform") or "").lower().startswith("win")
    path = (path or "").strip()
    if not _logtail_path_ok(path, is_win):
        raise HTTPException(400, "Enter the full path of a file, e.g. " + ("C:\\Windows\\Logs\\CBS\\CBS.log" if is_win else "/var/log/syslog"))
    else:
        pass
    try:
        if is_win:
            res = await request_exec(client_id, _logtail_win_script(path, offset), timeout_seconds=30, shell="powershell")
        else:
            res = await request_exec(client_id, _logtail_linux_cmd(path, offset), timeout_seconds=20)
    except Exception as e:
        raise HTTPException(504, str(e))
    else:
        pass
    out = _parse_logtail((res or {}).get("stdout") or "")
    if out.get("missing"):
        raise HTTPException(404, f"File not found: {path}")
    elif out.get("error"):
        raise HTTPException(502, f"Could not read the file: {out['error']}")
    else:
        pass
    data = out.get("data") or ""
    if is_win and data.endswith("\n"):
        data = data[:-1]                  # PowerShell adds one line break to its output
    else:
        pass
    if (offset < 0 or out.get("reset")) and out.get("size", 0) > LOGTAIL_FIRST_BYTES and "\n" in data:
        data = data.split("\n", 1)[1]    # the first line was cut in the middle
    else:
        pass
    out["data"] = data
    if offset < 0:
        db.add_audit_entry(user["username"], "client.logtail", target=client_id, details=path[:300])
    else:
        pass
    return {"path": path, "platform": "windows" if is_win else "linux", **out}


# ------------------------------------------------------------------
# Message on the screen of the device
# ------------------------------------------------------------------
# Windows: msg.exe to all sessions (Pro/Enterprise/Server). Without msg.exe
# (Home editions) a one-time scheduled task shows a message box in the
# session of the signed-in user. Linux: wall to all terminals plus a desktop
# notification (notify-send) in every graphical session.
# Runs via the normal command execution - no agent update needed.

MSG_MAX_TITLE = 80
MSG_MAX_TEXT = 1000


class MessageBody(BaseModel):
    title: str = "Message from IT"
    text: str
    timeout: int = 0          # seconds on screen, 0 = until closed
    level: str = "info"       # info | warning


def _msg_clean(value: str, limit: int) -> str:
    # No control characters except line breaks; keeps the scripts quoting-safe.
    text = "".join(ch for ch in str(value or "") if ch == "\n" or ord(ch) >= 32)
    return text.replace("\r", "").strip()[:limit]


def _msg_win_script(title: str, text: str, timeout: int, level: str) -> str:
    def q(s: str) -> str:
        return "'" + s.replace("'", "''") + "'"
    icon = "Warning" if level == "warning" else "Information"
    show = (  # runs in the user session (fallback without msg.exe)
        "Add-Type -AssemblyName PresentationFramework\n"
        f"[void][System.Windows.MessageBox]::Show({q(text)}, {q(title)}, 'OK', '{icon}')\n"
    )
    show_b64 = base64.b64encode(("\ufeff" + show).encode("utf-8")).decode()
    return (
        "$ErrorActionPreference='Continue'\n"
        f"$title={q(title)}; $text={q(text)}; $sec={int(timeout)}\n"
        "$msg = @(\"$env:SystemRoot\\Sysnative\\msg.exe\", \"$env:SystemRoot\\System32\\msg.exe\") | Where-Object { Test-Path $_ } | Select-Object -First 1\n"
        "if ($msg) {\n"
        "  $args2 = @('*'); if ($sec -gt 0) { $args2 += \"/TIME:$sec\" }\n"
        # As an argument (Unicode-safe); Windows PowerShell 5.1 needs \" for quotes in native arguments.
        "  $full = $title + [Environment]::NewLine + [Environment]::NewLine + $text\n"
        "  $args2 += (($full -replace '(\\\\*)\"', '$1$1\\\"') -replace '(\\\\+)$', '$1$1')\n"
        "  & $msg @args2 2>&1 | Out-Null\n"
        "  if ($LASTEXITCODE -eq 0) { '@@SENT@@msg'; exit 0 } else { '@@WARN@@msg.exe ended with code ' + $LASTEXITCODE }\n"
        "}\n"
        "$user = (Get-CimInstance Win32_ComputerSystem -ErrorAction SilentlyContinue).UserName\n"
        "if (-not $user) { '@@NOUSER@@'; exit 0 }\n"
        "$dir = Join-Path $env:ProgramData 'BYTERA\\message'\n"
        "New-Item -ItemType Directory -Force -Path $dir | Out-Null\n"
        "$file = Join-Path $dir 'show.ps1'\n"
        f"[IO.File]::WriteAllBytes($file, [Convert]::FromBase64String('{show_b64}'))\n"
        "$tr = 'powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File \"' + $file + '\"'\n"
        "schtasks /Create /TN 'BYTERA-Message' /SC ONCE /ST 23:59 /RU $user /IT /F /TR $tr 2>&1 | Out-Null\n"
        "if ($LASTEXITCODE -ne 0) { '@@FAIL@@could not create the message task for ' + $user; exit 0 }\n"
        "schtasks /Run /TN 'BYTERA-Message' 2>&1 | Out-Null\n"
        "if ($LASTEXITCODE -eq 0) { '@@SENT@@task:' + $user } else { '@@FAIL@@could not start the message task' }\n"
    )


def _msg_linux_cmd(title: str, text: str, timeout: int, level: str) -> str:
    import shlex
    urgency = "critical" if level == "warning" else "normal"
    ms = int(timeout) * 1000
    return (
        f"T={shlex.quote(title)}; M={shlex.quote(text)}; walls=0; gui=0\n"
        "if command -v wall >/dev/null 2>&1; then printf '%s\\n\\n%s\\n' \"$T\" \"$M\" | wall 2>/dev/null && walls=1; fi\n"
        "if command -v notify-send >/dev/null 2>&1; then\n"
        "  for d in /run/user/*; do\n"
        "    [ -S \"$d/bus\" ] || continue\n"
        "    u=$(id -nu \"${d##*/}\" 2>/dev/null) || continue\n"
        f"    set -- -u {urgency} -t {ms} -a BYTERA \"$T\" \"$M\"\n"
        "    if [ \"$(id -u)\" = \"${d##*/}\" ]; then DBUS_SESSION_BUS_ADDRESS=\"unix:path=$d/bus\" notify-send \"$@\" && gui=$((gui+1))\n"
        "    elif command -v runuser >/dev/null 2>&1; then runuser -u \"$u\" -- env DBUS_SESSION_BUS_ADDRESS=\"unix:path=$d/bus\" notify-send \"$@\" && gui=$((gui+1))\n"
        "    elif command -v sudo >/dev/null 2>&1; then sudo -n -u \"$u\" env DBUS_SESSION_BUS_ADDRESS=\"unix:path=$d/bus\" notify-send \"$@\" && gui=$((gui+1)); fi\n"
        "  done\n"
        "fi\n"
        "echo \"@@SENT@@wall=$walls gui=$gui\"\n"
    )


def _parse_msg_result(stdout: str) -> dict:
    lines = [l.strip() for l in (stdout or "").splitlines() if l.strip()]
    warn = [l[8:] for l in lines if l.startswith("@@WARN@@")]
    for l in lines:
        if l.startswith("@@SENT@@"):
            how = l[8:]
            m = re.match(r"wall=(\d+) gui=(\d+)", how)
            if m:
                walls, gui = int(m.group(1)), int(m.group(2))
                if not walls and not gui:
                    return {"ok": False, "error": "No terminal or desktop session could be reached on the device."}
                else:
                    return {"ok": True, "method": "linux", "terminals": bool(walls), "desktops": gui, "warnings": warn}
            else:
                return {"ok": True, "method": "msg" if how == "msg" else "task",
                        "user": how[5:] if how.startswith("task:") else "", "warnings": warn}
        elif l.startswith("@@NOUSER@@"):
            return {"ok": False, "error": "Nobody is signed in on the device."}
        elif l.startswith("@@FAIL@@"):
            return {"ok": False, "error": l[8:]}
        else:
            pass
    return {"ok": False, "error": (lines[-1] if lines else "no answer from the device")[:300]}


@router.post("/{client_id}/message")
async def send_client_message(client_id: str, body: MessageBody, user: dict = Depends(get_current_user)):
    """Shows a message on the screen of the device (all signed-in sessions)."""
    _require_client_perm(user, client_id, "c_message")
    title = _msg_clean(body.title, MSG_MAX_TITLE).replace("\n", " ") or "Message from IT"
    text = _msg_clean(body.text, MSG_MAX_TEXT)
    if not text:
        raise HTTPException(400, "The message is empty.")
    else:
        pass
    timeout = max(0, min(int(body.timeout or 0), 86400))
    level = "warning" if body.level == "warning" else "info"
    client = db.get_client(client_id) or {}
    is_win = str(client.get("platform") or "").lower().startswith("win")
    try:
        if is_win:
            res = await request_exec(client_id, _msg_win_script(title, text, timeout, level), timeout_seconds=30, shell="powershell")
        else:
            res = await request_exec(client_id, _msg_linux_cmd(title, text, timeout, level), timeout_seconds=30)
    except Exception as e:
        raise HTTPException(504, f"The device did not answer: {e}")
    else:
        pass
    out = _parse_msg_result((res or {}).get("stdout") or "")
    db.add_audit_entry(user["username"], "client.message", target=client_id,
                       details=(f"{title}: {text}"[:300] + ("" if out.get("ok") else f" (failed: {out.get('error')})")))
    if not out.get("ok"):
        raise HTTPException(502, out.get("error") or "The message could not be shown.")
    else:
        pass
    return out


# ------------------------------------------------------------------
# TEMPORARY ADMIN RIGHTS (app/temp_admin.py): new admin account or "make
# an existing account admin" with automatic expiry, plus requests by users
# without the right "c_temp_admin".
# ------------------------------------------------------------------

class TempAdminBody(BaseModel):
    kind: str = "elevate"          # "new" | "elevate"
    user: str = ""
    minutes: int = 60
    reason: str = ""


class TempAdminDecision(BaseModel):
    approve: bool


def _temp_admin_view(client_id: str, user: dict) -> dict:
    from app import temp_admin
    can = user_has_permission(user, "c_temp_admin", client_id)
    me = user.get("username")
    reqs = [r for r in temp_admin.requests(client_id) if can or r.get("requested_by") == me]
    return {
        "can_grant": can,
        "online": client_id in state.client_id_to_sid,
        "windows": temp_admin.is_windows(db.get_client(client_id)),
        "durations": list(temp_admin.DURATIONS),
        "grants": sorted(temp_admin.grants(client_id), key=lambda g: -(g.get("created_at") or 0))[:50] if can else [],
        "requests": sorted(reqs, key=lambda r: -(r.get("created_at") or 0))[:50],
        "now": time.time(),
    }


@router.get("/{client_id}/temp-admin")
async def get_temp_admin(client_id: str, user: dict = Depends(get_current_user)):
    if not can_access_client(user, client_id):
        raise HTTPException(404, "Client not found")
    else:
        return _temp_admin_view(client_id, user)


@router.get("/{client_id}/temp-admin/accounts")
async def temp_admin_accounts(client_id: str, user: dict = Depends(get_current_user)):
    """Local accounts and signed-in users of the device (for the user picker)."""
    if not can_access_client(user, client_id):
        raise HTTPException(404, "Client not found")
    elif client_id not in state.client_id_to_sid:
        raise HTTPException(409, "The device is offline.")
    else:
        pass
    from app import temp_admin
    win = temp_admin.is_windows(db.get_client(client_id))
    if win:
        cmd = ("$s=(Get-CimInstance Win32_ComputerSystem).UserName; if ($s) { 'S:' + $s };"
               "Get-LocalUser | Where-Object Enabled | ForEach-Object { 'L:' + $_.Name }")
        res = await request_exec(client_id, cmd, timeout_seconds=30, shell="powershell")
    else:
        cmd = ("who | awk '{print \"S:\" $1}' | sort -u; "
               "getent passwd | awk -F: '$3>=1000 && $3<60000 {print \"L:\" $1}'")
        res = await request_exec(client_id, cmd, timeout_seconds=30)
    signed, local = [], []
    for line in ((res or {}).get("stdout") or "").splitlines():
        line = line.strip()
        name = line[2:].strip()
        if not name or not temp_admin.valid_user(name, win):
            continue
        elif line.startswith("S:") and name not in signed:
            signed.append(name)
        elif line.startswith("L:") and name not in local:
            local.append(name)
        else:
            pass
    return {"signed_in": signed[:20], "local": local[:100]}


@router.post("/{client_id}/temp-admin")
async def grant_temp_admin(client_id: str, body: TempAdminBody, user: dict = Depends(get_current_user)):
    """Grants temporary admin rights right away (right c_temp_admin)."""
    _require_client_perm(user, client_id, "c_temp_admin")
    if client_id not in state.client_id_to_sid:
        raise HTTPException(409, "The device is offline.")
    else:
        pass
    from app import temp_admin
    try:
        g = await temp_admin.grant(client_id, body.user, body.kind, int(body.minutes), user["username"], body.reason)
    except ValueError as e:
        raise HTTPException(400, str(e))
    except RuntimeError as e:
        raise HTTPException(502, str(e))
    except Exception as e:
        raise HTTPException(504, f"The device did not answer: {e}")
    db.add_audit_entry(user["username"], "client.temp_admin.grant", target=client_id,
                       details=f"{g['user']} ({g['kind']}, {g['minutes']} min){': ' + g['reason'] if g['reason'] else ''}")
    return g


@router.post("/{client_id}/temp-admin/{grant_id}/revoke")
async def revoke_temp_admin(client_id: str, grant_id: str, user: dict = Depends(get_current_user)):
    _require_client_perm(user, client_id, "c_temp_admin")
    from app import temp_admin
    g = next((x for x in temp_admin.grants(client_id) if x.get("id") == grant_id), None)
    if not g:
        raise HTTPException(404, "Grant not found")
    elif client_id not in state.client_id_to_sid:
        raise HTTPException(409, "The device is offline - the device removes the right itself when the time is up.")
    else:
        pass
    try:
        g = await temp_admin.revoke(grant_id, user["username"])
    except RuntimeError as e:
        raise HTTPException(502, str(e))
    except Exception as e:
        raise HTTPException(504, f"The device did not answer: {e or 'timeout'}")
    db.add_audit_entry(user["username"], "client.temp_admin.revoke", target=client_id, details=f"{g['user']} ({g['kind']})")
    return _temp_admin_view(client_id, user)


@router.post("/{client_id}/temp-admin/requests")
async def request_temp_admin(client_id: str, body: TempAdminBody, user: dict = Depends(get_current_user)):
    """"Make me admin": asks the users with the right c_temp_admin."""
    if not can_access_client(user, client_id):
        raise HTTPException(404, "Client not found")
    else:
        pass
    from app import temp_admin
    if not body.reason.strip():
        raise HTTPException(400, "Please give a reason.")
    else:
        pass
    try:
        r = temp_admin.add_request(client_id, user["username"], body.user, body.kind, int(body.minutes), body.reason)
    except ValueError as e:
        raise HTTPException(400, str(e))
    db.add_audit_entry(user["username"], "client.temp_admin.request", target=client_id,
                       details=f"{r['user'] or 'new account'} ({r['minutes']} min): {r['reason']}")
    await temp_admin.notify_request(r)
    return _temp_admin_view(client_id, user)


@router.post("/{client_id}/temp-admin/requests/{request_id}")
async def decide_temp_admin(client_id: str, request_id: str, body: TempAdminDecision,
                            user: dict = Depends(get_current_user)):
    """Approve (grants right away) or deny a request."""
    _require_client_perm(user, client_id, "c_temp_admin")
    from app import temp_admin
    r = next((x for x in temp_admin.requests(client_id) if x.get("id") == request_id), None)
    if not r:
        raise HTTPException(404, "Request not found")
    elif r.get("state") != "pending":
        raise HTTPException(409, "The request was already decided.")
    elif body.approve and client_id not in state.client_id_to_sid:
        raise HTTPException(409, "The device is offline.")
    else:
        pass
    granted = None
    if body.approve:
        try:
            granted = await temp_admin.grant(client_id, r["user"], r["kind"], int(r["minutes"]),
                                             user["username"], f"Request of {r['requested_by']}: {r['reason']}")
        except ValueError as e:
            raise HTTPException(400, str(e))
        except RuntimeError as e:
            raise HTTPException(502, str(e))
        except Exception as e:
            raise HTTPException(504, f"The device did not answer: {e}")
    else:
        pass
    try:
        temp_admin.decide_request(request_id, body.approve, user["username"])
    except ValueError as e:
        raise HTTPException(409, str(e))
    db.add_audit_entry(user["username"], "client.temp_admin.approve" if body.approve else "client.temp_admin.deny",
                       target=client_id, details=f"request of {r['requested_by']}: {(granted or r).get('user') or 'new account'}")
    out = _temp_admin_view(client_id, user)
    out["granted"] = granted
    return out


# ------------------------------------------------------------------
# Software usage analysis (app/usage_track.py) - opt-in per device
# ------------------------------------------------------------------

class UsageConfigBody(BaseModel):
    enabled: bool
    interval: int = 5
    retention: int = 90


def _usage_view(client_id: str, days: int) -> dict:
    from app import usage_track
    return {**usage_track.summary(client_id, days), "config": usage_track.get_config(client_id),
            "intervals": list(usage_track.INTERVALS), "retentions": list(usage_track.RETENTIONS),
            "online": client_id in state.client_id_to_sid, "days": days}


@router.get("/{client_id}/usage")
async def get_client_usage(client_id: str, days: int = 7, user: dict = Depends(get_current_user)):
    _require_client_perm(user, client_id, "c_usage")
    return _usage_view(client_id, max(1, min(365, days)))


@router.put("/{client_id}/usage/config")
async def set_client_usage_config(client_id: str, body: UsageConfigBody, user: dict = Depends(get_current_user)):
    from app import usage_track
    _require_client_perm(user, client_id, "c_usage")
    try:
        cfg = usage_track.set_config(client_id, body.enabled, body.interval, body.retention)
    except ValueError as e:
        raise HTTPException(400, str(e))
    db.add_audit_entry(user["username"], "client.usage.config", target=client_id,
                       details=f"enabled={cfg['enabled']} interval={cfg['interval']}min retention={cfg['retention']}d")
    return _usage_view(client_id, 7)


@router.post("/{client_id}/usage/sample")
async def sample_client_usage(client_id: str, user: dict = Depends(get_current_user)):
    from app import usage_track
    _require_client_perm(user, client_id, "c_usage")
    if client_id not in state.client_id_to_sid:
        raise HTTPException(409, "The device is offline.")
    elif not usage_track.get_config(client_id)["enabled"]:
        raise HTTPException(409, "Usage analysis is switched off for this device.")
    else:
        pass
    try:
        await usage_track.sample(client_id)
    except Exception as e:
        raise HTTPException(502, f"Sample failed: {e}")
    return _usage_view(client_id, 7)


@router.delete("/{client_id}/usage")
async def clear_client_usage(client_id: str, user: dict = Depends(get_current_user)):
    from app import usage_track
    _require_client_perm(user, client_id, "c_usage")
    usage_track.clear_data(client_id)
    db.add_audit_entry(user["username"], "client.usage.cleared", target=client_id)
    return _usage_view(client_id, 7)


class KillBody(BaseModel):
    pid: int


@router.post("/{client_id}/processes/kill")
async def kill_client_process(client_id: str, body: KillBody, user: dict = Depends(get_current_user)):
    """Kills a process on a client."""
    _require_client_perm(user, client_id, "c_taskmanager_kill")
    try:
        result = await request_proc_kill(client_id, body.pid)
    except Exception as e:
        raise HTTPException(504, str(e))
    db.add_audit_entry(user["username"], "process.kill", target=client_id, details=f"PID {body.pid}")
    return result


@router.get("/{client_id}/fs/read")
async def read_client_file(client_id: str, path: str, user: dict = Depends(get_current_user)):
    """
    Reads a file from the client and returns it base64-encoded.
    The frontend turns it into a download. (Intended for smaller files;
    the agent limits the size to 25 MB.)
    """
    _require_client_perm(user, client_id, "c_explorer_view")
    try:
        result = await request_fs_read(client_id, path)
    except Exception as e:
        raise HTTPException(504, str(e))
    db.add_audit_entry(user["username"], "file.download", target=client_id, details=path)
    return result


# ------------------------------------------------------------------
# Writing file operations on a client (upload/folder/delete/...)
# All of these require the "use_explorer" permission.
# ------------------------------------------------------------------

class FsWriteBody(BaseModel):
    path: str          # target path incl. file name
    data: str          # base64-encoded content


class FsPathBody(BaseModel):
    path: str


class FsRenameBody(BaseModel):
    src: str
    dst: str


@router.post("/{client_id}/fs/write")
async def write_client_file(client_id: str, body: FsWriteBody, user: dict = Depends(get_current_user)):
    """Uploads a file or writes back an edited file."""
    _require_client_perm(user, client_id, "c_explorer_edit")
    try:
        result = await request_fs_op(client_id, "fs-write", {"path": body.path, "data": body.data})
    except Exception as e:
        raise HTTPException(504, str(e))
    db.add_audit_entry(user["username"], "file.upload", target=client_id, details=body.path)
    return result


@router.post("/{client_id}/fs/mkdir")
async def mkdir_client(client_id: str, body: FsPathBody, user: dict = Depends(get_current_user)):
    _require_client_perm(user, client_id, "c_explorer_edit")
    try:
        result = await request_fs_op(client_id, "fs-mkdir", {"path": body.path})
    except Exception as e:
        raise HTTPException(504, str(e))
    db.add_audit_entry(user["username"], "file.mkdir", target=client_id, details=body.path)
    return result


@router.post("/{client_id}/fs/delete")
async def delete_client_path(client_id: str, body: FsPathBody, user: dict = Depends(get_current_user)):
    _require_client_perm(user, client_id, "c_explorer_edit")
    try:
        result = await request_fs_op(client_id, "fs-delete", {"path": body.path})
    except Exception as e:
        raise HTTPException(504, str(e))
    db.add_audit_entry(user["username"], "file.delete", target=client_id, details=body.path)
    return result


@router.post("/{client_id}/fs/rename")
async def rename_client_path(client_id: str, body: FsRenameBody, user: dict = Depends(get_current_user)):
    _require_client_perm(user, client_id, "c_explorer_edit")
    try:
        result = await request_fs_op(client_id, "fs-rename", {"src": body.src, "dst": body.dst})
    except Exception as e:
        raise HTTPException(504, str(e))
    db.add_audit_entry(user["username"], "file.rename", target=client_id,
                       details=f"{body.src} -> {body.dst}")
    return result


class QuarantineBody(BaseModel):
    enable: bool = True
    auto_release_minutes: int | None = None     # None = stays until released
    allow: list[str] = []                       # extra host[:port] that stay reachable
    reason: str = ""


@router.post("/{client_id}/quarantine")
async def quarantine_client(client_id: str, body: QuarantineBody, user: dict = Depends(get_current_user)):
    """Isolate the device in the network (only the RMM stays reachable) or release it."""
    _require_client_perm(user, client_id, "c_quarantine")
    if not state.is_online(client_id):
        raise HTTPException(409, "The agent is not connected - quarantine needs an online device.")
    from app import quarantine
    try:
        res = await quarantine.set_quarantine(client_id, body.enable, user["username"],
                                              body.auto_release_minutes, body.allow, body.reason)
    except Exception as e:
        raise HTTPException(502, f"The agent could not {'isolate' if body.enable else 'release'} the device: {e}")
    return {"ok": True, **res}


@router.post("/{client_id}/update-agent")
async def update_client_agent(client_id: str, wait: bool = False, background: bool = False,
                              queue: bool = False, user: dict = Depends(get_current_user)):
    """
    Tells the agent to update itself (downloads the current agent package,
    replaces agent.py, restarts the service). After the restart the agent
    reports "updated" back.

    IMPORTANT: the request returns IMMEDIATELY (order accepted). Previously it
    kept open for up to 55 s waiting for the confirmation - reverse proxies
    (nginx/NPM, Traefik, ...) abort such requests before that and the dashboard
    showed "Update failed: error 504", even though the update may have been
    running. The dashboard polls the progress via GET .../update-agent/status
    (in addition the socket events client:action-log / client:updated arrive).

    ?wait=true restores the old, blocking behavior for scripts/REST API.
    """
    _require_client_perm(user, client_id, "manage_agent")
    if not state.is_online(client_id):
        if queue:
            return await _queue_add(client_id, "agent-update", "Update agent", {}, user)
        raise HTTPException(409, "The agent is not connected.")
    running = bgjobs.active("agent.update", client_id)
    if running:                                  # already running -> attach
        return await bgjobs.respond(running, False, background or not wait)

    client = db.get_client(client_id)
    state.update_confirmed.pop(client_id, None)
    state.update_jobs[client_id] = {
        "started": time.time(), "mono": time.monotonic(), "stage": "sent", "detail": "",
        "updated": False, "version_before": (client or {}).get("agent_version") or "",
        "version": "", "by": user["username"],
    }

    ok = await send_to_agent(client_id, "update-agent", {})
    if not ok:
        state.update_jobs.pop(client_id, None)
        raise HTTPException(503, "Client is offline")
    db.add_audit_entry(user["username"], "agent.update_triggered", target=client_id,
                       details=(client or {}).get("hostname"))

    # The backend tracks the update as a job (reload/other users see it)
    job, new = bgjobs.start("agent.update", client_id,
                            title=f"Agent update {(client or {}).get('hostname') or client_id}",
                            user=user, runner=_agent_update_runner(client_id), client_id=client_id,
                            client_perm="manage_agent",
                            meta={"client": client_id})
    if background:
        return await bgjobs.respond(job, new, True)
    if not wait:
        return {"ok": True, "pending": True, "job_id": job.id}
    return await bgjobs.respond(job, new, False)


_STAGE_TEXT = {"sent": "command sent", "received": "agent received the command",
               "launched": "update script running, agent restarting",
               "launched-fallback": "update script running (fallback path)",
               "updated": "updated", "error": "error"}


def _agent_update_runner(client_id: str):
    async def runner(job):
        # Update script: download + packages + up to 180 s health check
        # (rollback afterwards if needed) -> wait generously.
        deadline = time.monotonic() + 420.0
        last = None
        while time.monotonic() < deadline:
            uj = state.update_jobs.get(client_id) or {}
            if uj.get("updated"):
                v = uj.get("version") or (db.get_client(client_id) or {}).get("agent_version") or ""
                job.log(f"agent reports back{(' with version ' + v) if v else ''}")
                return {"ok": True, "updated": True, "version": v,
                        "version_before": uj.get("version_before", "")}
            stage = uj.get("stage") or "sent"
            if (stage, uj.get("detail")) != last:
                last = (stage, uj.get("detail"))
                job.log(f"{_STAGE_TEXT.get(stage, stage)}{(': ' + uj['detail']) if uj.get('detail') else ''}")
            job.update(phase=stage, detail=_STAGE_TEXT.get(stage, stage)
                       + ("" if state.is_online(client_id) else " - agent disconnected (restart)"))
            if stage == "error":
                raise HTTPException(502, uj.get("detail") or "Agent reports an error during the update")
            await asyncio.sleep(1.0)
        raise HTTPException(504, "The agent did not confirm a successful update within 7 minutes "
                                 "- log on the client: /var/log/bytera-agent-update.log "
                                 "(Linux) resp. C:\\ProgramData\\ByteraRmmAgent-update.log (Windows).")
    return runner


@router.get("/{client_id}/update-agent/status")
def update_client_agent_status(client_id: str, user: dict = Depends(get_current_user)):
    """Progress of the most recently triggered agent update of this client."""
    _require_client_perm(user, client_id, "manage_agent")
    job = state.update_jobs.get(client_id)
    client = db.get_client(client_id) or {}
    if not job:
        return {"job": False, "online": state.is_online(client_id),
                "agent_version": client.get("agent_version") or ""}
    elapsed = time.monotonic() - job["mono"]
    out = {k: v for k, v in job.items() if k != "mono"}
    out.update({"job": True, "elapsed": int(elapsed), "online": state.is_online(client_id),
                "agent_version": client.get("agent_version") or ""})
    if job["updated"]:
        if not job.get("audited"):
            job["audited"] = True
            db.add_audit_entry(job.get("by") or user["username"], "agent.updated",
                               target=client_id, details=client.get("hostname"))
    elif job["stage"] != "error" and elapsed > 420:
        out["stage"] = "timeout"
    return out


class UpdateAllBody(BaseModel):
    # Earmark offline clients for the update: they are updated as soon as
    # they connect to the backend the next time.
    include_offline: bool = False


@router.post("/update-all-agents")
async def update_all_agents(body: UpdateAllBody | None = None, background: bool = False,
                            user: dict = Depends(get_current_user)):
    """
    Triggers an agent update for ALL currently connected clients the user is
    allowed to manage. Deliberately "fire-and-forget": it does not wait for the
    individual confirmations (that would take too long with many clients) -
    each agent updates itself and reconnects.

    With include_offline=true, offline clients are additionally EARMARKED
    (pending_agent_update): they get the update automatically as soon as they
    are online again (see sockets.on_register).

    As soon as ALL triggered clients are reconnected, the dashboards
    automatically get a notification (background task).
    """
    include_offline = bool(body and body.include_offline)
    all_clients = db.list_clients()
    visible = visible_client_ids(user, [c["id"] for c in all_clients])

    # First only COLLECT who is affected - do not trigger anything yet.
    targets: list[str] = []
    offline, no_perm, queued = 0, 0, 0
    for c in all_clients:
        cid = c["id"]
        if cid not in visible:
            continue
        # Touch only clients with management permission (skip silently).
        if not user_has_permission(user, "manage_agent", cid):
            no_perm += 1
            continue
        if not state.is_online(cid):
            offline += 1
            if include_offline:
                db.set_pending_agent_update(cid, True)
                queued += 1
            continue
        targets.append(cid)

    db.add_audit_entry(user["username"], "agent.update_all_triggered",
                       details=f"scheduled={len(targets)}, offline={offline}, "
                               f"queued={queued}")

    # Roll out staggered, NOT all at once.
    #
    # Why: an "update-agent" triggers far more on the agent than a short
    # signal. It downloads update.sh or update.ps1 and then the new
    # agent.py from exactly this backend, exits and reconnects.
    # If this happens on all devices in the same second, the server gets
    # simultaneously: N downloads, N disconnects and shortly after N sign-ins
    # - while someone reloads the dashboard in the browser. Exactly this
    # combination was in the log: the server was busy for a few seconds, the
    # health check ran into its 5-second limit and Cloudflare into its timeout.
    #
    # The admission gate in sockets.py only eases the return. The sending-out
    # must be throttled here - otherwise the wave forms.
    out = {"ok": True, "triggered": len(targets), "offline": offline,
           "queued_offline": queued, "skipped_no_permission": no_perm}
    if targets:
        # Roll out + wait for the return as a BACKEND JOB (task view)
        async def work(job):
            job.update(phase="rollout", pct=0, detail=f"0/{len(targets)} triggered", total=len(targets))
            return await _rollout_agent_updates(targets, user["username"], job)
        job, _ = bgjobs.start("agent.update_all", "all", title=f"Agent update for {len(targets)} clients",
                              user=user, runner=work, meta={"clients": targets, "summary": out})
        out["job_id"] = job.id
        if background:
            return {**job.public(), **out, "job": True}
    return out


# How many agents are updated at once and how long is waited afterwards.
# Adjustable via environment variables, so one can turn it up on powerful
# hardware without changing code.
def _rollout_settings() -> tuple[int, float]:
    import os
    try:
        size = max(1, int(os.getenv("AGENT_UPDATE_BATCH", "2") or 2))
    except ValueError:
        size = 2
    try:
        pause = max(0.0, float(os.getenv("AGENT_UPDATE_PAUSE_S", "20") or 20))
    except ValueError:
        pause = 20.0
    return size, pause


async def _rollout_agent_updates(client_ids: list[str], username: str, job=None) -> dict:
    """
    Sends the update out in small waves and waits in between.

    The call returns immediately; the rollout runs in the background.
    That is why the UI reports "scheduled" and not "done" - with 50 devices
    the run takes several minutes, and that is intentional.
    """
    batch_size, pause = _rollout_settings()
    triggered: list[str] = []
    print(f"[update] Rollout for {len(client_ids)} agents "
          f"({batch_size} at once, {pause:.0f}s pause)")

    total = len(client_ids)
    for start in range(0, len(client_ids), batch_size):
        if job and job.cancelled:
            job.log("Cancelled - remaining clients are no longer triggered")
            break
        chunk = client_ids[start:start + batch_size]
        for cid in chunk:
            if not state.is_online(cid):
                if job:
                    job.log(f"{_hostname(cid)}: offline in the meantime - skipped")
                continue   # gone in the meantime - the rest continues
            # Discard the old confirmation, so only the NEW reconnect counts.
            state.update_confirmed.pop(cid, None)
            try:
                if await send_to_agent(cid, "update-agent", {}):
                    triggered.append(cid)
                    if job:
                        job.log(f"{_hostname(cid)}: update triggered")
            except Exception as e:
                print(f"[update] {cid} not reached: {e}")
                if job:
                    job.log(f"{_hostname(cid)}: not reached ({e})")
        if job:
            n = min(start + batch_size, total)
            job.update(pct=n / total * 50, detail=f"{n}/{total} triggered ({batch_size} each, {pause:.0f}s pause)")
        if start + batch_size < len(client_ids):
            await asyncio.sleep(pause)

    if triggered:
        return await _await_agents_reconnect(triggered, username, job=job)
    return {"triggered": 0, "reconnected": 0, "missing": []}


async def _await_agents_reconnect(client_ids: list[str], username: str,
                                  timeout_seconds: float = 300.0, job=None) -> dict:
    """Waits until all agents triggered by the mass update have gone through
    their restart, and then notifies all dashboards.

    IMPORTANT: at trigger time the clients are still connected. A client only
    counts as "reconnected" once it has FIRST gone offline (update restart)
    and THEN come online again. The most reliable signal for this is
    `state.update_confirmed` (set only on the reconnect AFTER an update).
    Additionally we watch the offline->online transition directly, in case an
    agent reports no `updated` flag."""
    # Phase 1: wait for going offline. Phase 2: wait for being online again.
    waiting_offline = set(client_ids)   # must leave first (update restart)
    waiting_online = set()              # was offline, must come back
    total = len(client_ids)
    deadline = time.monotonic() + timeout_seconds

    while (waiting_offline or waiting_online) and time.monotonic() < deadline:
        await asyncio.sleep(1.0)

        # Phase 1: clients that (a) went offline -> phase 2, or
        # (b) have already reported back via update reconnect -> done.
        for cid in list(waiting_offline):
            if cid in state.update_confirmed:
                # Has already completed the full cycle (offline+online).
                state.update_confirmed.pop(cid, None)
                waiting_offline.discard(cid)
            elif not state.is_online(cid):
                # Now offline (update restart) -> wait for the return.
                waiting_offline.discard(cid)
                waiting_online.add(cid)

        # Phase 2: wait for the return (update reconnect OR online again).
        for cid in list(waiting_online):
            if cid in state.update_confirmed or state.is_online(cid):
                state.update_confirmed.pop(cid, None)
                waiting_online.discard(cid)
                if job:
                    job.log(f"{_hostname(cid)}: reconnected")
        if job:
            back = total - len(waiting_offline) - len(waiting_online)
            job.update(phase="reconnect", pct=50 + back / total * 50,
                       detail=f"{back}/{total} reconnected")

    missing = waiting_offline | waiting_online
    reconnected = total - len(missing)
    if not missing:
        message = (f"Agent update completed: all {total} clients are "
                   f"reconnected.")
        level = "success"
        db.add_audit_entry(username, "agent.update_all_completed",
                           details=f"all {total} clients reconnected")
    else:
        # Names of the still-missing clients (a few at most) for the message.
        missing_names = []
        for cid in list(missing)[:5]:
            c = db.get_client(cid)
            missing_names.append((c or {}).get("hostname") or cid)
        extra = "" if len(missing) <= 5 else f" (+{len(missing) - 5} more)"
        message = (f"Agent update: {reconnected} of {total} clients "
                   f"reconnected. Did not report back: {', '.join(missing_names)}{extra}.")
        level = "warning"
        db.add_audit_entry(username, "agent.update_all_completed",
                           details=f"{reconnected}/{total} reconnected")

    try:
        await sio.emit("notify", {"message": message, "level": level},
                       namespace="/dashboard")
    except Exception as e:
        print(f"[update-all] dashboard notify failed: {e}")
    if job:
        job.update(detail=message)
    return {"triggered": total, "reconnected": reconnected,
            "missing": [_hostname(c) for c in missing], "message": message}


# Marker file for the data shredder: the uninstall scripts (uninstall.sh /
# uninstall.ps1, served tokenless) overwrite all agent data before deleting it
# when this file exists in the install folder. Set via normal command execution
# right before the uninstall order - no agent update needed.
_SHRED_MARK_LINUX = ("d=/opt/bytera-rmm-agent; [ -d \"$d\" ] || { echo NODIR; exit 3; }; "
                     "date +%s > \"$d/.shred\" && [ -f \"$d/.shred\" ] && echo SHRED_OK")
_SHRED_MARK_WIN = ("$d = 'C:\\Program Files\\ByteraRmmAgent'; "
                   "if (-not (Test-Path -LiteralPath $d)) { 'NODIR'; exit 3 }; "
                   "try { Set-Content -LiteralPath (Join-Path $d '.shred') -Value ([DateTimeOffset]::UtcNow.ToUnixTimeSeconds()) "
                   "-ErrorAction Stop; 'SHRED_OK' } catch { \"ERR: $($_.Exception.Message)\"; exit 4 }")


async def _mark_for_shred(client_id: str, client: dict) -> None:
    """Asks the agent to place the shred marker. Raises HTTPException when it
    fails - the uninstall must then NOT start without the requested shredding."""
    is_win = str(client.get("platform") or "").lower().startswith("win")
    try:
        if is_win:
            res = await request_exec(client_id, _SHRED_MARK_WIN, timeout_seconds=30, shell="powershell")
        else:
            res = await request_exec(client_id, _SHRED_MARK_LINUX, timeout_seconds=30)
    except Exception as e:
        raise HTTPException(503, f"Could not prepare the data shredder: {e}")
    out = str((res or {}).get("stdout") or "") + str((res or {}).get("stderr") or "")
    if "SHRED_OK" not in out:
        raise HTTPException(
            409,
            "Could not prepare the data shredder on the client (the agent may lack "
            "write access to its install folder). Nothing was uninstalled. "
            + out.strip()[:200])


@router.post("/{client_id}/uninstall-agent")
async def uninstall_client_agent(client_id: str, background: bool = False, shred: bool = False,
                                 user: dict = Depends(get_current_user)):
    """
    Uninstalls the agent completely and removes the client from the
    dashboard - but ONLY if it really disappears. Flow:

      1. Send the uninstall command to the agent (stops the service and deletes
         ALL agent data on the client, see agent.py / uninstall.sh|ps1).
         With shred=true the data is overwritten before it is deleted
         (marker file .shred, set first; see _mark_for_shred).
      2. Wait up to 60 seconds until the client really goes offline
         (= the agent process has ended, the socket connection is cut).
      3a. If it goes offline in that time -> remove the client from the database
          (disappears from the dashboard) and report success.
      3b. If it is STILL online after 60 s -> error message; the client is NOT
          removed (the uninstall apparently failed).
    """
    _require_client_perm(user, client_id, "manage_agent")

    client = db.get_client(client_id)
    if not client:
        raise HTTPException(404, "Client not found")

    # The agent must be connected so it can receive and execute the uninstall
    # command. An already offline/dead client is removed via the normal
    # "Delete" button in the edit dialog.
    if not state.is_online(client_id):
        raise HTTPException(
            409,
            "The agent is not connected. A remote uninstall is only possible "
            "with a connected agent. An already offline client can be removed via "
            "'Edit -> Delete' from the dashboard.",
        )

    async def work(job):
        return await _uninstall_work(job, client_id, client, user, shred=shred)

    return await bgjobs.run("agent.uninstall", client_id, title=f"Uninstall agent: {client.get('hostname') or client_id}",
                            user=user, work=work, background=background, client_id=client_id,
                            client_perm="manage_agent",
                            meta={"client": client_id, "shred": bool(shred)})


async def _uninstall_work(job, client_id: str, client: dict, user: dict, shred: bool = False):
    # 0. Optional: arm the data shredder (fails -> abort, nothing uninstalled)
    if shred:
        job.update(phase="shred", detail="preparing the data shredder")
        await _mark_for_shred(client_id, client)
    # 1. Trigger the uninstall
    job.update(phase="send", detail="sending the uninstall order")
    ok = await send_to_agent(client_id, "uninstall-agent", {})
    if not ok:
        raise HTTPException(503, "Client is offline")
    db.add_audit_entry(user["username"], "agent.uninstall_triggered", target=client_id,
                       details=(client.get("hostname") or "") + (" (with data shredder)" if shred else ""))

    # 2. Wait for "offline" (max. 60 s, check every 2 s).
    job.update(phase="wait", detail="waiting for the agent to go offline (max. 60 s)")
    deadline = time.monotonic() + 60.0
    while time.monotonic() < deadline:
        await asyncio.sleep(2.0)
        if not state.is_online(client_id):
            # 3a. Really gone -> remove from the dashboard.
            db.delete_client(client_id)
            db.add_audit_entry(user["username"], "agent.uninstalled", target=client_id,
                               details=(client.get("hostname") or "") + (" (data shredded)" if shred else ""))
            # Inform all dashboards about the changed client list.
            from app.sockets import sio
            await sio.emit("clients:changed", namespace="/dashboard")
            return {"ok": True, "removed": True, "hostname": client.get("hostname"), "shred": bool(shred)}

    # 3b. Timeout: agent did not go offline -> error, client stays.
    db.add_audit_entry(user["username"], "agent.uninstall_timeout", target=client_id,
                       details=client.get("hostname"))
    raise HTTPException(
        504,
        "The agent did not go offline within 60 seconds. "
        "The uninstall may have failed - the client was NOT removed from the "
        "dashboard. Please check the client and try again if necessary.",
    )


@router.get("/{client_id}/rdp-file")
def get_rdp_file(client_id: str, user: dict = Depends(get_current_user)):
    """
    Creates a .rdp file with the IP address of the client. The user opens it,
    whereupon the native Windows RDP client (mstsc) connects.

    This is the reliable way for headless VMs: RDP creates its own graphics
    session that can then be remote-controlled - unlike our screen streaming,
    which requires an already existing session.
    """
    client = db.get_client(client_id)
    if not client or not can_access_client(user, client_id):
        raise HTTPException(404, "Client not found")
    require_perm(user, "c_screen", client_id)

    host = client.get("ip")
    if not host:
        raise HTTPException(400, "No IP address known for this client")

    # Minimal, common .rdp configuration. The user enters credentials when
    # connecting (we store no passwords in the file).
    rdp_content = "\r\n".join([
        "screen mode id:i:2",              # fullscreen
        "use multimon:i:0",
        "desktopwidth:i:1280",
        "desktopheight:i:720",
        "session bpp:i:32",
        f"full address:s:{host}",
        "audiomode:i:0",
        "redirectclipboard:i:1",           # share clipboard
        "autoreconnection enabled:i:1",
        "authentication level:i:0",        # no strict server auth (lab-friendly)
        "prompt for credentials:i:1",      # ask for credentials
        "negotiate security layer:i:1",
        "",
    ])

    db.add_audit_entry(user["username"], "rdp.file_generated", target=client_id, details=host)
    filename = f"{client.get('hostname', 'client')}.rdp"
    return PlainTextResponse(
        rdp_content,
        media_type="application/x-rdp",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


# ------------------------------------------------------------------
# OFFLINE QUEUE: actions "as soon as the agent is online" (e.g. shell command
# or software installation). If the agent is currently online, the caller can
# set run_now=1 - then the action runs immediately.
# ------------------------------------------------------------------

class QueueBody(BaseModel):
    kind: str = "shell"            # 'shell' | 'software' | 'power' | 'agent-update'
    action: str = ""               # for kind='power': reboot | shutdown | logoff
    label: str = ""
    command: str = ""              # for kind='shell'
    elevated: bool = False
    timeout: int = 300
    package_id: str = ""           # for kind='software'


# Which client permission a queued action needs (same as running it live).
_QUEUE_PERM = {"shell": "c_terminal", "software": "c_terminal", "power": "c_power",
               "agent-update": "manage_agent"}
_POWER_LABEL = {"reboot": "Reboot", "shutdown": "Shut down", "logoff": "Sign out user"}


async def _queue_add(client_id: str, kind: str, label: str, payload: dict, user: dict,
                     kick: bool = True) -> dict:
    """Put one action into the offline queue (runs on the next connect).
    Returns {"queued": True, "queue": row} - the shape every caller sees."""
    row = await db.call(db.queue_add, client_id, kind, label or kind, payload, user.get("username"))
    db.add_audit_entry(user.get("username"), "queue.add", client_id, label or kind)
    try:
        await sio.emit("queue:changed", {"client_id": client_id}, namespace="/dashboard")
    except Exception:
        pass
    # Online after all (raced)? Then run it right away with the normal worker.
    if kick and state.is_online(client_id):
        from app.sockets import kick_offline_queue
        await kick_offline_queue(client_id)
    return {"ok": True, "queued": True, "queue": row}


@router.get("/{client_id}/queue")
async def client_queue_list(client_id: str, include_done: bool = True,
                            user: dict = Depends(get_current_user)):
    if not can_access_client(user, client_id):
        raise HTTPException(403, "No access to this client")
    return await db.call(db.queue_list, client_id, include_done)


@router.post("/{client_id}/queue")
async def client_queue_add(client_id: str, body: QueueBody,
                           user: dict = Depends(get_current_user)):
    _perm(user, _QUEUE_PERM.get(body.kind, "c_terminal"), client_id)
    if body.kind == "shell":
        cmd = (body.command or "").strip()
        if not cmd:
            raise HTTPException(400, "Command missing")
        from app import scriptvars
        if scriptvars.has_secrets(cmd):
            raise HTTPException(409, "Commands with secrets are not queued - run them when the device is online.")
        else:
            pass
        try:
            run_cmd = scriptvars.prepare(cmd, db.get_client(client_id))
        except ValueError as e:
            raise HTTPException(400, str(e))
        payload = {"command": run_cmd, "elevated": bool(body.elevated),
                   "timeout": max(10, min(int(body.timeout or 300), 3600))}
        label = body.label or (cmd[:60] + ("..." if len(cmd) > 60 else ""))
    elif body.kind == "software":
        if not body.package_id:
            raise HTTPException(400, "package_id missing")
        payload = {"package_id": body.package_id}
        label = body.label or f"Install software ({body.package_id})"
    elif body.kind == "power":
        if body.action not in _POWER_LABEL:
            raise HTTPException(400, "Unknown power action")
        payload = {"action": body.action}
        label = body.label or _POWER_LABEL[body.action]
    elif body.kind == "agent-update":
        payload, label = {}, body.label or "Update agent"
    else:
        raise HTTPException(400, "Unknown action kind")
    res = await _queue_add(client_id, body.kind, label, payload, user)
    return res["queue"]


@router.post("/{client_id}/power")
async def client_power(client_id: str, body: PowerBody, user: dict = Depends(get_current_user)):
    """Reboot / shut down / sign out. Online: runs now and the dashboards see
    the device go down immediately. Offline + queue_offline: queued."""
    _require_client_perm(user, client_id, "c_power")
    if body.action not in _POWER_LABEL:
        raise HTTPException(400, "Unknown power action")
    if not state.is_online(client_id):
        if body.queue_offline:
            return await _queue_add(client_id, "power", _POWER_LABEL[body.action],
                                    {"action": body.action}, user)
        raise HTTPException(409, "Client is offline")
    db.add_audit_entry(user["username"], f"client.{body.action}", target=client_id,
                       details=_hostname(client_id))
    from app.sockets import run_power
    res = await run_power(client_id, body.action)
    if not res.get("ok"):
        raise HTTPException(502, res.get("output") or "Command failed")
    return {"ok": True, "output": res.get("output", "")}


@router.delete("/{client_id}/queue/{qid}")
async def client_queue_delete(client_id: str, qid: str,
                              user: dict = Depends(get_current_user)):
    if not can_access_client(user, client_id):
        raise HTTPException(403, "No access to this client")
    rows = await db.call(db.queue_list, client_id, True)
    row = next((r for r in rows if r.get("id") == qid), None)
    if row is None:
        raise HTTPException(404, "Queue entry not found")
    _perm(user, _QUEUE_PERM.get(str(row.get("kind")), "c_terminal"), client_id)
    await db.call(db.queue_delete, qid)
    try:
        await sio.emit("queue:changed", {"client_id": client_id}, namespace="/dashboard")
    except Exception:
        pass
    return {"ok": True}


# ------------------------------------------------------------------
# Error logs the agent shipped on its own (agent, screen helper, update,
# node …) - stored in backend/logs/agents/<host>_<id>/<source>.log.
# Same right as the agent console (use_terminal).
# ------------------------------------------------------------------
@router.get("/{client_id}/agent-logs")
async def client_agent_logs(client_id: str, user: dict = Depends(get_current_user)):
    _perm(user, "use_terminal", client_id)
    from app import agentlogs
    return {"files": await asyncio.to_thread(agentlogs.list_files, client_id)}


@router.get("/{client_id}/agent-logs/{name}", response_class=PlainTextResponse)
async def client_agent_log_file(client_id: str, name: str, user: dict = Depends(get_current_user)):
    _perm(user, "use_terminal", client_id)
    from app import agentlogs
    try:
        return await asyncio.to_thread(agentlogs.read_file, client_id, name)
    except FileNotFoundError:
        raise HTTPException(404, "Log file not found")


# ------------------------------------------------------------------
# BLACKBOX "last state" (screenshot + metric deltas + agent logs, stored by
# sockets.on_blackbox_snap). Intended for diagnostics AFTER a client has gone
# offline.
# ------------------------------------------------------------------

@router.get("/{client_id}/blackbox")
async def client_blackbox(client_id: str, user: dict = Depends(get_current_user)):
    _perm(user, "access_clients", client_id)
    import json as _j
    from app.paths import STORAGE_DIR
    d = STORAGE_DIR / "blackbox" / client_id
    try:
        st = _j.loads((d / "state.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {"ts": None}
    try:
        metrics_tail = (d / "metrics.jsonl").read_text(encoding="utf-8").splitlines()[-120:]
    except OSError:
        metrics_tail = []
    try:
        log_tail = (d / "log.txt").read_text(encoding="utf-8")[-12000:]
    except OSError:
        log_tail = ""
    return {"ts": st.get("ts"), "metrics": st.get("metrics") or {},
            "has_shot": (d / "screenshot.jpg").exists(),
            "deltas": metrics_tail, "log": log_tail}


@router.get("/{client_id}/blackbox/screenshot")
async def client_blackbox_shot(client_id: str, user: dict = Depends(get_current_user)):
    _perm(user, "access_clients", client_id)
    from fastapi.responses import FileResponse as _FR
    from app.paths import STORAGE_DIR
    p = STORAGE_DIR / "blackbox" / client_id / "screenshot.jpg"
    if not p.exists():
        raise HTTPException(404, "No screenshot available")
    return _FR(p, media_type="image/jpeg",
               headers={"Cache-Control": "no-cache"})


# ------------------------------------------------------------------
# TEMPORARY USER with a one-time password (Linux + Windows).
# The password is generated by the AGENT and only passed through here -
# neither stored nor logged (audit only username + expiry).
# ------------------------------------------------------------------

class TempUserBody(BaseModel):
    expiry: str = "1h"       # 1h | 2h | 4h | 24h | logoff | never


@router.post("/{client_id}/tempuser")
async def client_tempuser(client_id: str, body: TempUserBody,
                          user: dict = Depends(get_current_user)):
    _perm(user, "use_terminal", client_id)
    if body.expiry not in ("1h", "2h", "4h", "24h", "logoff", "never"):
        raise HTTPException(400, "Invalid expiry")
    from app.sockets import request_tempuser
    try:
        res = await request_tempuser(client_id, body.expiry)
    except RuntimeError as exc:
        raise HTTPException(409, str(exc))
    except (TimeoutError, asyncio.TimeoutError):
        raise HTTPException(504, "Agent did not answer in time")
    if not res.get("ok"):
        raise HTTPException(500, res.get("error") or "Creation failed")
    db.add_audit_entry(user.get("username"), "client.tempuser", client_id,
                       f"{res.get('username')} (expiry: {body.expiry})")
    return {"username": res.get("username"), "password": res.get("password"),
            "note": res.get("note") or ""}


# ------------------------------------------------------------------
# MAINTENANCE MODE (Core): alarms off, protection mechanisms suspended
# (USB lock, patch window ...). duration: "30m","1h","2h","4h",
# "8h","24h", "manual" (until ended manually) or "off" (end).
# ------------------------------------------------------------------

_MAINT_MIN = {"30m": 30, "1h": 60, "2h": 120, "4h": 240, "8h": 480, "24h": 1440, "manual": 0}


class MaintenanceBody(BaseModel):
    duration: str = "1h"
    client_ids: list[str] = []      # only for the bulk route


async def _set_maint(client_id: str, duration: str, user: dict) -> dict:
    _perm(user, "edit_clients", client_id)
    if duration != "off" and duration not in _MAINT_MIN:
        raise HTTPException(400, "Invalid duration")
    await db.call(db.set_maintenance, client_id,
                  None if duration == "off" else _MAINT_MIN[duration])
    db.add_audit_entry(user.get("username"), "client.maintenance", client_id,
                       "ended" if duration == "off" else f"on ({duration})")
    from app.sockets import push_maintenance
    return await push_maintenance(client_id)


@router.post("/{client_id}/maintenance")
async def client_maintenance_set(client_id: str, body: MaintenanceBody,
                                 user: dict = Depends(get_current_user)):
    return await _set_maint(client_id, body.duration, user)


@router.post("/api/clients-maintenance")
async def clients_maintenance_bulk(body: MaintenanceBody,
                                   user: dict = Depends(get_current_user)):
    out = {}
    for cid in dict.fromkeys(body.client_ids or []):
        try:
            out[cid] = await _set_maint(cid, body.duration, user)
        except HTTPException as exc:
            out[cid] = {"error": exc.detail}
    return out
