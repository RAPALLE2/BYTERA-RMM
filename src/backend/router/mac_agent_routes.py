"""
routers/mac_agent_routes.py
---------------------------
Install, update and uninstall of the agent on macOS - ONE script for all three:

  curl -fsSL <server>/agent-dist/macos.sh | sudo bash -s -- install <onboarding token>
                                                           update | uninstall

Nobody has to know this address: the normal install.sh, update.sh and uninstall.sh
hand over to it as soon as they run on a Mac (see handover()).

The agent runs as a launch daemon (root, starts without a login). For the remote screen it
starts a helper in the session of the signed-in user.
"""

from fastapi import APIRouter, Request
from fastapi.responses import PlainTextResponse

router = APIRouter(tags=["enrollment"])

_SCRIPT = r'''#!/bin/bash
# BYTERA RMM - agent for macOS: install <token> | update | uninstall
MODE="${1:-update}"; TOKEN="$2"
BASE="__BASE__"                   # this server (downloads)
TARGET="__TARGET__"               # address the agent connects to
NEW_AGENT_TOKEN="__TOKEN__"       # only during a server move
DIR=/opt/bytera-rmm-agent
BAK=/opt/bytera-rmm-agent.bak
LABEL=net.bytera.rmmagent
PLIST=/Library/LaunchDaemons/$LABEL.plist
LOG=/var/log/bytera-agent-update.log
PYVER=3.12.10
PYBIN=/Library/Frameworks/Python.framework/Versions/3.12/bin/python3.12

if [ "$(uname -s)" != "Darwin" ]; then echo "This script is for macOS."; exit 1; fi
if [ "$(id -u)" != "0" ]; then echo "Please run with sudo."; exit 1; fi
umask 022
TMP="$(mktemp -d /tmp/bytera-agent.XXXXXX)"
trap 'rm -rf "$TMP"' EXIT
exec > >(tee -a "$LOG") 2>&1
echo "=== BYTERA RMM agent: $MODE ($(date)) ==="

stop_agent() {
  launchctl bootout "system/$LABEL" 2>/dev/null || launchctl unload "$PLIST" 2>/dev/null
  for _ in 1 2 3 4 5; do pgrep -f "$DIR/venv/bin/" >/dev/null 2>&1 || break; pkill -f "$DIR/venv/bin/"; sleep 1; done
  pkill -9 -f "$DIR/venv/bin/" 2>/dev/null
  return 0
}

start_agent() {
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$DIR/venv/bin/python3</string><string>$DIR/agent.py</string></array>
  <key>WorkingDirectory</key><string>$DIR</string>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>LANG</key><string>en_US.UTF-8</string>
    <key>SSL_CERT_FILE</key><string>/etc/ssl/cert.pem</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>AbandonProcessGroup</key><true/>
  <key>ProcessType</key><string>Interactive</string>
</dict></plist>
EOF
  chown root:wheel "$PLIST"; chmod 644 "$PLIST"
  launchctl enable "system/$LABEL" 2>/dev/null
  launchctl bootstrap system "$PLIST" 2>/dev/null || launchctl load -w "$PLIST" || return 1
  launchctl kickstart "system/$LABEL" 2>/dev/null
  return 0
}

if [ "$MODE" = "uninstall" ]; then
  stop_agent
  rm -f "$PLIST"
  launchctl disable "system/$LABEL" 2>/dev/null
  # Data shredder: overwrite before deleting (public packages in venv are only deleted).
  # Note: on an SSD with APFS overwriting is no guarantee - FileVault is.
  if [ -f "$DIR/.shred" ] || [ "__SHRED__" = "1" ]; then
    find "$DIR" "$BAK" -type f -not -path "*/venv/*" 2>/dev/null | while IFS= read -r f; do
      n=$(wc -c < "$f" | tr -d " ")
      [ "$n" -gt 0 ] && dd if=/dev/urandom of="$f" bs=65536 count=$(( (n + 65535) / 65536 )) conv=notrunc 2>/dev/null
    done
  fi
  rm -rf "$DIR" "$BAK" "$DIR.failed" "$LOG"
  if [ -e "$DIR" ]; then echo "WARNING: $DIR could not be removed completely."; exit 1; fi
  echo "Agent uninstalled. (Python from python.org stays installed.)"
  exit 0
fi

if [ "$MODE" = "install" ]; then
  [ -n "$TOKEN" ] || { echo "The onboarding token is missing."; exit 1; }
  ZIP="$BASE/enroll/$TOKEN/agent.zip"
else
  [ -f "$DIR/.env" ] || { echo "No agent is installed here ($DIR)."; exit 1; }
  ZIP="$BASE/agent-dist/agent.zip"
fi

SWAPPED=0
fail() {
  echo "!!! FAILED: $1"
  if [ "$SWAPPED" = "1" ] && [ -d "$BAK" ]; then
    echo "Restoring the previous version."
    stop_agent
    rm -rf "$DIR.failed"; mv "$DIR" "$DIR.failed" 2>/dev/null; mv "$BAK" "$DIR"
    rm -f "$DIR/.connected" "$DIR/.updated"
    echo "$1" > "$DIR/.update_failed"
    start_agent
  elif [ "$MODE" = "update" ]; then
    echo "$1" > "$DIR/.update_failed"
    launchctl print "system/$LABEL" >/dev/null 2>&1 || start_agent
  fi
  exit 1
}

echo "Downloading the agent ..."
curl -fsSL "$ZIP" -o "$TMP/agent.zip" || fail "download of agent.zip failed"
unzip -oq "$TMP/agent.zip" -d "$TMP/x" || fail "agent.zip could not be unpacked"
[ -f "$TMP/x/agent/agent.py" ] || fail "agent.zip is incomplete"

# The agent runs as root, so it needs a Python that ordinary programs cannot change: the one from
# python.org. (macOS has none of its own; Homebrew's belongs to the user.)
if [ ! -x "$PYBIN" ]; then
  echo "Installing Python $PYVER (python.org) ..."
  P="python-$PYVER-macos11.pkg"
  curl -fsSL --max-time 900 "$BASE/dist/offline/$P" -o "$TMP/$P" 2>/dev/null \
    || curl -fsSL --max-time 900 "https://www.python.org/ftp/python/$PYVER/$P" -o "$TMP/$P" || fail "download of Python failed"
  SIG="$(pkgutil --check-signature "$TMP/$P")"
  case "$SIG" in
    *"issued by Apple"*"Python Software Foundation"*) ;;
    *) fail "the Python package has no valid signature of the Python Software Foundation" ;;
  esac
  installer -pkg "$TMP/$P" -target / >/dev/null || fail "Python could not be installed"
fi
[ -x "$PYBIN" ] || fail "no usable Python found"

stop_agent
rm -rf "$BAK"
if [ -d "$DIR" ]; then mv "$DIR" "$BAK" || fail "could not move $DIR"; SWAPPED=1; fi
mkdir -p "$DIR" && cp -R "$TMP/x/agent/." "$DIR/" || fail "copying the files failed"
for f in .device-id .agent-key agent.log; do [ -f "$BAK/$f" ] && cp -p "$BAK/$f" "$DIR/$f"; done
if [ "$MODE" = "update" ]; then
  [ -f "$BAK/.env" ] && cp -p "$BAK/.env" "$DIR/.env"
fi
set_env() { grep -v "^$1=" "$DIR/.env" > "$TMP/env"; echo "$1=$2" >> "$TMP/env"; cat "$TMP/env" > "$DIR/.env"; }
if [ "$MODE" = "update" ]; then
  set_env BACKEND_URL "$TARGET"
  [ -n "$NEW_AGENT_TOKEN" ] && set_env AGENT_TOKEN "$NEW_AGENT_TOKEN"
  touch "$DIR/.updated"
elif [ "$(defaults read /Library/Preferences/.GlobalPreferences AppleLocale 2>/dev/null | cut -c1-2)" != "de" ]; then
  set_env AGENT_LANG en
fi
chown -R root:wheel "$DIR"
chmod 755 "$DIR"
chmod 600 "$DIR/.env"
[ -f "$DIR/.agent-key" ] && chmod 600 "$DIR/.agent-key"
rm -f "$DIR/.connected" "$DIR/.update_failed"

echo "Installing Python packages ..."
if "$PYBIN" -m venv "$DIR/venv"; then
  export PIP_FIND_LINKS="__LINKS__" PIP_TRUSTED_HOST="__PIPHOST__" PIP_DISABLE_PIP_VERSION_CHECK=1
  "$DIR/venv/bin/python3" -m pip install --quiet --timeout 30 --retries 2 --prefer-binary -r "$DIR/requirements.txt" || rm -rf "$DIR/venv"
fi
if [ ! -x "$DIR/venv/bin/python3" ]; then
  [ -x "$BAK/venv/bin/python3" ] || fail "the Python packages could not be installed (no internet?)"
  echo "Reusing the previous packages."
  cp -Rp "$BAK/venv" "$DIR/venv" || fail "could not copy the previous packages"
fi

start_agent || fail "launchd refused to start the agent"
echo "Waiting for the agent to connect to $TARGET ..."
for i in $(seq 1 180); do
  if [ -f "$DIR/.connected" ]; then
    rm -rf "$BAK" "$DIR.failed"
    echo "Done! The agent is connected."
    if [ "$MODE" = "install" ]; then
      echo ""
      echo "For the remote screen macOS wants a permission from the user, once: at the first session, allow"
      echo "\"python3.12\" under System Settings > Privacy & Security > Screen Recording (and Accessibility for control)."
    fi
    exit 0
  fi
  sleep 1
done
tail -n 25 "$DIR/agent.log" 2>/dev/null
[ "$MODE" = "update" ] && fail "new version did not connect to the server within 180 s"
echo "INSTALLATION INCOMPLETE: the agent runs, but does not reach $TARGET. It keeps trying."
echo "Check the 'Server URL' in the dashboard settings."
exit 1
'''


