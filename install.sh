#!/usr/bin/env bash
# ============================================================================
# install.sh - guided installation of the BYTERA RMM SERVER (Linux)
# ----------------------------------------------------------------------------
# Without downloading anything first (asks everything, installs to /opt/bytera-rmm):
#
#     curl -fsSL https://raw.githubusercontent.com/RAPALLE2/BYTERA-RMM/main/install.sh | sudo bash
#
# Or from the extracted project folder:
#
#     sudo bash install.sh            # interactive guide
#     sudo bash install.sh --docker   # straight to Docker, defaults
#     sudo bash install.sh --native   # straight to native (systemd), defaults
#     ... --port 4000 --admin-password 'MySecret!' --yes
#     sudo bash install.sh --update     # newest version from GitHub, keeps all data
#     sudo bash install.sh --uninstall  # remove service/containers, keeps the folder
#     ... --dir /opt/bytera-rmm         # folder, when run outside of the project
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
main() {        # everything in a function: with "curl … | bash" nothing may read the script away

REPO_TGZ="${BYTERA_SOURCE:-https://github.com/RAPALLE2/BYTERA-RMM/archive/refs/heads/main.tar.gz}"
SELF="${BASH_SOURCE[0]:-}"
ROOT=""
if [ -n "$SELF" ] && [ -f "$SELF" ]; then
  ROOT="$(dirname "$(readlink -f "$SELF")")"
  [ -f "$ROOT/src/backend/main.py" ] || ROOT=""
fi

MODE=""; PORT=""; HOST_ADDR=""; ADMIN_PW=""; YES=0; DIR=""; ACTION=install
while [ $# -gt 0 ]; do
  case "$1" in
    --docker) MODE=docker ;;
    --native) MODE=native ;;
    --port) PORT="$2"; shift ;;
    --host) HOST_ADDR="$2"; shift ;;
    --admin-password) ADMIN_PW="$2"; shift ;;
    --dir) DIR="$2"; shift ;;
    --update) ACTION=update ;;
    --uninstall) ACTION=uninstall ;;
    -y|--yes) YES=1 ;;
    -h|--help) [ -f "$SELF" ] && sed -n 2,28p "$SELF"; exit 0 ;;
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
  read -r -p "$q${d:+ [$d]}: " REPLY < "$TTY" || true
  REPLY="${REPLY:-$d}"
}

SUDO=""; [ "$(id -u)" = 0 ] || SUDO="sudo"
TTY=/dev/stdin                       # piped script: questions go to the terminal
if [ ! -t 0 ]; then
  if (: < /dev/tty) 2>/dev/null; then TTY=/dev/tty
  elif [ -z "$SELF" ] || [ ! -f "$SELF" ]; then YES=1; fi
fi

pkg() {  # pkg <apt name> <dnf name> <zypper name> <pacman name> <apk name>
  if command -v apt-get >/dev/null 2>&1; then $SUDO apt-get update -qq </dev/null; $SUDO apt-get install -y -qq $1 </dev/null
  elif command -v dnf >/dev/null 2>&1; then $SUDO dnf install -y -q $2 </dev/null
  elif command -v zypper >/dev/null 2>&1; then $SUDO zypper -n install $3 </dev/null
  elif command -v pacman >/dev/null 2>&1; then $SUDO pacman -Sy --noconfirm $4 </dev/null
  elif command -v apk >/dev/null 2>&1; then $SUDO apk add $5 </dev/null
  else return 1; fi
}

fetch_source() {  # newest version from GitHub into $ROOT; settings and data stay
  step "Downloading BYTERA RMM …"
  local tmp top f
  command -v curl >/dev/null 2>&1 || pkg curl curl curl curl curl || die "Please install curl."
  command -v tar >/dev/null 2>&1 || pkg tar tar tar tar tar || die "Please install tar."
  tmp="$(mktemp -d)"
  curl -fSL --retry 3 -o "$tmp/src.tgz" "$REPO_TGZ" </dev/null || die "Download failed: $REPO_TGZ"
  mkdir "$tmp/x"; tar -xzf "$tmp/src.tgz" -C "$tmp/x" || die "The download is damaged."
  top="$(find "$tmp/x" -maxdepth 4 -path '*/src/backend/main.py' | head -1)"; top="${top%/src/backend/main.py}"
  [ -n "$top" ] || die "The download does not contain BYTERA RMM."
  $SUDO mkdir -p "$ROOT"
  for f in src/backend/data/id.txt src/backend/data/repo.txt src/backend/data/.env .env; do
    [ -e "$ROOT/$f" ] && rm -f "$top/$f"          # belongs to this installation
  done
  $SUDO cp -a "$top/." "$ROOT/"
  rm -rf "$tmp"
}

