"""
routers/admin_routes.py
------------------------
Collection router for the administration features:
  - groups & roles (permission system)
  - realms (directory connection / Active Directory configuration)
  - webhooks (notifications, Discord/custom)
  - automations (scheduled commands)

These endpoints are admin-protected.
"""

import json
import time
import urllib.request
from datetime import datetime, timezone

import os
from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel

from app import db
from app.auth import (get_current_user, require_admin, require_perm,
                      user_has_permission)

router = APIRouter(prefix="/api/admin", tags=["admin"])


# ==================================================================
# Groups & roles
# ==================================================================

class GroupBody(BaseModel):
    name: str
    permissions: list[str] = []


@router.get("/permissions")
def list_permissions(user: dict = Depends(get_current_user)):
    """List of all available permission keys (for the checkbox UI)."""
    return {"permissions": db.ALL_PERMISSIONS}


@router.get("/groups")
def list_groups(user: dict = Depends(get_current_user)):
    require_perm(user, "see_permissions")
    groups = db.list_groups()
    for g in groups:
        g["permissions"] = [p for p in (g["permissions"] or "").split(",") if p]
    return groups


@router.post("/groups")
def create_group(body: GroupBody, user: dict = Depends(get_current_user)):
    require_perm(user, "manage_permissions")
    g = db.create_group(body.name, body.permissions)
    db.add_audit_entry(user["username"], "group.created", target=g["id"], details=body.name)
    return g


@router.put("/groups/{group_id}")
def update_group(group_id: str, body: GroupBody, user: dict = Depends(get_current_user)):
    require_perm(user, "manage_permissions")
    g = db.update_group(group_id, body.name, body.permissions)
    db.add_audit_entry(user["username"], "group.updated", target=group_id, details=body.name)
    return g


@router.delete("/groups/{group_id}")
def delete_group(group_id: str, user: dict = Depends(get_current_user)):
    require_perm(user, "manage_permissions")
    db.delete_group(group_id)
    db.add_audit_entry(user["username"], "group.deleted", target=group_id)
    return {"ok": True}


class GroupUnmanagedBody(BaseModel):
    unmanaged: bool = True


@router.put("/groups/{group_id}/unmanaged")
def set_group_unmanaged(group_id: str, body: GroupUnmanagedBody,
                              user: dict = Depends(get_current_user)):
    """Mark an (AD) group as unmanaged - it lands in the collapsed folder and
    is no longer assigned to AD users automatically."""
    require_perm(user, "manage_permissions")
    g = db.set_group_unmanaged(group_id, body.unmanaged)
    db.add_audit_entry(user["username"], "group.updated", target=group_id,
                       details=f"unmanaged={'1' if body.unmanaged else '0'}")
    return g or {"ok": True}


class UserGroupsBody(BaseModel):
    group_ids: list[str] = []


@router.put("/users/{user_id}/groups")
def set_user_groups(user_id: str, body: UserGroupsBody, user: dict = Depends(get_current_user)):
    require_perm(user, "manage_permissions")
    db.set_user_groups(user_id, body.group_ids)
    return {"ok": True}


@router.get("/users/{user_id}/groups")
def get_user_groups(user_id: str, user: dict = Depends(get_current_user)):
    require_perm(user, "see_permissions")
    return {"group_ids": db.get_user_group_ids(user_id)}


