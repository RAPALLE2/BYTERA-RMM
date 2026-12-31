# browser_routes.py (Modul "browser") - REST + Wisp
# ------------------------------------------------
# The browser runs completely in the dashboard (Scramjet: service worker + iframe,
# see frontend/browserhost/). The backend only does two things:
#   1. manage data (bookmarks, history, settings, open tabs)
#   2. pass TCP on (Wisp, wisp.py) - directly or via an agent (VPN module).
# No Chromium, no image stream, no key presses via the backend any more.
#
#   GET    /api/browser/status                  rights, mode (isolated / same origin), statistics
#   GET    /api/browser/frame?network=&parent=  address of the host page for a tab (+ ticket)
#   POST   /api/browser/restart                 close all Wisp connections of the user ("Restart browser")
#   GET    /api/browser/networks                networks (direct + agent accesses from the VPN module)
#   GET    /api/browser/bookmarks               bookmarks {items, folders}
#   POST   /api/browser/bookmarks               {title, url, folder}
#   PUT    /api/browser/bookmarks/{bid}         {title, url, folder, index}
#   DELETE /api/browser/bookmarks/{bid}
#   POST   /api/browser/folders                 {name}
#   DELETE /api/browser/folders/{name}
#   GET    /api/browser/history?q=              history
#   POST   /api/browser/history                 {url, title}  entry (reported by the dashboard)
#   DELETE /api/browser/history                 delete the history
#   GET    /api/browser/settings                home page, search engine, restore, default network
#   PUT    /api/browser/settings
#   GET    /api/browser/session                 open tabs (restore)
#   PUT    /api/browser/session                 {tabs:[{url,title,network}], active}
#   DELETE /api/browser/cookies                 delete old server cookies (the new ones live in the browser)
#   WS     /api/browser/wisp/?t=<ticket>        Wisp (same origin; isolated: wss://bx-sj…/wisp/)
from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Query, WebSocket
from pydantic import BaseModel

from app.auth import get_current_user, user_has_permission, is_super_admin

from . import netsel, sandbox, store, wisp

router = APIRouter(prefix="/api/browser", tags=["browser"])


def _perm(user) -> bool:
    return is_super_admin(user) or user_has_permission(user, "use_browser")


def _need(user):
    if not _perm(user):
        raise HTTPException(403, "Missing permission: use the web browser")


# ------------------------------------------------------------------ status / host page
@router.get("/status")
async def status(user: dict = Depends(get_current_user)):
    return {"ready": True, "may_use": _perm(user), "engine": "scramjet",
            "isolated": sandbox.isolated(),
            "stats": wisp.stats() if is_super_admin(user) else None}


@router.get("/frame")
def frame(network: str = "direct", parent: str = Query("", max_length=300),
          user: dict = Depends(get_current_user)):
    """Where a tab's iframe points to, with a fresh ticket for the Wisp connection."""
    _need(user)
    network = network or "direct"
    if not netsel.valid(user, network):
        raise HTTPException(400, "Unknown network or no access")
    tok = sandbox.ticket(user["id"], network)
    if sandbox.isolated():
        origin = sandbox.origin_for(network, parent)
        wisp_url = origin.replace("http", "ws", 1) + "/wisp/?t=" + tok
    else:
        origin = ""                       # = the dashboard's own origin
        wisp_url = "/api/browser/wisp/?t=" + tok
    return {"origin": origin, "path": "/browserhost/index.html", "ticket": tok, "wisp": wisp_url,
            "isolated": sandbox.isolated(), "network": network, "ttl": sandbox.TICKET_TTL}


@router.websocket("/wisp/")
@router.websocket("/wisp")
async def wisp_ws(websocket: WebSocket, t: str = ""):
    if sandbox.isolated():
        # isolated mode: pages must not talk Wisp on the dashboard origin
        await websocket.accept()
        await websocket.close(code=4403, reason="use the isolated browser hostname")
        return
    await sandbox.serve_wisp(websocket, t)


@router.post("/restart")
async def restart(user: dict = Depends(get_current_user)):
    """"Restart browser": drop all Wisp connections of this user, the client reconnects."""
    _need(user)
    return {"ok": True, "closed": await wisp.close_user(user["id"])}


@router.get("/networks")
def networks(user: dict = Depends(get_current_user)):
    _need(user)
    return {"networks": netsel.list_for(user), "isolated": sandbox.isolated()}


