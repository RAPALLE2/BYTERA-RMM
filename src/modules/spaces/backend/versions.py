# versions.py (module "spaces")
# -----------------------------
# Previous versions of every file in a space ("shadow copies"), stored as deltas,
# with rollback - for the explorer, the network drive (relay), FTP/SFTP and the notebook,
# because all of them write through vfs.py.
#
# How it works
#   * Before vfs.py overwrites or deletes a file, the OLD content is put aside here
#     (hard link/rename, so this costs no time while saving).
#   * A background thread then stores it compressed. The newest version is complete,
#     every older one is only the DIFFERENCE to the next newer one (delta).
#     A file that never changes needs no extra space at all.
#   * Restoring writes the old content back through vfs.py - the state before the
#     rollback becomes a version itself, so nothing can get lost.
#   * Deleted files keep their versions and can be brought back ("Deleted files").
#
# Storage:  backend/storage/spaces-versions/index.sqlite + blobs/xx/<id>
#           (outside of the spaces: does not count for the storage limit)
#
# Rights: versions need WRITE access. A person who may only read a shared file must not
# see what used to be in it.

from __future__ import annotations

import hashlib
import os
import re
import shutil
import sqlite3
import struct
import threading
import time
import uuid
import zlib
from pathlib import Path

from app.paths import STORAGE_DIR

ROOT = STORAGE_DIR / "spaces-versions"
BLOBS = ROOT / "blobs"
STAGE = ROOT / "stage"

_lock = threading.RLock()
_db: sqlite3.Connection | None = None
_wake = threading.Event()
_worker: threading.Thread | None = None

SCHEMA = """
CREATE TABLE IF NOT EXISTS files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  space_id TEXT NOT NULL, path TEXT NOT NULL,
  deleted_at INTEGER, deleted_by TEXT,
  head_user TEXT, head_ts INTEGER, head_mtime INTEGER, head_size INTEGER, head_note TEXT
);
CREATE INDEX IF NOT EXISTS ix_files ON files(space_id, path);
CREATE TABLE IF NOT EXISTS versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_id INTEGER NOT NULL,
  saved_at INTEGER NOT NULL,      -- when this content was written
  archived_at INTEGER NOT NULL,   -- when it was replaced
  user TEXT, note TEXT, size INTEGER NOT NULL, sha TEXT,
  kind TEXT NOT NULL,             -- raw (not processed yet) | full | delta
  base_id INTEGER,                -- delta: the version it is based on
  blob TEXT NOT NULL, stored INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_versions ON versions(file_id, id);
"""


def _now() -> int:
    return int(time.time() * 1000)


def _c() -> sqlite3.Connection:
    global _db
    if _db is None:
        for d in (ROOT, BLOBS, STAGE):
            d.mkdir(parents=True, exist_ok=True)
        _db = sqlite3.connect(ROOT / "index.sqlite", check_same_thread=False, timeout=15)
        _db.row_factory = sqlite3.Row
        _db.execute("PRAGMA journal_mode=WAL")
        _db.executescript(SCHEMA)
        _db.commit()
    return _db


# ------------------------------------------------------------------ settings
def _num(key: str, default: float) -> float:
    try:
        from app import modules
        return float(modules.setting("spaces", key, default) or 0)
    except Exception:
        return default


def enabled() -> bool:
    try:
        from app import modules
        return bool(modules.setting("spaces", "versions_enabled", True))
    except Exception:
        return True


def _max_bytes() -> int:
    return int(_num("versions_max_mb", 50) * 1024 * 1024)


# ------------------------------------------------------------------ delta
# Content-defined blocks: the borders depend on the content, not on the position. After
# an insertion in the middle the blocks behind it are recognised again. The splitting
# is done by a regular expression, i.e. at C speed and without extra libraries.
def _blocks(data: bytes, lo: int):
    pat = re.compile(rb"(?s).{%d,%d}?[\x00-\x05\n]|.{1,%d}" % (lo, lo * 32, lo * 32))
    for m in pat.finditer(data):
        yield m.start(), m.group()


