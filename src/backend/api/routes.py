# api/routes.py - REST API of the RMM (/api/v1)
# -------------------------------------------
# NOT started by the core but mounted by the module "api" (src/modules/api/backend).
# If the module is off, /api/v1 does not exist.
#
# Flow for callers:
#   1. GET  /api/v1/status                       operating mode + what to do (without login)
#   2. POST /api/v1/auth/login                   {username, password, realm?, code?, label?}
#        secure -> {token: "<long code>", expires_at}  ... then with EVERY request
#                   "Authorization: Bearer <code>" (or "X-API-Token: <code>")
#        user   -> session (cookie rmm_api_session or header "X-API-Session: <session>")
#        open   -> no login needed (runs as the API user from the settings)
#   3. actual calls, e.g.  GET /api/v1/clients,  DELETE /api/v1/clients/<id>
#      or every dashboard function through the bridge:  /api/v1/call/<path>  (= /api/<path>)
#   4. POST /api/v1/auth/logout
#
# Permissions: "use_api" + per call the same permission as in the dashboard (admins: everything).
# Catalog of all endpoints: GET /api/v1/routes

from __future__ import annotations

import json
import time
from typing import Callable

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse, Response
from fastapi.routing import APIRoute

from app import db
from app.auth import get_current_user, require_perm

from . import bridge, keys, security, store, webhooks

API_VERSION = "1.0"


# ================================================================== log per call
class LoggedRoute(APIRoute):
    """Logs EVERY /api/v1 call (rejected ones too) in api_log."""

    def get_route_handler(self) -> Callable:
        original = super().get_route_handler()

        async def handler(request: Request) -> Response:
            t0 = time.perf_counter()
            status, detail = 500, ""
            try:
                resp = await original(request)
                status = resp.status_code
                return resp
            except HTTPException as e:
                status, detail = e.status_code, str(e.detail)[:300]
                raise
            except Exception as e:          # noqa: BLE001
                detail = f"{type(e).__name__}: {e}"[:300]
                raise
            finally:
                user = getattr(request.state, "api_user", None) or {}
                store.log_call(mode=getattr(request.state, "api_mode", store.setting("mode") or ""),
                               username=user.get("username") or getattr(request.state, "api_login_name", ""),
                               method=request.method, path=request.url.path + (f"?{request.url.query}" if request.url.query else ""),
                               status=status, ms=int((time.perf_counter() - t0) * 1000), ip=security.client_ip(request),
                               token_id=getattr(request.state, "api_token_id", ""), detail=detail)
        return handler


router = APIRouter(prefix="/api/v1", tags=["REST-API v1"], route_class=LoggedRoute)


def api_user(request: Request) -> dict:
    """Dependency for all protected endpoints."""
    return security.resolve(request)


# ================================================================== Status & login
@router.get("/status")
def status(request: Request):
    mode = store.setting("mode") or "secure"
    request.state.api_mode = mode
    how = {"open": "No sign-in required - calls run as the configured API user.",
           "user": "POST /api/v1/auth/login, then send the cookie rmm_api_session or the header X-API-Session.",
           "secure": "POST /api/v1/auth/login, then send 'Authorization: Bearer <token>' with every request."}
    return {"api": "BYTERA RMM REST-API", "version": API_VERSION, "mode": mode, "how_to": how.get(mode),
            "token_lifetime": store.setting("token_lifetime") if mode == "secure" else None,
            "catalog": "/api/v1/routes"}


