# module.py (module "headless-screen", version 2)
# When the module starts, make sure the driver package for the chosen source
# is on the server (in the background). Everything else: hs_routes.py.
from . import package


def on_startup(ctx):
    try:
        package.ensure_async(ctx.log)
    except Exception as e:      # noqa: BLE001
        ctx.log(f"driver package skipped: {e}")
