"""
routers/todos_routes.py
-----------------------
Personal to-do list ("mini Notion"). EVERYTHING is private: every record
hangs on user_id, there are no shares and no admin insight.

Structure
  * categories = importance columns. Four fixed ones (builtin) are created once per
    user: high / medium / low / archive.
    In addition everyone may create own categories (rank = order).
  * To-dos hang in exactly one category. Checked ones stay in their
    category and move to its end (ordering in the SELECT).
  * Recurring to-dos (recurring=1) are set back to open at the first load on a
    new day. Decisive is the
    date of the BROWSER (query parameter ?today=YYYY-MM-DD), otherwise the
    server time. A streak is carried along.
  * Archiving = moving into the builtin category 'archive'. The
    original category is remembered in prev_category_id, so that
    "restore" puts it back in the right place.

Permission: all routes require the global right 'use_todos'.
"""

import time
import uuid
from datetime import date, timedelta

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from app import db
from app.auth import get_current_user, require_perm

router = APIRouter(prefix="/api/todos", tags=["todos"])

MAX_TITLE = 300
MAX_NOTES = 5000

# Fixed categories every user gets on first opening.
# (key, display name, color, rank)  - small rank = important = further ahead.
BUILTIN_CATEGORIES = [
    ("high", "Important", "#f75c5c", 10),
    ("mid", "Normal", "#38bdf8", 20),
    ("low", "Someday", "#7f93ad", 30),
    ("archive", "Archive", "#4b5a72", 9000),
]


def _conn():
    return db._conn


def _now() -> int:
    return int(time.time() * 1000)


def _new_id() -> str:
    return str(uuid.uuid4())


def _parse_day(value: str | None) -> date:
    """Take 'YYYY-MM-DD' from the browser, otherwise the server date."""
    if value:
        try:
            return date.fromisoformat(value.strip()[:10])
        except ValueError:
            pass
    return date.today()


# ------------------------------------------------------------------
# Categories
# ------------------------------------------------------------------

def _ensure_builtins(user_id: str) -> None:
    """Create missing default categories (idempotent)."""
    have = {r["builtin"] for r in _conn().execute(
        "SELECT builtin FROM todo_categories WHERE user_id = ? AND builtin != ''",
        (user_id,)).fetchall()}
    # Default names of the German version -> English, unless the user renamed them.
    _old = {"high": "Wichtig", "low": "Irgendwann", "archive": "Archiv"}
    new = {k: n for k, n, _c, _r in BUILTIN_CATEGORIES}
    for key, old in _old.items():
        _conn().execute("UPDATE todo_categories SET name = ? WHERE user_id = ? AND builtin = ? AND name = ?",
                        (new[key], user_id, key, old))
    missing = [c for c in BUILTIN_CATEGORIES if c[0] not in have]
    if not missing:
        _conn().commit()
        return
    now = _now()
    _conn().executemany(
        "INSERT INTO todo_categories (id, user_id, name, color, rank, builtin, created_at)"
        " VALUES (?, ?, ?, ?, ?, ?, ?)",
        [(_new_id(), user_id, name, color, rank, key, now)
         for key, name, color, rank in missing])
    _conn().commit()


def _categories(user_id: str) -> list[dict]:
    rows = _conn().execute(
        "SELECT * FROM todo_categories WHERE user_id = ?"
        " ORDER BY rank ASC, created_at ASC", (user_id,)).fetchall()
    return [dict(r) for r in rows]


def _archive_id(user_id: str) -> str:
    row = _conn().execute(
        "SELECT id FROM todo_categories WHERE user_id = ? AND builtin = 'archive'",
        (user_id,)).fetchone()
    if not row:
        _ensure_builtins(user_id)
        row = _conn().execute(
            "SELECT id FROM todo_categories WHERE user_id = ? AND builtin = 'archive'",
            (user_id,)).fetchone()
    return row["id"]


def _own_category(user_id: str, category_id: str) -> dict:
    row = _conn().execute(
        "SELECT * FROM todo_categories WHERE id = ? AND user_id = ?",
        (category_id, user_id)).fetchone()
    if not row:
        raise HTTPException(404, "Category not found")
    return dict(row)


