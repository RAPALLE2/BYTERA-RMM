"""
tags_routes.py - client TAGS and client GROUPS (Core)
=====================================================
Tags     free labels per client (clients.tags, comma separated). Central list
         with count and colour, rename/delete everywhere, set/remove for many
         clients at once, and usable as a TARGET ("tag:<name>") for
         automations, bulk shell and notification rules.
Groups   a client can be in SEVERAL client groups (in addition to its one
         folder). Every group is its own permission scope ("cg:<id>"): client
         permissions granted there apply to all member clients - per user or
         user group, in the permissions app. Also usable as a target
         ("cgroup:<id>").
"""
from __future__ import annotations

import json
import re

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from app import db
from app.auth import get_current_user, require_perm, user_has_permission, visible_client_ids, can_access_client

router = APIRouter(prefix="/api", tags=["tags"])

_TAG_RE = re.compile(r"^[^,\n\r]{1,40}$")


def _norm(tag: str) -> str:
    return re.sub(r"\s+", " ", str(tag or "")).strip()[:40]


def _colors() -> dict:
    try:
        return json.loads(db.get_setting("tag_colors") or "{}") or {}
    except Exception:
        return {}


def _visible_clients(user: dict) -> list[dict]:
    allc = db.list_clients()
    vis = set(visible_client_ids(user, [c["id"] for c in allc]))
    return [c for c in allc if c["id"] in vis]


# ------------------------------------------------------------------ tags
@router.get("/tags")
def list_tags(user: dict = Depends(get_current_user)):
    counts: dict = {}
    for c in _visible_clients(user):
        for t in db.client_tags(c):
            counts[t] = counts.get(t, 0) + 1
    colors = _colors()
    return {"tags": [{"name": t, "count": n, "color": colors.get(t, "")} for t, n in sorted(counts.items(), key=lambda x: x[0].lower())],
            "manage": user_has_permission(user, "manage_clients")}


class TagEdit(BaseModel):
    new_name: str | None = None
    color: str | None = None


@router.put("/tags/{name}")
def edit_tag(name: str, body: TagEdit, user: dict = Depends(get_current_user)):
    require_perm(user, "manage_clients")
    old = _norm(name)
    colors = _colors()
    if body.color is not None:
        if body.color and not re.fullmatch(r"#[0-9a-fA-F]{6}", body.color):
            raise HTTPException(400, "Colour must look like #22aa88")
        if body.color:
            colors[old] = body.color
        else:
            colors.pop(old, None)
    changed = 0
    if body.new_name is not None:
        new = _norm(body.new_name)
        if not new or not _TAG_RE.match(new):
            raise HTTPException(400, "Tag names: 1-40 characters, no comma")
        for c in db.list_clients():
            tags = db.client_tags(c)
            if old in tags:
                tags = list(dict.fromkeys(new if t == old else t for t in tags))
                db.update_client(c["id"], {"tags": ",".join(tags)})
                changed += 1
        if old in colors:
            colors[new] = colors.pop(old)
        db.rename_target_token(f"tag:{old}", f"tag:{new}")
    db.set_setting("tag_colors", json.dumps(colors))
    db.add_audit_entry(user["username"], "tags.edited", details=f"{old} -> {body.new_name or old} ({changed} clients)")
    return {"ok": True, "clients": changed}


@router.delete("/tags/{name}")
def delete_tag(name: str, user: dict = Depends(get_current_user)):
    require_perm(user, "manage_clients")
    old = _norm(name)
    n = 0
    for c in db.list_clients():
        tags = db.client_tags(c)
        if old in tags:
            db.update_client(c["id"], {"tags": ",".join(t for t in tags if t != old)})
            n += 1
    colors = _colors()
    colors.pop(old, None)
    db.set_setting("tag_colors", json.dumps(colors))
    db.add_audit_entry(user["username"], "tags.deleted", details=f"{old} ({n} clients)")
    return {"ok": True, "clients": n}


class TagAssign(BaseModel):
    tag: str
    client_ids: list[str]
    mode: str = "add"          # add | remove


