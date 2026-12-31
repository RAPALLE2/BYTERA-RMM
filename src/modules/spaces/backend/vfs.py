# vfs.py (Modul "spaces")
# -----------------------
# A virtual directory tree - exactly how a user sees their spaces
# in the explorer AND in the relay (WebDAV/FTP/SFTP). Both call the same functions,
# so the same rights apply everywhere.
#
#   My space/                           own space (get_user_space)
#   Teams/<team space>/                 team spaces you are a member of
#   Public/<public space>/              public spaces (use_public_space)
#   Shared with me/<share>              shares of others to me
#   All spaces/Personal|Teams|Public/<space>/   (see_all_spaces / edit_all_spaces)
#
# Paths are lists of segments without the area name "Spaces".
# Errors: PermissionError (no rights), FileNotFoundError, NotADirectoryError.

from __future__ import annotations

import shutil
import time
from dataclasses import dataclass, field
from pathlib import Path

from app import db

from . import access, store, versions

MY, TEAMS, PUBLIC, SHARED, ALL = "My space", "Teams", "Public", "Shared with me", "All spaces"
ALL_PERSONAL, ALL_TEAMS, ALL_PUBLIC = "Personal", "Teams", "Public"
# The virtual folders used to have German names. Old paths (saved player
# folders, notebook, Work Bay shelf, mapped drives, bookmarks) keep working.
_LEGACY_TOP = {"Mein Space": MY, "Öffentlich": PUBLIC, "Mit mir geteilt": SHARED, "Alle Spaces": ALL}
_LEGACY_ALL = {"Persönlich": ALL_PERSONAL, "Öffentlich": ALL_PUBLIC}


def _legacy(parts: list[str]) -> list[str]:
    parts = [p for p in parts if p not in ("", ".")]
    if parts and parts[0] in _LEGACY_TOP:
        parts = [_LEGACY_TOP[parts[0]], *parts[1:]]
    if len(parts) > 1 and parts[0] == ALL and parts[1] in _LEGACY_ALL:
        parts = [ALL, _LEGACY_ALL[parts[1]], *parts[2:]]
    return parts


@dataclass
class Target:
    virtual: list | None = None          # list of entries if it is a virtual folder
    name: str = ""
    space_id: str = ""
    root: Path | None = None             # root of the access (space folder or shared target)
    rel: list = field(default_factory=list)
    level: int = access.NONE
    root_rel: str = ""                   # path of the root relative to the space (for shares)

    @property
    def path(self) -> Path:
        p = self.root
        for seg in self.rel:
            p = p / store.safe_segment(seg)
        rp, rr = p.resolve(), self.root.resolve()
        try:
            rp.relative_to(rr)
        except ValueError:
            raise PermissionError("Path outside the space")
        return p

    @property
    def space_rel(self) -> str:
        """Path relative to the space folder (for shares, Git, audit)."""
        return "/".join([x for x in [self.root_rel] + list(self.rel) if x])


def _vdir(name: str) -> dict:
    return {"name": name, "is_dir": True, "size": 0, "mtime": 0, "virtual": True}


def _entry(p: Path) -> dict:
    try:
        st = p.stat()
        isdir = p.is_dir()
        return {"name": p.name, "is_dir": isdir, "size": 0 if isdir else int(st.st_size), "mtime": int(st.st_mtime * 1000)}
    except OSError:
        return {"name": p.name, "is_dir": False, "size": 0, "mtime": 0}


def _user_label(uid: str) -> str:
    u = db.get_user_by_id(uid) if uid else None
    return (u or {}).get("username") or "?"


def _unique(names: list[tuple[str, object]]) -> dict[str, object]:
    """Make duplicate display names unique with (2), (3) ..."""
    out: dict[str, object] = {}
    for name, obj in names:
        n, i = name, 2
        while n in out:
            n, i = f"{name} ({i})", i + 1
        out[n] = obj
    return out


# ------------------------------------------------------------------ catalogs
def _teams_for(user, gids) -> dict[str, dict]:
    sps = [s for s in store.list_spaces() if s["kind"] == "team" and access.member_role(user, s, gids)]
    return _unique([(s["name"], s) for s in sorted(sps, key=lambda s: s["name"].lower())])


def _publics() -> dict[str, dict]:
    sps = [s for s in store.list_spaces() if s["kind"] == "public"]
    return _unique([(s["name"], s) for s in sorted(sps, key=lambda s: s["name"].lower())])


def _shared_for(user, gids) -> dict[str, dict]:
    items = []
    for sh in store.list_shares():
        if sh.get("owner") == user["id"] or not access.share_applies(user, sh, gids):
            continue
        items.append((f"{sh['name']} ({_user_label(sh['owner'])})", sh))
    return _unique(sorted(items, key=lambda x: x[0].lower()))