@router.post("/auth/login")
async def login(request: Request):
    """Log in. Checks password, locks, 2FA and SSO like the dashboard login."""
    mode = store.setting("mode") or "secure"
    request.state.api_mode = mode
    ip = security.client_ip(request)
    if not store.ip_allowed(ip):
        raise HTTPException(403, f"Access from {ip} is not allowed")
    try:
        body = json.loads((await request.body()) or b"{}")
    except ValueError:
        raise HTTPException(400, "JSON expected: {username, password}")
    request.state.api_login_name = str(body.get("username") or "")[:80]
    if mode == "open":
        return {"mode": "open", "detail": "In the \"without user\" mode no sign-in is required."}
    candidate = db.get_user_by_username(str(body.get("username") or "").strip())
    key_info: dict = {}
    if keys.is_api_account(candidate) or body.get("api_key"):
        # API account: login with API key (no password, no first login)
        user, krow = keys.verify_with_row(str(body.get("username") or ""),
                                          str(body.get("api_key") or body.get("password") or ""), ip)
        if keys.may_rotate(user) and keys.rotation_due(krow):
            new_key, old_until = keys.rotate_on_login(user)
            key_info = {"api_key_rotated": True, "new_api_key": new_key, "old_api_key_valid_until": old_until,
                        "key_notice": "The API key was rotated. Please save the new key (new_api_key) - "
                                      "the previous one is only valid until old_api_key_valid_until."}
            db.add_audit_entry(user["username"], "api.key_auto_rotated", details=f"old key until {old_until}")
        elif krow.get("valid_until"):
            key_info = {"api_key_replaced": True, "old_api_key_valid_until": krow["valid_until"],
                        "key_notice": "This API key was already replaced and expires soon - please use the new key."}
    else:
        inner = {k: body.get(k) for k in ("username", "password", "realm", "code") if body.get(k) is not None}
        inner.setdefault("realm", "local")
        # Call the REAL dashboard login (locks, 2FA, AD/LDAP included) - without user.
        resp = await bridge.forward(request, None, "POST", "/api/auth/login", body=json.dumps(inner).encode(),
                                    content_type="application/json")
        data = json.loads(resp.body or b"{}")
        if resp.status_code != 200:
            raise HTTPException(resp.status_code, data.get("detail") or "Login failed")
        user = db.get_user_by_id((data.get("user") or {}).get("id", ""))
        if not user:
            raise HTTPException(401, "Login failed")
    request.state.api_user = user
    if not security.may_use_api(user):
        raise HTTPException(403, "Missing right: use_api (use REST API)")
    info = {"mode": mode, "user": {"id": user["id"], "username": user["username"], "role": user.get("role")}}
    if mode == "user":
        s = security.open_session(user, ip)
        request.state.api_token_id = s["token_id"]
        out = JSONResponse({**info, **key_info, "session": s["session"], "idle_minutes": s["idle_minutes"],
                            "how_to": "Send the header 'X-API-Session: <session>' or the cookie rmm_api_session."})
        out.set_cookie(security.SESSION_COOKIE, s["session"], httponly=True, samesite="strict",
                       secure=request.url.scheme == "https", max_age=s["idle_minutes"] * 60)
        return out
    t = security.issue_secure_token(user, ip, str(body.get("label") or "")[:80])
    request.state.api_token_id = t["token_id"]
    return {**info, **key_info, "token": t["token"], "token_type": "Bearer", "expires_at": t["expires_at"],
            "lifetime": t["lifetime"], "how_to": "Send 'Authorization: Bearer <token>' with every request."}


@router.post("/auth/logout")
def logout(request: Request, user: dict = Depends(api_user)):
    tid = getattr(request.state, "api_token_id", "")
    if tid:
        store.revoke(tid)
    out = JSONResponse({"ok": True, "revoked": bool(tid)})
    out.delete_cookie(security.SESSION_COOKIE)
    return out


@router.get("/auth/me")
async def me(request: Request, user: dict = Depends(api_user)):
    resp = await bridge.forward(request, user, "GET", "/api/auth/effective")
    perms = json.loads(resp.body or b"{}") if resp.status_code == 200 else {}
    tok = store.get_token(getattr(request.state, "api_token_id", "")) or {}
    return {"user": {"id": user["id"], "username": user["username"], "display_name": user.get("display_name"),
                     "role": user.get("role")},
            "mode": request.state.api_mode, "token_expires_at": tok.get("expires"), "permissions": perms}


