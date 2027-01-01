"""
routers/patch_routes.py
-----------------------
Software patching as an API. Kept thin: all domain logic is in
patching.py, so the automation and manual operation use the same code.

Rights:
  'patching'        - see the inventory, scan, install
  'manage_patching' - additionally change the rules of the automation
                      (implies 'patching', see _PERM_IMPLIES in db.py)

Visibility: via auth.can_access_client or auth.visible_client_ids -
whoever may not see a client does not see its updates either.

Long runners (scan, installation) NEVER run on the open HTTP request: a
reverse proxy in front aborts long before (Cloudflare after about
100 s with error 524, nginx after 60 s). Both endpoints accept the job
and answer at once; the UI fetches the progress via
/job.
"""

import asyncio

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from app import db, sockets
from rmm_mod_patching import patching
from app.auth import (get_current_user, require_perm, can_access_client,
                      visible_client_ids)

router = APIRouter(prefix="/api/patches", tags=["patches"])


def _visible_client(user: dict, client_id: str) -> dict:
    """Get the client and check visibility."""
    client = db.get_client(client_id)
    if not client:
        raise HTTPException(404, "Client not found")
    if not can_access_client(user, client_id):
        raise HTTPException(403, "No access to this client")
    return client


# ------------------------------------------------------------------
# Inventory
# ------------------------------------------------------------------

@router.get("/overview")
def overview(user: dict = Depends(get_current_user)):
    """
    Fleet-wide overview: number per severity, per source and per client.
    Feeds the patch app and the dashboard widgets.
    """
    require_perm(user, "patching")
    data = patching.overview()
    visible = visible_client_ids(user, [c["id"] for c in data["clients"]])
    data["clients"] = [c for c in data["clients"] if c["id"] in visible]
    # Count again after the visibility filtering - otherwise the overview shows
    # numbers from clients the user may not see at all.
    data["affected_clients"] = sum(
        1 for c in data["clients"] if (c.get("patch_count") or 0) > 0)
    data["never_scanned"] = sum(
        1 for c in data["clients"] if not c.get("patch_last_scan"))
    data["unsupported_clients"] = sum(
        1 for c in data["clients"]
        if c.get("online") and c.get("patch_protocol", 0) < patching.REQUIRED_PROTOCOL)
    data["levels_meta"] = patching.LEVELS
    return data


@router.get("/client/{client_id}")
async def client_patches(client_id: str, status: str = "pending",
                         user: dict = Depends(get_current_user)):
    """All updates of a client, plus state, capabilities and rule."""
    require_perm(user, "patching")
    client = _visible_client(user, client_id)
    rule = patching.effective_rule(client_id)
    return {
        "client": {
            "id": client["id"],
            "hostname": client.get("hostname"),
            # NOTE: the table 'clients' has NO online column. The
            # status comes exclusively from the socket connection list.
            "online": sockets.state.is_online(client_id),
            "patch_policy": client.get("patch_policy") or "global",
            "patch_last_scan": client.get("patch_last_scan"),
            "patch_reboot": bool(client.get("patch_reboot")),
            "agent_version": client.get("agent_version"),
        },
        "patches": patching.list_patches(client_id=client_id, status=status),
        # Tells the UI BEFORE the click whether the job makes sense.
        "readiness": patching.readiness(client_id),
        "job": patching.job(client_id),
        # None means: the automation does not patch this client.
        "auto_rule": rule,
        "auto_preview": patching.selectable(client_id, rule) if rule else [],
    }


@router.get("/client/{client_id}/job")
def client_job(client_id: str, user: dict = Depends(get_current_user)):
    """Progress of the running (or last) job."""
    require_perm(user, "patching")
    _visible_client(user, client_id)
    return patching.job(client_id)


@router.get("/client/{client_id}/readiness")
def client_readiness(client_id: str, user: dict = Depends(get_current_user)):
    """Can this client patch - and if not, why not?"""
    require_perm(user, "patching")
    _visible_client(user, client_id)
    return patching.readiness(client_id)


