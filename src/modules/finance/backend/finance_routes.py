"""
finance_routes.py (module "finance") - cost & payment tracker
=============================================================
Overview of income and expenses per wallet:
  * every user automatically has a personal wallet
  * team wallets belong to a GROUP (recommended: own groups, owners assigned
    to a matching group) or to a single user
  * see/book: owner (user) or member of the owner group; everything:
    "manage_finance" or full administrators
  * recurring costs (monthly/quarterly/yearly) with reminder or automatic
    booking, optional link to a device
  * export CSV / XLSX / PDF
Only an overview - no real payments.
"""
from __future__ import annotations

import asyncio
import csv
import io
import time
from datetime import date, timedelta

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel

from app import db
from app.auth import get_current_user, user_has_permission, is_super_admin
from rmm_mod_finance import store

router = APIRouter(prefix="/api/finance", tags=["finance"])


# ------------------------------------------------------------------ access
def _all(user: dict) -> bool:
    return is_super_admin(user) or user_has_permission(user, "manage_finance")


def _may_use(user: dict) -> None:
    if not (_all(user) or user_has_permission(user, "use_finance")):
        raise HTTPException(403, "Missing permission: use_finance")


def _groups_of(user: dict) -> set[str]:
    try:
        return set(db.get_user_group_ids(user["id"]))
    except Exception:
        return set()


def _visible(user: dict) -> list[dict]:
    store.ensure_personal(user)
    if _all(user):
        return store.wallets()
    gids = _groups_of(user)
    return [w for w in store.wallets()
            if (w["owner_type"] == "user" and w["owner_id"] == user["id"])
            or (w["owner_type"] == "group" and w["owner_id"] in gids)]


def _wallet_or_403(user: dict, wid: str) -> dict:
    w = next((x for x in _visible(user) if x["id"] == wid), None)
    if not w:
        raise HTTPException(404, "Wallet not found")
    return w


def _owner_label(w: dict) -> str:
    try:
        if w["owner_type"] == "group":
            g = db.get_group(w["owner_id"])
            return f"👥 {g['name']}" if g else "👥 ?"
        u = db.get_user_by_id(w["owner_id"])
        return f"👤 {(u or {}).get('display_name') or (u or {}).get('username') or '?'}"
    except Exception:
        return "?"


def _sum(entries: list[dict]) -> dict:
    """{currency: {"income": c, "expense": c, "balance": c}} - only real bookings."""
    out: dict = {}
    for e in entries:
        if e.get("recurring", "none") != "none":
            continue
        s = out.setdefault(e["currency"], {"income": 0, "expense": 0, "balance": 0})
        amt = int(e.get("amount_cents") or 0)
        if e["kind"] == "income":
            s["income"] += amt
            s["balance"] += amt
        else:
            s["expense"] += amt
            s["balance"] -= amt
    return out


def _month_equiv(e: dict) -> float:
    a = int(e.get("amount_cents") or 0)
    return {"monthly": a, "quarterly": a / 3, "yearly": a / 12}.get(e.get("recurring"), 0)


# ------------------------------------------------------------------ models
class WalletBody(BaseModel):
    name: str
    owner_type: str = "group"          # group | user
    owner_id: str = ""
    currency: str = "EUR"
    note: str = ""


class EntryBody(BaseModel):
    wallet_id: str
    kind: str = "expense"              # income | expense
    amount: float                      # in currency units (e.g. 12.5)
    currency: str = ""
    title: str
    category: str = ""
    counterparty: str = ""
    date: str = ""
    client_id: str = ""
    recurring: str = "none"
    next_due: str = ""
    remind_days: int = 7
    auto_book: bool = False
    active: bool = True
    note: str = ""


