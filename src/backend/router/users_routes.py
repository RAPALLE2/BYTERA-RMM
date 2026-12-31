"""
routers/users_routes.py
-------------------------
User management for the settings app in the dashboard. Only admins may do this.

Endpoints:
  GET    /api/users        -> list all users
  POST   /api/users        -> create a new user
                               (with a choice of "one-time password" vs.
                               "set a final password directly")
  PUT    /api/users/{id}   -> edit master data (name, email, tenant), role
  PUT    /api/users/{id}/disabled -> deactivate / activate an account
  DELETE /api/users/{id}   -> delete a user

  GET/PUT/DELETE /api/users/me/wallpaper -> own desktop background image
                               (every logged-in user, raw image body on PUT)
"""

import secrets
import string

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import FileResponse
from pydantic import BaseModel

from app import db
from app.auth import get_current_user, hash_password, require_admin, require_perm, is_super_admin, set_disabled

router = APIRouter(prefix="/api/users", tags=["users"])


# ------------------------------------------------------------------
# Own desktop background (wallpaper). One image per user under
# storage/wallpapers/<user id>.<ext>; blur/dim/on-off are UI prefs
# (frontend, synced like the other UI settings).
# ------------------------------------------------------------------
_WP_MAX = 12 * 1024 * 1024
_WP_TYPES = {"jpg": "image/jpeg", "png": "image/png", "webp": "image/webp", "gif": "image/gif"}


def _wp_dir():
    from app.paths import STORAGE_DIR
    d = STORAGE_DIR / "wallpapers"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _wp_find(user_id: str):
    for ext in _WP_TYPES:
        f = _wp_dir() / f"{user_id}.{ext}"
        if f.is_file():
            return f, ext
    return None, None


def _wp_sniff(data: bytes) -> str | None:
    if data[:3] == b"\xff\xd8\xff":
        return "jpg"
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "png"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return "gif"
    return None


@router.get("/me/wallpaper")
def get_wallpaper(user: dict = Depends(get_current_user)):
    f, ext = _wp_find(user["id"])
    if not f:
        raise HTTPException(404, "No wallpaper")
    return FileResponse(f, media_type=_WP_TYPES[ext], headers={"Cache-Control": "no-store"})


@router.put("/me/wallpaper")
async def set_wallpaper(request: Request, user: dict = Depends(get_current_user)):
    data = await request.body()
    if not data:
        raise HTTPException(400, "Empty image")
    if len(data) > _WP_MAX:
        raise HTTPException(413, "Image too large (max. 12 MB)")
    ext = _wp_sniff(data)
    if not ext:
        raise HTTPException(400, "Unsupported image - use JPG, PNG, WebP or GIF")
    old, _ = _wp_find(user["id"])
    if old:
        old.unlink(missing_ok=True)
    (_wp_dir() / f"{user['id']}.{ext}").write_bytes(data)
    return {"ok": True, "type": _WP_TYPES[ext], "size": len(data)}


@router.delete("/me/wallpaper")
def delete_wallpaper(user: dict = Depends(get_current_user)):
    f, _ = _wp_find(user["id"])
    if f:
        f.unlink(missing_ok=True)
    return {"ok": True}


class CreateUserBody(BaseModel):
    username: str
    display_name: str
    # "admin" (full access), "support" (support default group) or "viewer".
    # The role only controls which default groups are assigned automatically
    # (see db.auto_assign_groups) - the rights themselves hang on the groups or
    # the grants.
    role: str = "admin"
    email: str | None = None
    tenant_id: str | None = None   # tenant (Mandant) the account belongs to, None = none
    password: str | None = None    # if None -> automatically generated one-time password
    one_time_password: bool = True  # True = user MUST set their own password at first login


class UpdateUserBody(BaseModel):
    display_name: str
    email: str | None = None
    tenant_id: str | None = None
    role: str | None = None        # admin | support | viewer (only full administrators may change it)


class DisabledBody(BaseModel):
    disabled: bool


