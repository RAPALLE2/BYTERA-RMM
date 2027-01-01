# shots.py (module "notify")
# --------------------------
# Screenshot of the affected device for an alert (rule option, off by default).
# The agent takes it, tells the person at the device about it and sends it over
# the normal agent connection. It goes along with the email / webhook / ticket;
# for the dashboard toast it is stored for a while:
#   storage/alertshots/<client_id>/<shot_id>.jpg   (max. 20 per device, 14 days)

import asyncio
import base64
import re
import shutil
import time
import uuid

from app.paths import STORAGE_DIR

DIR = STORAGE_DIR / "alertshots"
KEEP, MAX_AGE = 20, 14 * 86400
MAX_BYTES = 6_000_000
_recent: dict[str, tuple[float, asyncio.Task]] = {}   # several rules, one event -> one screenshot


async def _fetch(client_id: str, reason: str) -> bytes | None:
    from app.sockets import state
    from app.sockets import _new_request_id, sio
    sid = state.client_id_to_sid.get(client_id)
    if not sid:
        return None
    rid = _new_request_id()
    fut = asyncio.get_running_loop().create_future()
    state.pending_requests[rid] = fut
    try:
        await sio.emit("alert-shot", {"requestId": rid, "reason": reason[:160]}, to=sid, namespace="/agent")
        res = await asyncio.wait_for(fut, 45)
        raw = base64.b64decode((res or {}).get("shot") or "", validate=True)
        return raw if raw[:3] == b"\xff\xd8\xff" and len(raw) <= MAX_BYTES else None
    except Exception:            # old agent, no desktop, nobody signed in -> alert without a picture
        return None
    finally:
        state.pending_requests.pop(rid, None)


async def take(client_id: str | None, reason: str) -> bytes | None:
    if not client_id:
        return None
    ts, task = _recent.get(client_id, (0.0, None))
    if task is None or time.time() - ts > 30:
        task = asyncio.create_task(_fetch(client_id, reason))
        _recent[client_id] = (time.time(), task)
    try:
        return await asyncio.shield(task)
    finally:
        for k in [k for k, (t, _) in _recent.items() if time.time() - t > 120]:
            _recent.pop(k, None)


def store(client_id: str, data: bytes) -> str:
    d = DIR / client_id
    d.mkdir(parents=True, exist_ok=True)
    sid = uuid.uuid4().hex
    (d / f"{sid}.jpg").write_bytes(data)
    files = sorted(d.glob("*.jpg"), key=lambda p: p.stat().st_mtime, reverse=True)
    for n, p in enumerate(files):
        if n >= KEEP or time.time() - p.stat().st_mtime > MAX_AGE:
            p.unlink(missing_ok=True)
    return sid


def path_of(client_id: str, shot_id: str):
    if not re.fullmatch(r"[0-9a-f]{32}", shot_id) or not re.fullmatch(r"[\w.-]{1,128}", client_id) or ".." in client_id:
        return None
    p = DIR / client_id / f"{shot_id}.jpg"
    return p if p.is_file() and time.time() - p.stat().st_mtime <= MAX_AGE else None


def cleanup() -> None:
    """Devices without new alerts keep nothing older than MAX_AGE either."""
    for d in DIR.iterdir() if DIR.is_dir() else []:
        if not d.is_dir():
            continue
        for p in d.glob("*.jpg"):
            if time.time() - p.stat().st_mtime > MAX_AGE:
                p.unlink(missing_ok=True)
        if not any(d.iterdir()):
            shutil.rmtree(d, ignore_errors=True)
