# wgconf.py (module "vpn") - keys, addresses and WireGuard configurations
# --------------------------------------------------------------------------
# EVERYTHING host and participants need is created here - nodes, agents and the
# client app only apply it. Network kinds:
#   virtual       own network (subnet), host = .1, participants reach each other
#   real + own    participants each get an IP from the host's real network (pool);
#                 the host answers ARP for them (proxy ARP) -> visible in the LAN
#   real + nat    participants in the internal network (subnet); into the real network all go with
#                 the host's IP (masquerade)
from __future__ import annotations

import base64
import ipaddress

from . import store


def keypair() -> tuple[str, str]:
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
    k = X25519PrivateKey.generate()
    priv = k.private_bytes(serialization.Encoding.Raw, serialization.PrivateFormat.Raw, serialization.NoEncryption())
    pub = k.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
    return base64.b64encode(priv).decode(), base64.b64encode(pub).decode()


def iface(t: dict) -> str:
    """Interface of the HOST."""
    return f"rmm{t['id']}"[:15]


def peer_iface(t: dict, p: dict | None = None) -> str:
    """Interface of a PARTICIPANT - unique per participant ("r" + tunnel ID + participant ID,
    max. 15 characters). Previously the same per tunnel ("rmv<id>"): if agent AND client app ran on the same
    PC, they overwrote each other -> WireGuard: "the object already exists"."""
    if p is None:
        return f"rmv{t['id']}"[:15]                       # old name (only for cleaning up)
    return f"r{t['id']}{p['id']}"[:15]


def _fmt_duration(sec: float) -> str:
    """4h / 30m / 2d / 1d12h - short run time for file names."""
    sec = int(max(0, sec))
    if sec < 3600:
        return f"{max(1, round(sec / 60))}m"
    if sec < 86400:
        h, m = divmod(round(sec / 60), 60)
        return f"{h}h" if not m else f"{h}h{m}m"
    d, h = divmod(round(sec / 3600), 24)
    return f"{d}d" if not h else f"{d}d{h}h"


def conf_filename(t: dict, p: dict | None = None) -> str:
    """Download name of a WireGuard file: <name>_<dd-mm-yy>_<HH-MM>_<run time>.conf,
    e.g. test_29-12-26_13-04_4h.conf (created 29.12.26 13:04, valid 4 h;
    "unlimited" without an end). Times in the server's local time - the
    dashboard builds the same name in the browser's time zone.
    Note: the WireGuard apps take the file name as tunnel name (Windows: max.
    32 characters, Linux wg-quick: 15) - the client app names the tunnel itself."""
    import re as _re
    import time as _time
    raw = str(t.get("name") or f"tunnel-{t.get('id', '')}")
    for a, b in (("ä", "ae"), ("ö", "oe"), ("ü", "ue"), ("Ä", "Ae"), ("Ö", "Oe"), ("Ü", "Ue"), ("ß", "ss")):
        raw = raw.replace(a, b)
    name = _re.sub(r"[^A-Za-z0-9_.+=-]+", "-", raw).strip("-") or "tunnel"
    created = (p or {}).get("added") or t.get("created") or _time.time()
    expires = (p or {}).get("expires") or t.get("expires") or 0
    lt = _time.localtime(created)
    stamp = _time.strftime("%d-%m-%y_%H-%M", lt)
    length = _fmt_duration(expires - created) if expires else "unlimited"
    return f"{name[:40]}_{stamp}_{length}.conf"


def legacy_peer_iface(t: dict) -> str:
    return f"rmv{t['id']}"[:15]


def device_peer_iface(t: dict, p: dict, device_id: str) -> str:
    """Unique interface per (tunnel, user peer, device)."""
    short = "".join(ch for ch in str(device_id) if ch.isalnum())[:6]
    return f"r{t['id']}{p['id']}{short}"[:15]


def pick_subnet(pool: str, used: set[str]) -> str:
    """Free /24 from the pool (default 10.77.0.0/16)."""
    net = ipaddress.ip_network(pool, strict=False)
    for sub in net.subnets(new_prefix=24 if net.prefixlen <= 24 else net.prefixlen):
        if str(sub) not in used:
            return str(sub)
    raise ValueError("No free subnet left in the VPN pool")


def _pool_ips(t: dict):
    if t["mode"] == "real" and t.get("ip_mode") == "own":
        lan = t["lan"]
        a, b = ipaddress.ip_address(lan["pool_start"]), ipaddress.ip_address(lan["pool_end"])
        for i in range(int(a), int(b) + 1):
            yield str(ipaddress.ip_address(i))
    else:
        for h in ipaddress.ip_network(t["subnet"]).hosts():
            yield str(h)


def host_ip(t: dict) -> str:
    return next(iter(_pool_ips(t)))


def _all_used_ips(t: dict) -> set:
    used = {t.get("host_ip")}
    for p in t["peers"].values():
        used.add(p.get("ip"))
        for dv in (p.get("devices") or {}).values():   # device sub-peers (one user, several devices)
            used.add(dv.get("ip"))
    return used


def next_ip(t: dict) -> str:
    used = _all_used_ips(t)
    for ip in _pool_ips(t):
        if ip not in used:
            return ip
    raise ValueError("No free address left in this tunnel")


def peer_allowed(t: dict) -> str:
    """What a participant sends through the tunnel."""
    nets = []
    if t["mode"] == "real":
        nets.append(t["lan"]["cidr"])
        if t.get("ip_mode") != "own":
            nets.append(t["subnet"])
    else:
        nets.append(t["subnet"])
    for extra in t.get("routes") or []:
        if extra not in nets:
            nets.append(extra)
    return ", ".join(nets)


