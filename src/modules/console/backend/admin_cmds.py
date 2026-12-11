# admin_cmds.py (module "console") - administration as in the Proxmox shell
# ---------------------------------------------------------------------
# api      like "pvesh": call any dashboard route (everything the dashboard can do)
# pve      like qm/pct: list Proxmox guests, control them, ENTER them (pct enter / qm terminal)
# docker   enter/logs/deploy (in addition to ls/ps/start/stop/restart from commands.py)
# storage  relay storage (spaces, websites, deployment, ...) like a file system
# net      port forwardings
# user, group, module, settings, web
# All commands call the dashboard routes internally (apicall.call) -> same rights + checks.

from __future__ import annotations

import asyncio
import json
import shlex

from app import db, modules

from . import apicall
from .commands import REGISTRY, Command, RemoteShell, command, resolve, table
from .shell import BLUE, BOLD, CYAN, GREEN, GREY, RED, RST, YELLOW, CommandError, UsageError


async def api(con, method, path, query=None, body=None):
    try:
        return await apicall.call(con.user, method, path, query, body, con.ip)
    except apicall.ApiError as e:
        raise CommandError(f"{e} (HTTP {e.status})")


def kv(args: list[str]) -> dict:
    """key=value ... -> dict (numbers/true/false/null are converted)."""
    out = {}
    for a in args:
        if "=" not in a:
            raise UsageError(f"“{a}”: please give it as key=value")
        k, v = a.split("=", 1)
        try:
            out[k] = json.loads(v)
        except ValueError:
            out[k] = v
    return out


def show_json(con, data, indent=0) -> None:
    txt = json.dumps(data, ensure_ascii=False, indent=2, default=str)
    import re
    txt = re.sub(r'^(\s*)"([^"]+)":', lambda m: f'{m.group(1)}{CYAN}"{m.group(2)}"{RST}:', txt, flags=re.M)
    con.line(txt)


# ------------------------------------------------------------------ api (like pvesh)
_METHODS = ["ls", "get", "post", "put", "patch", "delete"]


def _api_paths(con, done):
    if not done or done[0] == "ls":
        return []
    meth = done[0].upper()
    return [p for p, ms in apicall.route_paths() if meth in ms]


@command("api", "api ls [filter] | api <method> <path> [k=v …]",
         "Call any dashboard interface – like pvesh (same rights as in the dashboard)",
         args=(_METHODS, _api_paths))
async def _api(con, argv):
    if not argv:
        raise UsageError("Subcommand missing")
    sub = argv[0].lower()
    if sub == "ls":
        f = (argv[1] if len(argv) > 1 else "").lower()
        rows = [[" ".join(ms), p] for p, ms in apicall.route_paths() if f in p.lower()]
        table(con, rows, ["Methods", "Path"])
        con.line(f"{GREY}{len(rows)} paths · replace placeholders like {{client_id}} with values{RST}")
        return
    if sub not in _METHODS or len(argv) < 2:
        raise UsageError("Specify method and path")
    path = argv[1] if argv[1].startswith("/") else "/" + argv[1]
    rest = argv[2:]
    if rest and rest[0].lstrip().startswith(("{", "[")):
        try:
            payload = json.loads(" ".join(rest))
        except ValueError as e:
            raise UsageError(f"JSON not understood: {e}")
    else:
        payload = kv(rest)
    if "{" in path:
        raise UsageError(f"Replace the placeholders in the path: {path}")
    if sub in ("get", "delete"):
        res = await api(con, sub, path, query=payload or None)
    else:
        if sub in ("post", "put", "patch", "delete") and not await con.confirm(f"Run {sub.upper()} {path}?"):
            return
        res = await api(con, sub, path, body=payload)
    show_json(con, res) if res is not None else con.line(f"{GREEN}OK{RST}")


# ------------------------------------------------------------------ module
def _module_ids(con, done):
    return [m["id"] for m in modules.list_all()["modules"]]


@command("module", "module ls | enable|disable <id> | settings <id> [key=value …]", "Manage modules",
         perm="manage_modules", args=(["ls", "enable", "disable", "settings"], _module_ids))
