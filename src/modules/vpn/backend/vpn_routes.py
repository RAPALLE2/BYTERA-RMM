# vpn_routes.py (module "vpn") - REST API for WireGuard tunnels
# -----------------------------------------------------------
# Rights:
#   use_vpn            (global)  create/manage tunnels (own ones), take part yourself as a user
#   vpn_unlimited      (global)  tunnels/participants without expiry
#   c_vpn              (client, also in the default client)  bring this agent/node into tunnels
#                                or use this node as a VPN host
#   c_vpn_unlimited    (client)  this agent without expiry
#   Admins: everything; the backend as host/participant only for admins.
# Users who are only PARTICIPANTS see their tunnels and download their own file.
from __future__ import annotations

import io
import ipaddress
import time
from urllib.parse import urlparse

import asyncio
from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import PlainTextResponse, Response
from pydantic import BaseModel

from app import db, modules
from app import bgjobs
from app.auth import get_current_user, is_super_admin, user_has_permission, can_access_client

from . import hosting, store, wgconf

router = APIRouter(prefix="/api/vpn", tags=["vpn"])


def _set(key, default):
    v = modules.setting("vpn", key, default)
    return default if v in (None, "") else v


def _uname(uid: str) -> str:
    u = db.get_user_by_id(uid) or {}
    return u.get("display_name") or u.get("username") or uid[:8]


def _cname(cid: str) -> str:
    return (db.get_client(cid) or {}).get("hostname") or cid[:8]


def _may_manage(user: dict, t: dict) -> bool:
    return is_super_admin(user) or (user_has_permission(user, "use_vpn") and t.get("created_by") == user["username"])


def _is_member(user: dict, t: dict) -> bool:
    return any(p["kind"] == "user" and p["ref"] == user["id"] for p in t["peers"].values())


def _tunnel_or_404(tid: str) -> dict:
    t = store.get(tid)
    if not t:
        raise HTTPException(404, "Tunnel not found")
    return t


def _check_hours(user: dict, hours: float, agents: list[str]) -> int:
    """Expiry time (0 = unlimited) with a permission check."""
    if not hours:
        if not user_has_permission(user, "vpn_unlimited"):
            raise HTTPException(403, "Tunnels without expiry need the right “VPN unlimited”")
        for cid in agents:
            if not user_has_permission(user, "c_vpn_unlimited", cid):
                raise HTTPException(403, f"No right “VPN without expiry” for {_cname(cid)}")
        return 0
    mx = float(_set("max_hours", 168))
    if hours > mx and not user_has_permission(user, "vpn_unlimited"):
        raise HTTPException(403, f"At most {mx:g} hours (more needs “VPN unlimited”)")
    return int(time.time() + hours * 3600)


def _view(user: dict, t: dict, full: bool) -> dict:
    out = {k: v for k, v in t.items() if k not in ("host_priv_enc", "peers")}
    out["host_name"] = "RMM-Server (Backend)" if t["host"] == "backend" else _cname(t["host"])
    out["iface"] = wgconf.iface(t)
    out["peer_iface"] = wgconf.legacy_peer_iface(t)
    out["can_manage"] = _may_manage(user, t)
    if "endpoint_warnings" not in t and t.get("state") != "expired":
        out["endpoint_warnings"] = endpoint_problems(t.get("endpoint", ""))      # older tunnels
    peers = []
    for p in t["peers"].values():
        if p["kind"] == "test":
            continue                                   # do not show short-lived endpoint test participants
        if not full and not (p["kind"] == "user" and p["ref"] == user["id"]):
            continue
        st = hosting.peer_state.get(f"{t['id']}:{p['id']}") or {}
        peers.append({k: v for k, v in p.items() if k != "priv_enc"} | {"iface": wgconf.peer_iface(t, p)} |
                     {"join_ok": st.get("ok"), "join_error": st.get("error", ""),
                      "mine": p["kind"] == "user" and p["ref"] == user["id"]})
    out["peers"] = sorted(peers, key=lambda x: (x["kind"], x["name"].lower()))
    return out


# ------------------------------------------------------------------ Hosts
@router.get("/hosts")
async def hosts(user: dict = Depends(get_current_user)):
    return await hosts_route(user)


async def hosts_route(user: dict):
    """Who can be a VPN host: backend (admins) + nodes with an active node module "vpn"."""
    from app import node_manager
    out = []
    if is_super_admin(user):
        av = hosting.wgsys().available()
        out.append({"id": "backend", "name": "RMM-Server (Backend)", "available": av["ok"], "hint": av["hint"]})
    for n in node_manager.node_choices("vpn", user):
        if not user_has_permission(user, "c_vpn", n["id"]):
            continue
        c = db.get_client(n["id"]) or {}
        out.append({"id": n["id"], "name": n["name"], "available": n["active"], "installed": n["installed"],
                    "outdated": n.get("outdated"), "ip": c.get("ip") or "",
                    "hint": "" if n["active"] else ("Install and enable the node module “vpn”" if not n["installed"]
                                                    else "The node module “vpn” is not enabled")})
    return {"hosts": out}


# ------------------------------------------------------------------ Tunnel
@router.get("/tunnels")
def list_tunnels(user: dict = Depends(get_current_user)):
    out = []
    for t in store.load()["tunnels"].values():
        if t.get("temp"):
            continue                                   # short-lived test tunnel (connection test)
        if _may_manage(user, t) or (is_super_admin(user)):
            out.append(_view(user, t, True))
        elif _is_member(user, t):
            out.append(_view(user, t, False))
    return {"tunnels": sorted(out, key=lambda x: (x["state"] != "active", -x["created"])),
            "can_create": is_super_admin(user) or user_has_permission(user, "use_vpn"),
            "unlimited": user_has_permission(user, "vpn_unlimited"),
            "max_hours": float(_set("max_hours", 168))}


class LanBody(BaseModel):
    iface: str = ""
    cidr: str = ""
    pool_start: str = ""
    pool_end: str = ""


class MembersBody(BaseModel):
    users: list[str] = []
    agents: list[str] = []
    backend: bool = False
    hours: float | None = None          # only for participants added later: own expiry


