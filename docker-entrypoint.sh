#!/bin/sh
# ============================================================================
# docker-entrypoint.sh
# ----------------------------------------------------------------------------
# Starts the backend in the container - and above all makes sure that ALWAYS
# something lands in "docker compose logs".
#
# Why this exists: when the container did not start, you often saw
# nothing at all. Typical causes are
#   * an error BEFORE the first output of Python (missing rights, wrong
#     path, broken volume),
#   * buffered output that is lost on a crash,
#   * a fast restart cycle ("restart: unless-stopped") that overruns the
#     log lines at once.
#
# This script therefore FIRST writes an environment report (under which
# UID it runs, which paths are readable/writable, is Python there), then
# checks the start requirements step by step and only then starts
# main.py. If something goes wrong, the message stays and the restart is
# deliberately delayed so it can be read at all.
#
# Useful switches (in docker-compose.yml under "environment"):
#   RMM_KEEP_ALIVE=1   do NOT end the container after an error but keep it
#                      open - then "docker exec -it ... sh" is possible.
#   RMM_SKIP_CHECKS=1  skip the pre-checks and start directly.
# ============================================================================

# --- output: stdout AND a log file ----------------------------------------
# Some UIs (e.g. Synology Container Manager) show nothing in the tab
# "Log". So that you can still read what happened at start, we
# mirror everything into a file in the project folder - reachable
# via the file share or later in the dashboard under Settings -> Source.
#
# Implemented by a one-time restart of the script through "tee". The
# variable RMM_LOG_WRAPPED prevents an endless loop.
if [ "${RMM_LOG_WRAPPED:-0}" != "1" ]; then
    RMM_LOG="${RMM_LOG:-${RMM_APP_DIR:-/app/src/backend}/logs/backend/startup.log}"
    mkdir -p "$(dirname "$RMM_LOG")" 2>/dev/null || true
    # Writable? Otherwise fall back to /tmp, otherwise without a file.
    if ! ( touch "$RMM_LOG" ) 2>/dev/null; then
        RMM_LOG=/tmp/rmm-startup.log
        touch "$RMM_LOG" 2>/dev/null || RMM_LOG=""
    fi
    if [ -n "$RMM_LOG" ] && command -v tee >/dev/null 2>&1; then
        RMM_LOG_WRAPPED=1
        export RMM_LOG_WRAPPED RMM_LOG
        # A separator line on every start, but keep the history (-a).
        {
            echo ""
            echo "=========== New start: $(date 2>/dev/null) ==========="
        } >> "$RMM_LOG" 2>/dev/null
        exec "$0" "$@" 2>&1 | tee -a "$RMM_LOG"
    fi
fi

# Everything to standard output - Docker only collects stdout/stderr.
exec 2>&1

RED=''; YEL=''; NC=''
if [ -t 1 ]; then RED='\033[31m'; YEL='\033[33m'; NC='\033[0m'; fi

say()  { echo "[start] $*"; }
warn() { printf "[start] ${YEL}WARNING${NC} %s\n" "$*"; }
err()  { printf "[start] ${RED}ERROR${NC}   %s\n" "$*"; }

# --- do not vanish silently on an error ------------------------------------
fail() {
    err "$1"
    echo "[start] ------------------------------------------------------------"
    echo "[start] The start was aborted. The lines above name the reason."
    echo "[start] If that does not help, look inside the container with:"
    echo "[start]     docker compose exec rmm sh      (if it is still running)"
    echo "[start]     docker compose run --rm rmm sh  (if not)"
    echo "[start] ------------------------------------------------------------"
    if [ "${RMM_KEEP_ALIVE:-0}" = "1" ]; then
        echo "[start] RMM_KEEP_ALIVE=1 -> the container stays open for inspection."
        while true; do sleep 3600; done
    fi
    # Delay so the message stays readable in the restart cycle.
    echo "[start] Exiting in 15 seconds (delayed so this log stays readable)."
    sleep 15
    exit 1
}