# ------------------------------------------------------------------ bookmarks
class BmBody(BaseModel):
    title: str = ""
    url: str = ""
    folder: str | None = None
    index: int | None = None
    network: str | None = None      # browser network (direct / agent:<id> / client:<id>), "" = current tab


@router.get("/bookmarks")
def list_bm(user: dict = Depends(get_current_user)):
    _need(user)
    return store.bookmarks(user["id"])


@router.post("/bookmarks")
def add_bm(body: BmBody, user: dict = Depends(get_current_user)):
    _need(user)
    if not body.url.strip():
        raise HTTPException(400, "Address is missing")
    return store.add_bookmark(user["id"], body.title, body.url.strip(), body.folder or "toolbar",
                              body.network or "")


@router.put("/bookmarks/{bid}")
def edit_bm(bid: str, body: BmBody, user: dict = Depends(get_current_user)):
    _need(user)
    b = store.edit_bookmark(user["id"], bid, title=body.title or None, url=body.url or None,
                            folder=body.folder, index=body.index, network=body.network)
    if not b:
        raise HTTPException(404, "Bookmark not found")
    return b


@router.delete("/bookmarks/{bid}")
def del_bm(bid: str, user: dict = Depends(get_current_user)):
    _need(user)
    store.delete_bookmark(user["id"], bid)
    return {"ok": True}


class FolderBody(BaseModel):
    name: str


@router.post("/folders")
def add_folder(body: FolderBody, user: dict = Depends(get_current_user)):
    _need(user)
    return store.add_folder(user["id"], body.name)


@router.delete("/folders/{name}")
def del_folder(name: str, user: dict = Depends(get_current_user)):
    _need(user)
    return store.delete_folder(user["id"], name)


# ------------------------------------------------------------------ history / settings / cookies
@router.get("/history")
def history(q: str = "", limit: int = 200, user: dict = Depends(get_current_user)):
    _need(user)
    return {"history": store.history(user["id"], q, min(max(limit, 1), 1000))}


class HistBody(BaseModel):
    url: str
    title: str = ""


@router.delete("/history")
def clear_history(user: dict = Depends(get_current_user)):
    _need(user)
    store.clear_history(user["id"])
    return {"ok": True}


class SettingsBody(BaseModel):
    engine: str | None = None
    homepage: str | None = None
    search: str | None = None
    restore: bool | None = None
    default_network: str | None = None
    cert_exceptions: list[str] | None = None
    downloads: str | None = None


@router.get("/settings")
def get_settings(user: dict = Depends(get_current_user)):
    _need(user)
    return {"settings": store.settings(user["id"]), "isolated": sandbox.isolated(),
            "engines": [{"id": k, "name": v[0], "url": v[1]} for k, v in store.SEARCH_ENGINES.items()]}


@router.put("/settings")
def put_settings(body: SettingsBody, user: dict = Depends(get_current_user)):
    _need(user)
    ch = body.model_dump(exclude_none=True) if hasattr(body, "model_dump") else body.dict(exclude_none=True)
    if "default_network" in ch and not netsel.valid(user, ch["default_network"]):
        raise HTTPException(400, "Unknown network")
    return {"settings": store.save_settings(user["id"], ch)}


@router.post("/history")
def add_history(body: HistBody, user: dict = Depends(get_current_user)):
    _need(user)
    url = body.url.strip()
    if url.startswith(("http://", "https://")):
        store.add_history(user["id"], url[:4000], (body.title or "")[:300])
    return {"ok": True}


class SessionBody(BaseModel):
    tabs: list[dict] = []
    active: int = 0


@router.get("/session")
def get_session(user: dict = Depends(get_current_user)):
    _need(user)
    return store.load_session(user["id"])


@router.put("/session")
def put_session(body: SessionBody, user: dict = Depends(get_current_user)):
    _need(user)
    tabs = []
    for t in body.tabs[:50]:
        url = str(t.get("url") or "")[:4000]
        if not (url.startswith(("http://", "https://")) or url == "about:newtab"):
            continue
        tabs.append({"url": url, "title": str(t.get("title") or "")[:300],
                     "network": str(t.get("network") or "direct")[:80]})
    store.save_session(user["id"], tabs, max(0, min(body.active, len(tabs) - 1)))
    return {"ok": True}


@router.delete("/cookies")
async def clear_cookies(user: dict = Depends(get_current_user)):
    _need(user)
    store.clear_cookies(user["id"])          # leftovers of the old server browser
    return {"ok": True}
