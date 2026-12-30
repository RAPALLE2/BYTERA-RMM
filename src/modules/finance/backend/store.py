"""
store.py (module "finance") - wallets, bookings and recurring costs
===================================================================
Own SQLite file: data/modules/finance/finance.sqlite

  wallets   one per user automatically ("My wallet"), plus team wallets that
            belong to a GROUP (preferred) or a single user
  entries   income / expense bookings; amounts in cents, each with its own
            currency (a wallet has a default currency)
            recurring entries (monthly/quarterly/yearly) are templates with
            next_due + reminder days; "book" creates the real booking and moves
            next_due on (automatically if auto_book is set)
            optional link to a device (client_id) - e.g. "server X costs 12 €/month"

Only an OVERVIEW - no real payments.
"""
from __future__ import annotations

import sqlite3
import threading
import time
import uuid
from datetime import date

from app.paths import MODULES_DATA_DIR

DIR = MODULES_DATA_DIR / "finance"
FILE = DIR / "finance.sqlite"
_lock = threading.RLock()
_conn: sqlite3.Connection | None = None

CURRENCIES = ["EUR", "USD", "GBP", "CHF", "PLN", "CZK", "SEK", "NOK", "DKK", "JPY", "CAD", "AUD", "TRY"]
RECURRING = ("none", "monthly", "quarterly", "yearly")


def conn() -> sqlite3.Connection:
    global _conn
    with _lock:
        if _conn is None:
            DIR.mkdir(parents=True, exist_ok=True)
            c = sqlite3.connect(str(FILE), check_same_thread=False)
            c.row_factory = sqlite3.Row
            c.executescript("""
            PRAGMA journal_mode=WAL;
            CREATE TABLE IF NOT EXISTS wallets (
                id TEXT PRIMARY KEY, name TEXT NOT NULL, owner_type TEXT NOT NULL,
                owner_id TEXT NOT NULL, currency TEXT NOT NULL DEFAULT 'EUR',
                note TEXT DEFAULT '', personal INTEGER DEFAULT 0, created_at INTEGER);
            CREATE TABLE IF NOT EXISTS entries (
                id TEXT PRIMARY KEY, wallet_id TEXT NOT NULL, kind TEXT NOT NULL,
                amount_cents INTEGER NOT NULL, currency TEXT NOT NULL, title TEXT NOT NULL,
                category TEXT DEFAULT '', counterparty TEXT DEFAULT '', date TEXT NOT NULL,
                client_id TEXT DEFAULT '', recurring TEXT DEFAULT 'none', next_due TEXT DEFAULT '',
                remind_days INTEGER DEFAULT 7, auto_book INTEGER DEFAULT 0, active INTEGER DEFAULT 1,
                template_id TEXT DEFAULT '', note TEXT DEFAULT '', created_by TEXT DEFAULT '',
                created_at INTEGER, reminded_for TEXT DEFAULT '');
            CREATE INDEX IF NOT EXISTS ix_entries_wallet ON entries(wallet_id, date);
            """)
            _conn = c
        return _conn


def _rows(sql: str, args=()) -> list[dict]:
    with _lock:
        return [dict(r) for r in conn().execute(sql, args).fetchall()]


def _exec(sql: str, args=()) -> None:
    with _lock:
        conn().execute(sql, args)
        conn().commit()


# ------------------------------------------------------------------ wallets
def ensure_personal(user: dict) -> dict:
    rows = _rows("SELECT * FROM wallets WHERE personal = 1 AND owner_type = 'user' AND owner_id = ?", (user["id"],))
    if rows:
        return rows[0]
    w = {"id": uuid.uuid4().hex[:12], "name": "My wallet", "owner_type": "user", "owner_id": user["id"],
         "currency": "EUR", "note": "", "personal": 1, "created_at": int(time.time())}
    _exec("INSERT INTO wallets (id, name, owner_type, owner_id, currency, note, personal, created_at) VALUES (?,?,?,?,?,?,?,?)",
          tuple(w.values()))
    return w


def wallets() -> list[dict]:
    return _rows("SELECT * FROM wallets ORDER BY personal DESC, name")


def wallet(wid: str) -> dict | None:
    r = _rows("SELECT * FROM wallets WHERE id = ?", (wid,))
    return r[0] if r else None


def create_wallet(name: str, owner_type: str, owner_id: str, currency: str, note: str = "") -> dict:
    wid = uuid.uuid4().hex[:12]
    _exec("INSERT INTO wallets (id, name, owner_type, owner_id, currency, note, personal, created_at) VALUES (?,?,?,?,?,?,0,?)",
          (wid, name, owner_type, owner_id, currency, note, int(time.time())))
    return wallet(wid)