def _protect_admin(target: dict, actor: dict) -> None:
    """Accounts of administrators are only touched by administrators - otherwise the right
    "create users" would be enough to lock out or take over the administration."""
    if is_super_admin(actor):
        return
    active = {**target, "disabled": 0}
    if is_super_admin(active):
        raise HTTPException(403, "Only administrators can change an administrator account")


def _keep_one_admin(target: dict) -> None:
    """Somebody has to stay who can sign in and administer."""
    if not is_super_admin(target):
        return
    if not any(u["id"] != target["id"] and is_super_admin(u) and u.get("role") != "api" for u in db.list_users()):
        raise HTTPException(400, "This is the last active administrator - there must always be one")


def _check_email(email: str | None, own_id: str | None = None) -> str | None:
    """Validates + normalizes an email address (None/'' = no address)."""
    email = (email or "").strip()
    if not email:
        return None
    import re as _re
    if not _re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", email):
        raise HTTPException(400, "Invalid email address")
    existing = db.get_user_by_email(email)
    if existing and existing["id"] != own_id:
        raise HTTPException(400, "This email address is already in use")
    return email


def _check_tenant(tenant_id: str | None) -> str | None:
    tenant_id = (tenant_id or "").strip()
    if not tenant_id:
        return None
    if not db.tenant_exists(tenant_id):
        raise HTTPException(400, "Unknown tenant")
    return tenant_id


def _generate_one_time_password(length: int = 12) -> str:
    """Creates a random but easy-to-read one-time password."""
    alphabet = string.ascii_letters + string.digits
    return "".join(secrets.choice(alphabet) for _ in range(length))


@router.get("")
def get_users(user: dict = Depends(get_current_user)):
    require_perm(user, "see_permissions")
    users = db.list_users()
    tenant_names = {t["id"]: t["name"] for t in db.list_tenants()}
    out = []
    for u in users:
        row = {k: v for k, v in u.items() if k != "password_hash"}
        row["tenant_id"] = u.get("tenant_id") or None
        row["tenant_name"] = tenant_names.get(row["tenant_id"]) if row["tenant_id"] else None
        # EFFECTIVE admin status: role 'admin' OR the right 'super_admin'
        # (also inherited via a group). The frontend then shows the ADMIN tag -
        # super_admin is thus equivalent to the role.
        row["is_admin"] = is_super_admin(u)
        row["admin_via"] = ("role" if u.get("role") == "admin"
                            else ("permission" if row["is_admin"] else None))
        out.append(row)
    return out


@router.post("")
def create_user(body: CreateUserBody, user: dict = Depends(get_current_user)):
    require_perm(user, "create_users")

    if db.get_user_by_username(body.username):
        raise HTTPException(400, "Username already exists")

    body.email = _check_email(body.email)
    body.tenant_id = _check_tenant(body.tenant_id)

    # "api" = template "API user" (module "api" creates the matching group)
    if body.role not in ("admin", "support", "viewer", "api"):
        raise HTTPException(400, "Unknown role (allowed: admin, support, viewer)")
    if body.role == "admin" and not is_super_admin(user):
        raise HTTPException(403, "Only administrators can create administrators")

    # API account (template "API user", module "api"): NO password, NO first
    # login - instead a JWT-signed API key that is shown exactly once. A
    # password exists only internally (random, unknown); a password login is
    # blocked for API accounts anyway (auth.authenticate_local).
    if body.role == "api":
        from app import modules
        apikeys = modules.use("api", "apikeys") if modules.is_enabled("api") else None
        if apikeys is None:
            raise HTTPException(409, "API accounts need the \"REST API\" module")
        import secrets as _secrets
        new_user = db.create_user(username=body.username, password_hash=hash_password(_secrets.token_urlsafe(48)),
                                  display_name=body.display_name, role="api", must_change_pw=False,
                                  email=body.email, tenant_id=body.tenant_id)
        key = apikeys.generate(new_user)
        db.add_audit_entry(user["username"], "user.created", target=body.username, details="API account")
        return {"id": new_user["id"], "username": new_user["username"], "generated_password": None, "api_key": key}

    # Either use the password provided by the admin, or generate one
    plain_password = body.password or _generate_one_time_password()
    # Self-set passwords must meet the policy (ORP.4.A8). Automatically
    # generated one-time passwords are exempt: they are replaced immediately at
    # the first login anyway.
    if body.password:
        from app import security_policy
        problems = security_policy.check_password(body.password, body.username)
        if problems:
            raise HTTPException(
                400, "The password does not meet the policy: " + "; ".join(problems))

    new_user = db.create_user(
        username=body.username,
        password_hash=hash_password(plain_password),
        display_name=body.display_name,
        role=body.role,
        must_change_pw=body.one_time_password,
        email=body.email,
        tenant_id=body.tenant_id,
    )
    db.add_audit_entry(user["username"], "user.created", target=body.username)

    # We return the plaintext password EXACTLY ONCE (right after creation), so
    # the admin can tell it to the new user. It is not stored or shown again
    # anywhere else.
    return {
        "id": new_user["id"],
        "username": new_user["username"],
        "generated_password": plain_password if body.one_time_password or not body.password else None,
    }