async def _module(con, argv):
    sub = (argv[0] if argv else "ls").lower()
    if sub == "ls":
        mods = (await api(con, "get", "/api/modules"))["modules"]
        table(con, [[f"{GREEN}●{RST}" if m.get("enabled") else f"{GREY}○{RST}", m["id"], m.get("name", ""), m.get("version", "")]
                    for m in mods], ["", "ID", "Name", "Version"])
        return
    if len(argv) < 2:
        raise UsageError("Module ID missing")
    mid = argv[1]
    if sub in ("enable", "disable"):
        if sub == "disable" and not await con.confirm(f"Switch off module {mid}?"):
            return
        await api(con, "post", f"/api/modules/{mid}/{sub}", body={})
        con.line(f"{GREEN}Module {mid} {'switched on' if sub == 'enable' else 'switched off'}{RST}")
    elif sub == "settings":
        if len(argv) > 2:
            await api(con, "put", f"/api/modules/{mid}/settings", body={"settings": kv(argv[2:])})
            con.line(f"{GREEN}saved{RST}")
        show_json(con, await api(con, "get", f"/api/modules/{mid}/settings"))
    else:
        raise UsageError(f"Unknown: {sub}")


# ------------------------------------------------------------------ user / group
def _usernames(con, done):
    return [u["username"] for u in db.list_users()]


def _user_id(name: str) -> str:
    u = db.get_user_by_username(name)
    if not u:
        raise CommandError(f"User “{name}” does not exist")
    return u["id"]


ROLES = ["viewer", "support", "admin"]


def _user_arg(con, done):
    return _usernames(con, done) if done and done[0] in ("del", "groups") else []


def _user_third(con, done):
    if done and done[0] == "add":
        return ROLES
    if done and done[0] == "groups":
        return [g["name"] for g in db.list_groups()]
    return []


@command("user", "user ls | add <name> [viewer|support|admin] [password] | del <name> | groups <name> [group …]",
         "Manage users", perm="manage_users", args=(["ls", "add", "del", "groups"], _user_arg, _user_third))
async def _user(con, argv):
    sub = (argv[0] if argv else "ls").lower()
    if sub == "ls":
        users = await api(con, "get", "/api/users")
        table(con, [[u["username"], u.get("display_name") or "", u.get("role") or "", u.get("realm") or "local"] for u in users],
              ["User", "Name", "Role", "Realm"])
        return
    if len(argv) < 2:
        raise UsageError("User name missing")
    name = argv[1]
    if sub == "add":
        body = {"username": name, "display_name": name, "role": argv[2] if len(argv) > 2 else "viewer"}
        if len(argv) > 3:
            body["password"] = argv[3]
        res = await api(con, "post", "/api/users", body=body)
        con.line(f"{GREEN}User {name} created{RST}")
        if isinstance(res, dict) and (res.get("one_time_password") or res.get("password")):
            con.line(f"One-time password: {BOLD}{res.get('one_time_password') or res.get('password')}{RST}")
    elif sub == "del":
        uid = _user_id(name)                                  # check first, then ask
        if not await con.confirm(f"Delete user {name}?"):
            return
        await api(con, "delete", f"/api/users/{uid}")
        con.line(f"{GREEN}deleted{RST}")
    elif sub == "groups":
        uid = _user_id(name)
        if len(argv) > 2:
            gmap = {g["name"]: g["id"] for g in db.list_groups()}
            missing = [g for g in argv[2:] if g not in gmap]
            if missing:
                raise CommandError(f"Unknown group(s): {', '.join(missing)}")
            await api(con, "put", f"/api/admin/users/{uid}/groups", body={"group_ids": [gmap[g] for g in argv[2:]]})
        res = await api(con, "get", f"/api/admin/users/{uid}/groups")
        ids = res.get("group_ids", res) if isinstance(res, dict) else res
        names = {g["id"]: g["name"] for g in db.list_groups()}
        con.line(", ".join(names.get(i, str(i)) for i in (ids or [])) or f"{GREY}(no groups){RST}")
    else:
        raise UsageError(f"Unknown: {sub}")


