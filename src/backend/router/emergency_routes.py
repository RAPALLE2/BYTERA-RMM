"""
emergency_routes.py - emergency stop ("Notaus"), see app/emergency.py
"""
from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import FileResponse
from pydantic import BaseModel

from app import db, emergency
from app.auth import get_current_user, is_super_admin, verify_password, create_access_token, decode_access_token

router = APIRouter(prefix="/api/emergency", tags=["emergency"])


class EmergencyBody(BaseModel):
    password: str
    reason: str = ""


def _check_admin_password(user: dict, password: str) -> None:
    if not is_super_admin(user):
        raise HTTPException(403, "Administrators only")
    if user.get("auth_realm"):
        from app.auth import authenticate_realm
        ok = False
        try:
            ok = bool(authenticate_realm(user["username"], password, user["auth_realm"]))
        except Exception:
            ok = False
    else:
        ok = verify_password(password or "", user.get("password_hash") or "")
    if not ok:
        db.add_audit_entry(user["username"], "emergency.password_wrong")
        raise HTTPException(403, "Password is wrong")


@router.get("/status")
def status(user: dict = Depends(get_current_user)):
    st = emergency.state()
    out = {"active": bool(st), "admin": is_super_admin(user)}
    if st and is_super_admin(user):
        out.update(st)
        out["packages"] = emergency.packages()
    return out


@router.post("/stop")
async def stop(body: EmergencyBody, user: dict = Depends(get_current_user)):
    _check_admin_password(user, body.password)
    if emergency.active():
        raise HTTPException(409, "Emergency stop is already active")
    summary = await emergency.trigger(user, body.reason)
    # This admin continues with a fresh session (all others are out).
    fresh = create_access_token(db.get_user_by_id(user["id"]) or user)
    return {"ok": True, **summary, "token": fresh}


@router.post("/release")
def release(body: EmergencyBody, user: dict = Depends(get_current_user)):
    _check_admin_password(user, body.password)
    if not emergency.active():
        return {"ok": True}
    emergency.release(user)
    return {"ok": True}


@router.get("/package/{name}")
def download_package(name: str, request: Request, token: str | None = None):
    """Download of the prepared migration package (contains SECRETS)."""
    raw = token or (request.headers.get("authorization") or "").removeprefix("Bearer ").strip()
    if not raw:
        raise HTTPException(401, "Not signed in")
    payload = decode_access_token(raw)
    user = db.get_user_by_id(payload.get("sub"))
    if not user or not is_super_admin(user):
        raise HTTPException(403, "Administrators only")
    p = emergency.package_path(name)
    if not p:
        raise HTTPException(404, "Package not found")
    db.add_audit_entry(user["username"], "emergency.package_download", details=p.name)
    return FileResponse(p, filename=p.name, media_type="application/zip")
