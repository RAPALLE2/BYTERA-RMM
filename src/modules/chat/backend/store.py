# store.py (module "chat") - persistent data of the chat
# --------------------------------------------------------
# Own SQLite database: backend/data/modules/chat/chat.sqlite (survives
# updates, independent of the core database).
#
#   servers         a "server" (community) with name + icon
#   members         who is on a server, with role owner | admin | member
#   channels        text | voice | stage channels of a server (category =
#                   group heading) and the direct conversations dm | group
#   dm_members      members of dm / group conversations
#   messages        messages of a channel; thread_id set = message in a thread
#   threads         a thread belongs to a channel and starts at a message
#   reactions       emoji reactions per message and user
#   reads           read position per user and channel/thread (unread counts)
from __future__ import annotations

import json
import sqlite3
import threading
import time
import uuid
from pathlib import Path

from app.paths import MODULES_DATA_DIR

DIR = MODULES_DATA_DIR / "chat"
DB = DIR / "chat.sqlite"
FILES = DIR / "files"

_lock = threading.RLock()
_conn: sqlite3.Connection | None = None

SCHEMA = """
CREATE TABLE IF NOT EXISTS servers (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, icon TEXT NOT NULL DEFAULT '',
  owner_id TEXT NOT NULL, created_at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS members (
  server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member', joined_at REAL NOT NULL,
  PRIMARY KEY (server_id, user_id));
CREATE TABLE IF NOT EXISTS channels (
  id TEXT PRIMARY KEY, server_id TEXT REFERENCES servers(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', topic TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '', position INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL DEFAULT '', created_at REAL NOT NULL, last_at REAL NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS dm_members (
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL, PRIMARY KEY (channel_id, user_id));
CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY, channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  root_id TEXT NOT NULL, name TEXT NOT NULL, created_by TEXT NOT NULL,
  created_at REAL NOT NULL, last_at REAL NOT NULL DEFAULT 0, count INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY, channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  thread_id TEXT, author_id TEXT NOT NULL, text TEXT NOT NULL DEFAULT '',
  reply_to TEXT, files TEXT NOT NULL DEFAULT '[]', mentions TEXT NOT NULL DEFAULT '[]',
  created_at REAL NOT NULL, edited_at REAL, deleted INTEGER NOT NULL DEFAULT 0, system INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS ix_msg_chan ON messages(channel_id, thread_id, created_at);
CREATE TABLE IF NOT EXISTS reactions (
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL, emoji TEXT NOT NULL, PRIMARY KEY (message_id, user_id, emoji));
CREATE TABLE IF NOT EXISTS dm_closed (
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL, at REAL NOT NULL, PRIMARY KEY (channel_id, user_id));
CREATE TABLE IF NOT EXISTS reads (
  user_id TEXT NOT NULL, target TEXT NOT NULL, at REAL NOT NULL, PRIMARY KEY (user_id, target));
"""


def _db() -> sqlite3.Connection:
    global _conn
    if _conn is None:
        DIR.mkdir(parents=True, exist_ok=True)
        FILES.mkdir(parents=True, exist_ok=True)
        c = sqlite3.connect(str(DB), check_same_thread=False, isolation_level=None)
        c.row_factory = sqlite3.Row
        c.execute("PRAGMA journal_mode=WAL")
        c.execute("PRAGMA foreign_keys=ON")
        c.executescript(SCHEMA)
        _conn = c
    return _conn


def q(sql: str, args=()) -> list[dict]:
    with _lock:
        return [dict(r) for r in _db().execute(sql, args).fetchall()]


def one(sql: str, args=()) -> dict | None:
    r = q(sql, args)
    return r[0] if r else None


def run(sql: str, args=()) -> None:
    with _lock:
        _db().execute(sql, args)


def new_id() -> str:
    return uuid.uuid4().hex[:16]


now = time.time