def _all_personal() -> dict[str, dict]:
    out = []
    for u in db.list_users():
        out.append((u["username"], store.get_space(store.personal_id(u["id"]))))
    return _unique(sorted(out, key=lambda x: x[0].lower()))


# ------------------------------------------------------------------ resolving
def _space_target(user, sp: dict, rest: list, gids, name: str) -> Target:
    lv = access.level(user, sp, gids)
    if lv < access.READ:
        raise PermissionError("No access to this space")
    return Target(name=name, space_id=sp["id"], root=store.space_dir(sp["id"]), rel=rest, level=lv)


def resolve(user, parts: list[str]) -> Target:
    parts = _legacy(parts)
    gids = access.group_ids(user)
    see_all = access.has(user, "see_all_spaces") or access.has(user, "edit_all_spaces")
    if not parts:
        roots = []
        if access.has(user, "get_user_space"):
            roots.append(_vdir(MY))
        roots.append(_vdir(TEAMS))
        if access.has(user, "use_public_space"):
            roots.append(_vdir(PUBLIC))
        roots.append(_vdir(SHARED))
        if see_all:
            roots.append(_vdir(ALL))
        return Target(virtual=roots, name="Spaces")
    head, rest = parts[0], parts[1:]
    if head == MY:
        if not access.has(user, "get_user_space"):
            raise PermissionError("Right “Use own space” missing")
        sp = store.get_space(store.personal_id(user["id"]))
        return _space_target(user, sp, rest, gids, MY)
    if head == TEAMS:
        teams = _teams_for(user, gids)
        if not rest:
            return Target(virtual=[_vdir(n) for n in teams], name=TEAMS)
        sp = teams.get(rest[0])
        if not sp:
            raise FileNotFoundError(rest[0])
        return _space_target(user, sp, rest[1:], gids, rest[0])
    if head == PUBLIC:
        if not access.has(user, "use_public_space") and not see_all:
            raise PermissionError("Right “Use public spaces” missing")
        pubs = _publics()
        if not rest:
            return Target(virtual=[_vdir(n) for n in pubs], name=PUBLIC)
        sp = pubs.get(rest[0])
        if not sp:
            raise FileNotFoundError(rest[0])
        return _space_target(user, sp, rest[1:], gids, rest[0])
    if head == SHARED:
        shares = _shared_for(user, gids)
        if not rest:
            out = []
            for n, sh in shares.items():
                p = store.space_dir(sh["space_id"]) / sh["path"]
                e = _entry(p) if p.exists() else {"is_dir": False, "size": 0, "mtime": 0}
                out.append({**e, "name": n, "share_id": sh["id"]})
            return Target(virtual=out, name=SHARED)
        sh = shares.get(rest[0])
        if not sh:
            raise FileNotFoundError(rest[0])
        root = store.space_dir(sh["space_id"])
        for seg in [s for s in sh["path"].split("/") if s]:
            root = root / store.safe_segment(seg)
        if not root.exists():
            raise FileNotFoundError(rest[0])
        if root.is_file() and rest[1:]:
            raise NotADirectoryError(rest[0])
        return Target(name=rest[0], space_id=sh["space_id"], root=root, rel=rest[1:],
                      level=access.WRITE if sh.get("write") else access.READ, root_rel=sh["path"])
    if head == ALL:
        if not see_all:
            raise PermissionError("Right “See all spaces” missing")
        if not rest:
            return Target(virtual=[_vdir(ALL_PERSONAL), _vdir(ALL_TEAMS), _vdir(ALL_PUBLIC)], name=ALL)
        cat = {ALL_PERSONAL: _all_personal, ALL_TEAMS: lambda: _unique(
            [(s["name"], s) for s in store.list_spaces() if s["kind"] == "team"]), ALL_PUBLIC: _publics}.get(rest[0])
        if cat is None:
            raise FileNotFoundError(rest[0])
        catalog = cat()
        if len(rest) == 1:
            return Target(virtual=[_vdir(n) for n in catalog], name=rest[0])
        sp = catalog.get(rest[1])
        if not sp:
            raise FileNotFoundError(rest[1])
        return _space_target(user, sp, rest[2:], gids, rest[1])
    raise FileNotFoundError(head)


def resolve_space_path(user, space_id: str, rel: str) -> Target:
    """Direct access via space ID + path (notebook, music, attachments, Git)."""
    sp = store.get_space(space_id)
    if not sp:
        raise FileNotFoundError(space_id)
    return _space_target(user, sp, [s for s in rel.split("/") if s], access.group_ids(user), sp["name"])


