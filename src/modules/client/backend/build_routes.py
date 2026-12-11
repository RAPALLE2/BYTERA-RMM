# build_routes.py (module "client") - rebuild the client packages on the server
# --------------------------------------------------------------------------
# At the push of a button as with the agent - but for ALL formats:
#   Windows .exe .msi .zip | Linux .deb .rpm .pkg.tar.xz .tar .tar.gz .tgz | Android .apk
#
# Docker mode: the build runs in the build image (buildenv.py), which is created when the
#              module is enabled -> all formats.
# Native:      the build runs directly with the backend Python -> whatever works with the local
#              tools (Linux: deb/tar/tgz/pkg, Windows: additionally exe/zip/msi).
# Output: backend/storage/dist/client/ (takes precedence over src/client/release, survives updates).
#
#   GET  /api/client/build          state: running?, log, result, formats, version, build environment
#   POST /api/client/build          {mode: "replace" | "new", version?: "1.2.1"}
#                                   replace = same version, existing packages are replaced
#                                   new     = new version number, older packages are removed
#   POST /api/client/build/stop     cancel the build
#   POST /api/client/build/prepare  prepare the build environment (again) {force?: true}
# Right: manage_settings.

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import threading
import time

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from app import bgjobs, db
from app.auth import get_current_user, require_perm
from app.paths import STORAGE_DIR, DIST_CLIENT_DIR

from . import buildenv

router = APIRouter(prefix="/api/client", tags=["client-build"])

SCRIPT = buildenv.SCRIPT
OUT_DIR = DIST_CLIENT_DIR
_lock = threading.Lock()
_job: dict = {"running": False, "log": [], "started": None, "finished": None, "result": None,
              "user": "", "version": "", "proc": None, "container": None, "where": ""}


# ------------------------------------------------------------------
# Mirrored into the core job service (app/bgjobs.py): build and preparation
# run in the backend anyway (thread); this way they also appear live in the
# task view - with log and cancel - for everyone entitled.
# ------------------------------------------------------------------
def _mirror_bg(kind: str, title: str, user: dict, running, log_list, result, on_cancel):
    import asyncio

    async def runner(job):
        last = None          # last line taken over (the source list gets shortened)
        while True:
            lines = log_list()
            start = 0
            if last is not None:
                idx = max((i for i, ln in enumerate(lines) if ln is last or ln == last), default=-1)
                start = idx + 1
            for ln in lines[start:]:
                job.log(ln)
            if lines:
                last = lines[-1]
                job.update(detail=str(lines[-1])[:200])
            if not running():
                break
            await asyncio.sleep(1.0)
        res = result()
        if isinstance(res, dict) and res.get("error"):
            raise RuntimeError(res["error"])
        if isinstance(res, dict) and res.get("ok") is False and not res.get("stopped"):
            raise RuntimeError("Build failed – details in the log")
        return res

    job, _ = bgjobs.start(kind, "client", title=title, user=user, runner=runner, perm="manage_settings",
                          on_cancel=lambda j: on_cancel())
    return job


def _script_json(*args) -> dict:
    try:
        r = subprocess.run([sys.executable, str(SCRIPT), *args], capture_output=True, text=True, timeout=60,
                           env=dict(os.environ, RMM_CLIENT_TOOLS=str(buildenv.TOOLS_DIR)))
        return json.loads(r.stdout.strip().splitlines()[-1])
    except Exception as e:      # noqa: BLE001
        return {"error": str(e)}


def _bump(v: str) -> str:
    m = re.fullmatch(r"(\d+)\.(\d+)\.(\d+)", v or "")
    return f"{m.group(1)}.{m.group(2)}.{int(m.group(3)) + 1}" if m else "1.0.1"


def _formats(env: dict, local: dict) -> dict:
    """What can be built? Docker + a finished build image = everything."""
    if env["mode"] == "docker":
        return {k: bool(env.get("ready")) for k in buildenv.ALL_FORMATS}
    return {k: bool(local.get(k)) for k in buildenv.ALL_FORMATS}


def _line(line: str) -> None:
    line = line.rstrip()
    if not line or line.lstrip().startswith("$ "):          # tool calls not into the log
        return
    _job["log"].append(line)
    del _job["log"][:-400]


def _finish(rc: int, user: str, version: str, started: float) -> None:
    built = [ln.split("-> ", 1)[1].split(" (")[0] for ln in _job["log"] if "-> " in ln and "(" in ln]
    failed = [ln.strip()[3:] for ln in _job["log"] if ln.strip().startswith("!!")]
    if rc < 0 or _job.get("stopped"):
        _job["result"] = {"ok": False, "stopped": True, "built": built, "failed": failed}
    else:
        _job["result"] = {"ok": rc == 0 and bool(built), "built": built, "failed": failed}
    res = _job["result"]
    db.add_audit_entry(user, "client.packages_built",
                       details=f"Version {version}: {len(res.get('built', []))} package(s)"
                               + (" (cancelled)" if res.get("stopped") else "")
                               + f", {_job['where']}, {int(time.time() - started)} s")


