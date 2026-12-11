# hosting.py (module "vpn") - bring the configuration to host and participants
# ----------------------------------------------------------------------
# Host:          "backend" -> WireGuard directly on the RMM server (wgsys.py locally)
#                node ID   -> node module "vpn" (commands vpn-up/-down/-status)
# Participants:  agent     -> agent event "wg-join"/"wg-leave" (answer "wg-result")
#                backend   -> locally (if the host is a node)
#                user      -> downloads their file themselves or the client app sets it up
# Everything is created here in one place; host/agent only apply it and report back.
from __future__ import annotations

import asyncio
import importlib.util
import time

from app import db
from app.paths import MODULES_DIR

from . import store, wgconf

_wg = None
peer_state: dict[str, dict] = {}        # "<tid>:<pid>" -> {ok, error, ts}  (feedback of the agents)


def wgsys():
    """Shared WireGuard system functions (node part of this module: wgsys.py) for the backend."""
    global _wg
    if _wg is None:
        # The node part lies IN the module (modules/vpn/node/). Previously the
        # path pointed to modules/node/vpn/ - that folder no longer exists, so
        # the VPN app crashed on opening and the module was switched off.
        from pathlib import Path as _P
        cands = [_P(__file__).resolve().parent.parent / "node" / "wgsys.py",
                 MODULES_DIR / "vpn" / "node" / "wgsys.py",
                 MODULES_DIR / "node" / "vpn" / "wgsys.py"]
        path = next((c for c in cands if c.is_file()), None)
        if path is None:
            raise FileNotFoundError("wgsys.py (node part of the VPN module) not found: "
                                    + ", ".join(str(c) for c in cands))
        spec = importlib.util.spec_from_file_location("rmm_backend_wgsys", path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        _wg = mod
    return _wg


def _node_call(node_id: str, op: str, data: dict, timeout: float = 120):
    from app import node_manager
    node_manager.require_module(node_id, "vpn")
    return node_manager.command(node_id, op, data, timeout=timeout)


async def host_up(t: dict) -> dict:
    conf = wgconf.host_conf(t)
    name = wgconf.iface(t)
    if t["host"] == "backend":
        return await asyncio.get_running_loop().run_in_executor(None, wgsys().up, name, conf)
    return await _node_call(t["host"], "vpn-up", {"name": name, "conf": conf})


async def host_down(t: dict) -> None:
    name = wgconf.iface(t)
    try:
        if t["host"] == "backend":
            await asyncio.get_running_loop().run_in_executor(None, wgsys().down, name)
        else:
            await _node_call(t["host"], "vpn-down", {"name": name}, timeout=60)
    except Exception as e:  # noqa: BLE001 - host gone/offline: list the tunnel as ended anyway
        print(f"[vpn] host teardown {name}: {e}")


async def host_status(t: dict) -> dict:
    name = wgconf.iface(t)
    try:
        if t["host"] == "backend":
            return await asyncio.get_running_loop().run_in_executor(None, wgsys().status, name)
        return await _node_call(t["host"], "vpn-status", {"name": name}, timeout=20)
    except Exception as e:  # noqa: BLE001
        return {"up": False, "peers": {}, "error": str(e)}


async def peer_join(t: dict, p: dict) -> None:
    """Bring agent/backend into the tunnel (users do that themselves/via the client app)."""
    key = f"{t['id']}:{p['id']}"
    conf = wgconf.peer_conf(t, p)
    name = wgconf.peer_iface(t, p)
    if p["kind"] == "agent":
        from app.sockets import send_to_agent
        if p.get("iface_v") != 2:                          # clean up the old, per-tunnel name once
            await send_to_agent(p["ref"], "wg-leave", {"tunnel": t["id"], "name": wgconf.legacy_peer_iface(t)})

            def _mark(d, tid=t["id"], pid=p["id"]):
                x = d["tunnels"].get(tid, {}).get("peers", {}).get(pid)
                if x is not None:
                    x["iface_v"] = 2
            store.update(_mark)
        # allow_from: network(s) of the tunnel - the agent opens its firewall for them (Windows blocks
        # e.g. ping and shares on new network adapters), so other participants reach it.
        ok = await send_to_agent(p["ref"], "wg-join", {"tunnel": t["id"], "peer": p["id"], "name": name, "conf": conf,
                                                       "allow_from": wgconf.peer_allowed(t)})
        peer_state[key] = {"ok": None if ok else False, "error": "" if ok else "Agent offline – done at the next connect",
                           "ts": int(time.time())}
    elif p["kind"] == "backend":
        try:
            await asyncio.get_running_loop().run_in_executor(None, wgsys().up, name, conf)
            peer_state[key] = {"ok": True, "error": "", "ts": int(time.time())}
        except Exception as e:  # noqa: BLE001
            peer_state[key] = {"ok": False, "error": str(e), "ts": int(time.time())}


async def peer_leave(t: dict, p: dict) -> None:
    name = wgconf.peer_iface(t, p)
    peer_state.pop(f"{t['id']}:{p['id']}", None)
    if p["kind"] == "agent":
        from app.sockets import send_to_agent
        await send_to_agent(p["ref"], "wg-leave", {"tunnel": t["id"], "name": name})
    elif p["kind"] == "backend":
        try:
            await asyncio.get_running_loop().run_in_executor(None, wgsys().down, name)
        except Exception:  # noqa: BLE001
            pass


async def apply(tid: str, joined: list[dict] | None = None, left: list[dict] | None = None) -> dict:
    """Apply the host configuration again, bring in new participants, throw out removed ones."""
    t = store.get(tid)
    if not t:
        raise KeyError(tid)
    for p in left or []:
        await peer_leave(t, p)
    warn = []
    try:
        res = await host_up(t)
        warn = list((res or {}).get("warnings") or []) if isinstance(res, dict) else []
        err = ""
    except Exception as e:  # noqa: BLE001
        err = str(e)

    def upd(d):
        x = d["tunnels"].get(tid)
        if x:
            x["state"], x["error"] = ("error", err) if err else ("active", "")
            x["warnings"] = [] if err else warn
    store.update(upd)
    if err:
        return {"ok": False, "error": err}
    for p in joined or []:
        await peer_join(t, p)
    return {"ok": True, "warnings": warn}


async def end_tunnel(tid: str, reason: str = "expired") -> None:
    t = store.get(tid)
    if not t:
        return
    for p in list(t["peers"].values()):
        await peer_leave(t, p)
    await host_down(t)

    def upd(d):
        x = d["tunnels"].get(tid)
        if x:
            x["state"], x["error"], x["ended"] = "expired", reason, int(time.time())
    store.update(upd)
    db.add_audit_entry("system", "vpn.tunnel_ended", details=f"{t['name']} ({reason})")


async def rejoin_agent(client_id: str) -> None:
    """Agent is online (again) -> bring it into all active tunnels it takes part in."""
    for t in store.load()["tunnels"].values():
        if t.get("state") != "active":
            continue
        for p in t["peers"].values():
            if p["kind"] == "agent" and p["ref"] == client_id:
                await peer_join(t, p)


async def expiry_loop():
    """End expired tunnels, remove expired participants. Every 30 s."""
    while True:
        await asyncio.sleep(30)
        now = time.time()
        d = store.load()
        for tid, t in list(d["tunnels"].items()):
            if t.get("state") == "expired":
                if now - t.get("ended", now) > 7 * 86400:          # clean away ended tunnels after 7 days
                    store.update(lambda dd: dd["tunnels"].pop(tid, None))
                continue
            if t.get("expires") and now >= t["expires"]:
                await end_tunnel(tid)
                continue
            gone = [p for p in t["peers"].values() if p.get("expires") and now >= p["expires"]]
            if gone:
                def upd(dd, ids={p["id"] for p in gone}):
                    x = dd["tunnels"].get(tid)
                    for pid in ids:
                        x["peers"].pop(pid, None)
                store.update(upd)
                await apply(tid, left=gone)


# ---------------------------------------------------------------------------
# Endpoint test: real WireGuard handshake from a tester (agent/node or backend)
# ---------------------------------------------------------------------------
def _clean(out: str) -> str:
    """Shorten the wg-quick output to the actual error message (without the "[#] command" lines)."""
    lines = [ln.strip() for ln in (out or "").replace("[#]", "\n[#]").splitlines()]
    msg = [ln for ln in lines if ln and not ln.startswith("[#]") and not ln.startswith(("│", "┌", "└"))]
    return " · ".join(msg[-3:]) or (out or "").strip()[-200:]


async def endpoint_test(tid: str, via: str, endpoint: str | None = None) -> dict:
    """Creates a short-lived test participant, lets the tester (agent/backend) connect
    with it and checks on the host whether a handshake arrives. Afterwards everything is
    removed again. Only this way can you reliably check whether endpoint IP AND UDP port are
    reachable from there (WireGuard does not answer foreign packets)."""
    t = store.get(tid)
    if not t or t.get("state") != "active":
        return {"ok": False, "step": "host", "detail": "The tunnel is not running on the host (state not “active”)."}
    endpoint = endpoint or t["endpoint"]
    now = int(time.time())
    priv, pub = wgconf.keypair()
    pid = "test" + store.new_id()
    p = {"id": pid, "kind": "test", "ref": via, "name": "Endpoint test", "pub": pub, "priv_enc": store.enc(priv),
         "ip": wgconf.next_ip(t), "added": now, "added_by": "test", "expires": now + 180, "auto": False}
    store.update(lambda d: d["tunnels"][tid]["peers"].__setitem__(pid, p))
    name = f"rmt{tid}"[:15]
    steps = []
    t = store.get(tid)
    try:
        try:
            await host_up(t)
        except Exception as e:  # noqa: BLE001
            return {"ok": False, "step": "host", "detail": f"The host could not take over the test participant: {e}"}
        st = await host_status(t)
        if not st.get("up"):
            return {"ok": False, "step": "host", "detail": f"The WireGuard interface on the host is not running. {st.get('error', '')}"}
        steps.append(f"Host listens on UDP {t['port']}")
        # Table = off: wg-quick creates NO routes. The handshake needs none (the keepalive
        # triggers it) - and so there is no conflict "RTNETLINK answers: File exists" if the tester
        # already has a route into the VPN network (other tunnel, leftovers of an earlier test, same machine).
        conf = "\n".join(["[Interface]", f"PrivateKey = {priv}", f"Address = {p['ip']}/32", "Table = off", "",
                          "[Peer]", f"PublicKey = {t['host_pub']}", f"Endpoint = {endpoint}",
                          f"AllowedIPs = {t['host_ip']}/32", "PersistentKeepalive = 3"]) + "\n"
        key = f"{tid}:{pid}"
        if via == "backend":
            try:
                await asyncio.get_running_loop().run_in_executor(None, wgsys().up, name, conf)
            except Exception as e:  # noqa: BLE001
                return {"ok": False, "step": "tester", "detail": f"The backend could not start the test tunnel: {_clean(str(e))}"}
        else:
            from app.sockets import send_to_agent
            if not await send_to_agent(via, "wg-join", {"tunnel": tid, "peer": pid, "name": name, "conf": conf}):
                return {"ok": False, "step": "tester", "detail": "The tester agent is offline."}
        steps.append(f"Tester connects to {endpoint}")
        t0 = time.time()
        while time.time() - t0 < 25:
            await asyncio.sleep(2)
            ps = peer_state.get(key) or {}
            if ps.get("ok") is False:
                return {"ok": False, "step": "tester", "steps": steps,
                        "detail": f"The tester could not start WireGuard: {_clean(ps.get('error', ''))}"}
            st = await host_status(store.get(tid) or t)
            hs = (st.get("peers", {}).get(pub) or {}).get("handshake") or 0
            if hs:
                steps.append(f"Handshake after {int(time.time() - t0)} s")
                return {"ok": True, "steps": steps, "seconds": int(time.time() - t0),
                        "detail": f"Endpoint {endpoint} is reachable from the tester via UDP – WireGuard handshake successful."}
        if via != "backend" and peer_state.get(key, {}).get("ok") is None:
            return {"ok": False, "step": "tester", "steps": steps,
                    "detail": "The tester did not answer – update the agent (it does not know the VPN join yet)."}
        return {"ok": False, "step": "endpoint", "steps": steps,
                "detail": f"No handshake within 25 s: nothing arrives at the host via {endpoint}. Check the endpoint IP and "
                          f"forward UDP port {endpoint.rsplit(':', 1)[-1]} to the host in the router/firewall "
                          f"(Docker: port mapping /udp, recreate the container)."}
    finally:
        try:
            if via == "backend":
                await asyncio.get_running_loop().run_in_executor(None, wgsys().down, name)
            else:
                from app.sockets import send_to_agent
                await send_to_agent(via, "wg-leave", {"tunnel": tid, "name": name})
        except Exception:  # noqa: BLE001
            pass
        peer_state.pop(f"{tid}:{pid}", None)
        store.update(lambda d: d["tunnels"].get(tid, {}).get("peers", {}).pop(pid, None))
        x = store.get(tid)
        if x and x.get("state") == "active":
            try:
                await host_up(x)
            except Exception:  # noqa: BLE001
                pass


async def host_ping(t: dict, ip: str) -> dict:
    """Ping from the VPN host to a participant."""
    if t["host"] == "backend":
        return await asyncio.get_running_loop().run_in_executor(None, wgsys().ping, ip)
    return await _node_call(t["host"], "vpn-ping", {"ip": ip}, timeout=30)
