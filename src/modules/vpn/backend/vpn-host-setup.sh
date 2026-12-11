#!/bin/sh
# ============================================================================
# vpn-host-setup.sh - prepare a VPN host for BYTERA RMM (WireGuard)
# ============================================================================
# Usage (as root):
#   sh vpn-host-setup.sh                 IN the machine/CT/VM that is the VPN host (node or backend):
#                                        installs wireguard-tools, iptables, iproute2 (+ wireguard-go,
#                                        if there is no kernel WireGuard), switches IP forwarding on permanently.
#   sh vpn-host-setup.sh --pve-ct 105    ON THE PROXMOX HOST for container 105: load the WireGuard kernel module
#                                        (permanently) and pass /dev/net/tun through to the CT.
#                                        Then restart the CT and run this script without an option inside the CT.
#   sh vpn-host-setup.sh --docker        ON THE DOCKER HOST, if the backend (in the container) is the VPN host:
#                                        kernel module + IP forwarding on the host, hints for compose.
#   sh vpn-host-setup.sh --check         only check, change nothing.
# Afterwards run “Test endpoint” in the VPN app.
set -u
MODE="host"; CTID=""
case "${1:-}" in
  --pve-ct) MODE="pve"; CTID="${2:-}";;
  --docker) MODE="docker";;
  --check)  MODE="check";;
  -h|--help) sed -n '2,20p' "$0"; exit 0;;
esac
ok()   { printf '  \033[32m✔\033[0m %s\n' "$*"; }
warn() { printf '  \033[33m!\033[0m %s\n' "$*"; }
err()  { printf '  \033[31m✘\033[0m %s\n' "$*"; }
need_root() { [ "$(id -u)" = 0 ] || { err "Please run as root (sudo sh $0 $*)"; exit 1; }; }

pkg_install() {
  if command -v apt-get >/dev/null 2>&1; then DEBIAN_FRONTEND=noninteractive apt-get update -q >/dev/null 2>&1
    DEBIAN_FRONTEND=noninteractive apt-get install -y -q --no-install-recommends "$@" >/dev/null 2>&1
  elif command -v dnf >/dev/null 2>&1; then dnf install -y "$@" >/dev/null 2>&1
  elif command -v yum >/dev/null 2>&1; then yum install -y "$@" >/dev/null 2>&1
  elif command -v zypper >/dev/null 2>&1; then zypper -n install "$@" >/dev/null 2>&1
  elif command -v pacman >/dev/null 2>&1; then pacman -S --noconfirm "$@" >/dev/null 2>&1
  elif command -v apk >/dev/null 2>&1; then apk add --no-cache "$@" >/dev/null 2>&1
  else return 1; fi
}

kernel_wg() { [ -d /sys/module/wireguard ] || modprobe wireguard 2>/dev/null; [ -d /sys/module/wireguard ]; }

forward_on() {
  if [ "$(cat /proc/sys/net/ipv4/ip_forward 2>/dev/null)" = 1 ]; then ok "IP forwarding is on"; return; fi
  [ "$MODE" = check ] && { warn "IP forwarding is off"; return; }
  if sysctl -q -w net.ipv4.ip_forward=1 2>/dev/null; then
    mkdir -p /etc/sysctl.d && echo "net.ipv4.ip_forward = 1" > /etc/sysctl.d/99-rmm-vpn.conf
    ok "IP forwarding switched on (permanently: /etc/sysctl.d/99-rmm-vpn.conf)"
  else
    warn "IP forwarding cannot be switched on here (container?). Docker: in docker-compose.yml"
    warn "  sysctls: - net.ipv4.ip_forward=1  and  docker compose up -d. Proxmox CT: on the PVE host"
    warn "  'sysctl -w net.ipv4.ip_forward=1' or run the CT as privileged."
  fi
}