# ------------------------------------------------------------------ quota
def _check_quota(t: Target, add: int) -> None:
    if not t.space_id.startswith("u:"):
        return
    try:
        from app import modules
        mb = float(modules.setting("spaces", "quota_mb", 0) or 0)
    except Exception:
        mb = 0
    if mb <= 0:
        return
    used = store.dir_size(store.space_dir(t.space_id))
    if used + add > mb * 1024 * 1024:
        raise PermissionError(f"Storage full (limit {mb:g} MB per personal space)")


def _need(t: Target, lv: int) -> None:
    if t.virtual is not None:
        raise PermissionError("Nothing can be stored here - please open a space")
    if t.level < lv:
        raise PermissionError("Read access only" if t.level >= access.READ else "No access")


# ------------------------------------------------------------------ operations
def listdir(user, parts: list[str]) -> list[dict]:
    t = resolve(user, parts)
    if t.virtual is not None:
        return t.virtual
    p = t.path
    if not p.exists():
        raise FileNotFoundError(p.name)
    if not p.is_dir():
        raise NotADirectoryError(p.name)
    return [_entry(c) for c in sorted(p.iterdir(), key=lambda c: (not c.is_dir(), c.name.lower()))]


def stat(user, parts: list[str]) -> dict | None:
    try:
        t = resolve(user, parts)
    except FileNotFoundError:
        return None
    if t.virtual is not None:
        return {**_vdir(t.name)}
    p = t.path
    if not p.exists():
        return None
    e = _entry(p)
    if not t.rel:
        e["name"] = t.name
    e["writable"] = t.level >= access.WRITE
    return e


def file_path(user, parts: list[str]) -> Path:
    t = resolve(user, parts)
    _need(t, access.READ)
    p = t.path
    if not p.is_file():
        raise FileNotFoundError(p.name)
    return p


def read(user, parts: list[str]) -> bytes:
    return file_path(user, parts).read_bytes()


def write(user, parts: list[str], data: bytes, *, autosave: bool = False, note: str = "") -> None:
    """Write a file; the previous content stays available as a version (versions.py).
    autosave=True: saved while typing - not every keystroke becomes a version."""
    write_target(user, resolve(user, parts), data, autosave=autosave, note=note)


def write_target(user, t: Target, data: bytes, *, autosave: bool = False, note: str = "") -> None:
    _need(t, access.WRITE)
    p = t.path
    if p.is_dir():
        raise IsADirectoryError(p.name)
    old = p.stat().st_size if p.exists() else 0
    _check_quota(t, len(data or b"") - old)
    p.parent.mkdir(parents=True, exist_ok=True)
    versions.write(t.space_id, t.space_rel, p, data or b"", by=user["username"], autosave=autosave, note=note)


def _space_folder(parts: list[str]) -> str | None:
    """["Teams", "X"] -> "team", ["Public", "X"] -> "public" (Ordner = ganzer Space)."""
    clean = _legacy(parts)
    if len(clean) == 2 and clean[0] in (TEAMS, PUBLIC):
        return "team" if clean[0] == TEAMS else "public"
    return None


def mkdir(user, parts: list[str]) -> None:
    # A new folder directly under Teams/ or Public/ = a new team space / public space
    # (that way creating works in the relay explorer and via the network drive too).
    kind = _space_folder(parts)
    if kind:
        name = [p for p in parts if p not in ("", ".")][1]
        try:
            resolve(user, parts)
            return                                   # exists already (and is visible)
        except FileNotFoundError:
            pass
        if not access.may_create(user, kind):
            raise PermissionError("No permission to create a " +
                                  ("team space" if kind == "team" else "public space") + " here")
        try:
            store.create_space(kind, store.safe_segment(name), user["id"])
        except ValueError as e:
            raise FileExistsError(str(e))
        return
    t = resolve(user, parts)
    _need(t, access.WRITE)
    t.path.mkdir(parents=True, exist_ok=True)


def delete(user, parts: list[str]) -> None:
    t = resolve(user, parts)
    _need(t, access.WRITE)
    if not t.rel:
        raise PermissionError("The space itself cannot be deleted here")
    p = t.path
    if p.exists():
        versions.before_delete(t.space_id, t.space_rel, p, by=user["username"])
    if p.is_dir():
        shutil.rmtree(p)
    elif p.exists():
        p.unlink()
    else:
        raise FileNotFoundError(p.name)
    store.drop_shares_under(t.space_id, t.space_rel)