class TunnelBody(BaseModel):
    name: str
    host: str = "backend"
    endpoint: str = ""
    port: int = 0
    mode: str = "virtual"               # virtual | real
    ip_mode: str = "nat"                # own | nat  (only real)
    subnet: str = ""
    lan: LanBody = LanBody()
    dns: str = ""
    routes: list[str] = []
    hours: float = 8
    members: MembersBody = MembersBody()
    auto: bool = True                   # the client app sets up user participants itself


def _used_subnets(d: dict) -> set[str]:
    """Used AND recently used subnets. A deleted tunnel does NOT release its network right away:
    devices on which its tunnel still runs (unnoticed) occupy its addresses - a new tunnel with
    the same network fails there with "unable to set ips: the object already exists"."""
    used = {t["subnet"] for t in d["tunnels"].values() if t.get("state") != "expired"}
    used |= set(d.get("recent_subnets") or [])
    return used


def _pick_subnet(d: dict, used: set[str]) -> str:
    pool = str(_set("pool", "10.77.0.0/16"))
    try:
        return wgconf.pick_subnet(pool, used)
    except ValueError:                                   # small pool: then only avoid active tunnels
        return wgconf.pick_subnet(pool, {t["subnet"] for t in d["tunnels"].values() if t.get("state") != "expired"})


def _remember_subnet(subnet: str) -> None:
    def upd(d):
        r = [x for x in (d.get("recent_subnets") or []) if x != subnet]
        d["recent_subnets"] = (r + [subnet])[-64:]          # do not reuse the last 64 networks
    store.update(upd)


def _default_endpoint(req: Request, host: str, port: int) -> str:
    """Public address of the host. Backend: VPN setting > server address from the
    settings (domain, IP, full URL) > address the dashboard currently runs on."""
    if host == "backend":
        h = str(_set("public_host", "")).strip()
        if not h:
            h = (db.get_setting("server_domain", "") or "").strip() or (db.get_setting("server_host", "") or "").strip()
        if not h:
            h = urlparse((db.get_setting("server_url", "") or "").strip()).hostname or ""
        if not h:
            h = urlparse(str(req.base_url)).hostname or ""
    else:
        c = db.get_client(host) or {}
        h = (c.get("node_endpoint") or "").split(":")[0] if c.get("node_endpoint") else (c.get("ip") or "")
    return f"{h}:{port}" if h else ""


# Cloudflare only forwards HTTP(S), NO UDP -> WireGuard never arrives there
_CF_NETS = ["173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18",
            "108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17",
            "162.158.0.0/15", "104.16.0.0/13", "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22"]


def endpoint_problems(endpoint: str) -> list[str]:
    """Common reasons why participants never reach the host (tunnel 'active' but never connected)."""
    import socket
    host = endpoint.rsplit(":", 1)[0].strip("[]")
    out = []
    if not host or host in ("localhost",) or host.startswith("127."):
        return [f"The endpoint “{endpoint}” points to this machine itself – not reachable from outside."]
    try:
        ips = {ai[4][0] for ai in socket.getaddrinfo(host, None, socket.AF_INET)}
    except OSError:
        return [f"“{host}” cannot be resolved."]
    for ip in ips:
        a = ipaddress.ip_address(ip)
        if any(a in ipaddress.ip_network(n) for n in _CF_NETS):
            out.append(f"“{host}” runs through the Cloudflare proxy ({ip}). Cloudflare does not forward UDP – "
                       f"use the real public IP or a DNS name without proxy (grey cloud) as the endpoint.")
            break
        if a.is_private or a.is_loopback or ip.startswith("100.64."):
            out.append(f"“{host}” is an internal address ({ip}) – participants outside this network cannot reach it. "
                       f"For access from outside, use the public IP/DynDNS and forward the UDP port in the router.")
            break
    return out


def _new_peers(user: dict, t: dict, m: MembersBody, expires: int) -> list[dict]:
    peers = []
    exist = {(p["kind"], p["ref"]) for p in t["peers"].values()}

    def add(kind, ref, name):
        if (kind, ref) in exist:
            return
        priv, pub = wgconf.keypair()
        p = {"id": store.new_id(), "kind": kind, "ref": ref, "name": name, "pub": pub, "priv_enc": store.enc(priv),
             "ip": wgconf.next_ip(t), "added": int(time.time()), "added_by": user["username"],
             "expires": expires, "auto": bool(t.get("auto", True))}
        t["peers"][p["id"]] = p
        exist.add((kind, ref))
        peers.append(p)

    for uid in m.users:
        if not db.get_user_by_id(uid):
            raise HTTPException(404, "User not found")
        add("user", uid, _uname(uid))
    for cid in m.agents:
        if cid == t["host"]:
            continue                                   # the host is already in
        if not db.get_client(cid):
            raise HTTPException(404, "Agent not found")
        if not user_has_permission(user, "c_vpn", cid):
            raise HTTPException(403, f"No right “Issue VPN tunnels” for {_cname(cid)}")
        add("agent", cid, _cname(cid))
    if m.backend and t["host"] != "backend":
        if not is_super_admin(user):
            raise HTTPException(403, "Only administrators may bring the backend into a tunnel")
        add("backend", "backend", "RMM-Server (Backend)")
    return peers


@router.post("/tunnels")
async def create_tunnel(body: TunnelBody, req: Request, background: bool = False, user: dict = Depends(get_current_user)):
    """As a BACKEND JOB (app/bgjobs.py): reloading/closing aborts nothing,
    progress + result in the task view. ?background=1 -> job immediately."""
    async def _work(job):
        job.update(phase='vpn.tunnel', detail=f"Create VPN tunnel “{body.name.strip()}”")
        return await _create_tunnel_impl(body=body, req=req, user=user)
    return await bgjobs.run('vpn.tunnel', None, title=f"Create VPN tunnel “{body.name.strip()}”", user=user, work=_work,
                            background=background, private=True)


