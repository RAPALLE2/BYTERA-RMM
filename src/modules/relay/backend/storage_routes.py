"""
routers/storage_routes.py
-------------------------
Two things:

1. A lean REST API for the server-owned relay folders
   (storage / deployment) - so the explorer in the dashboard can show them,
   upload and download without the detour via WebDAV.

2. (The public deployment page /deployment and its settings
   now belong to the module "deployment" - src/modules/deployment/backend.)
"""

import mimetypes
import urllib.parse as _up

from fastapi import APIRouter, Depends, HTTPException, Request, UploadFile, File
from pydantic import BaseModel
from starlette.responses import HTMLResponse, PlainTextResponse, Response

from app import db
from rmm_mod_relay import relay_storage as rs
from app.auth import get_current_user, require_perm

router = APIRouter(tags=["storage"])

def deployment_public() -> bool:
    """Is the public deployment page enabled? (module "deployment")"""
    try:
        from app import modules
        dep = modules.use("deployment", "deploy_store") if modules.is_enabled("deployment") else None
        return bool(dep and dep.is_public())
    except Exception:
        return False


# ==================================================================
# REST-API (Dashboard-Login)
# ==================================================================

def _section(name: str) -> str:
    sec = rs.section_of(name)
    if not sec:
        raise HTTPException(404, "Unknown folder")
    return sec


@router.get("/api/storage/sections")
def storage_sections(user: dict = Depends(get_current_user)):
    """Which folders exist and may I write in them?"""
    if not rs.may_read(user):
        raise HTTPException(403, "Missing right: use_relay")
    return {
        # Only list folders this user may read too -
        # "Source" needs 'see_source'.
        "sections": [
            {"name": name, "writable": rs.may_write(user, name),
             "public": name == "Deployment" and deployment_public()}
            for name in rs.display_names() if rs.may_read(user, name)
        ],
        "deployment_public": deployment_public(),
    }


@router.get("/api/storage/list")
def storage_list(section: str, path: str = "",
                       user: dict = Depends(get_current_user)):
    sec = _section(section)
    if not rs.may_read(user, sec):
        raise HTTPException(403, "Missing right: use_relay")
    try:
        return {"section": sec, "path": path, "entries": rs.listdir(sec, path, user=user),
                "writable": rs.may_write(user, sec)}
    except FileNotFoundError:
        raise HTTPException(404, "Folder not found")
    except PermissionError as e:
        raise HTTPException(403, str(e))


@router.get("/api/storage/download")
def storage_download(section: str, path: str,
                           user: dict = Depends(get_current_user)):
    sec = _section(section)
    if not rs.may_read(user, sec):
        raise HTTPException(403, "Missing right: use_relay")
    try:
        data = rs.read(sec, path, user=user)
    except FileNotFoundError:
        raise HTTPException(404, "File not found")
    except PermissionError as e:
        raise HTTPException(403, str(e))
    name = path.replace("\\", "/").rsplit("/", 1)[-1] or "download"
    ctype = mimetypes.guess_type(name)[0] or "application/octet-stream"
    return Response(content=data, media_type=ctype, headers={
        "Content-Disposition": f'attachment; filename="{_up.quote(name)}"'})


@router.post("/api/storage/upload")
async def storage_upload(section: str, path: str = "",
                         file: UploadFile = File(...),
                         user: dict = Depends(get_current_user)):
    sec = _section(section)
    if not rs.may_write(user, sec):
        raise HTTPException(403, f"Writing into '{sec}' not allowed")
    target = (path.rstrip("/") + "/" + (file.filename or "file")).lstrip("/")
    try:
        rs.write(sec, target, await file.read(), user=user)
    except PermissionError as e:
        raise HTTPException(403, str(e))
    db.add_audit_entry(user["username"], "relay.storage.upload",
                       target=sec, details=target)
    return {"ok": True, "path": target}


class PathBody(BaseModel):
    section: str
    path: str = ""
    dst: str | None = None


@router.post("/api/storage/mkdir")
def storage_mkdir(body: PathBody, user: dict = Depends(get_current_user)):
    sec = _section(body.section)
    if not rs.may_write(user, sec):
        raise HTTPException(403, f"Writing into '{sec}' not allowed")
    try:
        rs.mkdir(sec, body.path, user=user)
    except PermissionError as e:
        raise HTTPException(403, str(e))
    return {"ok": True}


@router.post("/api/storage/delete")
def storage_delete(body: PathBody, user: dict = Depends(get_current_user)):
    sec = _section(body.section)
    if not rs.may_write(user, sec):
        raise HTTPException(403, f"Writing into '{sec}' not allowed")
    try:
        rs.delete(sec, body.path, user=user)
    except FileNotFoundError:
        raise HTTPException(404, "Not found")
    except PermissionError as e:
        raise HTTPException(403, str(e))
    db.add_audit_entry(user["username"], "relay.storage.delete",
                       target=sec, details=body.path)
    return {"ok": True}


@router.post("/api/storage/move")
def storage_move(body: PathBody, user: dict = Depends(get_current_user)):
    sec = _section(body.section)
    if not rs.may_write(user, sec):
        raise HTTPException(403, f"Writing into '{sec}' not allowed")
    if not body.dst:
        raise HTTPException(400, "Target missing")
    try:
        rs.move(sec, body.path, body.dst, user=user)
    except FileNotFoundError:
        raise HTTPException(404, "Not found")
    except PermissionError as e:
        raise HTTPException(403, str(e))
    return {"ok": True}