echo "[start] ============================================================"
echo "[start] BYTERA RMM - container starting"
echo "[start] Time:        $(date 2>/dev/null || echo unknown)"
echo "[start] User:        uid=$(id -u 2>/dev/null) gid=$(id -g 2>/dev/null) ($(id -un 2>/dev/null || echo '?'))"
echo "[start] Directory:   $(pwd)"
echo "[start] HOME=${HOME:-<empty>}  PYTHONPATH=${PYTHONPATH:-<empty>}"
echo "[start] HOST=${HOST:-<empty>}  PORT=${PORT:-<empty>}"
echo "[start] ============================================================"

if [ "${RMM_SKIP_CHECKS:-0}" = "1" ]; then
    say "RMM_SKIP_CHECKS=1 - pre-checks skipped."
else

    # --- 1. Python present? -----------------------------------------------
    if ! command -v python >/dev/null 2>&1; then
        fail "Python cannot be found in the container (command -v python failed)."
    fi
    say "Python:      $(python -V 2>&1) -> $(command -v python)"

    # --- 2. Is the code where it belongs? ----------------------------------
    # Overridable - helps when reproducing outside the container.
    APP_DIR=${RMM_APP_DIR:-/app/src/backend}
    if [ ! -d "$APP_DIR" ]; then
        fail "$APP_DIR does not exist. Most likely a volume in
       docker-compose.yml points to a wrong or empty folder."
    fi
    if [ ! -f "$APP_DIR/main.py" ]; then
        err "$APP_DIR/main.py is missing. Content of $APP_DIR:"
        ls -la "$APP_DIR" 2>&1 | head -30
        fail "Without main.py the backend cannot start (wrong volume?)."
    fi
    if [ ! -r "$APP_DIR/main.py" ]; then
        err "$APP_DIR/main.py is NOT READABLE for uid=$(id -u)."
        ls -la "$APP_DIR/main.py" 2>&1
        fail "File rights. Run on the HOST:  chmod -R a+rX src
       (an unprivileged LXC shifts the UIDs of the bind mounts - the files
        must then be readable and enterable for 'others')."
    fi
    say "Code:        $APP_DIR/main.py found and readable"

    # --- 3. Write rights for the data --------------------------------------
    for d in "$APP_DIR" "$APP_DIR/data" "$APP_DIR/logs" "$APP_DIR/storage"; do
        [ -d "$d" ] || continue
        if [ -w "$d" ]; then
            say "Writable:    $d"
        else
            warn "$d is NOT writable (uid=$(id -u)) - database, uploads
       or recordings may fail there later.
       Fix on the host:  chmod -R a+rwX src/backend/data src/backend/logs src/backend/storage"
        fi
    done

    # --- 4. Own package importable? ----------------------------------------
    # Exactly here it used to fail silently: missing read rights on
    # src/backend/app or a wrong search path.
    if ! python -c "import sys; sys.path.insert(0, '$APP_DIR'); import app" 2>/tmp/imp.err; then
        err "The own package 'app' cannot be imported:"
        sed 's/^/[start]   /' /tmp/imp.err
        ls -la "$APP_DIR/app" 2>&1 | head -15
        fail "Mostly file rights (chmod -R a+rX) or a volume that
       covers src/backend/app."
    fi
    say "Import:      package 'app' is importable"

    # --- 5. Core libraries --------------------------------------------------
    # If they are missing, main.py tries to install them itself - here it is only
    # reported early what is going on.
    MISSING=$(python - <<'PYEOF' 2>/dev/null
import importlib
miss = []
for m in ("fastapi", "uvicorn", "socketio", "dotenv", "jwt", "bcrypt",
          "pydantic", "psutil", "cryptography", "multipart"):
    try:
        importlib.import_module(m)
    except Exception:
        miss.append(m)
print(" ".join(miss))
PYEOF
)
    if [ -n "$MISSING" ]; then
        warn "Missing libraries: $MISSING"
        warn "main.py will try to install them. If that fails,
       the reasons are in the log under [bootstrap]."
    else
        say "Libraries:   all core packages present"
    fi
fi

echo "[start] ------------------------------------------------------------"
say "Starting the backend (way 1 of 3):  python -u main.py"
echo "[start] ------------------------------------------------------------"

APP_DIR="${RMM_APP_DIR:-/app/src/backend}"
cd "$APP_DIR" || fail "Cannot change to $APP_DIR."