def make_delta(base: bytes, target: bytes) -> bytes:
    """Describe `target` as copies out of `base` plus new bytes (compressed)."""
    lo = 16
    while max(len(base), len(target)) // (lo * 3) > 60_000:
        lo *= 2
    known: dict[bytes, int] = {}
    for pos, blk in _blocks(base, lo):
        known.setdefault(blk, pos)
    ops: list[tuple[int, int, bytes]] = []        # (base offset | -1, length, literal)
    for _, blk in _blocks(target, lo):
        off = known.get(blk, -1)
        if off < 0:
            if ops and ops[-1][0] < 0:
                ops[-1][2].append(blk)            # type: ignore[attr-defined]
            else:
                ops.append((-1, 0, [blk]))        # type: ignore[arg-type]
        elif ops and ops[-1][0] >= 0 and ops[-1][0] + ops[-1][1] == off:
            ops[-1] = (ops[-1][0], ops[-1][1] + len(blk), b"")
        else:
            ops.append((off, len(blk), b""))
    head, lits = [], []
    for off, ln, lit in ops:
        if off < 0:
            data = b"".join(lit)
            head.append(struct.pack("<qQ", -1, len(data)))
            lits.append(data)
        else:
            head.append(struct.pack("<qQ", off, ln))
    raw = struct.pack("<I", len(head)) + b"".join(head) + b"".join(lits)
    return zlib.compress(raw, 6)


def apply_delta(base: bytes, delta: bytes) -> bytes:
    raw = zlib.decompress(delta)
    n = struct.unpack_from("<I", raw)[0]
    lit = 4 + n * 16
    out = []
    for i in range(n):
        off, ln = struct.unpack_from("<qQ", raw, 4 + i * 16)
        if off < 0:
            out.append(raw[lit:lit + ln])
            lit += ln
        else:
            out.append(base[off:off + ln])
    return b"".join(out)


# ------------------------------------------------------------------ blobs
def _blob_path(name: str) -> Path:
    return (STAGE / name[4:]) if name.startswith("raw:") else BLOBS / name[:2] / name


def _put_blob(data: bytes) -> str:
    name = uuid.uuid4().hex
    p = _blob_path(name)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(data)
    return name


_trash: list[str] = []


def _rm_blob(name: str) -> None:
    _trash.append(name)          # really removed only after the commit (see _commit)


def _commit() -> None:
    """Commit first, delete files afterwards - a crash can only leave spare files."""
    _c().commit()
    while _trash:
        try:
            _blob_path(_trash.pop()).unlink()
        except OSError:
            pass


def _content(row) -> bytes:
    """Rebuild the content of a version: from the next complete one down the chain."""
    chain = [row]
    while chain[-1]["kind"] == "delta":
        nxt = _c().execute("SELECT * FROM versions WHERE id=?", (chain[-1]["base_id"],)).fetchone()
        if nxt is None:
            raise FileNotFoundError("Version chain is damaged")
        chain.append(nxt)
    top = chain.pop()
    data = _blob_path(top["blob"]).read_bytes()
    if top["kind"] == "full":
        data = zlib.decompress(data)
    for r in reversed(chain):
        data = apply_delta(data, _blob_path(r["blob"]).read_bytes())
    if row["sha"] and hashlib.sha256(data).hexdigest() != row["sha"]:
        raise OSError("Version is damaged (checksum)")
    return data


# ------------------------------------------------------------------ file records
def _file(space_id: str, path: str, create: bool = False):
    c = _c()
    r = c.execute("SELECT * FROM files WHERE space_id=? AND path=? AND deleted_at IS NULL", (space_id, path)).fetchone()
    if r is None and create:
        cur = c.execute("INSERT INTO files(space_id, path) VALUES(?,?)", (space_id, path))
        r = c.execute("SELECT * FROM files WHERE id=?", (cur.lastrowid,)).fetchone()
    return r


def _skip(space_rel: str) -> bool:
    # Git keeps its own history; temporary files of Office/editors are not worth it.
    parts = space_rel.split("/")
    return (not space_rel or ".git" in parts or parts[-1].startswith("~$")
            or parts[-1].lower().endswith((".tmp", ".part", ".crdownload")))


