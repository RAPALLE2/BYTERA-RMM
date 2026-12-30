"""
home_routes.py - data for the personal home (feature/home.js)
=============================================================

ONE request delivers all widgets of "My home". Every section is built on its
own: a missing module, a missing right or an error affects only that widget
({"state": "off" | "denied" | "error", ...}), never the whole page.

  tickets   open tickets assigned to me (directly or via one of my groups)
  clients   "my" devices: clients of my open tickets + clients I have an
            explicit permission for (user or group grant on that client)
  finance   balance per currency over my visible wallets + next due entries
  calls     missed calls I have not looked at yet
  chat      unread messages (per conversation)
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException

from app import db, modules
from app.auth import get_current_user

router = APIRouter(prefix="/api/home", tags=["home"])


def _section(fn):
    try:
        return {"state": "ok", **fn()}
    except HTTPException as e:
        return {"state": "denied" if e.status_code in (401, 403) else "error", "error": str(e.detail)}
    except Exception as e:                                # noqa: BLE001 - isolate the widget
        return {"state": "error", "error": str(e)[:300]}


def _mod(mid: str, name: str):
    if not modules.is_enabled(mid):
        return None
    return modules.use(mid, name)


@router.get("")
def home(user: dict = Depends(get_current_user)):
    out: dict = {"user": {"name": user.get("display_name") or user["username"]}}
    my_groups = set(db.get_user_group_ids(user.get("id") or ""))
    ticket_clients: set[str] = set()

    # ---------------------------------------------------------------- tickets
    tk = _mod("tickets", "tickets_routes")
    if tk is None:
        out["tickets"] = {"state": "off"}
    else:
        def _tickets():
            mine = []
            for t in tk.list_tickets(user=user):
                if t.get("status") not in ("open", "in_progress"):
                    continue
                ass = t.get("assignees") or []
                hit = any((a.get("subject_type") == "user" and a.get("subject_id") == user.get("id")) or
                          (a.get("subject_type") == "group" and a.get("subject_id") in my_groups) for a in ass)
                if hit:
                    mine.append({"id": t["id"], "title": t.get("title"), "status": t.get("status"),
                                 "priority": t.get("priority"), "updated_at": t.get("updated_at"),
                                 "due_date": t.get("due_date"), "clients": t.get("clients") or []})
                    for c in t.get("clients") or []:
                        ticket_clients.add(c if isinstance(c, str) else c.get("id") or c.get("client_id") or "")
            prio = {"critical": 0, "high": 1, "normal": 2, "low": 3}
            mine.sort(key=lambda x: (prio.get(x.get("priority"), 9), -(x.get("updated_at") or 0)))
            return {"items": mine[:30], "total": len(mine)}
        out["tickets"] = _tickets_res = _section(_tickets)

    # ---------------------------------------------------------------- clients
    def _clients():
        subj = [("user", user.get("id") or "")] + [("group", g) for g in my_groups]
        ids = set(ticket_clients)
        for st, sid in subj:
            for r in db._conn.execute(
                    "SELECT DISTINCT scope FROM permission_grants WHERE subject_type = ? AND subject_id = ? "
                    "AND effect = 'allow' AND scope NOT IN ('global', '*') AND scope NOT LIKE '%:%'",
                    (st, sid)).fetchall():
                ids.add(r["scope"])
        ids.discard("")
        from app.sockets import state as _st
        items = []
        for cid in ids:
            c = db.get_client(cid)
            if not c:
                continue
            items.append({"id": cid, "name": c.get("display_name") or c.get("hostname") or cid,
                          "online": bool(_st.is_online(cid)), "platform": c.get("platform") or "",
                          "from_ticket": cid in ticket_clients})
        items.sort(key=lambda x: (not x["online"], x["name"].lower()))
        return {"items": items[:40], "total": len(items)}
    out["clients"] = _section(_clients)

    # ---------------------------------------------------------------- finance
    fin = _mod("finance", "finance_routes")
    if fin is None:
        out["finance"] = {"state": "off"}
    else:
        def _finance():
            o = fin.overview(user=user)
            return {"totals": o.get("totals") or {}, "upcoming": (o.get("upcoming") or [])[:5],
                    "wallets": len(o.get("wallets") or [])}
        out["finance"] = _section(_finance)

    # ---------------------------------------------------------------- calls
    calls = _mod("calls", "calls_routes")
    if calls is None:
        out["calls"] = {"state": "off"}
    else:
        out["calls"] = _section(lambda: {"items": calls.missed_calls(user=user)["missed"]})

    # ---------------------------------------------------------------- chat
    chat = _mod("collab", "chat_routes")
    if chat is None:
        out["chat"] = {"state": "off"}
    else:
        out["chat"] = _section(lambda: chat.unread_summary(user=user))
    return out