@router.post("/client/{client_id}/selftest")
async def client_selftest(client_id: str, background: bool = False, user: dict = Depends(get_current_user)):
    """
    Short function test on the client (seconds, no full scan).

    Answers the question that otherwise cannot be answered remotely:
    is it the agent, the rights or the update sources?
    """
    require_perm(user, "patching")
    _visible_client(user, client_id)
    if not sockets.state.is_online(client_id):
        raise HTTPException(400, "Client is offline")
    from app import bgjobs

    async def work(job):
        job.update(phase="selftest", detail="Agent checks rights, sources and package management")
        try:
            result = await sockets.request_patch_selftest(client_id, timeout_seconds=90.0)
        except asyncio.TimeoutError:
            raise HTTPException(504, (
                "The agent did not answer the self-test. Either it does not know "
                "the command (old agent code), or its event loop is stuck."))
        except Exception as e:
            raise HTTPException(502, f"{e.__class__.__name__}: {e}")
        result["readiness"] = patching.readiness(client_id)
        return result
    host = (db.get_client(client_id) or {}).get("hostname") or client_id
    return await bgjobs.run("patch.selftest", client_id, title=f"Patch self-test: {host}", user=user,
                            work=work, background=background, perm="patching", client_id=client_id)


# ------------------------------------------------------------------
# Scan
# ------------------------------------------------------------------

def _queue_offline(client_id: str, user: dict, op: str, label: str, items=None) -> dict:
    """Client offline -> the job goes into the core offline queue and runs
    as soon as the agent is back (see patching.queue_run)."""
    row = db.queue_add(client_id, "mod:patching:patching", label,
                       {"op": op, "items": items or [], "actor": user.get("username", "")},
                       user.get("username"))
    db.add_audit_entry(user.get("username"), "queue.add", client_id, label)
    return {"started": False, "queued": True, "queue": row}


@router.post("/client/{client_id}/scan")
async def scan_client(client_id: str, queue: bool = False, user: dict = Depends(get_current_user)):
    """
    Triggers the scan and returns IMMEDIATELY. Progress via /job.
    ?queue=1: client offline -> into the offline queue instead of an error.
    """
    require_perm(user, "patching")
    _visible_client(user, client_id)

    ready = patching.readiness(client_id)
    if queue and ready["reason"] == "offline":
        return _queue_offline(client_id, user, "scan", "Search for updates")
    if ready["reason"] in ("offline", "no_protocol", "no_sources"):
        # Name it clearly instead of letting it run into a timeout.
        raise HTTPException(409, ready["message"])
    if patching.job_running(client_id):
        return {"started": False, "already_running": True,
                "job": patching.job(client_id)}

    # Order matters: FIRST set the state, THEN start the
    # task. The UI polls the state right after this answer
    # - if the task itself did that, the first poll would read
    # "not running" and the scan would seem to have no effect.
    patching.job_start(client_id, "scan", user.get("username", ""))
    host = (db.get_client(client_id) or {}).get("hostname") or ""
    bj = patching.start_bg("scan", client_id, user,
                           lambda: patching.run_scan(client_id, user.get("username", "")), host)
    return {"started": True, "job": patching.job(client_id), "hint": ready["message"], "bgjob": bj.public()}


# ------------------------------------------------------------------
# Installation
# ------------------------------------------------------------------

class ApplyBody(BaseModel):
    # List of {uid, source, name}. Empty = all open ones of the client.
    items: list[dict] = []


