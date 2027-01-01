"""
routers/scripts_routes.py
---------------------------
Management of saved scripts (Scripts app). A script has a name, a command (may
be multi-line, e.g. "apt update && apt upgrade -y") and a target OS
(windows/linux/any).

Endpoints:
  GET    /api/scripts        -> all scripts
  POST   /api/scripts        -> create a new script
  PUT    /api/scripts/{id}   -> edit a script
  DELETE /api/scripts/{id}   -> delete a script
  GET    /api/scripts/backend       -> the BYTERA server as a target (administrator)
  POST   /api/scripts/backend/run   -> run a command on the BYTERA server (administrator)
"""

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from app import bgjobs, db, localexec
from app.auth import get_current_user, require_perm

router = APIRouter(prefix="/api/scripts", tags=["scripts"])


class ScriptBody(BaseModel):
    name: str
    command: str
    os: str = "any"   # "windows" | "linux" | "any"
    folder: str = ""  # folder in the Scripts app ("" = no folder)


@router.get("")
def list_scripts(user: dict = Depends(get_current_user)):
    require_perm(user, "use_scripts")
    return db.list_scripts()


@router.post("")
def create_script(body: ScriptBody, user: dict = Depends(get_current_user)):
    require_perm(user, "create_scripts")
    script = db.create_script(body.name, body.command, body.os, body.folder)
    db.add_audit_entry(user["username"], "script.created", target=script["id"], details=body.name)
    return script


class BackendRunBody(BaseModel):
    command: str = Field(min_length=1, max_length=200_000)
    secrets: dict = Field(default_factory=dict)


@router.get("/backend")
def backend_target(user: dict = Depends(get_current_user)):
    localexec.require_backend_target(user)
    return localexec.info()


@router.post("/backend/run")
async def run_on_backend(body: BackendRunBody, background: bool = False, user: dict = Depends(get_current_user)):
    """Runs a script on the server itself - as a backend job, visible to administrators only."""
    localexec.require_backend_target(user)
    from app import scriptvars
    try:
        cmd = scriptvars.prepare(body.command, localexec.as_client(), body.secrets)
    except ValueError as e:
        raise HTTPException(400, str(e))
    # The log keeps the template, never the inserted secrets.
    db.add_audit_entry(user["username"], "backend.exec", target=localexec.TARGET, details=body.command[:4000])
    first = (body.command.strip().splitlines() or [""])[0][:60]

    async def work(job):
        job.update(phase="exec", detail="running on the BYTERA server")
        job.log(f"$ {body.command[:2000]}")
        try:
            r = await localexec.run(cmd)
        except (RuntimeError, OSError) as e:
            raise HTTPException(424, str(e))
        for label, text in (("", r["stdout"]), ("[stderr] ", r["stderr"])):
            if text:
                job.log(label + text[-20000:])
        job.update(detail=f"exit code {r['code']}" if r["code"] else "done")
        return r

    return await bgjobs.run("backend.exec", None, title=f"Command on the BYTERA server: {first}", user=user,
                            work=work, background=background, private=True, on_cancel=bgjobs.hard_cancel,
                            meta={"command": body.command[:500]})


@router.put("/{script_id}")
def update_script(script_id: str, body: ScriptBody, user: dict = Depends(get_current_user)):
    require_perm(user, "create_scripts")
    script = db.update_script(script_id, body.name, body.command, body.os, body.folder)
    db.add_audit_entry(user["username"], "script.updated", target=script_id, details=body.name)
    return script


@router.delete("/{script_id}")
def delete_script(script_id: str, user: dict = Depends(get_current_user)):
    require_perm(user, "create_scripts")
    db.delete_script(script_id)
    db.add_audit_entry(user["username"], "script.deleted", target=script_id)
    return {"ok": True}
