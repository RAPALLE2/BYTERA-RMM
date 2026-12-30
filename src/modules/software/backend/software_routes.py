"""
software_routes.py (module "software") - manage and roll out packages.

Files live under storage/software/<package>/<file> (not public) and are delivered to the
agents over their authenticated backend channel. Rollout to multiple clients runs as a
background job: online = install immediately, offline = an entry in the offline queue
(runs at the next online check-in, see app/sockets.py).
"""

from __future__ import annotations

import re
import shutil
import time
import uuid

import hmac

from fastapi import APIRouter, Depends, File, Header, HTTPException, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel

from app import bgjobs, db
from app.auth import get_current_user, require_perm
from app.config import AGENT_TOKEN

from rmm_mod_software import rollout
from rmm_mod_software.rollout import FILES_DIR, load_packages, save_packages

router = APIRouter(prefix="/api/software", tags=["software"])

NAME_RE = re.compile(r"[^A-Za-z0-9._ äöüÄÖÜß()+-]")


def _perm(user):
    require_perm(user, "use_terminal")   # rolling out = running commands


@router.get("/packages")
def list_packages(user: dict = Depends(get_current_user)):
    _perm(user)
    data = load_packages()["packages"]
    out = [{"id": pid, **p} for pid, p in data.items()]
    out.sort(key=lambda p: (p.get("name") or "").lower())
    return out


class PackageBody(BaseModel):
    name: str
    commands: dict = {}       # {"win": "...", "linux": "...", "all": "..."}
    note: str = ""


@router.post("/packages")
def create_package(body: PackageBody, user: dict = Depends(get_current_user)):
    _perm(user)
    name = (body.name or "").strip()
    if not name:
        raise HTTPException(400, "Name missing")
    data = load_packages()
    pid = uuid.uuid4().hex[:10]
    data["packages"][pid] = {"name": name[:120], "files": [],
                             "commands": {k: str(v)[:1000] for k, v in (body.commands or {}).items()
                                          if k in ("win", "linux", "all")},
                             "note": (body.note or "")[:500],
                             "created_by": user.get("username"),
                             "created_at": int(time.time() * 1000)}
    save_packages(data)
    db.add_audit_entry(user.get("username"), "software.package.create", None, name)
    return {"id": pid, **data["packages"][pid]}


@router.put("/packages/{pid}")
def update_package(pid: str, body: PackageBody, user: dict = Depends(get_current_user)):
    _perm(user)
    data = load_packages()
    pkg = data["packages"].get(pid)
    if not pkg:
        raise HTTPException(404, "Package not found")
    pkg["name"] = (body.name or pkg["name"]).strip()[:120]
    pkg["commands"] = {k: str(v)[:1000] for k, v in (body.commands or {}).items()
                       if k in ("win", "linux", "all")}
    pkg["note"] = (body.note or "")[:500]
    save_packages(data)
    return {"id": pid, **pkg}


@router.delete("/packages/{pid}")
def delete_package(pid: str, user: dict = Depends(get_current_user)):
    _perm(user)
    data = load_packages()
    if data["packages"].pop(pid, None) is not None:
        save_packages(data)
        shutil.rmtree(FILES_DIR / pid, ignore_errors=True)
        db.add_audit_entry(user.get("username"), "software.package.delete", None, pid)
    return {"ok": True}


@router.post("/packages/{pid}/files")
async def upload_file(pid: str, file: UploadFile = File(...),
                      user: dict = Depends(get_current_user)):
    _perm(user)
    data = load_packages()
    pkg = data["packages"].get(pid)
    if not pkg:
        raise HTTPException(404, "Package not found")
    name = NAME_RE.sub("_", (file.filename or "file").rsplit("/", 1)[-1])[:120]
    if not name:
        raise HTTPException(400, "Invalid file name")
    target_dir = FILES_DIR / pid
    target_dir.mkdir(parents=True, exist_ok=True)
    size = 0
    with open(target_dir / name, "wb") as fh:
        while True:
            chunk = await file.read(1024 * 1024)
            if not chunk:
                break
            size += len(chunk)
            if size > 4 * 1024 * 1024 * 1024:
                fh.close()
                (target_dir / name).unlink(missing_ok=True)
                raise HTTPException(413, "File too large (max. 4 GB)")
            fh.write(chunk)
    pkg["files"] = [f for f in pkg.get("files", []) if f["name"] != name]
    pkg["files"].append({"name": name, "size": size})
    save_packages(data)
    return {"ok": True, "name": name, "size": size}