# ------------------------------------------------------------------ servers
def create_server(name: str, icon: str, owner: str) -> dict:
    sid, t = new_id(), now()
    with _lock:
        run("INSERT INTO servers(id,name,icon,owner_id,created_at) VALUES(?,?,?,?,?)", (sid, name, icon, owner, t))
        run("INSERT INTO members(server_id,user_id,role,joined_at) VALUES(?,?,?,?)", (sid, owner, "owner", t))
        add_channel(sid, "text", "general", "Text channels", owner, 0)
        add_channel(sid, "voice", "General", "Voice channels", owner, 1)
    return get_server(sid)


def get_server(server_id: str) -> dict | None:
    return one("SELECT * FROM servers WHERE id=?", (server_id,))


def my_servers(user_id: str) -> list[dict]:
    return q("SELECT s.*, m.role FROM servers s JOIN members m ON m.server_id=s.id WHERE m.user_id=? "
             "ORDER BY s.created_at", (user_id,))


def role(server_id: str, user_id: str) -> str | None:
    r = one("SELECT role FROM members WHERE server_id=? AND user_id=?", (server_id, user_id))
    return r["role"] if r else None


def members(server_id: str) -> list[dict]:
    return q("SELECT user_id, role, joined_at FROM members WHERE server_id=? ORDER BY joined_at", (server_id,))


def set_member(server_id: str, user_id: str, role_: str | None) -> None:
    if role_ is None:
        run("DELETE FROM members WHERE server_id=? AND user_id=?", (server_id, user_id))
    else:
        run("INSERT INTO members(server_id,user_id,role,joined_at) VALUES(?,?,?,?) "
            "ON CONFLICT(server_id,user_id) DO UPDATE SET role=excluded.role", (server_id, user_id, role_, now()))


# ------------------------------------------------------------------ channels
def add_channel(server_id: str | None, kind: str, name: str, category: str, by: str, position: int | None = None) -> dict:
    cid = new_id()
    if position is None:
        r = one("SELECT COALESCE(MAX(position),-1)+1 AS p FROM channels WHERE server_id IS ?", (server_id,))
        position = r["p"] if r else 0
    run("INSERT INTO channels(id,server_id,kind,name,category,position,created_by,created_at,last_at) "
        "VALUES(?,?,?,?,?,?,?,?,?)", (cid, server_id, kind, name, category, position, by, now(), 0))
    return get_channel(cid)


def get_channel(channel_id: str) -> dict | None:
    return one("SELECT * FROM channels WHERE id=?", (channel_id,))


def channels(server_id: str) -> list[dict]:
    return q("SELECT * FROM channels WHERE server_id=? ORDER BY position, created_at", (server_id,))


def dm_list(user_id: str) -> list[dict]:
    # closed conversations stay hidden until a newer message arrives
    rows = q("SELECT c.* FROM channels c JOIN dm_members d ON d.channel_id=c.id "
             "LEFT JOIN dm_closed x ON x.channel_id=c.id AND x.user_id=d.user_id "
             "WHERE d.user_id=? AND (x.at IS NULL OR c.last_at > x.at) "
             "ORDER BY c.last_at DESC, c.created_at DESC", (user_id,))
    for r in rows:
        r["members"] = [x["user_id"] for x in q("SELECT user_id FROM dm_members WHERE channel_id=?", (r["id"],))]
    return rows


def close_dm(channel_id: str, user_id: str) -> None:
    """Remove the conversation from the user's list; the messages are kept."""
    run("INSERT INTO dm_closed(channel_id,user_id,at) VALUES(?,?,?) "
        "ON CONFLICT(channel_id,user_id) DO UPDATE SET at=excluded.at", (channel_id, user_id, now()))


def leave_group(channel_id: str, user_id: str) -> int:
    """Leave a group conversation; returns the remaining member count (0 = deleted)."""
    run("DELETE FROM dm_members WHERE channel_id=? AND user_id=?", (channel_id, user_id))
    left = len(dm_members(channel_id))
    if not left:
        run("DELETE FROM channels WHERE id=?", (channel_id,))
    return left


def dm_members(channel_id: str) -> list[str]:
    return [x["user_id"] for x in q("SELECT user_id FROM dm_members WHERE channel_id=?", (channel_id,))]


