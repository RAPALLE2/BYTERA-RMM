"""
routers/tickets_routes.py
-------------------------
Ticket system with assignments, status, due date, client links,
comments and file attachments (screenshots etc.).

Visibility of individual tickets: ONLY admins, the creator, directly assigned
users and members of assigned groups see a ticket. In addition the global
permissions apply:
  ticket_read     -> see the ticket app/list (base for all others)
  ticket_create   -> create tickets
  ticket_edit     -> change title/description/priority/due date/clients
  ticket_comment  -> comment
  ticket_assign   -> assign users/groups
  ticket_resolve  -> mark as resolved / reopen / change status
  ticket_delete   -> delete tickets

File attachments are uploaded as a RAW request body (no multipart,
same pattern as branding/recordings) and stored under backend/ticket_files/.
"""

import pathlib
import time
import uuid

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import FileResponse
from pydantic import BaseModel

from app import db, visibility as vis
from app.auth import get_current_user, is_super_admin, require_perm, user_has_permission

router = APIRouter(prefix="/api/tickets", tags=["tickets"])

# Attachment storage: backend/ticket_files/<ticket_id>/<file_id>
from app.paths import TICKET_FILES_DIR as FILES_DIR
MAX_FILE_BYTES = 25 * 1024 * 1024   # 25 MB per attachment

VALID_STATUS = ("open", "in_progress", "resolved", "closed")
VALID_PRIO = ("low", "normal", "high", "critical")


def _conn():
    return db._conn


def _now() -> int:
    return int(time.time() * 1000)


# ------------------------------------------------------------------
# Visibility
# ------------------------------------------------------------------

def _assignees_of(ticket_id: str) -> list[dict]:
    rows = _conn().execute(
        "SELECT subject_type, subject_id FROM ticket_assignees WHERE ticket_id = ?",
        (ticket_id,)).fetchall()
    return [dict(r) for r in rows]


def _clients_of(ticket_id: str) -> list[str]:
    rows = _conn().execute(
        "SELECT client_id FROM ticket_clients WHERE ticket_id = ?", (ticket_id,)).fetchall()
    return [r["client_id"] for r in rows]


def _user_may_see(user: dict, ticket: dict) -> bool:
    """Admin, creator, assigned user or member of an assigned group."""
    if is_super_admin(user):
        return True
    if ticket["created_by"] == user["username"]:
        return True
    group_ids = set(db.get_user_group_ids(user["id"]))
    for a in _assignees_of(ticket["id"]):
        if a["subject_type"] == "user" and a["subject_id"] == user["id"]:
            return True
        if a["subject_type"] == "group" and a["subject_id"] in group_ids:
            return True
    return False


def _get_visible_ticket(user: dict, ticket_id: str) -> dict:
    row = _conn().execute("SELECT * FROM tickets WHERE id = ?", (ticket_id,)).fetchone()
    if not row:
        raise HTTPException(404, "Ticket not found")
    t = dict(row)
    if not _user_may_see(user, t):
        raise HTTPException(403, "No access to this ticket")
    return t


def _visible_comments(ticket_id: str, user: dict | None) -> list[dict]:
    """Filter comments by visibility:
       'all' -> everyone, 'private' -> author only, 'custom' -> author +
       shared users. Admins see others' private comments only as a
       placeholder (deletable, but without content)."""
    rows = [dict(r) for r in _conn().execute(
        "SELECT * FROM ticket_comments WHERE ticket_id = ? ORDER BY created_at",
        (ticket_id,)).fetchall()]
    if user is None:
        return rows
    shares = vis.shares_map("ticket_comment_shares", "comment_id", [r["id"] for r in rows])
    out = []
    for c in rows:
        c["shared_with"] = shares.get(c["id"], [])
        c["can_edit"] = vis.may_modify(user, c)
        if vis.may_see(user, c, c["shared_with"]):
            out.append(c)
        elif is_super_admin(user):
            out.append(vis.redact(c))
    return out


