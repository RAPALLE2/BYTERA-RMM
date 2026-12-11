# netsel.py (module "browser") - which networks can the browser use?
# ------------------------------------------------------------------------
#   "direct"        connections go directly from the RMM server. If the backend is
#                   a participant or host of a WireGuard tunnel (module "vpn"),
#                   its networks are reachable that way too.
#                   "localhost" = the RMM server itself: only for super admins.
#   "agent:<id>"    agent access from the VPN module ("backend <-> agent"): internal
#                   targets run via the agent in its network (split tunnel)
#                   or - mode "all" - all traffic. "localhost" = the agent's machine.
#   "client:<id>"   ALL traffic through the agent of this client (its network, its
#                   localhost) - no agent access has to be set up first. Needs access
#                   to the client and the client right c_vpn (admins: always).
from __future__ import annotations

import ipaddress

from app import db, modules

COLORS = ["#3b82f6", "#10b981", "#f59e0b", "#ef4444", "#8b5cf6", "#ec4899", "#14b8a6", "#f97316"]


def _links():
    return modules.use("vpn", "agentlinks")


def _is_loopback(host: str) -> bool:
    h = (host or "").strip().lower().rstrip(".").strip("[]")
    if h == "localhost" or h.endswith(".localhost"):
        return True
    try:
        return ipaddress.ip_address(h).is_loopback
    except ValueError:
        return False


def _client_allowed(user: dict, client_id: str) -> bool:
    from app.auth import can_access_client, is_super_admin, user_has_permission
    if is_super_admin(user):
        return True
    return can_access_client(user, client_id) and user_has_permission(user, "c_vpn", client_id)


def _client_networks(user: dict) -> list[dict]:
    from app.sockets import state
    out = []
    for c in db.list_clients():
        cid = c["id"]
        if not _client_allowed(user, cid):
            continue
        name = c.get("hostname") or cid[:8]
        out.append({"id": f"client:{cid}", "name": name, "kind": "client", "client": name,
                    "online": cid in state.client_id_to_sid, "mode": "all", "networks": [],
                    "color": "#64748b",
                    "detail": f"Everything via {name}: its network and its localhost"})
    out.sort(key=lambda n: (not n["online"], n["name"].lower()))
    return out


def list_for(user: dict) -> list[dict]:
    from app.auth import is_super_admin
    out = [{"id": "direct", "name": "Server (direct)", "kind": "direct", "color": "",
            "detail": "Pages are loaded from the RMM server"
                      + (" (localhost = the RMM server)" if is_super_admin(user) else "")}]
    al = _links()
    if al:
        from app.sockets import state
        for i, l in enumerate(sorted(al.for_user(user), key=lambda x: x["name"].lower())):
            c = db.get_client(l["client_id"]) or {}
            nets = ", ".join(l.get("networks") or []) or "–"
            out.append({"id": f"agent:{l['id']}", "name": l["name"], "kind": "agent",
                        "client": c.get("hostname") or l["client_id"][:8],
                        "online": l["client_id"] in state.client_id_to_sid,
                        "mode": l.get("mode"), "networks": l.get("networks") or [],
                        "color": COLORS[i % len(COLORS)],
                        "detail": (f"All traffic via {c.get('hostname') or 'agent'}" if l.get("mode") == "all"
                                   else f"Internal via {c.get('hostname') or 'agent'}: {nets}")})
    out.extend(_client_networks(user))
    return out


def make_router(user: dict, network: str):
    """Router function for socks.SocksServer. Checks the permission anew on EVERY
    connection (access deleted/expired -> blocked at once)."""
    if not network or network == "direct":
        from app.auth import is_super_admin
        admin = is_super_admin(user)

        async def direct(host, port):
            # localhost of the RMM server: super admins only (they control the server anyway)
            if _is_loopback(host):
                return ("direct-local", None) if admin else ("block", "localhost of the RMM server (admins only)")
            return "direct", None
        return direct
    if network.startswith("client:"):
        cid = network.split(":", 1)[1]

        async def via_client(host, port):
            if not _client_allowed(user, cid):
                return "block", "no access to this client (right c_vpn)"
            return "agent", cid
        return via_client
    lid = network.split(":", 1)[1] if ":" in network else network

    async def via(host, port):
        al = _links()
        if not al:
            return "block", "VPN module is disabled"
        link = al.get(lid)
        if not link or not al.may_use(user, link):
            return "block", "agent link expired or no permission"
        if _is_loopback(host) or al.via_agent(link, host):      # localhost = the agent's machine
            return "agent", link["client_id"]
        return "direct", None
    return via


def valid(user: dict, network: str) -> bool:
    if network and network.startswith("client:"):
        return _client_allowed(user, network.split(":", 1)[1]) and db.get_client(network.split(":", 1)[1]) is not None
    return any(n["id"] == network for n in list_for(user))
