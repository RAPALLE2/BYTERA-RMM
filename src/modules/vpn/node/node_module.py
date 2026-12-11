# node_module.py (node part of module "vpn")
# -----------------------------------------
# This node can
#   * be a VPN HOST: WireGuard interface with all participants (users, agents,
#     other nodes, backend) - virtual network or access into the node's real network
#     (own IP per participant via proxy ARP or all behind the node's IP via NAT),
#   * or itself be a PARTICIPANT of a tunnel another host offers.
# The backend creates the configuration completely (keys, addresses, rules) and
# sends it bundled; the node only applies it and reports the state back.
#   "vpn-up"      {name, conf}   create/update a tunnel (host or participant)
#   "vpn-down"    {name}         tear down a tunnel
#   "vpn-status"  {name}         handshakes/traffic per participant
#   "vpn-check"   {}             WireGuard present? + existing RMM tunnels
import importlib.util
from pathlib import Path

_spec = importlib.util.spec_from_file_location("rmm_node_wgsys", Path(__file__).with_name("wgsys.py"))
wg = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(wg)


def vpn_up(ctx, data):
    res = wg.up(str(data.get("name") or ""), str(data.get("conf") or ""))
    ctx.log(f"Tunnel {data.get('name')}: {res.get('changed')}")
    return res


def vpn_down(ctx, data):
    return wg.down(str(data.get("name") or ""))


def vpn_status(ctx, data):
    return wg.status(str(data.get("name") or ""))


def vpn_check(ctx, data):
    return {**wg.available(), "tunnels": wg.list_rmm()}


def vpn_ping(ctx, data):
    return wg.ping(str(data.get("ip") or ""))


OPS = {"vpn-ping": vpn_ping, "vpn-up": vpn_up, "vpn-down": vpn_down, "vpn-status": vpn_status, "vpn-check": vpn_check,
       "vpn-tools": vpn_tools}


def _install(ctx):
    """Load missing tools ONE BY ONE (wireguard-tools, iptables, iproute2; without kernel WG wireguard-go)."""
    import os
    import shutil
    import subprocess
    need = {"wg-quick": "wireguard-tools", "wg": "wireguard-tools", "iptables": "iptables", "ip": "iproute2",
            "ping": "iputils-ping"}
    missing = sorted({pkg for exe, pkg in need.items() if not shutil.which(exe)})
    if not missing or not shutil.which("apt-get") or not (hasattr(os, "geteuid") and os.geteuid() == 0):
        return {"missing": missing}
    if not os.path.exists("/sys/module/wireguard"):
        missing.append("wireguard-go")
    ctx.log(f"loading missing tools: {', '.join(missing)} …")
    env = {**os.environ, "DEBIAN_FRONTEND": "noninteractive"}
    subprocess.run(["apt-get", "update", "-q"], capture_output=True, timeout=600, env=env)
    r = subprocess.run(["apt-get", "install", "-y", "-q", "--no-install-recommends", *missing],
                       capture_output=True, text=True, timeout=900, env=env)
    return {"installed": missing, "ok": r.returncode == 0, "error": r.stderr[-300:] if r.returncode else ""}


def vpn_tools(ctx, data):
    res = _install(ctx)
    return {**res, **wg.available()}


def start(ctx):
    try:
        _install(ctx)                      # load when enabling (Linux, root, apt)
    except Exception as e:
        ctx.log(f"WireGuard tools: {e}")
    av = wg.available()
    ctx.log("WireGuard ready" if av["ok"] else f"WireGuard missing: {av['hint']}")
    return av


def stop(ctx):
    # Tunnels stay (participants should not be thrown out just because the module restarts);
    # teardown happens via the backend (tunnels expire/are deleted).
    return {"stopped": True}