@command("group", "group ls | add <name> | del <name>", "Manage groups", perm="manage_users",
         args=(["ls", "add", "del"], lambda con, d: [g["name"] for g in db.list_groups()]))
async def _group(con, argv):
    sub = (argv[0] if argv else "ls").lower()
    if sub == "ls":
        gs = await api(con, "get", "/api/admin/groups")
        table(con, [[g["name"], g.get("auto_assign") or "–", "AD" if g.get("is_ad_group") else "",
                     ", ".join((g.get("permissions") or [])[:5]) or "–"] for g in gs],
              ["Group", "automatic for role", "Kind", "Rights (excerpt)"])
        return
    if len(argv) < 2:
        raise UsageError("Group name missing")
    if sub == "add":
        await api(con, "post", "/api/admin/groups", body={"name": argv[1], "permissions": []})
        con.line(f"{GREEN}Group {argv[1]} created{RST}")
    elif sub == "del":
        g = next((x for x in db.list_groups() if x["name"] == argv[1]), None)
        if not g:
            raise CommandError("Group not found")
        if await con.confirm(f"Delete group {argv[1]}?"):
            await api(con, "delete", f"/api/admin/groups/{g['id']}")
            con.line(f"{GREEN}deleted{RST}")


# ------------------------------------------------------------------ settings
@command("settings", "settings [key] | settings set <key> <value>", "Show/change server settings",
         perm="manage_settings", args=(["set"],))
async def _settings(con, argv):
    if argv and argv[0] == "set":
        if len(argv) < 3:
            raise UsageError("Specify key and value")
        val = " ".join(argv[2:])
        try:
            val = json.loads(val)
        except ValueError:
            pass
        await api(con, "put", "/api/admin/settings", body={argv[1]: val})
        con.line(f"{GREEN}{argv[1]} saved{RST}")
        return
    s = await api(con, "get", "/api/admin/settings")
    if argv:
        con.line(f"{argv[0]} = {json.dumps(s.get(argv[0]), ensure_ascii=False)}")
        return
    table(con, [[k, json.dumps(v, ensure_ascii=False)[:60]] for k, v in sorted(s.items())], ["Setting", "Value"])


# ------------------------------------------------------------------ storage (Relay)
def _sections(con, done):
    try:
        return list(modules.use("relay", "relay_storage").display_names())
    except Exception:
        return ["Spaces", "Websites", "Deployment"]


def _split(spec: str) -> tuple[str, str]:
    spec = spec.strip("/")
    sec, _, path = spec.partition("/")
    return sec, path


@command("storage", "storage sections | ls [section/path] | mkdir|rm <section/path> | mv <section/old> <new>",
         "Manage relay storage (spaces, websites, deployment …)", module="relay",
         args=(["sections", "ls", "mkdir", "rm", "mv"], _sections))
async def _storage(con, argv):
    sub = (argv[0] if argv else "sections").lower()
    if sub == "sections" or (sub == "ls" and len(argv) < 2):
        res = await api(con, "get", "/api/storage/sections")
        table(con, [[s.get("name", ""), "yes" if s.get("writable") else "no"] for s in res.get("sections", [])], ["Area", "writable"])
        return
    if len(argv) < 2:
        raise UsageError("Path missing (section/path)")
    sec, path = _split(argv[1])
    if sub == "ls":
        res = await api(con, "get", "/api/storage/list", query={"section": sec, "path": path})
        rows = [[f"{BLUE}{e['name']}/{RST}" if e.get("is_dir") else e["name"], "" if e.get("is_dir") else str(e.get("size", ""))]
                for e in res.get("entries", [])]
        table(con, rows, ["Name", "Bytes"]) if rows else con.line(f"{GREY}(empty){RST}")
    elif sub == "mkdir":
        await api(con, "post", "/api/storage/mkdir", body={"section": sec, "path": path})
        con.line(f"{GREEN}folder created{RST}")
    elif sub == "rm":
        if await con.confirm(f"Delete {sec}/{path}?"):
            await api(con, "post", "/api/storage/delete", body={"section": sec, "path": path})
            con.line(f"{GREEN}deleted{RST}")
    elif sub == "mv":
        if len(argv) < 3:
            raise UsageError("Target missing")
        await api(con, "post", "/api/storage/move", body={"section": sec, "path": path, "dst": argv[2].strip("/")})
        con.line(f"{GREEN}moved{RST}")
    else:
        raise UsageError(f"Unknown: {sub}")


