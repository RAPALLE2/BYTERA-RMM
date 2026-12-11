# compose.py (module "docker") - read docker-compose.yml and translate it into Docker API calls
# --------------------------------------------------------------------------------------------
# The Docker engine knows no compose. This file understands the common entries and builds
# containers/networks/volumes from them - with the official compose labels, so `docker compose`
# on the host also recognizes the containers as a project.
#
# Supported per service: image, container_name, command, entrypoint, environment (list/map),
#   ports (short/long, /udp, IP), volumes (named, absolute bind mounts, :ro), restart, depends_on,
#   networks (list/map), labels, hostname, user, working_dir, privileged, cap_add, cap_drop,
#   devices, extra_hosts, dns, mem_limit, cpus, shm_size, tty, stdin_open, expose, healthcheck (ignored)
# Top level: services, volumes, networks (version is ignored).
# NOT supported (understandable message): build, env_file, configs, secrets, deploy, extends.

from __future__ import annotations

import re

UNSUPPORTED = {"build": "Building yourself (build) is not possible here – please specify a ready image",
               "env_file": "env_file is not supported – please enter variables under environment",
               "configs": "configs are not supported", "secrets": "secrets are not supported",
               "extends": "extends is not supported"}
IGNORED = {"healthcheck", "deploy", "logging", "stop_grace_period", "profiles", "pull_policy", "platform"}
NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,62}$")


class ComposeError(ValueError):
    pass


def project_name(name: str) -> str:
    n = re.sub(r"[^a-z0-9_-]+", "-", (name or "").lower()).strip("-_")
    if not NAME_RE.match(n or ""):
        raise ComposeError("Stack name: letters a–z, digits, - and _ (max. 63 characters)")
    return n


def parse(text: str) -> tuple[dict, list[str]]:
    """-> (normalized compose data, notes)"""
    try:
        import yaml
    except ImportError:
        raise ComposeError("PyYAML missing (installed when the module is enabled)")
    try:
        data = yaml.safe_load(text or "") or {}
    except yaml.YAMLError as e:
        raise ComposeError(f"YAML error: {e}")
    if not isinstance(data, dict) or not isinstance(data.get("services"), dict) or not data["services"]:
        raise ComposeError("The file needs a section “services:” with at least one service")
    notes = []
    for name, svc in data["services"].items():
        if not NAME_RE.match(str(name)):
            raise ComposeError(f"Invalid service name “{name}”")
        if not isinstance(svc, dict):
            raise ComposeError(f"Service “{name}” is empty")
        for k in svc:
            if k in UNSUPPORTED:
                raise ComposeError(f"{name}: {UNSUPPORTED[k]}")
            if k in IGNORED:
                notes.append(f"{name}: “{k}” is ignored")
        if not svc.get("image"):
            raise ComposeError(f"Service “{name}” needs an image")
    return data, notes


def order(services: dict) -> list[str]:
    """Order by depends_on (dependencies first)."""
    out, seen = [], set()

    def deps(s):
        d = services[s].get("depends_on") or []
        return list(d.keys()) if isinstance(d, dict) else list(d)

    def visit(s, stack):
        if s in seen:
            return
        if s in stack:
            raise ComposeError(f"Circular dependency at “{s}”")
        for d in deps(s):
            if d not in services:
                raise ComposeError(f"“{s}” depends on the unknown service “{d}”")
            visit(d, stack | {s})
        seen.add(s)
        out.append(s)
    for s in services:
        visit(s, frozenset())
    return out


def _env(v) -> list[str]:
    if isinstance(v, dict):
        return [f"{k}={'' if val is None else val}" for k, val in v.items()]
    return [str(x) for x in (v or [])]


def _cmd(v):
    if v is None:
        return None
    if isinstance(v, list):
        return [str(x) for x in v]
    import shlex
    return shlex.split(str(v))


