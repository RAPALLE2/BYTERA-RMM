# module.py (module "backup") - backups & snapshots in Proxmox style
def on_startup(ctx):
    from rmm_mod_backup import agentlink, scheduler, store
    store.storages()                     # create the default target "Backend"
    agentlink.register(ctx)
    ctx.spawn("backup-schedule", lambda: scheduler.loop(ctx.log))
    ctx.log("Backup module ready (schedule active)")
