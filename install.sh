#!/usr/bin/env bash
# ============================================================================
# install.sh - guided installation of the BYTERA RMM SERVER (Linux)
# ----------------------------------------------------------------------------
# Run from the extracted project folder:
#
#     sudo bash install.sh            # interactive guide
#     sudo bash install.sh --docker   # straight to Docker, defaults
#     sudo bash install.sh --native   # straight to native (systemd), defaults
#     ... --port 4000 --admin-password 'MySecret!' --yes
#
# What it does:
#   1. asks: Docker (docker compose) or native (Python venv + systemd service)
#   2. asks for port and address, optionally your own admin password
#      (otherwise a RANDOM one is created - never "admin/admin")
#   3. installs / starts everything and shows at the end:
#      address, user name and the first password
#
# AGENT_TOKEN and JWT_SECRET are created randomly by the backend itself on
# the first start (src/backend/data/.env) - nothing to do here.
# ============================================================================
set -euo pipefail

cd "$(dirname "$(readlink -f "$0")")"
ROOT="$PWD"
BACKEND="$ROOT/src/backend"
DATA="$BACKEND/data"

MODE=""; PORT=""; HOST_ADDR=""; ADMIN_PW=""; YES=0
while [ $# -gt 0 ]; do
  case "$1" in
    --docker) MODE=docker ;;
    --native) MODE=native ;;
    --port) PORT="$2"; shift ;;
    --host) HOST_ADDR="$2"; shift ;;
    --admin-password) ADMIN_PW="$2"; shift ;;
    -y|--yes) YES=1 ;;
    -h|--help) sed -n 2,22p "$0"; exit 0 ;;
    *) echo "Unknown option: $1"; exit 1 ;;
  esac
  shift
done

B=$'\033[1m'; G=$'\033[32m'; Y=$'\033[33m'; R=$'\033[31m'; N=$'\033[0m'
[ -t 1 ] || { B=""; G=""; Y=""; R=""; N=""; }
step() { echo; echo "${B}==> $*${N}"; }
warn() { echo "${Y}[!] $*${N}"; }
die()  { echo "${R}[x] $*${N}"; exit 1; }
ask() {  # ask "question" default -> REPLY
  local q="$1" d="${2:-}"
  if [ "$YES" = 1 ]; then REPLY="$d"; return; fi
  read -r -p "$q${d:+ [$d]}: " REPLY || true
  REPLY="${REPLY:-$d}"
}

[ -f "$BACKEND/main.py" ] || die "Please run install.sh inside the extracted BYTERA RMM folder."
SUDO=""; [ "$(id -u)" = 0 ] || SUDO="sudo"

echo "${B}BYTERA RMM - server installation${N}"
if [ -f "$DATA/data.sqlite" ]; then
  warn "An installation already exists in this folder (database found)."
  warn "The admin password and the secrets are NOT changed - only the service is (re)set up."
fi

# --- 1. mode -------------------------------------------------------------
if [ -z "$MODE" ]; then
  HAVE_DOCKER=no; command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1 && HAVE_DOCKER=yes
  echo
  echo "How should BYTERA RMM run?"
  echo "  1) Docker  (docker compose - isolated, easy updates)${HAVE_DOCKER:+  [docker found: $HAVE_DOCKER]}"
  echo "  2) Native  (Python venv + systemd service)"
  ask "Choice" "$([ "$HAVE_DOCKER" = yes ] && echo 1 || echo 2)"
  case "$REPLY" in 1|d|docker) MODE=docker ;; *) MODE=native ;; esac
fi

# --- 2. port / address / admin password ----------------------------------
[ -n "$PORT" ] || { ask "Port of the dashboard" "4000"; PORT="$REPLY"; }
[[ "$PORT" =~ ^[0-9]+$ ]] || die "Invalid port: $PORT"
DEF_IP="$(hostname -I 2>/dev/null | awk '{print $1}')"; DEF_IP="${DEF_IP:-127.0.0.1}"
[ -n "$HOST_ADDR" ] || { ask "Address under which agents reach this server (IP or domain)" "$DEF_IP"; HOST_ADDR="$REPLY"; }
if [ -z "$ADMIN_PW" ] && [ ! -f "$DATA/data.sqlite" ]; then
  if [ "$YES" != 1 ]; then
    read -r -s -p "Own admin password (empty = create a random one): " ADMIN_PW || true; echo
  fi
fi
export RMM_ADMIN_PASSWORD="$ADMIN_PW"

mkdir -p "$DATA"

wait_ready() {  # wait until the dashboard answers
  for _ in $(seq 1 120); do
    curl -fsS -o /dev/null "http://127.0.0.1:$PORT/" 2>/dev/null && return 0
    sleep 2
  done
  return 1
}