def _entry_data(b: EntryBody, w: dict) -> dict:
    if b.kind not in ("income", "expense"):
        raise HTTPException(400, "Type must be income or expense")
    if b.recurring not in store.RECURRING:
        raise HTTPException(400, "Invalid repetition")
    if not b.title.strip():
        raise HTTPException(400, "Please enter a title")
    if b.amount is None or b.amount < 0 or b.amount > 1e11:
        raise HTTPException(400, "Please enter a valid amount (0 or more)")
    d = (b.date or date.today().isoformat())[:10]
    try:
        date.fromisoformat(d)
        if b.next_due:
            date.fromisoformat(b.next_due[:10])
    except ValueError:
        raise HTTPException(400, "Invalid date (YYYY-MM-DD)")
    cur = (b.currency or w["currency"] or "EUR").upper()[:3]
    return {"kind": b.kind, "amount_cents": int(round(b.amount * 100)), "currency": cur,
            "title": b.title.strip()[:200], "category": b.category.strip()[:80],
            "counterparty": b.counterparty.strip()[:120], "date": d, "client_id": b.client_id[:64],
            "recurring": b.recurring, "next_due": (b.next_due or (d if b.recurring != "none" else ""))[:10],
            "remind_days": max(0, min(int(b.remind_days or 0), 365)), "auto_book": 1 if b.auto_book else 0,
            "active": 1 if b.active else 0, "note": b.note[:2000]}


# ------------------------------------------------------------------ routes
@router.get("/overview")
def overview(date_from: str = "", date_to: str = "", user: dict = Depends(get_current_user)):
    _may_use(user)
    vis = _visible(user)
    ids = [w["id"] for w in vis]
    allent = store.entries(ids, date_from, date_to)
    by_w: dict = {}
    for e in allent:
        by_w.setdefault(e["wallet_id"], []).append(e)
    out = []
    for w in vis:
        es = by_w.get(w["id"], [])
        monthly = {}
        for e in es:
            if e.get("recurring", "none") != "none" and e.get("active"):
                sign = 1 if e["kind"] == "income" else -1
                monthly[e["currency"]] = monthly.get(e["currency"], 0) + sign * _month_equiv(e)
        out.append({**w, "owner_label": _owner_label(w), "sums": _sum(es),
                    "count": sum(1 for e in es if e.get("recurring", "none") == "none"),
                    "recurring_monthly": {k: int(round(v)) for k, v in monthly.items()}})
    groups = [{"id": g["id"], "name": g["name"]} for g in db.list_groups()] if _all(user) else \
        [{"id": g["id"], "name": g["name"]} for g in db.list_groups() if g["id"] in _groups_of(user)]
    return {"wallets": out, "totals": _sum(allent), "upcoming": store.upcoming(ids),
            "currencies": store.CURRENCIES, "groups": groups, "manage": _all(user),
            "me": {"id": user["id"], "name": user.get("display_name") or user["username"]}}


@router.get("/entries")
def list_entries(wallet: str = "all", date_from: str = "", date_to: str = "",
                 user: dict = Depends(get_current_user)):
    _may_use(user)
    ids = [w["id"] for w in _visible(user)] if wallet == "all" else [_wallet_or_403(user, wallet)["id"]]
    return {"entries": store.entries(ids, date_from, date_to)}


@router.post("/wallets")
def create_wallet(body: WalletBody, user: dict = Depends(get_current_user)):
    _may_use(user)
    otype = body.owner_type if body.owner_type in ("group", "user") else "group"
    oid = body.owner_id or (user["id"] if otype == "user" else "")
    if not body.name.strip():
        raise HTTPException(400, "Please enter a name")
    if otype == "group":
        if not db.get_group(oid):
            raise HTTPException(400, "Please choose a group")
        if not _all(user) and oid not in _groups_of(user):
            raise HTTPException(403, "You can only create wallets for your own groups")
    elif oid != user["id"] and not _all(user):
        raise HTTPException(403, "You can only create wallets for yourself")
    w = store.create_wallet(body.name.strip()[:80], otype, oid, (body.currency or "EUR").upper()[:3], body.note[:500])
    db.add_audit_entry(user["username"], "finance.wallet_created", details=w["name"])
    return w


@router.put("/wallets/{wid}")
def update_wallet(wid: str, body: WalletBody, user: dict = Depends(get_current_user)):
    _may_use(user)
    w = _wallet_or_403(user, wid)
    if not w["personal"] and not _all(user) and not (w["owner_type"] == "user" and w["owner_id"] == user["id"]):
        raise HTTPException(403, "Only finance managers can change team wallets")
    f = {"name": body.name.strip()[:80] or w["name"], "currency": (body.currency or w["currency"]).upper()[:3], "note": body.note[:500]}
    if not w["personal"] and _all(user):
        f.update(owner_type=body.owner_type, owner_id=body.owner_id or w["owner_id"])
    return store.update_wallet(wid, **f)


