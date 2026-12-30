# hs_routes.py (module "headless-screen", version 2)
#   GET  /api/headless-screen/package              state of the driver package on the server
#   POST /api/headless-screen/package/refetch      load the package again
#   GET  /api/headless-screen/driver.zip           the package - for the AGENT (agent token / ticket)
#   GET  /api/headless-screen/device/{client_id}   state of the virtual display on an agent
#   POST /api/headless-screen/device/{client_id}/install   {force}  (background job)
#   POST /api/headless-screen/device/{client_id}/remove             (background job)
# Right: manage_headless_screen (+ access to the client). Agent requests run
# request/response (vd2-status / vd2-install / vd2-remove -> fs-op-result).
from __future__ import annotations

import asyncio

from fastapi import APIRouter, Depends, Header, HTTPException
from fastapi.responses import FileResponse
from pydantic import BaseModel

from app.auth import can_access_client, get_current_user, require_perm

from . import package

router = APIRouter(prefix="/api/headless-screen", tags=["headless-screen"])
PERM = "manage_headless_screen"


def _check(user: dict, client_id: str | None = None) -> None:
    require_perm(user, PERM)
    if client_id and not can_access_client(user, client_id):
        raise HTTPException(403, "No access to this client")


async def _agent(client_id: str, event: str, data: dict, timeout: float) -> dict:
    from app.sockets import request_fs_op
    try:
        res = await request_fs_op(client_id, event, data, timeout)
    except asyncio.TimeoutError:
        raise HTTPException(504, "The agent did not answer - most likely its version is too old for the "
                                 "virtual display (version 2). Update the agent first (client panel → "
                                 "Update agent).") from None
    except RuntimeError as e:
        raise HTTPException(409, str(e)) from None
    out = res.get("result")
    if out is None:
        # Agent without version 2 of the virtual display (old agent)
        raise HTTPException(409, "The agent of this device is outdated - update the agent first "
                                 "(client panel → Update agent).")
    return out


@router.get("/package")
def package_status(user: dict = Depends(get_current_user)):
    _check(user)
    return package.status()


@router.post("/package/refetch")
async def package_refetch(user: dict = Depends(get_current_user)):
    _check(user)
    return await asyncio.to_thread(package.refetch)


@router.get("/driver.zip")
def driver_zip(x_agent_token: str | None = Header(default=None),
               authorization: str | None = Header(default=None), dl: str | None = None):
    from app import dltickets
    if not dltickets.agent_download_ok(x_agent_token, dl, "/api/headless-screen/driver.zip") and not authorization:
        raise HTTPException(403, "Agent token missing or wrong")
    if not package.ZIP.is_file():
        raise HTTPException(404, "No driver package on the server")
    return FileResponse(str(package.ZIP), media_type="application/zip", filename="bytera-vdisplay.zip",
                        headers={"Cache-Control": "no-store"})


@router.get("/device/{client_id}")
async def device_status(client_id: str, user: dict = Depends(get_current_user)):
    _check(user, client_id)
    return await _agent(client_id, "vd2-status", {}, 25)


class InstallBody(BaseModel):
    force: bool = False


async def _job(user: dict, client_id: str, action: str, work, background: bool):
    from app import bgjobs, db
    client = (await db.call(db.get_client, client_id)) or {}
    name = client.get("hostname") or client_id
    title = f"{'Install' if action == 'install' else 'Remove'} virtual display: {name}"
    await db.call(db.add_audit_entry, user.get("username", "?"), f"headless.vdisplay_{action}", target=client_id)
    return await bgjobs.run("headless.vdisplay", client_id, title=title, user=user, work=work,
                            background=background, perm=PERM, client_id=client_id)


@router.post("/device/{client_id}/install")
async def device_install(client_id: str, body: InstallBody | None = None, background: bool = False,
                         user: dict = Depends(get_current_user)):
    _check(user, client_id)
    force = bool(body and body.force)

    async def work(job):
        job.update(detail="preparing the driver package on the server")
        try:
            pkg = await asyncio.to_thread(package.for_agent)
        except Exception as e:      # noqa: BLE001
            raise HTTPException(409, f"Driver package not available: {e}") from None
        job.update(detail="agent installs the driver")
        return await _agent(client_id, "vd2-install", {**pkg, "force": force}, 900)

    return await _job(user, client_id, "install", work, background)


@router.post("/device/{client_id}/remove")
async def device_remove(client_id: str, background: bool = False, user: dict = Depends(get_current_user)):
    _check(user, client_id)

    async def work(job):
        job.update(detail="agent removes the driver")
        return await _agent(client_id, "vd2-remove", {}, 300)

    return await _job(user, client_id, "remove", work, background)