# ==================================================================
# Fine-grained permissions (tri-state grants) for the permissions app
# ==================================================================
# Labels for the frontend display. The resolver knows the semantics.
PERM_LABELS = {
    # --- Global / universal ---
    "admin": "Full admin (full access)",
    "login": "Sign in",
    "see_dashboard": "See dashboard",
    "customize_dashboard": "Customize dashboard",
    "restore_session": "Restore recently opened items",
    "edit_profile_name": "Change profile name",
    "access_clients": "See/access clients",
    "see_replay": "See recordings",
    "delete_replay": "Delete recordings",
    "see_audit": "See audit log",
    "see_source": "View source",
    "edit_source": "Edit source",
    "delete_source": "Delete source (database/explorer)",
    "manage_branding": "Change branding",
    "manage_sso": "Change SSO",
    "see_settings": "View settings",
    "manage_settings": "Change default settings",
    "admin_settings": "Admin settings (IP/port, server update, DB, restart)",
    "screen_silent": "Remote screen without a request (silent mode)",
    "c_screen_silent": "Remote screen without a request",
    "c_screen_elevated": "Remote screen: admin windows and UAC prompts",
    "set_warranty": "Set warranty date",
    "ticket_read": "Read tickets",
    "ticket_create": "Create tickets",
    "ticket_edit": "Edit tickets",
    "ticket_comment": "Comment on tickets",
    "ticket_assign": "Assign tickets",
    "ticket_resolve": "Mark tickets as resolved",
    "ticket_delete": "Delete tickets",
    "see_permissions": "See permissions & groups",
    "manage_permissions": "Edit permissions & groups",
    "manage_modules": "Manage modules (enable, disable, settings)",
    "get_user_space": "Use your own space (incl. notebook, images in chat/tickets, music)",
    "use_public_space": "Use public spaces",
    "see_all_spaces": "See all spaces (read)",
    "edit_all_spaces": "Edit and manage all spaces",
    "manage_deployment": "Manage deployment server (page, files, relay area \"Deployment\")",
    "use_api": "Use the REST API (/api/v1) - plus the matching permission per call",
    "manage_websites": "Manage websites (create, delete, edit all - \"Webserver\" module)",
    "manage_docker": "Manage Docker (create stacks, all containers, images, volumes, networks - \"Docker\" module)",
    "manage_cloudflare": "Manage Cloudflare Tunnel (access, tunnels, routes, sharing - \"Cloudflare Tunnel\" module)",
    "manage_headless_screen": "Install/remove a virtual (headless) screen - \"Headless screen\" module",
    "manage_canary": "Manage IP tracker and canary tokens - \"Canary & IP tracker\" module",
    "manage_ad": "Manage Active Directory (users, groups, OUs, passwords) - \"Active Directory\" module",
    "use_bmc": "View and control iLO/iDRAC (power, console, sensors) – module \"iLO / iDRAC\"",
    "manage_bmc": "Create and edit iLO/iDRAC connections – module \"iLO / iDRAC\"",
    "use_passwords": "Use the password manager (own & shared vaults, end-to-end) - \"Passwords\" module",
    "use_geotrack": "View device locations (map, history) – module \"Location Tracker\"",
    "manage_geotrack": "Toggle location tracking per device, clear history – module \"Location Tracker\"",
    "manage_tenants": "Manage tenants (connect backends, sharing) - \"Tenants\" module",
    "use_tenants": "Open and switch tenants - \"Tenants\" module",
    "manage_dist": "Manage distribution (/dist: folders, files, shares)",
    "manage_temp_usb": "Manage the digital USB stick (temp-usb: areas, files, attach to devices)",
    "use_finance": "Use the finance tracker (own and group wallets) - \"Finance\" module",
    "manage_finance": "Manage ALL wallets incl. team wallets of every group - \"Finance\" module",
    "manage_toolbox": "Maintain the shared toolbox entries (hide/add for everybody) - \"Toolbox\" module",
    "use_browser": "Use the server browser (load websites via the server, VPN access)",
    "send_announcements": "Send announcements to users (e.g. maintenance notice as popup or banner)",
    "manage_toolbox": "Maintain the toolbox: shared links, hide built-in entries - \"Toolbox\" module",
    "use_console": "Use the RMM console (SSH, dashboard, client app) - plus the matching permission per command",
    "create_users": "Create users",
    "network_scan": "Network scan",
    "port_scan": "Port scan",
    "bulk_shell": "Bulk remote shell",
    "use_scripts": "Use scripts",
    "create_scripts": "Create scripts",
    "automation": "Automations",
    "manage_hierarchy": "Manage tenants/locations/folders",
    "play_games": "Play games",
    "use_media": "Audio player & media library",
    "share_media": "Provide media for everyone (uploads, links, lists)",
    "manage_favorites": "Edit the favorites list",
    "use_relay": "Use relay",
    "use_chat": "Use chat",
    "use_todos": "Use the todo list (private)",
    "manage_privacy": "Privacy: retention periods, access, erasure (GDPR)",
    "patching": "See and install updates",
    "manage_patching": "Define auto-patch rules",
    "see_inventory": "View inventory",
    "manage_inventory": "Manage inventory (devices, owners, stock)",
    "super_admin": "Super admin (all permissions)",
    "add_client": "Add clients (enrollment)",
    "see_org": "View org chart",
    "manage_org": "Edit org chart (reporting lines, workspace)",
    "use_calendar": "Use calendar",
    "manage_calendar": "Calendar: create events for everyone",
    "relay_unlimited": "Relay unlimited (no auto-close time)",
    "use_vpn": "Use VPN (issue tunnels)",
    "vpn_unlimited": "VPN unlimited (tunnels without expiry)",
    # --- Per client ---
    "manage_clients": "Edit",
    "manage_agent": "Update (agent update)",
    "c_delete": "Delete",
    "c_screen": "Remote screen (control)",
    "c_screen_view": "Remote screen (view only)",
    "c_terminal": "Terminal",
    "c_terminal_console": "Terminal (agent console only)",
    "c_guacamole": "Guacamole",
    "c_power": "Shut down/restart",
    "c_quarantine": "Quarantine: isolate the device in the network (only the RMM stays reachable) and release it",
    "c_registry": "Edit registry (Windows)",
    "c_win_update": "Control Windows automatic updates (Windows)",
    "c_explorer_view": "See file explorer",
    "c_explorer_edit": "Edit file explorer",
    "c_taskmanager_view": "See task manager",
    "c_taskmanager_kill": "Kill process",
    "c_logins_view": "See login history",
    "c_eventlog_view": "See event log",
    "c_services_view": "See services",
    "c_services_watch": "Watch services (alarm on stop)",
    "c_message": "Send messages to the device",
    "c_proc_watch": "Process watchdog (end processes running amok)",
    "c_temp_admin": "Temporary admin rights on the device (grant, revoke, approve requests)",
    "c_usage": "Software usage analysis (switch on, view, delete)",
    "c_relay": "Start relay",
    "c_relay_unlimited": "Relay unlimited",
    "c_vpn": "Issue VPN tunnel",
    "c_vpn_unlimited": "VPN tunnel without expiry",
    "c_portforward": "Set up port forwarding to this client",
    "manage_nodes": "Manage node (install, Docker, node modules)",
    "pve_access": "Proxmox: see dashboard",
    "pve_vms_all": "Proxmox: all VMs",
    "pve_lxc_all": "Proxmox: all LXC containers",
    "pve_power": "Proxmox: start/stop guests",
    "pve_console": "Proxmox: open console",
    "pve_snapshot": "Proxmox: snapshots",
    "pve_backup": "Proxmox: backups",
    "pve_config": "Proxmox: change configuration",
    "pve_storage": "Proxmox: storage",
    "pve_users": "Proxmox: users & permissions",
    "pve_nodes": "Proxmox: nodes & tasks",
    "pve_api": "Proxmox: arbitrary API calls (API explorer)",
    "pve_manage": "Proxmox: manage connection & guest shares",
    "c_notes_view": "See notes",
    "c_notes_edit": "Edit notes",
    "c_websites_view": "See websites",
    "c_websites_edit": "Edit websites",
    # --- Legacy keys (display only for already stored grants) ---
    "use_guacamole": "Guacamole (legacy)",
    "use_terminal": "Terminal (legacy)",
    "use_screen": "Remote screen (legacy)",
    "use_explorer": "File explorer (legacy)",
    "use_taskmanager": "Task manager (legacy)",
    "manage_users": "Manage users (legacy)",
}