case "$MODE" in
pve)
  need_root "$@"
  [ -n "$CTID" ] || { err "CT number missing: sh $0 --pve-ct 105"; exit 1; }
  CONF="/etc/pve/lxc/$CTID.conf"
  [ -f "$CONF" ] || { err "$CONF not found – is this running on the Proxmox host?"; exit 1; }
  echo "Proxmox host: preparing CT $CTID for WireGuard"
  if kernel_wg; then ok "WireGuard kernel module loaded"; else warn "kernel module not loadable – wireguard-go is used in the CT"; fi
  mkdir -p /etc/modules-load.d && echo wireguard > /etc/modules-load.d/rmm-wireguard.conf
  modprobe tun 2>/dev/null; echo tun > /etc/modules-load.d/rmm-tun.conf
  grep -q "c 10:200 rwm" "$CONF" || echo "lxc.cgroup2.devices.allow: c 10:200 rwm" >> "$CONF"
  grep -q "dev/net/tun dev/net/tun" "$CONF" || echo "lxc.mount.entry: /dev/net/tun dev/net/tun none bind,create=file" >> "$CONF"
  ok "/dev/net/tun is passed through to CT $CTID"
  echo; echo "Now: 'pct reboot $CTID', then INSIDE the CT:  sh vpn-host-setup.sh"
  echo "Forward the UDP port (from 51820) to the IP of the CT in the router."
  ;;
docker)
  need_root "$@"
  echo "Preparing the Docker host (backend in the container is the VPN host)"
  if kernel_wg; then ok "WireGuard kernel module loaded"; echo wireguard > /etc/modules-load.d/rmm-wireguard.conf 2>/dev/null
  else warn "no kernel WireGuard – the container uses wireguard-go (/dev/net/tun needed)"; fi
  modprobe tun 2>/dev/null; [ -c /dev/net/tun ] && ok "/dev/net/tun present" || err "/dev/net/tun missing (modprobe tun)"
  forward_on
  echo; echo "In docker-compose.yml (already included with the RMM): cap_add NET_ADMIN, devices /dev/net/tun,"
  echo "sysctls net.ipv4.ip_forward=1 and ports \"51820-51824:51820-51824/udp\". Then: docker compose up -d"
  ;;
host|check)
  [ "$MODE" = host ] && need_root "$@"
  echo "Checking/setting up the VPN host"
  MISSING=""
  command -v wg-quick >/dev/null 2>&1 || MISSING="$MISSING wireguard-tools"
  command -v iptables >/dev/null 2>&1 || MISSING="$MISSING iptables"
  command -v ip >/dev/null 2>&1 || MISSING="$MISSING iproute2"
  command -v ping >/dev/null 2>&1 || MISSING="$MISSING iputils-ping"
  if kernel_wg; then ok "kernel WireGuard available"
  else
    if [ -c /dev/net/tun ]; then command -v wireguard-go >/dev/null 2>&1 || MISSING="$MISSING wireguard-go"
      warn "no kernel WireGuard – using wireguard-go"
    else err "neither kernel WireGuard nor /dev/net/tun – Proxmox CT: on the PVE host 'sh $0 --pve-ct <CTID>'"; fi
  fi
  if [ -n "$MISSING" ]; then
    if [ "$MODE" = check ]; then warn "missing:$MISSING"
    elif pkg_install $MISSING; then ok "installed:$MISSING"
    else
      # iproute2 is named differently on some distributions
      pkg_install $(echo "$MISSING" | sed 's/iproute2/iproute/') && ok "installed:$MISSING" || err "installation failed:$MISSING"
    fi
  else ok "wireguard-tools, iptables, iproute2 present"; fi
  forward_on
  if command -v iptables >/dev/null 2>&1; then
    POL=$(iptables -S FORWARD 2>/dev/null | awk '/^-P FORWARD/{print $3}')
    [ "$POL" = DROP ] && warn "FORWARD policy is DROP – the RMM sets its own allow rules per tunnel" || ok "FORWARD policy: ${POL:-ACCEPT}"
  fi
  echo; echo "Public IP of this connection:"; (curl -fsS -m 8 https://api.ipify.org 2>/dev/null || wget -qO- -T 8 https://api.ipify.org 2>/dev/null || echo "  (cannot be determined)"); echo
  echo "Enter this IP (or DynDNS without the Cloudflare proxy) as the endpoint and forward the UDP port in the router."
  ;;
esac
