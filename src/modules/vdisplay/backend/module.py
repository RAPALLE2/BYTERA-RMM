# module.py (module "vdisplay")
# At start: fetch the driver package for the chosen source in the background.
from . import driverpkg


def on_startup(ctx):
    try:
        driverpkg.ensure(ctx.log)
    except Exception as e:      # noqa: BLE001
        ctx.log(f"driver package skipped: {e}")