# --- 3a. Docker ----------------------------------------------------------
if [ "$MODE" = docker ]; then
  step "Docker installation"
  command -v docker >/dev/null 2>&1 || {
    ask "Docker is not installed. Install it now via get.docker.com? (y/n)" "y"
    [ "$REPLY" = y ] || die "Docker is required for this mode."
    curl -fsSL https://get.docker.com | $SUDO sh
  }
  docker compose version >/dev/null 2>&1 || die "'docker compose' (v2) is missing."
  [ -f .env ] || cp .env.example .env
  sed -i "s/^RMM_PORT=.*/RMM_PORT=$PORT/" .env
  grep -q '^RMM_ADMIN_PASSWORD=' .env || echo "RMM_ADMIN_PASSWORD=" >> .env
  # only for the very first start; removed again afterwards
  sed -i "s#^RMM_ADMIN_PASSWORD=.*#RMM_ADMIN_PASSWORD=${ADMIN_PW//#/\\#}#" .env
  ask "Also start guacd (RDP/VNC/SSH in the browser)? (y/n)" "n"
  PROFILE=""; [ "$REPLY" = y ] && PROFILE="--profile guacamole"
  $SUDO docker compose $PROFILE up -d --build
  step "Waiting for the dashboard …"
  wait_ready || warn "No answer yet - check with: docker compose logs -f rmm"
  sed -i "s#^RMM_ADMIN_PASSWORD=.*#RMM_ADMIN_PASSWORD=#" .env
fi

# --- 3b. native ----------------------------------------------------------
if [ "$MODE" = native ]; then
  step "Native installation (Python venv + systemd)"
  PY="$(command -v python3 || true)"
  [ -n "$PY" ] || { $SUDO apt-get update && $SUDO apt-get install -y python3 python3-venv python3-pip || die "Please install Python 3.11+."; PY="$(command -v python3)"; }
  "$PY" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)' || die "Python 3.11 or newer is required."
  "$PY" -m venv "$ROOT/venv" 2>/dev/null || { $SUDO apt-get install -y python3-venv; "$PY" -m venv "$ROOT/venv"; }
  [ -f "$DATA/requirements.txt" ] && "$ROOT/venv/bin/pip" install -q -r "$DATA/requirements.txt" || true
  # settings for the native start
  ENVF="$DATA/.env"; touch "$ENVF"; chmod 600 "$ENVF"
  for kv in "PORT=$PORT" "HOST=0.0.0.0"; do
    k="${kv%%=*}"
    if grep -q "^$k=" "$ENVF"; then sed -i "s#^$k=.*#$kv#" "$ENVF"; else echo "$kv" >> "$ENVF"; fi
  done
  # the first start gets the chosen admin password once (it is stored nowhere)
  if [ ! -f "$DATA/data.sqlite" ]; then
    step "First start (creates database, secrets and the admin account) …"
    ( cd "$BACKEND" && RMM_ADMIN_PASSWORD="$ADMIN_PW" exec timeout 300 "$ROOT/venv/bin/python" main.py >"$DATA/first-start.log" 2>&1 ) &
    FIRST_PID=$!
    wait_ready || warn "First start took long - see $DATA/first-start.log"
    kill "$FIRST_PID" 2>/dev/null || true; pkill -f "$ROOT/venv/bin/python main.py" 2>/dev/null || true; sleep 2
  fi
  if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
    $SUDO tee /etc/systemd/system/bytera-rmm.service >/dev/null <<UNIT
[Unit]
Description=BYTERA RMM server
After=network-online.target
Wants=network-online.target

[Service]
WorkingDirectory=$BACKEND
ExecStart=$ROOT/venv/bin/python main.py
Restart=always
RestartSec=5
Environment=PYTHONUNBUFFERED=1

[Install]
WantedBy=multi-user.target
UNIT
    $SUDO systemctl daemon-reload
    $SUDO systemctl enable --now bytera-rmm.service
    step "Waiting for the dashboard …"
    wait_ready || warn "No answer yet - check with: journalctl -u bytera-rmm -f"
  else
    warn "No systemd found - start it by hand: cd $BACKEND && $ROOT/venv/bin/python main.py"
  fi
fi

# --- 4. summary ----------------------------------------------------------
step "Done"
echo "  Dashboard:  ${B}http://$HOST_ADDR:$PORT${N}"
echo "  User name:  ${B}admin${N}"
if [ -f "$DATA/initial-admin-password.txt" ]; then
  PW_LINE="$(grep '^password:' "$DATA/initial-admin-password.txt" | cut -d' ' -f2-)"
  echo "  Password:   ${B}$PW_LINE${N}   (random - also in src/backend/data/initial-admin-password.txt)"
elif [ -n "$ADMIN_PW" ]; then
  echo "  Password:   the one you entered"
else
  echo "  Password:   unchanged (existing installation)"
fi
echo "  At the first login a new password must be set."
echo
echo "  Next steps: sign in, then add devices via '+ Add client'."
if [ "$MODE" = docker ]; then echo "  Logs: docker compose logs -f rmm"
elif [ -d /run/systemd/system ]; then echo "  Logs: journalctl -u bytera-rmm -f"; fi