def _full(t: dict, user: dict | None = None) -> dict:
    """Ticket incl. assignments, clients, comments and file list."""
    out = dict(t)
    out["assignees"] = _assignees_of(t["id"])
    out["clients"] = _clients_of(t["id"])
    out["comments"] = _visible_comments(t["id"], user)
    out["files"] = [dict(r) for r in _conn().execute(
        "SELECT id, filename, size, mime, uploaded_by, created_at FROM ticket_files "
        "WHERE ticket_id = ? ORDER BY created_at", (t["id"],)).fetchall()]
    return out


def _touch(ticket_id: str):
    _conn().execute("UPDATE tickets SET updated_at = ? WHERE id = ?", (_now(), ticket_id))
    _conn().commit()


# ------------------------------------------------------------------
# List + detail
# ------------------------------------------------------------------

@router.get("")
def list_tickets(user: dict = Depends(get_current_user)):
    require_perm(user, "ticket_read")
    rows = [dict(r) for r in _conn().execute(
        "SELECT * FROM tickets ORDER BY created_at DESC").fetchall()]
    out = []
    for t in rows:
        if _user_may_see(user, t):
            t["assignees"] = _assignees_of(t["id"])
            t["clients"] = _clients_of(t["id"])
            out.append(t)
    return out


@router.get("/{ticket_id}")
def get_ticket(ticket_id: str, user: dict = Depends(get_current_user)):
    require_perm(user, "ticket_read")
    return _full(_get_visible_ticket(user, ticket_id), user)


# ------------------------------------------------------------------
# Create / edit / delete
# ------------------------------------------------------------------

class AssigneeEntry(BaseModel):
    subject_type: str   # 'user' | 'group'
    subject_id: str


class TicketBody(BaseModel):
    title: str
    description: str = ""
    priority: str = "normal"
    due_date: int | None = None            # ms or None
    clients: list[str] = []
    assignees: list[AssigneeEntry] = []
    # Permission request: set when the ticket comes from the dialog "You are missing a
    # permission". Then the support group is assigned, EVEN
    # if the creator has no 'ticket_assign' - otherwise the report lands
    # with nobody. Title and target are set by the frontend in this case.
    perm_request: bool = False


def _save_assignees(ticket_id: str, assignees: list[AssigneeEntry]):
    c = _conn()
    c.execute("DELETE FROM ticket_assignees WHERE ticket_id = ?", (ticket_id,))
    for a in assignees:
        if a.subject_type in ("user", "group") and a.subject_id:
            c.execute("INSERT OR IGNORE INTO ticket_assignees (ticket_id, subject_type, subject_id) "
                      "VALUES (?, ?, ?)", (ticket_id, a.subject_type, a.subject_id))
    c.commit()


def _save_clients(ticket_id: str, clients: list[str]):
    c = _conn()
    c.execute("DELETE FROM ticket_clients WHERE ticket_id = ?", (ticket_id,))
    for cid in clients:
        if cid:
            c.execute("INSERT OR IGNORE INTO ticket_clients (ticket_id, client_id) VALUES (?, ?)",
                      (ticket_id, cid))
    c.commit()


@router.post("")
def create_ticket(body: TicketBody, user: dict = Depends(get_current_user)):
    require_perm(user, "ticket_create")
    if not body.title.strip():
        raise HTTPException(400, "Title missing")
    if body.priority not in VALID_PRIO:
        raise HTTPException(400, "Invalid priority")
    tid = uuid.uuid4().hex
    now = _now()
    _conn().execute(
        "INSERT INTO tickets (id, title, description, status, priority, created_by, "
        "created_at, updated_at, due_date) VALUES (?, ?, ?, 'open', ?, ?, ?, ?, ?)",
        (tid, body.title.strip(), body.description, body.priority,
         user["username"], now, now, body.due_date))
    _conn().commit()
    _save_clients(tid, body.clients)
    # Assigning directly on creation only with ticket_assign - otherwise silently empty.
    if body.assignees and user_has_permission(user, "ticket_assign"):
        _save_assignees(tid, body.assignees)
    elif body.perm_request:
        # Permission request: always to the support group, regardless of
        # 'ticket_assign'. If the group does not exist, the ticket stays
        # unassigned - it is still created and visible.
        grp = db.get_group_by_name(db.DEFAULT_GROUP_SUPPORT)
        if grp:
            _save_assignees(tid, [AssigneeEntry(subject_type="group",
                                                subject_id=grp["id"])])
    db.add_audit_entry(user["username"], "ticket.created", target=tid,
                       details=body.title.strip())
    vis.log("ticket", tid, user, "ticket.created", body.title.strip())
    return _full(dict(_conn().execute("SELECT * FROM tickets WHERE id = ?", (tid,)).fetchone()), user)


