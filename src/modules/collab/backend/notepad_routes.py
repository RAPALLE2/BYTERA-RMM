# notepad_routes.py (Modul "collab", Teilfunktion "notepad")
# ---------------------------------------------------------
# Notebook - the notes are files in your own space (module "spaces"):
#
#   My space/Notes/Scratch/<title>.md     temporary notes
#   My space/Notes/<folder>/<title>.md    permanently saved notes
#   My space/Notes/<folder>/<title>.html  documents (formatted text, images, drawings)
#   My space/Notes/.media/                images and drawings of the documents
#
# Notes can be shared with users/groups (shares of the module "spaces"); everybody can
# write at the same time, changes are merged (notes_merge.py). A shared note has the id
# "share:<share id>" for the recipient.
#
# That way they are also reachable in the explorer and via relay (network drive).
# "Clean up" only empties the scratch folder. The file name follows the title.
#
# API (unchanged for notepad.js; id = path relative to "Notes"):
#   GET    /api/collab/notepad                  {folders, notes}
#   POST   /api/collab/notepad/notes            {title, text, folder_id}
#   PATCH  /api/collab/notepad/notes/{id}       {title?, text?, folder_id?}  -> note (the id can change!)
#          with base (rev the text is based on) the text is merged with changes of others;
#          409 "need-base": the backend no longer knows the rev -> send base_text along
#   GET    /api/collab/notepad/live?id=&rev=    new state (if any) + who else is in the note
#   POST   /api/collab/notepad/media            multipart: note, file, draw? -> {name}
#   GET    /api/collab/notepad/media/{name}?note=     image (name.json = strokes of a drawing)
#   DELETE /api/collab/notepad/notes/{id}
#   POST   /api/collab/notepad/clean
#   POST   /api/collab/notepad/folders          {name}
#   PATCH  /api/collab/notepad/folders/{id}     {name}
#   DELETE /api/collab/notepad/folders/{id}     notes in it become temporary again
#
# Right: "Use own space" (get_user_space).

import json
import re
import threading
import time
import uuid
from pathlib import Path

from fastapi import APIRouter, Depends, File, Form, HTTPException, Response, UploadFile
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel

from app import modules
from app.auth import get_current_user
from app.paths import MODULES_DATA_DIR

from . import notes_merge

router = APIRouter(prefix="/api/collab/notepad", tags=["notepad"])

MY = "My space"
NOTES = "Notes"
TEMP = "Scratch"
# Folder names of the German version - renamed once on first access.
_OLD_NOTES, _OLD_TEMP = "Notizen", "Schmierzettel"
DOC = ".html"
EXTS = (".md", ".txt", DOC)
# First line of a document file. Only .html files that start with it are notes - other
# HTML files somebody puts into the folder are left alone.
DOC_HEAD = '<!doctype html><meta charset="utf-8"><!-- BYTERA note -->'
MEDIA = ".media"
MAX_TEXT = 2_000_000
MAX_IMAGE = 25 * 1024 * 1024
_MEDIA_NAME = re.compile(r"^[0-9a-f]{32}\.(png|jpg|gif|webp)(\.json)?$")
_save_lock = threading.RLock()
_BAD = '\\/:*?"<>|\x00'


def _sp():
    vfs = modules.use("spaces", "vfs") if modules.is_enabled("spaces") else None
    if vfs is None:
        raise HTTPException(409, "The notebook needs the module “Spaces”.")
    return vfs


def _root(user) -> Path:
    """My space/Notes (+ Scratch) - checks the right and creates the folders."""
    vfs = _sp()
    try:
        _rename_legacy(vfs, user)
        vfs.mkdir(user, [MY, NOTES, TEMP])
        root = vfs.resolve(user, [MY, NOTES]).path
    except PermissionError as e:
        raise HTTPException(403, str(e))
    _migrate_json(user, root)
    return root