@router.delete("/wallets/{wid}")
def delete_wallet(wid: str, user: dict = Depends(get_current_user)):
    _may_use(user)
    w = _wallet_or_403(user, wid)
    if w["personal"]:
        raise HTTPException(400, "The personal wallet cannot be deleted")
    if not _all(user) and not (w["owner_type"] == "user" and w["owner_id"] == user["id"]):
        raise HTTPException(403, "Only finance managers can delete team wallets")
    store.delete_wallet(wid)
    db.add_audit_entry(user["username"], "finance.wallet_deleted", details=w["name"])
    return {"ok": True}


@router.post("/entries")
def add_entry(body: EntryBody, user: dict = Depends(get_current_user)):
    _may_use(user)
    w = _wallet_or_403(user, body.wallet_id)
    e = store.save_entry(w["id"], _entry_data(body, w), user["username"])
    return e


@router.put("/entries/{eid}")
def edit_entry(eid: str, body: EntryBody, user: dict = Depends(get_current_user)):
    _may_use(user)
    old = store.entry(eid)
    if not old:
        raise HTTPException(404, "Booking not found")
    _wallet_or_403(user, old["wallet_id"])
    w = _wallet_or_403(user, body.wallet_id)
    return store.save_entry(w["id"], _entry_data(body, w), user["username"], eid=eid)


@router.delete("/entries/{eid}")
def remove_entry(eid: str, user: dict = Depends(get_current_user)):
    _may_use(user)
    old = store.entry(eid)
    if not old:
        raise HTTPException(404, "Booking not found")
    _wallet_or_403(user, old["wallet_id"])
    store.delete_entry(eid)
    return {"ok": True}


@router.post("/entries/{eid}/book")
def book_now(eid: str, user: dict = Depends(get_current_user)):
    _may_use(user)
    old = store.entry(eid)
    if not old:
        raise HTTPException(404, "Booking not found")
    _wallet_or_403(user, old["wallet_id"])
    b = store.book(eid, user["username"])
    if not b:
        raise HTTPException(400, "This is not a recurring booking")
    return b


# ------------------------------------------------------------------ export
def _export_rows(user: dict, wallet: str, date_from: str, date_to: str) -> tuple[list[str], list[list], str]:
    vis = _visible(user)
    wmap = {w["id"]: w for w in vis}
    ids = list(wmap) if wallet == "all" else [_wallet_or_403(user, wallet)["id"]]
    clients = {}
    try:
        clients = {c["id"]: c.get("hostname") or c["id"] for c in db.list_clients()}
    except Exception:
        pass
    head = ["Date", "Wallet", "Type", "Title", "Category", "Counterparty", "Device", "Amount", "Currency", "Repeats", "Next due"]
    rows = []
    for e in store.entries(ids, date_from, date_to):
        amt = e["amount_cents"] / 100.0
        rows.append([e["date"], wmap.get(e["wallet_id"], {}).get("name", ""),
                     "Income" if e["kind"] == "income" else "Expense", e["title"], e["category"], e["counterparty"],
                     clients.get(e["client_id"], ""), amt if e["kind"] == "income" else -amt, e["currency"],
                     e["recurring"] if e["recurring"] != "none" else "", e["next_due"] or ""])
    title = "All wallets" if wallet == "all" else wmap.get(ids[0], {}).get("name", "Wallet")
    return head, rows, title


