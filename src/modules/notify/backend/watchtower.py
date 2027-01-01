# watchtower.py (module "notify")
# -------------------------------
# Watchtower: chosen agents watch the BACKEND. A dead backend cannot raise an
# alarm itself - so an agent does it: if the backend stays unreachable for
# <minutes> although the device has a connection, the agent sends the alarm
# directly to a stored webhook, and once more when it is back.
#
# The settings go to the chosen agents only (they contain the webhook address),
# on every connect and after every change. All others get cfg = None and forget
# what they had.
#
#   GET  /api/notify/watchtower         -> settings + status of the chosen devices
#   PUT  /api/notify/watchtower         -> save (administrator)
#   POST /api/notify/watchtower/test    -> test alarm from one chosen device

import asyncio
import json

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from app import db
from app.auth import get_current_user, require_admin

router = APIRouter(prefix="/api/notify/watchtower", tags=["notify"])
KEY = "watchtower_config"


def settings() -> dict:
    try:
        s = json.loads(db.get_setting(KEY) or "{}")
    except ValueError:
        s = {}
    return {"enabled": bool(s.get("enabled")), "client_ids": list(s.get("client_ids") or []),
            "webhook_id": str(s.get("webhook_id") or ""), "minutes": int(s.get("minutes") or 5)}


def cfg_for(client_id: str) -> dict | None:
    s = settings()
    if not s["enabled"] or client_id not in db.expand_targets(s["client_ids"]):
        return None
    hook = db.get_webhook(s["webhook_id"])
    if not hook or not hook.get("enabled", 1):
        return None
    try:
        headers = json.loads(hook.get("headers") or "{}")
    except ValueError:
        headers = {}
    return {"url": hook["url"], "type": hook["type"], "headers": headers if isinstance(headers, dict) else {},
            "template": hook.get("body_template") or "", "minutes": s["minutes"]}


async def push(client_id: str, sid: str) -> None:
    from app.sockets import sio
    cfg = await db.call(cfg_for, client_id)
    await sio.emit("watchtower-config", {"cfg": cfg}, to=sid, namespace="/agent")


async def push_all() -> None:
    from app.sockets import state
    for cid, sid in list(state.client_id_to_sid.items()):
        try:
            await push(cid, sid)
        except Exception as e:
            print(f"[watchtower] {cid}: {e}")


async def disable_all() -> None:
    """Module switched off -> no agent may go on sending alarms."""
    from app.sockets import state
    from app.sockets import sio
    for sid in list(state.client_id_to_sid.values()):
        await sio.emit("watchtower-config", {"cfg": None}, to=sid, namespace="/agent")


class WatchBody(BaseModel):
    enabled: bool = False
    client_ids: list[str] = Field(default_factory=list, max_length=500)
    webhook_id: str = ""
    minutes: int = Field(5, ge=1, le=1440)


@router.get("")
def get_watchtower(user: dict = Depends(get_current_user)):
    require_admin(user)
    from app.sockets import state
    s = settings()
    s["online"] = [c for c in db.expand_targets(s["client_ids"]) if c in state.client_id_to_sid]
    return s


@router.put("")
async def set_watchtower(body: WatchBody, user: dict = Depends(get_current_user)):
    require_admin(user)
    if body.enabled:
        if not body.client_ids:
            raise HTTPException(400, "Choose at least one device")
        if not db.get_webhook(body.webhook_id):
            raise HTTPException(400, "Choose a webhook")
    db.set_setting(KEY, json.dumps(body.model_dump()))
    db.add_audit_entry(user["username"], "notify.watchtower",
                       details=f"{'on' if body.enabled else 'off'}, {len(body.client_ids)} targets, {body.minutes} min")
    await push_all()
    return get_watchtower(user)


class WatchTestBody(BaseModel):
    client_id: str


@router.post("/test")
async def test_watchtower(body: WatchTestBody, user: dict = Depends(get_current_user)):
    require_admin(user)
    from app.sockets import state
    from app.sockets import _new_request_id, sio
    if not cfg_for(body.client_id):
        raise HTTPException(400, "This device is not a watchtower (save first)")
    sid = state.client_id_to_sid.get(body.client_id)
    if not sid:
        raise HTTPException(409, "The device is offline")
    rid = _new_request_id()
    fut = asyncio.get_running_loop().create_future()
    state.pending_requests[rid] = fut
    try:
        await push(body.client_id, sid)
        await sio.emit("watchtower-test", {"requestId": rid}, to=sid, namespace="/agent")
        res = await asyncio.wait_for(fut, 30)
    except asyncio.TimeoutError:
        raise HTTPException(504, "No answer - the agent on this device is probably outdated")
    finally:
        state.pending_requests.pop(rid, None)
    if not (res or {}).get("ok"):
        raise HTTPException(502, f"The device could not send the alarm: {(res or {}).get('error') or '?'}")
    return {"ok": True}