def _rename_legacy(vfs, user) -> None:
    """Notizen/Schmierzettel (German version) -> Notes/Scratch, once."""
    try:
        base = vfs.resolve(user, [MY]).path
        old, new = base / _OLD_NOTES, base / NOTES
        if old.is_dir() and not new.exists():
            old.rename(new)
        if (new / _OLD_TEMP).is_dir() and not (new / TEMP).exists():
            (new / _OLD_TEMP).rename(new / TEMP)
    except (OSError, PermissionError, FileNotFoundError):
        pass


def _clean_name(name: str, fallback: str) -> str:
    n = "".join("_" if c in _BAD else c for c in (name or "")).strip().strip(".")
    return (n or fallback)[:120]


def _note_path(root: Path, note_id: str) -> Path:
    parts = [p for p in note_id.split("/") if p]
    if len(parts) != 2 or any(p in (".", "..") for p in parts) or not parts[1].lower().endswith(EXTS):
        raise HTTPException(400, "Invalid note")
    p = root / parts[0] / parts[1]
    try:
        p.resolve().relative_to(root.resolve())
    except ValueError:
        raise HTTPException(400, "Invalid note")
    return p


def _folder_dir(root: Path, folder_id: str | None) -> Path:
    name = folder_id or TEMP
    if name in (".", "..") or any(c in name for c in _BAD):
        raise HTTPException(400, "Invalid folder")
    d = root / name
    if folder_id and not d.is_dir():
        raise HTTPException(404, "Folder not found")
    return d


def _unique(d: Path, stem: str, ext: str = ".md", keep: Path | None = None) -> Path:
    p, i = d / f"{stem}{ext}", 2
    while p.exists() and p != keep:
        p, i = d / f"{stem} ({i}){ext}", i + 1
    return p


def _read(p: Path) -> str:
    try:
        text = p.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""
    if p.suffix.lower() == DOC and text.startswith(DOC_HEAD):
        text = text[len(DOC_HEAD):].lstrip("\r\n")
    return text


def _is_note(p: Path) -> bool:
    if not p.is_file() or p.suffix.lower() not in EXTS:
        return False
    if p.suffix.lower() == DOC:
        try:
            with p.open(encoding="utf-8", errors="replace") as f:
                return f.read(len(DOC_HEAD)) == DOC_HEAD
        except OSError:
            return False
    return True


def _note(root: Path, p: Path, shared: set | None = None) -> dict:
    st = p.stat()
    folder = p.parent.name
    text = _read(p)
    return {"id": f"{folder}/{p.name}", "title": p.stem, "text": text,
            "kind": "doc" if p.suffix.lower() == DOC else "text", "rev": notes_merge.remember(text),
            "own": True, "writable": True, "shared": f"{NOTES}/{folder}/{p.name}" in (shared or ()),
            "folder_id": None if folder == TEMP else folder,
            "created": int(getattr(st, "st_birthtime", st.st_ctime) * 1000), "updated": int(st.st_mtime * 1000)}


def _shared_paths(user) -> set:
    """Paths of my notes that are shared with somebody."""
    store = modules.use("spaces", "store")
    sid = store.personal_id(user["id"])
    return {s["path"] for s in store.list_shares() if s["space_id"] == sid and s["kind"] == "users"}


def _shared_target(user, note_id: str):
    """Note of somebody else ("share:<id>") -> (target, share)."""
    try:
        t = _sp().resolve_share(user, note_id[6:])
    except (FileNotFoundError, PermissionError):
        raise HTTPException(404, "This note is no longer shared with you")
    if not t.root_rel.startswith(NOTES + "/") or not _is_note(t.path):
        raise HTTPException(404, "Note not found")
    return t


def _shared_note(user, sh: dict) -> dict | None:
    try:
        t = _shared_target(user, "share:" + sh["id"])
    except HTTPException:
        return None
    p = t.path
    n = _note(p.parent.parent, p)
    n.update(id="share:" + sh["id"], own=False, writable=bool(sh.get("write")), shared=True, folder_id=None,
             owner=_sp()._user_label(sh["owner"]))
    return n


def _write(user, root: Path, p: Path, text: str) -> None:
    """Write through the spaces module (quota, versions)."""
    rel = p.relative_to(root).parts
    try:
        _write_target(user, _sp().resolve(user, [MY, NOTES, *rel]), text)
    except PermissionError as e:
        raise HTTPException(403, str(e))


