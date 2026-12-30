"""
quarantine.py - isolate a device in the network (Core)
======================================================

The agent blocks all network traffic except the RMM backend (and the relay on
the same server); remote access keeps working over the backend. Started by
hand (client panel, permission c_quarantine) or - if chosen - by a
notification rule with the channel "quarantine".

Lockout protection per quarantine:
  auto_release_min = None -> stays until it is released (dashboard / on site)
  auto_release_min = N    -> the agent releases itself when the backend was
                             unreachable for N minutes
The state is stored in clients.quarantine (JSON) and reported back by the agent
(register / automatic release, see sockets._sync_quarantine).
"""

from __future__ import annotations

import json
import time

from app import db

MESSAGE = "Dieses Gerät wurde durch BYTERA RMM isoliert."


def state(client: dict | None) -> dict | None:
    raw = (client or {}).get("quarantine")
    if not raw:
        return None
    try:
        q = json.loads(raw) if isinstance(raw, str) else dict(raw)
        return q if q.get("active") else None
    except Exception:
        return None


async def set_quarantine(client_id: str, enable: bool, by: str, auto_release_min: int | None = None,
                         allow: list[str] | None = None, reason: str = "") -> dict:
    from app.sockets import request_fs_op
    allow = [a.strip() for a in (allow or []) if a and a.strip()][:30]
    if auto_release_min is not None:
        auto_release_min = max(5, min(int(auto_release_min), 7 * 24 * 60))
    res = await request_fs_op(client_id, "quarantine", {
        "enable": enable, "allow": allow, "auto_release_min": auto_release_min,
        "message": MESSAGE, "by": by}, timeout_seconds=90)
    if enable:
        q = {"active": True, "since": int(time.time()), "by": by, "auto_release_min": auto_release_min,
             "allow": allow, "reason": reason[:300], "targets": res.get("targets") or []}
        await db.call(db.update_client, client_id, {"quarantine": json.dumps(q)})
        await db.call(db.add_audit_entry, by, "client.quarantined", target=client_id,
                      details=(reason or "") + (f" · auto release after {auto_release_min} min offline"
                                                if auto_release_min else " · stays until released"))
    else:
        await db.call(db.update_client, client_id, {"quarantine": None})
        await db.call(db.add_audit_entry, by, "client.quarantine_released", target=client_id, details=reason or "")
    try:
        from app.sockets import sio
        await sio.emit("clients:changed", namespace="/dashboard")
    except Exception:
        pass
    return res
