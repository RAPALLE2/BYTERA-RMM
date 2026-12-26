"""
Module "demo" - entry point.

On start the module
  1. puts a guard in front of the whole REST API (guard.py) and
  2. patches two things inside the core at runtime (patches.py): remote screen
     requests are sent without the consent prompt, and some socket events of
     the dashboard are blocked.
On shutdown / disabling everything is put back exactly as it was.
Nothing in the core is changed on disk.
"""
from . import guard, patches


async def on_startup(ctx):
    guard.install(ctx)
    patches.install(ctx)
    ctx.log("DEMO MODE ACTIVE - changes are blocked, remote screen is accepted instantly")


async def on_shutdown(ctx):
    patches.uninstall(ctx)
    guard.uninstall(ctx)
    ctx.log("demo mode off")