# ------------------------------------------------------------------ net (port forwardings)
@command("net", "net fw ls | fw add <device> <port> [target host] [minutes] [allowed from] | fw del <id>",
         "Network: port forwardings through the agents", module="network", args=(["fw"], ["ls", "add", "del"]))
async def _net(con, argv):
    if not argv or argv[0] != "fw":
        raise UsageError("net fw …")
    sub = (argv[1] if len(argv) > 1 else "ls").lower()
    if sub == "ls":
        res = await api(con, "get", "/api/portforward")
        rows = [[f.get("id", "")[:8], f.get("hostname") or f.get("client_id", "")[:8], f"{f.get('target_host')}:{f.get('target_port')}",
                 str(f.get("listen_port", "")), f.get("allow_from") or "all", f.get("label") or ""] for f in res.get("forwards", [])]
        table(con, rows, ["ID", "Device", "Target", "Port (server)", "allowed from", "Label"]) if rows else con.line(f"{GREY}No forwardings.{RST}")
    elif sub == "add":
        if len(argv) < 4 or not argv[3].isdigit():
            raise UsageError("Specify device and port")
        c = resolve(con, argv[2])
        body = {"client_id": c["id"], "target_port": int(argv[3]), "target_host": argv[4] if len(argv) > 4 else "127.0.0.1",
                "minutes": int(argv[5]) if len(argv) > 5 else 240, "allow_from": argv[6] if len(argv) > 6 else ""}
        res = await api(con, "post", "/api/portforward", body=body)
        con.line(f"{GREEN}Forwarding active:{RST} server port {BOLD}{res.get('listen_port')}{RST} → {c['hostname']} {body['target_host']}:{body['target_port']}")
    elif sub == "del":
        if len(argv) < 3:
            raise UsageError("Specify the ID")
        res = await api(con, "get", "/api/portforward")
        f = next((x for x in res.get("forwards", []) if x.get("id", "").startswith(argv[2])), None)
        if not f:
            raise CommandError("Forwarding not found")
        await api(con, "delete", f"/api/portforward/{f['id']}")
        con.line(f"{GREEN}ended{RST}")
    else:
        raise UsageError(f"Unknown: {sub}")


# ------------------------------------------------------------------ web (Websites)
@command("web", "web ls | public <name> on|off | rm <name>", "Websites of the web server", module="webserver",
         args=(["ls", "public", "rm"], lambda con, d: [s["name"] for s in modules.use("webserver", "sites").visible(con.user)]))
async def _web(con, argv):
    sub = (argv[0] if argv else "ls").lower()
    if sub == "ls":
        res = await api(con, "get", "/api/webserver/sites")
        table(con, [[s["name"], s.get("title") or "", "forwarding" if s.get("kind") == "proxy" else "files",
                     f"{GREEN}public{RST}" if s.get("public") else f"{GREY}private{RST}"] for s in res.get("sites", [])],
              ["Name", "Title", "Kind", "Status"])
        return
    if len(argv) < 2:
        raise UsageError("Website name missing")
    if sub == "public":
        on = (argv[2] if len(argv) > 2 else "on").lower() in ("on", "an", "ja", "1", "true")
        if on and not await con.confirm(f"Make /{argv[1]}/ publicly reachable (without login)?"):
            return
        await api(con, "patch", f"/api/webserver/sites/{argv[1]}", body={"public": on})
        con.line(f"{GREEN}/{argv[1]}/ is now {'public' if on else 'private'}{RST}")
    elif sub == "rm":
        if await con.confirm(f"Delete website {argv[1]} with all files?"):
            await api(con, "delete", f"/api/webserver/sites/{argv[1]}")
            con.line(f"{GREEN}deleted{RST}")


