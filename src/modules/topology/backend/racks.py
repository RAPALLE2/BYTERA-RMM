# racks.py (module "topology") - network closets with racks, devices, ports and cables
# ------------------------------------------------------------------------------------
# "What does port 12 go to?" - the physical side of the network: which device is mounted
# where, which cable goes from which port to which port. Shown in 3D by racks.js.
#
#   GET    /api/topology/racks                    all closets + agents that can be assigned
#   POST   /api/topology/racks                    {name}                 new closet
#   PUT    /api/topology/racks/{id}               closet incl. "rev" -> 409 if somebody was faster
#   DELETE /api/topology/racks/{id}
#   POST   /api/topology/racks/{id}/photos        multipart: file, item?  photo of closet/device
#   GET    /api/topology/racks/{id}/photos/{photo}
#   DELETE /api/topology/racks/{id}/photos/{photo}
#
# data/modules/topology/racks.json:
#   {"closets": [{id, rev, name, location, note,
#      "racks":  [{id, name, units}],
#      "items":  [{id, rack, kind, name, u, h, ports, sfp, agent_id, note, color,
#                  "labels": {"<port>": {label, note, vlan}}}],         u = lowest unit, from below
#      "cables": [{id, a: end, b: end, color, label, type}],
#      "photos": [{id, item, name}]}]}
#   end = {i: item id, p: port, s: "f"|"r"}  (front | rear side of a patch panel)  or  {text: "Room 1.04, socket 3"}
# Photos: storage/topology/<closet>/<photo>.<ext>

import json
import re
import secrets
import shutil
import threading

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel

from app import db
from app.auth import can_access_client, get_current_user, require_perm
from app.paths import MODULES_DATA_DIR, STORAGE_DIR
from app.sockets import sio, state

router = APIRouter(prefix="/api/topology/racks", tags=["topology"])

FILE = MODULES_DATA_DIR / "topology" / "racks.json"
PHOTOS = STORAGE_DIR / "topology"
KINDS = ("switch", "patch", "router", "server", "nas", "ups", "pdu", "shelf", "blank", "other")
_ID = re.compile(r"^[a-z0-9]{1,24}$")
_COLOR = re.compile(r"^#[0-9a-fA-F]{6}$")
_lock = threading.RLock()


def _load() -> dict:
    try:
        data = json.loads(FILE.read_text(encoding="utf-8"))
    except FileNotFoundError:
        data = {}
    data.setdefault("closets", [])
    return data


def _save(data: dict) -> None:
    FILE.parent.mkdir(parents=True, exist_ok=True)
    tmp = FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
    tmp.replace(FILE)


def _find(data: dict, cid: str) -> dict:
    c = next((x for x in data["closets"] if x["id"] == cid), None)
    if c is None:
        raise HTTPException(404, "Closet not found")
    return c


# ------------------------------------------------------------------ clean input
def _s(v, n: int) -> str:
    return str(v or "").strip()[:n]


def _n(v, lo: int, hi: int, default: int) -> int:
    try:
        return max(lo, min(hi, int(v)))
    except (TypeError, ValueError):
        return default


def _id(v) -> str:
    v = str(v or "")
    return v if _ID.match(v) else secrets.token_hex(5)


def _color(v, default: str = "") -> str:
    return v if isinstance(v, str) and _COLOR.match(v) else default


def clean(c: dict) -> dict:
    racks = [{"id": _id(r.get("id")), "name": _s(r.get("name"), 80) or "Rack", "units": _n(r.get("units"), 2, 52, 12)}
             for r in (c.get("racks") or [])[:20] if isinstance(r, dict)]
    size = {r["id"]: r["units"] for r in racks}
    items = []
    for i in (c.get("items") or [])[:600]:
        if not isinstance(i, dict) or i.get("rack") not in size:
            continue
        h = _n(i.get("h"), 1, 20, 1)
        labels = {}
        for k, v in (i.get("labels") or {}).items():
            if str(k).isdigit() and isinstance(v, dict):
                e = {"label": _s(v.get("label"), 80), "note": _s(v.get("note"), 500), "vlan": _s(v.get("vlan"), 40)}
                if any(e.values()):
                    labels[str(int(k))] = e
        items.append({"id": _id(i.get("id")), "rack": i["rack"], "kind": i.get("kind") if i.get("kind") in KINDS else "other",
                      "name": _s(i.get("name"), 80), "h": h, "u": _n(i.get("u"), 1, max(1, size[i["rack"]] - h + 1), 1),
                      "ports": _n(i.get("ports"), 0, 96, 0), "sfp": _n(i.get("sfp"), 0, 32, 0),
                      "agent_id": _s(i.get("agent_id"), 80), "note": _s(i.get("note"), 2000), "color": _color(i.get("color")),
                      "labels": labels})
    by = {i["id"]: i for i in items}
    used: set = set()

    def end(e):
        if not isinstance(e, dict):
            return None
        if e.get("i") in by:
            it = by[e["i"]]
            p = _n(e.get("p"), 0, 999, 0)
            if not 1 <= p <= it["ports"] + it["sfp"]:
                return None
            return {"i": e["i"], "p": p, "s": "r" if it["kind"] == "patch" and e.get("s") == "r" else "f"}
        t = _s(e.get("text"), 160)
        return {"text": t} if t else None
    cables = []
    for k in (c.get("cables") or [])[:4000]:
        if not isinstance(k, dict):
            continue
        a, b = end(k.get("a")), end(k.get("b"))
        if not a or not b or "text" in a or a == b:
            continue
        keys = [(e["i"], e["p"], e["s"]) for e in (a, b) if "i" in e]
        if any(x in used for x in keys):               # one plug per socket
            continue
        used.update(keys)
        cables.append({"id": _id(k.get("id")), "a": a, "b": b, "color": _color(k.get("color"), "#38bdf8"),
                       "label": _s(k.get("label"), 80), "type": _s(k.get("type"), 40)})
    return {"name": _s(c.get("name"), 80) or "Network closet", "location": _s(c.get("location"), 160),
            "note": _s(c.get("note"), 2000), "racks": racks, "items": items, "cables": cables}


