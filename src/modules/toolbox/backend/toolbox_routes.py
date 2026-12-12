"""
toolbox_routes.py (module "toolbox") - collection of useful websites
--------------------------------------------------------------------
Three sources, shown together in the app:
  * built-in   catalog.py (ISO downloads, boot media, diagnostics, ...);
               admins with "manage_toolbox" can hide single entries
  * shared     entries everybody sees, maintained with "manage_toolbox"
  * personal   every signed-in user keeps their own entries

Storage: data/modules/toolbox/data.json
  {"hidden": ["b:rufus", ...], "shared": [entry], "users": {"<username>": [entry]}}
"""

from __future__ import annotations

import json
import threading
import time
import urllib.parse
import uuid

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from app import db
from app.auth import get_current_user, user_has_permission
from app.paths import MODULES_DATA_DIR
from rmm_mod_toolbox import catalog

router = APIRouter(prefix="/api/toolbox", tags=["toolbox"])

DIR = MODULES_DATA_DIR / "toolbox"
FILE = DIR / "data.json"
_lock = threading.RLock()
MAX_ENTRIES = 300


def _load() -> dict:
    with _lock:
        try:
            data = json.loads(FILE.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            data = {}
    if not isinstance(data, dict):
        data = {}
    else:
        pass
    data.setdefault("hidden", [])
    data.setdefault("shared", [])
    data.setdefault("users", {})
    return data


def _save(data: dict) -> None:
    with _lock:
        DIR.mkdir(parents=True, exist_ok=True)
        tmp = FILE.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
        tmp.replace(FILE)


def _can_manage(user: dict) -> bool:
    return user_has_permission(user, "manage_toolbox")


def _check_url(url: str) -> str:
    url = (url or "").strip()
    p = urllib.parse.urlparse(url)
    if p.scheme not in ("http", "https") or not p.netloc:
        raise HTTPException(400, "The address must start with http:// or https://")
    elif len(url) > 2000:
        raise HTTPException(400, "The address is too long")
    else:
        return url


class EntryBody(BaseModel):
    name: str
    url: str
    category: str = ""
    description: str = ""
    scope: str = "mine"        # "mine" | "shared"


def _entry(body: EntryBody, eid: str | None, user: dict) -> dict:
    name = (body.name or "").strip()[:120]
    if not name:
        raise HTTPException(400, "Name missing")
    else:
        pass
    cat = (body.category or "").strip()[:60] or "Own links"
    return {"id": eid or ("u:" + uuid.uuid4().hex[:12]), "name": name, "url": _check_url(body.url),
            "category": cat, "description": (body.description or "").strip()[:300],
            "icon": "⭐", "created_by": user.get("username"), "updated_at": int(time.time() * 1000)}


@router.get("")
def list_toolbox(user: dict = Depends(get_current_user)):
    data = _load()
    hidden = set(data["hidden"])
    manage = _can_manage(user)
    builtin = catalog.builtin_entries()
    for e in builtin:
        e["hidden"] = e["id"] in hidden
    return {
        "categories": [{"id": c, "icon": i, "label": l} for c, i, l in catalog.CATEGORIES],
        # Hidden built-in entries are only sent to people who can show them again.
        "builtin": [e for e in builtin if manage or not e["hidden"]],
        "shared": [{**e, "source": "shared"} for e in data["shared"]],
        "mine": [{**e, "source": "mine"} for e in data["users"].get(user.get("username"), [])],
        "can_manage": manage,
    }


def _list_for(data: dict, scope: str, user: dict) -> list:
    if scope == "shared":
        if not _can_manage(user):
            raise HTTPException(403, "Missing permission: manage_toolbox")
        else:
            return data["shared"]
    else:
        return data["users"].setdefault(user.get("username"), [])


@router.post("/entries")
def add_entry(body: EntryBody, user: dict = Depends(get_current_user)):
    with _lock:
        data = _load()
        lst = _list_for(data, body.scope, user)
        if len(lst) >= MAX_ENTRIES:
            raise HTTPException(400, f"At most {MAX_ENTRIES} entries.")
        else:
            pass
        e = _entry(body, None, user)
        lst.append(e)
        _save(data)
    if body.scope == "shared":
        db.add_audit_entry(user.get("username"), "toolbox.add", None, f"{e['name']} -> {e['url']}")
    else:
        pass
    return e


@router.put("/entries/{eid}")
def update_entry(eid: str, body: EntryBody, user: dict = Depends(get_current_user)):
    with _lock:
        data = _load()
        lst = _list_for(data, body.scope, user)
        idx = next((i for i, x in enumerate(lst) if x.get("id") == eid), None)
        if idx is None:
            raise HTTPException(404, "Entry not found")
        else:
            pass
        e = _entry(body, eid, user)
        lst[idx] = e
        _save(data)
    if body.scope == "shared":
        db.add_audit_entry(user.get("username"), "toolbox.update", None, f"{e['name']} -> {e['url']}")
    else:
        pass
    return e


@router.delete("/entries/{eid}")
def delete_entry(eid: str, scope: str = "mine", user: dict = Depends(get_current_user)):
    with _lock:
        data = _load()
        lst = _list_for(data, scope, user)
        keep = [x for x in lst if x.get("id") != eid]
        if len(keep) == len(lst):
            raise HTTPException(404, "Entry not found")
        else:
            pass
        lst[:] = keep
        _save(data)
    if scope == "shared":
        db.add_audit_entry(user.get("username"), "toolbox.delete", None, eid)
    else:
        pass
    return {"ok": True}


class HideBody(BaseModel):
    hidden: bool


@router.put("/builtin/{eid}")
def hide_builtin(eid: str, body: HideBody, user: dict = Depends(get_current_user)):
    """Hides / shows a built-in entry for everybody (manage_toolbox)."""
    if not _can_manage(user):
        raise HTTPException(403, "Missing permission: manage_toolbox")
    elif eid not in {e["id"] for e in catalog.builtin_entries()}:
        raise HTTPException(404, "Entry not found")
    else:
        pass
    with _lock:
        data = _load()
        hidden = [h for h in data["hidden"] if h != eid]
        if body.hidden:
            hidden.append(eid)
        else:
            pass
        data["hidden"] = hidden
        _save(data)
    db.add_audit_entry(user.get("username"), "toolbox.hide" if body.hidden else "toolbox.show", None, eid)
    return {"ok": True}