def _pve_clients() -> list[str]:
    try:
        from app import modules
        return modules.use("proxmox", "pve_store").connected_ids() if modules.is_enabled("proxmox") else []
    except Exception:
        return []


# --- grouping for the permissions app ("core" areas + one folder per module) ---
_CORE_GROUPS = [
    ("core.session", "Sign-in, dashboard & profile",
     ("login", "space", "dashboard", "restore_session", "profile", "favourite", "favorite", "theme", "notif")),
    ("core.clients", "Clients & devices", ("access_clients", "add_client", "client", "agent", "node", "hierarchy", "script",
                                         "screen", "terminal", "explorer", "taskmanager", "quick", "power", "registry", "patch")),
    ("core.users", "Users, groups & permissions", ("user", "group", "permission", "grant", "realm", "sso", "super_admin", "admin")),
    ("core.settings", "Settings, source & system", ("setting", "source", "module", "dist", "backup", "branding", "api", "console", "update", "server", "database", "docker", "security")),
    ("core.audit", "Audit, logs & privacy", ("audit", "replay", "recording", "log", "privacy", "diag")),
]


def _perm_groups() -> dict:
    """perm -> {"id", "label", "module"}: modules claim their permissions via
    module.json (apps[].perm, "permissions", "client_permissions") or by the
    module name in the label; the rest goes to the core areas by keyword."""
    out: dict = {}
    mods = []
    mod_explicit: dict = {}
    try:
        from app import modules as _m
        for mid, mod in (_m.discover() or {}).items():
            name = str(mod.meta("name") or mid)
            claimed = set(mod.merged_list("permissions")) | set(mod.merged_list("client_permissions"))
            for a in mod.merged_list("apps"):
                if isinstance(a, dict) and a.get("perm"):
                    claimed.add(str(a["perm"]))
            mods.append((mid, name, claimed))
            mod_explicit[mid] = claimed - {str(a.get("perm")) for a in mod.merged_list("apps") if isinstance(a, dict)}
    except Exception:
        pass
    for perm in list(dict.fromkeys(db.GENERAL_PERM_KEYS + db.CLIENT_PERM_KEYS)):
        label = str(PERM_LABELS.get(perm, ""))
        low = perm.lower()
        core_gid = None
        if low.startswith("c_"):
            core_gid = "core.clients"
        else:
            for gid, _gl, words in _CORE_GROUPS:
                if any(w in low for w in words):
                    core_gid = gid
                    break
        hit = None
        for mid, name, claimed in mods:
            # an app's "perm" only claims a permission that is not a core one
            # (e.g. the notify app uses manage_settings - that stays in core)
            explicit = perm in (set(mod_explicit.get(mid, ())))
            if (perm in claimed and (explicit or not core_gid)) and not (core_gid and not explicit):
                hit = (mid, name)
                break
            nl = name.lower()
            ll = label.lower()
            if nl and (f'"{nl}" module' in ll or f'module "{nl}"' in ll or f"module \u201c{nl}\u201d" in ll):
                hit = (mid, name)
                break
        if not hit and perm.startswith("pve_"):
            hit = next(((m, n) for m, n, _ in mods if m == "proxmox"), None)
        if hit:
            out[perm] = {"id": f"module.{hit[0]}", "label": hit[1], "module": hit[0]}
            continue
        if not hit and not core_gid:
            # same topic word as a permission a module claims (ticket_create ~ ticket_read,
            # manage_bmc ~ use_bmc) or the module id itself (use_vpn ~ module "vpn")
            verbs = {"use", "manage", "see", "share", "create", "edit", "delete", "read", "admin", "unlimited"}
            words = {w for w in low.split("_") if w not in verbs}
            for mid, name, claimed in mods:
                cw = {w for c in claimed for w in c.lower().split("_") if w not in verbs}
                if words & (cw | {mid.lower()}):
                    hit = (mid, name)
                    break
            if hit:
                out[perm] = {"id": f"module.{hit[0]}", "label": hit[1], "module": hit[0]}
                continue
        if core_gid:
            out[perm] = {"id": core_gid, "label": dict((g, l) for g, l, _ in _CORE_GROUPS)[core_gid], "module": None}
        else:
            out[perm] = {"id": "core.other", "label": "Other", "module": None}
    return out