@router.get("/export")
def export(fmt: str = "csv", wallet: str = "all", date_from: str = "", date_to: str = "",
           user: dict = Depends(get_current_user)):
    _may_use(user)
    head, rows, title = _export_rows(user, wallet, date_from, date_to)
    stamp = time.strftime("%Y-%m-%d")
    base = f"finance-{stamp}"
    if fmt == "csv":
        buf = io.StringIO()
        w = csv.writer(buf, delimiter=";")
        w.writerow(head)
        for r in rows:
            w.writerow([f"{x:.2f}".replace(".", ",") if isinstance(x, float) else x for x in r])
        return Response("\ufeff" + buf.getvalue(), media_type="text/csv; charset=utf-8",
                        headers={"Content-Disposition": f'attachment; filename="{base}.csv"'})
    if fmt == "xlsx":
        try:
            from openpyxl import Workbook
            from openpyxl.styles import Font
        except ImportError:
            raise HTTPException(503, "XLSX export needs the package openpyxl (installed with the module)")
        wb = Workbook()
        ws = wb.active
        ws.title = "Bookings"
        ws.append(head)
        for c in ws[1]:
            c.font = Font(bold=True)
        for r in rows:
            ws.append(r)
        for col, width in zip("ABCDEFGHIJK", (12, 18, 10, 34, 16, 18, 16, 12, 9, 10, 12)):
            ws.column_dimensions[col].width = width
        for cell in ws["H"][1:]:
            cell.number_format = "#,##0.00"
        buf = io.BytesIO()
        wb.save(buf)
        return Response(buf.getvalue(), media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                        headers={"Content-Disposition": f'attachment; filename="{base}.xlsx"'})
    if fmt == "pdf":
        try:
            from fpdf import FPDF
        except ImportError:
            raise HTTPException(503, "PDF export needs the package fpdf2 (installed with the module)")
        pdf = FPDF(orientation="L", unit="mm", format="A4")
        pdf.set_auto_page_break(True, 12)
        pdf.add_page()
        pdf.set_font("Helvetica", "B", 14)
        pdf.cell(0, 8, _latin(f"BYTERA RMM - {title} ({date_from or '...'} - {date_to or '...'})"), new_x="LMARGIN", new_y="NEXT")
        widths = (22, 34, 18, 62, 28, 30, 30, 22, 14, 16)
        pdf.set_font("Helvetica", "B", 8)
        for h, wdt in zip(head[:10], widths):
            pdf.cell(wdt, 6, _latin(h), border=1)
        pdf.ln()
        pdf.set_font("Helvetica", "", 8)
        totals: dict = {}
        for r in rows:
            for v, wdt in zip(r[:10], widths):
                txt = f"{v:,.2f}" if isinstance(v, float) else str(v or "")
                pdf.cell(wdt, 5, _latin(txt)[:48], border=1, align="R" if isinstance(v, float) else "L")
            pdf.ln()
            totals[r[8]] = totals.get(r[8], 0.0) + float(r[7])
        pdf.ln(2)
        pdf.set_font("Helvetica", "B", 9)
        for cur, v in totals.items():
            pdf.cell(0, 6, _latin(f"Balance {cur}: {v:,.2f}"), new_x="LMARGIN", new_y="NEXT")
        return Response(bytes(pdf.output()), media_type="application/pdf",
                        headers={"Content-Disposition": f'attachment; filename="{base}.pdf"'})
    raise HTTPException(400, "Format must be csv, xlsx or pdf")


def _latin(s: str) -> str:
    return str(s).replace("€", "EUR").encode("latin-1", "replace").decode("latin-1")


# ------------------------------------------------------------------ reminders
@router.get("/reminders")
def reminders(user: dict = Depends(get_current_user)):
    """Upcoming recurring bookings of MY wallets that are inside their reminder
    window - the dashboard shows them as a notification (per user)."""
    if not (_all(user) or user_has_permission(user, "use_finance")):
        return {"items": []}
    vis = {w["id"]: w for w in _visible(user)}
    today = date.today()
    items = []
    for e in store.upcoming(list(vis), 365):
        if e.get("auto_book"):
            continue
        try:
            due = date.fromisoformat(e["next_due"])
        except ValueError:
            continue
        if due - timedelta(days=int(e.get("remind_days") or 0)) <= today:
            items.append({"id": e["id"], "title": e["title"], "next_due": e["next_due"],
                          "amount_cents": e["amount_cents"], "currency": e["currency"], "kind": e["kind"],
                          "wallet": vis[e["wallet_id"]]["name"], "overdue": due < today})
    return {"items": items}


async def reminder_loop():
    """Every 30 minutes: book due entries that are set to "book automatically"."""
    while True:
        try:
            today = date.today().isoformat()
            for t in await asyncio.to_thread(store.due_templates, today):
                if t.get("auto_book"):
                    n = 0
                    while t and t.get("next_due") and t["next_due"] <= today and n < 60:
                        await asyncio.to_thread(store.book, t["id"], "automatic")
                        t = store.entry(t["id"])
                        n += 1
        except Exception as exc:
            print(f"[finance] auto booking: {exc}")
        await asyncio.sleep(1800)