@router.put("/{user_id}")
def edit_user(user_id: str, body: UpdateUserBody, user: dict = Depends(get_current_user)):
    """Edit an account's master data: display name, email, tenant."""
    require_perm(user, "create_users")
    target = db.get_user_by_id(user_id)
    if not target:
        raise HTTPException(404, "User not found")
    _protect_admin(target, user)
    name = (body.display_name or "").strip() or target["username"]
    email = _check_email(body.email, own_id=user_id)
    tenant_id = _check_tenant(body.tenant_id)
    role = (body.role or "").strip()
    if role and role != target["role"]:
        if not is_super_admin(user):
            raise HTTPException(403, "Only administrators can change the role")
        if role not in ("admin", "support", "viewer") or target["role"] == "api":
            raise HTTPException(400, "This role change is not possible")
        if user_id == user["id"]:
            raise HTTPException(400, "You cannot change your own role")
        if target["role"] == "admin":
            _keep_one_admin(target)
        db.set_user_role(user_id, role)
        db.add_audit_entry(user["username"], "user.role", target=target["username"],
                           details=f"{target['role']} -> {role}")
    db.update_user_master_data(user_id, name, email, tenant_id)
    db.add_audit_entry(user["username"], "user.updated", target=target["username"],
                       details=f"name={name}, email={email or '-'}, tenant={tenant_id or '-'}")
    return {"ok": True}


@router.put("/{user_id}/disabled")
async def disable_user(user_id: str, body: DisabledBody, user: dict = Depends(get_current_user)):
    """Deactivate/activate an account. Everything of it stays; it just cannot sign in anywhere
    any more (dashboard, client app, API, network drive) and running sessions end."""
    require_perm(user, "create_users")
    target = db.get_user_by_id(user_id)
    if not target:
        raise HTTPException(404, "User not found")
    _protect_admin(target, user)
    if body.disabled:
        if user_id == user["id"]:
            raise HTTPException(400, "You cannot deactivate yourself")
        _keep_one_admin(target)
    set_disabled(user_id, body.disabled)
    db.add_audit_entry(user["username"], "user.disabled" if body.disabled else "user.enabled", target=target["username"])
    if body.disabled:
        from app.sockets import kick_user
        await kick_user(target)
    return {"ok": True}


@router.delete("/{user_id}")
def remove_user(user_id: str, user: dict = Depends(get_current_user)):
    require_perm(user, "create_users")
    if user_id == user["id"]:
        raise HTTPException(400, "You cannot delete yourself")
    gone = db.get_user_by_id(user_id) or {}
    if gone:
        _protect_admin(gone, user)
        _keep_one_admin(gone)
    db.delete_user(user_id)
    try:
        wp, _ = _wp_find(user_id)          # own wallpaper goes with the account
        if wp:
            wp.unlink(missing_ok=True)
    except OSError:
        pass
    db.add_audit_entry(user["username"], "user.deleted", target=user_id)
    # Let modules clean up (e.g. "client": sign out devices)
    try:
        from app import modules
        modules.emit_nowait("user_deleted", user_id=user_id, username=gone.get("username", ""))
    except Exception:
        pass
    return {"ok": True}