def _prefix(t: dict) -> str:
    if t["mode"] == "real" and t.get("ip_mode") == "own":
        return "32"
    return str(ipaddress.ip_network(t["subnet"]).prefixlen)


def _sysctl(key: str) -> str:
    """Set kernel switches, but ONLY if needed - and without preventing the tunnel.
    In Docker containers /proc/sys is mostly read-only ("permission denied");
    there the switch must be set at container start (docker-compose: sysctls)."""
    path = "/proc/sys/" + key.replace(".", "/")
    return (f'[ "$(cat {path} 2>/dev/null)" = 1 ] || sysctl -q -w {key}=1 2>/dev/null || '
            f'echo "RMM-VPN warning: {key} is off and cannot be set here" >&2')


def _ipt(spec: str, table: str = "", essential: bool = False) -> tuple[str, str]:
    """Add/remove an iptables rule idempotently.
    FORWARD rules are only needed if the firewall would otherwise drop forwarding; if iptables
    is missing entirely (fresh container/CT), FORWARD is open by default -> then skip silently.
    essential=True (NAT): it does not work without iptables -> warning."""
    t = f"-t {table} " if table else ""
    missing = (f'echo "RMM-VPN warning: iptables missing – rule not set ({spec})" >&2' if essential else "true")
    up = (f"if command -v iptables >/dev/null 2>&1; then iptables {t}-C {spec} 2>/dev/null || iptables {t}-A {spec} "
          f'|| echo "RMM-VPN warning: iptables rule not set ({spec})" >&2; else {missing}; fi')
    down = f"iptables {t}-D {spec} 2>/dev/null || true"
    return up, down


def host_conf(t: dict) -> str:
    """[Interface] of the host + all active participants.
    Every helper rule stands in its OWN PostUp line and may fail without wg-quick
    tearing the tunnel down again (previously: "sysctl: permission denied" in the container -> tunnel gone)."""
    i = "%i"
    up, down = [_sysctl("net.ipv4.ip_forward")], []

    def rule(spec, table="", essential=False):
        u, d = _ipt(spec, table, essential)
        up.append(u)
        down.append(d)

    if t["mode"] == "virtual":
        rule(f"FORWARD -i {i} -o {i} -j ACCEPT")
    else:
        lif = t["lan"]["iface"]
        rule(f"FORWARD -i {i} -o {lif} -j ACCEPT")
        rule(f"FORWARD -i {lif} -o {i} -m state --state RELATED,ESTABLISHED -j ACCEPT")
        if t.get("ip_mode") == "own":
            rule(f"FORWARD -i {lif} -o {i} -j ACCEPT")
            up.append(_sysctl(f"net.ipv4.conf.{lif}.proxy_arp"))
        else:
            rule(f"POSTROUTING -s {t['subnet']} -o {lif} -j MASQUERADE", "nat", essential=True)
    lines = ["# RMM-VPN host – generated by the backend, do not edit by hand",
             "[Interface]", f"Address = {t['host_ip']}/{_prefix(t)}", f"ListenPort = {t['port']}",
             f"PrivateKey = {store.dec(t['host_priv_enc'])}"]
    lines += [f"PostUp = {u} || true" for u in up]
    lines += [f"PostDown = {d}" for d in down]
    for p in t["peers"].values():
        devs = p.get("devices") or {}
        if p["kind"] == "user" and devs:
            # A user with several devices: every device is its own peer
            # with its own address. (The user peer itself then gets NO
            # line of its own - it is only the membership.)
            for dev in devs.values():
                lines += ["", f"# {p['kind']}: {p['name']} / {dev.get('name') or 'Device'}",
                          "[Peer]", f"PublicKey = {dev['pub']}", f"AllowedIPs = {dev['ip']}/32"]
        else:
            lines += ["", f"# {p['kind']}: {p['name']}", "[Peer]", f"PublicKey = {p['pub']}", f"AllowedIPs = {p['ip']}/32"]
    return "\n".join(lines) + "\n"


def device_peer_conf(t: dict, p: dict, dev: dict) -> str:
    """Like peer_conf, but with the own key/the own address of ONE
    device of the user peer."""
    lines = [f"# RMM-VPN „{t['name']}“ – {p['name']} / {dev.get('name') or 'Device'}", "[Interface]",
             f"PrivateKey = {store.dec(dev['priv_enc'])}", f"Address = {dev['ip']}/32"]
    if t.get("dns"):
        lines.append(f"DNS = {t['dns']}")
    lines += ["", "[Peer]", f"PublicKey = {t['host_pub']}", f"Endpoint = {t['endpoint']}",
              f"AllowedIPs = {peer_allowed(t)}", f"PersistentKeepalive = {int(t.get('keepalive') or 25)}"]
    return "\n".join(lines) + "\n"


def peer_conf(t: dict, p: dict) -> str:
    """Complete configuration of a participant (for download or applying)."""
    lines = [f"# RMM-VPN „{t['name']}“ – {p['name']}", "[Interface]",
             f"PrivateKey = {store.dec(p['priv_enc'])}", f"Address = {p['ip']}/32"]
    if t.get("dns"):
        lines.append(f"DNS = {t['dns']}")
    lines += ["", "[Peer]", f"PublicKey = {t['host_pub']}", f"Endpoint = {t['endpoint']}",
              f"AllowedIPs = {peer_allowed(t)}", f"PersistentKeepalive = {int(t.get('keepalive') or 25)}"]
    return "\n".join(lines) + "\n"