async def _create_tunnel_impl(body: TunnelBody, req: Request, user: dict = Depends(get_current_user)):
    if not (is_super_admin(user) or user_has_permission(user, "use_vpn")):
        raise HTTPException(403, "Missing right: use_vpn")
    if not body.name.strip():
        raise HTTPException(400, "Name missing")
    host = body.host or "backend"
    if host == "backend":
        if not is_super_admin(user):
            raise HTTPException(403, "Only administrators may choose the backend as VPN host")
    else:
        if not user_has_permission(user, "c_vpn", host):
            raise HTTPException(403, "No right “Issue VPN tunnels” on this node")
        from app import node_manager
        try:
            node_manager.require_module(host, "vpn")
        except node_manager.NodeError as e:
            raise HTTPException(409, str(e))
    mode = body.mode if body.mode in ("virtual", "real") else "virtual"
    ip_mode = body.ip_mode if body.ip_mode in ("own", "nat") else "nat"
    expires = _check_hours(user, body.hours, body.members.agents)
    d = store.load()
    used_subnets = _used_subnets(d)
    try:
        subnet = str(ipaddress.ip_network(body.subnet, strict=False)) if body.subnet.strip() \
            else _pick_subnet(d, used_subnets)
        lan = {}
        if mode == "real":
            if not body.lan.iface.strip() or not body.lan.cidr.strip():
                raise ValueError("For the real network specify the interface (e.g. eth0) and the network (e.g. 192.168.1.0/24)")
            lan = {"iface": body.lan.iface.strip(), "cidr": str(ipaddress.ip_network(body.lan.cidr, strict=False))}
            if ip_mode == "own":
                a, b = ipaddress.ip_address(body.lan.pool_start), ipaddress.ip_address(body.lan.pool_end)
                net = ipaddress.ip_network(lan["cidr"])
                if a not in net or b not in net or int(b) < int(a):
                    raise ValueError("The address range must lie in the real network (start ≤ end)")
                lan.update(pool_start=str(a), pool_end=str(b))
        for r in body.routes:
            ipaddress.ip_network(r, strict=False)
    except ValueError as e:
        raise HTTPException(400, str(e))
    used_ports = {t["port"] for t in d["tunnels"].values() if t["host"] == host and t.get("state") != "expired"}
    port = body.port or next(p for p in range(int(_set("base_port", 51820)), 65535) if p not in used_ports)
    if port in used_ports:
        raise HTTPException(409, f"Port {port} is already in use on this host")
    priv, pub = wgconf.keypair()
    t = {"id": store.new_id(), "name": body.name.strip()[:60], "host": host, "port": port,
         "endpoint": body.endpoint.strip() or _default_endpoint(req, host, port),
         "mode": mode, "ip_mode": ip_mode, "subnet": subnet, "lan": lan, "dns": body.dns.strip()[:100],
         "routes": [str(ipaddress.ip_network(r, strict=False)) for r in body.routes], "keepalive": 25,
         "host_pub": pub, "host_priv_enc": store.enc(priv), "created": int(time.time()),
         "created_by": user["username"], "expires": expires, "state": "pending", "error": "",
         "auto": body.auto, "peers": {}}
    if not t["endpoint"]:
        raise HTTPException(400, "Specify the public address (endpoint) of the host, e.g. vpn.company.com:51820")
    # If the endpoint lies IN the forwarded network, the participant sends its own
    # WireGuard packets into the tunnel -> the connection breaks. Then a public address is needed.
    ep_host = t["endpoint"].rsplit(":", 1)[0].strip("[]")
    try:
        ep_ip = ipaddress.ip_address(ep_host)
        for net in [n.strip() for n in wgconf.peer_allowed(t).split(",")]:
            if ep_ip in ipaddress.ip_network(net):
                raise HTTPException(400, f"The endpoint {ep_host} lies in the tunnel network {net} – please specify the public "
                                         f"address of the host (e.g. vpn.company.com:{port}).")
    except ValueError:
        pass                                             # host name -> cannot be checked here
    try:
        t["host_ip"] = wgconf.host_ip(t)
        joined = _new_peers(user, t, body.members, 0)
    except ValueError as e:
        raise HTTPException(400, str(e))
    t["endpoint_warnings"] = endpoint_problems(t["endpoint"])
    store.update(lambda dd: dd["tunnels"].__setitem__(t["id"], t))
    _remember_subnet(t["subnet"])
    res = await hosting.apply(t["id"], joined=joined)
    db.add_audit_entry(user["username"], "vpn.tunnel_created",
                       details=f"{t['name']} on {_view(user, t, True)['host_name']}, {len(joined)} participants")
    return {"ok": res["ok"], "error": res.get("error", ""), "tunnel": _view(user, store.get(t["id"]), True)}


class EditBody(BaseModel):
    name: str | None = None
    hours: float | None = None          # new run time FROM NOW (0 = unlimited)
    endpoint: str | None = None
    dns: str | None = None
    auto: bool | None = None


@router.put("/tunnels/{tid}")
async def edit_tunnel(tid: str, body: EditBody, user: dict = Depends(get_current_user)):
    t = _tunnel_or_404(tid)
    if not _may_manage(user, t):
        raise HTTPException(403, "Only the creator or administrators")
    if t.get("state") == "expired":
        raise HTTPException(409, "The tunnel has already ended")
    expires = None if body.hours is None else _check_hours(
        user, body.hours, [p["ref"] for p in t["peers"].values() if p["kind"] == "agent"])

    def upd(d):
        x = d["tunnels"][tid]
        if body.name:
            x["name"] = body.name.strip()[:60]
        if expires is not None:
            x["expires"] = expires
        if body.endpoint:
            ep = body.endpoint.strip()
            if ":" not in ep:
                ep = f"{ep}:{x['port']}"
            x["endpoint"] = ep
            x["endpoint_warnings"] = endpoint_problems(ep)
        if body.dns is not None:
            x["dns"] = body.dns.strip()[:100]
        if body.auto is not None:
            x["auto"] = body.auto
    store.update(upd)
    if body.endpoint or body.dns is not None:          # participant configurations have changed
        t = store.get(tid)
        for p in t["peers"].values():
            await hosting.peer_join(t, p)
    return {"ok": True, "tunnel": _view(user, store.get(tid), True)}