def move(user, src: list[str], dst: list[str]) -> None:
    # Rename a team space/public space: Teams/A -> Teams/B (space admins only)
    if _space_folder(src) and _space_folder(src) == _space_folder(dst):
        t = resolve(user, src)
        if t.level < access.ADMIN:
            raise PermissionError("Only space admins may rename")
        new = [p for p in dst if p not in ("", ".")][1]
        try:
            store.update_space(t.space_id, {"name": store.safe_segment(new)})
        except ValueError as e:
            raise FileExistsError(str(e))
        return
    a, b = resolve(user, src), resolve(user, dst)
    _need(a, access.WRITE)
    _need(b, access.WRITE)
    if not a.rel:
        raise PermissionError("The space itself cannot be moved")
    if a.space_id != b.space_id:
        # Between spaces: copy + delete (check the quota of the target)
        size = store.dir_size(a.path) if a.path.is_dir() else a.path.stat().st_size
        _check_quota(b, size)
    pa, pb = a.path, b.path
    if not pa.exists():
        raise FileNotFoundError(pa.name)
    if pb.exists():
        raise FileExistsError(pb.name)
    pb.parent.mkdir(parents=True, exist_ok=True)
    shutil.move(str(pa), str(pb))
    versions.moved(a.space_id, a.space_rel, b.space_id, b.space_rel)
    if a.space_id == b.space_id:
        store.move_share_paths(a.space_id, a.space_rel, b.space_rel)
    else:
        store.drop_shares_under(a.space_id, a.space_rel)


# ------------------------------------------------------------------ versions
# Write access is needed for all of it: whoever may only read a shared file must not see
# what used to be in it.
def _vtarget(user, parts: list[str]) -> Target:
    t = resolve(user, parts)
    _need(t, access.WRITE)
    return t


def file_history(user, parts: list[str]) -> dict:
    t = _vtarget(user, parts)
    return versions.history(t.space_id, t.space_rel, t.path)


def version_content(user, parts: list[str], vid: int) -> tuple[bytes, dict]:
    t = _vtarget(user, parts)
    return versions.content(t.space_id, t.space_rel, vid)


def version_restore(user, parts: list[str], vid: int) -> None:
    t = _vtarget(user, parts)
    data, v = versions.content(t.space_id, t.space_rel, vid)
    when = time.strftime("%Y-%m-%d %H:%M", time.localtime(v["saved"] / 1000))
    write_target(user, t, data, note=f"Rollback to {when}")


def version_snapshot(user, parts: list[str], note: str) -> None:
    t = _vtarget(user, parts)
    if not t.path.is_file():
        raise FileNotFoundError(t.name)
    versions.snapshot(t.space_id, t.space_rel, t.path, by=user["username"], note=note)


def version_remove(user, parts: list[str], vid: int) -> None:
    t = _vtarget(user, parts)
    versions.remove(t.space_id, t.space_rel, vid)


def deleted_files(user, parts: list[str]) -> list[dict]:
    t = _vtarget(user, parts)
    return versions.deleted(t.space_id, t.space_rel)


def deleted_restore(user, parts: list[str], file_id: int) -> str:
    """Bring a deleted file back to its old place. -> path inside the folder"""
    t = _vtarget(user, parts)
    rel, data = versions.deleted_content(t.space_id, t.space_rel, file_id)
    sub = rel[len(t.space_rel) + 1:] if t.space_rel else rel
    segs = [s for s in sub.split("/") if s]
    stem, dot, ext = segs[-1].rpartition(".")
    base = Target(name=t.name, space_id=t.space_id, root=t.root, rel=list(t.rel) + segs, level=t.level, root_rel=t.root_rel)
    n = 1
    while base.path.exists():                      # the name is taken again: do not overwrite anything
        n += 1
        mark = "restored" if n == 2 else f"restored {n - 1}"
        base.rel[-1] = f"{stem or ext} ({mark})" + (f".{ext}" if stem else "")
    _check_quota(base, len(data))
    p = base.path
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(data)
    versions.revive(file_id, base.space_rel, p, by=user["username"])
    return "/".join(base.rel[len(t.rel):])


def deleted_purge(user, parts: list[str], file_id: int) -> None:
    t = _vtarget(user, parts)
    versions.purge_deleted(t.space_id, t.space_rel, file_id)


# ------------------------------------------------------------------ a single share
def resolve_share(user, share_id: str) -> Target:
    """Direct access to a file/folder shared with this user (notebook)."""
    sh = store.get_share(share_id)
    if not sh or not access.share_applies(user, sh):
        raise FileNotFoundError("Share")
    root = store.space_dir(sh["space_id"])
    for seg in [s for s in sh["path"].split("/") if s]:
        root = root / store.safe_segment(seg)
    if not root.exists():
        raise FileNotFoundError("Share")
    return Target(name=sh["name"], space_id=sh["space_id"], root=root, rel=[],
                  level=access.WRITE if sh.get("write") else access.READ, root_rel=sh["path"])
