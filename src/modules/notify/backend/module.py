# module.py (module "notify")
# --------------------------
# Notifications: rules (trigger -> channel), SMTP, webhooks, dashboard toasts.
#
# The core raises events via app.notifier.fire_event(); each of them arrives
# here as a hook (module.json -> "hooks") and goes to the rule engine.
# Metric thresholds and the uptime monitor call engine.py directly (via
# app.notifier). The warranty check runs as a background task.

from . import engine, watchtower


def on_startup(ctx):
    ctx.spawn("warranty", engine.warranty_loop)
    ctx.spawn("watchtower", watchtower.push_all)      # agents that are already connected


async def on_disable(ctx):
    # Only when the module is switched OFF - not on a restart of the backend: exactly
    # then the watchtowers have to keep their settings.
    await watchtower.disable_all()


async def on_event(ctx, data: dict):
    await engine.handle_event(
        data.get("event") or "",
        client_id=data.get("client_id"),
        notification=data.get("notification"),
        dedupe_key=data.get("dedupe_key"),
    )