# ------------------------------------------------------------------ pve (like qm / pct)
def _pve_agents(con, done):
    try:
        st = modules.use("proxmox", "pve_store")
        out = []
        for cid in st.connected_ids():
            c = db.get_client(cid) or {}
            out.append(c.get("hostname") or cid)
        return out
    except Exception:
        return []


async def _guests(con, c) -> list[dict]:
    return (await api(con, "get", f"/api/proxmox/{c['id']}/guests"))["guests"]


def _find_guest(guests, vmid: str) -> dict:
    g = next((x for x in guests if str(x.get("vmid")) == vmid or (x.get("name") or "") == vmid), None)
    if not g:
        raise CommandError(f"Guest {vmid} not found (pve ls <agent>)")
    return g


@command("pve", "pve ls <agent> | start|stop|shutdown|reboot <agent> <vmid> | snap <agent> <vmid> <name> | enter <agent> <vmid>",
         "Proxmox like qm/pct: list guests, control them, enter them (LXC: pct enter, VM: serial console)", module="proxmox",
         args=(["ls", "start", "stop", "shutdown", "reboot", "snap", "enter"], _pve_agents))
async def _pve(con, argv):
    if len(argv) < 2:
        raise UsageError("Specify the subcommand and the agent")
    sub, c = argv[0].lower(), resolve(con, argv[1])
    if sub == "ls":
        gs = await _guests(con, c)
        table(con, [[str(g["vmid"]), "VM" if g["type"] == "qemu" else "LXC", g.get("name") or "", g.get("node") or "",
                     f"{GREEN}{g['status']}{RST}" if g.get("status") == "running" else f"{GREY}{g.get('status')}{RST}"] for g in gs],
              ["VMID", "Kind", "Name", "Node", "Status"])
        return
    if len(argv) < 3:
        raise UsageError("Specify the VMID")
    g = _find_guest(await _guests(con, c), argv[2])
    base = f"/api/proxmox/{c['id']}/guests/{g['node']}/{g['type']}/{g['vmid']}"
    if sub in ("start", "stop", "shutdown", "reboot"):
        if sub == "stop" and not await con.confirm(f"Hard stop {g.get('name') or g['vmid']}?"):
            return
        await api(con, "post", f"{base}/action/{sub}")
        con.line(f"{GREEN}{g.get('name') or g['vmid']}: {sub} triggered{RST}")
    elif sub == "snap":
        if len(argv) < 4:
            raise UsageError("Specify the snapshot name")
        await api(con, "post", f"{base}/snapshots", body={"name": argv[3]})
        con.line(f"{GREEN}Snapshot {argv[3]} is being created{RST}")
    elif sub == "enter":
        # As on the Proxmox node: shell on the agent (runs on the node) and there pct enter / qm terminal
        from .commands import need, need_online
        need(con, c, "c_terminal")
        need_online(c)
        cmd = f"pct enter {g['vmid']}" if g["type"] == "lxc" else f"qm terminal {g['vmid']}"
        con.line(f"{GREY}Entering {g.get('name') or g['vmid']} via {c['hostname']} ({cmd}) … Ctrl+] ends it{RST}")
        rs = RemoteShell(con, c)
        await rs.open()
        await asyncio.sleep(1.0)
        await rs.send(cmd + "\r")
        db.add_audit_entry(con.user["username"], "console.pve_enter", target=c["id"], details=f"{g['type']}/{g['vmid']}")
        await con.run_remote(rs)
    else:
        raise UsageError(f"Unknown: {sub}")