def _perm_level(perm: str) -> str:
    """Colour class: 'see' (green), 'do' (yellow), 'danger' (red: delete/admin)."""
    p = perm.lower()
    if p in ("admin", "super_admin") or any(w in p for w in ("delete", "erase", "kill", "uninstall", "elevated",
                                                            "admin", "drop", "wipe", "purge", "source_edit", "edit_source")):
        return "danger"
    if p in ("login", "access_clients") or p.startswith(("see_", "view_")) or p.endswith(("_view", "_see", "_read")) \
            or "_view_" in p:
        return "see"
    return "do"


@router.get("/permission-catalog")
def permission_catalog(user: dict = Depends(get_current_user)):
    """Returns the permission keys (global + client) incl. labels for the frontend."""
    require_perm(user, "see_permissions")
    return {
        "labels": PERM_LABELS,
        "general": db.GENERAL_PERM_KEYS,
        "client": db.CLIENT_PERM_KEYS,
        # Implications (source -> covered permissions): the frontend uses them
        # to automatically also set the base permissions when allowing one.
        "implies": db.perm_implies_map(),
        # Pseudo client scope whose client permissions apply to EVERY client.
        "default_client_scope": db.DEFAULT_CLIENT_SCOPE,
        # Module "proxmox": scope "default Proxmox" + agents with a connected Proxmox
        "default_pve_scope": db.DEFAULT_PVE_SCOPE,
        "pve": [p for p in db.CLIENT_PERM_KEYS if p.startswith("pve_")],
        "pve_clients": _pve_clients(),
        # permissions app: folders (core areas / modules) and colour levels
        "groups": _perm_groups(),
        # client groups: own scope "cg:<id>" per group (permissions apply to all member clients)
        "client_groups": [{"id": g["id"], "name": g["name"], "color": g.get("color") or "",
                           "scope": db.CLIENT_GROUP_SCOPE_PREFIX + g["id"],
                           "members": len(db.client_group_members(g["id"]))} for g in db.list_client_groups()],
        "levels": {p: _perm_level(p) for p in dict.fromkeys(db.GENERAL_PERM_KEYS + db.CLIENT_PERM_KEYS)},
    }


class GrantItem(BaseModel):
    scope: str = "global"        # 'global' | <client_id>
    perm: str
    effect: str                  # 'allow' | 'deny'


class GrantsBody(BaseModel):
    grants: list[GrantItem] = []


def _valid_subject(subject_type: str, subject_id: str) -> bool:
    if subject_type == "user":
        return db.get_user_by_id(subject_id) is not None
    if subject_type == "group":
        return db.get_group(subject_id) is not None
    return False


@router.get("/grants/{subject_type}/{subject_id}")
def get_grants(subject_type: str, subject_id: str, user: dict = Depends(get_current_user)):
    """All grants of a subject (user or group)."""
    require_perm(user, "see_permissions")
    if subject_type not in ("user", "group"):
        raise HTTPException(400, "subject_type must be 'user' or 'group'")
    if not _valid_subject(subject_type, subject_id):
        raise HTTPException(404, "Subject not found")
    return {"grants": db.get_grants(subject_type, subject_id)}


@router.put("/grants/{subject_type}/{subject_id}")
def put_grants(subject_type: str, subject_id: str, body: GrantsBody,
                     user: dict = Depends(get_current_user)):
    """Replaces ALL grants of a subject (tri-state; only allow/deny are stored)."""
    require_perm(user, "manage_permissions")
    if subject_type not in ("user", "group"):
        raise HTTPException(400, "subject_type must be 'user' or 'group'")
    if not _valid_subject(subject_type, subject_id):
        raise HTTPException(404, "Subject not found")
    db.set_grants(subject_type, subject_id, [g.model_dump() for g in body.grants])
    db.add_audit_entry(user["username"], "grants.updated",
                       target=f"{subject_type}:{subject_id}",
                       details=f"{len(body.grants)} grants")
    return {"ok": True, "grants": db.get_grants(subject_type, subject_id)}