@router.post("/tags/assign")
def assign_tag(body: TagAssign, user: dict = Depends(get_current_user)):
    tag = _norm(body.tag)
    if not tag or not _TAG_RE.match(tag):
        raise HTTPException(400, "Tag names: 1-40 characters, no comma")
    done = 0
    for cid in dict.fromkeys(body.client_ids):
        if not can_access_client(user, cid) or not user_has_permission(user, "manage_clients", cid):
            continue
        c = db.get_client(cid)
        if not c:
            continue
        tags = db.client_tags(c)
        if body.mode == "remove":
            new = [t for t in tags if t != tag]
        else:
            new = list(dict.fromkeys(tags + [tag]))
        if new != tags:
            db.update_client(cid, {"tags": ",".join(new)})
            done += 1
    db.add_audit_entry(user["username"], "tags.assigned", details=f"{body.mode} {tag}: {done} clients")
    return {"ok": True, "clients": done}


# ------------------------------------------------------------------ client groups
class GroupBody(BaseModel):
    name: str
    color: str = ""
    note: str = ""


class MembersBody(BaseModel):
    client_ids: list[str]


@router.get("/client-groups")
def list_groups(user: dict = Depends(get_current_user)):
    vis = {c["id"] for c in _visible_clients(user)}
    out = []
    for g in db.list_client_groups():
        members = [m for m in db.client_group_members(g["id"]) if m in vis]
        out.append({**g, "members": members})
    return {"groups": out, "manage": user_has_permission(user, "manage_clients")}


@router.post("/client-groups")
def create_group(body: GroupBody, user: dict = Depends(get_current_user)):
    require_perm(user, "manage_clients")
    if not _norm(body.name):
        raise HTTPException(400, "Please enter a name")
    g = db.create_client_group(_norm(body.name)[:60], body.color[:9], body.note[:300])
    db.add_audit_entry(user["username"], "client_group.created", details=g["name"])
    return g


@router.put("/client-groups/{gid}")
def edit_group(gid: str, body: GroupBody, user: dict = Depends(get_current_user)):
    require_perm(user, "manage_clients")
    if not db.get_client_group(gid):
        raise HTTPException(404, "Group not found")
    return db.update_client_group(gid, _norm(body.name)[:60], body.color[:9], body.note[:300])


@router.delete("/client-groups/{gid}")
def delete_group(gid: str, user: dict = Depends(get_current_user)):
    require_perm(user, "manage_clients")
    g = db.get_client_group(gid)
    if not g:
        raise HTTPException(404, "Group not found")
    db.delete_client_group(gid)
    db.add_audit_entry(user["username"], "client_group.deleted", details=g["name"])
    return {"ok": True}


@router.put("/client-groups/{gid}/members")
def set_members(gid: str, body: MembersBody, user: dict = Depends(get_current_user)):
    require_perm(user, "manage_clients")
    if not db.get_client_group(gid):
        raise HTTPException(404, "Group not found")
    vis = {c["id"] for c in _visible_clients(user)}
    # only clients the user can see are changed; hidden members stay
    keep_hidden = [m for m in db.client_group_members(gid) if m not in vis]
    new = [c for c in dict.fromkeys(body.client_ids) if c in vis]
    db.set_client_group_members(gid, keep_hidden + new)
    db.add_audit_entry(user["username"], "client_group.members", target=gid, details=f"{len(new)} clients")
    return {"ok": True, "members": new}


# ------------------------------------------------------------------ targets
@router.get("/targets")
def targets(user: dict = Depends(get_current_user)):
    """For target pickers: tags and client groups with their (visible) clients."""
    vis = _visible_clients(user)
    tags: dict = {}
    for c in vis:
        for t in db.client_tags(c):
            tags.setdefault(t, []).append(c["id"])
    vset = {c["id"] for c in vis}
    groups = [{"id": g["id"], "name": g["name"], "color": g.get("color") or "",
               "clients": [m for m in db.client_group_members(g["id"]) if m in vset]} for g in db.list_client_groups()]
    colors = _colors()
    return {"tags": [{"token": f"tag:{t}", "name": t, "color": colors.get(t, ""), "clients": ids} for t, ids in sorted(tags.items())],
            "groups": [{"token": f"cgroup:{g['id']}", **g} for g in groups]}