# ============================================================================
# Start attempts - if one way fails, the next one is tried.
# Goal: the port answers IN ANY CASE, if need be with an error page.
# Nothing is worse than a container that runs and simply stays silent.
# ============================================================================

# -u = unbuffered. Without it the last lines are lost on a crash
# - exactly the ones you need.
#
# Way 1 is tried REPEATEDLY. Reason: the loop watchdog in the backend
# deliberately ends the process with code 75 (EX_TEMPFAIL) when the
# event loop hangs. That is not a start error but a
# self-healing - falling into the fallback levels for that would be wrong.
# A normal crash also gets a few attempts here before the
# weaker ways are considered at all.
RESTARTS=0
MAX_QUICK_RESTARTS="${RMM_MAX_QUICK_RESTARTS:-20}"
while : ; do
    STARTED=$(date +%s)
    python -u main.py
    rc=$?
    RAN=$(( $(date +%s) - STARTED ))

    if [ "$rc" = "0" ]; then
        say "Way 1 (main.py) ended regularly."
        break
    fi

    # If the backend ran longer than two minutes, it was an operating error
    # and not a start problem - then the attempt does not count as a failed start.
    if [ "$RAN" -gt 120 ]; then
        RESTARTS=0
    else
        RESTARTS=$((RESTARTS + 1))
    fi

    if [ "$rc" = "75" ]; then
        say "The watchdog ended a hanging backend (code 75)."
        say "Immediate restart - that is the intended self-healing."
        sleep 2
        continue
    fi

    err "Way 1 (main.py) ended with exit code $rc (after ${RAN}s, failed start $RESTARTS/$MAX_QUICK_RESTARTS)."
    if [ "$RESTARTS" -ge "$MAX_QUICK_RESTARTS" ]; then
        err "Too many fast failed starts - trying the other ways."
        break
    fi
    WAIT=$(( RESTARTS < 5 ? 3 : 15 ))
    say "Next attempt in ${WAIT}s."
    sleep "$WAIT"
done

# --- way 2: uvicorn directly -------------------------------------------------
# Useful when main.py itself stumbles (e.g. when installing
# packages or in the crash-restart loop) but the app would be importable.
# Deliberately binds to 0.0.0.0 - anything else makes no sense in the container.
echo "[start] ------------------------------------------------------------"
say "Trying way 2 of 3:  uvicorn directly"
echo "[start] ------------------------------------------------------------"
python -u -m uvicorn app.main:socket_app \
    --host "${HOST:-0.0.0.0}" --port "${PORT:-4000}"
rc2=$?
err "Way 2 (uvicorn) ended with exit code $rc2."

# --- way 3: diagnostics server (TIME-LIMITED) --------------------------------
# Last fallback level: a tiny HTTP server that delivers the start log on the
# same port. That way you see the cause directly in the browser
# instead of only getting "Could not connect to server".
#
# IMPORTANT - there was a trap here that caused exactly the opposite:
# Before, this server ran with serve_forever(), i.e. without an end. The
# container thereby stayed "up" permanently and delivered 503. Docker's
# restart rule (restart: unless-stopped) however ONLY reacts to
# the container ending, not to a failed health check.
# Result: a container that was stranded once NEVER came back by itself -
# exactly the behavior "the backend does not restart itself".
#
# That is why the diagnostics server now only runs for a limited time.
# Afterwards it ends, the script ends, the container ends - and Docker
# restarts it. A temporary error thereby heals itself,
# and you still have a few minutes to look at the page.
echo "[start] ------------------------------------------------------------"
say "Trying way 3 of 3:  diagnostics server on port ${PORT:-4000}"
say "The backend is NOT running - the page shows the start log."
say "This server ends after ${RMM_DIAG_SECONDS:-180}s so that the container"
say "restarts. With RMM_KEEP_ALIVE=1 it stays open for inspection."
echo "[start] ------------------------------------------------------------"

RMM_DIAG_LOG="${RMM_LOG:-$APP_DIR/logs/backend/startup.log}" \
RMM_DIAG_PORT="${PORT:-4000}" \
python -u - <<'PYEOF'
"""
Emergency diagnostics server.

It does exactly one thing: listen on the normal port and show the start
log. That way you see in the browser at once why the backend is not running.
Deliberately standard library only - nothing may fail here any more.
"""
import html
import os
import platform
import socket
import sys
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

