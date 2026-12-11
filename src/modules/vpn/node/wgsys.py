# wgsys.py (module "vpn") - operate WireGuard on the system
# ---------------------------------------------------------
# ONE file for all places that really set up WireGuard: node module "vpn"
# (host or participant), the backend itself (host/participant, loads this file by
# path) and - as a template - the agent (rebuilt compactly there, because the agent is a
# single file). Standard library only.
#
# Linux:   wireguard-tools (wg, wg-quick) + root. Configuration /etc/wireguard/<name>.conf.
#          If the interface already runs, changes are taken over with "wg syncconf" without
#          interruption.
# Windows: WireGuard for Windows (wireguard.exe) - tunnel as a service
#          (/installtunnelservice, /uninstalltunnelservice).
from __future__ import annotations

import os
import platform
import re
import shutil
import subprocess
import tempfile
from pathlib import Path

IS_WINDOWS = platform.system() == "Windows"
_NAME_RE = re.compile(r"^[A-Za-z0-9_=+.-]{1,15}$")


def _wg_exe() -> str | None:
    if IS_WINDOWS:
        for p in (os.path.join(os.environ.get("ProgramFiles", r"C:\Program Files"), "WireGuard", "wireguard.exe"),
                  shutil.which("wireguard.exe") or ""):
            if p and os.path.exists(p):
                return p
        return None
    return shutil.which("wg-quick")


def available() -> dict:
    exe = _wg_exe()
    root = IS_WINDOWS or (hasattr(os, "geteuid") and os.geteuid() == 0)
    hint = ""
    if not exe:
        hint = ("Install WireGuard for Windows (https://www.wireguard.com/install/)" if IS_WINDOWS
                else "Install the package “wireguard-tools” (apt install wireguard-tools)")
    elif not root:
        hint = "Root rights needed"
    return {"ok": bool(exe and root), "exe": exe or "", "hint": hint, "os": platform.system()}


def _run(cmd: list[str], timeout: float = 60, input_text: str | None = None) -> tuple[int, str]:
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, input=input_text)
        return p.returncode, (p.stdout or "") + (p.stderr or "")
    except FileNotFoundError as e:
        return 127, str(e)
    except subprocess.TimeoutExpired:
        return 124, "Timeout"


def _check(name: str) -> str:
    if not _NAME_RE.match(name or ""):
        raise ValueError("Invalid tunnel name")
    return name


def _conf_dir() -> Path:
    if IS_WINDOWS:
        d = Path(os.environ.get("ProgramData", r"C:\ProgramData")) / "Bytera" / "wireguard"
    else:
        d = Path("/etc/wireguard")
    d.mkdir(parents=True, exist_ok=True)
    return d


def _iface_exists(name: str) -> bool:
    if IS_WINDOWS:
        code, out = _run(["sc", "query", f"WireGuardTunnel${name}"], timeout=15)
        return code == 0 and "RUNNING" in out
    return Path(f"/sys/class/net/{name}").exists()


def _warnings(conf: str, out: str = "") -> list[str]:
    """What is missing after bringing it up (the tunnel runs anyway)."""
    # only real messages - not the command lines repeated by wg-quick ("[#] ...")
    w = [re.split(r"RMM-VPN (?:warning|Warnung):", ln, 1)[1].strip() for ln in out.splitlines()
         if re.search(r"RMM-VPN (?:warning|Warnung):", ln) and not ln.lstrip().startswith("[#]")]
    w = [x for x in w if "iptables missing" not in x or "MASQUERADE" in x]
    if any("ip_forward" in x for x in w):
        w = [x for x in w if "ip_forward" not in x]          # replaced by the detailed hint below
    if not IS_WINDOWS:
        try:
            if Path("/proc/sys/net/ipv4/ip_forward").read_text().strip() != "1":
                w.append("IP forwarding (net.ipv4.ip_forward) is off – participants only reach the host, "
                         "not each other or the network behind it. Docker: set "
                         "“sysctls: - net.ipv4.ip_forward=1” in docker-compose.yml and recreate the container.")
        except OSError:
            pass
        if "MASQUERADE" in conf and not shutil.which("iptables"):
            w.append("iptables missing – without a NAT rule participants do not reach the network behind the host. "
                     "Run “Install tools” in the VPN app or use the setup script.")
    if any("without a NAT rule" in x for x in w):
        w = [x for x in w if not x.startswith("iptables missing – rule not set")]
    return list(dict.fromkeys(w))


