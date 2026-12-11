# module.py (module "temp-usb") - creates the core folders.
from . import store


def on_startup(ctx):
    store.ensure_dirs()
    ctx.log("temp-usb ready (/storage/temp-usb)")


def on_enable(ctx):
    store.ensure_dirs()