def _run_native(args: list[str], user: str, version: str) -> None:
    started = time.time()
    rc = 1
    try:
        env = dict(os.environ, PYTHONUNBUFFERED="1", WINEDEBUG="-all", RMM_CLIENT_TOOLS=str(buildenv.TOOLS_DIR),
                   PATH=os.environ.get("PATH", "") + (os.pathsep + "/usr/lib/wine" if os.name != "nt" else ""))
        kw = {"start_new_session": True} if os.name != "nt" else {"creationflags": 0x00000200}
        proc = subprocess.Popen([sys.executable, "-u", str(SCRIPT), "--out", str(OUT_DIR), *args],
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, env=env,
                                cwd=str(SCRIPT.parent), **kw)
        _job["proc"] = proc
        for line in proc.stdout:
            _line(line)
        rc = proc.wait()
    except Exception as e:      # noqa: BLE001
        _line(f"!! Error: {e}")
    finally:
        _job["proc"] = None
        _finish(rc, user, version, started)
        _job["running"] = False
        _job["finished"] = time.time()


def _run_docker(args: list[str], user: str, version: str) -> None:
    started = time.time()
    rc = 1
    try:
        rc = buildenv.run_in_container(args, OUT_DIR, _line, lambda cid: _job.update(container=cid))
    except Exception as e:      # noqa: BLE001
        _line(f"!! {e}")
        rc = -1 if _job.get("stopped") else 1
    finally:
        _job["container"] = None
        _finish(rc, user, version, started)
        _job["running"] = False
        _job["finished"] = time.time()


@router.get("/build")
def build_status(user: dict = Depends(get_current_user)):
    require_perm(user, "manage_settings")
    env = buildenv.status()
    info = _script_json("--tools") if not _job["running"] else {}
    return {"running": _job["running"], "log": _job["log"][-200:], "started": _job["started"],
            "finished": _job["finished"], "result": _job["result"], "by": _job["user"],
            "building_version": _job["version"], "where": _job["where"],
            "tools": _formats(env, info.get("tools") or {}) if info else None,
            "version": info.get("version"), "suggested": _bump(info.get("version", "")),
            "available": SCRIPT.exists(), "env": env}


class BuildBody(BaseModel):
    mode: str = "replace"          # replace | new
    version: str = ""


@router.post("/build")
def build_start(body: BuildBody, user: dict = Depends(get_current_user)):
    require_perm(user, "manage_settings")
    if not SCRIPT.exists():
        raise HTTPException(409, "The client source code (src/client) is missing on the server")
    if body.mode not in ("replace", "new"):
        raise HTTPException(400, "mode must be replace or new")
    env = buildenv.status()
    if env["preparing"]:
        raise HTTPException(409, "The build environment is being prepared right now – please wait until it is finished")
    if env["mode"] == "docker" and not env["ready"]:
        raise HTTPException(409, "The build environment is not prepared yet (“Prepare build environment”)")
    with _lock:
        if _job["running"]:
            raise HTTPException(409, "A build is already running")
        cur = _script_json("--tools").get("version", "")
        version = cur
        if body.mode == "new":
            version = (body.version or _bump(cur)).strip()
            if not re.fullmatch(r"\d+\.\d+\.\d+", version):
                raise HTTPException(400, "Specify the version in the format 1.2.3")
            # Set the version in the source code (applies to this and all following builds)
            res = _script_json("--set-version", version, "--tools")
            if res.get("version") != version:
                raise HTTPException(500, f"The version could not be set: {res.get('error', '')}")
        OUT_DIR.mkdir(parents=True, exist_ok=True)
        where = "Docker build image" if env["mode"] == "docker" else "native"
        _job.update({"running": True, "log": [f"Starting the build of version {version} ({where}) …"], "started": time.time(),
                     "finished": None, "result": None, "user": user["username"], "version": version,
                     "stopped": False, "where": where})
        target = _run_docker if env["mode"] == "docker" else _run_native
        threading.Thread(target=target, args=(["--available"], user["username"], version), daemon=True).start()
    job = _mirror_bg("client.build", f"Build client app (version {version}, {where})", user,
                     lambda: _job["running"], lambda: list(_job["log"]), lambda: _job["result"],
                     lambda: build_stop(user))
    return {"ok": True, "version": version, "where": where, "job_id": job.id}


@router.post("/build/stop")
def build_stop(user: dict = Depends(get_current_user)):
    require_perm(user, "manage_settings")
    if not _job["running"]:
        return {"ok": True, "running": False}
    _job["stopped"] = True
    _job["log"].append("Cancellation requested …")
    if _job.get("container"):
        buildenv.kill_container(_job["container"])
        return {"ok": True}
    proc = _job.get("proc")
    if proc is not None:
        try:
            if os.name == "nt":
                subprocess.run(["taskkill", "/F", "/T", "/PID", str(proc.pid)], capture_output=True)
            else:
                os.killpg(proc.pid, 15)          # the whole process group (including Wine/PyInstaller)
        except Exception:
            proc.terminate()
    return {"ok": True}


class PrepareBody(BaseModel):
    force: bool = False


@router.post("/build/prepare")
def build_prepare(body: PrepareBody, user: dict = Depends(get_current_user)):
    require_perm(user, "manage_settings")
    if _job["running"]:
        raise HTTPException(409, "Not possible during a build")
    env = buildenv.env_info()
    if env["mode"] == "native-linux":
        raise HTTPException(409, "Without Docker there is nothing to prepare – the build uses the local tools")
    started = buildenv.prepare_async(force=body.force)
    if started:
        db.add_audit_entry(user["username"], "client.buildenv_prepare", details=buildenv.IMAGE if env["mode"] == "docker" else "native")
        st = buildenv._state
        _mirror_bg("client.buildenv", "Prepare the build environment of the client app", user,
                   lambda: st["preparing"], lambda: list(st["log"]),
                   lambda: {"error": st["error"]} if st["error"] else {"ok": True},
                   lambda: st.update({"cancel": True}))
    return {"ok": True, "started": started}