# Not in the project folder (curl … | bash, or the script alone) -> own folder + download
FRESH=0
if [ -z "$ROOT" ]; then
  if [ -z "$DIR" ]; then ask "Folder for BYTERA RMM" "/opt/bytera-rmm"; DIR="$REPLY"; fi
  case "$DIR" in /*) ;; *) DIR="$PWD/$DIR" ;; esac
  ROOT="${DIR%/}"
  [ -n "$ROOT" ] && [ "$ROOT" != "/" ] || die "Invalid folder."
  [ -f "$ROOT/src/backend/main.py" ] || FRESH=1
  if [ "$FRESH" = 1 ] && [ -d "$ROOT" ] && [ -n "$(ls -A "$ROOT" 2>/dev/null)" ]; then
    die "$ROOT exists and is not empty - choose another folder with --dir."
  fi
fi
BACKEND="$ROOT/src/backend"
DATA="$BACKEND/data"
UNIT=/etc/systemd/system/bytera-rmm.service
HAS_UNIT=0; [ -f "$UNIT" ] && grep -q "^WorkingDirectory=$BACKEND\$" "$UNIT" && HAS_UNIT=1
has_containers() {
  command -v docker >/dev/null 2>&1 && [ -f "$ROOT/docker-compose.yml" ] && [ -f "$ROOT/.env" ] &&
    [ -n "$(cd "$ROOT" && $SUDO docker compose ps -aq </dev/null 2>/dev/null)" ]
}

if [ "$ACTION" != install ]; then
  [ "$FRESH" = 0 ] || die "No installation found in $ROOT (use --dir)."
  cd "$ROOT"
fi
if [ "$ACTION" = uninstall ]; then
  echo "${B}BYTERA RMM - remove${N}"
  ask "Remove the service / containers of $ROOT? The folder with all data stays. (y/n)" "y"
  [ "$REPLY" = y ] || exit 0
  if [ "$HAS_UNIT" = 1 ]; then
    $SUDO systemctl disable --now bytera-rmm.service || true
    $SUDO rm -f "$UNIT"; $SUDO systemctl daemon-reload || true
  fi
  if has_containers; then $SUDO docker compose --profile guacamole down </dev/null; fi
  step "Removed"
  echo "  Database, settings and recordings are still in: ${B}$ROOT${N}"
  echo "  Delete this folder yourself if you no longer need them."
  exit 0
fi
if [ "$ACTION" = update ]; then
  echo "${B}BYTERA RMM - update${N}"
  DOCKER=0; if has_containers; then DOCKER=1; fi
  if [ -f "$DATA/data.sqlite" ]; then
    mkdir -p "$DATA/backup"; BK="$DATA/backup/before-update-$(date +%Y%m%d-%H%M%S).sqlite"
    [ "$HAS_UNIT" = 1 ] && $SUDO systemctl stop bytera-rmm.service
    [ "$DOCKER" = 1 ] && $SUDO docker compose stop rmm </dev/null
    # The files next to it hold the latest changes - they belong together.
    for s in "" -wal -shm; do [ -f "$DATA/data.sqlite$s" ] && cp -p "$DATA/data.sqlite$s" "$BK$s"; done
    chmod 600 "$BK"* ; echo "  Backup of the database: $BK"
  fi
  fetch_source
  if [ -x "$ROOT/venv/bin/pip" ]; then "$ROOT/venv/bin/pip" install -q -r "$DATA/requirements.txt" </dev/null; fi
  [ "$HAS_UNIT" = 1 ] && $SUDO systemctl start bytera-rmm.service
  [ "$DOCKER" = 1 ] && $SUDO docker compose up -d --build </dev/null
  step "Updated to $(cat "$DATA/version.txt" 2>/dev/null || echo "the newest version")"
  [ "$HAS_UNIT$DOCKER" != 00 ] || warn "No service or container found for this folder - please restart BYTERA RMM yourself."
  exit 0
fi

[ "$FRESH" = 0 ] || fetch_source
cd "$ROOT"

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
    read -r -s -p "Own admin password (empty = create a random one): " ADMIN_PW < "$TTY" || true; echo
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
    GD="$(mktemp)"; curl -fsSL -o "$GD" https://get.docker.com; $SUDO sh "$GD" </dev/null; rm -f "$GD"
  }
  docker compose version >/dev/null 2>&1 || die "'docker compose' (v2) is missing."
  [ -f .env ] || cp .env.example .env
  sed -i "s/^RMM_PORT=.*/RMM_PORT=$PORT/" .env
  # only for the very first start; removed again afterwards
  sed -i '/^RMM_ADMIN_PASSWORD=/d' .env
  chmod 600 .env
  PW_Q="${ADMIN_PW//\'/\\\'}"
  printf "\nRMM_ADMIN_PASSWORD='%s'\n" "$PW_Q" >> .env
  ask "Also start guacd (RDP/VNC/SSH in the browser)? (y/n)" "n"
  PROFILE=""; [ "$REPLY" = y ] && PROFILE="--profile guacamole"
  $SUDO docker compose $PROFILE up -d --build </dev/null
  step "Waiting for the dashboard …"
  wait_ready || warn "No answer yet - check with: docker compose logs -f rmm"
  sed -i "s#^RMM_ADMIN_PASSWORD=.*#RMM_ADMIN_PASSWORD=#" .env