@router.post("/tunnels/{tid}/expire")
async def expire_tunnel(tid: str, user: dict = Depends(get_current_user)):
    t = _tunnel_or_404(tid)
    if not _may_manage(user, t):
        raise HTTPException(403, "Only the creator or administrators")
    await hosting.end_tunnel(tid, f"ended by {user['username']}")
    return {"ok": True}


@router.delete("/tunnels/{tid}")
async def delete_tunnel(tid: str, background: bool = False, user: dict = Depends(get_current_user)):
    """As a BACKEND JOB (app/bgjobs.py): reloading/closing aborts nothing,
    progress + result in the task view. ?background=1 -> job immediately."""
    async def _work(job):
        job.update(phase='vpn.tunnel', detail="End VPN tunnel")
        return await _delete_tunnel_impl(tid=tid, user=user)
    return await bgjobs.run('vpn.tunnel', None, title="End VPN tunnel", user=user, work=_work,
                            background=background, private=True)


async def _delete_tunnel_impl(tid: str, user: dict = Depends(get_current_user)):
    t = _tunnel_or_404(tid)
    if not _may_manage(user, t):
        raise HTTPException(403, "Only the creator or administrators")
    if t.get("state") != "expired":
        await hosting.end_tunnel(tid, f"deleted by {user['username']}")
    store.update(lambda d: d["tunnels"].pop(tid, None))
    db.add_audit_entry(user["username"], "vpn.tunnel_deleted", details=t["name"])
    return {"ok": True}


@router.post("/tunnels/{tid}/retry")
async def retry_tunnel(tid: str, background: bool = False, user: dict = Depends(get_current_user)):
    """As a BACKEND JOB (app/bgjobs.py): reloading/closing aborts nothing,
    progress + result in the task view. ?background=1 -> job immediately."""
    async def _work(job):
        job.update(phase='vpn.tunnel', detail="Set up VPN tunnel again")
        return await _retry_tunnel_impl(tid=tid, user=user)
    return await bgjobs.run('vpn.tunnel', tid, title="Set up VPN tunnel again", user=user, work=_work,
                            background=background, private=True)


async def _retry_tunnel_impl(tid: str, user: dict = Depends(get_current_user)):
    t = _tunnel_or_404(tid)
    if not _may_manage(user, t):
        raise HTTPException(403, "Only the creator or administrators")
    res = await hosting.apply(tid, joined=list(t["peers"].values()))
    return res


# ------------------------------------------------------------------ participants
@router.post("/tunnels/{tid}/peers")
async def add_peers(tid: str, body: MembersBody, background: bool = False, user: dict = Depends(get_current_user)):
    """As a BACKEND JOB (app/bgjobs.py): reloading/closing aborts nothing,
    progress + result in the task view. ?background=1 -> job immediately."""
    async def _work(job):
        job.update(phase='vpn.tunnel', detail="VPN tunnel: add participants")
        return await _add_peers_impl(tid=tid, body=body, user=user)
    return await bgjobs.run('vpn.tunnel', None, title="VPN tunnel: add participants", user=user, work=_work,
                            background=background, private=True)


async def _add_peers_impl(tid: str, body: MembersBody, user: dict = Depends(get_current_user)):
    t = _tunnel_or_404(tid)
    if not _may_manage(user, t):
        raise HTTPException(403, "Only the creator or administrators")
    if t.get("state") == "expired":
        raise HTTPException(409, "The tunnel has already ended")
    exp = 0 if body.hours is None else _check_hours(user, body.hours, body.agents)
    joined = []

    def upd(d):
        x = d["tunnels"][tid]
        joined.extend(_new_peers(user, x, body, exp))
    try:
        store.update(upd)
    except ValueError as e:
        raise HTTPException(400, str(e))
    res = await hosting.apply(tid, joined=joined)
    db.add_audit_entry(user["username"], "vpn.peers_added", details=f"{t['name']}: {', '.join(p['name'] for p in joined)}")
    return {**res, "added": len(joined)}


@router.delete("/tunnels/{tid}/peers/{pid}")
async def remove_peer(tid: str, pid: str, background: bool = False, user: dict = Depends(get_current_user)):
    """As a BACKEND JOB (app/bgjobs.py): reloading/closing aborts nothing,
    progress + result in the task view. ?background=1 -> job immediately."""
    async def _work(job):
        job.update(phase='vpn.tunnel', detail="VPN tunnel: remove participant")
        return await _remove_peer_impl(tid=tid, pid=pid, user=user)
    return await bgjobs.run('vpn.tunnel', None, title="VPN tunnel: remove participant", user=user, work=_work,
                            background=background, private=True)


async def _remove_peer_impl(tid: str, pid: str, user: dict = Depends(get_current_user)):
    t = _tunnel_or_404(tid)
    p = t["peers"].get(pid)
    if not p:
        raise HTTPException(404, "Participant not found")
    if not (_may_manage(user, t) or (p["kind"] == "user" and p["ref"] == user["id"])):
        raise HTTPException(403, "No permission")
    store.update(lambda d: d["tunnels"][tid]["peers"].pop(pid, None))
    if t.get("state") != "expired":
        await hosting.apply(tid, left=[p])
    return {"ok": True}


@router.get("/tunnels/{tid}/status")
async def tunnel_status(tid: str, user: dict = Depends(get_current_user)):
    t = _tunnel_or_404(tid)
    if not (_may_manage(user, t) or _is_member(user, t)):
        raise HTTPException(403, "No permission")
    st = await hosting.host_status(t) if t.get("state") == "active" else {"up": False, "peers": {}}
    now = int(time.time())
    peers = {}
    for p in t["peers"].values():
        s = st.get("peers", {}).get(p["pub"]) or {}
        hs = s.get("handshake") or 0
        connected = bool(hs and now - hs < 180)
        rx = s.get("rx", 0)
        # Diagnosis from the host's view
        if connected:
            hint = ""
        elif not st.get("up"):
            hint = "The host tunnel is not running"
        elif not hs and p["kind"] == "user":
            # (WireGuard attributes failed handshakes to no participant - hence only this hint)
            hint = ("Never connected: tunnel activated in WireGuard? The app shows “active” even without a connection. "
                    "Otherwise check the endpoint/UDP port; after an endpoint change reload the file.")
        elif not hs:
            hint = "Never connected – check the endpoint/UDP port or update the agent."
        else:
            hint = "Connection asleep (last handshake older than 3 min)."
        peers[p["id"]] = {"connected": connected, "handshake": hs, "hint": hint,
                          "endpoint": s.get("endpoint", ""), "rx": rx, "tx": s.get("tx", 0)}
    return {"up": st.get("up", False), "error": st.get("error", ""), "peers": peers}


