"""
relay_storage.py
----------------
Two folders that belong to the SERVER and not to a client:

  Spaces       The spaces of the signed-in user (module "spaces"): own
               space, team spaces, public spaces, shares. Built per user
               (virtual) - see src/modules/spaces/backend/vfs.py.
               Previously there was the shared folder "Storage" here; its content
               is now in the public space "Storage".

  Source       The SOURCE CODE of the RMM itself (project root). This way the
               server can be edited over the network drive - with the
               usual editor instead of the web UI. Visible only
               with 'see_source', writable only with 'edit_source'.

  Deployment   (only with the module "deployment") storage, additionally publicly available at
               /web/deploy/<file>. This way an image, a file
               or a script can be passed on by link without setting up a
               web server first. That is exactly what the folder is for -
               what lies here is (with sharing switched on) visible to everyone
               with the link.

Both folders appear in the relay on the same level as the clients and
therefore automatically work over WebDAV, FTP and SFTP too.

Where is the data?
--------------------
Under src/backend/storage/. In the container this directory is a bind mount
(see docker-compose.yml) and therefore survives restarts and updates.

Security
----------
Every path is pinned to its base folder (see resolve()).
A path with '..' or an absolute path never lands outside - that is
important because real file system operations happen here and parts of them
are publicly reachable.
"""

from __future__ import annotations

import shutil
from pathlib import Path

# backend/relay/
from app.paths import STORAGE_DIR as _STORAGE_DIR, PROJECT_ROOT as _PROJECT_ROOT
ROOT = _STORAGE_DIR

# Display name -> sub folder. The display name is what is seen in the explorer,
# in the network drive and in FTP/SFTP.
SECTIONS = {
    # Virtual and user dependent - handed on to the module "spaces".
    "Spaces": None,
    # Virtual: websites of the module "webserver" the user works on
    "Websites": None,
    "Deployment": "web/deploy",          # = storage/web/deploy (rmm.url/web/deploy)
    # Source does NOT lie under backend/relay/ but is the project root
    # itself (see _SPECIAL_BASE). The value here is therefore only a place-
    # holder so the section runs along in all loops over SECTIONS.
    "Source": None,
}

# Sections with an own base folder outside of backend/relay/.
# The project root is backend/app/relay_storage.py -> three levels up.
_SPECIAL_BASE = {
    "Source": _PROJECT_ROOT,
}

# Who may SEE at all? If an entry is missing, 'use_relay' is enough.
# The source code is nothing every relay user should see - therefore
# the same permission as for the source app in the dashboard.
READ_PERM = {
    "Source": "see_source",
    # Deployment folder only for people with the right "Manage deployment server"
    # (module "deployment"); super admins always see it.
    "Deployment": "manage_deployment",
}

# Who may write?
#   Storage    -> 'use_relay' (whoever may use the relay)
#   Deployment -> 'manage_deployment' (module "deployment"), because what lies here can
#                 be publicly available. Everyone with 'use_relay' may read.
WRITE_PERM = {
    "Deployment": "manage_deployment",
    "Source": "edit_source",
}


# Sections a module provides per user: name -> (module, file).
_VIRTUAL = {"Spaces": ("spaces", "vfs"), "Websites": ("webserver", "site_vfs")}


def _vfs(section: str):
    """Virtual file system of a module section - None if the module is off."""
    mod = _VIRTUAL.get(section)
    if not mod:
        return None
    try:
        from app import modules
        return modules.use(*mod) if modules.is_enabled(mod[0]) else None
    except Exception:
        return None


def is_virtual(section: str) -> bool:
    return section in _VIRTUAL


def _vparts(sub) -> list[str]:
    if isinstance(sub, str):
        sub = sub.replace("\\", "/").split("/")
    return [p for p in sub if p and p != "."]


def _vcall(section: str, user, fn: str, *args):
    v = _vfs(section)
    if v is None:
        raise FileNotFoundError(section)
    if user is None:
        raise PermissionError("Login required")
    return getattr(v, fn)(user, *args)


def section_of(name: str) -> str | None:
    """Does this path segment match a server folder? Upper/lower case
    does not matter - Windows Explorer and FTP programs differ there."""
    n = (name or "").strip().rstrip("/")
    for display in SECTIONS:
        if n.lower() == display.lower():
            # Module-bound section with the module switched off = does not exist
            # (applies to WebDAV, FTP, SFTP and the explorer alike).
            return display if _module_ok(display) else None
    return None


# Sections that need an own module (otherwise invisible and locked).
_NEEDS_MODULE = {"Deployment": "deployment"}


def _module_ok(section: str) -> bool:
    mid = _NEEDS_MODULE.get(section)
    if not mid:
        return True
    try:
        from app import modules
        return modules.is_enabled(mid)
    except Exception:
        return False


def display_names() -> list[str]:
    """Visible sections - virtual/module-bound ones only if their module is active."""
    return [n for n in SECTIONS if (not is_virtual(n) or _vfs(n) is not None) and _module_ok(n)]


def read_perm(section: str) -> str:
    """Permission to read this section."""
    return READ_PERM.get(section, "use_relay")


def base(section: str) -> Path:
    """Base folder of a section - created if needed."""
    special = _SPECIAL_BASE.get(section)
    if special is not None:
        # Project root: always exists, is NOT created.
        return special
    sub = SECTIONS[section]
    p = ROOT / sub
    p.mkdir(parents=True, exist_ok=True)
    return p