# ==================================================================
# Realms (directory connection / Active Directory): module "sso"
# (src/modules/sso/backend/sso_routes.py) - URLs unchanged.
# ==================================================================


@router.post("/restart")
async def restart_backend(user: dict = Depends(get_current_user)):
    """
    Restarts the backend process (re-exec of the running Python process).
    If the backend runs under a process manager (systemd etc.) with auto-restart,
    a clean exit is sufficient as an alternative - but re-exec works in both
    cases. Responds IMMEDIATELY and restarts ~1 s later, so the response still
    reaches the client.
    """
    # Anyone allowed to change settings may restart: 'admin_settings'
    # (server/system settings) OR 'manage_settings' (default settings).
    # Reason: changes to FTP/SFTP only take effect after a restart - whoever
    # may set them must also be able to apply them.
    # Full administrators have all permissions anyway.
    if not (user_has_permission(user, "admin_settings")
            or user_has_permission(user, "manage_settings")):
        raise HTTPException(403, "Missing permission: admin_settings/manage_settings")
    db.add_audit_entry(user["username"], "backend.restart")

    import sys as _sys
    import asyncio as _asyncio

    # In a Docker container with a mounted docker.sock: restart OUR OWN
    # container via the Docker API (cleanly, incl. entrypoint). This path
    # affects only this one container - never agents, nodes or Proxmox. Without
    # Docker/socket: re-exec the process as before.
    self_id = None
    if os.getenv("RMM_INSTALL_KIND", "").lower() == "docker":
        try:
            from app import docker_services as _ds
            info = await _asyncio.to_thread(_ds._self_container)
            if info and info.get("Id"):
                self_id = info["Id"]
        except Exception as e:
            print(f"[admin] Own container could not be determined ({e}) - restarting the process.")

    async def _do_restart():
        await _asyncio.sleep(1.0)
        if self_id:
            print(f"[admin] Backend restart: restarting own Docker container {self_id[:12]} ...")
            try:
                from app import docker_services as _ds
                # The daemon stops us in the meantime - errors/timeouts here are normal.
                await _asyncio.to_thread(_ds._api, "POST", f"/containers/{self_id}/restart?t=15", None, 5)
            except Exception:
                pass
            await _asyncio.sleep(25)          # still alive? Then fallback below
            print("[admin] Container restart did not happen - restarting the process instead.")
        try:
            os.execv(_sys.executable, [_sys.executable] + _sys.argv)
        except Exception:
            # If re-exec fails: exit hard so a process manager
            # (systemd Restart=always / Docker restart policy) restarts us.
            os._exit(0)

    _asyncio.create_task(_do_restart())
    return {"ok": True, "mode": "container" if self_id else "process",
            "message": ("Restarting the backend container…" if self_id
                        else "Backend restarts in about 1 second…")}


@router.post("/stop")
async def stop_backend(user: dict = Depends(get_current_user)):
    """
    STOPS the backend process (clean exit, code 0). Note: if the backend runs
    under a process manager with auto-restart (systemd Restart=always), the
    manager starts it again immediately - then the service must be stopped
    there. Before shutting down, the final database sync is still performed
    (external DB mode). Responds IMMEDIATELY and exits ~1 s later.
    """
    require_perm(user, "admin_settings")
    db.add_audit_entry(user["username"], "backend.stop")

    import asyncio as _asyncio

    async def _do_stop():
        await _asyncio.sleep(1.0)
        try:
            from app import dbsync as _dbsync
            _dbsync.periodic_sync()   # write the last state into the external DB
        except Exception:
            pass
        print("[admin] Backend STOPPED on user request.")
        os._exit(0)

    _asyncio.create_task(_do_stop())
    return {"ok": True, "message": "Backend stops in about 1 second."}


# ==================================================================
# Notifications: message assembly (sending/rules: module "notify")
# ==================================================================

# ------------------------------------------------------------------
# Notification assembly
# ------------------------------------------------------------------
# A notification ALWAYS consists of a "head" (title/short form) and a "body"
# (the actual message), plus a uniform context (tenant / location / client /
# service / timestamp) and a level that determines the embed color. The colors
# match those in the frontend (see notify.js: info/success/warn/error).

# Level -> Discord embed color (decimal). Hex taken from the frontend.
LEVEL_COLORS = {
    "info":    0x4DA6FF,
    "success": 0x3ECF8E,
    "warn":    0xF5A524,
    "warning": 0xF5A524,
    "error":   0xFF4D6D,
    "danger":  0xFF4D6D,
}



def _normalize_level(level: str | None) -> str:
    level = (level or "info").lower()
    return level if level in LEVEL_COLORS else "info"


