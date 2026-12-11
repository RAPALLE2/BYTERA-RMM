# module.py (module "proxmox") - automatic matching of agents <-> Proxmox guests
# (interval from the module settings; new/moved agent -> matching shortly afterwards)
from . import match


async def on_startup(ctx):
    match.begin()


async def on_shutdown(ctx):
    match.end()


async def on_disable(ctx):
    match.end()


async def on_client(ctx, data: dict):
    """New agent or agent online again (e.g. after migration/move)."""
    match.scan_soon()