# ------------------------------------------------------------------
# Automatic tickets (notification rules, channel "ticket")
# ------------------------------------------------------------------
# Reports that come FROM a client (offline, thresholds, services ...) become a
# ticket for the support group. While a ticket with the same auto_key is still
# open/in progress, a repeat is added as a comment instead of a new ticket.

SYSTEM_USER = "system"


def auto_ticket(title: str, text: str = "", client_id: str | None = None,
                priority: str = "normal", auto_key: str = "", source: str = "") -> str:
    if priority not in VALID_PRIO:
        priority = "normal"
    c = _conn()
    now = _now()
    row = None
    if auto_key:
        row = c.execute(
            "SELECT id FROM tickets WHERE auto_key = ? AND status IN ('open','in_progress')"
            " ORDER BY created_at DESC LIMIT 1", (auto_key,)).fetchone()
    if row:
        tid = row["id"]
        c.execute(
            "INSERT INTO ticket_comments (id, ticket_id, author, author_id, text,"
            " visibility, created_at) VALUES (?, ?, ?, ?, ?, 'all', ?)",
            (uuid.uuid4().hex, tid, SYSTEM_USER, None,
             f"Repeated: {title}" + (f"\n{text}" if text else ""), now))
        c.commit()
        _touch(tid)
        return tid
    tid = uuid.uuid4().hex
    desc = text + (f"\n\n— created automatically by the notification rule „{source}“" if source else "")
    c.execute(
        "INSERT INTO tickets (id, title, description, status, priority, created_by, "
        "created_at, updated_at, due_date, auto_key) VALUES (?, ?, ?, 'open', ?, ?, ?, ?, NULL, ?)",
        (tid, (title or "Notification").strip()[:200], desc, priority, SYSTEM_USER,
         now, now, auto_key or None))
    c.commit()
    if client_id:
        _save_clients(tid, [client_id])
    grp = db.get_group_by_name(db.DEFAULT_GROUP_SUPPORT)
    if grp:
        _save_assignees(tid, [AssigneeEntry(subject_type="group", subject_id=grp["id"])])
    db.add_audit_entry(SYSTEM_USER, "ticket.created", target=tid, details=title)
    return tid


def attach_auto(ticket_id: str, filename: str, data: bytes, mime: str) -> None:
    """File of an automatic ticket (e.g. the screenshot of an alert)."""
    if not data or len(data) > MAX_FILE_BYTES:
        return
    fid = uuid.uuid4().hex
    d = FILES_DIR / ticket_id
    d.mkdir(parents=True, exist_ok=True)
    (d / fid).write_bytes(data)
    _conn().execute(
        "INSERT INTO ticket_files (id, ticket_id, filename, size, mime, uploaded_by, created_at) "
        "VALUES (?, ?, ?, ?, ?, ?, ?)", (fid, ticket_id, filename, len(data), mime, SYSTEM_USER, _now()))
    _conn().commit()
    _touch(ticket_id)