def handover(base: str, args: str, query: str = "") -> str:
    """Lines for the top of install.sh/update.sh/uninstall.sh: on a Mac, run the macOS script instead."""
    return ('if [ "$(uname -s)" = "Darwin" ]; then\n'
            '  S=""; [ "$(id -u)" = "0" ] || S=sudo\n'
            f"  curl -fsSL '{base}/agent-dist/macos.sh{query}' | $S bash -s -- {args}\n"
            '  exit $?\nfi\n')


@router.get("/agent-dist/macos.sh", response_class=PlainTextResponse)
def macos_script(request: Request, t: str = "", shred: str = ""):
    """t = onboarding token (only decides which server address goes into the agent)."""
    from app.offline_cache import pip_find_links, pip_trusted_host
    from router.enrollment_routes import (_backend_url, _migration_token, _require_valid_token,
                                          _token_backend_url, _update_target)
    if t:
        base = target = _token_backend_url(request, _require_valid_token(t))
    else:
        base, target = _backend_url(request), _update_target(request)
    out = _SCRIPT
    for k, v in {"__BASE__": base, "__TARGET__": target, "__TOKEN__": "" if t else _migration_token(),
                 "__LINKS__": pip_find_links(base), "__PIPHOST__": pip_trusted_host(base),
                 "__SHRED__": "1" if shred.strip().lower() in ("1", "true", "yes") else "0"}.items():
        out = out.replace(k, v)
    return PlainTextResponse(out, media_type="text/x-sh")
