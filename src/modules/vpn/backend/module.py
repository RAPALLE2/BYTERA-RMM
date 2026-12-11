# module.py (module "vpn") - WireGuard tunnels for users, agents, nodes and the backend
# Background: expiry of tunnels/participants; agent online again -> bring it into its tunnels.
from app.sockets import sio

from . import hosting


NEEDED = {"wg-quick": "wireguard-tools", "wg": "wireguard-tools", "iptables": "iptables", "ip": "iproute2",
          "ping": "iputils-ping"}


def _ensure_tools(ctx):
    """Load the WireGuard tools for the BACKEND when enabling (Linux as root with apt).
    Checks EVERY tool on its own - previously only wg-quick was checked, so iptables was
    missing in the Docker image ("iptables missing – forwarding/NAT rules could not be set")."""
    import os
    import shutil
    import subprocess
    missing = sorted({pkg for exe, pkg in NEEDED.items() if not shutil.which(exe)})
    if not missing:
        return
    if not shutil.which("apt-get") or not (hasattr(os, "geteuid") and os.geteuid() == 0):
        ctx.log(f"missing tools: {', '.join(missing)} – please install them on the host")
        return
    if not os.path.exists("/sys/module/wireguard"):
        missing.append("wireguard-go")                 # no kernel WireGuard -> userspace implementation
    ctx.log(f"loading missing tools: {', '.join(missing)} …")
    try:
        env = {**os.environ, "DEBIAN_FRONTEND": "noninteractive"}
        subprocess.run(["apt-get", "update", "-q"], capture_output=True, timeout=600, env=env)
        r = subprocess.run(["apt-get", "install", "-y", "-q", "--no-install-recommends", *missing],
                           capture_output=True, text=True, timeout=900, env=env)
        ctx.log("tools ready" if r.returncode == 0 else f"tools: {r.stderr[-300:]}")
    except Exception as e:  # noqa: BLE001
        ctx.log(f"tools not installable: {e}")


def ensure_tools_now(log=print) -> dict:
    """For the button "Install tools" (synchronous, call in the executor)."""
    class _C:
        def log(self, m):
            log(m)
    _ensure_tools(_C())
    import shutil
    return {exe: bool(shutil.which(exe)) for exe in NEEDED}


def on_startup(ctx):
    import threading
    threading.Thread(target=_ensure_tools, args=(ctx,), daemon=True, name="vpn-tools").start()
    ctx.spawn("vpn-expiry", hosting.expiry_loop)
    ctx.log("VPN ready")


async def on_client(ctx, data: dict):
    cid = (data or {}).get("client_id")
    if cid:
        await hosting.rejoin_agent(cid)


@sio.on("wg-result", namespace="/agent")
async def _wg_result(sid, payload):
    """Answer of an agent to wg-join/wg-leave."""
    try:
        import time
        key = f"{payload.get('tunnel')}:{payload.get('peer')}"
        if payload.get("peer"):
            hosting.peer_state[key] = {"ok": bool(payload.get("ok")), "error": str(payload.get("error") or "")[:400],
                                       "ts": int(time.time())}
    except Exception:  # noqa: BLE001
        pass