def up(name: str, conf: str) -> dict:
    """Create/update a tunnel and connect it."""
    name = _check(name)
    av = available()
    if not av["ok"]:
        raise RuntimeError(f"WireGuard not available: {av['hint']}")
    path = _conf_dir() / f"{name}.conf"
    running = _iface_exists(name)
    path.write_text(conf, encoding="utf-8")
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass
    if IS_WINDOWS:
        if running:
            _run([av["exe"], "/uninstalltunnelservice", name], timeout=60)
        code, out = _run([av["exe"], "/installtunnelservice", str(path)], timeout=90)
        if code != 0:
            raise RuntimeError(out.strip()[-400:] or f"wireguard.exe ended with {code}")
        return {"ok": True, "changed": "installed"}
    if running:
        # take over without interruption (peers/keys); addresses/rules stay
        code, stripped = _run(["wg-quick", "strip", name], timeout=30)
        if code == 0:
            with tempfile.NamedTemporaryFile("w", delete=False, suffix=".conf") as f:
                f.write(stripped)
                tmp = f.name
            try:
                code, out = _run(["wg", "syncconf", name, tmp], timeout=30)
            finally:
                os.unlink(tmp)
            if code == 0:
                return {"ok": True, "changed": "synced", "warnings": _warnings(conf)}
        _run(["wg-quick", "down", name], timeout=60)
    code, out = _run(["wg-quick", "up", name], timeout=90)
    if code != 0:
        raise RuntimeError(out.strip()[-600:] or f"wg-quick ended with {code}")
    return {"ok": True, "changed": "up", "warnings": _warnings(conf, out)}


def down(name: str) -> dict:
    name = _check(name)
    av = available()
    path = _conf_dir() / f"{name}.conf" if av["exe"] else None
    if IS_WINDOWS:
        if av["exe"]:
            _run([av["exe"], "/uninstalltunnelservice", name], timeout=60)
    else:
        if _iface_exists(name):
            _run(["wg-quick", "down", name], timeout=60)
    try:
        if path and path.exists():
            path.unlink()
    except OSError:
        pass
    return {"ok": True}


def status(name: str) -> dict:
    """Peers with last handshake/traffic -> {up, peers:{pubkey:{endpoint, handshake, rx, tx}}}"""
    name = _check(name)
    exe = shutil.which("wg") or (os.path.join(os.path.dirname(_wg_exe() or ""), "wg.exe") if IS_WINDOWS else None)
    if not exe or not _iface_exists(name):
        return {"up": False, "peers": {}}
    code, out = _run([exe, "show", name, "dump"], timeout=15)
    peers = {}
    if code == 0:
        for i, line in enumerate(out.strip().splitlines()):
            parts = line.split("\t")
            if i == 0 or len(parts) < 8:
                continue
            peers[parts[0]] = {"endpoint": parts[2] if parts[2] != "(none)" else "",
                               "handshake": int(parts[4] or 0), "rx": int(parts[5] or 0), "tx": int(parts[6] or 0)}
    return {"up": True, "peers": peers}


def list_rmm() -> list[str]:
    """Tunnels created by the RMM (name starts with 'rmm')."""
    try:
        return sorted(p.stem for p in _conf_dir().glob("rmm*.conf"))
    except OSError:
        return []


def ping(ip: str, count: int = 3) -> dict:
    """Ping a participant from the host (diagnosis: does the host get through to the participant?)."""
    import ipaddress
    ipaddress.ip_address(ip)                                   # only real IPs
    cmd = ["ping", "-n", str(count), "-w", "1000", ip] if IS_WINDOWS else ["ping", "-c", str(count), "-W", "1", ip]
    code, out = _run(cmd, timeout=count * 2 + 5)
    if code == 127:
        return {"ok": False, "loss": 100, "avg_ms": None, "output": "ping is missing on the host (package iputils-ping) – "
                "run “Install tools”", "missing": True}
    m = re.search(r"(\d+)% (?:packet )?loss|Verlust.*?(\d+)%|\((\d+)% (?:loss|Verlust)\)", out)
    loss = next((int(g) for g in (m.groups() if m else ()) if g), 100 if code else 0)
    rtt = re.search(r"= [\d.]+/([\d.]+)/", out) or re.search(r"(?:Average|Mittelwert) = (\d+)ms", out)
    return {"ok": code == 0 and loss < 100, "loss": loss, "avg_ms": float(rtt.group(1)) if rtt else None,
            "output": out.strip()[-500:]}
