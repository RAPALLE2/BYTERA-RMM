# publish.py (module "docker") - make containers public
# ----------------------------------------------------------
# Entries per stack (stack["publish"]):
#   {"id", "mode": "path", "service", "port", "name"}          rmm.url.com/docker/<name>/  (forwarding in the module "webserver")
#   {"id", "mode": "port", "service", "port", "public_port"}   <host>:<public_port> (port publishing on the Docker host)
#
# "path": the web server asks resolve() for the current address on EVERY request (container IPs
#   change on redeploy):
#   - target "local", the RMM itself runs in Docker: the RMM container is attached to the stack's network,
#     address = http://<container name>:<port>
#   - target "local", the RMM runs directly on the host: http://<container IP>:<port>
#   - target "node:<client>": tunnel through the agent (module "Network"/port forwarding) to the
#     container IP on the node, address = http://127.0.0.1:<tunnel port>
# "port": entered into the container as PortBindings on deploy (inject()).

from __future__ import annotations

import asyncio
import json
import secrets
import time

from . import engine, stacks
from .engine import DockerError, q

_tunnels: dict[str, tuple[int, float]] = {}


async def _container(st: dict, service: str) -> dict:
    flt = q(json.dumps({"label": [f"rmm.stack={st['id']}", f"com.docker.compose.service={service}"]}))
    lst = await engine.call(st["target"], "GET", f"/containers/json?filters={flt}")
    if not lst:
        raise DockerError(f"Service “{service}” is not running – deploy/start the stack", 503)
    return await engine.call(st["target"], "GET", f"/containers/{lst[0]['Id']}/json")


def _first_net(info: dict) -> tuple[str, dict]:
    nets = (info.get("NetworkSettings") or {}).get("Networks") or {}
    for name, n in nets.items():
        if n.get("IPAddress"):
            return name, n
    raise DockerError("The container has no network address", 503)


async def resolve(ref: dict) -> str:
    """Current address of a published service (for the web server's forwarding)."""
    st = stacks.get(ref.get("stack", ""))
    if not st:
        raise DockerError("The stack no longer exists", 404)
    port = int(ref.get("port") or 80)
    info = await _container(st, ref.get("service", ""))
    net_name, net = _first_net(info)
    name = info["Name"].lstrip("/")
    if st["target"] == "local":
        from app import docker_services
        me = await asyncio.get_running_loop().run_in_executor(None, docker_services._self_container)
        if me:                                       # the RMM runs in Docker itself -> attach to the stack network
            if net_name not in ((me.get("NetworkSettings") or {}).get("Networks") or {}):
                try:
                    await engine.call("local", "POST", f"/networks/{q(net_name)}/connect", {"Container": me["Id"]})
                except DockerError as e:
                    if "already exists" not in str(e):
                        raise
            return f"http://{name}:{port}"
        return f"http://{net['IPAddress']}:{port}"
    # Node: tunnel through the agent to the container IP on the node
    key = f"{st['id']}:{ref.get('service')}:{port}:{net['IPAddress']}"
    cached = _tunnels.get(key)
    if cached and cached[1] - 300 > time.time():
        return f"http://127.0.0.1:{cached[0]}"
    from app import modules
    pf = modules.use("network", "portforward") if modules.is_enabled("network") else None
    if pf is None or not modules.feature("network", "portforward"):
        raise DockerError("Publishing node containers needs the module “Network” with port forwarding", 409)
    _, cid = engine.parse_target(st["target"])
    rec = await pf.create(client_id=cid, target_port=port, username="system:docker", minutes=720,
                          target_host=net["IPAddress"], allow_from="127.0.0.1/32", label=f"Docker {st['project']}/{ref.get('service')}")
    _tunnels[key] = (int(rec["listen_port"]), float(rec.get("expires_at") or time.time() + 43200))
    return f"http://127.0.0.1:{rec['listen_port']}"


def inject(st: dict, plan: dict) -> None:
    """Enter port publishings ("port") into the blueprint (before deploying)."""
    for p in st.get("publish") or []:
        if p.get("mode") != "port":
            continue
        for c in plan["containers"]:
            if c["service"] != p["service"]:
                continue
            key = f"{int(p['port'])}/{p.get('protocol', 'tcp')}"
            c["config"].setdefault("ExposedPorts", {})[key] = {}
            hb = c["config"]["HostConfig"].setdefault("PortBindings", {}).setdefault(key, [])
            if not any(str(b.get("HostPort")) == str(p["public_port"]) for b in hb):
                hb.append({"HostIp": "", "HostPort": str(p["public_port"])})


def new_entry(mode: str, service: str, port: int, name: str = "", public_port: int = 0) -> dict:
    e = {"id": secrets.token_hex(4), "mode": mode, "service": service, "port": int(port), "created": int(time.time())}
    if mode == "path":
        e["name"] = name
    else:
        e["public_port"] = int(public_port)
    return e