def resolve(section: str, sub: list[str] | str) -> Path:
    """
    Translate a virtual sub path into a real path - and make
    sure that it stays INSIDE the base folder.
    """
    if isinstance(sub, str):
        sub = [p for p in sub.replace("\\", "/").split("/") if p]
    root = base(section).resolve()
    parts: list[str] = []
    for seg in sub:
        seg = (seg or "").strip()
        if seg in ("", "."):
            continue
        if seg == "..":
            if parts:
                parts.pop()
            continue
        # A segment may never be a path itself.
        if "/" in seg or "\\" in seg or seg.startswith("~"):
            raise PermissionError("Invalid name")
        parts.append(seg)
    target = (root / Path(*parts)).resolve() if parts else root
    try:
        target.relative_to(root)
    except ValueError:
        raise PermissionError("Path outside the folder")
    return target


def _entry(p: Path) -> dict:
    try:
        st = p.stat()
        size = 0 if p.is_dir() else int(st.st_size)
        mtime = int(st.st_mtime * 1000)
    except OSError:
        size, mtime = 0, 0
    return {"name": p.name, "is_dir": p.is_dir(), "size": size, "mtime": mtime}


def listdir(section: str, sub: list[str] | str, user=None) -> list[dict]:
    if is_virtual(section):
        return _vcall(section, user, "listdir", _vparts(sub))
    target = resolve(section, sub)
    if not target.exists():
        raise FileNotFoundError(target.name)
    if not target.is_dir():
        raise NotADirectoryError(target.name)
    out = [_entry(c) for c in sorted(target.iterdir(),
                                     key=lambda c: (not c.is_dir(), c.name.lower()))]
    return out


def stat_entry(section: str, sub: list[str] | str, user=None) -> dict | None:
    if is_virtual(section):
        return _vcall(section, user, "stat", _vparts(sub))
    target = resolve(section, sub)
    return _entry(target) if target.exists() else None


def read(section: str, sub: list[str] | str, user=None) -> bytes:
    if is_virtual(section):
        return _vcall(section, user, "read", _vparts(sub))
    target = resolve(section, sub)
    if not target.is_file():
        raise FileNotFoundError(target.name)
    return target.read_bytes()


def write(section: str, sub: list[str] | str, data: bytes, user=None) -> None:
    if is_virtual(section):
        return _vcall(section, user, "write", _vparts(sub), data)
    target = resolve(section, sub)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(data or b"")


def mkdir(section: str, sub: list[str] | str, user=None) -> None:
    if is_virtual(section):
        return _vcall(section, user, "mkdir", _vparts(sub))
    resolve(section, sub).mkdir(parents=True, exist_ok=True)


def delete(section: str, sub: list[str] | str, user=None) -> None:
    if is_virtual(section):
        return _vcall(section, user, "delete", _vparts(sub))
    target = resolve(section, sub)
    if target == base(section).resolve():
        raise PermissionError("The main folder cannot be deleted")
    if target.is_dir():
        shutil.rmtree(target)
    elif target.exists():
        target.unlink()


def move(section: str, src: list[str] | str, dst: list[str] | str, user=None) -> None:
    if is_virtual(section):
        return _vcall(section, user, "move", _vparts(src), _vparts(dst))
    s = resolve(section, src)
    d = resolve(section, dst)
    if s == base(section).resolve():
        raise PermissionError("The main folder cannot be moved")
    d.parent.mkdir(parents=True, exist_ok=True)
    shutil.move(str(s), str(d))


def may_write(user, section: str) -> bool:
    """May this user write in this section?"""
    from app.auth import user_has_permission, is_super_admin
    if not _module_ok(section):
        return False
    if is_virtual(section):
        # Finer rights are checked by the module itself (PermissionError per path).
        return _vfs(section) is not None and (is_super_admin(user) or user_has_permission(user, "use_relay"))
    if is_super_admin(user):
        return True
    perm = WRITE_PERM.get(section, "use_relay")
    if user_has_permission(user, perm):
        return True
    # 'admin_settings' includes 'manage_settings' by its nature.
    if perm == "manage_settings" and user_has_permission(user, "admin_settings"):
        return True
    return False


def may_read(user, section: str | None = None) -> bool:
    """
    May this user read? Without `section` the general relay
    permission applies. WITH a section the special permission is
    checked additionally - 'Source' needs 'see_source', otherwise every
    relay user could download the server's source code.
    """
    from app.auth import user_has_permission, is_super_admin
    if section is not None and not _module_ok(section):
        return False
    if is_super_admin(user):
        return True
    if not user_has_permission(user, "use_relay"):
        return False
    if section is None:
        return True
    if is_virtual(section):
        return _vfs(section) is not None
    return user_has_permission(user, read_perm(section))


# ------------------------------------------------------------------
# Login with a device token (module "client")
# ------------------------------------------------------------------
# The client app stores no password but a device token
# ("<id>.<secret>"). So that it can connect the relay as a drive,
# this token counts as the password at the relay (WebDAV/FTP/SFTP) - but ONLY together
# with the matching user name. "Sign out" under Profile -> My devices
# therefore also locks the drive immediately.
def device_user(username: str, password: str):
    import re as _re
    if not _re.fullmatch(r"[0-9a-f]{16}\.[A-Za-z0-9_-]{20,}", password or ""):
        return None
    try:
        from app import db, modules
        if not modules.is_enabled("client"):
            return None
        dev = modules.use("client", "devices").check_token(password)
        if not dev:
            return None
        user = db.get_user_by_id(dev["user_id"])
        name = (username or "").split("\\")[-1].split("@")[0].strip().lower()
        if not user or user.get("disabled") or user["username"].lower() != name:
            return None
        if user.get("auth_realm"):
            from app.auth import sso_enabled
            if not sso_enabled():
                return None
        return user
    except Exception:
        return None
