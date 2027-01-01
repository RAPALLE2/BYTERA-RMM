"""Automations (scheduled commands) - REST. Part of the 'automation' feature."""
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from app import db, localexec
from app.auth import get_current_user, is_super_admin, require_perm

from . import output_rules

router = APIRouter(prefix="/api/admin", tags=["automation"])


def _check_backend(user: dict, targets) -> None:
    """Automations that run on the server itself: only an administrator creates or changes them."""
    if localexec.split_targets(targets)[0]:
        localexec.require_backend_target(user)


class AutomationBody(BaseModel):
    name: str
    command: str
    client_ids: list[str] = []
    interval_seconds: int


@router.get("/automations")
def list_automations(user: dict = Depends(get_current_user)):
    require_perm(user, "automation")
    autos = db.list_automations()
    for a in autos:
        a["client_ids"] = [c for c in (a["client_ids"] or "").split(",") if c]
    return autos


@router.post("/automations")
def create_automation(body: AutomationBody, user: dict = Depends(get_current_user)):
    require_perm(user, "automation")
    _check_backend(user, body.client_ids)
    a = db.create_automation(body.name, body.command, body.client_ids, body.interval_seconds)
    db.add_audit_entry(user["username"], "automation.created", target=a["id"], details=body.name)
    return a


@router.post("/automations/{auto_id}/toggle")
def toggle_automation(auto_id: str, user: dict = Depends(get_current_user)):
    require_perm(user, "automation")
    auto = db.get_automation(auto_id)
    if not auto:
        raise HTTPException(404, "Automation not found")
    _check_backend(user, auto["client_ids"])
    db.set_automation_enabled(auto_id, not auto["enabled"])
    return {"ok": True, "enabled": not auto["enabled"]}


@router.delete("/automations/{auto_id}")
def delete_automation(auto_id: str, user: dict = Depends(get_current_user)):
    require_perm(user, "automation")
    db.delete_automation(auto_id)
    output_rules.drop_rules(auto_id)
    db.add_audit_entry(user["username"], "automation.deleted", target=auto_id)
    return {"ok": True}


@router.get("/automations/{auto_id}/runs")
def get_automation_runs(auto_id: str, user: dict = Depends(get_current_user)):
    """Returns the latest runs of an automation with the result per client."""
    require_perm(user, "automation")
    runs = db.list_automation_runs(auto_id)
    if not is_super_admin(user):                  # what the server printed is for administrators only
        for r in runs:
            r["results"] = [x for x in r["results"] if x["client_id"] != localexec.TARGET]
    return {"runs": [r for r in runs if r["results"]]}


class OutputRulesBody(BaseModel):
    rules: list[dict] = []


@router.get("/automations/{auto_id}/output-rules")
def get_output_rules(auto_id: str, user: dict = Depends(get_current_user)):
    require_perm(user, "automation")
    if not db.get_automation(auto_id):
        raise HTTPException(404, "Automation not found")
    else:
        return {"rules": output_rules.get_rules(auto_id), "max": output_rules.MAX_RULES}


@router.put("/automations/{auto_id}/output-rules")
def set_output_rules(auto_id: str, body: OutputRulesBody, user: dict = Depends(get_current_user)):
    """Replaces the output rules (self-repair / alert) of an automation."""
    require_perm(user, "automation")
    auto = db.get_automation(auto_id)
    if not auto:
        raise HTTPException(404, "Automation not found")
    else:
        pass
    _check_backend(user, auto["client_ids"])      # a repair command runs on the target, too
    try:
        rules = output_rules.set_rules(auto_id, body.rules)
    except ValueError as e:
        raise HTTPException(400, str(e))
    db.add_audit_entry(user["username"], "automation.output_rules", target=auto_id,
                       details=f"{auto['name']}: " + ("; ".join(f"{r['name']} ({r['mode']} -> {r['action']})" for r in rules) or "no rules"))
    return {"rules": rules, "max": output_rules.MAX_RULES}
