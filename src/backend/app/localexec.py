"""Runs a command on the RMM server itself - the target "backend" of scripts, bulk
commands and automations.

Whoever may do this owns the server (database, keys, all agents), therefore every
route that leads here requires a full administrator (require_backend_target).

  * the target token is TARGET ("@backend"). It is always taken out of a target list
    BEFORE tags and groups are resolved (split_targets) - a device that calls itself
    "@backend" can never pull a command onto the server.
  * the secrets of the backend are not passed on in the environment, so a harmless
    "env" does not write them into logs and results.
  * a timeout or cancel ends the command together with everything it has started.
In a container the command runs inside the container, not on the Docker host.
"""
import asyncio
import os
import platform
import re
import shutil
import signal
import socket
import subprocess
from pathlib import Path

TARGET = "@backend"
TIMEOUT = 600
MAX_OUT = 1_000_000            # per stream; the rest is read and dropped
IS_WINDOWS = os.name == "nt"
_SECRET = re.compile(r"TOKEN|SECRET|PASSW|PASSPHRASE|PRIVATE|CREDENTIAL|(^|_)(KEY|PW|PWD)($|_)|DATABASE_URL|_DSN$", re.I)


def split_targets(tokens) -> tuple[bool, list]:
    """(backend wanted?, remaining targets)"""
    if isinstance(tokens, str):
        tokens = tokens.split(",")
    toks = [str(t).strip() for t in tokens or []]
    return TARGET in toks, [t for t in toks if t and t != TARGET]


def require_backend_target(user: dict) -> None:
    from fastapi import HTTPException
    from app.auth import is_super_admin
    if not is_super_admin(user):
        raise HTTPException(403, "Only an administrator can run commands on the BYTERA server")


def as_client() -> dict:
    """Values for {{client.*}} when the server itself is the target."""
    try:
        ip = socket.gethostbyname(socket.gethostname())
    except OSError:
        ip = ""
    return {"id": TARGET, "hostname": socket.gethostname(), "ip": ip, "platform": platform.system(),
            "arch": platform.machine(), "release": platform.release()}


def info() -> dict:
    from app.runtime_env import is_docker
    return {"target": TARGET, "hostname": socket.gethostname(), "os": platform.system(),
            "docker": is_docker(), "shell": Path(_shell("")[0]).name}


def _shell(command: str) -> list[str]:
    if IS_WINDOWS:
        exe = shutil.which("powershell") or shutil.which("pwsh") or "powershell"
        # exit code of the last program, like the agent
        return [exe, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command",
                command + "\nif ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }"]
    return [shutil.which("bash") or "/bin/sh", "-c", command]


def _env() -> dict:
    env = {k: v for k, v in os.environ.items() if not _SECRET.search(k)}
    env.setdefault("PATH", os.defpath)
    if not IS_WINDOWS:
        env.setdefault("LANG", "C.UTF-8")
        env.setdefault("DEBIAN_FRONTEND", "noninteractive")
    return env


def _kill(proc) -> None:
    """The command and everything it has started."""
    try:
        if IS_WINDOWS:
            subprocess.run(["taskkill", "/T", "/F", "/PID", str(proc.pid)], capture_output=True, timeout=15)
        else:
            os.killpg(proc.pid, signal.SIGKILL)
    except (OSError, subprocess.SubprocessError):
        pass


async def _read(stream, buf: bytearray) -> None:
    while chunk := await stream.read(65536):
        if len(buf) < MAX_OUT:
            buf += chunk[:MAX_OUT - len(buf)]


def _text(b: bytearray) -> str:
    raw = bytes(b)
    try:
        s = raw.decode("utf-8")
    except UnicodeDecodeError:
        s = raw.decode("oem" if IS_WINDOWS else "utf-8", errors="replace")
    return s.replace("\r\n", "\n") + ("\n… (output shortened)" if len(raw) >= MAX_OUT else "")


async def run(command: str, timeout: float = TIMEOUT) -> dict:
    """{"stdout", "stderr", "code"} like an agent's answer; raises RuntimeError on a timeout."""
    kw = {"creationflags": subprocess.CREATE_NO_WINDOW} if IS_WINDOWS else {"start_new_session": True}
    proc = await asyncio.create_subprocess_exec(
        *_shell(command), stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE, env=_env(), cwd=str(Path.home()), **kw)
    out, err = bytearray(), bytearray()
    readers = [asyncio.create_task(_read(proc.stdout, out)), asyncio.create_task(_read(proc.stderr, err))]
    try:
        await asyncio.wait_for(proc.wait(), timeout)
        # A program left in the background keeps the pipe open - do not wait for it.
        await asyncio.wait(readers, timeout=2)
    except asyncio.TimeoutError:
        _kill(proc)
        tail = (_text(out) + _text(err)).strip()[-500:]
        raise RuntimeError(f"Stopped after {round(timeout)} s without finishing" + (f": {tail}" if tail else ""))
    except asyncio.CancelledError:
        _kill(proc)
        raise
    finally:
        for r in readers:
            r.cancel()
    return {"stdout": _text(out), "stderr": _text(err), "code": proc.returncode}