# ------------------------------------------------------------------ routes
def _need(user: dict) -> None:
    require_perm(user, "network_scan")


async def _changed(cid: str, rev: int, by: str) -> None:
    await sio.emit("topology:racks", {"id": cid, "rev": rev, "by": by}, namespace="/dashboard")


def _agents(user: dict) -> list[dict]:
    return [{"id": c["id"], "name": c.get("hostname") or c["id"], "ip": c.get("ip") or "", "online": state.is_online(c["id"])}
            for c in db.list_clients() if can_access_client(user, c["id"])]


@router.get("")
def list_racks(user: dict = Depends(get_current_user)):
    _need(user)
    with _lock:
        return {"closets": _load()["closets"], "agents": _agents(user)}


class NameBody(BaseModel):
    name: str = ""


@router.post("")
async def add_closet(body: NameBody, user: dict = Depends(get_current_user)):
    _need(user)
    with _lock:
        data = _load()
        c = {"id": secrets.token_hex(5), "rev": 1, "photos": [],
             **clean({"name": body.name, "racks": [{"id": "r1", "name": "Rack 1", "units": 12}]})}
        data["closets"].append(c)
        _save(data)
    db.add_audit_entry(user["username"], "topology.racks", target=c["name"], details="closet created")
    await _changed(c["id"], 1, "")
    return c


@router.put("/{cid}")
async def save_closet(cid: str, body: dict, user: dict = Depends(get_current_user)):
    _need(user)
    with _lock:
        data = _load()
        c = _find(data, cid)
        if int(body.get("rev") or 0) != c["rev"]:
            raise HTTPException(409, "Somebody else has changed this closet - it was reloaded")
        c.update(clean(body))
        c["rev"] += 1
        ids = {i["id"] for i in c["items"]}
        for p in c.get("photos") or []:                # device removed: its photos stay with the closet
            if p.get("item") and p["item"] not in ids:
                p["item"] = ""
        _save(data)
    await _changed(cid, c["rev"], str(body.get("origin") or "")[:40])
    return c


@router.delete("/{cid}")
async def delete_closet(cid: str, user: dict = Depends(get_current_user)):
    _need(user)
    with _lock:
        data = _load()
        c = _find(data, cid)
        data["closets"].remove(c)
        _save(data)
    shutil.rmtree(PHOTOS / cid, ignore_errors=True)      # cid is one of ours (_find)
    db.add_audit_entry(user["username"], "topology.racks", target=c["name"], details="closet deleted")
    await _changed(cid, 0, "")
    return {"ok": True}


def _ext(data: bytes) -> str | None:
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    if data.startswith(b"\xff\xd8\xff"):
        return "jpg"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp"
    return None


@router.post("/{cid}/photos")
async def add_photo(cid: str, file: UploadFile = File(...), item: str = Form(""), user: dict = Depends(get_current_user)):
    _need(user)
    blob = await file.read(20 * 1024 * 1024 + 1)
    if len(blob) > 20 * 1024 * 1024:
        raise HTTPException(413, "Photo too big (max. 20 MB)")
    ext = _ext(blob)
    if not ext:
        raise HTTPException(400, "Only JPEG, PNG and WebP photos are possible")
    with _lock:
        data = _load()
        c = _find(data, cid)
        if len(c.setdefault("photos", [])) >= 200:
            raise HTTPException(400, "Too many photos in this closet")
        pid = f"{secrets.token_hex(8)}.{ext}"
        (PHOTOS / cid).mkdir(parents=True, exist_ok=True)
        (PHOTOS / cid / pid).write_bytes(blob)
        c["photos"].append({"id": pid, "item": item if any(i["id"] == item for i in c["items"]) else "",
                            "name": _s(file.filename, 120)})
        c["rev"] += 1
        _save(data)
    await _changed(cid, c["rev"], "")
    return c


def _photo(c: dict, pid: str) -> dict:
    p = next((x for x in c.get("photos") or [] if x["id"] == pid), None)
    if p is None:
        raise HTTPException(404, "Photo not found")
    return p


@router.get("/{cid}/photos/{pid}")
def get_photo(cid: str, pid: str, user: dict = Depends(get_current_user)):
    _need(user)
    with _lock:
        _photo(_find(_load(), cid), pid)
    f = PHOTOS / cid / pid
    if not f.is_file():
        raise HTTPException(404, "Photo not found")
    return FileResponse(f, headers={"Cache-Control": "private, max-age=86400"})


@router.delete("/{cid}/photos/{pid}")
async def delete_photo(cid: str, pid: str, user: dict = Depends(get_current_user)):
    _need(user)
    with _lock:
        data = _load()
        c = _find(data, cid)
        c["photos"].remove(_photo(c, pid))
        c["rev"] += 1
        _save(data)
        (PHOTOS / cid / pid).unlink(missing_ok=True)
    await _changed(cid, c["rev"], "")
    return c
