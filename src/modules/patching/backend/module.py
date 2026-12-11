"""Patching - Einstiegspunkt."""
from . import patching


async def on_startup(ctx):
    """Starts the patch engine (scheduled scans/installations)."""
    ctx.spawn("patching-engine", patching.engine)
