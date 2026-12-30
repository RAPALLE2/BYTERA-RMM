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


# ------------------------------------------------------------------ port conflicts
# Deploying a stack whose compose file publishes a host port that is already
# taken (another stack, another container, or - when the RMM runs directly on
# the host - any program) used to fail with "port is already allocated".
# resolve_conflicts() fixes that before deploying:
#   1. the conflicting host port is moved to the next free port (logged), and
#   2. if the module "Webserver" is active, the service additionally gets a
#      reverse-proxy address /docker/<project>-<service>/ (only for logged-in
#      RMM users, not public) - so nobody has to remember the new port.

async def _ports_in_use(st: dict) -> dict[int, str]:
    """host port -> who uses it (container name / stack / "host")."""
    used: dict[int, str] = {}
    try:
        lst = await engine.call(st["target"], "GET", "/containers/json") or []
    except DockerError:
        lst = []
    for c in lst:
        if (c.get("Labels") or {}).get("rmm.stack") == st["id"]:
            continue                                   # own containers are recreated anyway
        who = ((c.get("Names") or ["?"])[0] or "?").lstrip("/")
        for p in c.get("Ports") or []:
            if p.get("PublicPort"):
                used[int(p["PublicPort"])] = f"container {who}"
    for other in stacks.all_stacks():
        if other["id"] == st["id"] or other.get("target") != st.get("target"):
            continue
        for p in other.get("publish") or []:
            if p.get("mode") == "port" and p.get("public_port"):
                used.setdefault(int(p["public_port"]), f"stack {other.get('name')}")
    return used


def _host_port_free(port: int) -> bool:
    """Only meaningful when the RMM runs directly on the Docker host."""
    import socket
    for fam, addr in ((socket.AF_INET, "0.0.0.0"),):
        s = socket.socket(fam, socket.SOCK_STREAM)
        try:
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            s.bind((addr, port))
        except OSError:
            return False
        finally:
            s.close()
    return True


async def resolve_conflicts(st: dict, plan: dict, log: list) -> None:
    if st.get("port_conflicts") == "fail":           # stack option: keep the old behaviour
        return
    used = await _ports_in_use(st)
    check_host = False
    if st.get("target") == "local":
        try:
            from app import docker_services
            check_host = await asyncio.get_running_loop().run_in_executor(None, docker_services._self_container) is None
        except Exception:
            check_host = False
    taken_here: set[int] = set()

    def busy(port: int) -> str | None:
        if port in taken_here:
            return "this stack"
        if port in used:
            return used[port]
        if check_host and not _host_port_free(port):
            return "a program on the host"
        return None

    # Ports this stack asks for itself - a moved port must not land on one of them.
    wanted: set[int] = set()
    for c in plan["containers"]:
        for lst in (c["config"].get("HostConfig", {}).get("PortBindings") or {}).values():
            for b in lst:
                if str(b.get("HostPort") or "").isdigit():
                    wanted.add(int(b["HostPort"]))
    moved = []
    for c in plan["containers"]:
        binds = c["config"].get("HostConfig", {}).get("PortBindings") or {}
        for key, lst in binds.items():
            for b in lst:
                try:
                    hp = int(b.get("HostPort") or 0)
                except ValueError:
                    continue
                if not hp:
                    continue
                who = busy(hp)
                if who:
                    new = next((p for p in range(hp + 1, min(hp + 2000, 65535)) if p not in wanted and not busy(p)), 0)
                    if not new:
                        raise DockerError(f"Host port {hp} of “{c['service']}” is taken ({who}) and no free port was found", 409)
                    b["HostPort"] = str(new)
                    log.append(f"⚠ Port conflict: host port {hp} is used by {who} → “{c['service']}” now uses port {new}")
                    moved.append((c["service"], int(key.split("/")[0]), key.split("/")[1] if "/" in key else "tcp"))
                    hp = new
                taken_here.add(hp)
    if moved:
        _proxy_for_moved(st, moved, log)


def _proxy_for_moved(st: dict, moved: list, log: list) -> None:
    from app import modules
    if not modules.is_enabled("webserver"):
        log.append("ℹ Tip: with the module “Webserver” moved services also get a reverse-proxy address (/docker/<name>/)")
        return
    ws = modules.use("webserver", "sites")
    if ws is None:
        return
    entries = list(st.get("publish") or [])
    changed = False
    for service, port, proto in moved:
        if proto != "tcp":
            continue
        if any(p.get("mode") == "path" and p.get("service") == service and int(p.get("port") or 0) == port for p in entries):
            continue
        import re as _re
        base = _re.sub(r"[^a-z0-9-]+", "-", f"{st['project']}-{service}".lower()).strip("-")[:56] or "docker"
        name = base
        for i in range(2, 20):
            try:
                ws.create(name, f"{st['name']} ({service})", {"username": "system"}, kind="proxy", public=False,
                          ns="docker", upstream={"provider": "docker", "ref": {"stack": st["id"], "service": service, "port": port}})
                break
            except ValueError:
                name = f"{base}-{i}"
        else:
            log.append(f"⚠ No reverse-proxy address could be created for “{service}”")
            continue
        entries.append(new_entry("path", service, port, name=name))
        changed = True
        log.append(f"↪ “{service}” is also reachable via the reverse proxy: /docker/{name}/ (RMM login)")
    if changed:
        st["publish"] = entries
        stacks.update(st["id"], {"publish": entries})