# ================================================================== catalog
SHORTCUTS: list[tuple[str, tuple[str, ...], str, str]] = [
    # (v1 path, methods, dashboard path, description)
    ("/users", ("GET", "POST"), "/api/users", "List / create users"),
    ("/users/{user_id}", ("DELETE",), "/api/users/{user_id}", "Delete user"),
    ("/users/{user_id}/groups", ("GET", "PUT"), "/api/admin/users/{user_id}/groups", "Groups of a user"),
    ("/groups", ("GET", "POST"), "/api/admin/groups", "List / create groups"),
    ("/groups/{group_id}", ("PUT", "DELETE"), "/api/admin/groups/{group_id}", "Change / delete group"),
    ("/permissions", ("GET",), "/api/admin/permission-catalog", "Permission catalogue"),
    ("/permissions/{subject_type}/{subject_id}", ("GET", "PUT"), "/api/admin/grants/{subject_type}/{subject_id}",
     "Read / set the permissions (grants) of a user/group"),
    ("/clients", ("GET",), "/api/clients", "List clients (agents)"),
    ("/clients/{client_id}", ("GET", "PUT", "DELETE"), "/api/clients/{client_id}", "Read / change / delete client"),
    ("/clients/{client_id}/exec", ("POST",), "/api/clients/{client_id}/exec", "Run command on the client"),
    ("/clients/{client_id}/processes", ("GET",), "/api/clients/{client_id}/processes", "Processes"),
    ("/clients/{client_id}/processes/kill", ("POST",), "/api/clients/{client_id}/processes/kill", "End process"),
    ("/clients/{client_id}/files", ("GET",), "/api/clients/{client_id}/fs", "List files (?path=)"),
    ("/clients/{client_id}/metrics", ("GET",), "/api/clients/{client_id}/metrics/history", "Metrics"),
    ("/clients/{client_id}/notes", ("GET", "POST"), "/api/clients/{client_id}/notes", "Notes"),
    ("/clients/bulk-exec", ("POST",), "/api/clients/bulk-exec", "Command on several clients"),
    ("/agents/{client_id}/update", ("POST",), "/api/clients/{client_id}/update-agent", "Update agent"),
    ("/agents/{client_id}/uninstall", ("POST",), "/api/clients/{client_id}/uninstall-agent", "Uninstall agent"),
    ("/agents/update-all", ("POST",), "/api/clients/update-all-agents", "Update all agents"),
    ("/hierarchy", ("GET",), "/api/hierarchy", "Tenants / locations / folders"),
    ("/modules", ("GET",), "/api/modules", "Module"),
    ("/modules/{module_id}/enable", ("POST",), "/api/modules/{module_id}/enable", "Enable module"),
    ("/modules/{module_id}/disable", ("POST",), "/api/modules/{module_id}/disable", "Disable module"),
    ("/modules/{module_id}/settings", ("GET", "PUT"), "/api/modules/{module_id}/settings", "Module settings"),
    ("/modules/{module_id}/features", ("PUT",), "/api/modules/{module_id}/features", "Switch sub-features"),
    ("/apps", ("GET",), "/api/modules/frontend", "Apps of the active modules"),
    ("/settings", ("GET", "PUT"), "/api/admin/settings", "General settings"),
    ("/nodes", ("GET",), "/api/nodes", "Nodes"),
    ("/nodes/modules", ("GET",), "/api/nodes/modules", "Node-Module"),
    ("/nodes/{client_id}", ("GET",), "/api/nodes/{client_id}", "Node of a client"),
    ("/nodes/{client_id}/enable", ("POST",), "/api/nodes/{client_id}/enable", "Install node"),
    ("/nodes/{client_id}/disable", ("POST",), "/api/nodes/{client_id}/disable", "Remove node"),
    ("/nodes/{client_id}/update", ("POST",), "/api/nodes/{client_id}/update", "Update node"),
    ("/nodes/{client_id}/modules/{module_id}", ("POST", "DELETE"), "/api/nodes/{client_id}/modules/{module_id}",
     "Deploy / remove node module"),
    ("/audit", ("GET",), "/api/audit", "Audit log"),
    ("/system/update", ("GET",), "/api/admin/update/info", "Server-Update: Stand"),
    ("/system/update", ("POST",), "/api/admin/update/run", "Run server update"),
    ("/system/restart", ("POST",), "/api/admin/restart", "Restart backend"),
]


@router.get("/routes")
def routes(request: Request, user: dict = Depends(api_user)):
    """All endpoints: shortcuts + every dashboard route through /api/v1/call/..."""
    return {"shortcuts": [{"methods": list(m), "path": "/api/v1" + p, "dashboard": d, "summary": s}
                          for p, m, d, s in SHORTCUTS],
            "bridge": bridge.internal_routes(request.scope.get("app")),
            "note": "Every route under 'bridge' can be reached as /api/v1/call/<rest> (e.g. /api/clients -> /api/v1/call/clients)."}


def _make_shortcut(target: str):
    async def endpoint(request: Request, user: dict = Depends(api_user)):
        path = target.format(**{k: str(v) for k, v in request.path_params.items()})
        return await bridge.forward(request, user, request.method, path, request.url.query)
    return endpoint


# Register the shortcuts first (before the general bridge), merge identical paths.
_seen: dict[tuple[str, str], bool] = {}
for _p, _m, _d, _s in SHORTCUTS:
    for _meth in _m:
        if (_p, _meth) in _seen:
            continue
        _seen[(_p, _meth)] = True
        router.add_api_route(_p, _make_shortcut(_d), methods=[_meth], summary=_s, name=f"v1 {_meth} {_p}")


