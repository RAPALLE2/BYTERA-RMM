# module.py (module "winadmin") - Windows: registry + automatic updates
# The logic lives in the agent (registry/wu-auto) + backend relays (sockets.py).
def on_startup(ctx):
    ctx.log("Windows management (registry, updates) ready")
