"""
Example module - entry point (module.py)
===========================================

This file is imported when the module is enabled. All functions listed in
module.json under "hooks" are called by the core at the matching time.
Every function is optional.

Lifecycle hooks only get the context:             def on_startup(ctx): ...
Event hooks get context + data (dict):            def on_client_online(ctx, data): ...

Everything here is protected: if a function raises an exception, a
crash report is written, the module is disabled - and the backend keeps running.
"""

import asyncio


async def on_startup(ctx):
    """On every load: backend start AND enabling. Start background tasks here."""
    ctx.log(f"starting (version {ctx.version}), data folder: {ctx.data_dir}")
    if ctx.feature("ticker"):
        ctx.spawn("ticker", lambda: _ticker(ctx))      # runs until disabled


async def on_shutdown(ctx):
    """On disabling and on backend shutdown. Tasks are stopped automatically."""
    ctx.log("shutting down")


def on_enable(ctx):
    """ONLY when the user switches the module on (not on every backend start)."""
    ctx.log("was switched on - first-time setup would go here, for example")


def on_disable(ctx):
    """ONLY when the user switches the module off."""
    ctx.log("was switched off")


async def on_client_online(ctx, data):
    """
    Trigger: a client came online - the same triggers as for the
    webhook/mail notifications. data = {"event", "client_id", "notification"}.
    """
    if ctx.setting("mode") == "verbose":
        ctx.log(f"Client online: {data.get('client_id')}")


async def on_client_offline(ctx, data):
    if ctx.setting("mode") == "verbose":
        ctx.log(f"Client offline: {data.get('client_id')}")


async def on_node_online(ctx, data):
    """
    Trigger: a node came online. data = {"client_id"}.
    ctx.nodes offers: list(), get(id), online(), deploy(id, params), remove(id), action(id, "up"/"down"/...).
    Here: deploy the node part of this module (src/modules/example/node/) automatically.
    """
    cid = data.get("client_id")
    ctx.log(f"Node online: {cid}")
    if ctx.setting("auto_deploy"):
        try:
            await ctx.nodes.deploy(cid, {"port": ctx.setting("node_port", 18080)})
            ctx.log(f"Node part deployed on {cid}")
        except Exception as exc:                       # e.g. Docker missing - must not crash the module
            ctx.log(f"Deployment on {cid} not possible: {exc}")


async def on_node_offline(ctx, data):
    ctx.log(f"Node offline: {data.get('client_id')}")


async def _ticker(ctx):
    n = 0
    while True:
        await asyncio.sleep(int(ctx.setting("interval", 60)))
        n += 1
        ctx.log(f"Ticker #{n}")