@router.post("/hook/{hook_id}")
async def call_webhook(hook_id: str, request: Request, secret: str = ""):
    """Incoming webhook: runs the stored action as the webhook's owner (see api/webhooks.py).
    Secret via header X-Webhook-Secret (or ?secret=). Independent of the operating mode."""
    ip = security.client_ip(request)
    request.state.api_mode = "webhook"
    request.state.api_login_name = f"webhook:{hook_id[:16]}"
    if not store.ip_allowed(ip):
        raise HTTPException(403, f"Access from {ip} is not allowed")
    else:
        pass
    hook = webhooks.get_hook(hook_id)
    given = request.headers.get("x-webhook-secret") or secret
    # same answer for "unknown" and "wrong secret": nothing to probe for
    if not hook or not webhooks.check_secret(hook, given):
        raise HTTPException(401, "Unknown webhook or wrong secret")
    elif not hook["enabled"]:
        raise HTTPException(423, "Webhook is disabled")
    elif not webhooks.rate_ok(hook_id):
        raise HTTPException(429, "Too many calls - at most 30 per minute")
    else:
        pass
    owner = db.get_user_by_id(hook["owner_id"])
    request.state.api_user = owner or {}
    if not owner or not security.may_use_api(owner):
        webhooks.record_call(hook_id, 403, ip)
        raise HTTPException(403, "The owner of the webhook may not use the API (any more)")
    else:
        pass
    raw = await request.body()
    payload = {}
    if raw:
        try:
            payload = json.loads(raw)
        except ValueError:
            if hook["pass_body"] or "{{" in (hook["body"] or "") + hook["path"]:
                webhooks.record_call(hook_id, 400, ip)
                raise HTTPException(400, "The body is no valid JSON")
            else:
                payload = {}
    else:
        pass
    path = webhooks.render_path(hook["path"], payload)
    if hook["pass_body"]:
        body = raw
    elif (hook["body"] or "").strip():
        body = webhooks.render_body(hook["body"], payload)
    else:
        body = b""
    resp = await bridge.forward(request, owner, hook["method"], path, "", body=body,
                                content_type="application/json" if body else None)
    webhooks.record_call(hook_id, resp.status_code, ip)
    return resp


@router.api_route("/call/{rest:path}", methods=["GET", "POST", "PUT", "PATCH", "DELETE"])
async def call(rest: str, request: Request, user: dict = Depends(api_user)):
    """General bridge: /api/v1/call/<rest>  ==  dashboard route /api/<rest>."""
    return await bridge.forward(request, user, request.method, "/api/" + rest.lstrip("/"), request.url.query)


# ================================================================== Administration (module settings)
admin_router = APIRouter(prefix="/api/apimod", tags=["REST API administration"])


def _manage(user: dict) -> None:
    require_perm(user, "manage_modules")


@admin_router.get("/overview")
def overview(request: Request, user: dict = Depends(get_current_user)):
    _manage(user)
    day = store.now() - 86400
    c = db._conn.execute("SELECT COUNT(*) AS n, SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END) AS e "
                         "FROM api_log WHERE ts >= ?", (day,)).fetchone()
    return {"mode": store.setting("mode") or "secure", "token_lifetime": store.setting("token_lifetime") or "8h",
            "active_tokens": len(store.list_tokens()), "calls_24h": c["n"] or 0, "errors_24h": c["e"] or 0,
            "base": str(request.base_url).rstrip("/") + "/api/v1", "shortcuts": len(SHORTCUTS),
            "bridge_routes": len(bridge.internal_routes(request.scope.get("app")))}


@admin_router.get("/settings")
def settings_view(user: dict = Depends(get_current_user)):
    """Form schema + current values (saved via PUT /api/modules/api/settings)."""
    _manage(user)
    from app import modules
    return {"schema": modules.get("api").settings_schema, "values": modules.get_settings("api")}


# --- API accounts (template "API user"): manage keys -------------------
def _manage_accounts(user: dict) -> None:
    from app.auth import user_has_permission
    if not (user_has_permission(user, "create_users") or user_has_permission(user, "manage_modules")):
        require_perm(user, "create_users")


@admin_router.get("/accounts")
def api_accounts(user: dict = Depends(get_current_user)):
    _manage_accounts(user)
    return {"accounts": keys.accounts()}


@admin_router.post("/accounts/rotate-all")
def rotate_all_keys(user: dict = Depends(get_current_user)):
    """Mark all API keys as due: every account gets a new one at the next login
    (the old one then stays valid for the grace period)."""
    _manage_accounts(user)
    n = keys.force_rotation_all()
    db.add_audit_entry(user["username"], "api.keys_rotate_all", details=f"{n} keys marked due")
    return {"ok": True, "due": n}