def _archive(space_id: str, rel: str, p: Path, *, keep_live: bool = False, note: str = ""):
    """Put the current content of p aside as a version. -> file record or None."""
    st = p.stat()
    if _skip(rel) or st.st_size > _max_bytes():
        return None
    name = uuid.uuid4().hex
    STAGE.mkdir(parents=True, exist_ok=True)
    dst = STAGE / name
    try:
        if keep_live:                     # the file stays in use: a real copy, no hard link
            raise OSError
        os.link(p, dst)
    except OSError:
        shutil.copy2(p, dst)
    f = _file(space_id, rel, create=True)
    # Who wrote this content? Only known if nobody changed the file past the spaces.
    known = f["head_mtime"] == st.st_mtime_ns and f["head_size"] == st.st_size
    _c().execute(
        "INSERT INTO versions(file_id, saved_at, archived_at, user, note, size, kind, blob, stored) "
        "VALUES(?,?,?,?,?,?,'raw',?,?)",
        (f["id"], f["head_ts"] if known else int(st.st_mtime * 1000), _now(), f["head_user"] if known else "",
         note or (f["head_note"] if known else "") or "", st.st_size, "raw:" + name, st.st_size))
    return f


# ------------------------------------------------------------------ hooks for vfs.py
def write(space_id: str, rel: str, p: Path, data: bytes, *, by: str, autosave: bool = False, note: str = "") -> None:
    """Write a file atomically and keep the previous content as a version."""
    if not enabled() or p.is_symlink() or _skip(rel):
        p.write_bytes(data)
        return
    with _lock:
        exists = p.is_file()
        if exists and p.stat().st_size == len(data) and p.read_bytes() == data:
            return                                                   # nothing changed
        if exists and not _covered(space_id, rel, p, by, autosave, len(data)):
            _archive(space_id, rel, p)
        # First complete, then swap: a crash while writing never leaves half a file, and
        # the hard link in the version store keeps pointing to the old content.
        STAGE.mkdir(parents=True, exist_ok=True)
        tmp = STAGE / ("w" + uuid.uuid4().hex)
        try:
            tmp.write_bytes(data)
            if exists:
                shutil.copymode(p, tmp)
            os.replace(tmp, p)
        except OSError:
            tmp.unlink(missing_ok=True)
            if exists:
                p.unlink(missing_ok=True)      # break the hard link, the version has the content
            p.write_bytes(data)
        st = p.stat()
        f = _file(space_id, rel, create=True)
        _c().execute("UPDATE files SET head_user=?, head_ts=?, head_mtime=?, head_size=?, head_note=? WHERE id=?",
                     (by, _now(), st.st_mtime_ns, st.st_size, note, f["id"]))
        _commit()
    _kick()


def _covered(space_id, rel, p: Path, by, autosave, new_size) -> bool:
    """Automatic saving while typing: one version per interval is enough."""
    gap = _num("versions_interval_min", 5) * 60_000
    f = _file(space_id, rel)
    if not autosave or gap <= 0 or f is None or f["head_note"]:
        return False
    if f["head_user"] != by:
        gap = min(gap, 60_000)      # several people in the same file: at most one per minute
    if new_size < p.stat().st_size // 2:
        return False                                    # a lot is being removed: always keep it
    last = _c().execute("SELECT MAX(archived_at) m FROM versions WHERE file_id=?", (f["id"],)).fetchone()["m"]
    return bool(last) and _now() - last < gap


def before_delete(space_id: str, rel: str, p: Path, *, by: str) -> None:
    """Keep the content of a file/folder that is about to be deleted."""
    if not enabled():
        return
    with _lock:
        todo = [p] if p.is_file() else [x for x in p.rglob("*") if x.is_file() and not x.is_symlink()]
        for x in todo:
            r = rel if x == p else f"{rel}/{x.relative_to(p).as_posix()}".strip("/")
            try:
                f = _archive(space_id, r, x)
            except OSError as exc:
                print(f"[spaces] version of {r} not kept: {exc}")
                continue
            if f is not None:
                _c().execute("UPDATE files SET deleted_at=?, deleted_by=? WHERE id=?", (_now(), by, f["id"]))
        _commit()
    _kick()