@router.post("/client/{client_id}/apply")
async def apply_patches(client_id: str, body: ApplyBody, queue: bool = False,
                        user: dict = Depends(get_current_user)):
    """
    Install named updates. Without a selection ALL open ones are
    installed - that is a deliberate action of the user, not
    automation. Runs in the background; progress via /job.
    """
    require_perm(user, "patching")
    client = _visible_client(user, client_id)

    ready = patching.readiness(client_id)
    if queue and ready["reason"] == "offline":
        n = len(body.items)
        return _queue_offline(client_id, user, "apply",
                              f"Install {n} update(s)" if n else "Install all pending updates", body.items)
    if not ready["ready"]:
        raise HTTPException(409, ready["message"])
    if patching.job_running(client_id):
        raise HTTPException(409, "A job is already running for this client.")

    items = body.items
    if not items:
        items = [{"uid": p["uid"], "source": p["source"], "name": p["name"]}
                 for p in patching.list_patches(client_id=client_id, status="pending")]
    if not items:
        raise HTTPException(400, "No open updates")

    patching.job_start(client_id, "apply", user.get("username", ""), total=len(items))
    bj = patching.start_bg("apply", client_id, user, lambda: patching.run_apply(
        client_id, items, user.get("username", ""),
        trigger="manual", hostname=client.get("hostname") or ""), client.get("hostname") or "")
    return {"started": True, "count": len(items), "job": patching.job(client_id), "bgjob": bj.public()}


# ------------------------------------------------------------------
# OS full upgrade (everything at once, no selection)
# ------------------------------------------------------------------

class FullUpgradeBody(BaseModel):
    reboot: bool = False      # restart automatically when the OS needs it
    winget: bool = False      # Windows: also update all applications via winget
    drivers: bool = False     # Windows: also install driver updates


@router.post("/client/{client_id}/fullupgrade")
async def full_upgrade(client_id: str, body: FullUpgradeBody, user: dict = Depends(get_current_user)):
    """
    Installs EVERYTHING the operating system offers: all Windows Updates or
    apt full-upgrade / dnf upgrade / zypper / pacman / apk. Runs detached on
    the client (no agent update needed); progress and log via /job.
    """
    require_perm(user, "patching")
    client = _visible_client(user, client_id)
    if not patching.capabilities(client_id).get("online"):
        raise HTTPException(409, "The client is not connected.")
    elif patching.job_running(client_id):
        raise HTTPException(409, "A job is already running for this client.")
    else:
        pass
    plat = str(client.get("platform") or "").lower()
    if plat in ("darwin", "android", "ios"):
        raise HTTPException(400, "Full upgrades are only available for Windows and Linux.")
    os_ = "windows" if plat.startswith("win") else "linux"
    host = client.get("hostname") or ""
    patching.job_start(client_id, "fullupgrade", user.get("username", ""))
    bj = patching.start_bg("fullupgrade", client_id, user, lambda: patching.run_full_upgrade(
        client_id, user.get("username", ""), os_, reboot=body.reboot, winget=body.winget,
        drivers=body.drivers, hostname=host), host)
    return {"started": True, "os": os_, "job": patching.job(client_id), "bgjob": bj.public()}


class ExcludeBody(BaseModel):
    excluded: bool = True


@router.post("/{patch_id}/exclude")
def exclude_patch(patch_id: str, body: ExcludeBody,
                        user: dict = Depends(get_current_user)):
    """
    Skip an update permanently. Excluded ones survive the next
    scan - otherwise the exclusion would be gone the next day.
    """
    require_perm(user, "patching")
    row = db._conn.execute("SELECT * FROM patches WHERE id = ?", (patch_id,)).fetchone()
    if not row:
        raise HTTPException(404, "Update not found")
    _visible_client(user, row["client_id"])
    db._conn.execute("UPDATE patches SET status = ?, updated_at = ? WHERE id = ?",
                     ("excluded" if body.excluded else "pending",
                      patching._now(), patch_id))
    db._conn.commit()
    patching.refresh_summary(row["client_id"])
    return {"ok": True}


# ------------------------------------------------------------------
# Rules of the automation
# ------------------------------------------------------------------

@router.get("/rules")
def get_rules(user: dict = Depends(get_current_user)):
    """Global rule plus all client exceptions."""
    require_perm(user, "patching")
    rows = [dict(r) for r in db._conn.execute(
        "SELECT r.*, c.hostname FROM patch_rules r"
        " LEFT JOIN clients c ON c.id = r.client_id"
        " WHERE r.scope = 'client'").fetchall()]
    return {
        "global": patching.get_rule(None),
        "global_enabled": db.get_setting("patch_auto_enabled", "0") == "1",
        "client_rules": [r for r in rows if can_access_client(user, r["client_id"])],
        "levels": [{"key": l, "label": patching.LEVEL_LABELS.get(l, l)}
                   for l in patching.LEVELS],
    }