def build_notification(
    message: str,
    *,
    head: str | None = None,
    body: str | None = None,
    tenant: str | None = None,
    location: str | None = None,
    client: str | None = None,
    service: str | None = None,
    level: str = "info",
    timestamp: int | None = None,
) -> dict:
    """
    Builds a uniform notification object. 'head' and 'body' are - if not
    passed explicitly - assembled automatically from the context data, so a
    notification ALWAYS has head + body.

    timestamp: milliseconds since epoch (default: now).
    """
    level = _normalize_level(level)
    service = service or "System"
    client = client or "—"
    tenant = tenant or "—"
    location = location or "—"
    ts = timestamp if timestamp is not None else int(time.time() * 1000)

    # head: short summary, e.g. "Disk Space - SRV-01"
    if not head:
        head = f"{service} - {client}"
    # body: the actual message
    if not body:
        body = message

    return {
        "head": head,
        "body": body,
        "tenant": tenant,
        "location": location,
        "client": client,
        "message": message,
        "service": service,
        "level": level,
        "timestamp": ts,
    }


# Sending to webhooks (Discord/custom) and the webhook management
# (/api/admin/webhooks): module "notify" (src/modules/notify/backend).
# build_notification() stays here in the core - so core AND modules assemble
# their messages uniformly.


# ==================================================================
# Global settings (General tab)
# ==================================================================

class SettingsBody(BaseModel):
    # All optional: only the fields that are sent are stored.
    server_url: str | None = None
    server_host: str | None = None
    server_domain: str | None = None
    server_backend_port: int | None = None
    server_frontend_port: int | None = None
    host_lock_enabled: str | None = None
    host_lock_scope: str | None = None
    host_lock_extra: str | None = None
    host_lock_trust_proxy: str | None = None
    metrics_interval_seconds: int | None = None
    metrics_retention_hours: int | None = None
    replay_retention_days: int | None = None
    # Recording settings (screen agent + Guacamole)
    recording_enabled: str | None = None
    screen_record_quality: int | None = None
    screen_record_fps: int | None = None
    screen_live_fps_max: int | None = None
    screen_live_fps_idle: int | None = None
    guac_record_quality: int | None = None
    guac_record_fps: int | None = None
    guac_record_scale: float | None = None
    guacd_host: str | None = None
    guacd_port: int | None = None
    # Automatic agent update ("1" = on, "0" = off; overridable per client)
    agent_auto_update: str | None = None
    # Auto-update also for clients that were offline, as soon as they
    # reconnect ("1" = on, default).
    agent_auto_update_offline: str | None = None
    # Blackbox "last state": agents report a desktop screenshot, metric deltas
    # and a log tail every X minutes, so the last state can be seen after a
    # client goes offline ("1" = on; interval in minutes).
    blackbox_enabled: str | None = None
    blackbox_interval_min: int | None = None
    # Spotify integration: client ID of a Spotify app (registered by the admin).
    # It lets users sign in in the audio player via OAuth (PKCE, no secret)
    # and play full tracks with Premium.
    spotify_client_id: str | None = None
    # Server self-update (Settings -> Update)
    server_auto_update: str | None = None            # "1" | "0"
    server_auto_update_channel: str | None = None    # "commit" | "full" | "any"
    # UI design for users without their own choice (new users):
    # "futuristic" (desktop with windows) | "standard" (classic: navigation left, tabs)
    default_design: str | None = None
    # --- VPN (WireGuard-compatible) ---
    # Port and network are deliberately STRINGS: empty means "use default",
    # and that could not be expressed with int.


# These keys count as ADMIN settings (IP/port, server update, guacd address).
# Everything else is "default settings" (manage_settings).
ADMIN_SETTING_KEYS = {
    "server_host", "server_domain", "server_backend_port", "server_frontend_port",
    "server_url", "server_auto_update", "server_auto_update_channel",
    "guacd_host", "guacd_port",
    # The host lock controls who can reach the service at all - clearly
    # an admin matter, not 'manage_settings'.
    "host_lock_enabled", "host_lock_scope", "host_lock_extra",
    "host_lock_trust_proxy",
    # The VPN endpoint opens a port to the outside and decides who gets into
    # the clients' network - that is an admin matter, not 'manage_settings'.
}


@router.get("/hostlock/status")
def hostlock_status(request: Request, user: dict = Depends(get_current_user)):
    """
    Shows which host the server sees for THIS request and which addresses are
    allowed. First place to look when the lock does not take effect.
    """
    require_perm(user, "see_settings")
    from app import hostlock
    return hostlock.diagnostics(request)


@router.get("/settings")
def get_settings(user: dict = Depends(get_current_user)):
    require_perm(user, "see_settings")
    return db.get_all_settings()


