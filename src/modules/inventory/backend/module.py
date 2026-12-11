# module.py (Modul "inventory") - Einstiegspunkt
# -----------------------------------------------
# Creates the tables at start (CREATE TABLE IF NOT EXISTS).
# The data is kept when the module is disabled.

from rmm_mod_inventory.inventory_routes import ensure_tables


async def on_startup(ctx):
    ensure_tables()
    ctx.log("inventory ready")