def moved(a_space: str, a_rel: str, b_space: str, b_rel: str) -> None:
    """After renaming/moving a file or folder: the history moves along."""
    with _lock:
        c = _c()
        rows = c.execute("SELECT id, path FROM files WHERE space_id=? AND deleted_at IS NULL AND "
                         "(path=? OR substr(path,1,?)=?)", (a_space, a_rel, len(a_rel) + 1, a_rel + "/")).fetchall()
        for r in rows:
            new = b_rel + r["path"][len(a_rel):]
            # Many programs save as "write temporary file, delete the original, rename".
            # The history of the original goes on in that case.
            old = c.execute("SELECT id FROM files WHERE space_id=? AND path=? AND deleted_at>? ORDER BY deleted_at DESC",
                            (b_space, new, _now() - 60_000)).fetchone()
            if old:
                h = c.execute("SELECT * FROM files WHERE id=?", (r["id"],)).fetchone()
                c.execute("UPDATE files SET deleted_at=NULL, deleted_by=NULL, head_user=?, head_ts=?, head_mtime=?, "
                          "head_size=?, head_note=? WHERE id=?",
                          (h["head_user"], h["head_ts"], h["head_mtime"], h["head_size"], h["head_note"], old["id"]))
                _drop_file(r["id"])
            else:
                c.execute("UPDATE files SET space_id=?, path=? WHERE id=?", (b_space, new, r["id"]))
        _commit()


def drop_space(space_id: str) -> None:
    with _lock:
        for r in _c().execute("SELECT id FROM files WHERE space_id=?", (space_id,)).fetchall():
            _drop_file(r["id"])
        _commit()


def _drop_file(file_id: int) -> None:
    c = _c()
    for v in c.execute("SELECT blob FROM versions WHERE file_id=?", (file_id,)).fetchall():
        _rm_blob(v["blob"])
    c.execute("DELETE FROM versions WHERE file_id=?", (file_id,))
    c.execute("DELETE FROM files WHERE id=?", (file_id,))


# ------------------------------------------------------------------ queries
def _out(v) -> dict:
    return {"id": v["id"], "saved": v["saved_at"], "archived": v["archived_at"], "user": v["user"] or "",
            "note": v["note"] or "", "size": v["size"], "stored": v["stored"], "delta": v["kind"] == "delta"}


def history(space_id: str, rel: str, p: Path) -> dict:
    with _lock:
        f = _file(space_id, rel)
        st = p.stat() if p.is_file() else None
        rows = _c().execute("SELECT * FROM versions WHERE file_id=? ORDER BY id DESC", (f["id"],)).fetchall() if f else []
        known = f is not None and st is not None and f["head_mtime"] == st.st_mtime_ns
        cur = {"size": st.st_size if st else 0, "saved": int(st.st_mtime * 1000) if st else 0,
               "user": (f["head_user"] or "") if known else "", "note": (f["head_note"] or "") if known else ""}
        return {"enabled": enabled(), "current": cur, "versions": [_out(v) for v in rows],
                "stored": sum(v["stored"] for v in rows),
                "too_big": bool(st and st.st_size > _max_bytes()), "max_mb": _num("versions_max_mb", 50)}


def _get(space_id: str, rel: str, vid: int):
    v = _c().execute("SELECT v.* FROM versions v JOIN files f ON f.id=v.file_id WHERE v.id=? AND f.space_id=? "
                     "AND f.path=?", (vid, space_id, rel)).fetchone()
    if v is None:
        raise FileNotFoundError("Version")
    return v


def content(space_id: str, rel: str, vid: int) -> tuple[bytes, dict]:
    with _lock:
        v = _get(space_id, rel, vid)
        return _content(v), _out(v)


def snapshot(space_id: str, rel: str, p: Path, *, by: str, note: str) -> None:
    """Keep the current state by hand, with a description (like a commit). Is never thinned out."""
    if p.stat().st_size > _max_bytes():
        raise ValueError("The file is too big for versions")
    with _lock:
        if _archive(space_id, rel, p, keep_live=True, note=f"{note} ({by})") is None:
            raise ValueError("This file cannot have versions")
        _commit()
    _kick()


def remove(space_id: str, rel: str, vid: int) -> None:
    with _lock:
        _drop_version(_get(space_id, rel, vid))
        _commit()