@router.get("/tunnels/{tid}/peers/{pid}/config")
def peer_config(tid: str, pid: str, qr: bool = False, user: dict = Depends(get_current_user)):
    """WireGuard file of a participant (own always; others' only for managers)."""
    t = _tunnel_or_404(tid)
    p = t["peers"].get(pid)
    if not p:
        raise HTTPException(404, "Participant not found")
    if not ((p["kind"] == "user" and p["ref"] == user["id"]) or _may_manage(user, t)):
        raise HTTPException(403, "Only your own configuration")
    if t.get("state") == "expired":
        raise HTTPException(410, "The tunnel has ended")
    conf = wgconf.peer_conf(t, p)
    db.add_audit_entry(user["username"], "vpn.config_downloaded", details=f"{t['name']} / {p['name']}")
    if qr:
        import qrcode
        buf = io.BytesIO()
        qrcode.make(conf).save(buf, format="PNG")
        return Response(buf.getvalue(), media_type="image/png")
    fname = wgconf.conf_filename(t, p)          # <name>_<dd-mm-yy>_<HH-MM>_<run time>.conf
    return PlainTextResponse(conf, headers={"Content-Disposition": f'attachment; filename="{fname}"'})


def _ensure_device_peer(tid: str, pid: str, device_id: str, device_name: str) -> dict:
    """Creates (once) a device sub-peer under a user peer: own
    key, own address. That way every device of a user gets its own IP."""
    created = {"new": False}

    def upd(d):
        t = d["tunnels"].get(tid)
        if not t:
            return
        p = t["peers"].get(pid)
        if not p:
            return
        devs = p.setdefault("devices", {})
        dv = devs.get(device_id)
        if not dv:
            priv, pub = wgconf.keypair()
            dv = {"id": device_id, "name": device_name or "Device", "pub": pub, "priv_enc": store.enc(priv),
                  "ip": wgconf.next_ip(t), "added": int(time.time())}
            devs[device_id] = dv
            created["new"] = True
        elif device_name and dv.get("name") != device_name:
            dv["name"] = device_name
        created["dev"] = dict(dv)
    store.update(upd)
    return created


@router.get("/my")
async def my_tunnels(request: Request, user: dict = Depends(get_current_user)):
    """For the client app: all active tunnels in which I am a participant (with file).
    The app creates missing tunnels, connects them and deletes what is no longer listed here.

    With ?device_id=... EVERY device of the user gets its OWN address
    (own sub-peer). Without device_id it stays with the shared user peer
    (backwards compatibility, e.g. QR code/phone without an app device ID)."""
    device_id = (request.query_params.get("device_id") or "").strip()[:64]
    device_name = (request.query_params.get("device_name") or "").strip()[:64]
    out = []
    now = time.time()
    host_resync = set()
    for t in store.load()["tunnels"].values():
        if t.get("state") != "active":
            continue
        for p in t["peers"].values():
            if not (p["kind"] == "user" and p["ref"] == user["id"]):
                continue
            exp = min([x for x in (t.get("expires"), p.get("expires")) if x] or [0])
            if exp and exp <= now:
                continue
            if device_id:
                res = _ensure_device_peer(t["id"], p["id"], device_id, device_name)
                dv = res.get("dev")
                if not dv:
                    continue
                if res.get("new"):
                    host_resync.add(t["id"])          # the host must know the new pubkey
                out.append({"tunnel": t["id"], "peer": p["id"], "name": t["name"],
                            "iface": wgconf.device_peer_iface(t, p, device_id), "expires": exp,
                            "auto": bool(p.get("auto", True)),
                            "conf": wgconf.device_peer_conf(t, {**p}, dv)})
            else:
                out.append({"tunnel": t["id"], "peer": p["id"], "name": t["name"], "iface": wgconf.peer_iface(t, p),
                            "expires": exp, "auto": bool(p.get("auto", True)), "conf": wgconf.peer_conf(t, p)})
    # Newly created devices: deploy the host configuration again (additional peer).
    for tid in host_resync:
        try:
            tt = store.get(tid)
            if tt:
                await hosting.host_up(tt)
        except Exception:
            pass
    return {"tunnels": out, "server_time": int(now)}


@router.get("/candidates")
def candidates(user: dict = Depends(get_current_user)):
    """Selection for the tunnel dialog: users + agents (with c_vpn) + backend (admins)."""
    if not (is_super_admin(user) or user_has_permission(user, "use_vpn")):
        raise HTTPException(403, "Missing right: use_vpn")
    users = [{"id": u["id"], "name": u.get("display_name") or u["username"]} for u in db.list_users()]
    agents = [{"id": c["id"], "name": c.get("hostname") or c["id"][:8], "node": bool(c.get("is_node")),
               "platform": c.get("platform") or ""}
              for c in db.list_clients() if can_access_client(user, c["id"]) and user_has_permission(user, "c_vpn", c["id"])]
    return {"users": sorted(users, key=lambda x: x["name"].lower()),
            "agents": sorted(agents, key=lambda x: x["name"].lower()), "backend": is_super_admin(user)}