def _own_todo(user_id: str, todo_id: str) -> dict:
    row = _conn().execute(
        "SELECT * FROM todos WHERE id = ? AND user_id = ?",
        (todo_id, user_id)).fetchone()
    if not row:
        raise HTTPException(404, "To-do not found")
    return dict(row)


# ------------------------------------------------------------------
# Daily reset for recurring to-dos
# ------------------------------------------------------------------

def _daily_reset(user_id: str, today: date) -> int:
    """
    Set all recurring to-dos that were last reset on an EARLIER day
    back to open.

    Streak rule: if the to-do was done yesterday, the series continues
    (the counter was already increased when checking it off). Otherwise it breaks.
    Returns: number of reset entries.
    """
    iso = today.isoformat()
    yesterday = (today - timedelta(days=1)).isoformat()
    rows = _conn().execute(
        "SELECT id, done, last_done_day, streak FROM todos"
        " WHERE user_id = ? AND recurring = 1 AND last_reset != ?",
        (user_id, iso)).fetchall()
    if not rows:
        return 0
    now = _now()
    for r in rows:
        keep = (r["last_done_day"] or "") in (iso, yesterday)
        _conn().execute(
            "UPDATE todos SET done = 0, done_at = NULL, last_reset = ?,"
            " streak = ?, updated_at = ? WHERE id = ?",
            (iso, r["streak"] if keep else 0, now, r["id"]))
    _conn().commit()
    return len(rows)


# ------------------------------------------------------------------
# Reading
# ------------------------------------------------------------------

@router.get("")
def list_todos(today: str | None = None,
                     user: dict = Depends(get_current_user)):
    """
    Complete state of the list. Order of the to-dos:
      1. category (rank)
      2. open before done   -> checked items stay in the category, at the bottom
      3. manual order (rank), then creation time
    """
    require_perm(user, "use_todos")
    uid = user["id"]
    _ensure_builtins(uid)
    reset_count = _daily_reset(uid, _parse_day(today))

    cats = _categories(uid)
    order = {c["id"]: i for i, c in enumerate(cats)}
    rows = [dict(r) for r in _conn().execute(
        "SELECT * FROM todos WHERE user_id = ?"
        " ORDER BY done ASC, rank ASC, created_at ASC", (uid,)).fetchall()]
    rows.sort(key=lambda t: (order.get(t["category_id"], 10**6),
                             t["done"], t["rank"], t["created_at"]))
    return {"categories": cats, "todos": rows, "reset_count": reset_count,
            "today": _parse_day(today).isoformat()}


# ------------------------------------------------------------------
# Create / change / delete categories
# ------------------------------------------------------------------

class CategoryBody(BaseModel):
    name: str
    color: str = "#38bdf8"
    rank: int | None = None


@router.post("/categories")
def create_category(body: CategoryBody, user: dict = Depends(get_current_user)):
    require_perm(user, "use_todos")
    name = (body.name or "").strip()
    if not name:
        raise HTTPException(400, "Name missing")
    if len(name) > 60:
        raise HTTPException(400, "Name too long (max. 60 characters)")
    rank = body.rank
    if rank is None:
        # By default at the end of the normal categories (before the archive).
        row = _conn().execute(
            "SELECT MAX(rank) AS m FROM todo_categories"
            " WHERE user_id = ? AND builtin != 'archive'", (user["id"],)).fetchone()
        rank = int(row["m"] or 0) + 10
    cid = _new_id()
    _conn().execute(
        "INSERT INTO todo_categories (id, user_id, name, color, rank, builtin, created_at)"
        " VALUES (?, ?, ?, ?, ?, '', ?)",
        (cid, user["id"], name, body.color, rank, _now()))
    _conn().commit()
    return {"id": cid}


class CategoryOrderBody(BaseModel):
    ids: list[str] = []


@router.put("/categories/order")
def reorder_categories(body: CategoryOrderBody,
                             user: dict = Depends(get_current_user)):
    """Set the order of the importance columns (the archive stays at the back)."""
    require_perm(user, "use_todos")
    rank = 10
    for cid in body.ids:
        cat = _own_category(user["id"], cid)
        if cat["builtin"] == "archive":
            continue
        _conn().execute("UPDATE todo_categories SET rank = ? WHERE id = ?", (rank, cid))
        rank += 10
    _conn().commit()
    return {"ok": True}