@admin_router.post("/accounts/{user_id}/rotate")
def rotate_key(user_id: str, user: dict = Depends(get_current_user)):
    """Create a new key - the old one and all logins of the account become invalid at once."""
    _manage_accounts(user)
    target = db.get_user_by_id(user_id)
    if not keys.is_api_account(target):
        raise HTTPException(404, "Not an API account")
    key = keys.generate(target)
    store.revoke_all(user_id)
    db.add_audit_entry(user["username"], "api.key_rotated", target=target["username"])
    return {"username": target["username"], "api_key": key}


@admin_router.post("/accounts/{user_id}/revoke")
def revoke_key(user_id: str, user: dict = Depends(get_current_user)):
    _manage_accounts(user)
    target = db.get_user_by_id(user_id)
    if not keys.is_api_account(target):
        raise HTTPException(404, "Not an API account")
    n = keys.revoke_user(user_id)
    store.revoke_all(user_id)
    db.add_audit_entry(user["username"], "api.key_revoked", target=target["username"])
    return {"ok": True, "revoked": n}


@admin_router.get("/tokens")
def tokens(all: int = 0, user: dict = Depends(get_current_user)):
    _manage(user)
    return {"tokens": store.list_tokens(include_old=bool(all))}


@admin_router.delete("/tokens/{token_id}")
def revoke_token(token_id: str, user: dict = Depends(get_current_user)):
    _manage(user)
    ok = store.revoke(token_id)
    db.add_audit_entry(user["username"], "api.token_revoked", details=token_id)
    return {"ok": ok}


@admin_router.post("/tokens/revoke-all")
def revoke_all(user: dict = Depends(get_current_user)):
    _manage(user)
    n = store.revoke_all()
    db.add_audit_entry(user["username"], "api.tokens_revoked_all", details=f"{n} logins")
    return {"ok": True, "revoked": n}


@admin_router.get("/log")
def log(limit: int = 200, before: int = 0, username: str = "", status: str = "", path: str = "",
        user: dict = Depends(get_current_user)):
    _manage(user)
    return {"entries": store.query_log(limit=limit, before=before or None, username=username, status=status, path=path)}


@admin_router.delete("/log")
def clear_log(user: dict = Depends(get_current_user)):
    _manage(user)
    db._conn.execute("DELETE FROM api_log")
    db._conn.commit()
    db.add_audit_entry(user["username"], "api.log_cleared")
    return {"ok": True}


# --- Webhooks (incoming control, see api/webhooks.py) -------------------
@admin_router.get("/webhooks")
def list_webhooks(request: Request, user: dict = Depends(get_current_user)):
    _manage(user)
    return {"webhooks": webhooks.list_hooks(), "owners": webhooks.owners(), "methods": list(webhooks.METHODS),
            "base": str(request.base_url).rstrip("/") + "/api/v1/hook/"}


@admin_router.post("/webhooks")
def create_webhook(body: dict, user: dict = Depends(get_current_user)):
    _manage(user)
    try:
        hook, secret = webhooks.create(body, user["username"])
    except ValueError as e:
        raise HTTPException(400, str(e))
    db.add_audit_entry(user["username"], "api.webhook_created", target=hook["id"],
                       details=f"{hook['name']}: {hook['method']} {hook['path']} as {hook['owner']}")
    return {"webhook": hook, "secret": secret}


@admin_router.put("/webhooks/{hook_id}")
def update_webhook(hook_id: str, body: dict, user: dict = Depends(get_current_user)):
    _manage(user)
    try:
        hook = webhooks.update(hook_id, body)
    except LookupError as e:
        raise HTTPException(404, str(e))
    except ValueError as e:
        raise HTTPException(400, str(e))
    db.add_audit_entry(user["username"], "api.webhook_changed", target=hook_id,
                       details=f"{hook['name']}: {hook['method']} {hook['path']} as {hook['owner']}, enabled={hook['enabled']}")
    return {"webhook": hook}


@admin_router.post("/webhooks/{hook_id}/rotate")
def rotate_webhook(hook_id: str, user: dict = Depends(get_current_user)):
    _manage(user)
    try:
        secret = webhooks.rotate(hook_id)
    except LookupError as e:
        raise HTTPException(404, str(e))
    db.add_audit_entry(user["username"], "api.webhook_secret_rotated", target=hook_id)
    return {"secret": secret}


@admin_router.delete("/webhooks/{hook_id}")
def delete_webhook(hook_id: str, user: dict = Depends(get_current_user)):
    _manage(user)
    if not webhooks.delete(hook_id):
        raise HTTPException(404, "Webhook not found")
    else:
        pass
    db.add_audit_entry(user["username"], "api.webhook_deleted", target=hook_id)
    return {"ok": True}