def find_or_create_dm(users: list[str], by: str, name: str = "", group: bool = False) -> dict:
    users = sorted(set(users))
    if len(users) == 2 and not name and not group:
        for c in q("SELECT c.id FROM channels c WHERE c.kind='dm'"):
            if sorted(dm_members(c["id"])) == users:
                run("DELETE FROM dm_closed WHERE channel_id=? AND user_id=?", (c["id"], by))
                return get_channel(c["id"])
    kind = "dm" if len(users) == 2 and not name and not group else "group"
    ch = add_channel(None, kind, name, "", by, 0)
    for u in users:
        run("INSERT OR IGNORE INTO dm_members(channel_id,user_id) VALUES(?,?)", (ch["id"], u))
    return get_channel(ch["id"])


# ------------------------------------------------------------------ messages
def _decorate(rows: list[dict]) -> list[dict]:
    ids = [r["id"] for r in rows]
    reacts: dict[str, dict[str, list[str]]] = {}
    if ids:
        marks = ",".join("?" * len(ids))
        for x in q(f"SELECT message_id, user_id, emoji FROM reactions WHERE message_id IN ({marks})", ids):
            reacts.setdefault(x["message_id"], {}).setdefault(x["emoji"], []).append(x["user_id"])
        th = {t["root_id"]: t for t in q(f"SELECT * FROM threads WHERE root_id IN ({marks})", ids)}
    else:
        th = {}
    for r in rows:
        r["files"] = json.loads(r.get("files") or "[]")
        r["mentions"] = json.loads(r.get("mentions") or "[]")
        r["reactions"] = reacts.get(r["id"], {})
        r["thread"] = th.get(r["id"])
        if r.get("deleted"):
            r["text"], r["files"] = "", []
    return rows


def messages(channel_id: str, thread_id: str | None, before: float | None, limit: int = 50) -> list[dict]:
    sql = "SELECT * FROM messages WHERE channel_id=? AND thread_id IS ?"
    args: list = [channel_id, thread_id]
    if before:
        sql += " AND created_at < ?"
        args.append(before)
    sql += " ORDER BY created_at DESC LIMIT ?"
    args.append(limit)
    return _decorate(list(reversed(q(sql, args))))


def get_message(mid: str) -> dict | None:
    r = one("SELECT * FROM messages WHERE id=?", (mid,))
    return _decorate([r])[0] if r else None


def add_message(channel_id: str, thread_id: str | None, author: str, text: str, reply_to: str | None,
                files: list, mentions: list, system: bool = False) -> dict:
    mid, t = new_id(), now()
    with _lock:
        run("INSERT INTO messages(id,channel_id,thread_id,author_id,text,reply_to,files,mentions,created_at,system) "
            "VALUES(?,?,?,?,?,?,?,?,?,?)", (mid, channel_id, thread_id, author, text, reply_to,
                                            json.dumps(files), json.dumps(mentions), t, 1 if system else 0))
        run("UPDATE channels SET last_at=? WHERE id=?", (t, channel_id))
        if thread_id:
            run("UPDATE threads SET last_at=?, count=count+1 WHERE id=?", (t, thread_id))
        run("INSERT INTO reads(user_id,target,at) VALUES(?,?,?) ON CONFLICT(user_id,target) DO UPDATE SET at=excluded.at",
            (author, thread_id or channel_id, t))
    return get_message(mid)


def edit_message(mid: str, text: str) -> None:
    run("UPDATE messages SET text=?, edited_at=? WHERE id=?", (text, now(), mid))


def delete_message(mid: str) -> None:
    run("UPDATE messages SET deleted=1, text='', files='[]' WHERE id=?", (mid,))


def toggle_reaction(mid: str, user: str, emoji: str) -> None:
    with _lock:
        if one("SELECT 1 AS x FROM reactions WHERE message_id=? AND user_id=? AND emoji=?", (mid, user, emoji)):
            run("DELETE FROM reactions WHERE message_id=? AND user_id=? AND emoji=?", (mid, user, emoji))
        else:
            run("INSERT INTO reactions(message_id,user_id,emoji) VALUES(?,?,?)", (mid, user, emoji))