def _ports(items) -> tuple[dict, dict]:
    """-> (ExposedPorts, PortBindings)"""
    exposed, bind = {}, {}
    for p in items or []:
        if isinstance(p, dict):                      # long notation
            proto = p.get("protocol", "tcp")
            key = f"{p['target']}/{proto}"
            exposed[key] = {}
            if p.get("published"):
                bind.setdefault(key, []).append({"HostIp": p.get("host_ip", ""), "HostPort": str(p["published"])})
            continue
        s = str(p)
        proto = "tcp"
        if "/" in s:
            s, proto = s.split("/", 1)
        parts = s.split(":")
        if len(parts) == 1:
            exposed[f"{parts[0]}/{proto}"] = {}
        elif len(parts) == 2:
            key = f"{parts[1]}/{proto}"
            exposed[key] = {}
            bind.setdefault(key, []).append({"HostIp": "", "HostPort": parts[0]})
        elif len(parts) == 3:
            key = f"{parts[2]}/{proto}"
            exposed[key] = {}
            bind.setdefault(key, []).append({"HostIp": parts[0], "HostPort": parts[1]})
        else:
            raise ComposeError(f"Port specification not understood: {p}")
    return exposed, bind


def _volumes(items, project: str, declared: dict, project_root: str | None = None) -> tuple[list[str], list[str]]:
    """-> (binds for HostConfig, named volumes that must be created)"""
    binds, named = [], []
    for v in items or []:
        if isinstance(v, dict):
            src, dst, ro = v.get("source", ""), v.get("target", ""), v.get("read_only")
            if v.get("type") == "tmpfs":
                continue
        else:
            parts = str(v).split(":")
            if len(parts) == 1:                      # anonymous volume (Docker creates it itself)
                src, dst, ro = "", parts[0], False
            else:
                src, dst = parts[0], parts[1]
                ro = len(parts) > 2 and "ro" in parts[2].split(",")
        if not dst:
            raise ComposeError(f"Volume specification not understood: {v}")
        if not src:
            continue                                  # anonymous: Docker creates it itself
        if src.startswith(("./", "../", "~")) or (project_root and not src.startswith("/") and ("/" in src or src in (".", ".."))):
            # Resolve relative to the project root (storage/docker/<project>).
            if not project_root:
                raise ComposeError(f"Relative paths need a project root ({src})")
            import os as _os
            base = _os.path.realpath(project_root)
            full = _os.path.realpath(_os.path.join(base, _os.path.expanduser(src)))
            if full != base and not full.startswith(base + _os.sep):
                raise ComposeError(f"Path lies outside the project folder: {src}")
            _os.makedirs(full, exist_ok=True)
            binds.append(f"{full}:{dst}" + (":ro" if ro else ""))
        elif src.startswith("/"):
            binds.append(f"{src}:{dst}" + (":ro" if ro else ""))
        else:
            ext = (declared.get(src) or {}) if isinstance(declared.get(src), dict) else {}
            real = ext.get("name") or (src if ext.get("external") else f"{project}_{src}")
            if not ext.get("external"):              # external volumes exist already - do not create
                named.append(real)
            binds.append(f"{real}:{dst}" + (":ro" if ro else ""))
    return binds, named


def _mem(v) -> int | None:
    if v is None:
        return None
    m = re.fullmatch(r"(\d+(?:\.\d+)?)\s*([bkmg]?)b?", str(v).lower())
    if not m:
        raise ComposeError(f"Memory specification not understood: {v}")
    return int(float(m.group(1)) * {"": 1, "b": 1, "k": 1024, "m": 1024 ** 2, "g": 1024 ** 3}[m.group(2)])