class RuleBody(BaseModel):
    enabled: bool | None = None
    levels: str | None = None
    sources: str | None = None
    window_start: str | None = None
    window_end: str | None = None
    weekdays: str | None = None
    auto_reboot: bool | None = None
    exclusions: str | None = None
    scan_interval_hours: int | None = None


def _values(body: RuleBody) -> dict:
    return {k: v for k, v in body.model_dump().items() if v is not None}


class GlobalSwitchBody(BaseModel):
    enabled: bool


@router.put("/rules/global/switch")
def set_global_switch(body: GlobalSwitchBody,
                            user: dict = Depends(get_current_user)):
    """
    Main switch of the automation. Exactly like the agent auto-update: clients
    with patch_policy='global' follow it, 'on'/'off' per client wins.
    """
    require_perm(user, "manage_patching")
    db.set_setting("patch_auto_enabled", "1" if body.enabled else "0")
    db.add_audit_entry(user.get("username"), "patch.auto_switch",
                       details="switched on" if body.enabled else "switched off")
    return {"ok": True}


@router.put("/rules/global")
def save_global_rule(body: RuleBody, user: dict = Depends(get_current_user)):
    require_perm(user, "manage_patching")
    rule = patching.save_rule(None, _values(body))
    db.add_audit_entry(user.get("username"), "patch.rule_changed", details="global")
    return rule


@router.put("/rules/client/{client_id}")
def save_client_rule(client_id: str, body: RuleBody,
                           user: dict = Depends(get_current_user)):
    """Own rule for a client. Beats the global one."""
    require_perm(user, "manage_patching")
    client = _visible_client(user, client_id)
    rule = patching.save_rule(client_id, _values(body))
    db.add_audit_entry(user.get("username"), "patch.rule_changed",
                       target=client.get("hostname"), details="client rule")
    return rule


@router.delete("/rules/client/{client_id}")
def drop_client_rule(client_id: str, user: dict = Depends(get_current_user)):
    """Remove the exception - the client follows the global rule again afterwards."""
    require_perm(user, "manage_patching")
    client = _visible_client(user, client_id)
    patching.delete_rule(client_id)
    db.add_audit_entry(user.get("username"), "patch.rule_changed",
                       target=client.get("hostname"), details="client rule removed")
    return {"ok": True}


class PolicyBody(BaseModel):
    policy: str      # 'global' | 'on' | 'off'


@router.put("/policy/{client_id}")
def set_policy(client_id: str, body: PolicyBody,
                     user: dict = Depends(get_current_user)):
    """Set the auto-patch mode of a client (like the agent auto-update)."""
    require_perm(user, "manage_patching")
    if body.policy not in ("global", "on", "off"):
        raise HTTPException(400, "Invalid mode")
    client = _visible_client(user, client_id)
    db._conn.execute("UPDATE clients SET patch_policy = ? WHERE id = ?",
                     (body.policy, client_id))
    db._conn.commit()
    db.add_audit_entry(user.get("username"), "patch.policy_changed",
                       target=client.get("hostname"), details=body.policy)
    return {"ok": True, "policy": body.policy}


# ------------------------------------------------------------------
# History
# ------------------------------------------------------------------

@router.get("/runs")
def runs(client_id: str | None = None, limit: int = 50,
               user: dict = Depends(get_current_user)):
    require_perm(user, "patching")
    if client_id:
        _visible_client(user, client_id)
    rows = patching.list_runs(client_id, min(200, max(1, limit)))
    visible = visible_client_ids(user, [r["client_id"] for r in rows])
    return [r for r in rows if r["client_id"] in visible]


@router.post("/auto/run")
async def trigger_auto(user: dict = Depends(get_current_user)):
    """Run the automation right now instead of waiting for the interval."""
    require_perm(user, "manage_patching")
    result = await patching.run_auto_cycle()
    db.add_audit_entry(user.get("username"), "patch.auto_manual", details=str(result))
    return result