LOG = os.environ.get("RMM_DIAG_LOG", "")
PORT = int(os.environ.get("RMM_DIAG_PORT", "4000"))


def read_log(limit=200_000):
    try:
        with open(LOG, "r", errors="replace") as fh:
            data = fh.read()
        return data[-limit:]
    except Exception as e:
        return f"(start log not readable: {e})"


def facts():
    out = []
    try:
        out.append(f"User:     uid={os.getuid()} gid={os.getgid()}")
    except Exception:
        pass
    out.append(f"Python:   {sys.version.split()[0]} ({sys.executable})")
    out.append(f"System:   {platform.platform()}")
    out.append(f"Host:     {socket.gethostname()}")
    out.append(f"Folder:   {os.getcwd()}")
    out.append(f"Log:      {LOG}")
    return "\n".join(out)


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        body = f"""<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>RMM - backend does not start</title>
<style>
 body {{ font-family: system-ui, sans-serif; background:#0d1520; color:#e6edf7;
        margin:0; padding:26px; line-height:1.5 }}
 h1 {{ font-size:19px; margin:0 0 4px }}
 .sub {{ color:#8ea2c6; font-size:13px; margin-bottom:18px }}
 pre {{ background:#111c2b; border:1px solid #24354d; border-radius:8px;
        padding:12px; overflow:auto; font-size:12px; max-height:60vh }}
 .box {{ background:#1b2740; border-left:3px solid #f5a524; padding:10px 12px;
         border-radius:6px; margin-bottom:16px; font-size:13px }}
</style></head><body>
<h1>The RMM backend is not running</h1>
<div class="sub">This emergency server only answers so that the cause is visible.</div>
<div class="box">Both start attempts failed (main.py and uvicorn directly).
The reason is in the log below - mostly missing packages or file rights.</div>
<h2 style="font-size:14px">Environment</h2>
<pre>{html.escape(facts())}</pre>
<h2 style="font-size:14px">Start log</h2>
<pre>{html.escape(read_log())}</pre>
</body></html>"""
        data = body.encode("utf-8")
        # 503: honest - the service is not available. The health check
        # keeps failing, but the browser shows the cause.
        self.send_response(503)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args):
        pass          # do not spam accesses into the log


# How long the error page stays reachable before the container
# restarts. 0 means "without end" - only meant for troubleshooting.
try:
    LIFETIME = int(os.environ.get("RMM_DIAG_SECONDS", "180") or 180)
except ValueError:
    LIFETIME = 180

try:
    srv = HTTPServer(("0.0.0.0", PORT), Handler)
    print(f"[diag] diagnostics server runs on port {PORT} - open the page in the browser.")
    if LIFETIME > 0:
        # An alarm thread ends the server. shutdown() must come from ANOTHER
        # thread - it would not work from inside serve_forever().
        import threading

        def _stop():
            time.sleep(LIFETIME)
            print(f"[diag] {LIFETIME}s are up - ending the container so that "
                  f"Docker restarts it.")
            srv.shutdown()

        threading.Thread(target=_stop, daemon=True).start()
    srv.serve_forever()
    print("[diag] diagnostics server ended.")
except Exception as e:
    print(f"[diag] diagnostics server could not start: {e}")
    raise SystemExit(1)
PYEOF

rc3=$?
err "The diagnostics server ended too (exit code $rc3)."

if [ "${RMM_KEEP_ALIVE:-0}" = "1" ]; then
    echo "[start] RMM_KEEP_ALIVE=1 -> the container stays open for inspection."
    echo "[start] ATTENTION: in this mode the container does NOT restart"
    echo "[start] by itself. Only use it for troubleshooting."
    while true; do sleep 3600; done
fi
# Exit with an error code. That is the point where Docker applies the
# restart rule - so the container comes back by itself.
echo "[start] Container is ending (exit code $rc)."
echo "[start] Docker restarts it because of 'restart: unless-stopped'."
echo "[start] Short pause so this log stays readable."
sleep 10
exit $rc