fi

# --- 3b. native ----------------------------------------------------------
if [ "$MODE" = native ]; then
  step "Native installation (Python venv + systemd)"
  find_py() {  # the newest usable one - "python3" alone is too old on some systems
    local c
    for c in python3 python3.14 python3.13 python3.12 python3.11; do
      c="$(command -v $c 2>/dev/null)" && "$c" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)' </dev/null 2>/dev/null && { echo "$c"; return 0; }
    done
    return 1
  }
  PY="$(find_py || true)"
  if [ -z "$PY" ]; then
    pkg "python3 python3-venv python3-pip" "python3 python3-pip" "python311 python311-pip" "python python-pip" "python3 py3-pip" || true
    PY="$(find_py || true)"
    # RHEL 9, Ubuntu 22.04 …: newer versions have a package of their own
    [ -n "$PY" ] || { pkg "python3.11 python3.11-venv" "python3.12" "python312" "python" "python3" || true; PY="$(find_py || true)"; }
  fi
  [ -n "$PY" ] || die "Python 3.11 or newer is required - please install it, or use --docker."
  if [ ! -x "$ROOT/venv/bin/pip" ]; then
    "$PY" -m venv "$ROOT/venv" </dev/null >/dev/null 2>&1 || {
      V="$("$PY" -c 'import sys; print("%d.%d" % sys.version_info[:2])')"
      pkg "python$V-venv" python3 python3 python python3 || true
      rm -rf "$ROOT/venv"; "$PY" -m venv "$ROOT/venv" </dev/null
    }
  fi
  step "Installing the Python packages …"
  "$ROOT/venv/bin/pip" install -q -r "$DATA/requirements.txt" </dev/null || warn "Not all packages could be installed - the backend tries again on its first start."
  # settings for the native start
  ENVF="$DATA/.env"; touch "$ENVF"; chmod 600 "$ENVF"
  for kv in "PORT=$PORT" "HOST=0.0.0.0"; do
    k="${kv%%=*}"
    if grep -q "^$k=" "$ENVF"; then sed -i "s#^$k=.*#$kv#" "$ENVF"; else echo "$kv" >> "$ENVF"; fi
  done
  # the first start gets the chosen admin password once (it is stored nowhere)
  if [ ! -f "$DATA/data.sqlite" ]; then
    step "First start (creates database, secrets and the admin account) …"
    ( cd "$BACKEND" && RMM_ADMIN_PASSWORD="$ADMIN_PW" exec timeout 300 "$ROOT/venv/bin/python" main.py >"$DATA/first-start.log" 2>&1 </dev/null ) &
    FIRST_PID=$!
    wait_ready || warn "First start took long - see $DATA/first-start.log"
    kill "$FIRST_PID" 2>/dev/null || true; pkill -f "$ROOT/venv/bin/python main.py" 2>/dev/null || true; sleep 2
  fi
  if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
    $SUDO tee "$UNIT" >/dev/null <<UNIT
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
  echo "  Update: sudo bash $ROOT/install.sh --update   Remove: sudo bash $ROOT/install.sh --uninstall"
}
main "$@"
