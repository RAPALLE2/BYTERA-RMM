# module.py (module "browser") - life cycle of the in-dashboard browser
#  * The browser itself runs in the dashboard (Scramjet, frontend/browserhost/).
#  * Isolated mode: the sandbox hostnames (setting "proxy_host", e.g.
#    bx-*.example.com -> bx-sj<id>.example.com) are hooked into the core host
#    dispatcher (app/hostapps.py). The setting is read on every request, so
#    changing it needs no restart.
#  * No Chromium any more: the old stream browser (session.py/install.py) and the
#    old pass-through proxy (proxy.py) are no longer started.
import mimetypes

from app import hostapps

from . import sandbox

mimetypes.add_type("application/wasm", ".wasm")
mimetypes.add_type("text/javascript", ".mjs")


async def on_startup(ctx):
    hostapps.unregister("browser-proxy")
    hostapps.register("browser-sandbox", sandbox.match_host, sandbox.app)


async def on_enable(ctx):
    await on_startup(ctx)


def on_disable(ctx):
    hostapps.unregister("browser-sandbox")


def on_shutdown(ctx):
    on_disable(ctx)
