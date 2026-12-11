# module.py (Modul "topology") - Einstiegspunkt
# ----------------------------------------------
# Only creates the data folder at start. The actual work happens in
# topology_routes.py (REST) and topo_discovery.py (discovery).


async def on_startup(ctx):
    ctx.data_dir.mkdir(parents=True, exist_ok=True)
    ctx.log("network topology ready")