@router.put("/categories/{category_id}")
def update_category(category_id: str, body: CategoryBody,
                          user: dict = Depends(get_current_user)):
    require_perm(user, "use_todos")
    cat = _own_category(user["id"], category_id)
    name = (body.name or "").strip() or cat["name"]
    rank = cat["rank"] if body.rank is None else int(body.rank)
    if cat["builtin"] == "archive":
        rank = cat["rank"]          # the archive always stays at the very back
    _conn().execute(
        "UPDATE todo_categories SET name = ?, color = ?, rank = ? WHERE id = ?",
        (name[:60], body.color, rank, category_id))
    _conn().commit()
    return {"ok": True}


@router.delete("/categories/{category_id}")
def delete_category(category_id: str, user: dict = Depends(get_current_user)):
    """Delete an own category. Contained to-dos move to the archive."""
    require_perm(user, "use_todos")
    cat = _own_category(user["id"], category_id)
    if cat["builtin"]:
        raise HTTPException(400, "Default categories cannot be deleted")
    _conn().execute(
        "UPDATE todos SET category_id = ?, updated_at = ? WHERE category_id = ? AND user_id = ?",
        (_archive_id(user["id"]), _now(), category_id, user["id"]))
    _conn().execute("DELETE FROM todo_categories WHERE id = ?", (category_id,))
    _conn().commit()
    return {"ok": True}


# ------------------------------------------------------------------
# Create / change / delete to-dos
# ------------------------------------------------------------------

class TodoBody(BaseModel):
    title: str
    notes: str = ""
    category_id: str | None = None
    recurring: bool = False
    due_at: int | None = None


def _clean(body: TodoBody) -> tuple[str, str]:
    title = (body.title or "").strip()
    if not title:
        raise HTTPException(400, "Title missing")
    if len(title) > MAX_TITLE:
        raise HTTPException(400, f"Title too long (max. {MAX_TITLE} characters)")
    return title, (body.notes or "").strip()[:MAX_NOTES]


@router.post("")
def create_todo(body: TodoBody, today: str | None = None,
                      user: dict = Depends(get_current_user)):
    require_perm(user, "use_todos")
    uid = user["id"]
    _ensure_builtins(uid)
    title, notes = _clean(body)

    if body.category_id:
        cat = _own_category(uid, body.category_id)
    else:
        cat = next(c for c in _categories(uid) if c["builtin"] == "mid")

    row = _conn().execute(
        "SELECT MAX(rank) AS m FROM todos WHERE user_id = ? AND category_id = ?",
        (uid, cat["id"])).fetchone()
    rank = int(row["m"] or 0) + 10
    tid, now = _new_id(), _now()
    _conn().execute(
        "INSERT INTO todos (id, user_id, category_id, prev_category_id, title, notes,"
        " done, done_at, recurring, last_reset, last_done_day, streak, due_at, rank,"
        " created_at, updated_at)"
        " VALUES (?, ?, ?, '', ?, ?, 0, NULL, ?, ?, '', 0, ?, ?, ?, ?)",
        (tid, uid, cat["id"], title, notes, int(bool(body.recurring)),
         _parse_day(today).isoformat(), body.due_at, rank, now, now))
    _conn().commit()
    return {"id": tid}


@router.put("/{todo_id}")
def update_todo(todo_id: str, body: TodoBody,
                      user: dict = Depends(get_current_user)):
    require_perm(user, "use_todos")
    todo = _own_todo(user["id"], todo_id)
    title, notes = _clean(body)
    category_id = body.category_id or todo["category_id"]
    _own_category(user["id"], category_id)
    _conn().execute(
        "UPDATE todos SET title = ?, notes = ?, category_id = ?, recurring = ?,"
        " due_at = ?, updated_at = ? WHERE id = ?",
        (title, notes, category_id, int(bool(body.recurring)), body.due_at,
         _now(), todo_id))
    _conn().commit()
    return {"ok": True}


class ToggleBody(BaseModel):
    done: bool | None = None
    today: str | None = None