# ------------------------------------------------------------------ threads
def create_thread(channel_id: str, root_id: str, name: str, by: str) -> dict:
    ex = one("SELECT * FROM threads WHERE root_id=?", (root_id,))
    if ex:
        return ex
    tid = new_id()
    run("INSERT INTO threads(id,channel_id,root_id,name,created_by,created_at,last_at) VALUES(?,?,?,?,?,?,?)",
        (tid, channel_id, root_id, name, by, now(), now()))
    return one("SELECT * FROM threads WHERE id=?", (tid,))


def get_thread(tid: str) -> dict | None:
    return one("SELECT * FROM threads WHERE id=?", (tid,))


def threads(channel_id: str) -> list[dict]:
    return q("SELECT * FROM threads WHERE channel_id=? ORDER BY last_at DESC", (channel_id,))


def _thread_unread(user: str, t: dict) -> dict:
    """{"new": never opened and started by someone else, "unread": replies since the last visit}."""
    r = one("SELECT at FROM reads WHERE user_id=? AND target=?", (user, t["id"]))
    since = r["at"] if r else 0
    n = one("SELECT COUNT(*) AS n FROM messages WHERE thread_id=? AND created_at>? AND author_id<>? AND deleted=0",
            (t["id"], since, user))["n"]
    return {"new": not r and t["created_by"] != user, "unread": n}


def threads_overview(channel_id: str, user: str) -> list[dict]:
    """Threads/posts of a channel with starter message, counts and read state (forum view, threads list)."""
    out = []
    for t in threads(channel_id):
        root = get_message(t["root_id"]) or {}
        rx = root.get("reactions") or {}
        top = max(rx.items(), key=lambda kv: len(kv[1]), default=None)
        out.append({**t, **_thread_unread(user, t),
                    "author_id": root.get("author_id") or t["created_by"],
                    "preview": "" if root.get("deleted") else (root.get("text") or "")[:300],
                    "files": len(root.get("files") or []),
                    "reaction": {"emoji": top[0], "count": len(top[1])} if top else None,
                    "reactions": sum(len(v) for v in rx.values())})
    return out


def active_threads(channel_ids: list[str], user: str, days: float = 7, per_channel: int = 8) -> dict[str, list[dict]]:
    """Sidebar: recently active threads below their text channel (like Discord)."""
    cut = now() - days * 86400
    out: dict[str, list[dict]] = {}
    for cid in channel_ids:
        rows = q("SELECT * FROM threads WHERE channel_id=? AND last_at>=? ORDER BY last_at DESC LIMIT ?",
                 (cid, cut, per_channel))
        if rows:
            out[cid] = [{"id": t["id"], "name": t["name"], "count": t["count"], "last_at": t["last_at"],
                         **_thread_unread(user, t)} for t in rows]
    return out


def search(channel_ids: list[str], text: str, limit: int = 50) -> list[dict]:
    if not channel_ids or not text:
        return []
    marks = ",".join("?" * len(channel_ids))
    like = "%" + text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
    rows = q(f"SELECT * FROM messages WHERE channel_id IN ({marks}) AND deleted=0 AND system=0 "
             f"AND text LIKE ? ESCAPE '\\' ORDER BY created_at DESC LIMIT ?", [*channel_ids, like, limit])
    return _decorate(rows)


# ------------------------------------------------------------------ unread
def mark_read(user: str, target: str) -> None:
    run("INSERT INTO reads(user_id,target,at) VALUES(?,?,?) ON CONFLICT(user_id,target) DO UPDATE SET at=excluded.at",
        (user, target, now()))


def unread(user: str, channel_ids: list[str]) -> dict[str, dict]:
    """{channel_id: {"unread": n, "mentions": n}} - only main-channel messages."""
    out = {}
    for cid in channel_ids:
        r = one("SELECT at FROM reads WHERE user_id=? AND target=?", (user, cid))
        since = r["at"] if r else 0
        rows = q("SELECT mentions FROM messages WHERE channel_id=? AND thread_id IS NULL AND created_at>? "
                 "AND author_id<>? AND deleted=0 AND system=0", (cid, since, user))
        if rows:
            m = sum(1 for x in rows if user in json.loads(x["mentions"] or "[]") or "@everyone" in (x["mentions"] or ""))
            out[cid] = {"unread": len(rows), "mentions": m}
    return out