def _write_target(user, t, text: str) -> None:
    if len(text) > MAX_TEXT:
        raise HTTPException(413, "The note is too long")
    if t.path.suffix.lower() == DOC:
        text = DOC_HEAD + "\n" + text
    try:
        _sp().write_target(user, t, text.encode("utf-8"), autosave=True)
    except PermissionError as e:
        raise HTTPException(403, str(e))


def _move(user, root: Path, src: Path, dst: Path) -> None:
    """Through the spaces module: shares and versions move along."""
    try:
        _sp().move(user, [MY, NOTES, *src.relative_to(root).parts], [MY, NOTES, *dst.relative_to(root).parts])
    except PermissionError as e:
        raise HTTPException(403, str(e))
    except FileExistsError:
        raise HTTPException(409, "This name is already taken")


def _delete(user, root: Path, p: Path) -> None:
    try:
        _sp().delete(user, [MY, NOTES, *p.relative_to(root).parts])
    except PermissionError as e:
        raise HTTPException(403, str(e))
    except FileNotFoundError:
        pass


def _save_text(user, t, fields: dict) -> dict:
    """Save the text; merges with changes of others. sent = rev of what the browser sent."""
    mine = fields["text"] or ""
    with _save_lock:
        now = _read(t.path)
        base_rev = fields.get("base")
        if base_rev and base_rev != notes_merge.rev(now):
            base = notes_merge.recall(base_rev)
            if base is None:
                base = fields.get("base_text")
            if base is None:
                raise HTTPException(409, "need-base")
            final = notes_merge.merge(base, mine, now)
        else:
            final = mine
        sent = notes_merge.remember(mine)       # the next save of this browser may build on it
        if final != now:
            _write_target(user, t, final)
    return {"merged": final != mine, "sent": sent}


def _migrate_json(user, root: Path) -> None:
    """Convert notes of the previous version (JSON per user) into files once."""
    old = MODULES_DATA_DIR / "collab" / "notepad" / f"{''.join(c for c in str(user['id']) if c.isalnum() or c in '-_')}.json"
    if not old.exists():
        return
    try:
        data = json.loads(old.read_text(encoding="utf-8"))
        names = {f["id"]: _clean_name(f.get("name", ""), "Folder") for f in data.get("folders", [])}
        for n in names.values():
            (root / n).mkdir(parents=True, exist_ok=True)
        for n in data.get("notes", []):
            d = root / (names.get(n.get("folder_id")) or TEMP)
            d.mkdir(parents=True, exist_ok=True)
            title = _clean_name(n.get("title") or (n.get("text") or "").split("\n")[0][:60], "Note")
            _unique(d, title).write_text(n.get("text") or "", encoding="utf-8")
        old.rename(old.with_suffix(".migrated"))
        print(f"[collab] notebook of {user['username']} moved into the space")
    except Exception as exc:
        print(f"[collab] notebook migration failed ({exc})")


class NoteBody(BaseModel):
    title: str | None = None
    text: str | None = None
    folder_id: str | None = None
    kind: str | None = None            # create: "doc" (formatted) | "text"
    base: str | None = None            # rev the text is based on
    base_text: str | None = None


class FolderBody(BaseModel):
    name: str


@router.get("")
def get_all(user: dict = Depends(get_current_user)):
    root = _root(user)
    folders, notes, shared = [], [], _shared_paths(user)
    for d in sorted(root.iterdir(), key=lambda x: x.name.lower()):
        if not d.is_dir() or d.name.startswith("."):
            continue
        if d.name != TEMP:
            folders.append({"id": d.name, "name": d.name})
        for f in d.iterdir():
            if _is_note(f):
                notes.append(_note(root, f, shared))
    store, access = modules.use("spaces", "store"), modules.use("spaces", "access")
    gids = access.group_ids(user)
    for sh in store.list_shares():
        if (sh["owner"] != user["id"] and sh["path"].startswith(NOTES + "/")
                and access.share_applies(user, sh, gids)):
            n = _shared_note(user, sh)
            if n:
                notes.append(n)
    notes.sort(key=lambda n: n["updated"], reverse=True)
    return {"folders": folders, "notes": notes, "location": f"{MY}/{NOTES}",
            "space_id": store.personal_id(user["id"])}


