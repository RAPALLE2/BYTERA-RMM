# module.py (Modul "headless-screen")
# On enabling, provide the driver package for the virtual display
# (if no own URL is set). The actual installation runs per
# agent on request (dashboard -> agent, see hs_routes/sockets).
from . import vdriver


def on_startup(ctx):
    try:
        vdriver.ensure_async(ctx)
    except Exception as e:      # noqa: BLE001
        ctx.log(f"driver provisioning skipped: {e}")
