"""
diag_routes.py
--------------
The maintenance mode in the dashboard (Settings -> Source -> Diagnostics).

  GET  /api/diag/status              is it running? which files exist?
  POST /api/diag/enable              turn on (optionally with a time limit)
  POST /api/diag/disable             turn off
  GET  /api/diag/tail?lines=300      the last lines live
  GET  /api/diag/bundle              download everything as a ZIP
  POST /api/diag/logbundle           support bundle: logs of backend, frontend
                                     and agents, the exact error code and the
                                     layout (Docker, RAM, CPU, disk) as a ZIP
  POST /api/diag/clear               clear logs

Everything behind 'see_source' - whoever may see the sources may also operate
diagnostics. The logs may contain paths, host names and error messages from the
customer network; that is not for ordinary users.
"""

from __future__ import annotations

import time

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import PlainTextResponse, Response
from pydantic import BaseModel

from app import db, diagnostics, logbundle
from app.auth import get_current_user, user_has_permission

router = APIRouter()


def _require(user: dict) -> None:
    if not user_has_permission(user, "see_source"):
        raise HTTPException(403, "This requires the 'see sources' permission")


class EnableBody(BaseModel):
    # 0 = no end. A time limit is the default so that a forgotten maintenance
    # mode does not fill the disk for weeks.
    minutes: int = 120
    reason: str = ""
    # Should the agents also record everything and upload it?
    include_agents: bool = True


@router.get("/api/diag/status")
def diag_status(user: dict = Depends(get_current_user)):
    _require(user)
    data = diagnostics.status()
    data["agents_included"] = db.get_setting("maintenance_agents", "0") == "1"
    return data


@router.post("/api/diag/enable")
async def diag_enable(body: EnableBody, user: dict = Depends(get_current_user)):
    _require(user)
    result = diagnostics.enable(body.minutes, body.reason)
    db.set_setting("maintenance_agents", "1" if body.include_agents else "0")
    db.add_audit_entry(user["username"], "diag.enabled",
                       details=f"{body.minutes} min - {body.reason}")
    if body.include_agents:
        await _broadcast_agents(True, body.minutes)
    result["agents_included"] = body.include_agents
    return result


@router.post("/api/diag/disable")
async def diag_disable(user: dict = Depends(get_current_user)):
    _require(user)
    result = diagnostics.disable()
    db.set_setting("maintenance_agents", "0")
    db.add_audit_entry(user["username"], "diag.disabled")
    await _broadcast_agents(False, 0)
    return result


@router.get("/api/diag/tail", response_class=PlainTextResponse)
def diag_tail(lines: int = 300, user: dict = Depends(get_current_user)):
    _require(user)
    return "\n".join(diagnostics.tail(lines))


@router.get("/api/diag/bundle")
def diag_bundle(user: dict = Depends(get_current_user)):
    _require(user)
    data = diagnostics.bundle()
    stamp = time.strftime("%Y%m%d-%H%M%S")
    db.add_audit_entry(user["username"], "diag.downloaded")
    return Response(
        content=data, media_type="application/zip",
        headers={"Content-Disposition":
                 f'attachment; filename="rmm-diagnose-{stamp}.zip"'})


class LogBundleBody(BaseModel):
    # How far back the logs reach. 24 h is enough for "it broke today".
    hours: int = 24
    # What only the browser knows about the frontend: its RAM, CPU threads,
    # screen, network. Collected by the dashboard, cleaned by the backend.
    browser: dict | None = None


@router.post("/api/diag/logbundle")
def diag_logbundle(body: LogBundleBody, user: dict = Depends(get_current_user)):
    """
    One ZIP for support: logs of backend, frontend and agents of the last
    N hours, the exact error code in its own file, and the exact layout
    (Docker yes/no, RAM / CPU / disk of backend and frontend). Never fails
    halfway - what cannot be collected is listed in bundle-problems.txt.
    """
    _require(user)
    data = logbundle.build(body.hours, logbundle.clean_browser(body.browser), user["username"])
    stamp = time.strftime("%Y%m%d-%H%M%S")
    db.add_audit_entry(user["username"], "diag.logbundle",
                       details=f"{max(1, min(body.hours, 720))} h, {len(data) // 1024} KB")
    return Response(
        content=data, media_type="application/zip",
        headers={"Content-Disposition": f'attachment; filename="bytera-logbundle-{stamp}.zip"'})


class ErrorBundleBody(BaseModel):
    error_id: str
    browser: dict | None = None
    frontend_log: list | None = None     # ring buffer of this browser tab (errorlog.js)
    context: dict | None = None          # {client_id, app, win} known in the browser


@router.get("/api/diag/error/{error_id}")
def diag_error_lookup(error_id: str, user: dict = Depends(get_current_user)):
    """What is known about an error ID (before downloading the bundle)."""
    _require(user)
    from app import errorbundle
    if not errorbundle.valid_id(error_id):
        raise HTTPException(400, "Not an error ID (format E-XXXXXXXX-N or RMM-XXXX-N)")
    return errorbundle.locate(error_id)


@router.get("/api/diag/errors/recent")
def diag_recent_errors(limit: int = 50, user: dict = Depends(get_current_user)):
    """Recent error IDs reported by dashboards (newest first)."""
    _require(user)
    rows = db._conn.execute(
        "SELECT ts, username, details FROM audit_log WHERE action IN ('error.reported','error.warn') "
        "AND details LIKE '%[E-%' ORDER BY ts DESC LIMIT ?", (max(1, min(int(limit), 200)),)).fetchall()
    import re as _re
    out = []
    for r in rows:
        m = _re.search(r"\[(E-[A-Z0-9]+-[A-Z0-9]+)\]\s*(.*)", r["details"] or "")
        if m:
            out.append({"id": m.group(1), "ts": r["ts"], "user": r["username"], "text": m.group(2)[:300]})
    return {"errors": out}


@router.post("/api/diag/errorbundle")
def diag_errorbundle(body: ErrorBundleBody, user: dict = Depends(get_current_user)):
    """Error bundle: logs of backend, frontend, agents, nodes, audit, jobs and
    the DB rows that belong to ONE error ID, for the time around it."""
    _require(user)
    from app import errorbundle
    if not errorbundle.valid_id(body.error_id):
        raise HTTPException(400, "Not an error ID (format E-XXXXXXXX-N or RMM-XXXX-N)")
    data = errorbundle.build(body.error_id, body.frontend_log, body.browser, user["username"], body.context)
    eid = body.error_id.strip().upper()
    db.add_audit_entry(user["username"], "diag.errorbundle", target=eid, details=f"{len(data) // 1024} KB")
    return Response(content=data, media_type="application/zip",
                    headers={"Content-Disposition": f'attachment; filename="bytera-error-{eid}.zip"'})


@router.post("/api/diag/clear")
def diag_clear(user: dict = Depends(get_current_user)):
    _require(user)
    diagnostics.clear()
    db.add_audit_entry(user["username"], "diag.cleared")
    return diagnostics.status()


async def _broadcast_agents(enabled: bool, minutes: int) -> None:
    """
    Notifies all agents.

    No error if an agent is currently offline: it is told the state on its next
    registration anyway (see sockets.py).
    """
    try:
        from app.sockets import sio
        await sio.emit("diag-mode", {"enabled": enabled, "minutes": minutes},
                       namespace="/agent")
    except Exception as e:
        print(f"[diag] agents not reached: {e}")