@router.post("/notes")
def create_note(body: NoteBody, user: dict = Depends(get_current_user)):
    root = _root(user)
    d = _folder_dir(root, body.folder_id)
    title = _clean_name(body.title or "", "Note " + time.strftime("%Y-%m-%d %H.%M.%S"))
    p = _unique(d, title, DOC if body.kind == "doc" else ".md")
    _write(user, root, p, body.text or "")
    return _note(root, p)


@router.patch("/notes/{note_id:path}")
def update_note(note_id: str, body: NoteBody, user: dict = Depends(get_current_user)):
    fields = body.model_dump(exclude_unset=True)
    if note_id.startswith("share:"):
        t = _shared_target(user, note_id)
        if t.level < modules.use("spaces", "access").WRITE:
            raise HTTPException(403, "You may only read this note")
        extra = _save_text(user, t, fields) if "text" in fields else {}
        store = modules.use("spaces", "store")
        return {**_shared_note(user, store.get_share(note_id[6:])), **extra}
    root = _root(user)
    p = _note_path(root, note_id)
    if not p.is_file():
        raise HTTPException(404, "Note not found")
    extra = {}
    if "text" in fields:
        extra = _save_text(user, _sp().resolve(user, [MY, NOTES, *p.relative_to(root).parts]), fields)
    target_dir = _folder_dir(root, fields["folder_id"]) if "folder_id" in fields else p.parent
    stem = p.stem
    if "title" in fields and (fields["title"] or "").strip():
        stem = _clean_name(fields["title"], p.stem)
    if target_dir != p.parent or stem != p.stem:
        new = _unique(target_dir, stem, p.suffix, keep=p)
        if new != p:
            _move(user, root, p, new)
            p = new
    return {**_note(root, p, _shared_paths(user)), **extra}


@router.delete("/notes/{note_id:path}")
def delete_note(note_id: str, user: dict = Depends(get_current_user)):
    if note_id.startswith("share:"):
        raise HTTPException(403, "Only the owner can delete the note")
    root = _root(user)
    p = _note_path(root, note_id)
    if p.is_file():
        _delete(user, root, p)
        _gc_media(root)
    return {"ok": True}


# ------------------------------------------------------------------ working together
def _open(user, note_id: str):
    """-> (target, root of the notes of the owner) for own and shared notes."""
    if note_id.startswith("share:"):
        t = _shared_target(user, note_id)
        return t, modules.use("spaces", "store").space_dir(t.space_id) / NOTES
    root = _root(user)
    p = _note_path(root, note_id)
    if not p.is_file():
        raise HTTPException(404, "Note not found")
    return _sp().resolve(user, [MY, NOTES, *p.relative_to(root).parts]), root


@router.get("/live")
def live(id: str, rev: str = "", user: dict = Depends(get_current_user)):
    t, _ = _open(user, id)
    text = _read(t.path)
    now = notes_merge.remember(text)
    out = {"rev": now, "title": t.path.stem, "users": notes_merge.present(str(t.path), user),
           "writable": t.level >= modules.use("spaces", "access").WRITE}
    if now != rev:
        out["text"] = text
    return out


# ------------------------------------------------------------------ images + drawings
def _image_ext(data: bytes) -> str | None:
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    if data.startswith(b"\xff\xd8\xff"):
        return "jpg"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return "gif"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp"
    return None


def _add_media(user, note_id: str, data: bytes, draw: str) -> dict:
    t, root = _open(user, note_id)
    vfs = _sp()
    ext = _image_ext(data)
    if not ext:
        raise HTTPException(400, "Only PNG, JPEG, GIF and WebP images are possible")
    if draw:
        try:
            json.loads(draw)
        except ValueError:
            raise HTTPException(400, "Invalid drawing")
    name = f"{uuid.uuid4().hex}.{ext}"
    for fn, blob in ((name, data), (name + ".json", draw.encode("utf-8"))):
        if not blob:
            continue
        m = vfs.Target(name=fn, space_id=t.space_id, root=root, rel=[MEDIA, fn], level=t.level, root_rel=NOTES)
        try:
            vfs.write_target(user, m, blob)
        except PermissionError as e:
            raise HTTPException(403, str(e))
    return {"name": name}