def plan(data: dict, project: str, stack_id: str, project_root: str | None = None) -> dict:
    """Translates compose into a blueprint: {networks: [...], volumes: [...], containers: [{name, service, image, config}]}"""
    services = data["services"]
    decl_vols = data.get("volumes") or {}
    decl_nets = data.get("networks") or {}
    default_net = f"{project}_default"
    networks, volumes, containers, external_nets = {default_net}, set(), [], set()
    for svc_name in order(services):
        s = services[svc_name]
        exposed, bindings = _ports(s.get("ports"))
        for e in s.get("expose") or []:
            exposed.setdefault(f"{e}/tcp" if "/" not in str(e) else str(e), {})
        binds, named = _volumes(s.get("volumes"), project, decl_vols, project_root)
        volumes.update(named)
        nets = s.get("networks")
        net_names = list(nets.keys()) if isinstance(nets, dict) else list(nets or [])
        real_nets = []
        for n in net_names or ["default"]:
            if n == "default":
                real_nets.append(default_net)
            else:
                ext = decl_nets.get(n) if isinstance(decl_nets.get(n), dict) else {}
                real = (ext or {}).get("name") or (n if (ext or {}).get("external") else f"{project}_{n}")
                real_nets.append(real)
                if (ext or {}).get("external"):       # external networks exist already - do not create
                    external_nets.add(real)
        networks.update(real_nets)
        restart = str(s.get("restart") or "no")
        rp = {"no": "", "always": "always", "unless-stopped": "unless-stopped", "on-failure": "on-failure"}.get(restart.split(":")[0], "")
        labels = {"com.docker.compose.project": project, "com.docker.compose.service": svc_name,
                  "com.docker.compose.container-number": "1", "rmm.stack": stack_id}
        lbl = s.get("labels") or {}
        labels.update(lbl if isinstance(lbl, dict) else dict(str(x).split("=", 1) for x in lbl if "=" in str(x)))
        host = {"Binds": binds, "PortBindings": bindings, "RestartPolicy": {"Name": rp},
                "Privileged": bool(s.get("privileged")), "CapAdd": s.get("cap_add") or None, "CapDrop": s.get("cap_drop") or None,
                "ExtraHosts": s.get("extra_hosts") or None, "Dns": s.get("dns") if isinstance(s.get("dns"), list) else ([s["dns"]] if s.get("dns") else None),
                "NetworkMode": real_nets[0]}
        if s.get("devices"):
            host["Devices"] = [{"PathOnHost": d.split(":")[0], "PathInContainer": (d.split(":") + [d])[1], "CgroupPermissions": "rwm"} for d in s["devices"]]
        if s.get("mem_limit"):
            host["Memory"] = _mem(s["mem_limit"])
        if s.get("cpus"):
            host["NanoCpus"] = int(float(s["cpus"]) * 1e9)
        if s.get("shm_size"):
            host["ShmSize"] = _mem(s["shm_size"])
        cfg = {"Image": s["image"], "Env": _env(s.get("environment")), "Labels": labels, "ExposedPorts": exposed,
               "HostConfig": {k: v for k, v in host.items() if v not in (None, [], {})},
               "NetworkingConfig": {"EndpointsConfig": {real_nets[0]: {"Aliases": [svc_name]}}}}
        if s.get("command") is not None:
            cfg["Cmd"] = _cmd(s["command"])
        if s.get("entrypoint") is not None:
            cfg["Entrypoint"] = _cmd(s["entrypoint"])
        for src, dst in (("hostname", "Hostname"), ("user", "User"), ("working_dir", "WorkingDir")):
            if s.get(src):
                cfg[dst] = str(s[src])
        if s.get("tty"):
            cfg["Tty"] = True
        if s.get("stdin_open"):
            cfg["OpenStdin"] = True
        containers.append({"service": svc_name, "name": s.get("container_name") or f"{project}-{svc_name}-1",
                           "image": s["image"], "config": cfg, "extra_networks": real_nets[1:]})
    used = {c["config"]["HostConfig"]["NetworkMode"] for c in containers} | {n for c in containers for n in c["extra_networks"]}
    return {"networks": sorted((networks & used) - external_nets), "volumes": sorted(volumes), "containers": containers}
