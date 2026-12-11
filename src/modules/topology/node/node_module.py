# node_module.py (node part of the module "topology")
# ------------------------------------------------
# Topology discovery IN THE NETWORK OF THIS NODE (instead of from the RMM server).
# topo_discovery.py is the same file as in the backend part (standard library only).
#   "topo-start"   {target}    -> {job_id}
#   "topo-status"  {job_id}    -> job (progress, on completion "result" = graph)
#   "topo-cancel"  {job_id}    -> {ok}
import importlib.util
from pathlib import Path

_spec = importlib.util.spec_from_file_location(
    "rmm_node_topo_discovery", Path(__file__).with_name("topo_discovery.py"))
td = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(td)


async def topo_start(ctx, data: dict) -> dict:
    return {"job_id": td.start_job(data.get("target") or None)}


def topo_status(ctx, data: dict) -> dict:
    job = td.get_job(str(data.get("job_id") or ""))
    if not job:
        raise RuntimeError("Discovery not found (maybe expired)")
    return {k: v for k, v in job.items() if k != "cancel"}


def topo_cancel(ctx, data: dict) -> dict:
    return {"ok": td.cancel_job(str(data.get("job_id") or ""))}


OPS = {"topo-start": topo_start, "topo-status": topo_status, "topo-cancel": topo_cancel}


def start(ctx):
    return {"ready": True}


def stop(ctx):
    return {"stopped": True}