@router.post("/{todo_id}/toggle")
def toggle_todo(todo_id: str, body: ToggleBody,
                      user: dict = Depends(get_current_user)):
    """
    Check off or reopen. For recurring to-dos the streak is
    counted up (or subtracted again when undone).
    """
    require_perm(user, "use_todos")
    todo = _own_todo(user["id"], todo_id)
    done = (not todo["done"]) if body.done is None else bool(body.done)
    day = _parse_day(body.today)
    iso = day.isoformat()
    streak = todo["streak"]

    if todo["recurring"]:
        if done and todo["last_done_day"] != iso:
            yesterday = (day - timedelta(days=1)).isoformat()
            streak = (streak + 1) if todo["last_done_day"] == yesterday else 1
        elif not done and todo["last_done_day"] == iso:
            streak = max(0, streak - 1)

    _conn().execute(
        "UPDATE todos SET done = ?, done_at = ?, last_done_day = ?, streak = ?,"
        " updated_at = ? WHERE id = ?",
        (int(done), _now() if done else None,
         iso if done else (todo["last_done_day"] or ""), streak, _now(), todo_id))
    _conn().commit()
    return {"ok": True, "done": done, "streak": streak}


class MoveBody(BaseModel):
    category_id: str
    # New order of the target category (IDs from top to bottom).
    order: list[str] = []


@router.post("/{todo_id}/move")
def move_todo(todo_id: str, body: MoveBody,
                    user: dict = Depends(get_current_user)):
    """Move a to-do into another category (drag & drop)."""
    require_perm(user, "use_todos")
    _own_todo(user["id"], todo_id)
    _own_category(user["id"], body.category_id)
    _conn().execute(
        "UPDATE todos SET category_id = ?, prev_category_id = '', updated_at = ?"
        " WHERE id = ?", (body.category_id, _now(), todo_id))
    rank = 10
    for tid in (body.order or [todo_id]):
        _conn().execute(
            "UPDATE todos SET rank = ? WHERE id = ? AND user_id = ?",
            (rank, tid, user["id"]))
        rank += 10
    _conn().commit()
    return {"ok": True}


@router.post("/{todo_id}/archive")
def archive_todo(todo_id: str, user: dict = Depends(get_current_user)):
    """Move into the archive. The old category is remembered."""
    require_perm(user, "use_todos")
    todo = _own_todo(user["id"], todo_id)
    arch = _archive_id(user["id"])
    if todo["category_id"] == arch:
        return {"ok": True}
    _conn().execute(
        "UPDATE todos SET prev_category_id = ?, category_id = ?, recurring = 0,"
        " updated_at = ? WHERE id = ?",
        (todo["category_id"], arch, _now(), todo_id))
    _conn().commit()
    return {"ok": True}


@router.post("/{todo_id}/unarchive")
def unarchive_todo(todo_id: str, user: dict = Depends(get_current_user)):
    """From the archive back into the original category."""
    require_perm(user, "use_todos")
    todo = _own_todo(user["id"], todo_id)
    target = todo["prev_category_id"] or ""
    exists = target and _conn().execute(
        "SELECT 1 FROM todo_categories WHERE id = ? AND user_id = ?",
        (target, user["id"])).fetchone()
    if not exists:
        target = next(c["id"] for c in _categories(user["id"]) if c["builtin"] == "mid")
    _conn().execute(
        "UPDATE todos SET category_id = ?, prev_category_id = '', updated_at = ?"
        " WHERE id = ?", (target, _now(), todo_id))
    _conn().commit()
    return {"ok": True, "category_id": target}


@router.post("/archive-done")
def archive_all_done(user: dict = Depends(get_current_user)):
    """Archive all done, NON-recurring to-dos in one go."""
    require_perm(user, "use_todos")
    arch = _archive_id(user["id"])
    cur = _conn().execute(
        "UPDATE todos SET prev_category_id = category_id, category_id = ?, updated_at = ?"
        " WHERE user_id = ? AND done = 1 AND recurring = 0 AND category_id != ?",
        (arch, _now(), user["id"], arch))
    _conn().commit()
    return {"ok": True, "moved": cur.rowcount}


@router.delete("/{todo_id}")
def delete_todo(todo_id: str, user: dict = Depends(get_current_user)):
    require_perm(user, "use_todos")
    _own_todo(user["id"], todo_id)
    _conn().execute("DELETE FROM todos WHERE id = ? AND user_id = ?",
                    (todo_id, user["id"]))
    _conn().commit()
    return {"ok": True}