@router.put("/{ticket_id}")
def update_ticket(ticket_id: str, body: TicketBody,
                        user: dict = Depends(get_current_user)):
    require_perm(user, "ticket_edit")
    t = _get_visible_ticket(user, ticket_id)
    if not body.title.strip():
        raise HTTPException(400, "Title missing")
    if body.priority not in VALID_PRIO:
        raise HTTPException(400, "Invalid priority")
    _conn().execute(
        "UPDATE tickets SET title=?, description=?, priority=?, due_date=?, updated_at=? WHERE id=?",
        (body.title.strip(), body.description, body.priority, body.due_date, _now(), ticket_id))
    _conn().commit()
    _save_clients(ticket_id, body.clients)
    if user_has_permission(user, "ticket_assign"):
        _save_assignees(ticket_id, body.assignees)
    db.add_audit_entry(user["username"], "ticket.updated", target=ticket_id,
                       details=t["title"])
    # Record exactly what changed, for the log.
    changes = []
    if body.title.strip() != t["title"]:
        changes.append(f"Title: \"{t['title']}\" → \"{body.title.strip()}\"")
    if body.priority != t["priority"]:
        changes.append(f"Priority: {t['priority']} → {body.priority}")
    if (body.description or "") != (t["description"] or ""):
        changes.append("Description changed")
    if body.due_date != t["due_date"]:
        changes.append("Due date changed")
    vis.log("ticket", ticket_id, user, "ticket.updated",
            "; ".join(changes) or "no content changes")
    return _full(_get_visible_ticket(user, ticket_id), user)


@router.delete("/{ticket_id}")
def delete_ticket(ticket_id: str, user: dict = Depends(get_current_user)):
    require_perm(user, "ticket_delete")
    t = _get_visible_ticket(user, ticket_id)
    c = _conn()
    # Clean up comment shares as well
    c.execute("DELETE FROM ticket_comment_shares WHERE comment_id IN"
              " (SELECT id FROM ticket_comments WHERE ticket_id = ?)", (ticket_id,))
    for table in ("ticket_assignees", "ticket_clients", "ticket_comments", "ticket_files"):
        c.execute(f"DELETE FROM {table} WHERE ticket_id = ?", (ticket_id,))
    c.execute("DELETE FROM tickets WHERE id = ?", (ticket_id,))
    c.commit()
    # Delete attachments from disk (best effort).
    import shutil
    shutil.rmtree(FILES_DIR / ticket_id, ignore_errors=True)
    db.add_audit_entry(user["username"], "ticket.deleted", target=ticket_id,
                       details=t["title"])
    vis.clear_log("ticket", ticket_id)
    return {"ok": True}


# ------------------------------------------------------------------
# Assign / status / comments
# ------------------------------------------------------------------

class AssignBody(BaseModel):
    assignees: list[AssigneeEntry]


@router.put("/{ticket_id}/assignees")
def set_assignees(ticket_id: str, body: AssignBody,
                        user: dict = Depends(get_current_user)):
    require_perm(user, "ticket_assign")
    t = _get_visible_ticket(user, ticket_id)
    _save_assignees(ticket_id, body.assignees)
    _touch(ticket_id)
    db.add_audit_entry(user["username"], "ticket.assigned", target=ticket_id,
                       details=f"{t['title']}: {len(body.assignees)} assignment(s)")
    vis.log("ticket", ticket_id, user, "ticket.assignees",
            f"{len(body.assignees)} assignment(s)")
    return _full(_get_visible_ticket(user, ticket_id), user)


class StatusBody(BaseModel):
    status: str


@router.put("/{ticket_id}/status")
def set_status(ticket_id: str, body: StatusBody,
                     user: dict = Depends(get_current_user)):
    require_perm(user, "ticket_resolve")
    t = _get_visible_ticket(user, ticket_id)
    if body.status not in VALID_STATUS:
        raise HTTPException(400, "Invalid status")
    resolved_at, resolved_by = t["resolved_at"], t["resolved_by"]
    if body.status == "resolved" and t["status"] != "resolved":
        resolved_at, resolved_by = _now(), user["username"]
    if body.status in ("open", "in_progress"):
        resolved_at, resolved_by = None, None
    _conn().execute(
        "UPDATE tickets SET status=?, resolved_at=?, resolved_by=?, updated_at=? WHERE id=?",
        (body.status, resolved_at, resolved_by, _now(), ticket_id))
    _conn().commit()
    db.add_audit_entry(user["username"], f"ticket.status_{body.status}", target=ticket_id,
                       details=t["title"])
    vis.log("ticket", ticket_id, user, "ticket.status",
            f"{t['status']} → {body.status}")
    return _full(_get_visible_ticket(user, ticket_id), user)