@router.put("/settings")
def update_settings(body: SettingsBody, user: dict = Depends(get_current_user)):
    changed = body.model_dump(exclude_none=True)
    # Require the matching permission per key: admin keys need
    # 'admin_settings', all others 'manage_settings'.
    if any(k in ADMIN_SETTING_KEYS for k in changed):
        require_perm(user, "admin_settings")
    if any(k not in ADMIN_SETTING_KEYS for k in changed):
        require_perm(user, "manage_settings")
    if "default_design" in changed and changed["default_design"] not in db.available_designs():
        raise HTTPException(400, "Unknown style (available: " + ", ".join(db.available_designs()) + ")")
    # server_url may deliberately be set to "" (= automatic again).
    for key, value in changed.items():
        db.set_setting(key, value)
    db.add_audit_entry(user["username"], "settings.updated", details=",".join(changed.keys()))
    return db.get_all_settings()


# ---------------------------------------------------------------------------
# Branding: replace logos/images via upload
# ---------------------------------------------------------------------------
# The files live in the frontend folder (served by StaticFiles).
# Upload as a RAW request body (no multipart) - this way we need no extra
# dependency (python-multipart) and the fetch in the frontend stays a
# one-liner (body: file).

from pathlib import Path as _Path

from app.paths import BRANDING_DIR as _IMAGES_DIR
# Uploaded branding files land in a WRITABLE data folder next to the
# database (the bundled frontend/images is read-only in many deployments,
# e.g. via a container image or nginx). When serving, this location is
# searched first, then the bundled default.
_BRANDING_STORE = _IMAGES_DIR   # uploads directly replace the files in frontend/image


def branding_path(name: str):
    """Path to an image: prefers the upload store, otherwise the bundled
    default from frontend/images. Returns None if nothing exists."""
    if not name or "/" in name or "\\" in name or ".." in name:
        return None
    up = _BRANDING_STORE / name
    if up.is_file():
        return up
    d = _IMAGES_DIR / name
    return d if d.is_file() else None

# Whitelist: slot name -> (file name, allowed magic bytes, description)
_PNG = (b"\x89PNG\r\n\x1a\n",)
_JPG = (b"\xff\xd8\xff",)
_ICO = (b"\x00\x00\x01\x00", b"\x89PNG\r\n\x1a\n")  # .ico or PNG-as-favicon
BRANDING_SLOTS: dict[str, dict] = {
    "logo_r.png":   {"magic": _PNG, "label": "Logo small (topbar + browser icon)"},
    "logo.png":     {"magic": _PNG, "label": "Logo default"},
    "logo_big.png": {"magic": _PNG, "label": "Logo large"},
    "login-bg.jpg": {"magic": _JPG, "label": "Login background image"},
    "favicon.ico":  {"magic": _ICO, "label": "Favicon (.ico)"},
}
_MAX_BRANDING_BYTES = 8 * 1024 * 1024  # 8 MB is enough for any logo/background image


@router.get("/branding")
def list_branding(user: dict = Depends(get_current_user)):
    """Lists all replaceable branding files incl. modification time (cache busting)."""
    require_perm(user, "manage_branding")
    slots = []
    for name, meta in BRANDING_SLOTS.items():
        f = branding_path(name)
        slots.append({
            "name": name,
            "label": meta["label"],
            "url": f"/image/{name}",
            "exists": f is not None,
            "mtime": int(f.stat().st_mtime) if f is not None else 0,
        })
    return {"slots": slots}


