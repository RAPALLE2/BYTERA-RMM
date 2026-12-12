# module.py (Modul "api")
# -----------------------
# REST API (/api/v1). The actual code lives in src/backend/api.
# On start/enabling:
#   * create the tables api_tokens / api_log
#   * create the default group "API users" (template "api" when creating users) with the
#     right "use_api" - if it is missing it is created again (an old "API-Benutzer" is renamed)
#   * hourly: shorten the log by the retention time, remove old tokens

import asyncio

from app import db

API_GROUP = "API users"
_LEGACY_GROUP = "API-Benutzer"          # name of the group in older versions


def _ensure_group(ctx) -> None:
    grp = db.get_group_by_name(API_GROUP)
    if not grp:
        old = db.get_group_by_name(_LEGACY_GROUP)
        if old:                         # rename the old default group, keep members and rights
            db._conn.execute("UPDATE groups SET name = ? WHERE id = ?", (API_GROUP, old["id"]))
            db._conn.commit()
            grp = db.get_group_by_name(API_GROUP)
            ctx.log(f"group “{_LEGACY_GROUP}” renamed to “{API_GROUP}”")
    if not grp:
        grp = db.create_group(API_GROUP, [])
        ctx.log(f"group “{API_GROUP}” created")
    db._conn.execute("UPDATE groups SET auto_assign = ? WHERE id = ?", ("api", grp["id"]))
    db._conn.commit()
    grants = db.get_grants("group", grp["id"])
    if not any(g.get("perm") == "use_api" and g.get("scope") == "global" for g in grants):
        db.set_grants("group", grp["id"], grants + [{"scope": "global", "perm": "use_api", "effect": "allow"}])


async def _housekeeping():
    from api import store
    while True:
        try:
            store.prune_log()
            store.purge_tokens()
        except Exception as exc:
            print(f"[api] cleanup failed: {exc}")
        await asyncio.sleep(3600)


def on_startup(ctx):
    from api import keys, store, webhooks
    store.ensure_tables()
    keys.ensure_table()
    webhooks.ensure_table()
    _ensure_group(ctx)
    ctx.spawn("cleanup", _housekeeping)


def on_enable(ctx):
    from api import keys, store, webhooks
    store.ensure_tables()
    keys.ensure_table()
    webhooks.ensure_table()
    _ensure_group(ctx)