def deleted(space_id: str, rel: str) -> list[dict]:
    """Deleted files in this folder and below."""
    pre = rel + "/" if rel else ""
    with _lock:
        rows = _c().execute(
            "SELECT f.*, (SELECT MAX(id) FROM versions v WHERE v.file_id=f.id) vid FROM files f WHERE f.space_id=? "
            "AND f.deleted_at IS NOT NULL AND substr(f.path,1,?)=? ORDER BY f.deleted_at DESC LIMIT 500",
            (space_id, len(pre), pre)).fetchall()
        out = []
        for r in rows:
            v = _c().execute("SELECT * FROM versions WHERE id=?", (r["vid"],)).fetchone()
            if v:
                out.append({"file": r["id"], "path": r["path"][len(pre):], "size": v["size"],
                            "deleted": r["deleted_at"], "by": r["deleted_by"] or ""})
        return out


def deleted_content(space_id: str, pre: str, file_id: int) -> tuple[str, bytes]:
    with _lock:
        f = _deleted_row(space_id, pre, file_id)
        v = _c().execute("SELECT * FROM versions WHERE file_id=? ORDER BY id DESC", (file_id,)).fetchone()
        if v is None:
            raise FileNotFoundError("Version")
        return f["path"], _content(v)


def _deleted_row(space_id: str, pre: str, file_id: int):
    f = _c().execute("SELECT * FROM files WHERE id=? AND space_id=? AND deleted_at IS NOT NULL",
                     (file_id, space_id)).fetchone()
    if f is None or (pre and not f["path"].startswith(pre + "/")):
        raise FileNotFoundError("Deleted file")
    return f


def revive(file_id: int, rel: str, p: Path, *, by: str) -> None:
    """The deleted file is back (vfs has already written it): the history continues."""
    with _lock:
        c = _c()
        fresh = c.execute("SELECT id, space_id FROM files WHERE id=?", (file_id,)).fetchone()
        new = _file(fresh["space_id"], rel)
        if new and new["id"] != file_id:
            _drop_file(new["id"])
        st = p.stat()
        c.execute("UPDATE files SET path=?, deleted_at=NULL, deleted_by=NULL, head_user=?, head_ts=?, head_mtime=?, "
                  "head_size=?, head_note='' WHERE id=?", (rel, by, _now(), st.st_mtime_ns, st.st_size, file_id))
        _commit()


def purge_deleted(space_id: str, pre: str, file_id: int) -> None:
    with _lock:
        _deleted_row(space_id, pre, file_id)
        _drop_file(file_id)
        _commit()


# ------------------------------------------------------------------ background work
def _store(content_: bytes, base) -> tuple[str, int | None, bytes]:
    """Best form for a content: delta to `base` (id, bytes) or complete."""
    full = zlib.compress(content_, 6)
    if base:
        d = make_delta(base[1], content_)
        if len(d) < len(full) * 0.8 and apply_delta(base[1], d) == content_:
            return "delta", base[0], d
    return "full", None, full


def _set_blob(vid: int, kind: str, base_id, data: bytes, sha: str) -> None:
    c = _c()
    old = c.execute("SELECT blob FROM versions WHERE id=?", (vid,)).fetchone()["blob"]
    name = _put_blob(data)
    c.execute("UPDATE versions SET kind=?, base_id=?, blob=?, stored=?, sha=? WHERE id=?",
              (kind, base_id, name, len(data), sha, vid))
    _rm_blob(old)


def _drop_version(v) -> None:
    """Remove one version; the older one that builds on it is based on the next newer one."""
    c = _c()
    dep = c.execute("SELECT * FROM versions WHERE base_id=?", (v["id"],)).fetchone()
    if dep:
        data = _content(dep)
        newer = c.execute("SELECT * FROM versions WHERE file_id=? AND id>? AND kind<>'raw' ORDER BY id",
                          (v["file_id"], v["id"])).fetchone()
        kind, base, blob = _store(data, (newer["id"], _content(newer)) if newer else None)
        _set_blob(dep["id"], kind, base, blob, dep["sha"])
    c.execute("DELETE FROM versions WHERE id=?", (v["id"],))
    _rm_blob(v["blob"])


