# module.py (module "agent-gateway") - the actual part runs on the nodes
# (src/modules/agent-gateway/node). Nothing to do in the backend: the passed-on
# agent connections arrive like any other and are processed completely normally.
def on_startup(ctx):
    ctx.log("agent gateway ready (enable the node module per node)")
