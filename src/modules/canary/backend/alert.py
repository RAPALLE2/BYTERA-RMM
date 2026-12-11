# alert.py (module "canary") - raise an alarm on a hit
# --------------------------------------------------------
# Always: dashboard push (notify:push) + audit entry.
# Additionally, when the module "notify" is active: to all active webhooks and -
# if an e-mail is set in the module settings - via SMTP.
from __future__ import annotations

import time

from app import db, modules


def _settings() -> dict:
    try:
        return modules.get_settings("canary") or {}
    except Exception:
        return {}


def _summary(hit: dict) -> str:
    g = hit.get("geo") or {}
    loc = ", ".join(x for x in (g.get("city"), g.get("country")) if x)
    parts = [hit.get("ip") or "?"]
    if loc:
        parts.append(loc)
    if hit.get("os") or hit.get("browser"):
        parts.append(f"{hit.get('os','')}/{hit.get('browser','')}".strip("/"))
    if hit.get("bot"):
        parts.append("Bot/Script")
    return " · ".join(parts)


def build(kind: str, name: str, hit: dict) -> dict:
    label = "IP tracker" if kind == "tracker" else "Canary token"
    head = f"🕵️ {label} triggered: {name}"
    body = _summary(hit)
    return {"head": head, "body": body, "message": f"{head} — {body}",
            "service": "Canary", "level": "warn", "client": None, "tenant": None,
            "location": hit.get("geo", {}).get("country"), "timestamp": hit.get("at") or int(time.time() * 1000),
            "canary": {"kind": kind, "name": name, "hit": hit}}


async def fire(kind: str, name: str, hit: dict) -> None:
    note = build(kind, name, hit)
    # 1) dashboard push
    try:
        from app.sockets import sio
        await sio.emit("notify:push", note, namespace="/dashboard")
    except Exception as e:      # noqa: BLE001
        print(f"[canary] dashboard push: {e}")
    # 2) Audit
    try:
        db.add_audit_entry("canary", f"canary.{kind}_hit", details=f"{name}: {note['body']}")
    except Exception:
        pass
    # 3) notify module: webhooks + optional e-mail
    if modules.is_enabled("notify"):
        try:
            eng = modules.use("notify", "engine")
            await eng.send_all_webhooks(note)
            to = (_settings().get("alert_email") or "").strip()
            if to:
                import asyncio
                await asyncio.to_thread(eng.send_email, to, note["head"], note["message"])
        except Exception as e:      # noqa: BLE001
            print(f"[canary] notify: {e}")


def fire_threadsafe(kind: str, name: str, hit: dict) -> None:
    """Call from sync code (e.g. the DNS server thread)."""
    import asyncio
    loop = modules._loop
    if loop is None:
        return
    asyncio.run_coroutine_threadsafe(fire(kind, name, hit), loop)
