# module.py (module "chat")
# Start: open the database, register the socket events, prune loop for
# sockets that are gone (presence + voice channels).
from . import live, store


def on_startup(ctx):
    store._db()
    live.register()
    ctx.spawn("chat-prune", live.prune_loop)
    ctx.log("chat ready")