# ------------------------------------------------------------------ docker enter / logs / deploy
class DockerShell:
    """Interactive shell in a container (target "local"): docker exec -it … sh/bash."""

    def __init__(self, con, cid: str):
        self.con, self.cid, self.done, self.writer, self.eid = con, cid, asyncio.Event(), None, None

    async def open(self):
        eng = modules.use("docker", "engine")
        ex = await eng.call("local", "POST", f"/containers/{self.cid}/exec", {
            "AttachStdin": True, "AttachStdout": True, "AttachStderr": True, "Tty": True, "Env": ["TERM=xterm-256color"],
            "Cmd": ["/bin/sh", "-c", "if command -v bash >/dev/null 2>&1; then exec bash; else exec sh; fi"]})
        self.eid = ex["Id"]
        reader, self.writer = await asyncio.open_unix_connection(eng.DOCKER_SOCKET)
        payload = json.dumps({"Detach": False, "Tty": True}).encode()
        self.writer.write((f"POST /exec/{self.eid}/start HTTP/1.1\r\nHost: docker\r\nContent-Type: application/json\r\n"
                           f"Connection: Upgrade\r\nUpgrade: tcp\r\nContent-Length: {len(payload)}\r\n\r\n").encode() + payload)
        await self.writer.drain()
        await reader.readuntil(b"\r\n\r\n")
        self.resize(self.con.cols, self.con.rows)

        async def pump():
            try:
                while True:
                    d = await reader.read(65536)
                    if not d:
                        break
                    self.con.w(d.decode("utf-8", errors="replace"))
            finally:
                self.done.set()
        asyncio.create_task(pump())

    async def send(self, data):
        if self.writer:
            self.writer.write(data.encode())
            await self.writer.drain()

    def resize(self, cols, rows):
        eng = modules.use("docker", "engine")
        if self.eid:
            asyncio.create_task(eng.call("local", "POST", f"/exec/{self.eid}/resize?h={rows}&w={cols}"))

    def close(self):
        if self.writer:
            self.writer.close()
        self.done.set()

    async def wait(self):
        await self.done.wait()


async def _stack_container(con, argv):
    st = modules.use("docker", "stacks")
    s = next((x for x in st.visible(con.user) if x["project"] == argv[1] or x["name"] == argv[1]), None)
    if not s:
        raise CommandError(f"Stack “{argv[1]}” not found")
    cs = await st.containers(s)
    if len(argv) > 2:
        cs = [c for c in cs if c.get("service") == argv[2] or c["name"] == argv[2]]
    if not cs:
        raise CommandError("Container not found")
    return s, cs[0]


_docker_base = REGISTRY["docker"]


async def _docker_ext(con, argv):
    sub = (argv[0] if argv else "ls").lower()
    if sub not in ("enter", "logs", "deploy"):
        return await _docker_base.fn(con, argv)
    if len(argv) < 2:
        raise UsageError("Specify the stack")
    st = modules.use("docker", "stacks")
    if sub == "deploy":
        s = next((x for x in st.visible(con.user) if x["project"] == argv[1] or x["name"] == argv[1]), None)
        if not s:
            raise CommandError("Stack not found")
        res = await api(con, "post", f"/api/docker/stacks/{s['id']}/action/deploy")
        for ln in res.get("log", []):
            con.line(ln)
        return
    s, c = await _stack_container(con, argv)
    if sub == "logs":
        res = await api(con, "get", f"/api/docker/containers/{s['target']}/{c['id']}/logs", query={"tail": 100})
        con.line(res.get("log", "").rstrip())
        return
    if s["level"] < st.OPERATE:
        raise CommandError("No permission (role “Operate” needed)")
    if s["target"] != "local":
        raise CommandError("Entering containers works for containers on the RMM server – on nodes: docker logs / exec via shell")
    con.line(f"{GREY}Entering {c['name']} … (Ctrl+] ends it){RST}")
    sh = DockerShell(con, c["id"])
    await sh.open()
    db.add_audit_entry(con.user["username"], "console.docker_enter", details=c["name"])
    await con.run_remote(sh)


REGISTRY["docker"] = Command("docker", _docker_ext,
                             "docker ls | ps <stack> | start|stop|restart|deploy <stack> | logs <stack> [service] | enter <stack> [service]",
                             "Show and control Docker stacks, enter containers", module="docker",
                             args=(["ls", "ps", "start", "stop", "restart", "deploy", "logs", "enter"], _docker_base.args[1]))
