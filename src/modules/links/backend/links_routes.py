"""
links_routes.py (Modul "links") - URL-Shortener & QR-Codes
----------------------------------------------------------
Short links in the style of rmm.url/t (tracking), only:

  * rmm.url/s/<code>   -> 302 to the target, counts CLICKS
  * rmm.url/qr/<code>  -> 302 to the target, counts QR SCANS separately
                          (this path belongs into QR codes that should "run via
                          the RMM" - the target thereby stays changeable
                          afterwards and scans are measurable)

The QR graphic itself is created completely in the browser (frontend/qrcode.js,
bundled locally) - either with the RMM link or directly with the target page
("otherwise straight to the page", then without counting/without depending on the RMM).

Storage: data/modules/links/data.json (no DB schema needed).
Every signed-in user manages THEIR links; admins see all.
"""

from __future__ import annotations

import json
import re
import secrets
import threading
import time
import urllib.parse

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import RedirectResponse
from pydantic import BaseModel

from app import db
from app.auth import get_current_user
from app.paths import MODULES_DATA_DIR

router = APIRouter(tags=["links"])

DIR = MODULES_DATA_DIR / "links"
FILE = DIR / "data.json"
_lock = threading.RLock()

CODE_RE = re.compile(r"^[A-Za-z0-9_-]{2,32}$")
# Without easily confused characters (0/O, 1/l/I) - codes are typed in by hand.
ALPHABET = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789"
RESERVED = {"s", "qr", "t", "api", "dist", "web", "spaces", "docker", "modules", "js", "css", "image"}


def _load() -> dict:
    with _lock:
        try:
            return json.loads(FILE.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return {"links": {}}


def _save(data: dict) -> None:
    with _lock:
        DIR.mkdir(parents=True, exist_ok=True)
        tmp = FILE.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
        tmp.replace(FILE)


def _check_url(url: str) -> str:
    url = (url or "").strip()
    p = urllib.parse.urlparse(url)
    if p.scheme not in ("http", "https") or not p.netloc:
        raise HTTPException(400, "The target must start with http:// or https://")
    if len(url) > 2000:
        raise HTTPException(400, "The target URL is too long")
    return url


def _new_code(links: dict) -> str:
    for length in (5, 6, 7, 8):
        for _ in range(50):
            code = "".join(secrets.choice(ALPHABET) for _ in range(length))
            if code not in links:
                return code
    raise HTTPException(500, "No free code found")


# ------------------------------------------------------------------
# PUBLIC: the actual redirects (without login)
# ------------------------------------------------------------------

def _redirect(code: str, counter: str):
    data = _load()
    link = data["links"].get(code)
    if not link:
        raise HTTPException(404, "Unknown short link")
    link[counter] = int(link.get(counter) or 0) + 1
    link["last_used"] = int(time.time() * 1000)
    _save(data)
    return RedirectResponse(link["url"], status_code=302)


@router.get("/s/{code}")
def short_redirect(code: str):
    """Short link: rmm.url/s/<code> -> target (counts clicks)."""
    return _redirect(code, "clicks")


@router.get("/qr/{code}")
def qr_redirect(code: str):
    """QR path: rmm.url/qr/<code> -> target (counts scans separately from clicks)."""
    return _redirect(code, "qr_scans")


# ------------------------------------------------------------------
# API (signed in): manage links
# ------------------------------------------------------------------

def _public(link: dict, code: str) -> dict:
    return {"code": code, **{k: link.get(k) for k in
            ("url", "name", "created_by", "created_at", "clicks", "qr_scans", "last_used")}}


@router.get("/api/links")
def list_links(user: dict = Depends(get_current_user)):
    data = _load()
    admin = (user or {}).get("role") == "admin"
    out = [_public(l, c) for c, l in data["links"].items()
           if admin or l.get("created_by") == user.get("username")]
    out.sort(key=lambda x: x.get("created_at") or 0, reverse=True)
    return out


class LinkBody(BaseModel):
    url: str
    name: str = ""
    code: str = ""      # optional wished code, otherwise random


@router.post("/api/links")
def create_link(body: LinkBody, user: dict = Depends(get_current_user)):
    url = _check_url(body.url)
    data = _load()
    links = data["links"]
    code = (body.code or "").strip()
    if code:
        if not CODE_RE.fullmatch(code):
            raise HTTPException(400, "Own code: 2-32 characters, only letters/digits/-/_")
        if code.lower() in RESERVED:
            raise HTTPException(400, f"The code “{code}” is reserved")
        if code in links:
            raise HTTPException(409, f"The code “{code}” is already taken")
    else:
        code = _new_code(links)
    links[code] = {
        "url": url, "name": (body.name or "").strip()[:120],
        "created_by": user.get("username"), "created_at": int(time.time() * 1000),
        "clicks": 0, "qr_scans": 0, "last_used": None,
    }
    _save(data)
    db.add_audit_entry(user.get("username"), "links.create", None, f"/s/{code} -> {url}")
    return _public(links[code], code)


class LinkPatch(BaseModel):
    url: str | None = None
    name: str | None = None


@router.patch("/api/links/{code}")
def update_link(code: str, body: LinkPatch, user: dict = Depends(get_current_user)):
    data = _load()
    link = data["links"].get(code)
    if not link:
        raise HTTPException(404, "Unknown short link")
    if link.get("created_by") != user.get("username") and user.get("role") != "admin":
        raise HTTPException(403, "Only the creator (or an admin) may do that")
    if body.url is not None:
        link["url"] = _check_url(body.url)
    if body.name is not None:
        link["name"] = body.name.strip()[:120]
    _save(data)
    return _public(link, code)


@router.delete("/api/links/{code}")
def delete_link(code: str, user: dict = Depends(get_current_user)):
    data = _load()
    link = data["links"].get(code)
    if not link:
        return {"ok": True}
    if link.get("created_by") != user.get("username") and user.get("role") != "admin":
        raise HTTPException(403, "Only the creator (or an admin) may do that")
    del data["links"][code]
    _save(data)
    db.add_audit_entry(user.get("username"), "links.delete", None, f"/s/{code}")
    return {"ok": True}
