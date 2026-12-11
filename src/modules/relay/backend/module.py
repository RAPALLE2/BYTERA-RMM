"""Relay - Einstiegspunkt."""
import asyncio as _asyncio

from app import db
from app.sockets import sio


async def on_startup(ctx):
    """Closes shared relays automatically as soon as their time is reached."""
    ctx.spawn("relay-expiry", run)


async def run():
    """Closes shared explorer relays automatically as soon as their
    configured time (relay_expires_at) is reached. Checks every minute.
    Every automatic closing is recorded in the audit log - as with the agents -
    (action 'relay.auto_closed')."""
    await _asyncio.sleep(15)   # let the startup rush calm down first
    while True:
        try:
            import time as _time
            now_ms = int(_time.time() * 1000)
            # db.call() instead of a direct call: EXACTLY HERE the backend
            # stood still on 23.08. A commit() from another thread
            # waited 91 seconds for its fsync because of a parallel Docker download
            # and held the database lock meanwhile. This
            # line ran in the main thread, waited for the same lock - and
            # with that the whole event loop stood until the watchdog
            # ended the process.
            #
            # In the worker thread the same wait may happen without
            # anyone else noticing.
            for c in await db.call(db.list_expired_relay_clients, now_ms):
                await db.call(db.set_client_relay_enabled, c["id"], False)
                await db.call(db.add_audit_entry, "system", "relay.auto_closed",
                              target=c["id"], details=c.get("hostname"))
                # Inform open dashboards so the relay views
                # (explorer relay app / relay tab) refresh.
                try:
                    await sio.emit("relay-changed",
                                   {"client_id": c["id"], "auto": True},
                                   namespace="/dashboard")
                except Exception:
                    pass
        except Exception as e:
            from app.errors import report as _report, Codes as _Codes
            _report(_Codes.TASK_LOOP, e, "Relay-Ablaufschleife")
        await _asyncio.sleep(60)