# ------------------------------------------------------------------ endpoint test
def _testers(user: dict, host: str, endpoint: str) -> dict:
    """Who can test: online agents/nodes (with c_vpn), backend (admins, if a node is the host).
    Only meaningful from OUTSIDE the host network (otherwise the router hairpin applies)."""
    import socket
    from app.sockets import state
    ep_ips = set()
    try:
        ep_ips = {ai[4][0] for ai in socket.getaddrinfo(endpoint.rsplit(":", 1)[0].strip("[]"), None, socket.AF_INET)}
    except OSError:
        pass
    host_ip = (db.get_client(host) or {}).get("ip") if host != "backend" else ""
    out = []
    if host != "backend" and is_super_admin(user):
        out.append({"id": "backend", "name": "RMM-Server (Backend)", "same_net": False})
    for c in db.list_clients():
        if c["id"] == host or not state.is_online(c["id"]):
            continue
        if not (can_access_client(user, c["id"]) and user_has_permission(user, "c_vpn", c["id"])):
            continue
        ip = c.get("ip") or ""
        out.append({"id": c["id"], "name": c.get("hostname") or c["id"][:8], "ip": ip,
                    "same_net": bool(ip and (ip in ep_ips or ip == host_ip))})
    return {"testers": sorted(out, key=lambda x: (x["same_net"], x["name"].lower())), "endpoint_ips": sorted(ep_ips)}


@router.get("/tunnels/{tid}/testers")
def testers(tid: str, user: dict = Depends(get_current_user)):
    t = _tunnel_or_404(tid)
    if not _may_manage(user, t):
        raise HTTPException(403, "Only the creator or administrators")
    return _testers(user, t["host"], t["endpoint"])


class TestBody(BaseModel):
    via: str


@router.post("/tunnels/{tid}/test")
async def test_endpoint(tid: str, body: TestBody, user: dict = Depends(get_current_user)):
    t = _tunnel_or_404(tid)
    if not _may_manage(user, t):
        raise HTTPException(403, "Only the creator or administrators")
    if body.via == "backend":
        if not is_super_admin(user) or t["host"] == "backend":
            raise HTTPException(403, "The backend can only test if a node is the host (admins)")
    elif not user_has_permission(user, "c_vpn", body.via):
        raise HTTPException(403, "No right “Issue VPN tunnels” for this tester")
    res = await hosting.endpoint_test(tid, body.via)
    res["endpoint_warnings"] = endpoint_problems(t["endpoint"])
    db.add_audit_entry(user["username"], "vpn.endpoint_test", details=f"{t['name']}: {'ok' if res.get('ok') else res.get('detail', '')[:120]}")
    return res


# ------------------------------------------------------------------ tools / setup script
@router.post("/hosts/{host}/tools")
async def install_tools(host: str, background: bool = False, user: dict = Depends(get_current_user)):
    """As a BACKEND JOB (app/bgjobs.py): reloading/closing aborts nothing,
    progress + result in the task view. ?background=1 -> job immediately."""
    async def _work(job):
        job.update(phase='vpn.tools', detail=f"Install VPN tools ({host})")
        return await _install_tools_impl(host=host, user=user)
    return await bgjobs.run('vpn.tools', host, title=f"Install VPN tools ({host})", user=user, work=_work,
                            background=background, private=True)


async def _install_tools_impl(host: str, user: dict = Depends(get_current_user)):
    """Load missing tools (wireguard-tools, iptables, iproute2, possibly wireguard-go) onto the host."""
    import asyncio
    if host == "backend":
        if not is_super_admin(user):
            raise HTTPException(403, "Administrators only")
        from .module import ensure_tools_now
        logs: list[str] = []
        res = await asyncio.get_running_loop().run_in_executor(None, ensure_tools_now, logs.append)
        return {"ok": all(res.values()), "tools": res, "log": logs, **hosting.wgsys().available()}
    if not user_has_permission(user, "c_vpn", host):
        raise HTTPException(403, "No right “Issue VPN tunnels” on this node")
    from app import node_manager
    try:
        node_manager.require_module(host, "vpn")
        return await node_manager.command(host, "vpn-tools", {}, timeout=1000)
    except node_manager.NodeError as e:
        raise HTTPException(409, str(e))


@router.get("/setup-script")
def setup_script(user: dict = Depends(get_current_user)):
    """Setup script for a VPN host (Linux, Docker host, Proxmox CT) to download."""
    from pathlib import Path
    sh = (Path(__file__).with_name("vpn-host-setup.sh")).read_text(encoding="utf-8")
    return PlainTextResponse(sh, media_type="text/x-shellscript",
                             headers={"Content-Disposition": 'attachment; filename="vpn-host-setup.sh"'})


# ------------------------------------------------------------------ connection test without a tunnel
# (module settings: check host + endpoint + port BEFORE a tunnel is created)
def _check_host_perm(user: dict, host: str) -> None:
    if host == "backend":
        if not is_super_admin(user):
            raise HTTPException(403, "Administrators only")
    elif not user_has_permission(user, "c_vpn", host):
        raise HTTPException(403, "No right “Issue VPN tunnels” on this node")


@router.get("/probe/defaults")
def probe_defaults(host: str, req: Request, port: int = 0, user: dict = Depends(get_current_user)):
    _check_host_perm(user, host)
    port = port or int(_set("base_port", 51820))
    ep = _default_endpoint(req, host, port)
    return {"endpoint": ep, "port": port, "warnings": endpoint_problems(ep) if ep else [],
            **_testers(user, host, ep or "")}


class ProbeBody(BaseModel):
    host: str = "backend"
    endpoint: str = ""
    port: int = 0
    via: str


@router.post("/probe")
async def probe(body: ProbeBody, req: Request, background: bool = False, user: dict = Depends(get_current_user)):
    """As a BACKEND JOB (app/bgjobs.py): reloading/closing aborts nothing,
    progress + result in the task view. ?background=1 -> job immediately."""
    async def _work(job):
        job.update(phase='vpn.probe', detail="VPN-Verbindungstest")
        return await _probe_impl(body=body, req=req, user=user)
    return await bgjobs.run('vpn.probe', None, title="VPN-Verbindungstest", user=user, work=_work,
                            background=background, private=True)