class CommentBody(BaseModel):
    text: str
    visibility: str = "all"            # all | private | custom
    # Entries: {"type": "user"|"group", "id": "..."} - plain IDs = users.
    shared_with: list = []


def _vis_label(v: str) -> str:
    return {"all": "everyone", "private": "only me",
            "custom": "specific users"}.get(v, v)


@router.post("/{ticket_id}/comments")
def add_comment(ticket_id: str, body: CommentBody,
                      user: dict = Depends(get_current_user)):
    require_perm(user, "ticket_comment")
    _get_visible_ticket(user, ticket_id)
    text = (body.text or "").strip()
    if not text:
        raise HTTPException(400, "The comment is empty")
    v = vis.normalize_visibility(body.visibility)
    cid = uuid.uuid4().hex
    _conn().execute(
        "INSERT INTO ticket_comments (id, ticket_id, author, author_id, text,"
        " visibility, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        (cid, ticket_id, user["username"], user["id"], text, v, _now()))
    _conn().commit()
    if v == "custom":
        vis.set_shares("ticket_comment_shares", "comment_id", cid, body.shared_with)
    _touch(ticket_id)
    vis.log("ticket", ticket_id, user, "comment.created",
            f"{_vis_label(v)}: {text[:60]}")
    return _full(_get_visible_ticket(user, ticket_id), user)


@router.delete("/{ticket_id}/comments/{comment_id}")
def delete_comment(ticket_id: str, comment_id: str,
                         user: dict = Depends(get_current_user)):
    require_perm(user, "ticket_comment")
    _get_visible_ticket(user, ticket_id)
    row = _conn().execute(
        "SELECT * FROM ticket_comments WHERE id = ? AND ticket_id = ?",
        (comment_id, ticket_id)).fetchone()
    if not row:
        raise HTTPException(404, "Comment not found")
    c = dict(row)
    if not vis.may_modify(user, c):
        raise HTTPException(403, "Only the author may delete this comment")
    _conn().execute("DELETE FROM ticket_comment_shares WHERE comment_id = ?", (comment_id,))
    _conn().execute("DELETE FROM ticket_comments WHERE id = ?", (comment_id,))
    _conn().commit()
    _touch(ticket_id)
    vis.log("ticket", ticket_id, user, "comment.deleted",
            c["text"][:60] if vis.may_see(user, c) else "(private comment)")
    return _full(_get_visible_ticket(user, ticket_id), user)


# ------------------------------------------------------------------
# Activity log of the ticket
# ------------------------------------------------------------------

@router.get("/{ticket_id}/activity")
def ticket_activity(ticket_id: str, user: dict = Depends(get_current_user)):
    require_perm(user, "ticket_read")
    _get_visible_ticket(user, ticket_id)
    entries = vis.get_log("ticket", ticket_id)
    for e in entries:
        e["label"] = vis.ACTION_LABELS.get(e["action"], e["action"])
    return entries


@router.get("/meta/users")
def ticket_users(user: dict = Depends(get_current_user)):
    """Selection list for the comment visibility 'specific users':
    users AND groups (unmanaged AD groups are marked)."""
    require_perm(user, "ticket_read")
    return {
        "users": [{"id": u["id"], "username": u["username"]}
                  for u in db.list_users() if u["id"] != user["id"]],
        "groups": [{"id": g["id"], "name": g["name"],
                    "is_ad_group": bool(g.get("is_ad_group")),
                    "unmanaged": bool(g.get("unmanaged"))}
                   for g in db.list_groups()],
    }


# ------------------------------------------------------------------
# File attachments (screenshots etc.) - upload as a raw body (no multipart).
# ------------------------------------------------------------------

@router.post("/{ticket_id}/files")
async def upload_file(ticket_id: str, request: Request, filename: str = "file",
                      user: dict = Depends(get_current_user)):
    require_perm(user, "ticket_comment")
    _get_visible_ticket(user, ticket_id)
    data = await request.body()
    if not data:
        raise HTTPException(400, "Empty upload")
    if len(data) > MAX_FILE_BYTES:
        raise HTTPException(413, "File too large (max. 25 MB)")
    # Sanitize the file name (basename only, no paths).
    safe_name = pathlib.Path(filename).name or "file"
    fid = uuid.uuid4().hex
    target_dir = FILES_DIR / ticket_id
    target_dir.mkdir(parents=True, exist_ok=True)
    (target_dir / fid).write_bytes(data)
    _conn().execute(
        "INSERT INTO ticket_files (id, ticket_id, filename, size, mime, uploaded_by, created_at) "
        "VALUES (?, ?, ?, ?, ?, ?, ?)",
        (fid, ticket_id, safe_name, len(data),
         request.headers.get("content-type") or "application/octet-stream",
         user["username"], _now()))
    _conn().commit()
    _touch(ticket_id)
    vis.log("ticket", ticket_id, user, "file.uploaded", safe_name)
    return _full(_get_visible_ticket(user, ticket_id), user)


@router.get("/{ticket_id}/files/{file_id}")
def download_file(ticket_id: str, file_id: str,
                        user: dict = Depends(get_current_user)):
    require_perm(user, "ticket_read")
    _get_visible_ticket(user, ticket_id)
    row = _conn().execute(
        "SELECT * FROM ticket_files WHERE id = ? AND ticket_id = ?",
        (file_id, ticket_id)).fetchone()
    if not row:
        raise HTTPException(404, "File not found")
    path = FILES_DIR / ticket_id / file_id
    if not path.exists():
        raise HTTPException(404, "File missing on the server")
    return FileResponse(path, media_type=row["mime"] or "application/octet-stream",
                        filename=row["filename"])


@router.delete("/{ticket_id}/files/{file_id}")
def delete_file(ticket_id: str, file_id: str,
                      user: dict = Depends(get_current_user)):
    require_perm(user, "ticket_edit")
    _get_visible_ticket(user, ticket_id)
    frow = _conn().execute(
        "SELECT filename FROM ticket_files WHERE id = ? AND ticket_id = ?",
        (file_id, ticket_id)).fetchone()
    _conn().execute("DELETE FROM ticket_files WHERE id = ? AND ticket_id = ?",
                    (file_id, ticket_id))
    _conn().commit()
    try:
        (FILES_DIR / ticket_id / file_id).unlink()
    except OSError:
        pass
    _touch(ticket_id)
    vis.log("ticket", ticket_id, user, "file.deleted",
            frow["filename"] if frow else file_id)
    return _full(_get_visible_ticket(user, ticket_id), user)


# Selection lists for the assignment dialog.
@router.get("/meta/support-group")
def support_group(user: dict = Depends(get_current_user)):
    """The default support group - for the dialog on missing rights.
    Deliberately needs only a login: whoever may open a ticket must
    also be allowed to know where it goes."""
    grp = db.get_group_by_name(db.DEFAULT_GROUP_SUPPORT)
    return {"id": grp["id"] if grp else None,
            "name": db.DEFAULT_GROUP_SUPPORT,
            "exists": bool(grp)}


@router.get("/meta/subjects")
def assign_subjects(user: dict = Depends(get_current_user)):
    require_perm(user, "ticket_read")
    users = [{"id": u["id"], "label": u.get("display_name") or u["username"]}
             for u in db.list_users()]
    # Pass flags along so the frontend can sort unmanaged AD groups into
    # a folder of their own.
    groups = [{"id": g["id"], "label": g["name"], "name": g["name"],
               "is_ad_group": bool(g.get("is_ad_group")),
               "unmanaged": bool(g.get("unmanaged"))}
              for g in db.list_groups()]
    return {"users": users, "groups": groups}