def _process(vid: int) -> None:
    c = _c()
    # The expensive part runs without the lock, so saving is never blocked by it.
    with _lock:
        v = c.execute("SELECT * FROM versions WHERE id=? AND kind='raw'", (vid,)).fetchone()
        if v is None:
            return
        data = _content(v)
        prev = c.execute("SELECT * FROM versions WHERE file_id=? AND id<? AND kind<>'raw' ORDER BY id DESC",
                         (v["file_id"], vid)).fetchone()
        prev_data = _content(prev) if prev else None
    sha = hashlib.sha256(data).hexdigest()
    same = prev is not None and prev["sha"] == sha
    full = zlib.compress(data, 6)
    re_prev = _store(prev_data, (vid, data)) if prev is not None and not same else None
    with _lock:
        if c.execute("SELECT 1 FROM versions WHERE id=?", (vid,)).fetchone() is None:
            return
        _set_blob(vid, "full", None, full, sha)
        cur = c.execute("SELECT * FROM versions WHERE id=?", (vid,)).fetchone()
        prev = c.execute("SELECT * FROM versions WHERE id=?", (prev["id"],)).fetchone() if prev is not None else None
        if prev is not None and same:
            # Same content twice (e.g. saved by hand, then changed): keep the described one.
            _drop_version(cur if prev["note"] and not cur["note"] else prev)
        elif prev is not None:
            _set_blob(prev["id"], *re_prev, prev["sha"])
        _thin(cur["file_id"])
        _commit()


def _thin(file_id: int) -> None:
    """Keep the limits (number, age). Versions with a description stay."""
    c = _c()
    keep, days = int(_num("versions_max", 50)), _num("versions_days", 90)
    rows = c.execute("SELECT * FROM versions WHERE file_id=? AND kind<>'raw' ORDER BY id", (file_id,)).fetchall()
    over = len(rows) - keep if keep > 0 else 0
    limit = _now() - days * 86_400_000 if days > 0 else 0
    for v in rows:
        if v["note"]:
            continue
        if over > 0 or v["archived_at"] < limit:
            _drop_version(c.execute("SELECT * FROM versions WHERE id=?", (v["id"],)).fetchone())
            over -= 1


def _daily() -> None:
    """Age limit for files nobody changes any more, deleted files, left-over blobs."""
    c = _c()
    days = _num("versions_days", 90)
    with _lock:
        if days > 0:
            limit = _now() - days * 86_400_000
            for r in c.execute("SELECT id FROM files WHERE deleted_at IS NOT NULL AND deleted_at<?", (limit,)).fetchall():
                _drop_file(r["id"])
            for r in c.execute("SELECT DISTINCT file_id FROM versions WHERE archived_at<?", (limit,)).fetchall():
                _thin(r["file_id"])
        _commit()
        used = {r["blob"] for r in c.execute("SELECT blob FROM versions").fetchall()}
        old = time.time() - 3600
        for f in [*STAGE.glob("*"), *BLOBS.glob("*/*")]:
            name = ("raw:" + f.name) if f.parent == STAGE else f.name
            try:
                if name not in used and f.stat().st_ctime < old:
                    f.unlink()
            except OSError:
                pass


def _loop() -> None:
    last = 0.0
    failed: set[int] = set()
    while True:
        try:
            with _lock:
                ids = [r["id"] for r in _c().execute("SELECT id FROM versions WHERE kind='raw' ORDER BY id").fetchall()]
            for vid in ids:
                if vid in failed:
                    continue
                try:
                    _process(vid)
                except Exception as exc:                 # one broken file must not stop the others
                    failed.add(vid)
                    with _lock:
                        _c().rollback()
                        _trash.clear()
                    print(f"[spaces] version {vid} not compressed: {exc}")
            if time.time() - last > 86_400:
                last = time.time()
                _daily()
        except Exception as exc:
            print(f"[spaces] versions: {exc}")
        _wake.wait(600)
        _wake.clear()


def _kick() -> None:
    global _worker
    if _worker is None or not _worker.is_alive():
        _worker = threading.Thread(target=_loop, name="space-versions", daemon=True)
        _worker.start()
    _wake.set()


def start() -> None:
    with _lock:
        _c()
    _kick()