def update_wallet(wid: str, **f) -> dict | None:
    allowed = {k: v for k, v in f.items() if k in ("name", "owner_type", "owner_id", "currency", "note") and v is not None}
    if allowed:
        _exec(f"UPDATE wallets SET {', '.join(k + ' = ?' for k in allowed)} WHERE id = ?", (*allowed.values(), wid))
    return wallet(wid)


def delete_wallet(wid: str) -> None:
    _exec("DELETE FROM entries WHERE wallet_id = ?", (wid,))
    _exec("DELETE FROM wallets WHERE id = ?", (wid,))


# ------------------------------------------------------------------ entries
ENTRY_FIELDS = ("kind", "amount_cents", "currency", "title", "category", "counterparty", "date", "client_id",
                "recurring", "next_due", "remind_days", "auto_book", "active", "note")


def entries(wallet_ids: list[str], date_from: str = "", date_to: str = "") -> list[dict]:
    if not wallet_ids:
        return []
    q = f"SELECT * FROM entries WHERE wallet_id IN ({','.join('?' * len(wallet_ids))})"
    args: list = list(wallet_ids)
    if date_from:
        q += " AND (recurring != 'none' OR date >= ?)"
        args.append(date_from)
    if date_to:
        q += " AND (recurring != 'none' OR date <= ?)"
        args.append(date_to)
    return _rows(q + " ORDER BY date DESC, created_at DESC", args)


def entry(eid: str) -> dict | None:
    r = _rows("SELECT * FROM entries WHERE id = ?", (eid,))
    return r[0] if r else None


def save_entry(wallet_id: str, data: dict, by: str, eid: str | None = None) -> dict:
    vals = {k: data.get(k) for k in ENTRY_FIELDS if k in data}
    if eid:
        if vals:
            _exec(f"UPDATE entries SET {', '.join(k + ' = ?' for k in vals)}, wallet_id = ? WHERE id = ?",
                  (*vals.values(), wallet_id, eid))
        return entry(eid)
    eid = uuid.uuid4().hex[:12]
    vals.setdefault("recurring", "none")
    if vals["recurring"] != "none" and not vals.get("next_due"):
        vals["next_due"] = vals.get("date") or date.today().isoformat()
    cols = ["id", "wallet_id", "created_by", "created_at", *vals.keys()]
    _exec(f"INSERT INTO entries ({', '.join(cols)}) VALUES ({','.join('?' * len(cols))})",
          (eid, wallet_id, by, int(time.time()), *vals.values()))
    return entry(eid)


def delete_entry(eid: str) -> None:
    _exec("DELETE FROM entries WHERE id = ?", (eid,))


def _advance(d: str, rec: str) -> str:
    y, m, dd = (int(x) for x in d.split("-"))
    step = {"monthly": 1, "quarterly": 3, "yearly": 12}.get(rec, 1)
    m += step
    y += (m - 1) // 12
    m = (m - 1) % 12 + 1
    import calendar
    dd = min(dd, calendar.monthrange(y, m)[1])
    return f"{y:04d}-{m:02d}-{dd:02d}"


def book(eid: str, by: str) -> dict | None:
    """Books the next due amount of a recurring entry as a real booking."""
    t = entry(eid)
    if not t or t.get("recurring", "none") == "none" or not t.get("next_due"):
        return None
    real = {k: t[k] for k in ("kind", "amount_cents", "currency", "title", "category", "counterparty", "client_id", "note")}
    real.update({"date": t["next_due"], "recurring": "none"})
    b = save_entry(t["wallet_id"], real, by)
    _exec("UPDATE entries SET template_id = ? WHERE id = ?", (eid, b["id"]))
    _exec("UPDATE entries SET next_due = ?, reminded_for = '' WHERE id = ?", (_advance(t["next_due"], t["recurring"]), eid))
    return b


def due_templates(today: str | None = None) -> list[dict]:
    return _rows("SELECT * FROM entries WHERE recurring != 'none' AND active = 1 AND next_due != '' "
                 "AND next_due <= ?", (today or date.today().isoformat(),))


def upcoming(wallet_ids: list[str], days: int = 45) -> list[dict]:
    if not wallet_ids:
        return []
    from datetime import timedelta
    until = (date.today() + timedelta(days=days)).isoformat()
    return _rows(f"SELECT * FROM entries WHERE recurring != 'none' AND active = 1 AND next_due != '' AND next_due <= ? "
                 f"AND wallet_id IN ({','.join('?' * len(wallet_ids))}) ORDER BY next_due", (until, *wallet_ids))


def mark_reminded(eid: str, for_date: str) -> None:
    _exec("UPDATE entries SET reminded_for = ? WHERE id = ?", (for_date, eid))