@router.post("/branding/{name}")
async def upload_branding(name: str, request: Request, user: dict = Depends(get_current_user)):
    """
    Replaces a branding file. Body = raw image data (no multipart).
    Accepts ALL common image formats and converts server-side (Pillow) into
    the slot's target format (PNG/JPEG/ICO). Only whitelisted file names,
    a size limit, atomic replacement - the old file stays intact on errors.
    """
    require_perm(user, "manage_branding")
    slot = BRANDING_SLOTS.get(name)
    if not slot:
        raise HTTPException(404, f"Unknown branding slot. Allowed: {', '.join(BRANDING_SLOTS)}")

    data = await request.body()
    if not data:
        raise HTTPException(400, "Empty upload")
    if len(data) > _MAX_BRANDING_BYTES:
        raise HTTPException(413, "File too large (max. 8 MB)")

    # Accept ALL image formats (PNG, JPEG, WebP, GIF, BMP, ICO, TIFF, ...)
    # and convert server-side into the slot's target format. The earlier
    # magic-byte check sometimes rejected files wrongly - now Pillow decides
    # whether it is a readable image, and the conversion guarantees the
    # correct format on disk.
    try:
        from PIL import Image
    except ImportError:
        raise HTTPException(500, "Pillow is not installed - please update the "
                                 "backend dependencies (requirements.txt).")
    import io as _io
    try:
        img = Image.open(_io.BytesIO(data))
        img.load()
    except Exception as e:
        raise HTTPException(400, f"The file is not a readable image "
                                 f"({e.__class__.__name__}: {e}).")

    target_ext = name.rsplit(".", 1)[-1].lower()
    out = _io.BytesIO()
    try:
        if target_ext == "png":
            img.convert("RGBA").save(out, format="PNG", optimize=True)
        elif target_ext in ("jpg", "jpeg"):
            # JPEG has no alpha: place transparent areas on white.
            if "A" in img.getbands():
                rgba = img.convert("RGBA")
                base = Image.new("RGB", rgba.size, (255, 255, 255))
                base.paste(rgba, mask=rgba.split()[-1])
                base.save(out, format="JPEG", quality=90)
            else:
                img.convert("RGB").save(out, format="JPEG", quality=90)
        elif target_ext == "ico":
            ic = img.convert("RGBA")
            sizes = [(s, s) for s in (16, 32, 48, 64) if s <= max(ic.size)] or [(16, 16)]
            ic.save(out, format="ICO", sizes=sizes)
        else:
            # Unknown slot type: save the original unchanged.
            out.write(data)
    except Exception as e:
        raise HTTPException(400, f"Conversion to {target_ext.upper()} "
                                 f"failed ({e.__class__.__name__}: {e}).")
    data = out.getvalue()
    src_fmt = (img.format or "unknown")

    try:
        _BRANDING_STORE.mkdir(parents=True, exist_ok=True)
        tmp = _BRANDING_STORE / (name + ".tmp-upload")
        tmp.write_bytes(data)
        os.replace(tmp, _BRANDING_STORE / name)  # atomic - never half-written logos
    except OSError as e:
        # Plain-text error instead of a generic 500 - e.g. when backend/ is
        # mounted read-only or the service user has no write permission.
        print(f"[branding] upload of '{name}' failed: {e}")
        raise HTTPException(500, f"Saving failed ({e.__class__.__name__}: {e}). "
                                 f"Does the backend process have write permission on {_BRANDING_STORE}?")
    print(f"[branding] '{name}' replaced ({src_fmt} -> {name.rsplit('.', 1)[-1].upper()}, "
          f"{len(data)} bytes) -> {_BRANDING_STORE / name}")

    db.add_audit_entry(user["username"], "branding.updated", target=name,
                       details=f"{src_fmt} -> {name.rsplit('.', 1)[-1].upper()}, {len(data)} bytes")
    return {"ok": True, "name": name, "size": len(data),
            "mtime": int((_BRANDING_STORE / name).stat().st_mtime)}


# ------------------------------------------------------------------
# Default layouts (dashboard widgets & client panels) for ALL users
# ------------------------------------------------------------------
# An admin can save their current layout as the organization-wide default.
# Every user gets this default as long as they have no layout of their own
# OR when they deliberately click "reset to default" in the UI. Existing own
# layouts stay untouched - so one can keep working. Stored as JSON in the
# settings KV store.

class DefaultLayoutBody(BaseModel):
    kind: str            # "dash" (client panels) | "fleet" (dashboard widgets)
    layout: dict | list  # the complete layout object or the widget list


_LAYOUT_SETTING_KEYS = {
    "dash": "default_layout_dash",
    "fleet": "default_layout_fleet",
    # Organization-wide layout profile PRESETS for the client view
    # (Settings -> profile "Physical"/"VMs"/"LXCs"; overridable by the admin).
    "dash_profile_physical": "default_layout_dash_profile_physical",
    "dash_profile_vm": "default_layout_dash_profile_vm",
    "dash_profile_lxc": "default_layout_dash_profile_lxc",
}


@router.get("/default-layouts")
def get_default_layouts(user: dict = Depends(get_current_user)):
    """
    Returns the organization-wide default layouts (or null if none is set).
    Readable for EVERY logged-in user - the frontend needs them on first
    start and when resetting.
    """
    out = {}
    for kind, key in _LAYOUT_SETTING_KEYS.items():
        raw = db.get_setting(key)
        if raw:
            try:
                out[kind] = json.loads(raw)
            except (json.JSONDecodeError, TypeError):
                out[kind] = None
        else:
            out[kind] = None
    return out


@router.post("/default-layouts")
def set_default_layout(body: DefaultLayoutBody, user: dict = Depends(get_current_user)):
    """Saves a layout as the new organization-wide default (admin only)."""
    require_admin(user)
    key = _LAYOUT_SETTING_KEYS.get(body.kind)
    if not key:
        raise HTTPException(400, "Invalid layout type (dash|fleet)")
    db.set_setting(key, json.dumps(body.layout))
    db.add_audit_entry(user["username"], "settings.default_layout_set", target=body.kind)
    return {"ok": True, "kind": body.kind}


@router.delete("/default-layouts/{kind}")
def clear_default_layout(kind: str, user: dict = Depends(get_current_user)):
    """Removes the organization-wide default again (admin only)."""
    require_admin(user)
    key = _LAYOUT_SETTING_KEYS.get(kind)
    if not key:
        raise HTTPException(400, "Invalid layout type (dash|fleet)")
    db.set_setting(key, "")
    db.add_audit_entry(user["username"], "settings.default_layout_cleared", target=kind)
    return {"ok": True, "kind": kind}
