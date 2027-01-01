# vd_routes.py (module "vdisplay")
#   GET  /api/vdisplay/package            driver package on the server
#   POST /api/vdisplay/package/reload     fetch the package again
#   GET  /api/vdisplay/driver.zip         the package - for the AGENT (agent token / download ticket)
#   GET  /api/vdisplay/fleet              state of ALL online Windows/Linux agents (parallel)
#   GET  /api/vdisplay/agents/{id}        state of one agent
#   POST /api/vdisplay/agents/{id}/install   {force}   (background job)
#   POST /api/vdisplay/agents/{id}/remove              (background job)
# Right "manage_headless_screen" + access to the client.
# The agent answers vd2-status / vd2-install / vd2-remove with fs-op-result.
from __future__ import annotations

import asyncio

from fastapi import APIRouter, Depends, Header, HTTPException
from fastapi.responses import FileResponse
from pydantic import BaseModel

from app.auth import can_access_client, get_current_user, require_perm

from . import driverpkg

router = APIRouter(prefix="/api/vdisplay", tags=["vdisplay"])
RIGHT = "manage_headless_screen"
OUTDATED = ("The agent did not answer - its version is too old for the virtual display. "
            "Update the agent (client panel → Update agent).")


def _allowed(user: dict, client_id: str | None = None) -> None:
    require_perm(user, RIGHT)
    if client_id and not can_access_client(user, client_id):
        raise HTTPException(403, "No access to this client")


def _outdated(client_id: str) -> bool:
    """True only if the agent really runs old code (code checksum differs)."""
    try:
        from app import sockets as _s
        latest = _s._latest_agent_hash()
        got = _s._agent_code_hashes.get(client_id, "")
        return bool(latest and got and got != latest)
    except Exception:
        return False


BUSY = ("The agent did not answer in time. It is connected and up to date, but busy "
        "(e.g. a remote screen start that hangs). Try \"Check again\" in a moment; if it stays "
        "like this, restart the agent.")


async def _ask(client_id: str, event: str, data: dict, timeout: float) -> dict:
    from app.sockets import request_fs_op
    try:
        res = await request_fs_op(client_id, event, data, timeout)
    except asyncio.TimeoutError:
        raise HTTPException(504, OUTDATED if _outdated(client_id) else BUSY) from None
    except RuntimeError as e:
        raise HTTPException(409, str(e)) from None
    if res.get("result") is None:
        raise HTTPException(409, OUTDATED)
    return res["result"]


def _kind(client: dict) -> str:
    p = (client.get("platform") or client.get("os") or "").lower()
    return "windows" if p.startswith("win") else ("linux" if "linux" in p else "")


@router.get("/package")
def package(user: dict = Depends(get_current_user)):
    _allowed(user)
    return driverpkg.info()


@router.post("/package/reload")
async def package_reload(user: dict = Depends(get_current_user)):
    _allowed(user)
    return await asyncio.to_thread(driverpkg.reload)


@router.get("/driver.zip")
def driver_zip(x_agent_token: str | None = Header(default=None),
               authorization: str | None = Header(default=None), dl: str | None = None):
    from app import dltickets
    if not dltickets.agent_download_ok(x_agent_token, dl, "/api/vdisplay/driver.zip") and not authorization:
        raise HTTPException(403, "Agent token missing or wrong")
    if not driverpkg.PKG.is_file():
        raise HTTPException(404, "No driver package on the server")
    return FileResponse(str(driverpkg.PKG), media_type="application/zip", filename="bytera-vdisplay.zip",
                        headers={"Cache-Control": "no-store"})


@router.get("/fleet")
async def fleet(user: dict = Depends(get_current_user)):
    """One row per Windows/Linux client the user may see; online ones are asked in parallel."""
    _allowed(user)
    from app import db
    from app.sockets import state as _sock
    clients = await db.call(db.list_clients)
    rows = []
    for c in clients or []:
        k = _kind(c)
        if not k or not can_access_client(user, c["id"]):
            continue
        rows.append({"id": c["id"], "hostname": c.get("hostname") or c["id"], "kind": k,
                     "online": c["id"] in _sock.client_id_to_sid})

    async def probe(r):
        if not r["online"]:
            return
        r["outdated"] = _outdated(r["id"])
        try:
            r["status"] = await _ask(r["id"], "vd2-status", {}, 20)
        except HTTPException as e:
            r["problem"] = e.detail

    await asyncio.gather(*(probe(r) for r in rows))
    rows.sort(key=lambda r: (not r["online"], r["hostname"].lower()))
    return {"agents": rows, "package": driverpkg.info()}


@router.get("/agents/{client_id}")
async def agent_status(client_id: str, user: dict = Depends(get_current_user)):
    _allowed(user, client_id)
    return await _ask(client_id, "vd2-status", {}, 20)


class Install(BaseModel):
    force: bool = False


async def _as_job(user: dict, client_id: str, verb: str, work, background: bool):
    from app import bgjobs, db
    c = (await db.call(db.get_client, client_id)) or {}
    await db.call(db.add_audit_entry, user.get("username", "?"), f"vdisplay.{verb}", target=client_id)
    title = f"Virtual display {'install' if verb == 'install' else 'remove'}: {c.get('hostname') or client_id}"
    return await bgjobs.run("vdisplay", client_id, title=title, user=user, work=work,
                            background=background, perm=RIGHT, client_id=client_id)


@router.post("/agents/{client_id}/install")
async def install(client_id: str, body: Install | None = None, background: bool = False,
                  user: dict = Depends(get_current_user)):
    _allowed(user, client_id)
    force = bool(body and body.force)

    async def work(job):
        job.update(detail="driver package on the server")
        try:
            pkg = await asyncio.to_thread(driverpkg.for_agent)
        except Exception as e:      # noqa: BLE001
            raise HTTPException(409, f"Driver package not available: {e}") from None
        job.update(detail="the agent installs")
        return await _ask(client_id, "vd2-install", {**pkg, "force": force}, 900)

    return await _as_job(user, client_id, "install", work, background)


@router.post("/agents/{client_id}/remove")
async def remove(client_id: str, background: bool = False, user: dict = Depends(get_current_user)):
    _allowed(user, client_id)

    async def work(job):
        job.update(detail="the agent removes")
        return await _ask(client_id, "vd2-remove", {}, 300)

    return await _as_job(user, client_id, "remove", work, background)
