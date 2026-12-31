# module.py (Modul "spaces")
# --------------------------
# Personal spaces, team spaces and public spaces with shares and Git.
# At start: create folders and move the former shared relay folder
# "Storage" into the public space "Storage" (store.migrate_legacy_storage).
#
# Other modules/parts use the spaces via modules.use("spaces", "vfs") or
# the REST API /api/spaces (relay, explorer, notebook, chat, tickets, audio player).

from . import store, versions


def on_startup(ctx):
    store.ensure_dirs()
    try:
        store.migrate_legacy_storage()
    except Exception as exc:
        ctx.log(f"Moving the old storage folder failed: {exc}")
    try:
        versions.start()                 # previous versions of files (deltas, rollback)
    except Exception as exc:
        ctx.log(f"File versions are not available: {exc}")


def on_enable(ctx):
    on_startup(ctx)