@router.post("/media")
async def add_media(note: str = Form(...), file: UploadFile = File(...), draw: str = Form(""),
                    user: dict = Depends(get_current_user)):
    data = await file.read(MAX_IMAGE + 1)
    if len(data) > MAX_IMAGE or len(draw) > MAX_IMAGE:
        raise HTTPException(413, "Image too big (max. 25 MB)")
    return await run_in_threadpool(_add_media, user, note, data, draw)


@router.get("/media/{name}")
def get_media(name: str, note: str, user: dict = Depends(get_current_user)):
    if not _MEDIA_NAME.match(name):
        raise HTTPException(400, "Invalid name")
    t, root = _open(user, note)
    # Only images that are really in this note - a shared note does not open the
    # images of the other notes of the owner.
    p = root / MEDIA / name
    if name.removesuffix(".json") not in _read(t.path) or not p.is_file():
        raise HTTPException(404, "Image not found")
    mt = "application/json" if name.endswith(".json") else {"jpg": "image/jpeg"}.get(p.suffix[1:], "image/" + p.suffix[1:])
    return Response(p.read_bytes(), media_type=mt, headers={"Cache-Control": "private, max-age=86400"})


def _gc_media(root: Path) -> None:
    """Images no note uses any more - only after 90 days, because old versions may need them."""
    d = root / MEDIA
    if not d.is_dir():
        return
    limit = time.time() - 90 * 86400
    old = [f for f in d.iterdir() if f.is_file() and f.stat().st_mtime < limit]
    if not old:
        return
    texts = "".join(_read(f) for f in root.glob("*/*" + DOC))
    for f in old:
        if f.name.removesuffix(".json") not in texts:
            f.unlink(missing_ok=True)


@router.post("/clean")
def clean(user: dict = Depends(get_current_user)):
    """Empty the scratch folder (folders stay untouched)."""
    root = _root(user)
    n = 0
    for f in list((root / TEMP).iterdir()):
        _delete(user, root, f)
        n += 1
    _gc_media(root)
    return {"ok": True, "deleted": n}


@router.post("/folders")
def create_folder(body: FolderBody, user: dict = Depends(get_current_user)):
    root = _root(user)
    name = _clean_name(body.name, "")
    if not name or name == TEMP or name.startswith("."):
        raise HTTPException(400, "Invalid name")
    d = root / name
    if d.exists():
        raise HTTPException(409, "Folder already exists")
    d.mkdir(parents=True)
    return {"id": name, "name": name}


@router.patch("/folders/{folder_id}")
def rename_folder(folder_id: str, body: FolderBody, user: dict = Depends(get_current_user)):
    root = _root(user)
    d = _folder_dir(root, folder_id)
    name = _clean_name(body.name, "")
    if not name or name == TEMP or name.startswith("."):
        raise HTTPException(400, "Invalid name")
    if name != folder_id:
        if (root / name).exists():
            raise HTTPException(409, "Folder already exists")
        _move(user, root, d, root / name)
    return {"id": name, "name": name}


@router.delete("/folders/{folder_id}")
def delete_folder(folder_id: str, user: dict = Depends(get_current_user)):
    """Delete a folder - the notes in it become temporary again (scratch)."""
    root = _root(user)
    d = _folder_dir(root, folder_id)
    moved = 0
    # Move EVERYTHING (including files placed via the explorer) - nothing is lost.
    for f in list(d.iterdir()):
        stem, ext = (f.stem, f.suffix) if f.is_file() else (f.name, "")
        _move(user, root, f, _unique(root / TEMP, stem, ext))
        moved += 1
    d.rmdir()
    return {"ok": True, "moved": moved}