@router.delete("/packages/{pid}/files/{name}")
def delete_file(pid: str, name: str, user: dict = Depends(get_current_user)):
    _perm(user)
    data = load_packages()
    pkg = data["packages"].get(pid)
    if not pkg:
        raise HTTPException(404, "Package not found")
    safe = NAME_RE.sub("_", name)[:120]
    (FILES_DIR / pid / safe).unlink(missing_ok=True)
    pkg["files"] = [f for f in pkg.get("files", []) if f["name"] != safe]
    save_packages(data)
    return {"ok": True}


class DeployBody(BaseModel):
    package_id: str
    clients: list[str]
    queue_offline: bool = True     # Put offline clients into the queue


@router.post("/deploy")
async def deploy(body: DeployBody, background: bool = False,
                 user: dict = Depends(get_current_user)):
    _perm(user)
    pkg = load_packages()["packages"].get(body.package_id or "")
    if not pkg:
        raise HTTPException(404, "Package not found")
    clients = list(dict.fromkeys(body.clients or []))
    if not clients:
        raise HTTPException(400, "No clients selected")

    async def work(job):
        from app.sockets import state
        results = []
        for cid in clients:
            client = await db.call(db.get_client, cid)
            label = (client or {}).get("short_name") or (client or {}).get("hostname") or cid
            if client is None:
                results.append({"client": label, "status": "failed", "info": "unknown"})
                job.log(f"{label}: client unknown")
                continue
            if state.is_online(cid):
                job.log(f"{label}: installing {pkg['name']} …")
                job.detail = f"{label}: {pkg['name']}"
                res = await rollout.install(cid, body.package_id)
                if res.get("ok"):
                    results.append({"client": label, "status": "done", "info": ""})
                    job.log(f"{label}: done")
                else:
                    results.append({"client": label, "status": "failed",
                                    "info": str(res.get("error") or "")})
                    job.log(f"{label}: {res.get('error')} "
                            f"{str(res.get('output') or '')[:300]}")
            elif body.queue_offline:
                await db.call(db.queue_add, cid, "software",
                              f"Install software: {pkg['name']}",
                              {"package_id": body.package_id}, user.get("username"))
                results.append({"client": label, "status": "queued", "info": ""})
                job.log(f"{label}: offline - queued "
                        "(installs at the next online check-in)")
            else:
                results.append({"client": label, "status": "skipped", "info": "offline"})
                job.log(f"{label}: offline - skipped")
        db.add_audit_entry(user.get("username"), "software.deploy", None,
                           f"{pkg['name']} -> {len(clients)} clients")
        return {"results": results}

    return await bgjobs.run("software", f"deploy-{body.package_id}",
                            title=f"Rollout: {pkg['name']} ({len(clients)} clients)",
                            user=user, work=work, background=background)


@router.get("/agent-file/{pid}/{name}")
def agent_file(pid: str, name: str, x_agent_token: str | None = Header(default=None), dl: str | None = None):
    """Installation file for the AGENT (not public, only with an agent token or the
    download ticket the backend put into the path, see app/dltickets.py)."""
    from app import dltickets
    if not dltickets.agent_download_ok(x_agent_token, dl, f"/api/software/agent-file/{pid}/"):
        raise HTTPException(403, "Agent token missing or wrong")
    safe = NAME_RE.sub("_", name)[:120]
    p = (FILES_DIR / pid / safe).resolve()
    if not str(p).startswith(str(FILES_DIR.resolve())) or not p.is_file():
        raise HTTPException(404, "File not found")
    return FileResponse(p, media_type="application/octet-stream")