async def _probe_impl(body: ProbeBody, req: Request, user: dict = Depends(get_current_user)):
    """Real handshake test for host + endpoint + UDP port. If a tunnel of this host already runs on the
    port, it is used; otherwise a test tunnel is created and removed afterwards."""
    _check_host_perm(user, body.host)
    if body.via == "backend":
        if not is_super_admin(user) or body.host == "backend":
            raise HTTPException(403, "The backend can only test if a node is the host (admins)")
    elif not user_has_permission(user, "c_vpn", body.via):
        raise HTTPException(403, "No right “Issue VPN tunnels” for this tester")
    port = body.port or int(_set("base_port", 51820))
    ep = body.endpoint.strip() or _default_endpoint(req, body.host, port)
    if not ep:
        raise HTTPException(400, "Specify the endpoint")
    if ":" not in ep.rsplit("]", 1)[-1]:
        ep = f"{ep}:{port}"
    warnings = endpoint_problems(ep)
    d = store.load()
    running = next((t for t in d["tunnels"].values() if t["host"] == body.host and t["port"] == port
                    and t.get("state") == "active"), None)
    if running:
        res = await hosting.endpoint_test(running["id"], body.via, ep)
        res["used_tunnel"] = running["name"]
        return {**res, "endpoint": ep, "endpoint_warnings": warnings}
    if body.host != "backend":
        from app import node_manager
        try:
            node_manager.require_module(body.host, "vpn")
        except node_manager.NodeError as e:
            raise HTTPException(409, str(e))
    used = _used_subnets(d)
    priv, pub = wgconf.keypair()
    t = {"id": store.new_id(), "name": "Verbindungstest", "host": body.host, "port": port, "endpoint": ep,
         "mode": "virtual", "ip_mode": "nat", "subnet": _pick_subnet(d, used),
         "lan": {}, "dns": "", "routes": [], "keepalive": 25, "host_pub": pub, "host_priv_enc": store.enc(priv),
         "created": int(time.time()), "created_by": user["username"], "expires": int(time.time()) + 300,
         "state": "pending", "error": "", "auto": False, "peers": {}, "temp": True}
    t["host_ip"] = wgconf.host_ip(t)
    store.update(lambda dd: dd["tunnels"].__setitem__(t["id"], t))
    try:
        ap = await hosting.apply(t["id"])
        if not ap.get("ok"):
            return {"ok": False, "step": "host", "endpoint": ep, "endpoint_warnings": warnings,
                    "detail": f"The test tunnel could not be started on the host: {ap.get('error')}"}
        x = store.get(t["id"]) or {}
        res = await hosting.endpoint_test(t["id"], body.via, ep)
        return {**res, "endpoint": ep, "endpoint_warnings": warnings, "host_warnings": x.get("warnings") or []}
    finally:
        await hosting.host_down(t)
        store.update(lambda dd: dd["tunnels"].pop(t["id"], None))
        db.add_audit_entry(user["username"], "vpn.probe", details=f"{ep} via {body.via}")


@router.post("/tunnels/{tid}/peers/{pid}/ping")
async def ping_peer(tid: str, pid: str, user: dict = Depends(get_current_user)):
    """Diagnosis: ping FROM THE HOST to the participant. If it answers the host but not you -> forwarding
    on the host; if it does not answer the host either -> firewall/WireGuard at the participant."""
    t = _tunnel_or_404(tid)
    if not (_may_manage(user, t) or _is_member(user, t)):
        raise HTTPException(403, "No permission")
    p = t["peers"].get(pid)
    if not p:
        raise HTTPException(404, "Participant not found")
    try:
        res = await hosting.host_ping(t, p["ip"])
    except Exception as e:  # noqa: BLE001
        raise HTTPException(409, f"Ping from the host not possible: {e}")
    fwd = ""
    try:
        if t["host"] == "backend":
            from pathlib import Path
            fwd = Path("/proc/sys/net/ipv4/ip_forward").read_text().strip()
    except OSError:
        pass
    if res.get("missing"):
        hint = res.get("output", "")
    elif res.get("ok"):
        hint = ("The host reaches the participant. If you still cannot reach it, the cause is the forwarding "
                "on the host" + (" (IP forwarding is OFF!)" if fwd == "0" else "") + " or your own connection.")
    else:
        hint = ("The host does not reach the participant either: is it connected (handshake)? Does its firewall block "
                "ping? Windows agents open their firewall for the VPN network from the current agent version on.")
    return {**res, "ip": p["ip"], "hint": hint, "ip_forward": fwd}


# ------------------------------------------------------------------ Schnellzugriff per VPN
# (client app: RDP/SSH/VNC to an agent that is not publicly reachable)
class QuickBody(BaseModel):
    client_id: str
    hours: float = 8


@router.post("/quick")
async def quick_access(body: QuickBody, req: Request, user: dict = Depends(get_current_user)):
    """Find or create your own 'remote access' tunnel (user + agent) or add the agent to it.
    Host: setting quick_host (empty = backend, otherwise the first node with an active VPN module)."""
    if not (is_super_admin(user) or user_has_permission(user, "use_vpn")):
        raise HTTPException(403, "Missing right: use_vpn")
    if not user_has_permission(user, "c_vpn", body.client_id):
        raise HTTPException(403, "No right “Issue VPN tunnels” for this device")
    hosts = [h for h in (await hosts_route(user))["hosts"] if h["available"]]
    want = str(_set("quick_host", "")).strip()
    host = next((h["id"] for h in hosts if h["id"] == want), None) or (hosts[0]["id"] if hosts else None)
    if not host:
        raise HTTPException(409, "No VPN host available (backend tools missing or no node module “vpn” active)")
    if host == body.client_id:
        raise HTTPException(409, "The device is the VPN host itself")
    t = next((x for x in store.load()["tunnels"].values() if x.get("quick") and x.get("created_by") == user["username"]
              and x["host"] == host and x.get("state") == "active"), None)
    if t is None:
        res = await create_tunnel(TunnelBody(name=f"Remote access {user['username']}", host=host, hours=body.hours,
                                             members=MembersBody(users=[user["id"]], agents=[body.client_id])), req, user)
        tid = res["tunnel"]["id"]
        store.update(lambda d: d["tunnels"][tid].__setitem__("quick", True))
    else:
        tid = t["id"]
        if not any(p["kind"] == "agent" and p["ref"] == body.client_id for p in t["peers"].values()):
            await add_peers(tid, MembersBody(agents=[body.client_id]), user)
        if t.get("expires") and t["expires"] - time.time() < 3600:          # almost expired -> extend
            await edit_tunnel(tid, EditBody(hours=body.hours), user)
    t = store.get(tid)
    agent = next(p for p in t["peers"].values() if p["kind"] == "agent" and p["ref"] == body.client_id)
    return {"tunnel": tid, "agent_ip": agent["ip"], "name": t["name"], "host_name": _view(user, t, True)["host_name"]}


# ==================================================================
# Backend <-> agent: network access for the server browser (agentlinks.py)
# ------------------------------------------------------------------
#   GET    /api/vpn/agent-links                 list (usable for this user)
#   GET    /api/vpn/agent-links/candidates      agents + suggested networks
#   POST   /api/vpn/agent-links                 create
#   PUT    /api/vpn/agent-links/{lid}           change (name, networks, domains, mode, run time, shared)
#   DELETE /api/vpn/agent-links/{lid}           remove
#   POST   /api/vpn/agent-links/{lid}/test      check target host:port via the agent
# No kernel WireGuard: connections run over the agent connection.
# ==================================================================
from . import agentlinks as _al


def _al_view(user: dict, l: dict) -> dict:
    from app.sockets import state as _st
    return {**l, "client_name": _cname(l["client_id"]),
            "online": l["client_id"] in _st.client_id_to_sid,
            "may_manage": _al.may_manage(user, l)}


def _al_or_404(lid: str) -> dict:
    l = _al.get(lid)
    if not l:
        raise HTTPException(404, "Agent link not found")
    return l


class AgentLinkBody(BaseModel):
    name: str = ""
    client_id: str = ""
    networks: list[str] | None = None
    domains: list[str] | None = None
    mode: str = "split"
    hours: float | None = None        # None: create = 24 h, edit = unchanged; 0 = unlimited
    shared: bool = False


@router.get("/agent-links")
def agent_links(user: dict = Depends(get_current_user)):
    links = [_al_view(user, l) for l in _al.for_user(user)]
    may_create = is_super_admin(user) or user_has_permission(user, "use_vpn")
    return {"links": sorted(links, key=lambda x: x["name"].lower()), "may_create": may_create,
            "default_domains": _al.DEFAULT_DOMAINS, "max_hours": float(_set("max_hours", 168)),
            "unlimited": user_has_permission(user, "vpn_unlimited")}


@router.get("/agent-links/candidates")
def agent_link_candidates(user: dict = Depends(get_current_user)):
    if not (is_super_admin(user) or user_has_permission(user, "use_vpn")):
        raise HTTPException(403, "Missing permission: use_vpn")
    from app.sockets import state as _st
    out = []
    for c in db.list_clients():
        if not (can_access_client(user, c["id"]) and user_has_permission(user, "c_vpn", c["id"])):
            continue
        out.append({"id": c["id"], "name": c.get("hostname") or c["id"][:8],
                    "online": c["id"] in _st.client_id_to_sid, "platform": c.get("platform") or "",
                    "networks": _al.suggest_networks(c["id"])})
    return {"agents": sorted(out, key=lambda x: (not x["online"], x["name"].lower()))}


@router.post("/agent-links")
def create_agent_link(body: AgentLinkBody, user: dict = Depends(get_current_user)):
    if not (is_super_admin(user) or user_has_permission(user, "use_vpn")):
        raise HTTPException(403, "Missing permission: use_vpn")
    cid = body.client_id
    if not db.get_client(cid):
        raise HTTPException(404, "Client not found")
    if not (can_access_client(user, cid) and user_has_permission(user, "c_vpn", cid)):
        raise HTTPException(403, f"No VPN permission for {_cname(cid)}")
    expires = _check_hours(user, 24.0 if body.hours is None else float(body.hours), [cid])
    nets = body.networks if body.networks is not None else _al.suggest_networks(cid)
    doms = body.domains if body.domains is not None else _al.DEFAULT_DOMAINS
    try:
        rec = _al.create(body.name or f"Network of {_cname(cid)}", cid, nets, doms, body.mode,
                         expires, user["username"], body.shared)
    except ValueError as e:
        raise HTTPException(400, str(e))
    return _al_view(user, rec)


@router.put("/agent-links/{lid}")
def edit_agent_link(lid: str, body: AgentLinkBody, user: dict = Depends(get_current_user)):
    l = _al_or_404(lid)
    if not _al.may_manage(user, l):
        raise HTTPException(403, "Only the creator or an admin can change this link")
    fields = {"name": body.name or None, "networks": body.networks, "domains": body.domains,
              "mode": body.mode, "shared": body.shared}
    if body.hours is not None:
        fields["expires"] = _check_hours(user, float(body.hours or 0), [l["client_id"]])
    try:
        rec = _al.update(lid, **fields)
    except ValueError as e:
        raise HTTPException(400, str(e))
    return _al_view(user, rec)


@router.delete("/agent-links/{lid}")
def delete_agent_link(lid: str, user: dict = Depends(get_current_user)):
    l = _al_or_404(lid)
    if not _al.may_manage(user, l):
        raise HTTPException(403, "Only the creator or an admin can delete this link")
    _al.delete(lid)
    return {"ok": True}


class AgentLinkTest(BaseModel):
    host: str
    port: int = 80


@router.post("/agent-links/{lid}/test")
async def test_agent_link(lid: str, body: AgentLinkTest, user: dict = Depends(get_current_user)):
    l = _al_or_404(lid)
    if not _al.may_use(user, l):
        raise HTTPException(403, "No permission for this link")
    from app import agent_streams
    t0 = time.time()
    try:
        s = await agent_streams.open_stream(l["client_id"], body.host.strip(), int(body.port), tag=lid, timeout=10)
        await s.close()
        return {"ok": True, "ms": int((time.time() - t0) * 1000),
                "route": "agent" if _al.via_agent(l, body.host) else "direct"}
    except Exception as e:
        return {"ok": False, "error": str(e), "ms": int((time.time() - t0) * 1000)}
