"""
agent.py
--------
The program that runs on EVERY machine you want to manage via BYTERA RMM
(your PC, a server, another Windows/Linux machine).

What the agent does:
  1. Connects to the backend via Socket.IO (namespace "/agent")
  2. Registers once ("register") with hostname/OS/IP
  3. Sends a "heartbeat" with current metrics every 5 seconds
     (CPU load, RAM, disk, uptime) - for this we use the
     "psutil" library, which works the same on Windows AND Linux
  4. Waits for commands from the backend:
       - "exec"    -> runs a shell command, sends the result back
       - "fs-list" -> lists a folder, sends the list back

If the agent is started several times in a row, it keeps the same unique ID
via the ".device-id" file - so the backend does not "forget" the client
on every restart.
"""

# IMPORTANT: makes all type annotations "lazy" (stored as strings and not
# evaluated at runtime). This makes the modern syntax "str | None" work on
# Python 3.8/3.9 too (many Windows installations), where it would otherwise
# raise a TypeError. MUST be the very first statement after the docstring.
from __future__ import annotations

import asyncio
import base64
import functools
import hashlib
import io
import json
import logging
import os
import platform
import contextvars
import random
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from pathlib import Path


# --------------------------------------------------------------
# Self-bootstrap: automatically install missing libraries.
# After installation the agent consists of agent.py + requirements.txt.
# If a lib is missing (e.g. because requirements.txt was extended), we
# install it here before importing it - otherwise the import crashes.
# --------------------------------------------------------------
def _bootstrap_deps() -> None:
    # PyPI name -> import name (only where they differ)
    needed = {
        "python-socketio[asyncio_client]": "socketio",
        "aiohttp": "aiohttp",
        "psutil": "psutil",
        "python-dotenv": "dotenv",
        "mss": "mss",
        "Pillow": "PIL",
        "pynput": "pynput",
        "pyperclip": "pyperclip",
    }
    # Windows: pywinpty for the interactive terminal (ConPTY).
    if os.name == "nt":
        needed["pywinpty"] = "winpty"
    import importlib
    missing_specs = []
    for spec, mod in needed.items():
        try:
            importlib.import_module(mod)
        except Exception:
            missing_specs.append(spec)
    if not missing_specs:
        return
    print(f"[agent-bootstrap] Installing missing packages: {', '.join(missing_specs)}")
    req = Path(__file__).resolve().parent / "requirements.txt"
    # Package source: the RMM's own cache first (PIP_* lines of the .env, e.g.
    # PIP_FIND_LINKS=<backend>/dist/offline/) - python-dotenv may be the very
    # package that is missing, so the .env is read by hand here.
    _pip_env = dict(os.environ)
    try:
        _envf = Path(__file__).resolve().parent / ".env"
        for _ln in _envf.read_text(encoding="utf-8", errors="replace").splitlines():
            _k, _sep, _v = _ln.strip().partition("=")
            if _sep and _k.startswith("PIP_") and _k not in _pip_env:
                _pip_env[_k] = _v.strip().strip('"').strip("'")
    except Exception:
        pass
    # Here too, do not let a console window flash up (Windows). _run is not
    # defined this early, so the flags are inline.
    _boot_kw = {}
    if platform.system() == "Windows":
        _si = subprocess.STARTUPINFO()
        _si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
        _si.wShowWindow = 0
        _boot_kw = {"startupinfo": _si, "creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)}
    try:
        if req.is_file():
            subprocess.run([sys.executable, "-m", "pip", "install", "-r", str(req)],
                           check=False, timeout=600, env=_pip_env, **_boot_kw)
        else:
            subprocess.run([sys.executable, "-m", "pip", "install", *missing_specs],
                           check=False, timeout=600, env=_pip_env, **_boot_kw)
    except Exception as e:
        print(f"[agent-bootstrap] pip failed: {e}")


_bootstrap_deps()

import psutil
import socketio
from dotenv import load_dotenv

# --- Set up logging: writes both to the console and to a file "agent.log"
# next to this script. This way errors can be seen even when the agent runs
# invisibly as a background service / scheduled task. ---
_LOG_FILE = Path(__file__).resolve().parent / "agent.log"
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(message)s",
    handlers=[
        logging.FileHandler(_LOG_FILE, encoding="utf-8"),
        logging.StreamHandler(),
    ],
)
log = logging.getLogger("agent")


# ------------------------------------------------------------------
# WATCHDOG (self-restart even on HARD crashes)
# ------------------------------------------------------------------
# The existing crash guard below (os.execv after a traceback) only catches
# PYTHON errors. If the process instead dies natively (e.g. a segfault in
# mss/Pillow while grabbing the screen after a session switch / lock screen,
# OOM kill, scheduler kill), NOTHING is logged and nobody restarts it -
# exactly the observed "crashed at the end, no self-restart".
#
# Solution: at startup this process first runs as a tiny WATCHDOG
# (standard library only, cannot crash natively itself) and starts the
# actual agent as a CHILD PROCESS (environment variable RMM_SUPERVISED=1).
# If the child dies - no matter how - the exit code is logged, noted in
# last_crash.txt and restarted after a short wait
# (backoff on crash loops, max. 60s). Exit code 0 = intended shutdown,
# then the watchdog exits too.
# Can be disabled with RMM_NO_WATCHDOG=1 (e.g. for debugging in the console).
def _run_watchdog() -> "int":
    import subprocess
    here = os.path.dirname(os.path.abspath(__file__))
    crash_file = os.path.join(here, "last_crash.txt")
    fast_fails = 0
    log.info("[agent] Watchdog active (PID %s) - supervising the agent process.", os.getpid())
    # SIGTERM to the watchdog (service stop, shutdown) is passed on to the
    # agent, so it can tell the backend it is going down - and the watchdog
    # does not leave an orphaned agent behind.
    _cur = {"child": None, "stop": False}
    try:
        import signal as _sig
        if hasattr(_sig, "SIGTERM") and os.name != "nt":
            def _fwd(signum, frame):
                _cur["stop"] = True
                ch = _cur["child"]
                if ch is not None and ch.poll() is None:
                    try:
                        ch.send_signal(_sig.SIGTERM)
                        ch.wait(timeout=8)
                    except Exception:
                        pass
                os._exit(0)
            _sig.signal(_sig.SIGTERM, _fwd)
    except Exception:
        pass
    while True:
        env = dict(os.environ)
        env["RMM_SUPERVISED"] = "1"
        started = time.time()
        try:
            child = subprocess.Popen([sys.executable] + sys.argv, cwd=here, env=env)
            _cur["child"] = child
            code = child.wait()
            if _cur["stop"]:
                return 0
        except KeyboardInterrupt:
            return 0
        except Exception as e:
            log.error("[agent] Watchdog: agent start failed: %r", e)
            code = -1
        ran = time.time() - started
        if code == 0:
            log.info("[agent] Watchdog: agent exited normally (exit 0) - watchdog ends.")
            return 0
        log.error("[agent] Watchdog: agent process died (exit code %s) after %.0fs runtime.", code, ran)
        try:
            # Only write if the agent itself left no traceback (hard/native
            # death) - Python crashes write the file below.
            if ran > 2:
                with open(crash_file, "w", encoding="utf-8") as f:
                    f.write(time.strftime("%Y-%m-%d %H:%M:%S")
                            + f"\nHard process death without a Python traceback (exit code {code},"
                              f" runtime {ran:.0f}s).\nTypical causes: native crash in"
                              " mss/Pillow/pynput, OOM kill, external termination.\n")
        except OSError:
            pass
        fast_fails = fast_fails + 1 if ran < 300 else 0
        delay = min(60, 5 * (fast_fails + 1))
        log.info("[agent] Watchdog: restarting in %ss...", delay)
        try:
            time.sleep(delay)
        except KeyboardInterrupt:
            return 0


if (__name__ == "__main__"
        and os.environ.get("RMM_SUPERVISED") != "1"
        and os.environ.get("RMM_NO_WATCHDOG") != "1"
        # Safety net: should agent.py ever be called with --screen-helper
        # (old task, script by hand), it must not spawn a second full agent.
        and "--screen-helper" not in sys.argv):
    sys.exit(_run_watchdog())


def _print(msg):
    """Replaces print() - writes to the console AND the log file."""
    log.info(msg)


# --- Agent console for the dashboard -------------------------------------
# Rolling buffer of ALL log lines of this agent. The dashboard can fetch the
# history via "agent-console-open" and then read along live
# (client terminal -> "Agent console" switch). The handler is attached to the
# root logger, so it captures everything that goes through log/_print.
import collections as _collections

_CONSOLE_BUFFER = _collections.deque(maxlen=2000)
_console_stream = {"on": False}


class _ConsoleBufferHandler(logging.Handler):
    def emit(self, record):
        try:
            line = self.format(record)
        except Exception:
            return
        _CONSOLE_BUFFER.append(line)
        if not _console_stream["on"]:
            return
        # Forward live to the backend (best effort; sio/loop only exist
        # after startup - before that it is only buffered).
        try:
            if "sio" in globals() and sio.connected and "_AGENT_LOOP" in globals():
                asyncio.run_coroutine_threadsafe(
                    sio.emit("agent-console", {"id": DEVICE_ID, "data": line + "\r\n"},
                             namespace="/agent"),
                    _AGENT_LOOP,
                )
        except Exception:
            pass


_console_handler = _ConsoleBufferHandler()
_console_handler.setFormatter(logging.Formatter("%(asctime)s %(message)s"))
logging.getLogger().addHandler(_console_handler)


# --- Automatic error-log shipping to the backend -----------------------------
# Every warning/error of the agent - and the new part of the logs of its side
# processes (screen helper, update script, node, crash file) as soon as it
# contains an error - is sent to the backend on its own and stored there in
# backend/logs/agents/<host>_<id>/<source>.log. Nobody has to fetch logs from
# the device any more after a problem.
# Offline: entries wait in memory and in logship_spool.jsonl next to the agent
# and are sent after the next connect (ack from the backend = delivered).
import re as _re_ship
_LOGSHIP_ERR = _re_ship.compile(
    r"(error|exception|traceback|failed|failure|fatal|crash|denied|timed? ?out|"
    r"access violation|segmentation|not responding|could not|cannot|unable to)", _re_ship.I)
_LOGSHIP_IGNORE = _re_ship.compile(r"\[(heartbeat|metrics)\]|no error|0 errors|errors=0", _re_ship.I)
_LOGSHIP = {"q": _collections.deque(maxlen=400), "lock": threading.Lock() if "threading" in globals() else None,
            "watch": {}, "recent": {}, "minute": [0.0, 0], "thread": None}
_LOGSHIP_SPOOL = Path(__file__).resolve().parent / "logship_spool.jsonl"
_LOGSHIP_MAX_PER_MIN = 60


def ship_log(source: str, text: str, level: str = "error", context: str = "") -> None:
    """Queue one log entry for the backend (thread-safe, never raises)."""
    try:
        text = str(text or "")
        if not text.strip():
            return
        now = time.time()
        # de-duplicate identical messages within 60 s (crash loops)
        key = (source, text[:300])
        last = _LOGSHIP["recent"].get(key)
        if last and now - last < 60:
            return
        _LOGSHIP["recent"][key] = now
        if len(_LOGSHIP["recent"]) > 500:
            _LOGSHIP["recent"].clear()
        m = _LOGSHIP["minute"]
        if now - m[0] > 60:
            m[0], m[1] = now, 0
        m[1] += 1
        if m[1] > _LOGSHIP_MAX_PER_MIN:
            return
        _LOGSHIP["q"].append({"source": str(source)[:60], "level": level, "ts": now,
                              "text": text[-65536:], "context": str(context or "")[-16384:]})
    except Exception:
        pass


def watch_log_file(source: str, path, from_start: bool = False) -> None:
    """Watch a side-process log: new content containing an error is shipped."""
    try:
        p = str(path)
        if not p:
            return
        off = 0
        if not from_start:
            try:
                off = os.path.getsize(p)
            except OSError:
                off = 0
        _LOGSHIP["watch"][p] = {"source": source, "off": off}
    except Exception:
        pass


def ship_file_tail(source: str, path, max_bytes: int = 32768, reason: str = "") -> None:
    """Ship the end of a log file right now (e.g. after a side process died)."""
    try:
        size = os.path.getsize(path)
        with open(path, "rb") as f:
            if size > max_bytes:
                f.seek(size - max_bytes)
            tail = f.read().decode("utf-8", errors="replace")
        ship_log(source, (reason + "\n" if reason else "") + f"--- {path} (last {len(tail)} bytes) ---\n" + tail)
    except Exception:
        pass


class _ErrorShipHandler(logging.Handler):
    def emit(self, record):
        try:
            msg = record.getMessage()
            if record.levelno < logging.WARNING:
                if not _LOGSHIP_ERR.search(msg) or _LOGSHIP_IGNORE.search(msg):
                    return
            if record.exc_info:
                import traceback as _tb
                msg += "\n" + "".join(_tb.format_exception(*record.exc_info))
            ctx = "\n".join(list(_CONSOLE_BUFFER)[-25:])
            ship_log("agent", msg, "error" if record.levelno >= logging.ERROR or "error" in msg.lower() else "warning", ctx)
        except Exception:
            pass


logging.getLogger().addHandler(_ErrorShipHandler())


def _logship_scan_files() -> None:
    for p, st in list(_LOGSHIP["watch"].items()):
        try:
            size = os.path.getsize(p)
        except OSError:
            continue
        if size < st["off"]:          # rotated/truncated
            st["off"] = 0
        if size == st["off"]:
            continue
        start = max(st["off"], size - 262144)
        try:
            with open(p, "rb") as f:
                f.seek(start)
                chunk = f.read(size - start).decode("utf-8", errors="replace")
        except OSError:
            continue
        st["off"] = size
        if _LOGSHIP_ERR.search(chunk) and not (len(chunk) < 400 and _LOGSHIP_IGNORE.search(chunk)):
            ship_log(st["source"], f"--- {p} (new lines) ---\n" + chunk[-65536:])


def _logship_spool_load() -> None:
    try:
        if _LOGSHIP_SPOOL.is_file():
            for line in _LOGSHIP_SPOOL.read_text(encoding="utf-8", errors="replace").splitlines()[-400:]:
                try:
                    _LOGSHIP["q"].append(json.loads(line))
                except Exception:
                    pass
            _LOGSHIP_SPOOL.unlink()
    except Exception:
        pass


def _logship_spool_save() -> None:
    try:
        items = list(_LOGSHIP["q"])
        if not items:
            if _LOGSHIP_SPOOL.exists():
                _LOGSHIP_SPOOL.unlink()
            return
        with open(_LOGSHIP_SPOOL, "w", encoding="utf-8") as f:
            for e in items[-400:]:
                f.write(json.dumps(e) + "\n")
    except Exception:
        pass


def _logship_loop() -> None:
    """Background thread: scan watched files, deliver queued entries."""
    _logship_spool_load()
    dirty = False
    while True:
        time.sleep(5)
        try:
            _logship_scan_files()
            if not _LOGSHIP["q"]:
                if dirty:
                    _logship_spool_save(); dirty = False
                continue
            loop = globals().get("_AGENT_LOOP")
            client = globals().get("sio")
            if loop is None or client is None or not getattr(client, "connected", False):
                _logship_spool_save(); dirty = False
                continue
            batch = []
            while _LOGSHIP["q"] and len(batch) < 50:
                batch.append(_LOGSHIP["q"].popleft())
            try:
                fut = asyncio.run_coroutine_threadsafe(
                    client.call("agent-log", {"id": globals().get("DEVICE_ID"), "entries": batch},
                                namespace="/agent", timeout=20), loop)
                res = fut.result(timeout=25)
                ok = isinstance(res, dict) and res.get("ok")
            except Exception:
                ok = False
            if not ok:
                for e in reversed(batch):
                    _LOGSHIP["q"].appendleft(e)
                _logship_spool_save(); dirty = False
                time.sleep(25)
            else:
                dirty = True
        except Exception:
            time.sleep(10)


def start_log_shipping() -> None:
    if _LOGSHIP.get("thread"):
        return
    # Known side-process logs (only what exists on this system matters)
    here = Path(__file__).resolve().parent
    watch_log_file("update", "/var/log/bytera-agent-update.log")
    watch_log_file("update", r"C:\ProgramData\ByteraRmmAgent-update.log")
    watch_log_file("crash", here / "last_crash.txt", from_start=True)
    for name in ("node.log", "node/node.log", "provision.log"):
        watch_log_file("node" if "node" in name else "provision", here / name)
    t = threading.Thread(target=_logship_loop, name="logship", daemon=True)
    _LOGSHIP["thread"] = t
    t.start()


# Optional libraries for Remote Screen. The agent works without them too
# (then only remote control is disabled, everything else keeps running).
# We deliberately catch EVERY error (not only ImportError), because e.g. pynput
# can fail to import in an environment without a graphical session (Windows
# service as SYSTEM, Linux without X11) with other errors - this must NOT
# cripple the agent completely.
# IMPORTANT: remember the reason for the failure. Previously the exception was
# swallowed silently - the user then only saw "mss/Pillow missing" and had no
# clue WHY. Usually the packages are not missing at all but broken (half
# install, wrong interpreter, missing system library). That is exactly what is
# now in _SCREEN_ERROR.
_SCREEN_ERROR = ""
_INPUT_ERROR = ""

try:
    import mss  # take screenshots (fast, cross-platform)
    from PIL import Image  # to shrink/encode the screenshots
    _SCREEN_AVAILABLE = True
except Exception as _e:
    _SCREEN_AVAILABLE = False
    _SCREEN_ERROR = f"{type(_e).__name__}: {_e}"

try:
    from pynput.mouse import Controller as MouseController, Button as MouseButton
    from pynput.keyboard import Controller as KeyboardController, Key as KeyboardKey
    _INPUT_AVAILABLE = True
except Exception as _e:
    _INPUT_AVAILABLE = False
    _INPUT_ERROR = f"{type(_e).__name__}: {_e}"

# Load the .env file from the same folder as this script
load_dotenv(Path(__file__).resolve().parent / ".env")

BACKEND_URL = os.getenv("BACKEND_URL", "http://localhost:4000")
AGENT_TOKEN = os.getenv("AGENT_TOKEN", "change-me-super-secret")
ENROLLMENT_TOKEN = os.getenv("ENROLLMENT_TOKEN", "").strip() or None
DEVICE_NAME = os.getenv("DEVICE_NAME") or socket.gethostname()

# ---------------------------------------------------------------------------
# Language of the DEVICE dialogs (consent to the remote screen)
# ---------------------------------------------------------------------------
# These texts are seen by the person sitting IN FRONT OF the device - not the
# user in the dashboard. So the dashboard language cannot apply here: several
# people with different language settings can view the same device, and the
# agent does not learn which one that is when the connection is established.
#
# The language therefore belongs to the device and is set in the .env:
#     AGENT_LANG=de
# The default is "en" (the project standard); set AGENT_LANG=de in the .env to
# keep the device dialogs in German.
AGENT_LANG = (os.getenv("AGENT_LANG", "en") or "en").strip().lower()[:2]
if AGENT_LANG not in ("de", "en"):
    AGENT_LANG = "en"

_AGENT_TEXTS = {
    "de": {
        "consent_window": "BYTERA RMM - Remote-Bildschirm",
        "consent_title": "Remote-Bildschirm zulassen?",
        "consent_requested": "Remote-Bildschirm angefragt",
        "alert_shot": "Wegen eines Alarms ({reason}) wurde ein Bildschirmfoto an die IT gesendet.",
        "consent_body": "{who} möchte den Bildschirm dieses Computers\nsehen und steuern.",
        "consent_body_1line": "{who} möchte den Bildschirm dieses Computers sehen und steuern.",
        "consent_ask": "Zulassen? (Ohne Antwort wird nach {secs} Sekunden automatisch abgelehnt.)",
        "allow": "Zulassen",
        "allow_check": "✓ Zulassen",
        "deny": "Ablehnen",
        "auto_deny_in": "Automatisch abgelehnt in {secs} s",
        # ---- Log output (agent.log + agent console in the dashboard) ----
        # The logs follow AGENT_LANG too: whoever rolls the agent out in
        # German should not have to read them in English.
        "log_device_name": "Gerätename : {name}",
        "log_device_id": "Geräte-ID  : {id}",
        "log_backend": "Backend    : {url}",
        "log_remote_ctl": "Fernsteuerung: {state}",
        "log_available": "verfügbar",
        "log_disabled": "deaktiviert",
        "log_session": "Sitzung {sid} | aktive Konsolensitzung {csid} | Bildschirm-Helfer: {helper}",
        "log_helper_used": "wird verwendet (Dienst in Sitzung 0)",
        "log_helper_unused": "nicht nötig",
        "log_connected": "Verbunden mit {url} als '{name}' ({id})",
        "log_disconnected": "Verbindung getrennt.",
        "log_conn_failed": "Verbindung zu {url} fehlgeschlagen ({err}), neuer Versuch in 3s...",
        "log_screen_started": "Bildschirm-Streaming gestartet",
        "log_screen_stopped": "Bildschirm-Streaming gestoppt",
        "log_screen_allowed": "Remote-Bildschirm am Gerät ZUGELASSEN",
        "log_screen_denied": "Remote-Bildschirm am Gerät ABGELEHNT (oder keine Antwort)",
        "log_nobody_home": "Remote-Bildschirm: niemand angemeldet - verbinde ohne Abfrage",
        "log_monitor_switched": "Bildschirm gewechselt auf #{n}",
        "log_update_sent": "Update-Bestätigung an das Backend gesendet.",
        "log_metrics_failed": "Fehler beim Senden der Metriken: {err}",
        "log_input_error": "Eingabe-Fehler: {err}",
    },
    "en": {
        "consent_window": "BYTERA RMM - Remote screen",
        "consent_title": "Allow remote screen access?",
        "consent_requested": "Remote screen requested",
        "alert_shot": "Because of an alert ({reason}) a screenshot was sent to your IT.",
        "consent_body": "{who} would like to view and control\nthe screen of this computer.",
        "consent_body_1line": "{who} would like to view and control the screen of this computer.",
        "consent_ask": "Allow? (Without an answer this is denied automatically after {secs} seconds.)",
        "allow": "Allow",
        "allow_check": "✓ Allow",
        "deny": "Deny",
        "auto_deny_in": "Automatically denied in {secs} s",
        # ---- Log output (agent.log + agent console in the dashboard) ----
        "log_device_name": "Device name : {name}",
        "log_device_id": "Device ID   : {id}",
        "log_backend": "Backend     : {url}",
        "log_remote_ctl": "Remote control: {state}",
        "log_available": "available",
        "log_disabled": "disabled",
        "log_session": "Session {sid} | active console session {csid} | screen helper: {helper}",
        "log_helper_used": "in use (service in session 0)",
        "log_helper_unused": "not needed",
        "log_connected": "Connected to {url} as '{name}' ({id})",
        "log_disconnected": "Disconnected.",
        "log_conn_failed": "Connection to {url} failed ({err}), retrying in 3s...",
        "log_screen_started": "Screen streaming started",
        "log_screen_stopped": "Screen streaming stopped",
        "log_screen_allowed": "Remote screen ALLOWED on the device",
        "log_screen_denied": "Remote screen DENIED on the device (or no answer)",
        "log_nobody_home": "Remote screen: nobody logged in - connecting without asking",
        "log_monitor_switched": "Switched to monitor #{n}",
        "log_update_sent": "Update confirmation sent to the backend.",
        "log_metrics_failed": "Failed to send metrics: {err}",
        "log_input_error": "Input error: {err}",
    },
}


def _at(key: str, **kw) -> str:
    """Text for the device dialogs in the language from AGENT_LANG."""
    tbl = _AGENT_TEXTS.get(AGENT_LANG) or _AGENT_TEXTS["en"]
    txt = tbl.get(key) or _AGENT_TEXTS["de"].get(key) or key
    return txt.format(**kw) if kw else txt

IS_WINDOWS = platform.system() == "Windows"
IS_MACOS = sys.platform == "darwin"
if IS_MACOS and os.path.exists("/etc/ssl/cert.pem"):
    os.environ.setdefault("SSL_CERT_FILE", "/etc/ssl/cert.pem")      # Python from python.org brings no certificates


def _sysctl(name: str) -> str:
    """One value of macOS' sysctl ("" = unknown)."""
    try:
        return subprocess.run(["/usr/sbin/sysctl", "-n", name], capture_output=True, text=True, timeout=5).stdout.strip()
    except Exception:
        return ""


def _mac_user() -> "tuple[int, str] | None":
    """(uid, name) of the person signed in at the Mac's screen, None = login window."""
    try:
        import pwd
        uid = os.stat("/dev/console").st_uid
        name = pwd.getpwuid(uid).pw_name
        return (uid, name) if uid >= 500 and name != "_mbsetupuser" else None
    except Exception:
        return None


def _mac_as_user(args: list) -> list:
    """Command line that runs in the graphical session of the signed-in user (agent = root daemon)."""
    u = _mac_user()
    if not u or os.geteuid() != 0:
        return list(args)
    return ["/bin/launchctl", "asuser", str(u[0]), "/usr/bin/sudo", "-u", u[1], "-H", "--", *map(str, args)]



# --------------------------------------------------------------------------
# ALWAYS start subprocesses without a visible console window. On Windows
# subprocess.run() would otherwise briefly open a black CMD/PowerShell window
# on every call - that must never happen during the 5-second heartbeat.
# _run() wraps the necessary flags (CREATE_NO_WINDOW + hidden STARTUPINFO)
# and is used EVERYWHERE from here on instead of subprocess.run().
# --------------------------------------------------------------------------
def _no_window_kwargs() -> dict:
    if not IS_WINDOWS:
        return {}
    si = subprocess.STARTUPINFO()
    si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    si.wShowWindow = 0  # SW_HIDE
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
    return {"startupinfo": si, "creationflags": flags}


def _run(cmd, **kwargs):
    """
    Replacement for subprocess.run that does not flash a window on Windows.

    IMPORTANT - character set: text=True alone uses the locale code page
    (cp1252 on German systems). winget and PowerShell, however, write UTF-8
    or characters that do not exist in cp1252 at all (0x81, 0x8d, 0x90,
    0x9d ...). The result was a UnicodeDecodeError IN THE MIDDLE of the scan -
    the calling function caught it and dutifully reported "0 updates found".
    That is why UTF-8 with errors='replace' is forced here: better a broken
    character in a name than a silently empty scan result.
    """
    kwargs.setdefault("capture_output", True)
    kwargs.setdefault("text", True)
    if kwargs.get("text"):
        kwargs.setdefault("encoding", "utf-8")
        kwargs.setdefault("errors", "replace")
    for k, v in _no_window_kwargs().items():
        kwargs.setdefault(k, v)
    return subprocess.run(cmd, **kwargs)


# TTL cache: do NOT run expensive queries (nvidia-smi, WMI, ping) on every
# 5s heartbeat, but at most every `ttl` seconds. In between the cached value
# is returned.
_ttl_cache: dict = {}


def _ttl(key: str, ttl: float, fn):
    now = time.time()
    ent = _ttl_cache.get(key)
    if ent and (now - ent[0]) < ttl:
        return ent[1]
    val = fn()
    _ttl_cache[key] = (now, val)
    return val


def _os_from_fastfetch() -> str:
    """
    Asks fastfetch (https://github.com/fastfetch-cli/fastfetch) for the OS name,
    if it is installed. fastfetch knows far more distributions and editions than
    our own detection (e.g. "Windows 11 Pro (24H2)", "Linux Mint 22",
    "Proxmox VE 8.2"). Returns "" if fastfetch is missing or fails - it is optional.
    """
    exe = shutil.which("fastfetch")
    if not exe:
        return ""
    else:
        pass
    try:
        out = subprocess.run([exe, "--format", "json", "--structure", "OS"],
                             capture_output=True, text=True, timeout=8,
                             creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        data = json.loads(out.stdout or "[]")
    except Exception:
        return ""
    else:
        for entry in data if isinstance(data, list) else []:
            if isinstance(entry, dict) and entry.get("type") == "OS":
                res = entry.get("result") or {}
                name = str(res.get("prettyName") or "").strip()
                if not name:
                    name = f"{res.get('name') or ''} {res.get('version') or ''}".strip()
                else:
                    pass
                return name[:120]
            else:
                continue
        return ""


def _windows_release() -> str:
    """
    Windows name from the registry, e.g. "Windows 11 Pro 24H2" or
    "Windows Server 2022 Standard". Windows 11 still reports "Windows 10" as
    ProductName - the build number (>= 22000) corrects that.
    """
    ver = platform.version()          # e.g. "10.0.22621"
    try:
        build = int(ver.split(".")[2])
    except (IndexError, ValueError):
        build = 0
    product, display = "", ""
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE,
                            r"SOFTWARE\Microsoft\Windows NT\CurrentVersion") as key:
            for name in ("ProductName", "DisplayVersion", "ReleaseId"):
                try:
                    val = str(winreg.QueryValueEx(key, name)[0]).strip()
                except OSError:
                    val = ""
                if name == "ProductName":
                    product = val
                elif not display and val:
                    display = val
                else:
                    pass
    except Exception:
        product = ""
    if product:
        if build >= 22000 and product.startswith("Windows 10"):
            product = "Windows 11" + product[len("Windows 10"):]
        else:
            pass
        if display and "server" not in product.lower():
            return f"{product} {display}"
        else:
            return product
    elif "server" in platform.release().lower():
        return f"Windows Server ({ver})"
    elif build >= 22000:
        return "Windows 11"
    elif build:
        return "Windows 10"
    else:
        return f"Windows {platform.release()}"


def _linux_release() -> str:
    """Linux name from /etc/os-release, Proxmox VE recognized via pveversion."""
    info = {}
    try:
        with open("/etc/os-release", "r", encoding="utf-8") as f:
            for line in f:
                if "=" in line:
                    k, v = line.rstrip("\n").split("=", 1)
                    info[k] = v.strip().strip('"')
                else:
                    continue
    except OSError:
        info = {}
    base = info.get("PRETTY_NAME") or f"{info.get('NAME', '')} {info.get('VERSION_ID', '')}".strip()
    # Proxmox VE runs on Debian and its os-release only says "Debian".
    pve = shutil.which("pveversion")
    if pve:
        try:
            out = subprocess.run([pve], capture_output=True, text=True, timeout=5).stdout
            m = re.search(r"pve-manager/(\d+(?:\.\d+)*)", out or "")
        except Exception:
            m = None
        if m:
            return f"Proxmox VE {m.group(1)}" + (f" ({base})" if base else "")
        else:
            return "Proxmox VE" + (f" ({base})" if base else "")
    else:
        return base


def get_os_release() -> str:
    """
    Determines a meaningful OS name:
    1. fastfetch, if installed (most precise, many distributions/editions)
    2. Windows: registry, e.g. "Windows 11 Pro 24H2" / "Windows Server 2022 Standard"
    3. Linux: /etc/os-release, e.g. "Ubuntu 22.04.4 LTS"; Proxmox VE via pveversion
    4. Otherwise: platform.release() as a fallback.
    The result must keep containing "Windows" on Windows - the dashboard picks
    the icon and the device kind (pc/server) from it.
    """
    try:
        name = _os_from_fastfetch()
        if name and IS_WINDOWS and "windows" not in name.lower():
            name = ""      # never lose the "Windows" marker the dashboard relies on
        else:
            pass
        if not name:
            name = (_windows_release() if IS_WINDOWS
                    else f"macOS {platform.mac_ver()[0]}".strip() if IS_MACOS else _linux_release())
        else:
            pass
        if name:
            return name
        else:
            return platform.release()
    except Exception:
        return platform.release()


OS_RELEASE = get_os_release()

# File in which we remember our own, persistent device ID
ID_FILE = Path(__file__).resolve().parent / ".device-id"


def get_or_create_device_id() -> str:
    """Reads the stored device ID, or creates a new one on the very first start."""
    if ID_FILE.exists():
        return ID_FILE.read_text().strip()
    new_id = str(uuid.uuid4())
    ID_FILE.write_text(new_id)
    return new_id


DEVICE_ID = get_or_create_device_id()

# After an update the update script creates the marker file ".updated". On the
# next start the agent reads it, reports "updated: true" to the backend (so the
# dashboard can confirm the update as successful) and deletes it.
UPDATED_MARKER = Path(__file__).resolve().parent / ".updated"


def _consume_update_marker() -> bool:
    try:
        if UPDATED_MARKER.exists():
            UPDATED_MARKER.unlink()
            return True
    except Exception:
        pass
    return False


_JUST_UPDATED = _consume_update_marker()

# Own agent version (from version.txt next to this script), so the dashboard
# can detect "outdated" agents.
def _read_agent_version() -> str:
    try:
        return (Path(__file__).resolve().parent / "version.txt").read_text(encoding="utf-8").strip() or "unknown"
    except Exception:
        return "unknown"


AGENT_VERSION = _read_agent_version()


def _read_agent_code_hash() -> str:
    """
    Checksum of our own source code.

    version.txt is regularly forgotten during development. If it still holds
    the same number, the backend considers an ancient agent up to date and
    never sends an update - which is exactly why the patch handlers were
    missing on the clients recently, even though agent.py in the project was
    long newer. The checksum, by contrast, tells the truth about the code that
    is really running.
    """
    try:
        import hashlib
        data = Path(__file__).resolve().read_bytes()
        return hashlib.sha256(data).hexdigest()[:16]
    except Exception:
        return ""


AGENT_CODE_HASH = _read_agent_code_hash()

# The Socket.IO client through which all communication runs.
# Create ONE fixed event loop and set it as current BEFORE the socketio client
# is created. Reason: 'sio' is built at import time; if main() were later
# started via asyncio.run(), everything would run on a DIFFERENT loop
# -> "Future attached to a different loop". We run main() below explicitly on
# exactly this loop (run_until_complete).
try:
    _AGENT_LOOP = asyncio.get_event_loop()
    if _AGENT_LOOP.is_closed():
        raise RuntimeError("closed")
except RuntimeError:
    _AGENT_LOOP = asyncio.new_event_loop()
asyncio.set_event_loop(_AGENT_LOOP)

# reconnection=False: we control reconnecting OURSELVES (see main()).
# Otherwise the internal auto-reconnection and our loop fight each other
# -> errors "Already connected" and "Future attached to a different loop",
# because two connection life cycles overlap.
sio = socketio.AsyncClient(reconnection=False)


# ==========================================================================
# END-TO-END ENCRYPTION + TLS PINNING  (counterpart: backend app/security.py)
# --------------------------------------------------------------------------
# * With the server's PUBLIC key (E2E_SERVER_KEY in .env - built into new
#   installers, otherwise fetched once and then pinned) every message to and
#   from the backend is encrypted with AES-256-GCM (P-256 ECDH + HKDF). The
#   agent token is sent only encrypted. Works over plain http://, behind
#   reverse proxies and Cloudflare - they only see ciphertext.
# * If the backend offers its own TLS port (TLS_PORT/TLS_PIN), the agent uses it
#   with certificate pinning; if that port is unreachable it falls back to
#   BACKEND_URL (still end-to-end encrypted).
# * Once a key is pinned, the agent NEVER falls back to unencrypted.
# ==========================================================================
try:
    from cryptography.hazmat.primitives import hashes as _c_hashes, serialization as _c_ser
    from cryptography.hazmat.primitives.asymmetric import ec as _c_ec
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM as _C_AESGCM
    from cryptography.hazmat.primitives.kdf.hkdf import HKDF as _C_HKDF
    _E2E_LIB = True
except Exception as _e:                                       # pragma: no cover
    _E2E_LIB = False
    _E2E_LIB_ERR = f"{type(_e).__name__}: {_e}"

_ENV_FILE = Path(__file__).resolve().parent / ".env"
E2E_SERVER_KEY = (os.getenv("E2E_SERVER_KEY") or "").strip()
TLS_PIN = (os.getenv("TLS_PIN") or "").strip().lower()
try:
    TLS_PORT = int(os.getenv("TLS_PORT") or 0)
except ValueError:
    TLS_PORT = 0
_E2E = {"ch": None, "tls_bad_until": 0.0, "mode": "plain", "key_refused": 0}
_e2e_inner = contextvars.ContextVar("e2e_inner", default=False)
_E2E_INFO = b"bytera-e2e-v1|"
_E2E_WINDOW = 4096


def _env_store(values: dict) -> None:
    """Set KEY=value lines in the agent .env (atomic)."""
    try:
        lines = _ENV_FILE.read_text(encoding="utf-8").splitlines() if _ENV_FILE.exists() else []
        done = set()
        for i, ln in enumerate(lines):
            k = ln.split("=", 1)[0].strip()
            if k in values:
                lines[i] = f"{k}={values[k]}"
                done.add(k)
        lines += [f"{k}={v}" for k, v in values.items() if k not in done]
        tmp = _ENV_FILE.with_suffix(".tmp")
        tmp.write_text("\n".join(lines) + "\n", encoding="utf-8")
        os.replace(tmp, _ENV_FILE)
    except Exception as e:
        _print(f"[e2e] could not write .env: {e}")


def _e2e_kid(key_b64: str) -> str:
    import base64 as _b64
    import hashlib as _hl
    return _hl.sha256(_b64.b64decode(key_b64 + "=" * (-len(key_b64) % 4))).hexdigest()[:16]


class _E2EChan:
    def __init__(self, k_send, k_recv, p_send, p_recv, first_send=0):
        self._s, self._r = _C_AESGCM(k_send), _C_AESGCM(k_recv)
        self._ps, self._pr = p_send, p_recv
        self._cs, self._hi, self._seen = first_send, -1, set()
        self._lock = threading.Lock()

    def seal(self, data: bytes, aad: bytes = b"") -> bytes:
        import struct as _st
        with self._lock:
            n = self._ps + _st.pack(">Q", self._cs)
            self._cs += 1
        return n + self._s.encrypt(n, data, aad or None)

    def open(self, blob: bytes, aad: bytes = b"") -> bytes:
        import struct as _st
        if len(blob) < 28 or blob[:4] != self._pr:
            raise ValueError("bad message")
        ctr = _st.unpack(">Q", blob[4:12])[0]
        with self._lock:
            if ctr in self._seen or ctr <= self._hi - _E2E_WINDOW:
                raise ValueError("replayed message")
            data = self._r.decrypt(blob[:12], blob[12:], aad or None)
            self._seen.add(ctr)
            if ctr > self._hi:
                self._hi = ctr
                if len(self._seen) > 2 * _E2E_WINDOW:
                    self._seen = {c for c in self._seen if c > self._hi - _E2E_WINDOW}
        return data


def _e2e_new_channel() -> "tuple[_E2EChan, bytes, bytes, str]":
    """Fresh ephemeral key -> (channel, own public key, salt, kid)."""
    import base64 as _b64
    srv = _b64.b64decode(E2E_SERVER_KEY + "=" * (-len(E2E_SERVER_KEY) % 4))
    kid = _e2e_kid(E2E_SERVER_KEY)
    eph = _c_ec.generate_private_key(_c_ec.SECP256R1())
    salt = os.urandom(16)
    shared = eph.exchange(_c_ec.ECDH(), _c_ec.EllipticCurvePublicKey.from_encoded_point(_c_ec.SECP256R1(), srv))
    okm = _C_HKDF(algorithm=_c_hashes.SHA256(), length=64, salt=salt, info=_E2E_INFO + kid.encode()).derive(shared)
    ch = _E2EChan(okm[:32], okm[32:], b"c2s\x00", b"s2c\x00")
    epk = eph.public_key().public_bytes(_c_ser.Encoding.X962, _c_ser.PublicFormat.UncompressedPoint)
    return ch, epk, salt, kid


def _e2e_pack(event: str, args: list) -> bytes:
    import json as _js
    import struct as _st
    blobs = []

    def walk(v):
        if isinstance(v, (bytes, bytearray, memoryview)):
            blobs.append(bytes(v))
            return {"\u0000b": len(blobs) - 1}
        if isinstance(v, dict):
            return {k: walk(x) for k, x in v.items()}
        if isinstance(v, (list, tuple)):
            return [walk(x) for x in v]
        return v
    head = _js.dumps({"e": event, "a": walk(list(args)), "b": [len(b) for b in blobs]},
                     separators=(",", ":"), default=str).encode()
    return _st.pack(">I", len(head)) + head + b"".join(blobs)


def _e2e_unpack(data: bytes):
    import json as _js
    import struct as _st
    hl = _st.unpack(">I", data[:4])[0]
    head = _js.loads(data[4:4 + hl])
    blobs, pos = [], 4 + hl
    for n in head.get("b") or []:
        blobs.append(data[pos:pos + n])
        pos += n

    def walk(v):
        if isinstance(v, dict):
            if len(v) == 1 and "\u0000b" in v:
                return blobs[v["\u0000b"]]
            return {k: walk(x) for k, x in v.items()}
        if isinstance(v, list):
            return [walk(x) for x in v]
        return v
    return str(head["e"]), walk(head.get("a") or [])


# ---------------------------------------------------------------------------
# Own agent key (backend: app/agentkeys.py)
# ---------------------------------------------------------------------------
# After registration the backend hands out a device-specific key and replaces
# it regularly. It lives in ".agent-key" next to agent.py and is only ever sent
# inside the end-to-end encrypted handshake / over pinned TLS - the shared
# AGENT_TOKEN is then only needed for the very first contact.
_KEY_FILE = Path(__file__).resolve().parent / ".agent-key"


def _agent_key() -> str:
    try:
        return _KEY_FILE.read_text(encoding="utf-8").strip()
    except Exception:
        return ""


def _auth_inner() -> dict:
    d = {"token": AGENT_TOKEN, "ts": time.time()}
    k = _agent_key()
    if k:
        d["cid"], d["key"] = DEVICE_ID, k
    return d


def _e2e_auth() -> "tuple[dict, _E2EChan]":
    import base64 as _b64
    import json as _js
    ch, epk, salt, kid = _e2e_new_channel()
    box = ch.seal(_js.dumps(_auth_inner()).encode(), aad=b"auth")
    return ({"e2e": {"v": 1, "kid": kid, "epk": _b64.b64encode(epk).decode(),
                     "n": _b64.b64encode(salt).decode(), "t": _b64.b64encode(box).decode()}}, ch)


def _e2e_learn(info: dict, how: str) -> bool:
    """Take over the server key (first contact) and TLS data. Returns True if the key is new."""
    global E2E_SERVER_KEY, TLS_PIN, TLS_PORT
    key = str(info.get("key") or "").strip()
    new_key = bool(key) and not E2E_SERVER_KEY
    vals = {}
    if new_key:
        E2E_SERVER_KEY = key
        vals["E2E_SERVER_KEY"] = key
        _print(f"[e2e] server key learned ({how}) - from now on everything is end-to-end encrypted "
               f"(key id {_e2e_kid(key)})")
    pin = str(info.get("tls_pin") or "").strip().lower()
    try:
        port = int(info.get("tls_port") or 0)
    except ValueError:
        port = 0
    if pin and (not TLS_PIN or how == "encrypted channel"):
        if pin != TLS_PIN:
            TLS_PIN = pin
            vals["TLS_PIN"] = pin
    if port != TLS_PORT and (how == "encrypted channel" or not TLS_PORT):
        TLS_PORT = port
        vals["TLS_PORT"] = str(port)
    if vals:
        _env_store(vals)
        _node_cfg_sync()
    return new_key


def _node_cfg_sync() -> None:
    """An installed node gets the same pinned key / TLS data (used from its next start)."""
    try:
        f = NODE_DIR / "node.json"
        if not f.is_file() or not _E2E_LIB:
            return
        import json as _js
        cfg = _js.loads(f.read_text(encoding="utf-8"))
        want = {"e2e_key": E2E_SERVER_KEY, "tls_pin": TLS_PIN, "tls_port": TLS_PORT}
        if any(cfg.get(k) != v for k, v in want.items()):
            cfg.update(want)
            f.write_text(_js.dumps(cfg), encoding="utf-8")
            _print("[e2e] node configuration updated (encryption active from the next node start)")
    except Exception as e:
        _print(f"[e2e] node configuration not updated: {e}")


def _e2e_fetch_info() -> "dict | None":
    """First contact without a built-in key: ask the backend for its PUBLIC key."""
    import json as _js
    import urllib.request
    try:
        with urllib.request.urlopen(BACKEND_URL.rstrip("/") + "/api/security/info", timeout=20) as r:
            return _js.loads(r.read() or b"{}")
    except Exception as e:
        _print(f"[e2e] server key not available yet ({e}) - connecting without encryption for now")
        return None


def _e2e_ensure_lib() -> None:
    """Older installations lack 'cryptography' - install it once in the background."""
    if _E2E_LIB:
        return

    def run():
        try:
            _print(f"[e2e] 'cryptography' missing ({_E2E_LIB_ERR}) - installing it for encryption …")
            r = subprocess.run([sys.executable, "-m", "pip", "install", "--quiet", "cryptography"],
                               capture_output=True, text=True, timeout=900)
            if r.returncode == 0:
                _print("[e2e] 'cryptography' installed - encryption is active after the next agent restart")
            else:
                _print(f"[e2e] pip failed: {(r.stderr or r.stdout)[-300:]}")
        except Exception as e:
            _print(f"[e2e] pip failed: {e}")
    threading.Thread(target=run, name="e2e-pip", daemon=True).start()


# --- wrap emit / incoming events -----------------------------------------
_raw_emit = sio.emit
_raw_trigger = sio._trigger_event


async def _e2e_emit(event, data=None, namespace=None, callback=None):
    ch = _E2E["ch"]
    if ch is not None and namespace == "/agent" and event != "x":
        args = [] if data is None else (list(data) if isinstance(data, tuple) else [data])
        return await _raw_emit("x", ch.seal(_e2e_pack(event, args)), namespace=namespace, callback=callback)
    return await _raw_emit(event, data, namespace=namespace, callback=callback)


async def _e2e_trigger(event, namespace, *args):
    if (_E2E["ch"] is not None and namespace == "/agent" and not _e2e_inner.get()
            and event not in ("connect", "disconnect", "connect_error", "x", "__disconnect_final")):
        _print(f"[e2e] unencrypted event '{event}' dropped (injection?)")
        return None
    return await _raw_trigger(event, namespace, *args)


sio.emit = _e2e_emit
sio._trigger_event = _e2e_trigger


@sio.on("x", namespace="/agent")
async def _e2e_in(data):
    ch = _E2E["ch"]
    if ch is None or not isinstance(data, (bytes, bytearray)):
        return None
    try:
        event, args = _e2e_unpack(ch.open(bytes(data)))
    except Exception as e:
        _print(f"[e2e] message rejected: {e}")
        return None
    tok = _e2e_inner.set(True)
    try:
        return await _raw_trigger(event, "/agent", *args)
    finally:
        _e2e_inner.reset(tok)


@sio.on("e2e-offer", namespace="/agent")
async def _on_e2e_offer(info):
    """Plain connection + the server offers its key -> learn it and reconnect encrypted."""
    if _E2E["ch"] is not None or not _E2E_LIB or E2E_SERVER_KEY:
        return
    if _e2e_learn(info or {}, "first contact"):
        _print("[e2e] reconnecting encrypted …")
        asyncio.get_running_loop().call_later(2, lambda: asyncio.ensure_future(sio.disconnect()))


@sio.on("security", namespace="/agent")
async def _on_security(info):
    """Encrypted: TLS port + certificate fingerprint of the backend."""
    old = (TLS_PORT, TLS_PIN)
    _e2e_learn(info or {}, "encrypted channel")
    if (TLS_PORT, TLS_PIN) != old and TLS_PORT and _E2E["mode"] == "e2e":
        _print(f"[e2e] backend offers TLS on port {TLS_PORT} - used from the next connection")


def _connect_plan() -> "list[tuple[str, str]]":
    """[(url, 'tls'|'plain'), ...] - own TLS port first (pinned), then BACKEND_URL."""
    from urllib.parse import urlparse
    plan = []
    if E2E_SERVER_KEY and _E2E_LIB and TLS_PORT and TLS_PIN and time.time() > _E2E["tls_bad_until"]:
        u = urlparse(BACKEND_URL)
        if u.scheme == "http" and u.hostname:
            host = f"[{u.hostname}]" if ":" in u.hostname else u.hostname
            plan.append((f"https://{host}:{TLS_PORT}", "tls"))
    plan.append((BACKEND_URL, "plain"))
    return plan


async def _set_transport(kind: str) -> None:
    """Pinned TLS session for the own TLS port, normal session otherwise."""
    import aiohttp
    eio = sio.eio
    if eio.http is not None and not eio.http.closed:
        try:
            await eio.http.close()
        except Exception:
            pass
    eio.http = None
    eio.external_http = False
    if kind == "tls":
        eio.http = aiohttp.ClientSession(connector=aiohttp.TCPConnector(ssl=aiohttp.Fingerprint(bytes.fromhex(TLS_PIN))))


async def _sio_connect_secure() -> None:
    """Connect: encrypted when possible, pinned TLS when possible, never silently weaker."""
    if not E2E_SERVER_KEY and _E2E_LIB:
        info = await asyncio.get_running_loop().run_in_executor(None, _e2e_fetch_info)
        if info and info.get("key"):
            _e2e_learn(info, "first contact")
    last_err = None
    for url, kind in _connect_plan():
        if E2E_SERVER_KEY and _E2E_LIB:
            auth, ch = _e2e_auth()
            _E2E["ch"] = ch
        else:
            auth, ch = {"token": AGENT_TOKEN}, None
            if kind == "tls":
                auth = _auth_inner()      # pinned TLS: own key is protected in transit
            _E2E["ch"] = None
        try:
            await _set_transport(kind)
            _print(f"[agent] connecting to {url} (namespace /agent, "
                   f"{'end-to-end encrypted' if ch else 'NOT encrypted'}{', pinned TLS' if kind == 'tls' else ''})")
            await sio.connect(url, auth=auth, namespaces=["/agent"], wait_timeout=30,
                              transports=["websocket"] if kind == "tls" else None)
            _E2E["mode"] = "e2e" if ch else "plain"
            return
        except Exception as e:
            last_err = e
            _E2E["ch"] = None
            if "unknown server key" in repr(e):
                _E2E["key_refused"] += 1
                _print("[e2e] the backend has a DIFFERENT key than the one pinned here. For safety the agent "
                       "does not accept it automatically. If the server was reinstalled, remove E2E_SERVER_KEY/"
                       "TLS_PIN from the agent .env (or reinstall the agent).")
            if kind == "tls":
                _E2E["tls_bad_until"] = time.time() + 3600
                _print(f"[e2e] TLS port not usable ({type(e).__name__}: unreachable or certificate fingerprint "
                       f"does not match) - using {BACKEND_URL}, still end-to-end encrypted")
                try:
                    await sio.disconnect()
                except Exception:
                    pass
                continue
            raise
    if last_err:
        raise last_err


# Every HTTP request of the agent gets an own User-Agent. Python's default
# ("Python-urllib/3.x") is refused with "403 Forbidden" by many reverse
# proxies/WAFs in front of the backend (Cloudflare tunnel/Browser Integrity
# Check, nginx bot rules, NAS reverse proxies) - the socket connection still
# worked, but node installation and driver downloads failed with 403.
def _install_agent_user_agent() -> None:
    try:
        import urllib.request as _ur
        opener = _ur.build_opener()
        opener.addheaders = [("User-Agent", f"Mozilla/5.0 (compatible; BYTERA-RMM-Agent/{globals().get('AGENT_VERSION', '')})"),
                             ("Accept", "*/*")]
        _ur.install_opener(opener)
    except Exception:
        pass


_install_agent_user_agent()


def _http_error_text(e) -> str:
    """'HTTP 403: <reason from the server>' instead of the bare 'Forbidden' -
    tells apart a wrong agent token (backend) from a blocking proxy."""
    detail = ""
    try:
        body = e.read(4096).decode("utf-8", "replace")
        try:
            import json as _js
            detail = str(_js.loads(body).get("detail") or "")
        except Exception:
            detail = "refused by a proxy/firewall in front of the backend" if "<html" in body.lower() else body[:160]
    except Exception:
        pass
    return f"HTTP {getattr(e, 'code', '?')}: {detail or getattr(e, 'reason', '')}"


def _backend_fetch(path: str, timeout: int = 120, limit: int = 64 * 1024 * 1024) -> bytes:
    """GET a backend file with the agent token - end-to-end encrypted when possible."""
    import base64 as _b64
    import json as _js
    import urllib.request
    if E2E_SERVER_KEY and _E2E_LIB:
        ch, epk, salt, kid = _e2e_new_channel()
        req = {"m": "GET", "p": path, "h": {"X-Agent-Token": AGENT_TOKEN}, "ts": time.time()}
        body = b"BXE1" + bytes.fromhex(kid) + epk + salt + ch.seal(_js.dumps(req).encode(), aad=b"req")
        import urllib.error
        r = urllib.request.Request(BACKEND_URL.rstrip("/") + "/api/e2e", data=body, method="POST",
                                   headers={"Content-Type": "application/octet-stream"})
        try:
            with urllib.request.urlopen(r, timeout=timeout) as resp:
                out = _js.loads(ch.open(resp.read(), aad=b"resp"))
        except urllib.error.HTTPError as e:
            raise RuntimeError(_http_error_text(e)) from None
        if int(out.get("s") or 0) != 200:
            _d = ""
            try:
                _d = str(_js.loads(_b64.b64decode(out.get("b") or "")).get("detail") or "")
            except Exception:
                pass
            raise RuntimeError(f"HTTP {out.get('s')}{': ' + _d if _d else ''}")
        data = _b64.b64decode(out.get("b") or "")
    else:
        import urllib.error
        r = urllib.request.Request(BACKEND_URL.rstrip("/") + path, headers={"X-Agent-Token": AGENT_TOKEN})
        try:
            with urllib.request.urlopen(r, timeout=timeout) as resp:
                data = resp.read(limit + 1)
        except urllib.error.HTTPError as e:
            raise RuntimeError(_http_error_text(e)) from None
    if len(data) > limit:
        raise RuntimeError("download unexpectedly large")
    return data

# Set as soon as the backend has CONFIRMED our registration
# ('register-ack'). As long as it is not set, the agent stays silent -
# so it does not occupy server capacity that another agent currently
# needs for its own registration.
_REGISTERED = asyncio.Event()

# So that not all agents knock at the same moment (typical after a server
# restart), each agent delays its FIRST attempt by a fixed span derived from
# its own device ID. Fixed instead of random, so the order stays stable across
# restarts and the agents do not keep getting in each other's way.
CONNECT_SPREAD_S = max(0, int(os.getenv("AGENT_CONNECT_SPREAD_S", "30") or 30))


def get_local_ip() -> str | None:
    """Determines our own local IP address (see the explanation in network_scan.py in the backend)."""
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("8.8.8.8", 80))
        return s.getsockname()[0]
    except Exception:
        return None
    finally:
        s.close()


# --------------------------------------------------------------
# Connection setup & registration
# --------------------------------------------------------------

def _detect_device_type():
    """
    Best-effort detection of whether this machine is a VM, an LXC container or
    physical hardware. Result: "vm" | "lxc" | "ct" | "physical" | None
    ("ct" = any other container: Docker, Podman, systemd-nspawn, OpenVZ …)
    (None = unknown, then NOTHING is changed on the backend).
    This way the edit dialog automatically preselects the correct device type
    instead of wrongly defaulting to "Physical device".
    """
    try:
        sysname = platform.system().lower()
        if sysname == "linux":
            # 1) systemd-detect-virt is the most reliable source.
            try:
                out = subprocess.run(["systemd-detect-virt"], capture_output=True,
                                     text=True, timeout=5).stdout.strip().lower()
                if out and out != "none":
                    if out in ("lxc", "lxc-libvirt"):
                        return "lxc"
                    if out in ("docker", "podman", "openvz", "systemd-nspawn", "rkt", "pouch", "container-other"):
                        return "ct"
                    return "vm"
                if out == "none":
                    return "physical"
            except Exception:
                pass
            # 2) container markers (PID 1 environment / /run files)
            try:
                env = Path("/proc/1/environ").read_bytes()
                marker = Path("/run/systemd/container")
                kind = marker.read_text(errors="ignore").strip() if marker.exists() else ""
                if b"container=lxc" in env or kind.startswith("lxc"):
                    return "lxc"
                if kind or b"container=" in env:
                    return "ct"
            except Exception:
                pass
            if Path("/.dockerenv").exists() or Path("/run/.containerenv").exists():
                return "ct"
            # 3) CPU hypervisor flag + DMI product name
            try:
                if "hypervisor" in Path("/proc/cpuinfo").read_text(errors="ignore"):
                    return "vm"
            except Exception:
                pass
            try:
                prod = Path("/sys/class/dmi/id/product_name").read_text(errors="ignore").lower()
                if any(k in prod for k in ("kvm", "qemu", "vmware", "virtualbox", "virtual machine", "hyper-v")):
                    return "vm"
                if prod.strip():
                    return "physical"
            except Exception:
                pass
            return None
        if sysname == "darwin":
            return "vm" if _sysctl("kern.hv_vmm_present") == "1" else "physical"
        if sysname == "windows":
            # Query manufacturer/model - match typical VM signatures.
            try:
                out = subprocess.run(
                    ["wmic", "computersystem", "get", "manufacturer,model"],
                    capture_output=True, text=True, timeout=10).stdout.lower()
                if any(k in out for k in ("vmware", "virtualbox", "qemu", "kvm", "virtual machine", "xen", "parallels")):
                    return "vm"
                if out.strip():
                    return "physical"
            except Exception:
                pass
            return None
    except Exception:
        pass
    return None


DETECTED_DEVICE_TYPE = _detect_device_type()


# SMBIOS chassis types (DMI / Win32_SystemEnclosure)
_CHASSIS_LAPTOP = {8, 9, 10, 11, 12, 14, 18, 21, 30, 31, 32}
_CHASSIS_DESKTOP = {3, 4, 5, 6, 7, 13, 15, 16, 24, 34, 35, 36}
_CHASSIS_SERVER = {17, 22, 23, 25, 28, 29}


def _detect_device_kind():
    """
    Kind of device for the icon in the dashboard (same icons as the topology map):
    "laptop" | "pc" | "server" | "hypervisor" | "vm" | "lxc" | "ct" | "docker" | None.
    Best effort - the user can override the icon in the edit dialog.
    """
    try:
        sysname = platform.system().lower()
        if sysname == "linux":
            virt = ""
            try:
                virt = subprocess.run(["systemd-detect-virt"], capture_output=True,
                                      text=True, timeout=5).stdout.strip().lower()
            except Exception:
                pass
            if virt in ("docker", "podman") or Path("/.dockerenv").exists() or Path("/run/.containerenv").exists():
                return "docker"
            if Path("/usr/bin/pveversion").exists() or Path("/etc/pve").is_dir():
                return "hypervisor"                       # Proxmox VE host
            if DETECTED_DEVICE_TYPE in ("vm", "lxc", "ct"):
                return DETECTED_DEVICE_TYPE
        elif DETECTED_DEVICE_TYPE == "vm":
            return "vm"
        try:
            if psutil.sensors_battery() is not None:
                return "laptop"
        except Exception:
            pass
        chassis = set()
        if sysname == "linux":
            try:
                chassis = {int(Path("/sys/class/dmi/id/chassis_type").read_text().strip())}
            except Exception:
                pass
        elif sysname == "windows":
            try:
                out = subprocess.run(
                    ["powershell", "-NoProfile", "-NonInteractive", "-Command",
                     "(Get-CimInstance Win32_SystemEnclosure).ChassisTypes -join ','"],
                    capture_output=True, text=True, timeout=20,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)).stdout
                chassis = {int(x) for x in out.replace(",", " ").split() if x.strip().isdigit()}
            except Exception:
                pass
        if chassis & _CHASSIS_LAPTOP:
            return "laptop"
        if chassis & _CHASSIS_SERVER:
            return "server"
        if sysname == "windows":
            try:
                if "server" in (platform.win32_edition() or "").lower() or "server" in platform.release().lower():
                    return "server"
            except Exception:
                pass
            return "pc"
        if sysname == "darwin":
            return "laptop" if "book" in _sysctl("hw.model").lower() else "pc"
        if chassis & _CHASSIS_DESKTOP:
            # a desktop chassis without a graphical session manager is used as a server
            gui = any(Path(p).exists() for p in ("/usr/bin/gnome-shell", "/usr/bin/plasmashell",
                      "/usr/bin/xfce4-session", "/usr/sbin/lightdm", "/usr/sbin/gdm3", "/usr/sbin/sddm", "/usr/bin/cinnamon"))
            return "pc" if gui else "server"
        return "server"
    except Exception:
        return None


DETECTED_DEVICE_KIND = _detect_device_kind()


def _read_and_clear_last_crash():
    """
    Reads last_crash.txt (written by the crash guard in __main__), deletes the
    file and returns its (truncated) content - reported to the backend during
    registration and shown to the user there.
    """
    try:
        path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "last_crash.txt")
        if not os.path.isfile(path):
            return None
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            content = f.read().strip()
        try:
            os.remove(path)
        except OSError:
            pass
        return content[-4000:] if content else None
    except Exception:
        return None


@sio.event(namespace="/agent")
async def connect():
    """Called automatically as soon as the connection to the backend is up."""
    global _JUST_UPDATED
    _print(f"[agent] {_at('log_connected', url=BACKEND_URL, name=DEVICE_NAME, id=DEVICE_ID)}")
    await sio.emit(
        "register",
        {
            "id": DEVICE_ID,
            "hostname": DEVICE_NAME,
            "platform": platform.system(),       # "Windows" or "Linux"
            "arch": platform.machine(),           # e.g. "AMD64", "x86_64"
            "release": OS_RELEASE,                # e.g. "Ubuntu 22.04" / "Windows 11"
            "ip": get_local_ip(),
            "quarantine": bool(_quar_load().get("active")),
            # The networks this device is attached to - for site-to-site.
            # Without this the backend would have to guess the network (so far:
            # a blanket /24). With a /16 or /22, parts of the network were then
            # missing from the routes, and the user could not reach some of the
            # devices - with no discernible reason.
            "subnets": get_local_subnets(),
            "enrollment_token": ENROLLMENT_TOKEN,  # only relevant the first time
            "updated": _JUST_UPDATED,              # true = just came out of an update
            "agent_version": AGENT_VERSION,        # own version (for the "outdated" hint)
            "agent_code_hash": AGENT_CODE_HASH,     # checksum of the running code
            # Trait of this build: does the agent know the screen helper
            # for Windows session 0? This shows in the dashboard immediately
            # whether the client is really running the new file - a version
            # number alone did not reliably show that recently.
            "screen_helper": True,
            # Is a remote session currently running? After a reconnect this lets
            # the backend know whether the stream continues or must be restarted.
            "screen_active": bool(_screen_stream.get("active")),
            "screen_flow": 1,                      # knows ACK flow control
            "multiuser_select": IS_WINDOWS,
            "registry": IS_WINDOWS,
            "wu_auto": wu_auto_status() if IS_WINDOWS else {"supported": False},
            # Announce patch capability unprompted. This way the backend does
            # not have to send a ping first to know whether a patch job on this
            # client makes sense at all.
            "patch_protocol": PATCH_PROTOCOL,
            "patch_sources": _patch_sources(),
            "device_type": DETECTED_DEVICE_TYPE,   # "vm"/"lxc"/"ct"/"physical"/None (auto-detection)
            "device_kind": DETECTED_DEVICE_KIND,   # icon: laptop/pc/server/hypervisor/vm/lxc/docker
            "last_crash": _read_and_clear_last_crash(),  # traceback of the last crash (if any)
            "agent_keys": 1,                       # understands own, rotating keys (agent-key)
        },
        namespace="/agent",
    )
    if _JUST_UPDATED:
        _print(f"[agent] {_at('log_update_sent')}")
        _JUST_UPDATED = False  # report only once, not on every reconnect


@sio.on("agent-key", namespace="/agent")
async def on_agent_key(data=None):
    """New own key from the backend: store it FIRST, then confirm it. Until the
    confirmation arrives the backend also accepts the previous key."""
    global AGENT_TOKEN
    import hashlib as _hl
    key = str((data or {}).get("key") or "").strip()
    if not key:
        return
    try:
        tmp = _KEY_FILE.with_suffix(".tmp")
        tmp.write_text(key, encoding="utf-8")
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        os.replace(tmp, _KEY_FILE)
    except Exception as e:
        _print(f"[agent] could not store the agent key: {e}")
        return
    tok = str((data or {}).get("token") or "").strip()
    if tok and tok != AGENT_TOKEN:          # old example token -> the server's real one
        _env_store({"AGENT_TOKEN": tok})
        AGENT_TOKEN = tok
    hint = _hl.sha256(("bytera-agent-key:" + key).encode()).hexdigest()[:16]
    await sio.emit("agent-key-ack", {"id": DEVICE_ID, "hint": hint}, namespace="/agent")


@sio.on("register-ack", namespace="/agent")
async def on_register_ack(data=None):
    """
    The backend has processed our registration - successfully OR NOT.

    Only after a SUCCESSFUL registration do we send heartbeats. Before that,
    every heartbeat would be nothing but extra load on a server that is
    currently taking on all the other agents in turn.

    CHANGED (2026-09-20): Previously this only did '_REGISTERED.set()' - the
    acknowledgement was believed unchecked. But the backend also sent ok=True
    when the registration had in fact failed. Result: the agent happily kept
    running and reported heartbeats while there was no client record in the
    dashboard at all. Exactly the picture of "installs cleanly, never shows up".

    Now the content is evaluated. On a failure the agent says clearly WHY and
    registers again after a short pause - the most common cause (server under
    load right now) resolves itself.
    """
    data = data or {}
    if data.get("ok", True):
        _REGISTERED.set()
        _print("[agent] Registration confirmed by the server - starting heartbeats")
        try:                                   # reports from while we were offline
            asyncio.ensure_future(_offline_queue_flush())
        except Exception:
            pass
        # Marker for the update script: "the new version has arrived at the
        # server" (health check, otherwise rollback to the old version).
        try:
            (Path(__file__).resolve().parent / ".connected").write_text(str(int(time.time())), encoding="utf-8")
        except Exception:
            pass
        await _report_update_failure()
        # USB guard: fetch the configuration (only answers if the "usbguard"
        # module is active on the backend - otherwise the monitor stays off).
        try:
            await sio.emit("usb-config-get", {"id": DEVICE_ID}, namespace="/agent")
        except Exception:
            pass
        return

    _REGISTERED.clear()
    reason = data.get("reason") or "no reason given"
    _print(f"[agent] REGISTRATION REJECTED: {reason}. "
           f"This device therefore does NOT appear in the dashboard. "
           f"Retrying in 15 seconds.")
    await asyncio.sleep(15)
    try:
        await connect()          # sends the same 'register' again
    except Exception as e:
        _print(f"[agent] Re-registration failed: {e!r}")


@sio.event(namespace="/agent")
async def disconnect():
    """Connection gone -> pause heartbeats until we are registered again."""
    _REGISTERED.clear()


@sio.event(namespace="/agent")
async def connect_error(data):
    _print(f"[agent] Connection error to {BACKEND_URL}: {data!r} "
           f"(check: reachable? TLS certificate valid? does the proxy forward /socket.io?)")


# --------------------------------------------------------------
# Regular metrics (heartbeat)
# --------------------------------------------------------------

# Marker for the network throughput calculation (difference between two measurements)
_last_net = {"ts": None, "bytes_sent": 0, "bytes_recv": 0}


# ------------------------------------------------------------------
# Extended hardware / telemetry collection
# ------------------------------------------------------------------
# All extra values are BEST-EFFORT: if a sensor/module is missing on a
# platform, the value is simply omitted instead of raising an error.
# Static info (CPU/RAM/GPU model) is determined once and cached, dynamic
# values (temp, clock, IO, ping) each cycle.

_static_hw_cache = None            # info determined once, unchanging
_last_diskio = {"ts": None, "read": 0, "write": 0}
_ping_targets = {"google": "8.8.8.8", "cloudflare": "1.1.1.1"}


def _safe(fn, default=None):
    try:
        return fn()
    except Exception:
        return default


def _cpu_model() -> str:
    # Determine the CPU name across platforms.
    if IS_WINDOWS:
        # platform.processor() only returns the identifier ("AMD64 Family 25 ...").
        # The real marketing name is in the registry - without a subprocess/window.
        try:
            import winreg
            k = winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE,
                               r"HARDWARE\DESCRIPTION\System\CentralProcessor\0")
            name = winreg.QueryValueEx(k, "ProcessorNameString")[0]
            winreg.CloseKey(k)
            if name and name.strip():
                return name.strip()
        except Exception:
            pass
        # Fallback: WMI name (hidden window via _run).
        txt = _safe(lambda: _run(["powershell", "-NoProfile", "-Command",
                                  "(Get-CimInstance Win32_Processor).Name"], timeout=6).stdout) or ""
        for line in txt.splitlines():
            if line.strip():
                return line.strip()
        return _safe(lambda: __import__("platform").processor()) or "unknown"
    elif IS_MACOS:
        return _sysctl("machdep.cpu.brand_string") or "unknown"          # "Apple M3 Pro"
    else:
        info = _safe(lambda: open("/proc/cpuinfo").read()) or ""
        for line in info.splitlines():
            if "model name" in line:
                return line.split(":", 1)[1].strip()
    return _safe(lambda: __import__("platform").processor()) or "unknown"


def _gpu_models() -> list:
    # GPU names best effort. On Linux via lspci, on Windows via WMI/cim.
    out = []
    if IS_WINDOWS:
        txt = _safe(lambda: _run(
            ["powershell", "-NoProfile", "-Command",
             "Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name"],
            capture_output=True, text=True, timeout=6).stdout) or ""
        out = [l.strip() for l in txt.splitlines() if l.strip()]
    elif IS_MACOS:
        txt = _safe(lambda: _run(["/usr/sbin/system_profiler", "-json", "SPDisplaysDataType"], timeout=20).stdout) or ""
        for g in (_safe(lambda: json.loads(txt)) or {}).get("SPDisplaysDataType") or []:
            if g.get("sppci_model"):
                out.append(str(g["sppci_model"]))
    else:
        txt = _safe(lambda: _run(["lspci"], capture_output=True, text=True, timeout=6).stdout) or ""
        for line in txt.splitlines():
            low = line.lower()
            if "vga compatible" in low or "3d controller" in low or " display " in low:
                out.append(line.split(":", 2)[-1].strip())
    return out[:4]


def _ram_modules() -> list:
    # RAM sticks (vendor/size/clock) best effort.
    mods = []
    if IS_WINDOWS:
        txt = _safe(lambda: _run(
            ["powershell", "-NoProfile", "-Command",
             "Get-CimInstance Win32_PhysicalMemory | ForEach-Object { \"$($_.Manufacturer)|$($_.Capacity)|$($_.Speed)|$($_.PartNumber)\" }"],
            capture_output=True, text=True, timeout=6).stdout) or ""
        for line in txt.splitlines():
            p = line.strip().split("|")
            if len(p) >= 3 and p[1].isdigit():
                vendor = (p[0] or "").strip()
                part = (p[3].strip() if len(p) > 3 else "")
                # Manufacturer is "Unknown"/empty on many sticks -> then use the
                # part number as a more meaningful name.
                if not vendor or vendor.lower() in ("unknown", "n/a", "0"):
                    vendor = part or vendor or "?"
                mods.append({"vendor": vendor, "size": int(p[1]),
                             "speed": _safe(lambda: int(p[2])) or 0,
                             "part": part})
    elif IS_MACOS:
        size = _safe(lambda: int(_sysctl("hw.memsize"))) or 0             # soldered: one block
        if size:
            mods.append({"vendor": "Apple", "size": size, "speed": 0, "part": ""})
    else:
        # dmidecode usually needs root; only use it if available.
        txt = _safe(lambda: _run(["dmidecode", "-t", "memory"],
                    capture_output=True, text=True, timeout=6).stdout) or ""
        cur = {}
        for line in txt.splitlines():
            s = line.strip()
            if s.startswith("Size:") and "No Module" not in s:
                cur = {"raw_size": s.split(":", 1)[1].strip()}
            elif s.startswith("Manufacturer:") and cur:
                cur["vendor"] = s.split(":", 1)[1].strip()
            elif s.startswith("Speed:") and cur:
                cur["speed_str"] = s.split(":", 1)[1].strip()
                mods.append({"vendor": cur.get("vendor", "?"),
                             "size_str": cur.get("raw_size", "?"),
                             "speed_str": cur.get("speed_str", "?")})
                cur = {}
    return mods[:8]


def _mac_and_interfaces() -> dict:
    """
    Determines the primary MAC address and a list of the network interfaces
    (name, MAC, IPv4). Purely informational for the client panels.
    """
    result = {"mac": None, "interfaces": []}
    try:
        import uuid as _uuid
        node = _uuid.getnode()
        # getnode() sets a bit on a random fallback -> then unclear.
        mac = ":".join(f"{(node >> ele) & 0xff:02x}" for ele in range(40, -8, -8))
        result["mac"] = mac
    except Exception:
        pass
    try:
        addrs = psutil.net_if_addrs()
        for name, entries in addrs.items():
            nic = {"name": name, "mac": None, "ipv4": None}
            for e in entries:
                fam = getattr(e, "family", None)
                famname = getattr(fam, "name", str(fam))
                if famname in ("AF_LINK", "AF_PACKET") or (hasattr(__import__("socket"), "AF_LINK") and fam == __import__("socket").AF_LINK):
                    nic["mac"] = e.address
                elif fam == __import__("socket").AF_INET:
                    nic["ipv4"] = e.address
            if nic["ipv4"] or nic["mac"]:
                result["interfaces"].append(nic)
        # Prefer taking the primary MAC from the interface with the default IP.
        primary_ip = get_local_ip()
        for nic in result["interfaces"]:
            if nic["ipv4"] == primary_ip and nic["mac"]:
                result["mac"] = nic["mac"]
                break
    except Exception:
        pass
    return result


def _static_hardware() -> dict:
    global _static_hw_cache
    if _static_hw_cache is not None:
        return _static_hw_cache
    plat = __import__("platform")
    net = _mac_and_interfaces()
    info = {
        "cpuModel": _cpu_model(),
        "arch": _safe(lambda: plat.machine()) or "",
        "gpuModels": _gpu_models(),
        "ramModules": _ram_modules(),
        "cpuMaxFreq": _safe(lambda: round(psutil.cpu_freq().max)) if _safe(lambda: psutil.cpu_freq()) else None,
        "mac": net.get("mac"),
        "interfaces": net.get("interfaces", []),
        "hostname": DEVICE_NAME,
    }
    _static_hw_cache = info
    return info


def _cpu_temp() -> float | None:
    temps = _safe(lambda: psutil.sensors_temperatures())
    if temps:
        # Prefer CPU-related sensors, otherwise the first available one.
        for key in ("coretemp", "k10temp", "cpu_thermal", "acpitz", "zenpower"):
            if key in temps and temps[key]:
                return round(temps[key][0].current, 1)
        for arr in temps.values():
            if arr:
                return round(arr[0].current, 1)
    if IS_WINDOWS:
        # Windows: psutil cannot read temperatures -> WMI thermal zone (tenths
        # of a Kelvin). Expensive -> only every 30 s (TTL cache). For a real CPU
        # temperature on AMD/Intel desktops also LibreHardwareMonitor (see _win_hw_sensors).
        return _ttl("cputemp_win", 30, _cpu_temp_windows)
    # Linux fallback: hwmon directly (k10temp/coretemp provide Tctl/Package here).
    hw_temps, _ = _read_hwmon()
    for pref in ("tctl", "tdie", "package", "cpu"):
        for name, v in hw_temps.items():
            if pref in name.lower():
                return v
    return next(iter(hw_temps.values()), None)


def _cpu_temp_windows() -> float | None:
    txt = _safe(lambda: _run(
        ["powershell", "-NoProfile", "-Command",
         "(Get-CimInstance -Namespace root/wmi -ClassName MSAcpi_ThermalZoneTemperature "
         "-ErrorAction SilentlyContinue | Select-Object -ExpandProperty CurrentTemperature "
         "| Measure-Object -Maximum).Maximum"],
        capture_output=True, text=True, timeout=6).stdout) or ""
    v = _safe(lambda: int(txt.strip()))
    if v and v > 0:
        return round(v / 10.0 - 273.15, 1)   # tenths of a Kelvin -> °C
    return None


def _read_hwmon():
    """Linux fallback: read temperatures & fans directly from /sys/class/hwmon
    (if psutil.sensors_* returns nothing, e.g. without an lm-sensors config).
    Returns (temps{name:°C}, fans{name:rpm})."""
    import glob as _glob
    temps, fans = {}, {}
    for hw in _glob.glob("/sys/class/hwmon/hwmon*"):
        name = _safe(lambda hw=hw: open(hw + "/name").read().strip()) or os.path.basename(hw)
        for tf in _glob.glob(hw + "/temp*_input"):
            v = _safe(lambda tf=tf: int(open(tf).read().strip()))
            if v is None:
                continue
            lp = tf.replace("_input", "_label")
            lbl = _safe(lambda lp=lp: open(lp).read().strip()) or os.path.basename(tf).replace("_input", "")
            temps[f"{name}: {lbl}"] = round(v / 1000.0, 1)
        for ff in _glob.glob(hw + "/fan*_input"):
            v = _safe(lambda ff=ff: int(open(ff).read().strip()))
            if v is None:
                continue
            fans[f"{name}: {os.path.basename(ff).replace('_input', '')}"] = int(v)
    return temps, fans


def _all_temps() -> dict:
    """All temperature sensors as {name: °C}. psutil first, then hwmon fallback."""
    out = {}
    temps = _safe(lambda: psutil.sensors_temperatures()) or {}
    for chip, arr in temps.items():
        for i, s in enumerate(arr):
            label = (s.label or f"{chip} {i}").strip()
            name = f"{chip}: {label}" if label and label.lower() not in chip.lower() else chip
            if s.current is not None:
                out[name] = round(s.current, 1)
    if not out and not IS_WINDOWS:
        hw_temps, _ = _read_hwmon()
        out.update(hw_temps)
    return out


def _all_fans() -> dict:
    """All fans as {name: rpm}. psutil first, then hwmon fallback."""
    out = {}
    fans = _safe(lambda: psutil.sensors_fans()) or {}
    for chip, arr in fans.items():
        for i, f in enumerate(arr):
            label = (f.label or f"{chip} {i}").strip()
            if f.current is not None:
                out[label] = int(f.current)
    if not out and not IS_WINDOWS:
        _, hw_fans = _read_hwmon()
        out.update(hw_fans)
    return out


def _fan_speed() -> int | None:
    fans = _safe(lambda: psutil.sensors_fans())
    if not fans:
        # Linux fallback from hwmon
        if not IS_WINDOWS:
            _, hw_fans = _read_hwmon()
            if hw_fans:
                return int(next(iter(hw_fans.values())))
        return None
    for arr in fans.values():
        if arr:
            return int(arr[0].current)
    return None


def _gpus() -> list:
    """GPU telemetry via nvidia-smi (if present): name, utilization %,
    VRAM used/total, temperature, power draw. Works across platforms when
    NVIDIA drivers are installed."""
    txt = _safe(lambda: _run(
        ["nvidia-smi",
         "--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw",
         "--format=csv,noheader,nounits"],
        capture_output=True, text=True, timeout=4).stdout)
    if not txt:
        return []
    gpus = []
    for line in txt.strip().splitlines():
        parts = [p.strip() for p in line.split(",")]
        if len(parts) < 6:
            continue
        def _f(x):
            try: return float(x)
            except Exception: return None
        gpus.append({
            "name": parts[0],
            "load": _f(parts[1]),                                  # %
            "memUsed": int(_f(parts[2]) * 1024 * 1024) if _f(parts[2]) is not None else None,  # MiB->Bytes
            "memTotal": int(_f(parts[3]) * 1024 * 1024) if _f(parts[3]) is not None else None,
            "temp": _f(parts[4]),                                  # °C
            "power": _f(parts[5]),                                 # W
        })
    return gpus[:4]


def _amd_gpus_sysfs() -> list:
    """AMD GPU telemetry via sysfs (Linux, amdgpu driver): utilization,
    temperature, power draw, VRAM. No external tools needed."""
    if IS_WINDOWS:
        return []
    import glob as _glob
    gpus = []
    for card in sorted(_glob.glob("/sys/class/drm/card[0-9]")):
        dev = card + "/device"
        busy = _safe(lambda dev=dev: int(open(dev + "/gpu_busy_percent").read().strip()))
        if busy is None:
            continue   # no amdgpu sensor -> skip
        temp = power = None
        for hw in _glob.glob(dev + "/hwmon/hwmon*"):
            t = _safe(lambda hw=hw: int(open(hw + "/temp1_input").read().strip()))
            if t is not None:
                temp = round(t / 1000.0, 1)
            p = _safe(lambda hw=hw: int(open(hw + "/power1_average").read().strip()))
            if p is not None:
                power = round(p / 1_000_000.0, 1)
        mem_total = _safe(lambda dev=dev: int(open(dev + "/mem_info_vram_total").read().strip()))
        mem_used = _safe(lambda dev=dev: int(open(dev + "/mem_info_vram_used").read().strip()))
        name = _safe(lambda dev=dev: open(dev + "/product_name").read().strip()) or "AMD GPU"
        gpus.append({"name": name, "load": float(busy), "temp": temp, "power": power,
                     "memUsed": mem_used, "memTotal": mem_total})
    return gpus[:4]


def _win_hw_sensors() -> dict:
    """Windows: read sensors (CPU temp, fans, package power, GPU from AMD/NVIDIA/
    Intel) via LibreHardwareMonitor or OpenHardwareMonitor - the most reliable
    source for these values on Windows. Requirement: one of the tools is
    running. Without it, Windows technically cannot provide CPU temperature,
    fans and power draw (psutil does not support Windows sensors). Returns
    (only keys that exist): cpuTemp, temps{}, fans{}, powerWatts, gpus[]."""
    if not IS_WINDOWS:
        return {}
    data = None
    for ns in ("root/LibreHardwareMonitor", "root/OpenHardwareMonitor"):
        txt = _safe(lambda ns=ns: _run(
            ["powershell", "-NoProfile", "-Command",
             f"Get-CimInstance -Namespace {ns} -ClassName Sensor -ErrorAction SilentlyContinue | "
             "Select-Object Name,SensorType,Value,Identifier,Parent | ConvertTo-Json -Compress"],
            timeout=8).stdout)
        if txt and txt.strip():
            try:
                parsed = json.loads(txt)
                data = parsed if isinstance(parsed, list) else [parsed]
                if data:
                    break
            except Exception:
                data = None
    if not data:
        return {}

    temps, fans = {}, {}
    gpu_acc = {}
    cpu_temp_candidates = {}
    pkg_power = None

    for s in data:
        st = (s.get("SensorType") or "").lower()
        nm = (s.get("Name") or "").strip()
        val = s.get("Value")
        ident = (s.get("Identifier") or "").lower()
        parent = (s.get("Parent") or ident).lower()
        if val is None:
            continue
        try: val = round(float(val), 1)
        except Exception: continue

        is_gpu = "gpu" in ident or "gpu" in parent
        if st == "temperature":
            temps[nm] = val
            if is_gpu:
                gpu_acc.setdefault(parent, {})["temp"] = val
            elif "cpu" in ident or "core" in nm.lower() or "tctl" in nm.lower() or "package" in nm.lower():
                cpu_temp_candidates[nm] = val
        elif st == "fan":
            fans[nm] = int(val)
        elif st == "power":
            if is_gpu:
                gpu_acc.setdefault(parent, {})["power"] = val
            elif "package" in nm.lower() or "cpu" in nm.lower() or "total" in nm.lower():
                pkg_power = max(pkg_power or 0, val)
        elif st == "load":
            if is_gpu and ("core" in nm.lower() or "gpu" in nm.lower()):
                gpu_acc.setdefault(parent, {}).setdefault("load", val)
        elif st in ("smalldata", "data"):
            low = nm.lower()
            if is_gpu and "memory" in low:
                g = gpu_acc.setdefault(parent, {})
                if "used" in low: g["memUsed"] = int(val * 1024 * 1024)
                elif "total" in low: g["memTotal"] = int(val * 1024 * 1024)

    out = {}
    if temps: out["temps"] = temps
    if fans: out["fans"] = fans
    if pkg_power is not None: out["powerWatts"] = pkg_power
    if cpu_temp_candidates:
        pick = None
        for key in ("tctl", "tdie", "cpu package", "core (tctl", "cpu total"):
            for nm, v in cpu_temp_candidates.items():
                if key in nm.lower(): pick = v; break
            if pick is not None: break
        if pick is None:
            pick = round(sum(cpu_temp_candidates.values()) / len(cpu_temp_candidates), 1)
        out["cpuTemp"] = pick
    gpus = []
    for parent, g in gpu_acc.items():
        name = parent.split("/")[-2] if "/" in parent else "GPU"
        gpus.append({"name": name.upper(), "load": g.get("load"), "temp": g.get("temp"),
                     "power": g.get("power"), "memUsed": g.get("memUsed"), "memTotal": g.get("memTotal")})
    if gpus: out["gpus"] = gpus
    return out


def _battery() -> dict | None:
    b = _safe(lambda: psutil.sensors_battery())
    if not b:
        return None
    return {"percent": round(b.percent, 1),
            "plugged": bool(b.power_plugged),
            "secsleft": (b.secsleft if b.secsleft not in (None, psutil.POWER_TIME_UNLIMITED, psutil.POWER_TIME_UNKNOWN) else None)}


def _power_watts() -> float | None:
    # Instantaneous power draw (W), best effort. Two sources (Linux):
    #  1) RAPL energy counters of ALL packages (intel-rapl:0, :1, ...) -> dJ/dt.
    #  2) hwmon power*_input (microwatts, instantaneous) as a fallback.
    if IS_WINDOWS:
        return None
    import glob as _glob
    # (1) RAPL: only the package zones (intel-rapl:N), not the sub-domains :N:M.
    pkgs = sorted(p for p in _glob.glob("/sys/class/powercap/intel-rapl:*/energy_uj")
                  if p.count(":") == 1)
    total_uj = 0
    found = False
    for path in pkgs:
        uj = _safe(lambda p=path: int(open(p).read().strip()))
        if uj is not None:
            total_uj += uj
            found = True
    if found:
        now = time.time()
        prev = getattr(_power_watts, "_prev", None)
        _power_watts._prev = (now, total_uj)
        if prev:
            dt = now - prev[0]
            dj = (total_uj - prev[1]) / 1_000_000.0
            if dt > 0 and dj >= 0:
                return round(dj / dt, 1)
        # no dt yet on the first call -> fall back to hwmon
    # (2) hwmon instantaneous power (microwatts).
    watts = 0.0
    any_hw = False
    for path in _glob.glob("/sys/class/hwmon/hwmon*/power*_input"):
        uw = _safe(lambda p=path: int(open(p).read().strip()))
        if uw:
            watts += uw / 1_000_000.0
            any_hw = True
    if any_hw:
        return round(watts, 1)
    return None


def _disk_io_speed() -> dict:
    # Derive read/write rate (bytes/s) from the total counters.
    io = _safe(lambda: psutil.disk_io_counters())
    if not io:
        return {}
    now = time.time()
    res = {}
    if _last_diskio["ts"] is not None:
        dt = now - _last_diskio["ts"]
        if dt > 0:
            res["diskRead"] = round((io.read_bytes - _last_diskio["read"]) / dt)
            res["diskWrite"] = round((io.write_bytes - _last_diskio["write"]) / dt)
    _last_diskio["ts"] = now
    _last_diskio["read"] = io.read_bytes
    _last_diskio["write"] = io.write_bytes
    return res


def _ping_ms(host: str) -> float | None:
    # A single ping via the system tool. Multilingual parsing
    # (time=/Zeit=/tiempo=/temps=) with average and number fallbacks.
    param = "-n" if IS_WINDOWS else "-c"
    timeout_param = "-w" if IS_WINDOWS else "-W"
    tval = "1000" if IS_WINDOWS or IS_MACOS else "1"                      # milliseconds there, seconds on Linux
    try:
        r = _run(["ping", param, "1", timeout_param, tval, host], timeout=4, errors="ignore")
        out = (r.stdout or "").lower()
        import re as _re
        m = _re.search(r"(?:time|zeit|tiempo|temps|tempo|czas)[=<]\s*([\d.,]+)\s*ms", out)
        if not m:
            m = _re.search(r"(?:average|mittelwert|moyenne|promedio|media)\s*[=:]\s*([\d.,]+)\s*ms", out)
        if not m:
            m = _re.search(r"[=<]\s*([\d.,]+)\s*ms", out)   # last resort
        if m:
            return round(float(m.group(1).replace(",", ".")), 1)
    except Exception:
        return None
    return None


def collect_extended_metrics() -> dict:
    """Extra telemetry (hardware, temperatures, IO, ping). All best effort;
    missing sensors simply do not appear in the result."""
    ext = {}
    ext.update(_static_hardware())          # cpuModel, gpuModels, ramModules, ...

    freq = _safe(lambda: psutil.cpu_freq())
    if freq:
        ext["cpuFreq"] = round(freq.current)
    # Clock per core. Windows usually returns only one value -> mirror it onto
    # all cores so the panel shows data (approximation).
    per = _safe(lambda: psutil.cpu_freq(percpu=True))
    if per and len(per) > 1:
        ext["cpuFreqPerCore"] = [round(f.current) for f in per]
    elif freq:
        n = _safe(lambda: psutil.cpu_count(logical=True)) or 0
        if n:
            ext["cpuFreqPerCore"] = [round(freq.current)] * n

    # Load average: native on Linux; on Windows our own EWMA estimator
    # (psutil.getloadavg is only emulated there and 0 at first). Set in
    # collect_metrics; here only for non-Windows from psutil.
    if not IS_WINDOWS:
        la = _safe(lambda: psutil.getloadavg())
        if la:
            ext["load1"], ext["load5"], ext["load15"] = [round(x, 2) for x in la]

    ext["procCount"] = _safe(lambda: len(psutil.pids())) or 0

    for name, fn in (("cpuTemp", _cpu_temp), ("fanSpeed", _fan_speed)):
        v = fn()
        if v is not None:
            ext[name] = v
    # All temperature/fan sensors (Linux via psutil).
    temps = _all_temps()
    if temps:
        ext["temps"] = temps
    fans = _all_fans()
    if fans:
        ext["fans"] = fans
    # GPU telemetry: nvidia-smi (expensive, every 15 s) or AMD sysfs (Linux, cheap).
    gpus = _ttl("gpus", 15, _gpus) or _amd_gpus_sysfs()
    if gpus:
        ext["gpus"] = gpus

    # Windows sensors via LibreHardwareMonitor/OpenHardwareMonitor (CPU temp,
    # fans, package power, AMD/NVIDIA GPU). Every 10 s (WMI call). Supplements
    # or overrides the fields above if nothing came from there.
    if IS_WINDOWS:
        hw = _ttl("winhw", 10, _win_hw_sensors)
        if hw:
            if hw.get("temps"): ext["temps"] = {**ext.get("temps", {}), **hw["temps"]}
            if hw.get("fans"): ext["fans"] = {**ext.get("fans", {}), **hw["fans"]}
            if "cpuTemp" not in ext and hw.get("cpuTemp") is not None: ext["cpuTemp"] = hw["cpuTemp"]
            if "fanSpeed" not in ext and hw.get("fans"):
                ext["fanSpeed"] = next(iter(hw["fans"].values()))
            if "powerWatts" not in ext and hw.get("powerWatts") is not None: ext["powerWatts"] = hw["powerWatts"]
            if not ext.get("gpus") and hw.get("gpus"): ext["gpus"] = hw["gpus"]

    bat = _battery()
    if bat:
        ext["battery"] = bat
    pw = _power_watts()
    if pw is not None:
        ext["powerWatts"] = pw

    ext.update(_disk_io_speed())            # diskRead, diskWrite (bytes/s)

    # Ping targets (network quality) - starts one ping process per target, so
    # only measure every 15 s (reuse the last value in between).
    def _measure_pings():
        out = {}
        for label, host in _ping_targets.items():
            v = _ping_ms(host)
            if v is not None:
                out[label] = v
        return out
    pings = _ttl("pings", 15, _measure_pings)
    if pings:
        ext["ping"] = pings

    return ext


def get_local_subnets() -> list:
    """
    Determines the IPv4 networks this device is attached to.

    Example: address 192.168.178.79 with mask 255.255.255.0 gives
    "192.168.178.0/24".

    Loopback (127.x), automatic addresses (169.254.x) and the tunnel networks
    themselves are omitted - the latter would create a route to themselves.
    """
    out = []
    try:
        import ipaddress as _ip
        for name, addrs in psutil.net_if_addrs().items():
            for a in addrs:
                if getattr(a, "family", None) != socket.AF_INET:
                    continue
                ip, mask = a.address, getattr(a, "netmask", None)
                if not ip or not mask:
                    continue
                if ip.startswith("127.") or ip.startswith("169.254."):
                    continue
                try:
                    net = _ip.ip_network(f"{ip}/{mask}", strict=False)
                except ValueError:
                    continue
                # A /32 is not a network but a single address.
                if net.prefixlen >= 31:
                    continue
                text = str(net)
                if text not in out:
                    out.append(text)
    except Exception as e:
        _print(f"[agent] Could not determine networks: {e}")
    return out[:8]


def collect_metrics() -> dict:
    """
    Collects the current system metrics. Runs in a background thread
    (see heartbeat_loop) because psutil.cpu_percent() briefly "blocks"
    (it measures the load over a small time window).
    """
    # Measure total CPU load AND per core in one go (percpu splits the 0.5s
    # window across all cores; the total is their mean).
    per_core = psutil.cpu_percent(interval=0.5, percpu=True) or []
    cpu_percent = round(sum(per_core) / len(per_core)) if per_core else psutil.cpu_percent()
    memory = psutil.virtual_memory()
    # Swap / paging memory (on Linux the "swap partition/file", on Windows the
    # page file). swap_memory() exists on both systems.
    try:
        swap = psutil.swap_memory()
        swap_used = int(swap.used)
        swap_total = int(swap.total)
    except Exception:
        swap_used = 0
        swap_total = 0
    # macOS: "/" is only the read-only system volume, the data lies on its own one
    disk_path = "C:\\" if IS_WINDOWS else "/System/Volumes/Data" if IS_MACOS and os.path.isdir("/System/Volumes/Data") else "/"
    disk = psutil.disk_usage(disk_path)

    # --- compute network throughput ---
    # psutil returns total counters (bytes since system start). The throughput
    # is the difference from the last measurement divided by the elapsed time.
    net = psutil.net_io_counters()
    now = time.time()
    net_in_per_s = 0.0
    net_out_per_s = 0.0
    if _last_net["ts"] is not None:
        elapsed = now - _last_net["ts"]
        if elapsed > 0:
            net_in_per_s = (net.bytes_recv - _last_net["bytes_recv"]) / elapsed
            net_out_per_s = (net.bytes_sent - _last_net["bytes_sent"]) / elapsed
    _last_net["ts"] = now
    _last_net["bytes_recv"] = net.bytes_recv
    _last_net["bytes_sent"] = net.bytes_sent

    # --- All disks/partitions individually (for the disk tab in the dashboard) ---
    disks = []
    for part in psutil.disk_partitions(all=False):
        if IS_MACOS and part.mountpoint.startswith("/System/Volumes/") and part.mountpoint != "/System/Volumes/Data":
            continue                                  # helper volumes of macOS (VM, Preboot, Update …)
        try:
            usage = psutil.disk_usage(part.mountpoint)
            disks.append({
                "device": part.device,
                "mountpoint": part.mountpoint,
                "used": usage.used,
                "total": usage.total,
            })
        except (PermissionError, OSError):
            continue  # e.g. skip CD drives that are not ready

    base = {
        "cpuLoad": round(cpu_percent),
        "cpuPerCore": [round(x) for x in per_core],           # load per core (%)
        "cpuCores": psutil.cpu_count(logical=False) or 0,   # physical cores
        "cpuThreads": psutil.cpu_count(logical=True) or 0,  # logical cores (threads)
        "memUsed": memory.total - memory.available,
        "memTotal": memory.total,
        "memAvailable": memory.available,   # free/available RAM
        "memCached": int(getattr(memory, "cached", 0) or 0),     # cache (Linux)
        "memBuffers": int(getattr(memory, "buffers", 0) or 0),   # buffers (Linux)
        "swapUsed": swap_used,               # used swap/page memory (bytes)
        "swapTotal": swap_total,             # total swap/page memory (bytes)
        "diskUsed": disk.used,
        "diskTotal": disk.total,
        "disks": disks,
        "netIn": round(net_in_per_s),      # bytes per second received
        "netOut": round(net_out_per_s),    # bytes per second sent
        "uptime": int(time.time() - psutil.boot_time()),
    }
    # Estimate load average on Windows ourselves (EWMA from CPU load * core
    # count), since there is no real load average there.
    if IS_WINDOWS:
        try:
            ncpu = psutil.cpu_count(logical=True) or 1
            inst = (cpu_percent / 100.0) * ncpu
            g = collect_metrics
            prev = getattr(g, "_load", None) or {"1": inst, "5": inst, "15": inst}
            import math as _math
            a1, a5, a15 = _math.exp(-5/60), _math.exp(-5/300), _math.exp(-5/900)
            nl = {"1": prev["1"]*a1 + inst*(1-a1),
                  "5": prev["5"]*a5 + inst*(1-a5),
                  "15": prev["15"]*a15 + inst*(1-a15)}
            g._load = nl
            base["load1"] = round(nl["1"], 2)
            base["load5"] = round(nl["5"], 2)
            base["load15"] = round(nl["15"], 2)
        except Exception:
            pass
    # Append extended telemetry (best effort, must never disturb the heartbeat).
    try:
        base.update(collect_extended_metrics())
    except Exception:
        pass
    return base


async def heartbeat_loop():
    """Runs permanently in the background and sends metrics every 5 seconds."""
    loop = asyncio.get_event_loop()
    while True:
        # Only send if the connection is up AND the registration is confirmed.
        # Both together prevent a freshly connected agent from interfering with
        # the server while it is onboarding other agents.
        if sio.connected and _REGISTERED.is_set():
            try:
                # collect_metrics() briefly blocks -> run it in a thread so the
                # rest of the program (e.g. incoming commands) does not wait
                metrics = await loop.run_in_executor(None, collect_metrics)
                await sio.emit("heartbeat", {"id": DEVICE_ID, "metrics": metrics}, namespace="/agent")
            except Exception as e:
                _print(f"[agent] {_at('log_metrics_failed', err=e)}")
        # Small random jitter in the cadence: without it the heartbeats of all
        # agents keep arriving on the same second and create regular load spikes
        # instead of a steady baseline load.
        await asyncio.sleep(5 + random.uniform(0, 1.5))


# --------------------------------------------------------------
# Remote commands: run shell commands (terminal app in the dashboard)
# --------------------------------------------------------------

# Per terminal session (= one terminal window in the dashboard) we remember the
# current working directory, so that "cd" & co. persist across several commands
# - exactly like in a real shell.
_terminal_sessions: dict[str, dict] = {}
_terminal_sessions_lock = threading.Lock()


def _session_cwd(session_id: str | None) -> str | None:
    """Current working directory of a terminal session (creates it if needed)."""
    if not session_id:
        return None
    with _terminal_sessions_lock:
        sess = _terminal_sessions.setdefault(session_id, {"cwd": os.getcwd()})
        cwd = sess.get("cwd")
    if not cwd or not os.path.isdir(cwd):
        cwd = os.getcwd()
    return cwd


def _update_session_cwd(session_id: str | None, new_cwd: str) -> None:
    """Stores the new working directory after a command (if it changed)."""
    if not session_id or not new_cwd:
        return
    with _terminal_sessions_lock:
        _terminal_sessions.setdefault(session_id, {})["cwd"] = new_cwd


def _run_shell_command(command: str, session_id: str | None = None,
                       shell: str = "auto", elevated: bool = False) -> tuple[str, str, int]:
    """
    Runs a shell command and returns (stdout, stderr, exit_code).

    shell:    'cmd' | 'powershell' | 'auto' (auto = cmd on Windows, sh on POSIX)
    elevated: True -> run as Administrator on Windows (UAC elevation).

    If a session_id is set, the command runs in the remembered working
    directory of that terminal session, and a directory possibly changed via
    "cd" is carried over to the next command.
    """
    start_cwd = _session_cwd(session_id)
    cwd_file = None
    script_file = None
    is_win = os.name == "nt"
    use_ps = (shell == "powershell")
    try:
        fd, cwd_file = tempfile.mkstemp(prefix="rmm_cwd_")
        os.close(fd)

        # Windows + Administrator: dedicated elevation path (UAC).
        if is_win and elevated:
            return _run_elevated_windows(command, start_cwd, use_ps)

        if is_win and use_ps:
            # Run PowerShell robustly: -EncodedCommand (Base64/UTF-16LE) bypasses
            # ExecutionPolicy, quoting AND encoding problems that, with
            # "-File script.ps1" on locked-down/localized machines, cause
            # commands like 'irm' to appear "not found". We wrap the user command,
            # append exit-code and CWD output, and set the console output
            # explicitly to UTF-8.
            ps_script = (
                "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\r\n"
                + (f'Set-Location -LiteralPath "{start_cwd}"\r\n' if start_cwd else "")
                + command + "\r\n"
                + "$__rmm_rc = $LASTEXITCODE; if ($null -eq $__rmm_rc) { $__rmm_rc = 0 }\r\n"
                + f'(Get-Location).Path | Out-File -Encoding utf8 -FilePath "{cwd_file}"\r\n'
                + "exit $__rmm_rc\r\n"
            )
            encoded = base64.b64encode(ps_script.encode("utf-16-le")).decode("ascii")
            argv = ["powershell", "-NoProfile", "-NonInteractive",
                    "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded]
        elif is_win:
            # cmd: temporary .bat.
            fd, script_file = tempfile.mkstemp(prefix="rmm_cmd_", suffix=".bat")
            os.close(fd)
            with open(script_file, "w", encoding="utf-8") as f:
                f.write("@echo off\r\n")
                f.write(command + "\r\n")
                f.write('set "__rmm_rc=%ERRORLEVEL%"\r\n')
                f.write(f'cd > "{cwd_file}"\r\n')
                f.write("exit /b %__rmm_rc%\r\n")
            argv = ["cmd", "/c", script_file]
        else:
            # POSIX: sh -c with a wrapper that writes out the PWD after the command.
            wrapper = (
                f"{command}\n"
                f"__rmm_rc=$?\n"
                f"printf '%s' \"$PWD\" > '{cwd_file}' 2>/dev/null\n"
                f"exit $__rmm_rc\n"
            )
            argv = ["/bin/sh", "-c", wrapper]

        result = _run(
            argv,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=15,
            cwd=start_cwd if start_cwd else None,
        )

        # Adopt the new working directory (if anything changed).
        try:
            with open(cwd_file, "r", encoding="utf-8", errors="replace") as f:
                new_cwd = f.read().strip().strip('"')
            if new_cwd and os.path.isdir(new_cwd):
                _update_session_cwd(session_id, new_cwd)
        except OSError:
            pass

        return result.stdout, result.stderr, result.returncode
    except subprocess.TimeoutExpired:
        return "", "Timeout: command took too long (>15s)", 1
    except Exception as e:
        return "", str(e), 1
    finally:
        for path in (cwd_file, script_file):
            if path:
                try:
                    os.unlink(path)
                except OSError:
                    pass


def _ps_single_quote(s: str) -> str:
    """Escapes a string for PowerShell single quotes (double up '')."""
    return "'" + s.replace("'", "''") + "'"


def _run_elevated_windows(command: str, start_cwd: str | None, use_ps: bool) -> tuple[str, str, int]:
    """
    Runs a command on Windows AS ADMINISTRATOR (UAC elevation via PowerShell
    Start-Process -Verb RunAs). Since the elevated process is a separate one,
    stdout/stderr/exit code are collected via temp files.

    If the agent already runs as SYSTEM/Administrator (autostart as a service),
    NO UAC dialog appears - the elevation is then transparent.
    """
    out_file = tempfile.mkstemp(prefix="rmm_out_", suffix=".txt")[1]
    err_file = tempfile.mkstemp(prefix="rmm_err_", suffix=".txt")[1]
    rc_file = tempfile.mkstemp(prefix="rmm_rc_", suffix=".txt")[1]
    inner = tempfile.mkstemp(prefix="rmm_inner_", suffix=(".ps1" if use_ps else ".bat"))[1]
    try:
        if use_ps:
            with open(inner, "w", encoding="utf-8") as f:
                f.write("[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\r\n")
                if start_cwd:
                    f.write(f'Set-Location -LiteralPath "{start_cwd}"\r\n')
                f.write(f'& {{ {command} }} > "{out_file}" 2> "{err_file}"\r\n')
                f.write(f'$c = $LASTEXITCODE; if ($null -eq $c) {{ $c = 0 }}; $c | Out-File -Encoding ascii "{rc_file}"\r\n')
            inner_exec = f'powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{inner}"'
        else:
            with open(inner, "w", encoding="utf-8") as f:
                f.write("@echo off\r\n")
                if start_cwd:
                    f.write(f'cd /d "{start_cwd}"\r\n')
                f.write(f'call {command} > "{out_file}" 2> "{err_file}"\r\n')
                f.write(f'echo %ERRORLEVEL% > "{rc_file}"\r\n')
            inner_exec = f'cmd /c "{inner}"'

        # Start-Process -Verb RunAs raises the inner command to admin rights.
        # The launcher itself is passed as EncodedCommand so that the nested
        # quotes stay clean.
        launch_script = (
            f"$p = Start-Process -FilePath cmd.exe -ArgumentList '/c',{_ps_single_quote(inner_exec)} "
            f"-Verb RunAs -WindowStyle Hidden -PassThru -Wait; exit $p.ExitCode"
        )
        encoded = base64.b64encode(launch_script.encode("utf-16-le")).decode("ascii")
        _run(
            ["powershell", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
             "-EncodedCommand", encoded],
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=120,
        )

        def _read(p):
            try:
                with open(p, "r", encoding="utf-8", errors="replace") as f:
                    return f.read()
            except OSError:
                return ""
        stdout = _read(out_file)
        stderr = _read(err_file)
        rc_raw = _read(rc_file).strip()
        try:
            code = int(rc_raw)
        except ValueError:
            code = 0
        if not stdout and not stderr and code != 0:
            stderr = "(Elevated command failed or UAC denied.)"
        return stdout, stderr, code
    except subprocess.TimeoutExpired:
        return "", "Timeout on the elevated command (>120s)", 1
    except Exception as e:
        return "", f"Elevation failed: {e}", 1
    finally:
        for path in (out_file, err_file, rc_file, inner):
            try:
                os.unlink(path)
            except OSError:
                pass


@sio.on("exec", namespace="/agent")
async def on_exec(data):
    """Called when the backend wants to send a terminal command."""
    request_id = data.get("requestId")
    command = data.get("command", "")
    session_id = data.get("session")
    shell = data.get("shell", "auto")        # 'cmd' | 'powershell' | 'auto'
    elevated = bool(data.get("elevated", False))

    loop = asyncio.get_event_loop()
    _job_progress(request_id, detail="Command running on the device …")
    stdout, stderr, exit_code = await loop.run_in_executor(
        None, _run_shell_command, command, session_id, shell, elevated
    )

    await sio.emit(
        "exec-result",
        {"requestId": request_id, "stdout": stdout, "stderr": stderr, "code": exit_code},
        namespace="/agent",
    )


# ======================================================================
# VPN PEER  (WireGuard-compatible tunnel, client side)
# ----------------------------------------------------------------------
# Important to understand: no WireGuard runs on THIS device. Nothing is
# installed, no driver, no TUN device, no administrator rights.
#
# The actual WireGuard tunnel terminates in the backend (there in pure
# Python, see backend/app/wireguard.py). What arrives here is already
# unpacked: simple instructions like "open a TCP connection to 192.168.1.5:445
# and shuffle these bytes back and forth". The agent does this with the
# standard module 'socket' - nothing more is needed.
#
# From the point of view of the target machine on the network, the connection
# thus comes from this device. That is exactly intended: the client is the
# bridgehead into the network.
#
# Events from the backend:
#   vpn-open   {tunnel, stream, host, port}  -> open a connection
#   vpn-data   {stream, data(base64)}        -> send bytes to the target
#   vpn-close  {stream}                      -> close the connection
#   vpn-udp    {tunnel, host, port, sport, src, data}
#   vpn-ping   {tunnel, host, src, ident, seq}
#
# Responses back: vpn-open-result, vpn-data, vpn-close, vpn-udp,
# vpn-ping-result.
# ======================================================================

# How many connections may a tunnel keep open at once? The limit protects
# the device against a port scan through the tunnel tearing open thousands
# of sockets.
VPN_MAX_STREAMS = int(os.getenv("AGENT_VPN_MAX_STREAMS", "128") or 128)
# Time limit for establishing the connection to the target.
VPN_CONNECT_TIMEOUT = 8.0
# After this much inactivity a UDP mapping is cleaned up again.
VPN_UDP_IDLE = 60.0

_vpn_streams: dict[str, dict] = {}          # stream-ID -> {sock, thread, tunnel}
_vpn_streams_lock = threading.Lock()
_vpn_udp: dict[tuple, dict] = {}            # (tunnel, host, port, sport) -> mapping
_vpn_udp_lock = threading.Lock()


def _vpn_emit(event: str, payload: dict) -> None:
    """Send an event to the backend - also from a background thread."""
    try:
        asyncio.run_coroutine_threadsafe(
            sio.emit(event, payload, namespace="/agent"), _AGENT_LOOP)
    except Exception:
        pass


# ----------------------------------------------------------------------
# TCP
# ----------------------------------------------------------------------

def _vpn_reader(stream_id: str, sock: socket.socket, tunnel: str) -> None:
    """
    Reads everything that comes back from the target and sends it to the backend.

    Runs in its own thread. That is the more honest way here than asyncio:
    the sockets are ordinary, blocking sockets, and one thread per connection
    is unproblematic at the manageable counts of a tunnel - unlike hundreds of
    permanent connections.
    """
    try:
        while True:
            try:
                chunk = sock.recv(32768)
            except (OSError, socket.timeout):
                break
            if not chunk:
                break
            _vpn_emit("vpn-data", {
                "tunnel": tunnel, "stream": stream_id,
                "data": base64.b64encode(chunk).decode(),
            })
    finally:
        _vpn_drop_stream(stream_id, notify=True)


def _vpn_drop_stream(stream_id: str, notify: bool) -> None:
    with _vpn_streams_lock:
        entry = _vpn_streams.pop(stream_id, None)
    if not entry:
        return
    try:
        entry["sock"].close()
    except Exception:
        pass
    if notify:
        _vpn_emit("vpn-close", {"tunnel": entry.get("tunnel", ""),
                                "stream": stream_id})


# ---------------------------------------------------------------------------
# WireGuard VPN (module "vpn"): the backend generates the complete configuration
# (keys, address, host) and sends it here; the agent only applies it.
#   wg-join  {tunnel, peer, name, conf}   ->  wg-result {tunnel, peer, ok, error}
#   wg-leave {tunnel, name}
# Linux: wireguard-tools (wg-quick) needed. Windows: WireGuard for Windows (service).
# Same logic as modules/node/vpn/wgsys.py (compact here, the agent is a single file).
# ---------------------------------------------------------------------------
_WG_NAME = re.compile(r"^[A-Za-z0-9_=+.-]{1,15}$")


def _wg_conf_dir():
    if IS_WINDOWS:
        d = os.path.join(os.environ.get("ProgramData", r"C:\ProgramData"), "Bytera", "wireguard")
    else:
        d = "/etc/wireguard"
    os.makedirs(d, exist_ok=True)
    return d


def _wg_exe():
    if IS_WINDOWS:
        p = os.path.join(os.environ.get("ProgramFiles", r"C:\Program Files"), "WireGuard", "wireguard.exe")
        return p if os.path.exists(p) else shutil.which("wireguard.exe")
    return shutil.which("wg-quick")


def _child_env():
    """Environment for external programs (wireguard.exe, netsh, ...). An .exe built with
    PyInstaller sets its own DLL/path variables; if child processes inherit them, WireGuard
    reports "DLL not found". Hence without _MEI*/_PYI* variables and with the original PATH."""
    env = dict(os.environ)
    if getattr(sys, "frozen", False):
        for k in list(env):
            if k.startswith(("_MEI", "_PYI")):
                env.pop(k, None)
        mei = getattr(sys, "_MEIPASS", "")
        if mei and env.get("PATH"):
            env["PATH"] = os.pathsep.join(p for p in env["PATH"].split(os.pathsep) if not p.startswith(mei))
    return env


def _wg_run(cmd, timeout=90):
    k32 = None
    if IS_WINDOWS and getattr(sys, "frozen", False):
        try:
            import ctypes
            k32 = ctypes.windll.kernel32
            k32.SetDllDirectoryW(None)            # do not pass the .exe DLL search path to child processes
        except Exception:
            k32 = None
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, env=_child_env(),
                           creationflags=0x08000000 if IS_WINDOWS else 0)
        return r.returncode, (r.stdout or "") + (r.stderr or "")
    finally:
        if k32 is not None:
            try:
                k32.SetDllDirectoryW(getattr(sys, "_MEIPASS", None))
            except Exception:
                pass


def _wg_gui_dir():
    """Configuration store of the WireGuard app: files here are shown by the app in its tunnel list
    (the WireGuard manager encrypts them itself into <name>.conf.dpapi)."""
    return os.path.join(os.environ.get("ProgramFiles", r"C:\Program Files"), "WireGuard", "Data", "Configurations")


def _wg_svc_exists(name):
    """Does the WireGuard tunnel service already exist? (otherwise wireguard.exe shows a window
    "The specified service is not an installed service" on /uninstalltunnelservice and waits for OK.)"""
    code, _ = _wg_run(["sc", "query", "WireGuardTunnel$" + name], 20)
    return code == 0


def _wg_dpapi_encrypt(data, name):
    """Encrypt the configuration the same way the WireGuard app does (DPAPI, description =
    tunnel name). The agent runs as SYSTEM - like the WireGuard manager - so the app can
    read the file and shows the tunnel in its list."""
    import ctypes
    from ctypes import wintypes

    class BLOB(ctypes.Structure):
        _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_char))]
    buf = ctypes.create_string_buffer(data, len(data))
    blob_in = BLOB(len(data), ctypes.cast(buf, ctypes.POINTER(ctypes.c_char)))
    blob_out = BLOB()
    CRYPTPROTECT_UI_FORBIDDEN = 0x1
    if not ctypes.windll.crypt32.CryptProtectData(ctypes.byref(blob_in), ctypes.c_wchar_p(name), None, None, None,
                                                  CRYPTPROTECT_UI_FORBIDDEN, ctypes.byref(blob_out)):
        raise OSError(ctypes.GetLastError(), "CryptProtectData failed")
    try:
        return ctypes.string_at(blob_out.pbData, blob_out.cbData)
    finally:
        ctypes.windll.kernel32.LocalFree(blob_out.pbData)


def _wg_win_install(exe, name, conf):
    """Windows: place the tunnel in the WireGuard app's store (encrypted, so the app shows it
    in its list) and start it as a service -> visible AND active. Without an error window."""
    if _wg_svc_exists(name):
        _wg_run([exe, "/uninstalltunnelservice", name], 60)
        for _ in range(20):
            if not _wg_svc_exists(name):
                break
            time.sleep(0.5)
    d = _wg_gui_dir()
    os.makedirs(d, exist_ok=True)
    for old in (name + ".conf", name + ".conf.dpapi"):
        try:
            os.remove(os.path.join(d, old))
        except OSError:
            pass
    target = os.path.join(d, name + ".conf.dpapi")
    try:
        with open(target, "wb") as f:
            f.write(_wg_dpapi_encrypt(conf.encode("utf-8"), name))
    except Exception as e:                                       # fallback: plaintext (works, app may not show it)
        _print(f"[wg] Could not encrypt for the WireGuard app ({e}) - using plaintext")
        target = os.path.join(_wg_conf_dir(), name + ".conf")
        with open(target, "w", encoding="utf-8") as f:
            f.write(conf)
    code, out = _wg_run([exe, "/installtunnelservice", target])
    if code == 0:
        for _ in range(20):                                      # is the service really there?
            if _wg_svc_exists(name):
                break
            time.sleep(0.5)
        else:
            return 1, "The WireGuard tunnel service was not created"
    return code, out


def _wg_install():
    """Install WireGuard on the first tunnel (agent runs as root/SYSTEM)."""
    try:
        if IS_WINDOWS:
            if shutil.which("winget"):
                _wg_run(["winget", "install", "-e", "--id", "WireGuard.WireGuard", "--silent",
                         "--accept-package-agreements", "--accept-source-agreements"], 600)
        elif shutil.which("apt-get"):
            _wg_run(["apt-get", "install", "-y", "-q", "wireguard-tools"], 600)
        elif shutil.which("dnf"):
            _wg_run(["dnf", "install", "-y", "wireguard-tools"], 600)
        elif shutil.which("pacman"):
            _wg_run(["pacman", "-S", "--noconfirm", "wireguard-tools"], 600)
    except Exception:
        pass


def _wg_up(name, conf):
    exe = _wg_exe()
    if not exe:
        _wg_install()
        exe = _wg_exe()
    if not exe:
        raise RuntimeError("WireGuard missing - " + ("install WireGuard for Windows" if IS_WINDOWS
                                                  else "install the wireguard-tools package"))
    if name.startswith("rmt"):
        # Endpoint test: clean up leftovers of earlier tests (rmt*) first
        for old in os.listdir(_wg_conf_dir()):
            if old.startswith("rmt") and old.endswith(".conf") and old[:-5] != name:
                try:
                    _wg_down(old[:-5])
                except Exception:
                    pass
    path = os.path.join(_wg_conf_dir(), name + ".conf")
    with open(path, "w", encoding="utf-8") as f:
        f.write(conf)
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass
    if IS_WINDOWS:
        code, out = _wg_win_install(exe, name, conf)
    else:
        if os.path.exists("/sys/class/net/" + name):
            _wg_run(["wg-quick", "down", name], 60)
        code, out = _wg_run(["wg-quick", "up", name])
    if code != 0:
        raise RuntimeError(out.strip()[-400:] or "WireGuard error %d" % code)


def _wg_firewall(name, allow_from, add=True):
    """Allow inbound traffic from the VPN network (ping, shares, remote services of the peers).
    Windows: a firewall rule per tunnel. Linux: ufw or firewalld, if active (otherwise usually nothing to do)."""
    rule = "RMM-VPN " + name
    try:
        if IS_WINDOWS:
            _wg_run(["netsh", "advfirewall", "firewall", "delete", "rule", "name=" + rule], 30)
            if add and allow_from:
                remote = ",".join(x.strip() for x in allow_from.split(",") if x.strip())
                _wg_run(["netsh", "advfirewall", "firewall", "add", "rule", "name=" + rule, "dir=in", "action=allow",
                         "protocol=any", "remoteip=" + remote, "profile=any", "enable=yes"], 30)
            return
        if shutil.which("ufw"):
            code, out = _wg_run(["ufw", "status"], 20)
            if code == 0 and "Status: active" in out:
                _wg_run(["ufw", "--force", "delete", "allow", "in", "on", name], 20)
                if add:
                    _wg_run(["ufw", "allow", "in", "on", name], 20)
        if shutil.which("firewall-cmd"):
            code, _ = _wg_run(["firewall-cmd", "--state"], 20)
            if code == 0:
                _wg_run(["firewall-cmd", "--zone=trusted", ("--add-interface=" if add else "--remove-interface=") + name], 20)
    except Exception as e:
        _print(f"[wg] firewall {name}: {e}")


def _wg_down(name):
    _wg_firewall(name, "", add=False)
    exe = _wg_exe()
    if exe:
        if IS_WINDOWS:
            if _wg_svc_exists(name):                               # otherwise an error window from wireguard.exe
                _wg_run([exe, "/uninstalltunnelservice", name], 60)
            for old in (name + ".conf", name + ".conf.dpapi"):     # also remove it from the WireGuard app
                try:
                    os.remove(os.path.join(_wg_gui_dir(), old))
                except OSError:
                    pass
        elif os.path.exists("/sys/class/net/" + name):
            _wg_run(["wg-quick", "down", name], 60)
    try:
        os.remove(os.path.join(_wg_conf_dir(), name + ".conf"))
    except OSError:
        pass
    if IS_WINDOWS:                                                 # leftover from before the rename
        legacy = os.path.join(os.environ.get("ProgramData", r"C:\ProgramData"), "Rapalle", "wireguard")
        try:
            os.remove(os.path.join(legacy, name + ".conf"))
        except OSError:
            pass
        for d in (legacy, os.path.dirname(legacy)):
            try:
                os.rmdir(d)                                        # only if empty
            except OSError:
                pass


@sio.on("wg-join", namespace="/agent")
async def on_wg_join(payload):
    name = str(payload.get("name") or "")
    res = {"tunnel": payload.get("tunnel"), "peer": payload.get("peer"), "ok": False, "error": ""}
    try:
        if not _WG_NAME.match(name):
            raise RuntimeError("invalid tunnel name")
        await asyncio.to_thread(_wg_up, name, str(payload.get("conf") or ""))
        if payload.get("allow_from"):
            await asyncio.to_thread(_wg_firewall, name, str(payload.get("allow_from")), True)
        res["ok"] = True
        _print(f"[wg] tunnel {name} connected")
    except Exception as e:
        res["error"] = str(e)
        _print(f"[wg] Tunnel {name}: {e}")
    await sio.emit("wg-result", res, namespace="/agent")


@sio.on("wg-leave", namespace="/agent")
async def on_wg_leave(payload):
    name = str(payload.get("name") or "")
    if _WG_NAME.match(name):
        try:
            await asyncio.to_thread(_wg_down, name)
            _print(f"[wg] tunnel {name} removed")
        except Exception as e:
            _print(f"[wg] removing tunnel {name}: {e}")


@sio.on("vpn-open", namespace="/agent")
async def on_vpn_open(payload):
    """Open a new connection through the tunnel."""
    stream_id = payload.get("stream") or ""
    tunnel = payload.get("tunnel") or ""
    host = payload.get("host") or ""
    port = int(payload.get("port") or 0)
    if not stream_id or not host or not port:
        return

    with _vpn_streams_lock:
        too_many = len(_vpn_streams) >= VPN_MAX_STREAMS
    if too_many:
        _print(f"[vpn] limit of {VPN_MAX_STREAMS} connections reached - "
               f"{host}:{port} rejected")
        await sio.emit("vpn-open-result",
                       {"tunnel": tunnel, "stream": stream_id, "ok": False,
                        "error": "too many open connections"},
                       namespace="/agent")
        return

    def _connect():
        try:
            sock = socket.create_connection((host, port), VPN_CONNECT_TIMEOUT)
        except Exception as e:
            _vpn_emit("vpn-open-result", {"tunnel": tunnel, "stream": stream_id,
                                          "ok": False, "error": str(e)})
            return
        sock.settimeout(None)
        try:
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except Exception:
            pass
        reader = threading.Thread(target=_vpn_reader,
                                  args=(stream_id, sock, tunnel), daemon=True)
        with _vpn_streams_lock:
            _vpn_streams[stream_id] = {"sock": sock, "thread": reader,
                                       "tunnel": tunnel}
        _vpn_emit("vpn-open-result", {"tunnel": tunnel, "stream": stream_id,
                                      "ok": True})
        reader.start()

    # Establishing the connection blocks for up to VPN_CONNECT_TIMEOUT seconds -
    # that belongs in a thread, otherwise the whole agent stalls.
    threading.Thread(target=_connect, daemon=True).start()


@sio.on("vpn-data", namespace="/agent")
async def on_vpn_data(payload):
    """Forward bytes from the tunnel to the target."""
    stream_id = payload.get("stream") or ""
    with _vpn_streams_lock:
        entry = _vpn_streams.get(stream_id)
    if not entry:
        return
    try:
        data = base64.b64decode(payload.get("data") or "")
    except Exception:
        return
    try:
        entry["sock"].sendall(data)
    except Exception:
        _vpn_drop_stream(stream_id, notify=True)


@sio.on("vpn-close", namespace="/agent")
async def on_vpn_close(payload):
    """Close the connection (the peer in the tunnel is done)."""
    _vpn_drop_stream(payload.get("stream") or "", notify=False)


# ----------------------------------------------------------------------
# UDP
# ----------------------------------------------------------------------

def _vpn_udp_reader(key: tuple, sock: socket.socket, tunnel: str,
                    src: str, sport: int, host: str, port: int) -> None:
    """Waits for response datagrams and sends them back through the tunnel."""
    try:
        while True:
            sock.settimeout(VPN_UDP_IDLE)
            try:
                data, _addr = sock.recvfrom(65535)
            except (OSError, socket.timeout):
                break
            if not data:
                break
            _vpn_emit("vpn-udp", {
                "tunnel": tunnel,
                # 'host/port' here is the sender on the client's network,
                # 'dst/dport' the user in the tunnel.
                "host": host, "port": port,
                "dst": src, "dport": sport,
                "data": base64.b64encode(data).decode(),
            })
    finally:
        with _vpn_udp_lock:
            entry = _vpn_udp.pop(key, None)
        if entry:
            try:
                entry["sock"].close()
            except Exception:
                pass


@sio.on("vpn-udp", namespace="/agent")
async def on_vpn_udp(payload):
    """Send a UDP datagram from the tunnel (e.g. DNS)."""
    tunnel = payload.get("tunnel") or ""
    host = payload.get("host") or ""
    port = int(payload.get("port") or 0)
    src = payload.get("src") or ""
    sport = int(payload.get("sport") or 0)
    if not host or not port:
        return
    try:
        data = base64.b64decode(payload.get("data") or "")
    except Exception:
        return

    key = (tunnel, host, port, sport)
    with _vpn_udp_lock:
        entry = _vpn_udp.get(key)
        if entry is None:
            try:
                sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            except Exception as e:
                _print(f"[vpn] UDP socket failed: {e}")
                return
            entry = {"sock": sock}
            _vpn_udp[key] = entry
            threading.Thread(target=_vpn_udp_reader,
                             args=(key, sock, tunnel, src, sport, host, port),
                             daemon=True).start()
    try:
        entry["sock"].sendto(data, (host, port))
    except Exception as e:
        _print(f"[vpn] UDP to {host}:{port} failed: {e}")


# ----------------------------------------------------------------------
# ICMP (ping)
# ----------------------------------------------------------------------

@sio.on("vpn-ping", namespace="/agent")
async def on_vpn_ping(payload):
    """
    Reachability check through the tunnel.

    Building real ICMP packets requires a raw socket and thus root or
    administrator rights - which the agent deliberately does not have
    everywhere. Therefore the system tool 'ping' is used; the result
    (reachable yes/no) is enough for the response the backend generates in
    the tunnel.
    """
    tunnel = payload.get("tunnel") or ""
    host = payload.get("host") or ""
    if not host:
        return

    def _run():
        try:
            if IS_WINDOWS:
                cmd = ["ping", "-n", "1", "-w", "1500", host]
            else:
                cmd = ["ping", "-c", "1", "-W", "2", host]
            res = subprocess.run(cmd, capture_output=True, timeout=6,
                                 **_no_window_kwargs())
            ok = res.returncode == 0
        except Exception:
            ok = False
        _vpn_emit("vpn-ping-result", {
            "tunnel": tunnel, "host": host, "src": payload.get("src") or "",
            "ident": payload.get("ident") or 0, "seq": payload.get("seq") or 0,
            "payload_len": payload.get("payload_len") or 32, "ok": ok,
        })

    threading.Thread(target=_run, daemon=True).start()


# ======================================================================
# NODE (installation & supervision)
# ----------------------------------------------------------------------
# A NODE is a separate process (src/node/main.py) that runs INDEPENDENTLY of
# the agent - with its own connection to the backend and its own token. The
# agent only takes care of the surroundings:
#
#   node-install  fetch the package (ZIP) from the backend, extract to ./node/,
#                 write node.json, set it up as a service and start it
#   node-ensure   make sure the node is running and up to date
#   node-remove   stop it, remove the service, delete ./node/
#
# Service (depending on the system): systemd (Linux, root) / scheduled task
# (Windows) / launchd (macOS, root) - otherwise a detached process that the
# watchdog (node_watchdog_loop) restarts when needed.
# Without 'node-install' there is not a single line of node code on the client.
# ======================================================================

NODE_DIR = Path(os.path.dirname(os.path.abspath(__file__))) / "node"
NODE_SERVICE = "bytera-node"
NODE_TASK = "ByteraNode"
NODE_PLIST = "/Library/LaunchDaemons/net.bytera.node.plist"


def _node_installed() -> bool:
    return (NODE_DIR / "main.py").is_file() and (NODE_DIR / "node.json").is_file()


def _node_pid() -> int | None:
    try:
        pid = int((NODE_DIR / "data" / "node.pid").read_text().strip())
    except (OSError, ValueError):
        return None
    try:
        if psutil.pid_exists(pid) and "main.py" in " ".join(psutil.Process(pid).cmdline()):
            return pid
    except Exception:
        pass
    return None


def _node_hash() -> str:
    try:
        return (NODE_DIR / ".hash").read_text().strip()
    except OSError:
        return ""


def _node_mode() -> str:
    try:
        return (NODE_DIR / ".mode").read_text().strip()
    except OSError:
        return ""


def _node_download(path: str) -> bytes:
    return _backend_fetch(path, timeout=120, limit=25 * 1024 * 1024)


def _node_extract(data: bytes) -> None:
    import zipfile
    NODE_DIR.mkdir(parents=True, exist_ok=True)
    base = NODE_DIR.resolve()
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        for name in z.namelist():
            if name.endswith("/") or name == "node.json" or name.split("/")[0] in ("data", "__pycache__"):
                continue
            target = (NODE_DIR / name).resolve()
            target.relative_to(base)                    # prevents ../ in the ZIP
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(z.read(name))


def _node_run(cmd: list[str], timeout: int = 60) -> tuple[int, str]:
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        return r.returncode, (r.stdout or "") + (r.stderr or "")
    except Exception as e:
        return 1, str(e)


def _node_is_root() -> bool:
    return hasattr(os, "geteuid") and os.geteuid() == 0


def _node_start_process() -> None:
    """Detached process (survives the agent, restarted by the watchdog)."""
    kw: dict = {"cwd": str(NODE_DIR), "stdin": subprocess.DEVNULL,
                "stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL}
    if os.name == "nt":
        kw["creationflags"] = 0x00000008 | 0x00000200       # DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
    else:
        kw["start_new_session"] = True
    subprocess.Popen([sys.executable, str(NODE_DIR / "main.py")], **kw)


def _node_service_install() -> str:
    """Sets up the node as a service and starts it. Returns the operating mode."""
    py, main = sys.executable, str(NODE_DIR / "main.py")
    if sys.platform.startswith("linux") and _node_is_root() and shutil.which("systemctl") and os.path.isdir("/run/systemd/system"):
        unit = (f"[Unit]\nDescription=BYTERA RMM Node\nAfter=network-online.target docker.service\nWants=network-online.target\n\n"
                f"[Service]\nWorkingDirectory={NODE_DIR}\nExecStart={py} {main}\nRestart=always\nRestartSec=5\n\n"
                f"[Install]\nWantedBy=multi-user.target\n")
        Path(f"/etc/systemd/system/{NODE_SERVICE}.service").write_text(unit, encoding="utf-8")
        _node_run(["systemctl", "daemon-reload"])
        code, out = _node_run(["systemctl", "enable", "--now", NODE_SERVICE])
        if code == 0:
            return "systemd"
        _print(f"[node] systemd service not possible: {out.strip()[:200]}")
    elif os.name == "nt":
        code, out = _node_run(["schtasks", "/create", "/tn", NODE_TASK, "/tr", f'"{py}" "{main}"', "/sc", "onstart",
                               "/ru", "SYSTEM", "/rl", "HIGHEST", "/f"])
        if code == 0:
            _node_run(["schtasks", "/run", "/tn", NODE_TASK])
            return "task"
        _print(f"[node] scheduled task not possible: {out.strip()[:200]}")
    elif sys.platform == "darwin" and _node_is_root():
        plist = ('<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>'
                 '<key>Label</key><string>net.bytera.node</string>'
                 f'<key>ProgramArguments</key><array><string>{py}</string><string>{main}</string></array>'
                 f'<key>WorkingDirectory</key><string>{NODE_DIR}</string>'
                 '<key>RunAtLoad</key><true/><key>KeepAlive</key><true/></dict></plist>')
        Path(NODE_PLIST).write_text(plist, encoding="utf-8")
        code, _ = _node_run(["launchctl", "load", "-w", NODE_PLIST])
        if code == 0:
            return "launchd"
    _node_start_process()
    return "process"


def _node_service_remove() -> None:
    mode = _node_mode()
    if mode == "systemd":
        _node_run(["systemctl", "disable", "--now", NODE_SERVICE])
        try:
            Path(f"/etc/systemd/system/{NODE_SERVICE}.service").unlink()
        except OSError:
            pass
        _node_run(["systemctl", "daemon-reload"])
    elif mode == "task":
        _node_run(["schtasks", "/end", "/tn", NODE_TASK])
        _node_run(["schtasks", "/delete", "/tn", NODE_TASK, "/f"])
    elif mode == "launchd":
        _node_run(["launchctl", "unload", "-w", NODE_PLIST])
        try:
            Path(NODE_PLIST).unlink()
        except OSError:
            pass
    pid = _node_pid()
    if pid:
        try:
            p = psutil.Process(pid)
            p.terminate()
            p.wait(5)
        except Exception:
            try:
                psutil.Process(pid).kill()
            except Exception:
                pass


def _node_do_install(payload: dict) -> str:
    """Blocking (run in a thread): fetch package, extract, configure, start."""
    data = _node_download(str(payload.get("path") or "/api/nodes/package"))
    if NODE_DIR.exists():
        _node_service_remove()                         # cleanly stop the old version
    _node_extract(data)
    cfg = {"backend_url": BACKEND_URL, "client_id": str(payload.get("client_id") or DEVICE_ID),
           "token": str(payload.get("token") or ""),
           # encryption: the node uses the same pinned server key / TLS fingerprint as the agent
           "e2e_key": E2E_SERVER_KEY if _E2E_LIB else "", "tls_pin": TLS_PIN, "tls_port": TLS_PORT}
    cfg_file = NODE_DIR / "node.json"
    cfg_file.write_text(json.dumps(cfg), encoding="utf-8")
    try:
        os.chmod(cfg_file, 0o600)
    except OSError:
        pass
    (NODE_DIR / ".hash").write_text(str(payload.get("hash") or ""), encoding="utf-8")
    mode = _node_service_install()
    (NODE_DIR / ".mode").write_text(mode, encoding="utf-8")
    return mode


def _node_do_update(payload: dict) -> None:
    """Apply a new package (node.json and data/ stay), restart the node."""
    data = _node_download(str(payload.get("path") or "/api/nodes/package"))
    _node_service_remove()                              # reads .mode to find the old service
    _node_extract(data)
    (NODE_DIR / ".hash").write_text(str(payload.get("hash") or ""), encoding="utf-8")
    (NODE_DIR / ".mode").write_text(_node_service_install(), encoding="utf-8")


async def _node_report(op: str, ok: bool, error: str = "", **extra) -> None:
    try:
        await sio.emit("node-agent-result", {"op": op, "ok": ok, "error": error, **extra}, namespace="/agent")
    except Exception:
        pass


@sio.on("node-install", namespace="/agent")
async def on_node_install(payload):
    _print("[node] installation requested")
    try:
        mode = await asyncio.get_running_loop().run_in_executor(None, _node_do_install, payload or {})
        _print(f"[node] installed (operating mode: {mode})")
        await _node_report("install", True, mode=mode)
    except Exception as e:
        _print(f"[node] installation failed: {e}")
        await _node_report("install", False, str(e))


@sio.on("node-ensure", namespace="/agent")
async def on_node_ensure(payload):
    payload = payload or {}
    try:
        if not _node_installed():
            await _node_report("ensure", False, "Node files are missing on the client - please re-activate the node.")
            return
        loop = asyncio.get_running_loop()
        if payload.get("hash") and payload["hash"] != _node_hash():
            _print("[node] updating ...")
            await loop.run_in_executor(None, _node_do_update, payload)
        elif not _node_pid():
            await loop.run_in_executor(None, _node_start_process if _node_mode() in ("", "process") else _node_service_install)
        await _node_report("ensure", True)
    except Exception as e:
        _print(f"[node] ensure failed: {e}")
        await _node_report("ensure", False, str(e))


@sio.on("node-remove", namespace="/agent")
async def on_node_remove(payload):
    _print("[node] removal requested")
    try:
        def _remove():
            _node_service_remove()
            shutil.rmtree(NODE_DIR, ignore_errors=True)
        await asyncio.get_running_loop().run_in_executor(None, _remove)
        await _node_report("remove", True)
    except Exception as e:
        _print(f"[node] removal failed: {e}")
        await _node_report("remove", False, str(e))


async def node_watchdog_loop():
    """Restarts the node if it (without a service) is no longer running."""
    while True:
        await asyncio.sleep(60)
        try:
            if _node_installed() and _node_mode() in ("", "process") and not _node_pid():
                _print("[node] process was no longer running - restarting")
                await asyncio.get_running_loop().run_in_executor(None, _node_start_process)
        except Exception as e:
            _print(f"[node] watchdog: {e}")


# ======================================================================
# MAINTENANCE MODE / DIAGNOSTICS (agent side)
# ----------------------------------------------------------------------
# When the backend turns on maintenance mode, the agent records everything
# and uploads it regularly. This puts backend and agent output on ONE
# timeline - on a crash shortly after the connection is established that is
# exactly the decisive question: what happened on both sides in the same
# second?
#
# Recorded is everything that otherwise disappears silently:
#   * every line via log/_print (already attached to the root logger)
#   * exceptions in threads (threading.excepthook)
#   * exceptions in asyncio tasks (loop exception handler)
#   * regular measurements (memory, threads, file descriptors)
#
# The buffer ALWAYS runs, even without maintenance mode. Only the upload
# depends on the switch. This way the last minutes are included immediately
# when it is turned on, instead of only from the moment of activation.
# ======================================================================

_DIAG = {
    "enabled": False,
    "queue": _collections.deque(maxlen=4000),   # not yet uploaded
    "lock": threading.Lock(),
}


def _diag_add(line: str, level: str = "INFO") -> None:
    """Add one line to the upload queue. Must never raise."""
    try:
        stamp = time.strftime("%H:%M:%S")
        with _DIAG["lock"]:
            _DIAG["queue"].append(f"{stamp} [{level}] {line}")
    except Exception:
        pass


class _DiagHandler(logging.Handler):
    """Attached to the root logger, thereby capturing everything _print writes."""

    def emit(self, record):
        try:
            _diag_add(record.getMessage(), record.levelname)
            if record.exc_info:
                import traceback as _tb
                _diag_add("".join(_tb.format_exception(*record.exc_info)), "ERROR")
        except Exception:
            pass


def _diag_thread_hook(args):
    import traceback as _tb
    text = "".join(_tb.format_exception(args.exc_type, args.exc_value,
                                        args.exc_traceback))
    name = args.thread.name if args.thread else "?"
    _print(f"[diag] Unhandled exception in thread {name}:\n{text}")


def _diag_loop_handler(loop, context):
    """
    Exceptions from asyncio tasks.

    Without this hook, Python only reports "Task exception was never
    retrieved" at some later point - at a time that no longer has anything
    to do with the cause.
    """
    exc = context.get("exception")
    msg = context.get("message") or "asyncio error"
    if exc:
        import traceback as _tb
        detail = "".join(_tb.format_exception(type(exc), exc, exc.__traceback__))
    else:
        detail = str(context)
    _print(f"[diag] {msg}\n{detail}")


def _diag_install() -> None:
    """Once at startup. Runs independently of the switch."""
    try:
        logging.getLogger().addHandler(_DiagHandler())
        threading.excepthook = _diag_thread_hook
        _AGENT_LOOP.set_exception_handler(_diag_loop_handler)
    except Exception as e:
        print(f"[diag] hook installation failed: {e}")
    _start_loop_watchdog()


# ----------------------------------------------------------------------
# Watchdog for the agent's event loop
# ----------------------------------------------------------------------
# The same principle as in the backend, for the same reason: an agent whose
# loop hangs has not crashed - it is alive but no longer reports anything
# and responds to no command. In the dashboard it shows as "online" and
# still does nothing. That is the most annoying of all faults, because it
# looks like a server error.
#
# A thread measures from the outside. If the loop stalls for too long, the
# agent exits - the service or the restart logic in main() catches it, and
# within seconds it is back.

_AGENT_BEAT = {"t": 0.0, "worst": 0.0}
# From here on the agent is considered hung and restarts.
AGENT_LOOP_KILL_S = float(os.getenv("AGENT_LOOP_KILL_S", "120") or 120)


async def loop_heartbeat_agent():
    """Sets a timestamp twice per second."""
    while True:
        _AGENT_BEAT["t"] = time.monotonic()
        await asyncio.sleep(0.5)


def _agent_watchdog_thread() -> None:
    warned = 0.0
    while True:
        time.sleep(1.0)
        last = _AGENT_BEAT["t"]
        if not last:
            continue
        lag = time.monotonic() - last
        if lag > _AGENT_BEAT["worst"]:
            _AGENT_BEAT["worst"] = lag
        if lag < 5.0:
            continue
        if time.monotonic() - warned > 30:
            warned = time.monotonic()
            _print(f"[diag] event loop blocked for {lag:.0f}s")
            try:
                import traceback as _tb
                for tid, frame in sys._current_frames().items():
                    _print(f"[diag] Thread {tid}:\n"
                           + "".join(_tb.format_stack(frame))[:2000])
            except Exception:
                pass
        if AGENT_LOOP_KILL_S > 0 and lag >= AGENT_LOOP_KILL_S:
            _print(f"[diag] EMERGENCY STOP: loop stalled for {lag:.0f}s - "
                   f"the agent is restarting.")
            try:
                path = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                    "last_crash.txt")
                with open(path, "w", encoding="utf-8") as f:
                    f.write(time.strftime("%Y-%m-%d %H:%M:%S")
                            + f"\nEmergency stop: event loop stalled for {lag:.0f}s\n")
            except OSError:
                pass
            # Restart instead of just exiting: a stopped agent would not come
            # back on its own without service management.
            try:
                os.execv(sys.executable, [sys.executable] + sys.argv)
            except Exception:
                os._exit(75)


def _start_loop_watchdog() -> None:
    threading.Thread(target=_agent_watchdog_thread, name="loop-watchdog",
                     daemon=True).start()


def _diag_sample() -> str:
    """One measurement point - cheap enough for every 30 seconds."""
    parts = []
    try:
        p = psutil.Process()
        with p.oneshot():
            parts.append(f"rss={p.memory_info().rss // 1048576}MB")
            parts.append(f"threads={p.num_threads()}")
            try:
                parts.append(f"fds={p.num_fds()}")
            except Exception:
                parts.append(f"handles={getattr(p, 'num_handles', lambda: 0)()}")
            parts.append(f"conns={len(p.net_connections(kind='inet'))}")
    except Exception:
        pass
    try:
        parts.append(f"tasks={len(asyncio.all_tasks(_AGENT_LOOP))}")
    except Exception:
        pass
    parts.append(f"connected={sio.connected}")
    parts.append(f"registered={_REGISTERED.is_set()}")
    return "METRIC " + " ".join(parts)


def _geo_wifi():
    """Nearby Wi-Fi access points (BSSID + signal in %). Quiet on errors."""
    aps = []
    try:
        if IS_WINDOWS:
            out = subprocess.run(["netsh", "wlan", "show", "networks", "mode=bssid"],
                                 capture_output=True, text=True, timeout=12,
                                 creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)).stdout
            cur_sig = None
            for line in out.splitlines():
                s = line.strip()
                m = re.search(r"BSSID\s*\d+\s*:\s*([0-9A-Fa-f:]{17})", s)
                if m:
                    aps.append({"mac": m.group(1).lower(), "signal": -65})
                    cur_sig = len(aps) - 1
                elif cur_sig is not None:
                    ms = re.search(r"Signal\s*:\s*(\d+)%", s)
                    if ms:
                        aps[cur_sig]["signal"] = int(int(ms.group(1)) / 2) - 100
        elif sys.platform == "darwin":
            ap = "/System/Library/PrivateFrameworks/Apple80211.framework/Versions/Current/Resources/airport"
            out = subprocess.run([ap, "-s"], capture_output=True, text=True, timeout=12).stdout
            for line in out.splitlines()[1:]:
                m = re.search(r"([0-9a-fA-F:]{17})\s+(-?\d+)", line)
                if m:
                    aps.append({"mac": m.group(1).lower(), "signal": int(m.group(2))})
        else:
            out = subprocess.run(["nmcli", "-t", "-f", "BSSID,SIGNAL", "dev", "wifi"],
                                 capture_output=True, text=True, timeout=12).stdout
            for line in out.splitlines():
                parts = line.replace("\\:", "§").split(":")
                if not parts or len(parts[0].replace("§", ":")) < 17:
                    continue
                mac = parts[0].replace("§", ":").lower()
                try:
                    pct = int(parts[-1])
                except ValueError:
                    pct = 50
                aps.append({"mac": mac, "signal": int(pct / 2) - 100})
    except Exception:
        pass
    # Merge duplicates
    seen = {}
    for a in aps:
        if a["mac"] not in seen:
            seen[a["mac"]] = a
    return list(seen.values())[:30]


def _geo_os():
    """Operating-system location (only if allowed by the user). Windows: System.Device."""
    try:
        if IS_WINDOWS:
            ps = ("$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Device;"
                  "$w=New-Object System.Device.Location.GeoCoordinateWatcher('High');"
                  "$null=$w.TryStart($true,[TimeSpan]::FromSeconds(8));"
                  "$c=$w.Position.Location;"
                  "if($c.IsUnknown){'none'}else{\"$($c.Latitude),$($c.Longitude),$($c.HorizontalAccuracy)\"}")
            out = subprocess.run(["powershell", "-NoProfile", "-Command", ps], capture_output=True, text=True,
                                 timeout=15, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)).stdout.strip()
            if out and out != "none" and "," in out:
                lat, lon, acc = (out.split(",") + ["0"])[:3]
                return {"lat": float(lat), "lon": float(lon), "accuracy": float(acc or 0)}
    except Exception:
        pass
    return None


def _geo_public_ip():
    try:
        import urllib.request
        for url in ("https://api.ipify.org", "https://ifconfig.me/ip"):
            try:
                with urllib.request.urlopen(url, timeout=8) as r:
                    ip = r.read().decode().strip()
                    if ip and len(ip) <= 45:
                        return ip
            except Exception:
                continue
    except Exception:
        pass
    return None


@sio.on("geo-locate", namespace="/agent")
async def on_geo_locate(payload):
    """The backend requests location data (Wi-Fi APs, OS location, public IP)."""
    rid = (payload or {}).get("requestId")
    try:
        wifi, os_loc, ip = await asyncio.gather(
            asyncio.to_thread(_geo_wifi), asyncio.to_thread(_geo_os), asyncio.to_thread(_geo_public_ip))
        result = {"requestId": rid, "wifi": wifi, "os": os_loc, "public_ip": ip}
    except Exception as exc:
        result = {"requestId": rid, "error": str(exc)}
    try:
        await sio.emit("geo-result", result, namespace="/agent")
    except Exception:
        pass


@sio.on("diag-mode", namespace="/agent")
async def on_diag_mode(payload):
    """The backend turns maintenance mode on or off."""
    enabled = bool((payload or {}).get("enabled"))
    was = _DIAG["enabled"]
    _DIAG["enabled"] = enabled
    if enabled and not was:
        _print(f"[diag] maintenance mode ON - agent {AGENT_VERSION}, "
               f"PID {os.getpid()}, Python {sys.version.split()[0]}, "
               f"{platform.platform()}")
        _diag_report_last_crash()
    elif not enabled and was:
        _print("[diag] maintenance mode OFF")


def _diag_report_last_crash() -> None:
    """
    Reports a previous crash after the fact.

    On a crash the agent writes last_crash.txt and restarts itself. This
    file is often the only thing left of a crash - it belongs in the
    diagnostics package.
    """
    try:
        path = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                            "last_crash.txt")
        if not os.path.isfile(path):
            return
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            _print("[diag] Last crash of this agent:\n" + f.read()[:8000])
    except Exception as e:
        _print(f"[diag] last_crash.txt not readable: {e}")


async def diag_upload_loop():
    """
    Uploads the collected lines.

    In small chunks and with spacing: an agent that sends logs every second
    would itself be a load - and maintenance mode is meant to find the
    problem, not enlarge it.
    """
    while True:
        await asyncio.sleep(20)
        try:
            if not _DIAG["enabled"] or not sio.connected or not _REGISTERED.is_set():
                # Not connected: lines stay in the queue and go out next
                # time. The lines from a connection fault are exactly the
                # interesting ones.
                continue
            _diag_add(_diag_sample(), "DEBUG")
            with _DIAG["lock"]:
                lines = list(_DIAG["queue"])
                _DIAG["queue"].clear()
            if not lines:
                continue
            # Send in blocks so that no oversized message is created.
            for i in range(0, len(lines), 200):
                await sio.emit("diag-log", {"id": DEVICE_ID,
                                            "lines": lines[i:i + 200]},
                               namespace="/agent")
        except Exception as e:
            print(f"[diag] upload failed: {e}")


# ======================================================================
# SELF-HEALING: background loops that never quietly disappear
# ----------------------------------------------------------------------
# A loop started with create_task() is GONE after an exception - silently.
# The agent then seemingly keeps running but no longer reports metrics or
# responds to commands. From the outside this looks like "the agent has
# crashed", even though the process is still alive.
#
# This wrapper catches the exception, writes it to the log and restarts the
# loop - with growing spacing, so that a permanently broken loop does not
# max out the CPU.
# ======================================================================

def _agent_supervise(name: str, factory):
    async def runner():
        delay = 2.0
        while True:
            started = time.monotonic()
            try:
                await factory()
                _print(f"[supervisor] '{name}' ended normally")
                return
            except asyncio.CancelledError:
                raise
            except Exception:
                import traceback as _tb
                _print(f"[supervisor] '{name}' crashed:\n{_tb.format_exc()}")
                # If the loop ran for a long time it was probably a one-off.
                # If it dies again immediately, the spacing grows.
                delay = 2.0 if time.monotonic() - started > 120 else min(delay * 2, 300.0)
                _print(f"[supervisor] '{name}' restarting in {delay:.0f}s")
                await asyncio.sleep(delay)

    return asyncio.create_task(runner(), name=f"supervised:{name}")


# ==============================================================
# INTERACTIVE TERMINAL (real PTY session)
# ==============================================================
# Instead of running individual commands, the agent keeps a REAL shell open
# per terminal window (bash/sh on Linux, cmd/powershell on Windows). This way
# everything works like in a local terminal: 'cd' is persistent, editors like
# nano/vim run, plus history, colors, interactive programs.
#
# Linux/macOS: Python standard library 'pty' (no extra package needed).
# Windows:     'pywinpty' (ConPTY). Installed automatically via bootstrap;
#              if it is missing, a clear message is printed.
#
# Data flow:
#   Dashboard --term-open {session, shell, cols, rows}--> agent starts a shell
#   Dashboard --term-input {session, data}-------------> write into the shell
#   Dashboard --term-resize {session, cols, rows}------> adjust the PTY size
#   Dashboard --term-close {session}-------------------> end the shell
#   Agent     --term-output {session, data}------------> output to the dashboard
#   Agent     --term-exit {session}--------------------> the shell has ended
# --------------------------------------------------------------

_terminals: dict = {}   # session_id -> handle (platform-dependent)


def _resolve_shell_cmd(shell: str, elevated: bool, mode: str = "admin") -> list | None:
    """Determines the shell start command depending on request, mode and platform.

    mode "admin": direct shell (root/system - as before).
    mode "user":  POSIX starts /bin/login in the PTY -> real username/password
                  prompt via PAM, exactly as on an SSH/TTY console.
                  Returns None = no login program found.
    """
    if IS_WINDOWS:
        # Windows only knows the system shell here (the frontend does not even
        # offer the user login there).
        if shell == "powershell":
            return ["powershell.exe", "-NoLogo", "-NoProfile"]
        return ["cmd.exe"]
    if mode == "user":
        for candidate in ("/bin/login", "/usr/bin/login", "/sbin/login", "/usr/sbin/login"):
            if os.path.exists(candidate):
                # -p: pass the environment (TERM!) through to the user shell.
                return [candidate, "-p"]
        return None
    # POSIX: prefer bash, otherwise sh. 'shell' is irrelevant here.
    for candidate in ("/bin/bash", "/bin/sh"):
        if os.path.exists(candidate):
            return [candidate, "-i"] if candidate.endswith("bash") else [candidate]
    return ["/bin/sh"]


class _PosixTerminal:
    """Interactive shell via a real PTY (Linux/macOS)."""

    def __init__(self, session_id, shell, cols, rows, loop, mode="admin"):
        import pty, fcntl, termios, struct
        self.session_id = session_id
        self.loop = loop
        self.alive = True
        argv = _resolve_shell_cmd(shell, False, mode)
        if argv is None:
            # User login requested, but no login program available.
            raise RuntimeError("No /bin/login found on this system - "
                              "user login not possible")
        self.pid, self.fd = pty.fork()
        if self.pid == 0:
            # Child process: set the environment and start the shell.
            os.environ["TERM"] = "xterm-256color"
            # The dashboard terminal (xterm.js) can do 24-bit colour - tell
            # programs (vim, htop, bat, ls) so they do not fall back to 16 colours.
            os.environ["COLORTERM"] = "truecolor"
            # As a service the agent often runs without a locale: then bash/
            # readline treat umlauts as raw bytes (line editing jumps, mc/htop
            # draw ASCII frames). C.UTF-8 exists on every current distribution.
            if "UTF-8" not in (os.environ.get("LC_ALL") or os.environ.get("LANG") or "").upper():
                os.environ["LANG"] = "C.UTF-8"
                os.environ.pop("LC_ALL", None)
            else:
                pass
            if not os.environ.get("HOME"):
                os.environ["HOME"] = "/root" if os.geteuid() == 0 else "/tmp"
            else:
                pass
            try:
                os.execvp(argv[0], argv)
            except Exception:
                os._exit(1)
        # Parent process: set the PTY size.
        self._set_size(cols, rows)
        # Reader thread: reads PTY output and sends it to the dashboard.
        self._reader = threading.Thread(target=self._read_loop, daemon=True)
        self._reader.start()

    def _set_size(self, cols, rows):
        try:
            import fcntl, termios, struct
            winsize = struct.pack("HHHH", rows, cols, 0, 0)
            fcntl.ioctl(self.fd, termios.TIOCSWINSZ, winsize)
        except Exception:
            pass

    def _read_loop(self):
        # Incremental decoder: a read can end in the MIDDLE of a multi-byte
        # UTF-8 character (umlauts, box-drawing characters of htop/mc, emoji).
        # Decoding every chunk on its own turned those into "��".
        import codecs
        decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        while self.alive:
            try:
                data = os.read(self.fd, 65536)
            except OSError:
                break
            if not data:
                break
            text = decoder.decode(data)
            if not text:
                continue
            asyncio.run_coroutine_threadsafe(
                sio.emit("term-output", {"id": DEVICE_ID, "session": self.session_id,
                                         "data": text}, namespace="/agent"),
                self.loop,
            )
        self.alive = False
        asyncio.run_coroutine_threadsafe(
            sio.emit("term-exit", {"id": DEVICE_ID, "session": self.session_id},
                     namespace="/agent"),
            self.loop,
        )

    def write(self, data: str):
        try:
            os.write(self.fd, data.encode("utf-8"))
        except OSError:
            pass

    def resize(self, cols, rows):
        self._set_size(cols, rows)

    def close(self):
        self.alive = False
        try:
            os.close(self.fd)
        except OSError:
            pass
        try:
            os.kill(self.pid, 9)
        except OSError:
            pass


class _WinTerminal:
    """Interactive shell via ConPTY (Windows, requires pywinpty)."""

    def __init__(self, session_id, shell, cols, rows, loop):
        from winpty import PtyProcess
        self.session_id = session_id
        self.loop = loop
        self.alive = True
        # winpty.PtyProcess.spawn expects a COMMAND STRING (not a list!).
        # A list leads to a silent failure/exception.
        if shell == "powershell":
            cmd = "powershell.exe -NoLogo -NoProfile"
        else:
            cmd = "cmd.exe"
        self.proc = PtyProcess.spawn(cmd, dimensions=(rows, cols))
        self._reader = threading.Thread(target=self._read_loop, daemon=True)
        self._reader.start()

    def _read_loop(self):
        while self.alive:
            try:
                data = self.proc.read(65536)
            except EOFError:
                break
            except Exception:
                break
            if not data:
                if not self.proc.isalive():
                    break
                continue
            asyncio.run_coroutine_threadsafe(
                sio.emit("term-output", {"id": DEVICE_ID, "session": self.session_id,
                                         "data": data}, namespace="/agent"),
                self.loop,
            )
        self.alive = False
        asyncio.run_coroutine_threadsafe(
            sio.emit("term-exit", {"id": DEVICE_ID, "session": self.session_id},
                     namespace="/agent"),
            self.loop,
        )

    def write(self, data: str):
        try:
            self.proc.write(data)
        except Exception:
            pass

    def resize(self, cols, rows):
        try:
            self.proc.setwinsize(rows, cols)
        except Exception:
            pass

    def close(self):
        self.alive = False
        try:
            self.proc.terminate(force=True)
        except Exception:
            pass


def _pip(*args):
    """Call pip in the SAME interpreter, without a console window."""
    kw = {}
    if platform.system() == "Windows":
        si = subprocess.STARTUPINFO()
        si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
        si.wShowWindow = 0
        kw = {"startupinfo": si,
              "creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)}
    try:
        return subprocess.run([sys.executable, "-m", "pip", *args],
                              capture_output=True, text=True, timeout=600, **kw)
    except Exception as e:
        _print(f"[repair] pip {' '.join(args)} failed: {e}")
        return None


_screen_repair_tried = False


def _repair_screen() -> bool:
    """
    One-time attempt to make mss/Pillow (and pynput) runnable again.

    The most common case is not "package missing" but "package broken":
    an aborted download, a half install, or a leftover that pip considers
    present. A plain 'pip install' then reports "already satisfied" and
    changes nothing - hence --force-reinstall.
    """
    global _screen_repair_tried, _SCREEN_AVAILABLE, _INPUT_AVAILABLE
    global _SCREEN_ERROR, _INPUT_ERROR, mss, Image
    global MouseController, MouseButton, KeyboardController, KeyboardKey
    if _screen_repair_tried:
        return _SCREEN_AVAILABLE
    _screen_repair_tried = True

    _print(f"[repair] reinstalling screen-capture packages (reason: {_SCREEN_ERROR})")
    _pip("install", "--no-cache-dir", "--force-reinstall", "mss>=9.0.0", "Pillow>=10.0.0")
    if not _INPUT_AVAILABLE:
        _pip("install", "--no-cache-dir", "--force-reinstall", "pynput>=1.7.0")

    import importlib
    importlib.invalidate_caches()
    for name in [m for m in list(sys.modules)
                 if m in ("mss", "PIL", "pynput") or m.startswith(("mss.", "PIL.", "pynput."))]:
        sys.modules.pop(name, None)
    try:
        import mss as _mss
        from PIL import Image as _Image
        mss, Image = _mss, _Image
        _SCREEN_AVAILABLE = True
        _SCREEN_ERROR = ""
        _print("[repair] mss/Pillow reinstalled successfully.")
    except Exception as e:
        _SCREEN_AVAILABLE = False
        _SCREEN_ERROR = f"{type(e).__name__}: {e}"
        _print(f"[repair] mss/Pillow still not loadable: {e}")
    try:
        from pynput.mouse import Controller as _MC, Button as _MB
        from pynput.keyboard import Controller as _KC, Key as _KK
        MouseController, MouseButton, KeyboardController, KeyboardKey = _MC, _MB, _KC, _KK
        _INPUT_AVAILABLE = True
        _INPUT_ERROR = ""
    except Exception as e:
        _INPUT_AVAILABLE = False
        _INPUT_ERROR = f"{type(e).__name__}: {e}"
    return _SCREEN_AVAILABLE


_winpty_repair_tried = False


def _winpty_diagnose() -> str:
    """
    Collects what is needed to make sense of a broken pywinpty.

    The typical error 'No module named winpty._winpty' almost always means:
    there is a package named 'winpty' on the search path whose compiled part
    (_winpty.pyd) is missing - either a leftover of an old pywinpty 1.x version
    or the old, different PyPI package 'winpty'. A 'pip install pywinpty'
    changes nothing, because pip considers the existing directory installed
    or the leftover still shadows it.

    Second common case: 'pip install' ran in a DIFFERENT Python than the one
    the agent runs with. That is why the interpreter path is included in the
    output - it shows the difference at a glance.
    """
    lines = [f"Python: {sys.executable}"]
    try:
        import importlib.util
        spec = importlib.util.find_spec("winpty")
        lines.append(f"winpty found at: {getattr(spec, 'origin', None)}")
    except Exception as e:
        lines.append(f"winpty not found: {e}")
    try:
        from importlib.metadata import version, distributions
        try:
            lines.append(f"pywinpty version: {version('pywinpty')}")
        except Exception:
            lines.append("pywinpty: not registered as a package")
        # The OLD, same-named package 'winpty' is the most common cause.
        for d in distributions():
            if (d.metadata.get("Name") or "").lower() == "winpty":
                lines.append(f"WARNING: old package 'winpty' {d.version} installed "
                             f"- this collides with pywinpty")
    except Exception:
        pass
    return "\n".join(lines)


def _winpty_repair() -> bool:
    """
    One-time repair attempt: remove the colliding 'winpty', delete leftovers
    and cleanly reinstall pywinpty. Returns True if the import works
    afterwards.
    """
    global _winpty_repair_tried
    if _winpty_repair_tried:
        return False
    _winpty_repair_tried = True

    pip = _pip
    _print("[term] repairing pywinpty…")
    # 1) Remove both packages cleanly (the old 'winpty' is the troublemaker).
    pip("uninstall", "-y", "winpty")
    pip("uninstall", "-y", "pywinpty")
    # 2) Delete the leftover directory - without this Python still finds a
    #    'winpty' without the compiled part.
    try:
        import site
        import shutil
        for base in set(site.getsitepackages() + [site.getusersitepackages()]):
            leftover = Path(base) / "winpty"
            if leftover.is_dir():
                shutil.rmtree(leftover, ignore_errors=True)
                _print(f"[term] leftover removed: {leftover}")
    except Exception as e:
        _print(f"[term] cleanup skipped: {e}")
    # 3) Reinstall.
    pip("install", "--no-cache-dir", "--force-reinstall", "pywinpty>=2.0.0")

    try:
        import importlib
        importlib.invalidate_caches()
        for name in [m for m in list(sys.modules) if m == "winpty" or m.startswith("winpty.")]:
            sys.modules.pop(name, None)
        importlib.import_module("winpty")
        _print("[term] pywinpty repaired successfully.")
        return True
    except Exception as e:
        _print(f"[term] repair failed: {e}")
        return False


class _WinPipeTerminal:
    """
    Fallback terminal for Windows WITHOUT pywinpty.

    Instead of a real ConPTY, the shell runs on normal pipes. This is a
    deliberate compromise, but a usable one: commands, output and input work.
    What does NOT work are full-screen applications (nano-like editors,
    progress bars with cursor control) and resizing - those need a real PTY.

    The point: better a limited terminal than none at all, if pywinpty simply
    will not run on the machine.
    """

    LIMITED_NOTE = ("\x1b[33m[Limited mode: without pywinpty the shell runs "
                    "on plain pipes. Full-screen programs and resizing "
                    "do not work here.]\x1b[0m\r\n")

    def __init__(self, session_id, shell, cols, rows, loop):
        self.session_id = session_id
        self.loop = loop
        self.alive = True
        if shell == "powershell":
            cmd = ["powershell.exe", "-NoLogo", "-NoProfile", "-NoExit", "-Command", "-"]
        else:
            cmd = ["cmd.exe", "/Q"]
        si = subprocess.STARTUPINFO()
        si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
        si.wShowWindow = 0
        self.proc = subprocess.Popen(
            cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT, bufsize=0, startupinfo=si,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000))
        self._emit(self.LIMITED_NOTE)
        self._reader = threading.Thread(target=self._read_loop, daemon=True)
        self._reader.start()

    def _emit(self, text):
        asyncio.run_coroutine_threadsafe(
            sio.emit("term-output", {"id": DEVICE_ID, "session": self.session_id,
                                     "data": text}, namespace="/agent"),
            self.loop,
        )

    def _read_loop(self):
        while self.alive:
            try:
                chunk = self.proc.stdout.read(1)
                if not chunk:
                    break
                # Read everything already available, so the output does not
                # trickle through the network character by character.
                try:
                    import msvcrt  # noqa: F401  (Windows only)
                except Exception:
                    pass
                extra = self.proc.stdout.read1(65536) if hasattr(self.proc.stdout, "read1") else b""
                data = (chunk + (extra or b"")).decode("utf-8", errors="replace")
            except Exception:
                break
            self._emit(data.replace("\n", "\r\n") if "\r\n" not in data else data)
        self.alive = False
        asyncio.run_coroutine_threadsafe(
            sio.emit("term-exit", {"id": DEVICE_ID, "session": self.session_id},
                     namespace="/agent"),
            self.loop,
        )

    def write(self, data: str):
        try:
            self.proc.stdin.write(data.replace("\r", "\r\n").encode("utf-8", "replace"))
            self.proc.stdin.flush()
        except Exception:
            pass

    def resize(self, cols, rows):
        pass          # not possible without a PTY

    def close(self):
        self.alive = False
        try:
            self.proc.kill()
        except Exception:
            pass


# ------------------------------------------------------------------
# BACKUP & SNAPSHOTS (module "backup", Proxmox style)
#   Engine restic (folder OR image; incremental, deduplicated, end-to-end
#   encrypted) - repo depends on the path:
#     rest_path -> restic REST on the backend (local or via backend to a NAS)
#     smb       -> Windows: UNC path, Linux: short-lived CIFS mount
#     sftp      -> restic SFTP with key login
#   Engine pbs: Proxmox Backup Server via proxmox-backup-client (Linux).
#   Image: Linux reads the block device (default: system disk), Windows a
#   VSS shadow copy of C: (consistent volume state).
#   OS snapshots: Windows VSS, Linux btrfs / ZFS / LVM.
# ------------------------------------------------------------------
_BK_TOOLS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "tools")
_NOWIN = 0x08000000 if IS_WINDOWS else 0


class _BkError(Exception):
    pass


def _bk_run(cmd, timeout=600, input_text=None, env=None):
    r = subprocess.run(cmd, capture_output=True, text=True, errors="replace", timeout=timeout,
                       input=input_text, env=env, creationflags=_NOWIN)
    return r.returncode, r.stdout or "", r.stderr or ""


def _bk_arch() -> str:
    m = platform.machine().lower()
    return {"x86_64": "amd64", "amd64": "amd64", "aarch64": "arm64", "arm64": "arm64",
            "i686": "386", "x86": "386", "armv7l": "arm"}.get(m, m)


def _restic_bin() -> str:
    found = shutil.which("restic")
    if found:
        return found
    name = "restic.exe" if IS_WINDOWS else "restic"
    p = os.path.join(_BK_TOOLS, name)
    if os.path.isfile(p) and os.path.getsize(p) > 1_000_000:
        return p
    os.makedirs(_BK_TOOLS, exist_ok=True)
    osn = "windows" if IS_WINDOWS else platform.system().lower()
    data = _backend_fetch(f"/api/backup/tools/restic?os={osn}&arch={_bk_arch()}",
                          timeout=900, limit=200 * 1024 * 1024)
    tmp = p + ".part"
    with open(tmp, "wb") as fh:
        fh.write(data)
    if not IS_WINDOWS:
        os.chmod(tmp, 0o755)
    os.replace(tmp, p)
    return p


def _iso_ms(s: str) -> int:
    from datetime import datetime
    s = str(s or "")
    m = re.match(r"(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(\.\d+)?(Z|[+-]\d\d:\d\d)?", s)
    if not m:
        return 0
    frac = (m.group(2) or ".0")[:7]
    tz = m.group(3) or "+00:00"
    tz = "+00:00" if tz == "Z" else tz
    try:
        return int(datetime.fromisoformat(m.group(1) + frac + tz).timestamp() * 1000)
    except ValueError:
        return 0


class _Repo:
    """Prepares access to a restic repo (mount, keys ...)."""

    def __init__(self, spec: dict):
        self.spec = spec or {}
        self.env = dict(os.environ)
        self.extra: list = []
        self.repo = ""
        self._cleanup: list = []
        self.insecure = False

    def __enter__(self):
        s = self.spec
        self.env["RESTIC_PASSWORD"] = s.get("password") or ""
        self.env["RESTIC_CACHE_DIR"] = os.path.join(_BK_TOOLS, "cache")
        sub = (s.get("subdir") or "").strip("/")
        if s.get("rest_path"):
            self.repo = "rest:" + BACKEND_URL.rstrip("/") + s["rest_path"]
        elif s.get("smb"):
            c = s["smb"]
            share = "\\\\" + c["server"] + "\\" + c["share"].strip("\\/")
            path = "\\".join(x for x in [c.get("path", "").strip("\\/").replace("/", "\\"),
                                          sub.replace("/", "\\")] if x)
            if IS_WINDOWS:
                user = c.get("user") or ""
                if user and c.get("domain") and "\\" not in user:
                    user = c["domain"] + "\\" + user
                cmd = ["net", "use", share]
                if user:
                    cmd += [c.get("password") or "", f"/user:{user}"]
                _bk_run(cmd + ["/persistent:no"], timeout=60)
                self._cleanup.append(lambda: _bk_run(["net", "use", share, "/delete", "/y"], timeout=30))
                self.repo = share + "\\" + path
                os.makedirs(self.repo, exist_ok=True)
            else:
                mnt = tempfile.mkdtemp(prefix="bytera-smb-")
                cred = os.path.join(tempfile.mkdtemp(prefix="bytera-cred-"), "c")
                with open(os.open(cred, os.O_WRONLY | os.O_CREAT, 0o600), "w") as fh:
                    fh.write(f"username={c.get('user') or 'guest'}\npassword={c.get('password') or ''}\n")
                    if c.get("domain"):
                        fh.write(f"domain={c['domain']}\n")
                rc, _o, err = _bk_run(["mount", "-t", "cifs", "//" + c["server"] + "/" + c["share"].strip("\\/"),
                                       mnt, "-o", f"credentials={cred},uid=0,gid=0"], timeout=60)
                shutil.rmtree(os.path.dirname(cred), ignore_errors=True)
                if rc != 0:
                    os.rmdir(mnt)
                    raise _BkError(f"SMB share could not be mounted (cifs-utils installed?): {err.strip()[:300]}")
                self._cleanup.append(lambda: (_bk_run(["umount", mnt], timeout=60), os.rmdir(mnt)))
                self.repo = os.path.join(mnt, path.replace("\\", "/"))
                os.makedirs(self.repo, exist_ok=True)
        elif s.get("sftp"):
            c = s["sftp"]
            if not c.get("private_key"):
                raise _BkError("Direct SFTP needs an SSH key (create it in the storage target)")
            kd = tempfile.mkdtemp(prefix="bytera-ssh-")
            key = os.path.join(kd, "id")
            with open(os.open(key, os.O_WRONLY | os.O_CREAT, 0o600), "w") as fh:
                fh.write(c["private_key"].strip() + "\n")
            self._cleanup.append(lambda: shutil.rmtree(kd, ignore_errors=True))
            kh = os.path.join(_BK_TOOLS, "known_hosts")
            os.makedirs(_BK_TOOLS, exist_ok=True)
            base = (c.get("path") or "").rstrip("/")
            self.repo = f"sftp:{c['user']}@{c['host']}:{base}/{sub}"
            self.extra = ["-o", f"sftp.command=ssh {c['user']}@{c['host']} -p {int(c.get('port') or 22)} "
                                f"-i {key} -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile={kh} -s sftp"]
        else:
            raise _BkError("Unknown repo")
        self.env["RESTIC_REPOSITORY"] = self.repo
        return self

    def __exit__(self, *exc):
        for fn in reversed(self._cleanup):
            try:
                fn()
            except Exception:
                pass


def _restic(rp: _Repo, args: list, stdin=None, progress=None, timeout=None):
    """Run restic; JSON status lines become progress messages."""
    def once(insecure):
        cmd = [_restic_bin(), *rp.extra, *(["--insecure-tls"] if insecure else []), *args]
        p = subprocess.Popen(cmd, stdin=stdin if stdin is not None else subprocess.DEVNULL,
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=rp.env,
                             text=True, errors="replace", creationflags=_NOWIN)
        out, last = [], 0.0
        for line in p.stdout:
            line = line.rstrip("\n")
            if line.startswith('{"message_type":"status"'):
                if progress and time.time() - last > 5:
                    last = time.time()
                    try:
                        st = json.loads(line)
                        done = st.get("bytes_done") or 0
                        total = st.get("total_bytes") or 0
                        progress(f"{(st.get('percent_done') or 0) * 100:.1f} % - "
                                 f"{done / 1048576:.0f} / {total / 1048576:.0f} MB")
                    except ValueError:
                        pass
                continue
            out.append(line)
        err = p.stderr.read()
        rc = p.wait(timeout=timeout)
        return rc, "\n".join(out), err
    rc, out, err = once(rp.insecure)
    if rc != 0 and not rp.insecure and stdin is None and rp.repo.startswith("rest:https") \
            and ("x509" in err or "certificate" in err):
        rp.insecure = True                    # self-signed backend certificate
        rc, out, err = once(True)
    return rc, out, err


def _restic_init(rp: _Repo) -> None:
    rc, _o, err = _restic(rp, ["cat", "config"], timeout=300)
    if rc == 0:
        return
    rc, _o, err2 = _restic(rp, ["init", "--repository-version", "2"], timeout=300)
    if rc != 0:
        raise _BkError(f"Repo could not be created: {(err2 or err).strip()[-400:]}")


def _restic_snapshots(rp: _Repo) -> list:
    rc, out, err = _restic(rp, ["snapshots", "--json", "--no-lock"], timeout=600)
    if rc != 0:
        if "does not exist" in err or "unable to open config" in err:
            return []
        raise _BkError(err.strip()[-400:])
    items = []
    for s in json.loads(out or "[]") or []:
        tags = s.get("tags") or []
        summ = s.get("summary") or {}
        items.append({"id": s.get("id"), "short": s.get("short_id"), "time": _iso_ms(s.get("time")),
                      "paths": s.get("paths") or [], "host": s.get("hostname"),
                      "mode": "image" if "bytera-image" in tags else "files",
                      "protected": "protected" in tags,
                      "size": summ.get("total_bytes_processed"), "added": summ.get("data_added")})
    return sorted(items, key=lambda x: x["time"], reverse=True)


def _root_disk() -> str:
    rc, src, _e = _bk_run(["findmnt", "-no", "SOURCE", "/"], timeout=20)
    rc, out, _e = _bk_run(["lsblk", "-nspo", "NAME,TYPE", src.strip()], timeout=20)
    for line in out.splitlines():
        parts = line.split()
        if len(parts) == 2 and parts[1] == "disk":
            return parts[0].lstrip("`-|└─├ ")
    raise _BkError("System disk could not be determined - please specify the device in the job")


def _ps(script: str, timeout=120):
    return _bk_run(["powershell", "-NoProfile", "-NonInteractive", "-Command", script], timeout=timeout)


def _vss_create(volume="C:\\") -> tuple:
    rc, out, err = _ps(
        f"$r=(Get-WmiObject -List Win32_ShadowCopy).Create('{volume}','ClientAccessible');"
        "if($r.ReturnValue -ne 0){throw \"VSS error $($r.ReturnValue)\"};"
        "$c=Get-WmiObject Win32_ShadowCopy | Where-Object {$_.ID -eq $r.ShadowID};"
        "\"$($c.ID)|$($c.DeviceObject)\"", timeout=300)
    if rc != 0 or "|" not in out:
        raise _BkError(f"VSS shadow copy failed: {(err or out).strip()[-300:]}")
    sid, dev = out.strip().splitlines()[-1].split("|", 1)
    return sid.strip(), dev.strip()


def _vss_delete(sid: str) -> None:
    _bk_run(["vssadmin", "delete", "shadows", f"/shadow={sid}", "/quiet"], timeout=120)


def _bk_backup_restic(spec, args, progress) -> dict:
    with _Repo(spec) as rp:
        _restic_init(rp)
        tags = ["--tag", "bytera"]
        if args.get("job"):
            tags += ["--tag", f"job:{args['job']}"]
        comp = ["--compression", args.get("compression") or "auto"]
        summary = None
        if args.get("mode") == "image":
            tags += ["--tag", "bytera-image"]
            if IS_WINDOWS:
                sid, dev = _vss_create("C:\\")
                progress(f"VSS shadow copy created ({sid}) - reading volume C: …")
                try:
                    p = subprocess.Popen([_restic_bin(), *rp.extra,
                                          *(["--insecure-tls"] if rp.insecure else []),
                                          "backup", "--json", *tags, *comp,
                                          "--stdin", "--stdin-filename", "volume-C.img"],
                                         stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                         stderr=subprocess.PIPE, env=rp.env, creationflags=_NOWIN)
                    err_box = []

                    def feeder():
                        try:
                            with open(dev, "rb", buffering=0) as src:
                                while True:
                                    try:
                                        chunk = src.read(4 * 1024 * 1024)
                                    except OSError:
                                        break             # end of the volume
                                    if not chunk:
                                        break
                                    p.stdin.write(chunk)
                        except Exception as e:
                            err_box.append(str(e))
                        finally:
                            try:
                                p.stdin.close()
                            except Exception:
                                pass
                    th = threading.Thread(target=feeder, daemon=True)
                    th.start()
                    out_lines = [ln.decode("utf-8", "replace") for ln in p.stdout]
                    th.join()
                    err = p.stderr.read().decode("utf-8", "replace")
                    if p.wait() != 0 or err_box:
                        raise _BkError(f"Image backup failed: {(err_box[0] if err_box else err)[-400:]}")
                    out = "".join(out_lines)
                finally:
                    _vss_delete(sid)
            else:
                dev = args.get("image_device") or _root_disk()
                progress(f"Reading disk {dev} (crash-consistent) …")
                dd = subprocess.Popen(["dd", f"if={dev}", "bs=4M", "status=none"], stdout=subprocess.PIPE)
                rc, out, err = _restic(rp, ["backup", "--json", *tags, *comp, "--stdin",
                                            "--stdin-filename", f"disk-{os.path.basename(dev)}.img"],
                                       stdin=dd.stdout, progress=progress)
                dd.wait()
                if rc != 0:
                    raise _BkError(f"Image backup failed: {err.strip()[-400:]}")
        else:
            paths = [p for p in (args.get("paths") or []) if p.strip()]
            if not paths:
                paths = (["C:\\Users"] if IS_WINDOWS else ["/etc", "/home", "/root"])
                paths = [p for p in paths if os.path.exists(p)]
            ex = []
            for e in args.get("excludes") or []:
                ex += ["--exclude", e]
            vss = ["--use-fs-snapshot"] if IS_WINDOWS else []
            progress(f"Backing up {', '.join(paths)} …")
            rc, out, err = _restic(rp, ["backup", "--json", *tags, *comp, *vss, *ex, *paths],
                                   progress=progress)
            if rc not in (0, 3):                  # 3 = some individual files not readable
                raise _BkError(f"Backup failed: {err.strip()[-400:]}")
            if rc == 3:
                progress("Note: some files were not readable and are missing from the backup")
        for line in (out or "").splitlines():
            if '"message_type":"summary"' in line:
                try:
                    summary = json.loads(line)
                except ValueError:
                    pass
        for sid in args.get("protected") or []:
            _restic(rp, ["tag", "--add", "protected", sid], timeout=300)
        keep = args.get("keep") or {}
        if keep:
            flags = []
            for k, v in keep.items():
                flags += [f"--{k.replace('_', '-')}", str(int(v))]
            progress(f"Applying retention ({', '.join(f'{k}={v}' for k, v in keep.items())}) …")
            rc, _o, err = _restic(rp, ["forget", "--tag", "bytera", "--keep-tag", "protected",
                                       *flags, "--prune"], timeout=6 * 3600)
            if rc != 0:
                progress(f"Retention failed: {err.strip()[-200:]}")
        snaps = _restic_snapshots(rp)
        return {"snapshot_id": (summary or {}).get("snapshot_id"),
                "summary": {k: (summary or {}).get(k) for k in
                            ("files_new", "files_changed", "data_added", "total_bytes_processed",
                             "total_duration")},
                "snapshots": snaps}


def _bk_restore_restic(spec, args, progress) -> dict:
    sid = args.get("id") or ""
    with _Repo(spec) as rp:
        snaps = {s["id"]: s for s in _restic_snapshots(rp)}
        snap = snaps.get(sid)
        if not snap:
            raise _BkError("Backup not found")
        if snap["mode"] == "image":
            dest = args.get("image_dest") or ""
            if not dest:
                raise _BkError("For an image, specify a target file (or a device on Linux)")
            name = (snap.get("paths") or ["/"])[0]
            if args.get("image_to_device"):
                if IS_WINDOWS:
                    raise _BkError("On Windows an image can only be restored as a file")
                with open("/proc/mounts") as fh:
                    if any(line.split()[0].startswith(dest) for line in fh):
                        raise _BkError(f"{dest} is mounted - only write to a device that is NOT in use")
            progress(f"Writing image to {dest} …")
            with open(dest, "wb") as fh:
                p = subprocess.Popen([_restic_bin(), *rp.extra,
                                      *(["--insecure-tls"] if rp.insecure else []),
                                      "dump", sid, name], stdout=fh,
                                     stderr=subprocess.PIPE, env=rp.env, creationflags=_NOWIN)
                err = p.stderr.read().decode("utf-8", "replace")
                if p.wait() != 0:
                    raise _BkError(err[-400:])
            return {"restored": dest}
        inc = []
        for i in args.get("include") or []:
            inc += ["--include", i]
        if args.get("target") == "path":
            target = args.get("path") or ""
            if not target:
                raise _BkError("Target folder missing")
            os.makedirs(target, exist_ok=True)
            rc, _o, err = _restic(rp, ["restore", sid, "--target", target, *inc], progress=progress)
        elif IS_WINDOWS:
            # restic stores C:\x as /C/x -> restore each drive into its own root
            drives = sorted({p.strip("/").split("/")[0] for p in snap.get("paths") or [] if p.strip("/")})
            rc, err = 0, ""
            for d in drives:
                dinc = []
                for i in args.get("include") or []:
                    if i.startswith(f"/{d}/") or i == f"/{d}":
                        dinc += ["--include", i[len(d) + 1:] or "/"]
                if args.get("include") and not dinc:
                    continue
                rc, _o, err = _restic(rp, ["restore", f"{sid}:/{d}", "--target", f"{d}:\\", *dinc],
                                      progress=progress)
                if rc != 0:
                    break
        else:
            rc, _o, err = _restic(rp, ["restore", sid, "--target", "/", *inc], progress=progress)
        if rc != 0:
            raise _BkError(f"Restore failed: {err.strip()[-400:]}")
        return {"restored": args.get("path") or "original location"}


# ---------------- Proxmox Backup Server (Linux) ----------------
def _pbs_bin() -> str:
    if IS_WINDOWS:
        raise _BkError("There is no Proxmox backup client for Windows - please use SMB/SFTP/backend "
                       "or back up the client (if VM/LXC) via the Proxmox module")
    found = shutil.which("proxmox-backup-client")
    if found:
        return found
    rc, _o, err = _bk_run(["apt-get", "install", "-y", "proxmox-backup-client"], timeout=900,
                          env={**os.environ, "DEBIAN_FRONTEND": "noninteractive"})
    found = shutil.which("proxmox-backup-client")
    if not found:
        raise _BkError("proxmox-backup-client is missing and could not be installed "
                       f"(Proxmox package source set up?): {err.strip()[-200:]}")
    return found


def _pbs_env(spec) -> tuple:
    c = spec["pbs"]
    env = {**os.environ, "PBS_PASSWORD": c.get("secret") or "",
           "PBS_REPOSITORY": f"{c['user']}@{c['server']}:{int(c.get('port') or 8007)}:{c['datastore']}"}
    if c.get("fingerprint"):
        env["PBS_FINGERPRINT"] = c["fingerprint"]
    ns = ["--ns", c["namespace"]] if c.get("namespace") else []
    return env, ns


def _pbs_snapshots(spec) -> list:
    env, ns = _pbs_env(spec)
    group = f"host/{spec['backup_id']}"
    rc, out, err = _bk_run([_pbs_bin(), "snapshot", "list", group, "--output-format", "json", *ns],
                           timeout=300, env=env)
    if rc != 0:
        if "does not exist" in err or "not found" in err.lower():
            return []
        raise _BkError(err.strip()[-300:])
    items = []
    for s in json.loads(out or "[]"):
        t = int(s.get("backup-time") or 0)
        files = [f.get("filename") for f in s.get("files") or []]
        items.append({"id": f"host/{spec['backup_id']}/{time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(t))}",
                      "time": t * 1000, "size": s.get("size"), "notes": s.get("comment") or "",
                      "protected": bool(s.get("protected")),
                      "mode": "image" if any(str(f).startswith("disk") for f in files) else "files",
                      "paths": [_pbs_decode(f) for f in files if str(f).endswith(".pxar.didx")]})
    return sorted(items, key=lambda x: x["time"], reverse=True)


def _pbs_name(path: str) -> str:
    return "p" + path.encode("utf-8").hex()


def _pbs_decode(fname: str) -> str:
    base = str(fname).split(".")[0]
    try:
        return bytes.fromhex(base[1:]).decode("utf-8") if base.startswith("p") else base
    except ValueError:
        return base


def _bk_backup_pbs(spec, args, progress) -> dict:
    env, ns = _pbs_env(spec)
    if args.get("mode") == "image":
        dev = args.get("image_device") or _root_disk()
        archives = [f"disk.img:{dev}"]
    else:
        paths = [p for p in (args.get("paths") or []) if p.strip()] or ["/etc", "/home", "/root"]
        archives = [f"{_pbs_name(p)}.pxar:{p}" for p in paths if os.path.exists(p)]
    progress(f"Proxmox Backup Server: backing up {len(archives)} archive(s) …")
    rc, out, err = _bk_run([_pbs_bin(), "backup", *archives, "--backup-type", "host",
                            "--backup-id", spec["backup_id"], *ns], timeout=24 * 3600, env=env)
    if rc != 0:
        raise _BkError(f"PBS backup failed: {err.strip()[-400:]}")
    snaps = _pbs_snapshots(spec)
    newest = snaps[0]["id"] if snaps else None
    if newest and args.get("name"):
        _bk_run([_pbs_bin(), "snapshot", "notes", "update", newest, args["name"], *ns], timeout=120, env=env)
    keep = args.get("keep") or {}
    if keep:
        flags = []
        for k, v in keep.items():
            flags += [f"--{k.replace('_', '-')}", str(int(v))]
        _bk_run([_pbs_bin(), "prune", f"host/{spec['backup_id']}", *flags, *ns], timeout=3600, env=env)
        snaps = _pbs_snapshots(spec)
    return {"snapshot_id": newest, "snapshots": snaps}


def _bk_restore_pbs(spec, args, progress) -> dict:
    env, ns = _pbs_env(spec)
    snap = next((s for s in _pbs_snapshots(spec) if s["id"] == args.get("id")), None)
    if not snap:
        raise _BkError("Backup not found")
    if snap["mode"] == "image":
        dest = args.get("image_dest") or ""
        if not dest:
            raise _BkError("Specify a target file or device")
        rc, _o, err = _bk_run([_pbs_bin(), "restore", snap["id"], "disk.img", dest, *ns],
                              timeout=24 * 3600, env=env)
    else:
        rc, err = 0, ""
        for p in snap["paths"]:
            target = os.path.join(args["path"], p.strip("/").replace("/", "_")) \
                if args.get("target") == "path" else p
            progress(f"Restoring {p} to {target} …")
            rc, _o, err = _bk_run([_pbs_bin(), "restore", snap["id"], f"{_pbs_name(p)}.pxar", target,
                                   "--overwrite", "true", *ns], timeout=24 * 3600, env=env)
            if rc != 0:
                break
    if rc != 0:
        raise _BkError(f"PBS restore failed: {err.strip()[-400:]}")
    return {"restored": args.get("path") or args.get("image_dest") or "original location"}


# ---------------- Operating-system snapshots ----------------
def _fs_root_info():
    rc, out, _e = _bk_run(["findmnt", "-no", "FSTYPE,SOURCE,TARGET", "/"], timeout=20)
    parts = out.split()
    if len(parts) < 3:
        raise _BkError("File system could not be determined")
    return parts[0], parts[1].split("[")[0], parts[2]


def _lvm_names(source: str):
    rc, out, _e = _bk_run(["lvs", "--noheadings", "--separator", "|", "-o", "vg_name,lv_name", source], timeout=30)
    if rc != 0 or "|" not in out:
        return None
    vg, lv = out.strip().split("|", 1)
    return vg.strip(), lv.strip()


def _fs_snap(op: str, args: dict) -> dict:
    name = re.sub(r"[^A-Za-z0-9_-]", "_", str(args.get("name") or "snap"))[:40]
    if IS_WINDOWS:
        if op == "list":
            rc, out, err = _ps(
                "$v=@{};Get-CimInstance Win32_Volume|%{$v[$_.DeviceID]=$_.DriveLetter};"
                "Get-CimInstance Win32_ShadowCopy|%{[pscustomobject]@{id=$_.ID;"
                "time=[int64](([datetime]$_.InstallDate).ToUniversalTime()-[datetime]'1970-01-01').TotalMilliseconds;"
                "volume=$v[$_.VolumeName];device=$_.DeviceObject}}|ConvertTo-Json -Compress")
            data = json.loads(out or "[]") if out.strip() else []
            data = [data] if isinstance(data, dict) else data
            return {"kind": "vss", "snapshots": [{"id": d["id"], "time": d["time"],
                                                  "volume": d.get("volume") or "", "device": d.get("device")}
                                                 for d in data],
                    "info": "Windows shadow copies (VSS). Individual files/folders can be restored; "
                            "the whole system drive cannot be rolled back while running."}
        if op == "create":
            sid, _dev = _vss_create((args.get("volume") or "C:").rstrip("\\") + "\\")
            return {"id": sid}
        if op == "delete":
            _vss_delete(args["id"])
            return {}
        if op == "restore":
            snaps = {s["id"]: s for s in _fs_snap("list", {})["snapshots"]}
            s = snaps.get(args["id"])
            path = str(args.get("path") or "")
            if not s or len(path) < 3 or path[1:3] != ":\\":
                raise _BkError("Snapshot or path invalid (e.g. C:\\Users\\john\\Documents)")
            link = os.path.join(os.environ.get("ProgramData", "C:\\ProgramData"), f"bytera-shadow-{uuid.uuid4().hex[:8]}")
            _bk_run(["cmd", "/c", "mklink", "/d", link, s["device"] + "\\"], timeout=60)
            try:
                src = os.path.join(link, path[3:])
                dest = args.get("dest") or path
                if os.path.isdir(src):
                    rc, out, err = _bk_run(["robocopy", src, dest, "/E", "/COPY:DAT", "/R:1", "/W:1",
                                            "/NFL", "/NDL"], timeout=6 * 3600)
                    if rc >= 8:
                        raise _BkError(f"robocopy error {rc}: {(out + err)[-300:]}")
                else:
                    os.makedirs(os.path.dirname(dest), exist_ok=True)
                    shutil.copy2(src, dest)
            finally:
                _bk_run(["cmd", "/c", "rmdir", link], timeout=60)
            return {"note": f"{path} restored to {args.get('dest') or path}"}
        if op == "rollback":
            raise _BkError("Windows shadow copies cannot be fully rolled back - "
                           "please restore individual files/folders")
    fstype, source, mnt = _fs_root_info()
    if fstype == "btrfs":
        sdir = os.path.join(mnt, ".snapshots")
        if op == "list":
            items = []
            if os.path.isdir(sdir):
                for n in sorted(os.listdir(sdir)):
                    if n.startswith("bytera-"):
                        m = re.match(r"bytera-(\d+)-(.*)", n)
                        items.append({"id": n, "time": int(m.group(1)) * 1000 if m else 0,
                                      "name": m.group(2) if m else n})
            return {"kind": "btrfs", "snapshots": items,
                    "info": "btrfs snapshots (read-only) under /.snapshots. Files can be restored."}
        if op == "create":
            os.makedirs(sdir, exist_ok=True)
            sid = f"bytera-{int(time.time())}-{name}"
            rc, _o, err = _bk_run(["btrfs", "subvolume", "snapshot", "-r", mnt, os.path.join(sdir, sid)])
            if rc != 0:
                raise _BkError(err.strip()[-300:])
            return {"id": sid}
        if op == "delete":
            rc, _o, err = _bk_run(["btrfs", "subvolume", "delete", os.path.join(sdir, os.path.basename(args["id"]))])
            if rc != 0:
                raise _BkError(err.strip()[-300:])
            return {}
        snap_root = os.path.join(sdir, os.path.basename(args.get("id") or ""))
    elif fstype == "zfs":
        if op == "list":
            rc, out, err = _bk_run(["zfs", "list", "-H", "-p", "-t", "snapshot", "-o", "name,creation", "-d", "1", source])
            items = []
            for line in out.splitlines():
                n, c = line.split("\t")
                items.append({"id": n, "time": int(c) * 1000, "name": n.split("@", 1)[1]})
            return {"kind": "zfs", "snapshots": items, "info": f"ZFS snapshots of {source}."}
        if op == "create":
            sid = f"{source}@bytera-{name}"
            rc, _o, err = _bk_run(["zfs", "snapshot", sid])
            if rc != 0:
                raise _BkError(err.strip()[-300:])
            return {"id": sid}
        if op == "delete":
            if not str(args["id"]).startswith(source + "@"):
                raise _BkError("Invalid snapshot")
            rc, _o, err = _bk_run(["zfs", "destroy", args["id"]])
            if rc != 0:
                raise _BkError(err.strip()[-300:])
            return {}
        if op == "rollback":
            if mnt == "/":
                raise _BkError("The running root file system cannot be rolled back live - "
                               "please restore individual files")
            rc, _o, err = _bk_run(["zfs", "rollback", "-r", args["id"]])
            if rc != 0:
                raise _BkError(err.strip()[-300:])
            return {"note": "rolled back"}
        snap_root = os.path.join(mnt, ".zfs", "snapshot", str(args.get("id", "")).split("@", 1)[-1])
    else:
        names = _lvm_names(source)
        if not names:
            raise _BkError(f"File system {fstype} on {source} does not support snapshots "
                           "(btrfs, ZFS or LVM needed)")
        vg, lv = names
        if op == "list":
            rc, out, _e = _bk_run(["lvs", "--noheadings", "--separator", "|", "-o",
                                   "lv_name,lv_time,origin", "--config", "report/time_format=%s", vg])
            items = []
            for line in out.splitlines():
                p = [x.strip() for x in line.split("|")]
                if len(p) == 3 and p[2] == lv and p[0].startswith("bytera_"):
                    items.append({"id": f"{vg}/{p[0]}", "time": int(p[1]) * 1000 if p[1].isdigit() else 0,
                                  "name": p[0][7:]})
            return {"kind": "lvm", "snapshots": items,
                    "info": "LVM snapshots. Rollback is applied on the next reboot."}
        if op == "create":
            sid = f"{vg}/bytera_{name}"
            rc, _o, err = _bk_run(["lvcreate", "-s", "-n", f"bytera_{name}", "-l", "20%ORIGIN", f"{vg}/{lv}"])
            if rc != 0:
                raise _BkError(f"LVM snapshot failed (free space in the VG?): {err.strip()[-300:]}")
            return {"id": sid}
        if op == "delete":
            rc, _o, err = _bk_run(["lvremove", "-y", args["id"]])
            if rc != 0:
                raise _BkError(err.strip()[-300:])
            return {}
        if op == "rollback":
            rc, _o, err = _bk_run(["lvconvert", "--merge", args["id"]])
            if rc != 0:
                raise _BkError(err.strip()[-300:])
            return {"note": "Rollback scheduled - will be applied on the next reboot"}
        tmp = tempfile.mkdtemp(prefix="bytera-lvsnap-")
        rc, _o, err = _bk_run(["mount", "-o", "ro,nouuid" if fstype == "xfs" else "ro", f"/dev/{args['id']}", tmp])
        if rc != 0:
            os.rmdir(tmp)
            raise _BkError(err.strip()[-300:])
        try:
            return _fs_copy_back(tmp, mnt, args)
        finally:
            _bk_run(["umount", tmp])
            os.rmdir(tmp)
    if op == "rollback":
        raise _BkError("For this snapshot type, please restore individual files/folders")
    return _fs_copy_back(snap_root, mnt, args)


def _fs_copy_back(snap_root: str, mnt: str, args: dict) -> dict:
    path = os.path.abspath(str(args.get("path") or ""))
    rel = os.path.relpath(path, mnt)
    if rel.startswith(".."):
        raise _BkError("Path is not on this file system")
    src = os.path.join(snap_root, rel)
    if not os.path.exists(src):
        raise _BkError("Path does not exist in the snapshot")
    dest = args.get("dest") or path
    if os.path.isdir(src):
        os.makedirs(dest, exist_ok=True)
        rc, _o, err = _bk_run(["cp", "-a", src + "/.", dest + "/"], timeout=6 * 3600)
    else:
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        rc, _o, err = _bk_run(["cp", "-a", src, dest], timeout=6 * 3600)
    if rc != 0:
        raise _BkError(err.strip()[-300:])
    return {"note": f"{path} restored to {dest}"}


def _bk_dispatch(op: str, spec: dict, args: dict, progress) -> dict:
    pbs = spec.get("kind") == "pbs"
    if op == "backup":
        return _bk_backup_pbs(spec, args, progress) if pbs else _bk_backup_restic(spec, args, progress)
    if op == "snapshots":
        if pbs:
            return {"snapshots": _pbs_snapshots(spec)}
        with _Repo(spec) as rp:
            return {"snapshots": _restic_snapshots(rp)}
    if op == "restore":
        return _bk_restore_pbs(spec, args, progress) if pbs else _bk_restore_restic(spec, args, progress)
    if op == "forget":
        if pbs:
            env, ns = _pbs_env(spec)
            for sid in args.get("ids") or []:
                rc, _o, err = _bk_run([_pbs_bin(), "snapshot", "forget", sid, *ns], timeout=600, env=env)
                if rc != 0:
                    raise _BkError(err.strip()[-300:])
            return {"snapshots": _pbs_snapshots(spec)}
        with _Repo(spec) as rp:
            rc, _o, err = _restic(rp, ["forget", *(args.get("ids") or []), "--prune"], timeout=6 * 3600)
            if rc != 0:
                raise _BkError(err.strip()[-300:])
            return {"snapshots": _restic_snapshots(rp)}
    if op == "meta":
        if pbs:
            env, ns = _pbs_env(spec)
            if args.get("notes") is not None:
                _bk_run([_pbs_bin(), "snapshot", "notes", "update", args["id"], args["notes"] or "", *ns],
                        timeout=120, env=env)
            if args.get("protected") is not None:
                _bk_run([_pbs_bin(), "snapshot", "protected", "update", args["id"],
                         "true" if args["protected"] else "false", *ns], timeout=120, env=env)
            return {}
        if args.get("protected") is not None:
            with _Repo(spec) as rp:
                rc, _o, err = _restic(rp, ["tag", "--add" if args["protected"] else "--remove",
                                           "protected", args["id"]], timeout=600)
                if rc != 0:
                    raise _BkError(err.strip()[-300:])
        return {}
    if op == "ls":
        if pbs:
            raise _BkError("File view for PBS backups is in the PBS web interface - "
                           "here whole archives can be restored")
        with _Repo(spec) as rp:
            rc, out, err = _restic(rp, ["ls", "--json", args["id"], args.get("path") or "/"], timeout=600)
            if rc != 0:
                raise _BkError(err.strip()[-300:])
            base = (args.get("path") or "/").rstrip("/")
            entries = []
            for line in out.splitlines():
                try:
                    n = json.loads(line)
                except ValueError:
                    continue
                if n.get("struct_type") == "node" and n.get("path", "").rstrip("/") != base:
                    entries.append({k: n.get(k) for k in ("name", "type", "path", "size", "mtime")})
            return {"entries": entries}
    if op.startswith("fs-snap-"):
        return _fs_snap(op[8:], args)
    raise _BkError(f"Unknown action {op}")


@sio.on("backup-cmd", namespace="/agent")
async def on_backup_cmd(data):
    data = data or {}
    rid = data.get("requestId")
    loop = asyncio.get_event_loop()

    def progress(line):
        if sio.connected:
            asyncio.run_coroutine_threadsafe(
                sio.emit("backup-progress", {"id": DEVICE_ID, "requestId": rid, "line": str(line)[:500]},
                         namespace="/agent"), loop)

    def work():
        try:
            return {"ok": True, **(_bk_dispatch(str(data.get("op") or ""), data.get("spec") or {},
                                                data.get("args") or {}, progress) or {})}
        except _BkError as exc:
            return {"ok": False, "error": str(exc)}
        except Exception as exc:
            return {"ok": False, "error": f"{type(exc).__name__}: {exc}"}

    res = await loop.run_in_executor(None, work)
    await sio.emit("backup-result", {"id": DEVICE_ID, "requestId": rid, **res}, namespace="/agent")


# ------------------------------------------------------------------
# MAINTENANCE MODE (core): suspend protection mechanisms. The backend sends
# {"active", "until"}; when the time runs out, the agent also ends it itself.
# ------------------------------------------------------------------
_maint = {"active": False, "until": 0}


def _maintenance_active() -> bool:
    if not _maint["active"]:
        return False
    until = int(_maint.get("until") or 0)
    if until and until <= time.time() * 1000:
        _maint["active"] = False
        _print("[maintenance] maintenance mode expired")
        _usb_on_maintenance_change()
        return False
    return True


@sio.on("maintenance-mode", namespace="/agent")
async def on_maintenance_mode(data):
    data = data or {}
    was = _maint["active"]
    _maint["active"] = bool(data.get("active"))
    _maint["until"] = int(data.get("until") or 0)
    if was != _maint["active"]:
        _print(f"[maintenance] maintenance mode {'ACTIVE - protections suspended' if _maint['active'] else 'ended'}")
        await asyncio.get_event_loop().run_in_executor(None, _usb_on_maintenance_change)


# ------------------------------------------------------------------
# USB CONTROL (module "usbguard"): report plug/unplug and - in block mode -
# only pass new devices to the system after approval.
#   Linux:   /sys/bus/usb/devices/usb*/authorized_default = 0 -> new devices
#            stay unauthorized by the kernel (no drivers, no data) until
#            "authorized" = 1 is set. Hubs are released automatically
#            (otherwise devices behind them would be invisible).
#   Windows: new USB devices are disabled via pnputil right after detection
#            and re-enabled on approval (a short, technically unavoidable
#            detection gap). Hubs/host controllers stay active.
# Trusted devices are allowed automatically:
#   * by device ID (VID:PID, optionally serial number) - e.g. YubiKeys
#   * storage sticks via a SIGNED key file ".bytera-usbkey" in the root
#     directory. The file is signed with the backend key (Ed25519) and bound
#     to the stick's serial number - copying it to another stick is useless.
#     To check it, the stick is briefly mounted READ-ONLY (noexec); if the
#     file is invalid, it is locked again immediately.
# In maintenance mode nothing is blocked.
# ------------------------------------------------------------------
_usb = {"enabled": False, "block": False, "thread": None, "pending": set(),
        "trust": [], "pubkey": "", "revoked": set(), "loop": None}
_USB_SYS = "/sys/bus/usb/devices"
USB_KEYFILE = ".bytera-usbkey"


def _usb_read(path: str) -> str:
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as fh:
            return fh.read().strip()
    except Exception:
        return ""


def _usb_write(path: str, value: str) -> bool:
    try:
        with open(path, "w") as fh:
            fh.write(value)
        return True
    except Exception:
        return False


def _usb_list_linux() -> dict:
    out = {}
    try:
        names = os.listdir(_USB_SYS)
    except Exception:
        return out
    for n in names:
        if ":" in n:                      # skip interfaces
            continue
        base = os.path.join(_USB_SYS, n)
        vid = _usb_read(os.path.join(base, "idVendor"))
        if not vid:
            continue
        pid = _usb_read(os.path.join(base, "idProduct"))
        label = " ".join(x for x in (_usb_read(os.path.join(base, "manufacturer")),
                                     _usb_read(os.path.join(base, "product"))) if x)
        storage = False
        try:
            for sub in os.listdir(base):
                if sub.startswith(n + ":") and _usb_read(os.path.join(base, sub, "bInterfaceClass")) == "08":
                    storage = True
        except Exception:
            pass
        out[n] = {"name": f"{label or 'USB device'} ({vid}:{pid})",
                  "vid": vid.lower(), "pid": pid.lower(),
                  "serial": _usb_read(os.path.join(base, "serial")),
                  "hub": _usb_read(os.path.join(base, "bDeviceClass")) == "09",
                  "storage": storage,
                  "root": n.startswith("usb"),
                  "authorized": _usb_read(os.path.join(base, "authorized")) != "0"}
    return out


def _usb_list_windows() -> dict:
    import subprocess as _sp
    ps = ("Get-PnpDevice -PresentOnly | Where-Object { $_.InstanceId -like 'USB\\*' } | "
          "Select-Object InstanceId,FriendlyName,Class,Status,Service | ConvertTo-Json -Compress")
    try:
        r = _sp.run(["powershell", "-NoProfile", "-NonInteractive", "-Command", ps],
                    capture_output=True, text=True, errors="replace", timeout=30,
                    creationflags=0x08000000)
        data = json.loads(r.stdout or "[]")
    except Exception:
        return {}
    if isinstance(data, dict):
        data = [data]
    out = {}
    for d in data or []:
        iid = str(d.get("InstanceId") or "")
        if not iid:
            continue
        name = str(d.get("FriendlyName") or "USB device")
        up = iid.upper()
        m = re.search(r"VID_([0-9A-F]{4})&PID_([0-9A-F]{4})", up)
        seg = iid.split("\\")[-1]
        # A segment with '&' is a Windows-generated identifier, not a real
        # serial number - then no binding to the stick is possible.
        serial = "" if "&" in seg else seg
        out[iid] = {"name": name,
                    "vid": (m.group(1).lower() if m else ""), "pid": (m.group(2).lower() if m else ""),
                    "serial": serial,
                    # Only let through real hubs/controllers. Note: the
                    # "USB mass storage device" also has the class "USB"!
                    "hub": "ROOT_HUB" in up or "HUB" in name.upper()
                           or "HOST CONTROLLER" in name.upper(),
                    "storage": str(d.get("Service") or "").upper() == "USBSTOR",
                    "root": False,
                    "authorized": str(d.get("Status") or "").upper() != "ERROR"}
    return out


def _usb_set_block_default(block: bool) -> None:
    if IS_WINDOWS:
        return
    try:
        for n in os.listdir(_USB_SYS):
            if n.startswith("usb"):
                _usb_write(os.path.join(_USB_SYS, n, "authorized_default"), "0" if block else "1")
    except Exception:
        pass


def _usb_apply(dev: str, allow: bool) -> None:
    import subprocess as _sp
    if IS_WINDOWS:
        verb = "/enable-device" if allow else "/disable-device"
        try:
            _sp.run(["pnputil", verb, dev], capture_output=True, timeout=60,
                    creationflags=0x08000000)
        except Exception:
            pass
    else:
        _usb_write(os.path.join(_USB_SYS, dev, "authorized"), "1" if allow else "0")


def _usb_emit(payload: dict) -> None:
    loop = _usb.get("loop")
    if sio.connected and loop:
        payload["id"] = DEVICE_ID
        asyncio.run_coroutine_threadsafe(sio.emit("usb-event", payload, namespace="/agent"), loop)


def _usb_blocking() -> bool:
    return _usb["enabled"] and _usb["block"] and not _maintenance_active()


def _usb_on_maintenance_change() -> None:
    """Maintenance on: release everything. Maintenance off: arm the lock again."""
    if not _usb["enabled"]:
        return
    _usb_set_block_default(_usb_blocking())
    if not _usb_blocking():
        for dev in list(_usb["pending"]):
            _usb_apply(dev, True)
            _usb["pending"].discard(dev)


def _usb_id_trusted(info: dict) -> bool:
    for t in _usb["trust"]:
        if str(t.get("vid") or "").lower() != info.get("vid"):
            continue
        if t.get("pid") and str(t["pid"]).lower() != info.get("pid"):
            continue
        if t.get("serial") and str(t["serial"]) != info.get("serial"):
            continue
        return True
    return False


def _usb_verify_keyfile(raw: bytes, info: dict) -> str | None:
    """Checks a key file. Returns: label (valid) or None."""
    try:
        import base64 as _b64
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
        doc = json.loads(raw.decode("utf-8"))
        if doc.get("v") != 1 or not _usb["pubkey"]:
            return None
        kid = str(doc.get("kid") or "")
        if not kid or kid in _usb["revoked"]:
            return None
        vid, pid, serial = (str(doc.get(k) or "") for k in ("vid", "pid", "serial"))
        # Binding to THIS stick: serial number (and ID) must match.
        if not serial or serial != info.get("serial"):
            return None
        if vid.lower() != info.get("vid") or pid.lower() != info.get("pid"):
            return None
        msg = f"bytera-usbkey|v1|{kid}|{vid.lower()}|{pid.lower()}|{serial}|{doc.get('label','')}|{doc.get('iat',0)}"
        Ed25519PublicKey.from_public_bytes(_b64.b64decode(_usb["pubkey"])).verify(
            _b64.b64decode(doc.get("sig") or ""), msg.encode("utf-8"))
        return str(doc.get("label") or "key file")
    except Exception:
        return None


def _usb_read_keyfile_linux(dev: str) -> bytes | None:
    """Briefly authorize the stick, mount it read-only, read the key file."""
    import subprocess as _sp
    import tempfile as _tf
    _usb_write(os.path.join(_USB_SYS, dev, "authorized"), "1")
    devpath = os.path.realpath(os.path.join(_USB_SYS, dev))
    parts = []
    for _ in range(20):                       # wait up to 10 s for the block device
        time.sleep(0.5)
        try:
            for blk in os.listdir("/sys/block"):
                if not os.path.realpath(os.path.join("/sys/block", blk)).startswith(devpath):
                    continue
                subs = [p for p in os.listdir(os.path.join("/sys/block", blk)) if p.startswith(blk)]
                parts = ["/dev/" + p for p in subs] or ["/dev/" + blk]
        except Exception:
            pass
        if parts:
            break
    for part in parts:
        mnt = _tf.mkdtemp(prefix="bytera-usbchk-")
        try:
            r = _sp.run(["mount", "-o", "ro,noexec,nosuid,nodev", part, mnt],
                        capture_output=True, timeout=20)
            if r.returncode != 0:
                continue
            try:
                p = os.path.join(mnt, USB_KEYFILE)
                if os.path.isfile(p) and os.path.getsize(p) < 16384:
                    with open(p, "rb") as fh:
                        return fh.read()
            finally:
                _sp.run(["umount", mnt], capture_output=True, timeout=20)
        except Exception:
            pass
        finally:
            try:
                os.rmdir(mnt)
            except OSError:
                pass
    return None


def _win_removable_letters() -> set:
    try:
        import ctypes
        import string
        mask = ctypes.windll.kernel32.GetLogicalDrives()
        out = set()
        for i, letter in enumerate(string.ascii_uppercase):
            if mask & (1 << i) and ctypes.windll.kernel32.GetDriveTypeW(f"{letter}:\\") == 2:
                out.add(letter)
        return out
    except Exception:
        return set()


def _usb_read_keyfile_windows(before: set) -> bytes | None:
    for _ in range(20):                       # wait up to 10 s for the drive letter
        time.sleep(0.5)
        new = _win_removable_letters() - before
        for letter in sorted(new):
            p = f"{letter}:\\{USB_KEYFILE}"
            try:
                if os.path.isfile(p) and os.path.getsize(p) < 16384:
                    with open(p, "rb") as fh:
                        return fh.read()
            except Exception:
                pass
        if new:
            return None
    return None


def _usb_handle_new(dev: str, info: dict, letters_before: set) -> None:
    base = {"dev": dev, "name": info["name"], "vid": info.get("vid", ""),
            "pid": info.get("pid", ""), "serial": info.get("serial", ""),
            "storage": bool(info.get("storage"))}
    if not _usb_blocking():
        if _usb["enabled"] and _usb["block"]:
            _usb_apply(dev, True)              # maintenance mode: always allow
        _usb_emit({**base, "action": "add", "blocked": False,
                   "trusted": "maintenance" if _maintenance_active() else ""})
        return
    if info.get("hub"):
        _usb_apply(dev, True)                  # always let hubs through
        return
    if _usb_id_trusted(info):
        _usb_apply(dev, True)
        _usb_emit({**base, "action": "add", "blocked": False, "trusted": "id"})
        return
    if info.get("storage"):
        raw = (_usb_read_keyfile_windows(letters_before) if IS_WINDOWS
               else _usb_read_keyfile_linux(dev))
        label = _usb_verify_keyfile(raw, info) if raw else None
        if label:
            _usb_apply(dev, True)
            _usb_emit({**base, "action": "add", "blocked": False, "trusted": f"key:{label}"})
            return
    _usb_apply(dev, False)                     # block (Linux: revoke again)
    _usb["pending"].add(dev)
    _usb_emit({**base, "action": "add", "blocked": True, "trusted": ""})


def _usb_loop():
    lister = _usb_list_windows if IS_WINDOWS else _usb_list_linux
    known = lister()                           # do not report existing devices at startup
    letters = _win_removable_letters() if IS_WINDOWS else set()
    while _usb["enabled"]:
        time.sleep(3 if IS_WINDOWS else 1.5)
        try:
            _maintenance_active()              # detect expiry locally too
            cur = lister()
            for dev, info in cur.items():
                if dev in known or info.get("root"):
                    continue
                _usb_handle_new(dev, info, letters)
            for dev, info in known.items():
                if dev not in cur and not info.get("root"):
                    _usb["pending"].discard(dev)
                    _usb_emit({"action": "remove", "dev": dev, "name": info["name"],
                               "blocked": False})
            known = cur
            if IS_WINDOWS:
                letters = _win_removable_letters()
        except Exception:
            pass
    _usb["thread"] = None


@sio.on("usb-config", namespace="/agent")
async def on_usb_config(data):
    data = data or {}
    _usb["loop"] = asyncio.get_event_loop()
    _usb["enabled"] = bool(data.get("enabled"))
    _usb["block"] = bool(data.get("enabled")) and bool(data.get("block_new"))
    _usb["trust"] = list(data.get("trust") or [])
    _usb["pubkey"] = str(data.get("pubkey") or "")
    _usb["revoked"] = set(data.get("revoked") or [])
    _usb_set_block_default(_usb_blocking())
    t = _usb.get("thread")
    if _usb["enabled"] and (t is None or not t.is_alive()):
        t = threading.Thread(target=_usb_loop, daemon=True)
        _usb["thread"] = t
        t.start()
    _print(f"[usb] control {'active' if _usb['enabled'] else 'off'}"
           + (" (block mode)" if _usb["block"] else "")
           + (f", {len(_usb['trust'])} trusted device IDs" if _usb["trust"] else ""))


@sio.on("usb-decide", namespace="/agent")
async def on_usb_decide(data):
    data = data or {}
    dev = str(data.get("dev") or "")
    if not dev or dev not in _usb["pending"]:
        return
    allow = bool(data.get("allow"))
    await asyncio.get_event_loop().run_in_executor(None, _usb_apply, dev, allow)
    if allow:
        _usb["pending"].discard(dev)
    _print(f"[usb] {dev}: {'allowed' if allow else 'stays blocked'}")


# ------------------------------------------------------------------
# TEMPORARY USERS: create a local account with a random one-time password
# (Linux: useradd/chpasswd, Windows: net user). The agent monitors the expiry
# itself (persisted in tempusers.json, so it survives restarts):
#   '1h'/'2h'/'4h'/'24h' -> delete after expiry
#   'logoff'             -> delete once the user has no session after having
#                           logged in once ("at end of use")
#   'never'              -> never delete automatically
# ------------------------------------------------------------------
_TEMPUSER_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "tempusers.json")
_tempuser_lock = threading.Lock()
_tempuser_thread = {"t": None}


def _tempusers_load() -> dict:
    try:
        with open(_TEMPUSER_FILE, "r", encoding="utf-8") as fh:
            return json.load(fh)
    except Exception:
        return {}


def _tempusers_save(data: dict) -> None:
    try:
        with open(_TEMPUSER_FILE, "w", encoding="utf-8") as fh:
            json.dump(data, fh)
    except Exception:
        pass


def _tempuser_sessions(username: str) -> bool:
    """Does the user currently have a session? (who/quser, best effort)"""
    import subprocess as _sp
    try:
        if IS_WINDOWS:
            out = _sp.run("quser", shell=True, capture_output=True, text=True,
                          errors="replace", timeout=20).stdout or ""
        else:
            out = _sp.run(["who"], capture_output=True, text=True,
                          errors="replace", timeout=20).stdout or ""
        return any(line.split() and username.lower() in line.split()[0].lower()
                   for line in out.splitlines())
    except Exception:
        return False


def _tempuser_delete(username: str) -> bool:
    import subprocess as _sp
    try:
        if IS_WINDOWS:
            _sp.run(f'net user "{username}" /delete', shell=True,
                    capture_output=True, timeout=60)
        else:
            _sp.run(["pkill", "-KILL", "-u", username], capture_output=True, timeout=30)
            _sp.run(["userdel", "-r", username], capture_output=True, timeout=60)
        _print(f"[tempuser] user {username} deleted")
        return True
    except Exception as exc:
        _print(f"[tempuser] deleting {username} failed: {exc}")
        return False


def _tempuser_watch_loop():
    while True:
        time.sleep(60)
        try:
            with _tempuser_lock:
                data = _tempusers_load()
            changed = False
            now = time.time()
            for name, info in list(data.items()):
                mode = info.get("mode")
                drop = False
                if mode == "until" and now >= float(info.get("until") or 0):
                    drop = True
                elif mode == "logoff":
                    if _tempuser_sessions(name):
                        if not info.get("seen"):
                            info["seen"] = True
                            changed = True
                    elif info.get("seen"):
                        drop = True        # was logged in, now no longer
                if drop:
                    _tempuser_delete(name)
                    data.pop(name, None)
                    changed = True
            if changed:
                with _tempuser_lock:
                    _tempusers_save(data)
        except Exception:
            pass


def _tempuser_create(expiry: str) -> dict:
    import secrets as _sec
    import subprocess as _sp
    username = "temp_" + "".join(_sec.choice("abcdefghjkmnpqrstuvwxyz23456789") for _ in range(6))
    alphabet = "ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789!#+-"
    password = "".join(_sec.choice(alphabet) for _ in range(16))
    if IS_WINDOWS:
        r = _sp.run(f'net user "{username}" "{password}" /add /comment:"BYTERA temp user"',
                    shell=True, capture_output=True, text=True, errors="replace", timeout=60)
        if r.returncode != 0:
            return {"ok": False, "error": (r.stderr or r.stdout or "net user failed").strip()[:300]}
        _sp.run(f'net localgroup Users "{username}" /add', shell=True, capture_output=True, timeout=30)
        note = "Local Windows account (group: Users)."
    else:
        if hasattr(os, "geteuid") and os.geteuid() != 0:
            return {"ok": False, "error": "agent is not running as root"}
        r = _sp.run(["useradd", "-m", "-s", "/bin/bash", "-c", "BYTERA temp user", username],
                    capture_output=True, text=True, errors="replace", timeout=60)
        if r.returncode != 0:
            return {"ok": False, "error": (r.stderr or "useradd failed").strip()[:300]}
        r = _sp.run(["chpasswd"], input=f"{username}:{password}", text=True,
                    capture_output=True, timeout=30)
        if r.returncode != 0:
            _sp.run(["userdel", "-r", username], capture_output=True, timeout=30)
            return {"ok": False, "error": "setting the password failed"}
        note = "Local Linux account with a home directory."
    hours = {"1h": 1, "2h": 2, "4h": 4, "24h": 24}.get(expiry)
    with _tempuser_lock:
        data = _tempusers_load()
        if hours:
            data[username] = {"mode": "until", "until": time.time() + hours * 3600}
            note += f" Will be deleted automatically in {hours} h."
        elif expiry == "logoff":
            data[username] = {"mode": "logoff", "seen": False}
            note += " Will be deleted after logoff (end of use)."
        else:
            note += " No automatic expiry."
        _tempusers_save(data)
    t = _tempuser_thread.get("t")
    if t is None or not t.is_alive():
        t = threading.Thread(target=_tempuser_watch_loop, daemon=True)
        _tempuser_thread["t"] = t
        t.start()
    _print(f"[tempuser] user {username} created (expiry: {expiry})")
    return {"ok": True, "username": username, "password": password, "note": note}


@sio.on("tempuser-create", namespace="/agent")
async def on_tempuser_create(data):
    data = data or {}
    loop = asyncio.get_event_loop()
    try:
        res = await loop.run_in_executor(None, _tempuser_create,
                                         str(data.get("expiry") or "1h"))
    except Exception as exc:
        res = {"ok": False, "error": str(exc)[:300]}
    res["requestId"] = data.get("requestId")
    res["id"] = DEVICE_ID
    await sio.emit("tempuser-result", res, namespace="/agent")


# ------------------------------------------------------------------
# BLACKBOX "last state": every X minutes (configured by the backend) report a
# small state snapshot: desktop screenshot (downscaled), metrics and the last
# log lines. If the device goes offline, the dashboard shows the last reported
# state. The backend stores metrics as DELTAS and discards the old screenshot
# as soon as a new one arrives.
# ------------------------------------------------------------------
_blackbox = {"enabled": False, "interval": 5, "thread": None, "last": 0.0}


_SHOT_FILENAME = "rmm-shot-helper.py"
_SHOT_SOURCE = r"""# Automatically generated by agent.py - one screenshot of the user's desktop.
import io, socket, sys
port, key, size, quality = int(sys.argv[1]), sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
s = socket.create_connection(("127.0.0.1", port), timeout=10)
data = b""
try:
    import mss
    from PIL import Image
    try:
        import ctypes
        ctypes.windll.shcore.SetProcessDpiAwareness(2)
    except Exception:
        pass
    with mss.mss() as sct:
        raw = sct.grab(sct.monitors[0])
    img = Image.frombytes("RGB", raw.size, raw.bgra, "raw", "BGRX")
    img.thumbnail((size, size))
    b = io.BytesIO()
    img.save(b, "JPEG", quality=quality)
    data = b.getvalue()
except Exception as e:
    data = b"ERR " + repr(e).encode()[:300]
s.sendall(key.encode() + data)
s.close()
"""


def _user_session_shot(size: int, quality: int) -> bytes | None:
    """Windows service (session 0): take the screenshot in the user's session."""
    import secrets
    import socket as _socket
    if not _win_user_sessions():
        return None
    _win_let_users_read()
    srv = _socket.socket(_socket.AF_INET, _socket.SOCK_STREAM)
    try:
        srv.bind(("127.0.0.1", 0))
        srv.listen(1)
        srv.settimeout(15)
        key = secrets.token_hex(16)
        script = _write_user_script(_SHOT_FILENAME, _SHOT_SOURCE)
        if not _win_start_in_user_session([sys.executable, "-E", "-s", script, str(srv.getsockname()[1]), key, str(size), str(quality)]):
            return None
        conn, _ = srv.accept()
        with conn:
            conn.settimeout(15)
            buf = b""
            while len(buf) < 8_000_000:
                part = conn.recv(65536)
                if not part:
                    break
                buf += part
        if not buf.startswith(key.encode()):
            return None
        data = buf[len(key):]
        if data.startswith(b"ERR "):
            _print(f"[screenshot] {data[4:].decode(errors='replace')}")
            return None
        return data or None
    except Exception as e:
        _print(f"[screenshot] user session: {e}")
        return None
    finally:
        srv.close()


# A screenshot goes along with an alert (rule in the module "notify"). The person at the device
# is told about it.
@sio.on("alert-shot", namespace="/agent")
async def on_alert_shot(data):
    data = data or {}
    loop = asyncio.get_event_loop()

    def work():
        if _needs_session_helper():
            raw = _user_session_shot(1600, 70)
            return base64.b64encode(raw).decode() if raw else None
        return _blackbox_shot(1600, 70, all_monitors=True)
    try:
        shot = await loop.run_in_executor(None, work)
    except Exception as e:
        shot = None
        _print(f"[alert-shot] {e}")
    if shot:
        await loop.run_in_executor(None, _tell_user, "BYTERA RMM", _at("alert_shot", reason=str(data.get("reason") or "")[:160]))
    await sio.emit("alert-shot-result", {"requestId": data.get("requestId"), "shot": shot}, namespace="/agent")


def _tell_user(title: str, text: str) -> None:
    """Short notice on the desktop of the signed-in user (best effort)."""
    try:
        if IS_WINDOWS or IS_MACOS:
            _win_ask_native(title, text, 30, ask=False)
        elif os.environ.get("DISPLAY"):
            import shutil as _sh
            if _sh.which("notify-send"):
                _run(["notify-send", title, text], timeout=5)
    except Exception:
        pass


# ------------------------------------------------------------------
# WATCHTOWER: chosen agents watch the backend. If it stays unreachable for some minutes although
# this device has a connection, the agent itself sends the alarm to a webhook - the backend
# cannot do that any more. Configured in the module "notify" (tab "Watchtower").
# ------------------------------------------------------------------
_WATCH_FILE = Path(__file__).resolve().parent / "watchtower.json"
_watch = {"cfg": None, "thread": None, "down_since": None, "alerted": 0.0}


def _watch_store(cfg) -> None:
    """Remember across a restart of the agent. The webhook address is a secret: only for the service."""
    try:
        if not cfg:
            _WATCH_FILE.unlink(missing_ok=True)
            return
        if not _WATCH_FILE.exists():
            _WATCH_FILE.touch(mode=0o600)
            if IS_WINDOWS:
                _run(["icacls", str(_WATCH_FILE), "/inheritance:r", "/grant:r", "*S-1-5-18:F", "*S-1-5-32-544:F"], timeout=30)
        _WATCH_FILE.write_text(json.dumps(cfg), encoding="utf-8")
    except OSError as e:
        _print(f"[watchtower] settings not storable: {e}")


def _watch_send(cfg: dict, head: str, body: str, level: str) -> None:
    """Webhook like the module "notify" sends it (Discord embed, own template or JSON)."""
    import urllib.request
    v = {"head": head, "body": body, "message": body, "client": DEVICE_NAME, "tenant": "—", "location": "—",
         "service": "Watchtower", "level": level, "timestamp": int(time.time() * 1000)}
    headers = {"Content-Type": "application/json", "User-Agent": "Mozilla/5.0", "Accept": "application/json",
               **{str(k): str(x) for k, x in (cfg.get("headers") or {}).items()}}
    tpl = (cfg.get("template") or "").strip()
    if cfg.get("type") == "discord":
        data = json.dumps({"embeds": [{"title": head, "description": body, "color": 0x22C55E if level == "success" else 0xEF4444,
                                       "footer": {"text": f"BYTERA RMM - Watchtower on {DEVICE_NAME}"}}]})
    elif tpl:
        data = tpl
        for k, x in v.items():
            data = data.replace("{" + k + "}", json.dumps(str(x), ensure_ascii=False)[1:-1])
    else:
        data = json.dumps(v)
    req = urllib.request.Request(cfg["url"], data=data.encode("utf-8"), headers=headers, method="POST")
    with urllib.request.urlopen(req, timeout=15):
        pass


def _watch_backend_up() -> bool:
    """Any answer of the backend itself counts; 502-504 and 52x come from a proxy in front of a dead one."""
    import urllib.error
    import urllib.request
    try:
        with urllib.request.urlopen(BACKEND_URL.rstrip("/") + "/api/security/info", timeout=10):
            return True
    except urllib.error.HTTPError as e:
        return e.code not in (502, 503, 504) and not 520 <= e.code <= 530
    except Exception:
        return False


def _watch_online(cfg: dict) -> bool:
    """Does this device have a connection at all? Otherwise the fault is here, not at the backend."""
    import socket as _socket
    from urllib.parse import urlsplit
    u = urlsplit(cfg.get("url") or "")
    for host, port in ((u.hostname, u.port or (443 if u.scheme == "https" else 80)), ("1.1.1.1", 443), ("9.9.9.9", 443)):
        if not host:
            continue
        try:
            _socket.create_connection((host, port), timeout=5).close()
            return True
        except OSError:
            continue
    return False


def _watch_step(now: float) -> None:
    cfg = _watch["cfg"]
    if not cfg:
        _watch.update(down_since=None, alerted=0.0)
        return
    if sio.connected or _watch_backend_up():
        if _watch["alerted"]:
            mins = max(1, round((now - _watch["down_since"]) / 60))
            _watch_send(cfg, "BYTERA backend is back", f"{BACKEND_URL} answers again after {mins} min.", "success")
        _watch.update(down_since=None, alerted=0.0)
        return
    if _watch["down_since"] is None:
        _watch["down_since"] = now
    down = now - _watch["down_since"]
    if down < cfg["minutes"] * 60 or (_watch["alerted"] and now - _watch["alerted"] < 6 * 3600):
        return
    if not _watch_online(cfg):
        _watch["down_since"] = None              # our own line is dead: start counting anew afterwards
        return
    _watch_send(cfg, "BYTERA backend is DOWN", f"{BACKEND_URL} has not answered for {round(down / 60)} min "
                f"(seen from {DEVICE_NAME}, which has a connection).", "danger")
    _watch["alerted"] = now
    _print("[watchtower] backend unreachable - alarm sent")


def _watch_loop() -> None:
    while True:
        time.sleep(20)
        try:
            _watch_step(time.time())
        except Exception as e:
            _print(f"[watchtower] {type(e).__name__}: {e}")


def _watch_apply(cfg) -> None:
    ok = isinstance(cfg, dict) and str(cfg.get("url") or "").startswith(("https://", "http://"))
    _watch["cfg"] = {**cfg, "minutes": max(1, min(int(cfg.get("minutes") or 5), 1440))} if ok else None
    if _watch["cfg"] and _watch["thread"] is None:
        _watch["thread"] = threading.Thread(target=_watch_loop, daemon=True, name="watchtower")
        _watch["thread"].start()


@sio.on("watchtower-config", namespace="/agent")
async def on_watchtower_config(data):
    cfg = (data or {}).get("cfg")
    if cfg != _watch.get("raw", 0):
        _watch["raw"] = cfg
        _watch_apply(cfg)
        _watch_store(cfg)


@sio.on("watchtower-test", namespace="/agent")
async def on_watchtower_test(data):
    data = data or {}
    res = {"requestId": data.get("requestId"), "ok": True}
    try:
        if not _watch["cfg"]:
            raise RuntimeError("the settings have not arrived on the device yet")
        await asyncio.get_event_loop().run_in_executor(None, _watch_send, _watch["cfg"], "Watchtower test",
                                                       f"{DEVICE_NAME} watches {BACKEND_URL} and can send the alarm.", "success")
    except Exception as e:
        res.update(ok=False, error=f"{type(e).__name__}: {e}"[:300])
    await sio.emit("watchtower-test-result", res, namespace="/agent")


try:                                             # the backend may be down right when the agent starts
    if _WATCH_FILE.exists():
        _watch_apply(json.loads(_WATCH_FILE.read_text(encoding="utf-8")))
except Exception as _e:
    _print(f"[watchtower] stored settings not readable: {_e}")


def _blackbox_shot(size: int = 800, quality: int = 40, all_monitors: bool = False) -> str | None:
    """Small JPEG screenshot (base64) - None if no display is reachable."""
    if _needs_session_helper():
        raw = _user_session_shot(size, quality)
        return base64.b64encode(raw).decode() if raw else None
    try:
        import mss
        from PIL import Image
        import io as _io
        import base64 as _b64
        with mss.mss() as sct:
            mon = sct.monitors[0] if all_monitors or len(sct.monitors) < 2 else sct.monitors[1]
            raw = sct.grab(mon)
        img = Image.frombytes("RGB", raw.size, raw.bgra, "raw", "BGRX")
        img.thumbnail((size, size))
        buf = _io.BytesIO()
        img.save(buf, "JPEG", quality=quality)
        return _b64.b64encode(buf.getvalue()).decode()
    except Exception:
        return None


def _blackbox_loop(loop):
    while True:
        time.sleep(10)
        try:
            if not _blackbox["enabled"] or not sio.connected:
                continue
            if time.time() - _blackbox["last"] < _blackbox["interval"] * 60:
                continue
            _blackbox["last"] = time.time()
            payload = {
                "id": DEVICE_ID,
                "metrics": collect_metrics(),
                "log": "\n".join(str(x) for x in list(_CONSOLE_BUFFER)[-120:]),
            }
            shot = _blackbox_shot()
            if shot:
                payload["shot"] = shot
            asyncio.run_coroutine_threadsafe(
                sio.emit("blackbox-snap", payload, namespace="/agent"), loop)
        except Exception:
            pass


@sio.on("blackbox-config", namespace="/agent")
async def on_blackbox_config(data):
    data = data or {}
    _blackbox["enabled"] = bool(data.get("enabled"))
    try:
        _blackbox["interval"] = max(1, min(int(data.get("interval_min") or 5), 240))
    except (TypeError, ValueError):
        _blackbox["interval"] = 5
    _blackbox["last"] = 0.0          # report a state promptly on a config change
    t = _blackbox.get("thread")
    if _blackbox["enabled"] and (t is None or not t.is_alive()):
        t = threading.Thread(target=_blackbox_loop,
                             args=(asyncio.get_event_loop(),), daemon=True)
        _blackbox["thread"] = t
        t.start()


def _job_progress(request_id, pct=None, detail=None, line=None, done=None, total=None):
    """Generic progress for the backend job that sent a request
    ("job-progress" -> progress bar in the task display). Works from the
    event loop AND from worker threads; never raises."""
    if not request_id:
        return
    payload = {"requestId": request_id}
    for k, v in (("pct", pct), ("detail", detail), ("line", line), ("done", done), ("total", total)):
        if v is not None:
            payload[k] = v
    try:
        loop = _AGENT_LOOP
        try:
            running = asyncio.get_running_loop()
        except RuntimeError:
            running = None
        if running is not None:
            running.create_task(sio.emit("job-progress", payload, namespace="/agent"))
        elif loop is not None:
            asyncio.run_coroutine_threadsafe(sio.emit("job-progress", payload, namespace="/agent"), loop)
    except Exception:
        pass


@sio.on("software-install", namespace="/agent")
async def on_software_install(data):
    """Software rollout (module "software"): download the installation files
    from the backend and run the install command. Placeholders in the command:
    {dir} = download folder, {file} = first file (full path)."""
    data = data or {}
    request_id = data.get("requestId")
    loop = asyncio.get_event_loop()

    def _work():
        import shutil as _sh
        import subprocess as _sp
        import tempfile as _tf
        out, code = "", -1
        tdir = _tf.mkdtemp(prefix="bytera-sw-")
        try:
            first = ""
            files = data.get("files") or []
            for i, f in enumerate(files):
                name = os.path.basename(str(f.get("name") or "file"))
                _job_progress(request_id, pct=5 + 55 * i / max(1, len(files)),
                              detail=f"Download {name} ({i + 1}/{len(files)})")
                blob = _backend_fetch(str(f.get("path") or ""), timeout=600,
                                      limit=2 * 1024 * 1024 * 1024)
                p = os.path.join(tdir, name)
                with open(p, "wb") as fh:
                    fh.write(blob)
                if not first:
                    first = p
            cmd = str(data.get("command") or "").replace("{dir}", tdir).replace("{file}", first)
            if not cmd and first:
                # No command: silently install known formats directly.
                low = first.lower()
                if low.endswith(".msi"):
                    cmd = f'msiexec /i "{first}" /qn /norestart'
                elif low.endswith(".exe"):
                    cmd = f'"{first}" /S'
                elif low.endswith(".deb"):
                    cmd = f'apt-get install -y "{first}" || dpkg -i "{first}"'
                elif low.endswith(".rpm"):
                    cmd = f'rpm -i "{first}"'
            if not cmd:
                return "No install command specified", 2
            _job_progress(request_id, pct=65, detail="Installing …", line=cmd[:300])
            res = _sp.run(cmd, shell=True, cwd=tdir, capture_output=True,
                          text=True, errors="replace", timeout=1800)
            out = ((res.stdout or "") + (res.stderr or ""))[-6000:]
            code = res.returncode
            return out, code
        except Exception as exc:
            return f"{out}\n{exc}", code if code >= 0 else 1
        finally:
            _sh.rmtree(tdir, ignore_errors=True)

    try:
        out, code = await loop.run_in_executor(None, _work)
    except Exception as exc:
        out, code = str(exc), 1
    await sio.emit("software-install-result", {
        "id": DEVICE_ID, "requestId": request_id, "code": code, "output": out,
    }, namespace="/agent")


@sio.on("migrate-server", namespace="/agent")
async def on_migrate_server(data):
    """Backend migration: the (old) backend announces the NEW server address.
    The agent writes it to its .env and restarts - from then on it connects to
    the new backend. Since the backend's data/.env is migrated along, the agent
    token and E2E/TLS pinning stay valid."""
    from urllib.parse import urlparse
    url = str((data or {}).get("url") or "").strip().rstrip("/")
    p = urlparse(url)
    if p.scheme not in ("http", "https") or not p.netloc:
        _print(f"[migrate] received an invalid new server address: {url!r}")
        return
    if url == BACKEND_URL.rstrip("/"):
        return  # already set correctly
    _print(f"[migrate] new backend address: {url} - applying and restarting")
    try:
        _env_store({"BACKEND_URL": url})
    except Exception as e:
        _print(f"[migrate] could not write .env: {e}")
        return

    async def _restart_soon():
        await asyncio.sleep(1.5)   # let the ack/logs flush out first
        try:
            await sio.disconnect()
        except Exception:
            pass
        os.execv(sys.executable, [sys.executable] + sys.argv)

    asyncio.get_event_loop().create_task(_restart_soon())


@sio.on("term-open", namespace="/agent")
async def on_term_open(data):
    """Starts a real interactive shell session."""
    session_id = data.get("session")
    shell = data.get("shell", "auto")
    mode = data.get("mode") if data.get("mode") in ("admin", "user") else "admin"
    cols = int(data.get("cols", 80))
    rows = int(data.get("rows", 24))
    if not session_id:
        return
    _terminals_gone.discard(session_id)      # the id is reused on restart

    if IS_WINDOWS and mode == "user":
        # Without our own SSH server there is no clean console login on
        # Windows (runas & co. open their own windows on the desktop).
        await sio.emit("term-output", {
            "id": DEVICE_ID, "session": session_id,
            "data": "\x1b[33m[User login is not available on Windows - "
                    "starting a normal shell.]\x1b[0m\r\n",
        }, namespace="/agent")
        mode = "admin"

    # IMMEDIATE marker: proves that THIS (new) agent code is running. If the
    # user does not see this line, the client is still running the OLD agent.py
    # (process not restarted after the update).
    what = "login (user sign-in)" if mode == "user" else f"{shell} shell"
    await sio.emit("term-output", {
        "id": DEVICE_ID, "session": session_id,
        "data": f"\x1b[90m[Agent starting {what}…]\x1b[0m\r\n",
    }, namespace="/agent")

    if mode == "user" and not IS_WINDOWS:
        try:
            if os.geteuid() != 0:
                await sio.emit("term-output", {
                    "id": DEVICE_ID, "session": session_id,
                    "data": "\x1b[33m[Note: the agent is not running as root - "
                            "the sign-in may fail.]\x1b[0m\r\n",
                }, namespace="/agent")
        except Exception:
            pass

    # Already open? Close it first (restart).
    old = _terminals.pop(session_id, None)
    if old:
        try:
            old.close()
        except Exception:
            pass

    loop = asyncio.get_event_loop()
    try:
        if IS_WINDOWS:
            term = _WinTerminal(session_id, shell, cols, rows, loop)
        else:
            term = _PosixTerminal(session_id, shell, cols, rows, loop, mode)
        _terminals[session_id] = term
    except ImportError as e:
        # pywinpty is missing or broken. First try to repair it ourselves -
        # that covers the most common case (leftovers of an old version or the
        # colliding package 'winpty'). If that fails, the shell keeps running
        # in the limited pipe mode instead of not at all.
        diag = _winpty_diagnose()
        _print(f"[term] pywinpty import failed: {e}\n{diag}")
        term = None
        if _winpty_repair():
            try:
                term = _WinTerminal(session_id, shell, cols, rows, loop)
                await sio.emit("term-output", {
                    "id": DEVICE_ID, "session": session_id,
                    "data": "\x1b[32m[pywinpty was repaired.]\x1b[0m\r\n",
                }, namespace="/agent")
            except Exception as e2:
                _print(f"[term] still no ConPTY after repair: {e2}")
                term = None
        if term is None:
            await sio.emit("term-output", {
                "id": DEVICE_ID, "session": session_id,
                "data": "\r\n\x1b[33mNo ConPTY available "
                        f"({e}).\x1b[0m\r\n"
                        + "".join(f"\x1b[90m{l}\x1b[0m\r\n" for l in diag.split("\n"))
                        + "\x1b[90mNote: a 'pip install pywinpty' usually "
                          "is not enough - a leftover is on the search path. Manually: "
                          "pip uninstall -y winpty pywinpty && pip install pywinpty"
                          "\x1b[0m\r\n",
            }, namespace="/agent")
            try:
                term = _WinPipeTerminal(session_id, shell, cols, rows, loop)
            except Exception as e3:
                await sio.emit("term-output", {
                    "id": DEVICE_ID, "session": session_id,
                    "data": f"\r\n\x1b[31mThe fallback mode also failed: {e3}\x1b[0m\r\n",
                }, namespace="/agent")
                await sio.emit("term-exit", {"id": DEVICE_ID, "session": session_id},
                               namespace="/agent")
                return
        _terminals[session_id] = term
    except Exception as e:
        import traceback
        _print(f"[term] shell start failed: {e}\n{traceback.format_exc()}")
        await sio.emit("term-output", {
            "id": DEVICE_ID, "session": session_id,
            "data": f"\r\n\x1b[31mTerminal error: {e}\x1b[0m\r\n",
        }, namespace="/agent")
        await sio.emit("term-exit", {"id": DEVICE_ID, "session": session_id}, namespace="/agent")


@sio.on("term-input", namespace="/agent")
async def on_term_input(data):
    term = _terminals.get(data.get("session"))
    if term:
        term.write(data.get("data", ""))
    elif data.get("session") and data.get("session") not in _terminals_gone:
        # The shell is gone (agent restarted, process ended) but a dashboard
        # still types into it - e.g. after re-attaching to a kept session.
        # Report the end ONCE so the window shows "[Session ended]" instead of
        # silently swallowing the keys.
        _terminals_gone.add(data.get("session"))
        if len(_terminals_gone) > 500:
            _terminals_gone.clear()
        else:
            pass
        try:
            await sio.emit("term-exit", {"id": DEVICE_ID, "session": data.get("session")}, namespace="/agent")
        except Exception:
            pass
    else:
        pass


# Session ids already reported as ended by on_term_input (report only once).
_terminals_gone: set = set()


@sio.on("term-resize", namespace="/agent")
async def on_term_resize(data):
    term = _terminals.get(data.get("session"))
    if term:
        term.resize(int(data.get("cols", 80)), int(data.get("rows", 24)))


@sio.on("term-close", namespace="/agent")
async def on_term_close(data):
    term = _terminals.pop(data.get("session"), None)
    if term:
        term.close()


# --------------------------------------------------------------
# Agent console: the dashboard reads along this agent's log
# (history from the rolling buffer + live lines).
# --------------------------------------------------------------

@sio.on("agent-console-open", namespace="/agent")
async def on_agent_console_open(data=None):
    _console_stream["on"] = True
    history = "\r\n".join(_CONSOLE_BUFFER)
    if history:
        history += "\r\n"
    await sio.emit("agent-console-history",
                   {"id": DEVICE_ID, "data": history}, namespace="/agent")


@sio.on("agent-console-close", namespace="/agent")
async def on_agent_console_close(data=None):
    _console_stream["on"] = False


# --------------------------------------------------------------
# Remote commands: list the file system (File Station in the dashboard)
# --------------------------------------------------------------

def _list_windows_drives() -> list[dict]:
    """
    Determines ALL drives on Windows (local disks, USB, CD, and mapped network
    drives) via psutil - more reliable than the outdated 'wmic', which often no
    longer exists on newer Windows versions.
    """
    drives = []
    try:
        # all=True also includes network drives and removable media
        for part in psutil.disk_partitions(all=True):
            mount = part.mountpoint
            if not mount:
                continue
            # type marker for a nice label (local vs. network drive)
            is_network = "remote" in (part.opts or "").lower() or part.fstype == ""
            try:
                usage = psutil.disk_usage(mount)
                size = usage.total
            except Exception:
                size = 0
            label = mount.rstrip("\\")
            if is_network:
                label += "  (network drive)"
            drives.append({
                "name": label,
                "path": mount if mount.endswith("\\") else mount + "\\",
                "isDir": True,
                "size": size,
                "mtime": 0,
            })
    except Exception:
        pass

    return drives or [{"name": "C:", "path": "C:\\", "isDir": True, "size": 0, "mtime": 0}]


def _perm_string(mode: int, is_dir: bool, is_link: bool = False) -> str:
    """Builds an 'ls -al'-style permission string, e.g. 'drwxr-xr-x'."""
    import stat as _stat
    if is_link:
        type_char = "l"
    elif is_dir:
        type_char = "d"
    elif _stat.S_ISCHR(mode):
        type_char = "c"
    elif _stat.S_ISBLK(mode):
        type_char = "b"
    elif _stat.S_ISFIFO(mode):
        type_char = "p"
    elif _stat.S_ISSOCK(mode):
        type_char = "s"
    else:
        type_char = "-"
    perms = ""
    for who, r, w, x in (
        ("USR", _stat.S_IRUSR, _stat.S_IWUSR, _stat.S_IXUSR),
        ("GRP", _stat.S_IRGRP, _stat.S_IWGRP, _stat.S_IXGRP),
        ("OTH", _stat.S_IROTH, _stat.S_IWOTH, _stat.S_IXOTH),
    ):
        perms += "r" if mode & r else "-"
        perms += "w" if mode & w else "-"
        perms += "x" if mode & x else "-"
    return type_char + perms


def _owner_group(stat_res) -> tuple[str, str]:
    """Determines owner and group names (Linux/Mac). On Windows or with
    missing modules, the numeric UID/GID is returned."""
    uid = getattr(stat_res, "st_uid", 0)
    gid = getattr(stat_res, "st_gid", 0)
    owner, group = str(uid), str(gid)
    if not IS_WINDOWS:
        try:
            import pwd
            owner = pwd.getpwuid(uid).pw_name
        except Exception:
            pass
        try:
            import grp
            group = grp.getgrgid(gid).gr_name
        except Exception:
            pass
    return owner, group


def _entry_meta(full_path: str, is_dir: bool) -> dict:
    """Collects size, mtime, permissions, owner, group and octal mode of a
    file/folder - as 'ls -al' would show it."""
    import stat as _stat
    meta = {"size": 0, "mtime": 0, "perms": "", "owner": "", "group": "",
            "mode": "", "is_link": False}
    try:
        is_link = os.path.islink(full_path)
        st = os.lstat(full_path) if is_link else os.stat(full_path)
        meta["size"] = st.st_size
        meta["mtime"] = int(st.st_mtime * 1000)
        meta["is_link"] = is_link
        meta["perms"] = _perm_string(st.st_mode, is_dir, is_link)
        meta["mode"] = oct(_stat.S_IMODE(st.st_mode))[-3:]
        owner, group = _owner_group(st)
        meta["owner"], meta["group"] = owner, group
    except Exception:
        pass
    return meta


def _list_directory(path: str) -> list[dict]:
    """Lists the contents of a folder. For an empty path: show drives or root/home."""
    if not path:
        if IS_WINDOWS:
            return _list_windows_drives()
        # Linux/Mac: show root, home and all mounted partitions
        home = str(Path.home())
        entries = [
            {"name": "/ (root)", "path": "/", "isDir": True, "size": 0, "mtime": 0},
            {"name": f"Home ({home})", "path": home, "isDir": True, "size": 0, "mtime": 0},
        ]
        seen = {"/", home}
        try:
            for part in psutil.disk_partitions(all=False):
                mp = part.mountpoint
                if mp and mp not in seen:
                    seen.add(mp)
                    try:
                        size = psutil.disk_usage(mp).total
                    except Exception:
                        size = 0
                    entries.append({
                        "name": f"{mp} ({part.device})",
                        "path": mp, "isDir": True, "size": size, "mtime": 0,
                    })
        except Exception:
            pass
        return entries

    entries = []
    with os.scandir(path) as it:
        for entry in it:
            try:
                is_dir = entry.is_dir()
            except Exception:
                is_dir = False
            meta = _entry_meta(entry.path, is_dir)
            entries.append({
                "name": entry.name,
                "path": os.path.join(path, entry.name),
                "isDir": is_dir,
                **meta,
            })
    entries.sort(key=lambda e: (not e["isDir"], e["name"].lower()))
    return entries


@sio.on("fs-list", namespace="/agent")
async def on_fs_list(data):
    """Called when the backend wants to see the contents of a folder."""
    request_id = data.get("requestId")
    req_path = data.get("path", "")

    loop = asyncio.get_event_loop()
    try:
        entries = await loop.run_in_executor(None, _listdir_admin, req_path)
        await sio.emit("fs-result", {"requestId": request_id, "entries": entries}, namespace="/agent")
    except Exception as e:
        await sio.emit("fs-result", {"requestId": request_id, "error": str(e)}, namespace="/agent")


def _read_file_b64(path: str, max_bytes: int = 25 * 1024 * 1024) -> dict:
    """Reads a file and returns it base64-encoded (for the download)."""
    size = os.path.getsize(path)
    if size > max_bytes:
        raise ValueError(f"File too large ({size} bytes, max. {max_bytes})")
    with open(path, "rb") as f:
        content = f.read()
    return {
        "name": os.path.basename(path),
        "data": base64.b64encode(content).decode("ascii"),
    }


@sio.on("fs-read", namespace="/agent")
async def on_fs_read(data):
    """Reads a single file for the download in the dashboard."""
    request_id = data.get("requestId")
    path = data.get("path", "")
    loop = asyncio.get_event_loop()
    try:
        result = await loop.run_in_executor(None, _read_file_admin, path)
        await sio.emit("fs-read-result", {"requestId": request_id, **result}, namespace="/agent")
    except Exception as e:
        await sio.emit("fs-read-result", {"requestId": request_id, "error": str(e)}, namespace="/agent")


# --------------------------------------------------------------
# Writing file operations (upload, folder, delete, rename, edit)
# --------------------------------------------------------------

def _write_file_b64(path: str, data_b64: str) -> dict:
    """Writes an (uploaded or edited) file to the target path."""
    content = base64.b64decode(data_b64)
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    with open(path, "wb") as f:
        f.write(content)
    return {"ok": True, "path": path, "size": len(content)}


def _make_dir(path: str) -> dict:
    os.makedirs(path, exist_ok=False)
    return {"ok": True, "path": path}


def _delete_path(path: str) -> dict:
    """Deletes a file or a (possibly non-empty) folder."""
    import shutil
    if os.path.isdir(path) and not os.path.islink(path):
        shutil.rmtree(path)
    else:
        os.remove(path)
    return {"ok": True, "path": path}


def _rename_path(src: str, dst: str) -> dict:
    os.rename(src, dst)
    return {"ok": True, "src": src, "dst": dst}


# --------------------------------------------------------------
# File operations with ADMIN RIGHTS (web explorer + explorer relay)
# --------------------------------------------------------------
# If the agent does NOT already run as SYSTEM/root, file access to protected
# paths fails with "access denied" (and the relay client shows errors or drops
# the connection). So for EVERYTHING that goes through the web explorer or the
# explorer relay: first the normal (fast) attempt - if it fails with
# access-denied, the operation is automatically retried ELEVATED:
#   Windows: Start-Process -Verb RunAs (if the agent runs as service/SYSTEM,
#            this is transparent without a UAC dialog)
#   Linux:   sudo -n (requires a NOPASSWD rule for the agent user; if the agent
#            runs as root, the direct attempt already works)
# This way the operations are effectively ALWAYS run with admin rights and
# "editing a file without permission" no longer crashes the relay.

def _is_access_denied(exc: Exception) -> bool:
    """Detects 'access denied' errors across platforms."""
    if isinstance(exc, PermissionError):
        return True
    if isinstance(exc, OSError):
        if getattr(exc, "winerror", None) == 5:          # ERROR_ACCESS_DENIED
            return True
        import errno as _errno
        return exc.errno in (_errno.EACCES, _errno.EPERM)
    return False


# Standalone mini script that runs the file operation in the ELEVATED
# process. Exchange via two JSON files (request/response) so that no
# command-line quoting problems arise.
_FS_ELEV_SOURCE = r'''
import base64, json, os, shutil, sys
with open(sys.argv[1], "r", encoding="utf-8") as f:
    req = json.load(f)
op = req.get("op"); res = {}
try:
    if op == "list":
        out = []
        base = req["path"]
        for name in sorted(os.listdir(base)):
            full = os.path.join(base, name)
            try:
                st = os.stat(full, follow_symlinks=False)
                is_dir = os.path.isdir(full)
                out.append({"name": name, "path": full, "isDir": is_dir,
                            "size": 0 if is_dir else int(st.st_size),
                            "mtime": int(st.st_mtime * 1000)})
            except Exception:
                out.append({"name": name, "path": full, "isDir": False,
                            "size": 0, "mtime": 0})
        res = {"entries": out}
    elif op == "read":
        with open(req["path"], "rb") as f:
            data = f.read()
        res = {"name": os.path.basename(req["path"]),
               "data": base64.b64encode(data).decode("ascii")}
    elif op == "write":
        content = base64.b64decode(req.get("data", ""))
        os.makedirs(os.path.dirname(req["path"]) or ".", exist_ok=True)
        with open(req["path"], "wb") as f:
            f.write(content)
        res = {"ok": True, "path": req["path"], "size": len(content)}
    elif op == "mkdir":
        os.makedirs(req["path"], exist_ok=False)
        res = {"ok": True, "path": req["path"]}
    elif op == "delete":
        p = req["path"]
        if os.path.isdir(p) and not os.path.islink(p):
            shutil.rmtree(p)
        else:
            os.remove(p)
        res = {"ok": True, "path": p}
    elif op == "rename":
        os.rename(req["src"], req["dst"])
        res = {"ok": True, "src": req["src"], "dst": req["dst"]}
    else:
        res = {"error": "Unknown operation: %s" % op}
except Exception as e:
    res = {"error": str(e)}
with open(sys.argv[2], "w", encoding="utf-8") as f:
    json.dump(res, f)
'''


def _fs_elevated(op: dict) -> dict:
    """Runs a file operation ELEVATED (admin/root). Blocking - called in the
    executor like the direct variants."""
    import json as _json_mod
    import shutil as _shutil
    tmpdir = tempfile.mkdtemp(prefix="rmm-fsadmin-")
    script = os.path.join(tmpdir, "fsop.py")
    req_f = os.path.join(tmpdir, "req.json")
    res_f = os.path.join(tmpdir, "res.json")
    try:
        with open(script, "w", encoding="utf-8") as f:
            f.write(_FS_ELEV_SOURCE)
        with open(req_f, "w", encoding="utf-8") as f:
            _json_mod.dump(op, f)

        if IS_WINDOWS:
            # Same pattern as _run_elevated_windows: Start-Process -Verb RunAs.
            inner_exec = f'"{sys.executable}" "{script}" "{req_f}" "{res_f}"'
            launch_script = (
                f"$p = Start-Process -FilePath cmd.exe -ArgumentList '/c',{_ps_single_quote(inner_exec)} "
                f"-Verb RunAs -WindowStyle Hidden -PassThru -Wait; exit $p.ExitCode"
            )
            encoded = base64.b64encode(launch_script.encode("utf-16-le")).decode("ascii")
            _run(["powershell", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
                  "-EncodedCommand", encoded],
                 capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=120)
        else:
            # Linux/macOS: sudo without a password prompt (-n). Without a matching
            # sudoers rule this fails in a controlled way (no hang).
            _run(["sudo", "-n", sys.executable, script, req_f, res_f],
                 capture_output=True, timeout=120)

        if not os.path.exists(res_f):
            raise PermissionError(
                "Access denied - running with admin rights is not possible "
                "(UAC declined or sudo without a NOPASSWD rule).")
        with open(res_f, "r", encoding="utf-8") as f:
            res = _json_mod.load(f)
        if res.get("error"):
            raise PermissionError(res["error"])
        return res
    finally:
        _shutil.rmtree(tmpdir, ignore_errors=True)


# ------------------------------------------------------------------
# Elevation throttle: explorer-relay browsing can trigger DOZENS of
# "access denied" cases per folder (folder.jpg, Thumbs.db, system
# junctions, ...). Without a throttle, a RunAs PowerShell process would be
# started for each one (up to 120s timeout) - which destabilized the agent
# in the past (hard process death 0x80000003).
#   - _ELEV_LOCK:     never more than ONE elevation at a time
#   - _elev_failed:   10min block per path after a failed elevation
#   - _elev_last_fail: 60s global pause after ANY failure
#   - system junctions (Documents and Settings, $Recycle.Bin, ...) are not
#     elevated at all on "list" - elevation does not help there anyway.
# ------------------------------------------------------------------
_ELEV_LOCK = threading.Lock()
_elev_failed: dict[str, float] = {}
_elev_last_fail = 0.0
_ELEV_PATH_COOLDOWN = 600.0   # seconds per path
_ELEV_GLOBAL_COOLDOWN = 60.0  # seconds after any failure
_WIN_SYSTEM_JUNCTIONS = {
    "documents and settings", "$recycle.bin", "system volume information",
    "recovery", "config.msi", "dfsrprivate", "perflogs",
}


def _elev_key(op: dict) -> str:
    return f"{op.get('op')}::{op.get('path') or op.get('src') or ''}".lower()


def _fs_with_admin(direct, op: dict):
    """Direct attempt; on 'access denied' automatically retried elevated.
    With a throttle, so explorer-relay browsing does not cause an elevation storm."""
    global _elev_last_fail
    try:
        return direct()
    except Exception as e:
        if not _is_access_denied(e):
            raise
        # Known system junctions: elevation does nothing when listing.
        if op.get("op") == "list":
            base = os.path.basename((op.get("path") or "").rstrip("\\/")).lower()
            if base in _WIN_SYSTEM_JUNCTIONS:
                raise
        now = time.time()
        key = _elev_key(op)
        ts = _elev_failed.get(key)
        if ts and now - ts < _ELEV_PATH_COOLDOWN:
            raise  # same path failed only recently
        if now - _elev_last_fail < _ELEV_GLOBAL_COOLDOWN:
            raise  # global grace period after the last failure
        _print(f"[agent] file operation '{op.get('op')}' without permission "
               f"({e}) -> retrying with admin rights")
        with _ELEV_LOCK:
            try:
                res = _fs_elevated(op)
                _elev_failed.pop(key, None)
                return res
            except Exception:
                _elev_failed[key] = time.time()
                _elev_last_fail = time.time()
                raise


def _listdir_admin(path: str):
    # Empty path = drive/root overview, never needs elevation.
    if not path:
        return _list_directory(path)
    res = _fs_with_admin(lambda: _list_directory(path), {"op": "list", "path": path})
    return res["entries"] if isinstance(res, dict) and "entries" in res else res


def _read_file_admin(path: str) -> dict:
    return _fs_with_admin(lambda: _read_file_b64(path), {"op": "read", "path": path})


def _write_file_admin(path: str, data_b64: str) -> dict:
    return _fs_with_admin(lambda: _write_file_b64(path, data_b64),
                          {"op": "write", "path": path, "data": data_b64})


def _mkdir_admin(path: str) -> dict:
    return _fs_with_admin(lambda: _make_dir(path), {"op": "mkdir", "path": path})


def _delete_admin(path: str) -> dict:
    return _fs_with_admin(lambda: _delete_path(path), {"op": "delete", "path": path})


def _rename_admin(src: str, dst: str) -> dict:
    return _fs_with_admin(lambda: _rename_path(src, dst),
                          {"op": "rename", "src": src, "dst": dst})


@sio.on("fs-write", namespace="/agent")
async def on_fs_write(data):
    """Upload a file or write back an edited file."""
    request_id = data.get("requestId")
    path = data.get("path", "")
    payload = data.get("data", "")
    loop = asyncio.get_event_loop()
    try:
        result = await loop.run_in_executor(None, _write_file_admin, path, payload)
        await sio.emit("fs-op-result", {"requestId": request_id, **result}, namespace="/agent")
    except Exception as e:
        await sio.emit("fs-op-result", {"requestId": request_id, "error": str(e)}, namespace="/agent")


@sio.on("fs-mkdir", namespace="/agent")
async def on_fs_mkdir(data):
    request_id = data.get("requestId")
    loop = asyncio.get_event_loop()
    try:
        result = await loop.run_in_executor(None, _mkdir_admin, data.get("path", ""))
        await sio.emit("fs-op-result", {"requestId": request_id, **result}, namespace="/agent")
    except Exception as e:
        await sio.emit("fs-op-result", {"requestId": request_id, "error": str(e)}, namespace="/agent")


@sio.on("fs-delete", namespace="/agent")
async def on_fs_delete(data):
    request_id = data.get("requestId")
    loop = asyncio.get_event_loop()
    try:
        result = await loop.run_in_executor(None, _delete_admin, data.get("path", ""))
        await sio.emit("fs-op-result", {"requestId": request_id, **result}, namespace="/agent")
    except Exception as e:
        await sio.emit("fs-op-result", {"requestId": request_id, "error": str(e)}, namespace="/agent")


@sio.on("fs-rename", namespace="/agent")
async def on_fs_rename(data):
    request_id = data.get("requestId")
    loop = asyncio.get_event_loop()
    try:
        result = await loop.run_in_executor(None, _rename_admin,
                                             data.get("src", ""), data.get("dst", ""))
        await sio.emit("fs-op-result", {"requestId": request_id, **result}, namespace="/agent")
    except Exception as e:
        await sio.emit("fs-op-result", {"requestId": request_id, "error": str(e)}, namespace="/agent")


# --------------------------------------------------------------
# Task manager: structured process list + terminate a process
# --------------------------------------------------------------

def _collect_processes() -> list[dict]:
    """Collects the running processes with CPU/RAM usage via psutil."""
    procs = []
    for p in psutil.process_iter(["pid", "name", "username", "memory_percent"]):
        try:
            info = p.info
            procs.append({
                "pid": info["pid"],
                "name": info["name"] or "?",
                "username": info.get("username") or "",
                # since the last call; rounded so the delta does not report noise
                "cpu": round(p.cpu_percent(interval=0), 1),
                "mem": round(info.get("memory_percent") or 0, 1),
            })
        except (psutil.NoSuchProcess, psutil.AccessDenied):
            continue
    # Sort by memory usage, largest first
    procs.sort(key=lambda x: x["mem"], reverse=True)
    return procs[:60]  # limit to the top 60


# Last process list sent per task-manager window ("view"), for delta answers:
# view id -> (timestamp, {pid: entry}). Small and short-lived on purpose.
_proc_views: dict = {}
_PROC_VIEW_MAX = 20          # at most this many open task-manager windows
_PROC_VIEW_TTL_S = 120       # a view not polled for this long is forgotten


def _proc_delta(view: str, processes: list[dict], want_delta: bool) -> dict:
    """
    Builds the answer for one task-manager window.

    want_delta and a known view -> only new/changed processes plus the PIDs that
    disappeared ({"delta": True, "processes": [...], "removed": [...]}).
    Otherwise the full list ({"delta": False, "processes": [...]}).
    The new state is always remembered for the next call.
    """
    now = time.time()
    current = {p["pid"]: p for p in processes}
    for key in [k for k, (ts, _) in _proc_views.items() if now - ts > _PROC_VIEW_TTL_S]:
        _proc_views.pop(key, None)
    prev = _proc_views.get(view) if view else None
    if view:
        if view not in _proc_views and len(_proc_views) >= _PROC_VIEW_MAX:
            oldest = min(_proc_views, key=lambda k: _proc_views[k][0])
            _proc_views.pop(oldest, None)
        else:
            pass
        _proc_views[view] = (now, current)
    else:
        pass
    if want_delta and prev is not None:
        old = prev[1]
        changed = [p for pid, p in current.items() if old.get(pid) != p]
        removed = [pid for pid in old if pid not in current]
        return {"delta": True, "processes": changed, "removed": removed}
    else:
        return {"delta": False, "processes": processes}


@sio.on("proc-list", namespace="/agent")
async def on_proc_list(data):
    """
    Returns the process list to the task manager in the dashboard.
    With "view" + "delta": True only the changes since the last call of that
    window are sent (see _proc_delta) - the reload button asks for everything.
    """
    request_id = data.get("requestId")
    loop = asyncio.get_event_loop()
    try:
        processes = await loop.run_in_executor(None, _collect_processes)
        answer = _proc_delta(str(data.get("view") or "")[:80], processes, bool(data.get("delta")))
        await sio.emit("proc-result", {"requestId": request_id, **answer}, namespace="/agent")
    except Exception as e:
        await sio.emit("proc-result", {"requestId": request_id, "error": str(e)}, namespace="/agent")


@sio.on("proc-kill", namespace="/agent")
async def on_proc_kill(data):
    """Terminates a process by its PID."""
    request_id = data.get("requestId")
    pid = data.get("pid")
    try:
        psutil.Process(int(pid)).terminate()
        await sio.emit("proc-kill-result", {"requestId": request_id, "ok": True}, namespace="/agent")
    except Exception as e:
        await sio.emit("proc-kill-result", {"requestId": request_id, "ok": False, "error": str(e)}, namespace="/agent")


# --------------------------------------------------------------
# Remote Screen: stream the screen + remote-control mouse/keyboard
# --------------------------------------------------------------
# Flow:
#   - Dashboard sends "screen-start" -> we start a background thread that
#     continuously takes screenshots, shrinks them, encodes them as JPEG/base64
#     and sends them one by one as "screen-frame" to the backend (which forwards
#     them to the dashboard).
#   - Dashboard sends "screen-stop" -> end the thread.
#   - Dashboard sends "screen-input" (mouse move/click/keyboard) -> we simulate
#     the input locally via pynput.
#
# Note on latency: we deliberately use simple JPEG streaming over Socket.IO
# here (easy to understand, runs everywhere). For an even smoother image one
# could later switch to WebRTC - the dashboard side would then only have to
# receive the frames differently, the rest would stay the same.

_screen_stream = {"active": False, "thread": None, "sid_loop": None,
                  # fps = MAXIMUM rate while the screen changes or someone types
                  # / clicks; fps_idle = sampling rate of a still screen.
                  "quality": 55, "fps": 60, "fps_idle": 5,
                  # Adaptive rate: until boost_until the loop samples at the
                  # full rate. Set by every detected change and every input.
                  "boost_until": 0.0,
                  # Priority frame after an input: capture right after
                  # input_at (+ a few ms so the UI can react), send it past the
                  # flow-control window.
                  "prio": False, "input_at": 0.0,
                  # wakes the capture loop out of its pause (input, refresh)
                  "wake": threading.Event(),
                  "monitor": 1,          # selected screen (1 = primary)
                  "mon_left": 0, "mon_top": 0,   # offset of the selected screen
                  # connection to the capture helper in the user session
                  # (only Windows/session 0, otherwise always None).
                  "helper": None,
                  # counter of ongoing session requests. If a "screen-stop"
                  # arrives during an open consent prompt (dashboard window
                  # closed), the counter is incremented - the prompt then knows
                  # nobody is watching anymore and starts NO stream. Previously
                  # the stream would otherwise run off blindly.
                  "epoch": 0,
                  # forces the next frame even if nothing changed
                  # (dashboard reconnects / watchdog in the window).
                  "force": False}


# --------------------------------------------------------------------------
# FLOW CONTROL FOR THE FRAMES (cause of "Remote Screen drops out")
# --------------------------------------------------------------------------
# Previously every frame was sent without acknowledgement. If the device's
# upload was slower than the frames produced, Socket.IO's send queue kept
# growing - the ping/pong packets were BEHIND the frames, and after ~60 s the
# server kicked the agent out. A keep-alive does not change that; the line was
# not idle but congested.
#
# Now: every frame is sent with an acknowledgement (Socket.IO ACK), at most
# WINDOW frames are in flight at once. If the line is full, nothing is queued;
# only the NEWEST frame is remembered ("latest frame wins") and sent as soon as
# there is room. The measured round-trip time additionally drives a quality
# level (0 = as configured, 3 = strongly reduced).
class _FrameFlow:
    WINDOW = 3                 # frames in flight at once (normal frames)
    PRIO_EXTRA = 2             # extra slots that only priority frames may use
    # Without an ACK this long -> free the slots (ACK lost). Was 5 s: one lost
    # acknowledgement froze the image for 5 s and then everything came at once
    # ("frames arrive in bursts").
    ACK_TIMEOUT = 1.5

    def __init__(self):
        self.lock = threading.Lock()
        self.sent_ts = _collections.deque()   # send times of the in-flight frames
        self.pending = None
        self.rtt = 0.3
        self.level = 0
        self._lvl_changed = 0.0
        self.frames = 0

    def reset(self):
        with self.lock:
            self.sent_ts.clear()
            self.pending = None
            self.rtt = 0.3
            self.level = 0
            self.frames = 0

    def congested(self) -> bool:
        with self.lock:
            # IMPORTANT: clean up lost acknowledgements HERE too - not only in
            # offer(). Previously: if both ACKs were lost (typical on a short
            # reconnect - Socket.IO discards open callbacks of the old
            # connection), sent_ts stayed full forever, the capture loop only
            # spun in congested()->sleep and offer() was NEVER called again.
            # Consequence: the remote screen froze permanently after a while
            # ("goes out after ~50 frames").
            now = time.time()
            if self.sent_ts and now - self.sent_ts[0] > self.ACK_TIMEOUT:
                self.sent_ts.clear()
                self._adapt(now, slow=True)
            return len(self.sent_ts) >= self.WINDOW

    def _adapt(self, now: float, slow: bool = False):
        # At most one level down (worse) every 3 s, one level up every 6 s -
        # otherwise the quality oscillates.
        if (slow or self.rtt > 1.2) and self.level < 3 and now - self._lvl_changed > 3.0:
            self.level += 1
            self._lvl_changed = now
            _print(f"[screen] line slow (round-trip {self.rtt:.2f}s) -> quality level {self.level}")
        elif self.rtt < 0.35 and self.level > 0 and now - self._lvl_changed > 6.0:
            self.level -= 1
            self._lvl_changed = now

    def quality(self, configured: int) -> int:
        return max(20, int(configured) - 15 * self.level)

    def max_width(self, configured_w: int) -> int:
        caps = {0: 0, 1: 0, 2: 1280, 3: 1024}
        cap = caps.get(self.level, 0)
        if not cap:
            return configured_w
        return min(configured_w, cap) if configured_w else cap

    def offer(self, payload: dict, priority: bool = False) -> bool:
        """Offer a frame. True = sent immediately, False = remembered as 'newest'.

        priority=True (the first image after a click/key press) may use extra
        slots: it overtakes frames still waiting and goes out at once, so the
        reaction to an input shows up immediately even on a busy line."""
        with self.lock:
            now = time.time()
            if self.sent_ts and now - self.sent_ts[0] > self.ACK_TIMEOUT:
                self.sent_ts.clear()             # acknowledgements lost -> free up
                self._adapt(now, slow=True)
            limit = self.WINDOW + (self.PRIO_EXTRA if priority else 0)
            if len(self.sent_ts) >= limit:
                self.pending = payload
                return False
            self.pending = None                  # an older waiting frame is outdated now
            self._emit_locked(payload, now)
            return True

    def _emit_locked(self, payload, now):
        if not sio.connected:
            self.pending = None
            return
        self.sent_ts.append(now)
        self.frames += 1

        def _ack(*_a, _ts=now):
            self._on_ack(_ts)

        async def _go():
            try:
                await sio.emit("screen-frame", payload, namespace="/agent", callback=_ack)
            except Exception:
                self._on_ack(None)

        try:
            asyncio.run_coroutine_threadsafe(_go(), _AGENT_LOOP)
        except Exception:
            self.sent_ts.pop()

    def _on_ack(self, ts):
        with self.lock:
            now = time.time()
            if self.sent_ts:
                self.sent_ts.popleft()
            if ts:
                self.rtt = self.rtt * 0.8 + (now - ts) * 0.2
                self._adapt(now)
            if self.pending is not None and len(self.sent_ts) < self.WINDOW:
                p, self.pending = self.pending, None
                self._emit_locked(p, now)


_FLOW = _FrameFlow()


def _screen_status(loop, state: str, code: str = "", detail: str = "") -> None:
    """Interim capture status to the dashboard (e.g. 'paused' on a lock
    screen/UAC, 'live' when there are frames again)."""
    try:
        asyncio.run_coroutine_threadsafe(
            sio.emit("screen-status", {"id": DEVICE_ID, "state": state, "code": code,
                                       "detail": detail[:300]}, namespace="/agent"), loop)
    except Exception:
        pass


def _detect_from_xorg_process():
    """
    Uses psutil to find the running X server and reads DISPLAY + the Xauthority
    file from its command line. This lets the agent capture the logged-in
    desktop even as a service (without its own DISPLAY). Returns: (display, authfile).
    """
    try:
        for proc in psutil.process_iter(["name", "cmdline"]):
            name = (proc.info.get("name") or "").lower()
            if name not in ("xorg", "x", "xwayland") and "xorg" not in name:
                continue
            cmd = proc.info.get("cmdline") or []
            display = None
            auth = None
            for i, tok in enumerate(cmd):
                # Display looks like ":0" or ":0.0"
                if tok.startswith(":") and tok[1:].split(".")[0].isdigit():
                    display = ":" + tok[1:].split(".")[0]
                if tok == "-auth" and i + 1 < len(cmd):
                    auth = cmd[i + 1]
            if display:
                return display, auth
    except Exception:
        pass
    return None, None


def _detect_graphical_display():
    """
    Checks whether a capturable graphical screen is available and sets
    DISPLAY/XAUTHORITY on Linux if needed.

    Returns: (available: bool, hint: str, code: str|None, params: dict)
    The hint is the ENGLISH fallback for the protocol and older dashboards;
    `code`/`params` are translated in the browser (see _notify_screen_error).
    """
    system = platform.system()
    # Windows/macOS practically always have a capturable desktop.
    if system in ("Windows", "Darwin"):
        return True, "", None, {}

    # Linux: DISPLAY already set? Then try directly.
    if os.environ.get("DISPLAY"):
        return True, "", None, {}

    # 1) Find the X-server process (provides DISPLAY + Xauthority)
    display, auth = _detect_from_xorg_process()
    if display:
        os.environ["DISPLAY"] = display
        if auth and os.path.isfile(auth):
            os.environ["XAUTHORITY"] = auth
        else:
            _find_xauthority_fallback()
        return True, f"Display {display} detected", "agent_display_found", {"display": display}

    # 2) Fallback: look for active X sockets in /tmp/.X11-unix
    try:
        socket_dir = "/tmp/.X11-unix"
        nums = []
        if os.path.isdir(socket_dir):
            for entry in os.listdir(socket_dir):
                if entry.startswith("X") and entry[1:].isdigit():
                    nums.append(int(entry[1:]))
        if nums:
            os.environ["DISPLAY"] = f":{sorted(nums)[0]}"
            _find_xauthority_fallback()
            return True, f"Display :{sorted(nums)[0]} detected", \
                   "agent_display_found", {"display": f":{sorted(nums)[0]}"}
    except Exception:
        pass

    # 3) Wayland session? Then say clearly WHY no capture is possible
    #    (mss cannot capture Wayland - an X11 session is needed).
    try:
        run_dir = "/run/user"
        if os.path.isdir(run_dir):
            for uid in os.listdir(run_dir):
                udir = os.path.join(run_dir, uid)
                if any(e.startswith("wayland-") for e in os.listdir(udir)):
                    return (False,
                            "Wayland session detected - screen capture needs X11. "
                            "On Ubuntu: pick 'Ubuntu on Xorg' at the login screen (gear icon). "
                            "A shell will be opened instead.",
                            "agent_wayland", {})
    except Exception:
        pass

    # No graphical screen -> shell only.
    return (False,
            "No graphical screen found (headless VM/server). "
            "A shell will be opened instead.",
            "agent_no_display", {})


def _find_xauthority_fallback():
    """
    Sets XAUTHORITY if the X server did not reveal a '-auth' parameter.
    Without the right cookie the X server (e.g. Ubuntu Desktop with GDM) would
    otherwise deny the root-running agent both screen capture AND the Tkinter
    dialog. Candidates: GDM Xauthority under /run/user/<uid>/, ~/.Xauthority of
    the logged-in users, parent XWayland auth.
    """
    if os.environ.get("XAUTHORITY") and os.path.isfile(os.environ["XAUTHORITY"]):
        return
    candidates = []
    try:
        run_dir = "/run/user"
        if os.path.isdir(run_dir):
            for uid in os.listdir(run_dir):
                udir = os.path.join(run_dir, uid)
                candidates.append(os.path.join(udir, "gdm", "Xauthority"))
                try:
                    for e in os.listdir(udir):
                        if e.startswith(".mutter-Xwaylandauth"):
                            candidates.append(os.path.join(udir, e))
                except OSError:
                    pass
    except Exception:
        pass
    try:
        import pwd
        for u in pwd.getpwall():
            if u.pw_uid >= 1000 and os.path.isdir(u.pw_dir):
                candidates.append(os.path.join(u.pw_dir, ".Xauthority"))
    except Exception:
        pass
    for c in candidates:
        try:
            if os.path.isfile(c):
                os.environ["XAUTHORITY"] = c
                _print(f"[agent] XAUTHORITY set: {c}")
                return
        except OSError:
            continue

# Create the mouse/keyboard controllers only here. This too can fail
# (e.g. no graphical session) - then we disable remote control instead of
# crashing the whole agent.
_mouse = None
_keyboard = None
if _INPUT_AVAILABLE:
    try:
        _mouse = MouseController()
        _keyboard = KeyboardController()
    except Exception as e:
        _INPUT_AVAILABLE = False
        _print(f"[agent] {_at('log_remote_ctl', state=_at('log_disabled'))} (controller init failed: {e})")


# ======================================================================
# Screen capture from session 0 (Windows service) - helper process
# ======================================================================
# Starting point: the Windows agent is set up as a scheduled task under the
# SYSTEM account and starts at boot. Such processes run in "session 0" - a
# separate, invisible session that, since Windows Vista, is strictly separated
# from the logged-in user's desktop. A capture from session 0 does not see the
# user desktop; depending on the library you get a black image or an error
# ("BitBlt failed", "access denied").
#
# This cannot be configured away - you need a second process IN the user's
# session. That is exactly what happens here:
#
#   1. The agent (session 0) opens a server on 127.0.0.1 with a random port
#      and a random key.
#   2. It starts itself again - this time with the token of the logged-in
#      user, i.e. in their session - with the arguments
#      --screen-helper <port> <key>.
#   3. The helper connects back, identifies itself with the key and from then
#      on sends JPEG images. Input (mouse/keyboard) goes the reverse way, since
#      that too does not work from session 0.
#
# The server listens exclusively on 127.0.0.1 and accepts exactly one
# connection that knows the key - nothing is reachable from outside.


# ----------------------------------------------------------------------
# The helper as a STANDALONE mini program
# ----------------------------------------------------------------------
# The first attempt was to simply start agent.py again with --screen-helper.
# That failed: the helper runs as a normal USER, but agent.py on import writes
# its log file to, among others,
# "C:\Program Files\ByteraRmmAgent\agent.log" - where a user has no write
# permission. The process started (the PID was in the log) but then died on
# import before it could connect. That is exactly what showed up as
# "helper did not report back: timed out".
#
# Therefore the helper is now written as a small, independent script next to
# agent.py. It imports only what it really needs, writes its own log to the
# user's TEMP directory and knows neither the backend nor the watchdog.
_HELPER_FILENAME = "_screen_helper.py"

_HELPER_SOURCE = r"""# Automatically generated by agent.py - do not edit by hand.
# Runs in the session of the logged-in user and provides the agent
# (session 0) with screen contents, input and the consent prompt.
import io, json, os, socket, sys, tempfile, threading, time, traceback

LOG = os.path.join(tempfile.gettempdir(), "rmm-screen-helper.log")

# Hard crashes (e.g. in Tk/Tcl) end the process without Python writing a
# traceback. faulthandler then at least writes the stack to the log - otherwise
# the dashboard only showed "image frozen".
try:
    import faulthandler
    _FAULT_FILE = open(LOG, "a", encoding="utf-8")
    faulthandler.enable(_FAULT_FILE)
except Exception:
    _FAULT_FILE = None

def log(msg):
    try:
        with open(LOG, "a", encoding="utf-8") as f:
            f.write(time.strftime("%Y-%m-%d %H:%M:%S ") + str(msg) + "\n")
    except Exception:
        pass

# Here too TWO threads send on the same socket: the control thread (reply of
# the consent prompt) and the capture loop (frames). Without a lock the
# sendall() calls overlap and destroy the length prefixes.
_SEND_LOCK = threading.Lock()

def send(sock, payload):
    with _SEND_LOCK:
        sock.sendall(len(payload).to_bytes(4, "big") + payload)

def recv(sock):
    def exact(n):
        buf = b""
        while len(buf) < n:
            c = sock.recv(n - len(buf))
            if not c:
                return None
            buf += c
        return buf
    head = exact(4)
    return exact(int.from_bytes(head, "big")) if head else None

if sys.platform == "darwin":
    # Native buttons of macOS ignore the background colour but take the text colour:
    # white on white. So buttons keep the look of the system there.
    try:
        import tkinter as _tk
        class _MacButton(_tk.Button):
            _DROP = ("bg", "background", "fg", "foreground", "activebackground", "activeforeground", "relief")
            def __init__(self, master=None, cnf={}, **kw):
                _tk.Widget.__init__(self, master, "button", cnf, {k: v for k, v in kw.items() if k not in self._DROP})
            def configure(self, cnf=None, **kw):
                return super().configure(cnf, **{k: v for k, v in kw.items() if k not in self._DROP})
            config = configure
        _tk.Button = _MacButton
    except Exception:
        pass


def mac_permission():
    # macOS asks the user once for "Screen Recording" and "Accessibility" (control).
    # Returns a text if capturing is not allowed.
    if sys.platform != "darwin":
        return ""
    try:
        import ctypes
        ax = ctypes.CDLL("/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices")
        ax.AXIsProcessTrusted.restype = ctypes.c_bool
        if not ax.AXIsProcessTrusted():
            log("no permission for control: System Settings > Privacy & Security > Accessibility: %s" % sys.executable)
        cg = ctypes.CDLL("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics")
        cg.CGPreflightScreenCaptureAccess.restype = ctypes.c_bool
        cg.CGRequestScreenCaptureAccess.restype = ctypes.c_bool
        if not cg.CGPreflightScreenCaptureAccess():
            cg.CGRequestScreenCaptureAccess()
            return ("macOS does not allow this yet. On the Mac: System Settings > Privacy & Security > "
                    "Screen Recording (and Accessibility for control): allow \"%s\", then connect again."
                    % os.path.basename(os.path.realpath(sys.executable)))
    except Exception as e:
        log("permission check: %s" % e)
    return ""


def mac_consent(who, secs):
    # Dialog of macOS itself. No answer or an error = no.
    import subprocess
    q = lambda s: '"' + str(s).replace("\\", "\\\\").replace('"', '\\"') + '"'
    yes, no = ht("allow"), ht("deny")
    script = ("display dialog %s with title %s buttons {%s, %s} default button 1 with icon caution giving up after %d"
              % (q(ht("title") + "\n\n" + ht("body", who=str(who))), q(ht("window")), q(no), q(yes), int(secs)))
    r = subprocess.run(["/usr/bin/osascript", "-e", script], capture_output=True, text=True, timeout=secs + 20)
    return r.returncode == 0 and ("button returned:" + yes) in r.stdout and "gave up:true" not in r.stdout


LANG = "en"
# "sys" as the 4th argument: the agent started us as SYSTEM in the user session
# (the dashboard user may operate admin windows and UAC prompts). Then capture
# and input follow the desktop that currently receives input - "Default"
# normally, "Winlogon" while a UAC prompt or the lock screen is shown.
ELEVATED = False


def follow_input_desktop(cache):
    # Attach the CALLING thread to the current input desktop. Returns True when
    # the thread switched (the caller then has to recreate desktop-bound
    # objects such as the mss capture). Cheap: checked at most every 250 ms.
    if not ELEVATED or os.name != "nt":
        return False
    now = time.time()
    if now - cache.get("t", 0.0) < 0.25:
        return False
    cache["t"] = now
    try:
        import ctypes
        from ctypes import wintypes
        u32 = ctypes.windll.user32
        u32.OpenInputDesktop.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        u32.OpenInputDesktop.restype = wintypes.HANDLE
        u32.GetUserObjectInformationW.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p,
                                                  wintypes.DWORD, ctypes.POINTER(wintypes.DWORD)]
        u32.GetUserObjectInformationW.restype = wintypes.BOOL
        u32.SetThreadDesktop.argtypes = [wintypes.HANDLE]
        u32.SetThreadDesktop.restype = wintypes.BOOL
        u32.CloseDesktop.argtypes = [wintypes.HANDLE]
        u32.CloseDesktop.restype = wintypes.BOOL
        h = u32.OpenInputDesktop(0, False, 0x10000000)     # GENERIC_ALL
        if not h:
            return False
        buf = ctypes.create_unicode_buffer(256)
        need = wintypes.DWORD(0)
        u32.GetUserObjectInformationW(h, 2, buf, ctypes.sizeof(buf), ctypes.byref(need))  # UOI_NAME
        name = buf.value or "?"
        if name == cache.get("name"):
            u32.CloseDesktop(h)
            return False
        if u32.SetThreadDesktop(h):
            old = cache.get("h")
            cache["h"], cache["name"] = h, name
            if old:
                u32.CloseDesktop(old)
            log("thread %s now on desktop %s" % (threading.current_thread().name, name))
            return True
        err = ctypes.GetLastError()
        u32.CloseDesktop(h)
        if cache.get("err_name") != name:
            cache["err_name"] = name
            log("SetThreadDesktop(%s) failed: %s" % (name, err))
        return False
    except Exception as e:
        if not cache.get("err"):
            cache["err"] = True
            log("follow_input_desktop: %s" % e)
        return False


_SI = {}


def win_mouse_button(x, y, button, down):
    # Press/release a mouse button AT a position with ONE SendInput call
    # (absolute move + button flag). Position and click can no longer drift
    # apart, and it does not depend on the user-priority heuristics.
    # Returns False if not possible (caller falls back to pynput).
    if os.name != "nt":
        return False
    try:
        import ctypes
        from ctypes import wintypes
        if not _SI:
            class MOUSEINPUT(ctypes.Structure):
                _fields_ = [("dx", ctypes.c_long), ("dy", ctypes.c_long), ("mouseData", wintypes.DWORD),
                            ("dwFlags", wintypes.DWORD), ("time", wintypes.DWORD),
                            ("dwExtraInfo", ctypes.c_size_t)]
            class _U(ctypes.Union):
                _fields_ = [("mi", MOUSEINPUT), ("_pad", ctypes.c_byte * 32)]
            class INPUT(ctypes.Structure):
                _fields_ = [("type", wintypes.DWORD), ("u", _U)]
            u32 = ctypes.windll.user32
            u32.SendInput.argtypes = [wintypes.UINT, ctypes.POINTER(INPUT), ctypes.c_int]
            u32.SendInput.restype = wintypes.UINT
            u32.GetSystemMetrics.argtypes = [ctypes.c_int]
            u32.GetSystemMetrics.restype = ctypes.c_int
            _SI.update(INPUT=INPUT, u32=u32)
        u32, INPUT = _SI["u32"], _SI["INPUT"]
        vx, vy = u32.GetSystemMetrics(76), u32.GetSystemMetrics(77)      # virtual screen origin
        vw, vh = u32.GetSystemMetrics(78), u32.GetSystemMetrics(79)      # virtual screen size
        if vw <= 1 or vh <= 1:
            return False
        flag = {"left": (0x0002, 0x0004), "right": (0x0008, 0x0010),
                "middle": (0x0020, 0x0040)}.get(button, (0x0002, 0x0004))[0 if down else 1]
        inp = INPUT()
        inp.type = 0                                                      # INPUT_MOUSE
        inp.u.mi.dx = int(round((x - vx) * 65535.0 / (vw - 1)))
        inp.u.mi.dy = int(round((y - vy) * 65535.0 / (vh - 1)))
        # MOVE | ABSOLUTE | VIRTUALDESK + button
        inp.u.mi.dwFlags = 0x0001 | 0x8000 | 0x4000 | flag
        return u32.SendInput(1, ctypes.byref(inp), ctypes.sizeof(INPUT)) == 1
    except Exception as e:
        log("SendInput: %s" % e)
        return False

# Only the texts the person IN FRONT OF the device sees. NOTE: in
# _HELPER_SOURCE there must be no docstring with triple quotes - that would end
# the r-string and break agent.py apart.
TEXTS = {
    "de": {
        "window": "BYTERA RMM - Remote-Bildschirm",
        "title": "Remote-Bildschirm zulassen?",
        "body": "{who} moechte den Bildschirm dieses Computers\nsehen und steuern.",
        "allow": "\u2713 Zulassen",
        "deny": "Ablehnen",
        "auto": "Automatisch abgelehnt in {secs} s",
        "somebody": "Ein Administrator",
        "sess_title": "Fernwartung aktiv",
        "sess_sub": "{who} ist mit diesem Computer verbunden.",
        "sess_chat_ph": "Nachricht an den Administrator ...",
        "sess_send": "Senden",
        "sess_grant_on": "Administrator-Rechte erlauben",
        "sess_grant_off": "Administrator-Rechte entziehen",
        "sess_granted": "Administrator-Rechte sind erteilt.",
        "sess_disconnect": "Verbindung trennen",
        "sess_you": "Du",
        "sess_admin": "Admin",
        "sess_connected": "Verbunden",
        "sess_ended": "Die Fernwartung wurde beendet.",
        "sess_window": "BYTERA RMM - Fernwartung",
        "sess_end": "Sitzung beenden",
        "sess_perms": "BERECHTIGUNGEN DES ADMINISTRATORS",
        "perm_input": "Steuerung",
        "perm_clipboard": "Zwischenablage",
        "perm_admin": "Admin-Rechte",
        "perm_on_input": "Maus und Tastatur duerfen gesteuert werden.",
        "perm_off_input": "Steuerung gesperrt - der Administrator kann nur zusehen.",
        "perm_on_clipboard": "Zwischenablage freigegeben.",
        "perm_off_clipboard": "Zwischenablage gesperrt.",
        "perm_on_admin": "Administrator-Rechte erteilt.",
        "perm_off_admin": "Administrator-Rechte entzogen.",
        "hint_input_off": "Nur Zusehen.",
        "hint_clip_off": "Zwischenablage gesperrt.",
        "sess_req": "Der Administrator bittet um Administrator-Rechte.",
        "sess_req_allow": "Erlauben",
        "sess_req_deny": "Ablehnen",
        "sess_req_denied": "Anfrage nach Administrator-Rechten abgelehnt.",
        "sess_remote_blocked": "Fernsteuerung dieses Fensters gesperrt – nur Sie können es bedienen.",
        "perm_files": "Dateien",
        "perm_on_files": "Datei-Uebertragung erlaubt.",
        "perm_off_files": "Datei-Uebertragung gesperrt.",
        "hint_files_off": "Dateien gesperrt.",
        "file_pick": "Datei an den Administrator senden",
        "file_too_big": "Die Datei ist zu gross (hoechstens 1 GB).",
        "file_sending": "Sende {name} ...",
        "file_sent": "{name} wurde gesendet.",
        "file_failed": "{name} konnte nicht gesendet werden.",
        "file_received": "Datei empfangen: {name}",
        "file_open": "Ordner oeffnen",
        "audio_on": "Der Administrator hoert jetzt den Ton dieses Computers mit.",
        "audio_off": "Ton-Uebertragung beendet.",
    },
    "en": {
        "window": "BYTERA RMM - Remote screen",
        "title": "Allow remote screen access?",
        "body": "{who} would like to view and control\nthe screen of this computer.",
        "allow": "\u2713 Allow",
        "deny": "Deny",
        "auto": "Automatically denied in {secs} s",
        "somebody": "An administrator",
        "sess_title": "Remote support active",
        "sess_sub": "{who} is connected to this computer.",
        "sess_chat_ph": "Message to the administrator ...",
        "sess_send": "Send",
        "sess_grant_on": "Allow administrator rights",
        "sess_grant_off": "Revoke administrator rights",
        "sess_granted": "Administrator rights are granted.",
        "sess_disconnect": "Disconnect",
        "sess_you": "You",
        "sess_admin": "Admin",
        "sess_connected": "Connected",
        "sess_ended": "The remote session has ended.",
        "sess_window": "BYTERA RMM - Remote support",
        "sess_end": "End session",
        "sess_perms": "ADMINISTRATOR PERMISSIONS",
        "perm_input": "Control",
        "perm_clipboard": "Clipboard",
        "perm_admin": "Admin rights",
        "perm_on_input": "Mouse and keyboard may be controlled.",
        "perm_off_input": "Control blocked - the administrator can only watch.",
        "perm_on_clipboard": "Clipboard allowed.",
        "perm_off_clipboard": "Clipboard blocked.",
        "perm_on_admin": "Administrator rights granted.",
        "perm_off_admin": "Administrator rights revoked.",
        "hint_input_off": "View only.",
        "hint_clip_off": "Clipboard blocked.",
        "sess_req": "The administrator is asking for administrator rights.",
        "sess_req_allow": "Allow",
        "sess_req_deny": "Deny",
        "sess_req_denied": "Request for administrator rights denied.",
        "sess_remote_blocked": "Remote control of this window is blocked - only you can operate it.",
        "perm_files": "Files",
        "perm_on_files": "File transfer allowed.",
        "perm_off_files": "File transfer blocked.",
        "hint_files_off": "Files blocked.",
        "file_pick": "Send a file to the administrator",
        "file_too_big": "The file is too large (max. 1 GB).",
        "file_sending": "Sending {name} ...",
        "file_sent": "{name} has been sent.",
        "file_failed": "{name} could not be sent.",
        "file_received": "File received: {name}",
        "file_open": "Open folder",
        "audio_on": "The administrator is now listening to this computer's sound.",
        "audio_off": "Sound transfer stopped.",
    },
}


def ht(key, **kw):
    tbl = TEXTS.get(LANG) or TEXTS["de"]
    txt = tbl.get(key) or TEXTS["de"].get(key) or key
    return txt.format(**kw) if kw else txt


# --- ONE UI thread for everything that needs Tk ------------------------------
# Previously each part created its OWN Tk in its OWN thread: the consent prompt
# in the control thread, the session window in another thread, the clipboard
# sometimes here, sometimes there. Tk is not built for that - on Windows it led
# to (a) windows that received no keyboard input, and (b) hard crashes of the
# whole helper ("Tcl_AsyncDelete: async handler deleted by the wrong thread")
# as soon as garbage collection cleaned up an old Tk object in a foreign thread
# - typically a few seconds after the session started, i.e. after a few dozen
# frames. Now there is exactly ONE Tk (hidden main window) in the helper's MAIN
# thread; all other threads hand their Tk work there via ui_call().
import queue as _queue
_UI = {"root": None, "q": _queue.Queue(), "ok": False, "ready": threading.Event()}


# --- Our own windows are for the USER only -----------------------------------
# The session window (switches for control/clipboard/files/admin rights, the
# "allow admin rights" request) and the consent prompt must never be operated
# by the remote input of the dashboard - otherwise the administrator could
# simply click "allow" himself and grant himself rights. The UI thread keeps the
# screen rectangles (and on Windows the window handles) of these windows up to
# date; do_input drops clicks/scrolling on them and every keystroke while one of
# them has the focus. As a second line the buttons themselves refuse a click
# that came right after an injected remote click.
_GUARD = {"wins": [], "rects": [], "hwnds": set(), "focus": False,
          "last_inj": 0.0, "notified": 0.0, "notify": None}


def guard_add(win):
    # UI thread. Registers a Toplevel as "only the user may operate this".
    if win not in _GUARD["wins"]:
        _GUARD["wins"].append(win)
    guard_refresh()


def guard_refresh():
    # UI thread only (Tk calls). Called by the pump every 40 ms.
    rects, hwnds, focus, alive = [], set(), False, []
    root = _UI.get("root")
    try:
        fw = root.focus_get() if root is not None else None
    except Exception:
        fw = None
    for w in _GUARD["wins"]:
        try:
            if not w.winfo_exists():
                continue
        except Exception:
            continue
        alive.append(w)
        try:
            if sys.platform == "win32":
                try: hwnds.add(int(w.wm_frame(), 16))
                except Exception: pass
                try: hwnds.add(int(w.winfo_id()))
                except Exception: pass
            if w.state() in ("withdrawn", "iconic"):
                continue
            x, y = w.winfo_rootx(), w.winfo_rooty()
            # Generous margin: title bar (close/minimize) and border belong to it.
            rects.append((x - 12, y - 48, x + w.winfo_width() + 12, y + w.winfo_height() + 12))
            if fw is not None and str(fw).startswith(str(w)):
                focus = True
        except Exception:
            pass
    if sys.platform == "win32" and hwnds and not focus:
        try:
            import ctypes
            fg = ctypes.windll.user32.GetForegroundWindow()
            if fg and int(fg) in hwnds:
                focus = True
        except Exception:
            pass
    _GUARD["wins"], _GUARD["rects"], _GUARD["hwnds"], _GUARD["focus"] = alive, rects, hwnds, focus


def guard_hit(x, y):
    # Any thread. True = the point lies on one of the protected windows.
    for (x1, y1, x2, y2) in list(_GUARD["rects"]):
        if x1 <= x <= x2 and y1 <= y <= y2:
            return True
    hw = _GUARD["hwnds"]
    if sys.platform == "win32" and hw:
        try:
            import ctypes
            from ctypes import wintypes
            u32 = ctypes.windll.user32
            u32.WindowFromPoint.restype = wintypes.HWND
            u32.WindowFromPoint.argtypes = [wintypes.POINT]
            u32.GetAncestor.restype = wintypes.HWND
            u32.GetAncestor.argtypes = [wintypes.HWND, wintypes.UINT]
            h = u32.WindowFromPoint(wintypes.POINT(int(x), int(y)))
            if h:
                top = u32.GetAncestor(h, 2) or h       # GA_ROOT
                if int(top) in hw or int(h) in hw:
                    return True
        except Exception:
            pass
    return False


def guard_blocked(what):
    # A remote input was dropped: tell the user window and (throttled) the admin.
    now = time.time()
    if now - _GUARD["notified"] < 3:
        return
    _GUARD["notified"] = now
    log("remote input on the user window blocked (%s)" % what)
    cb = _GUARD.get("notify")
    if cb is not None:
        try: cb(what)
        except Exception: pass


def guard_recent_remote():
    # True = a remote click was injected a moment ago - a button press now is
    # most likely that click and not the user.
    return time.time() - _GUARD["last_inj"] < 0.7


def ui_call(fn, wait=True, timeout=None):
    # The UI thread starts in parallel with the control thread - an early task
    # (consent, session window) waits briefly until it is ready.
    _UI["ready"].wait(10)
    if not _UI["ok"]:
        raise RuntimeError("no UI (Tk) available")
    box = {"done": threading.Event(), "res": None, "err": None}
    _UI["q"].put((fn, box))
    if not wait:
        return None
    if not box["done"].wait(timeout):
        raise RuntimeError("UI not responding")
    if box["err"] is not None:
        raise box["err"]
    return box["res"]


def ui_loop(state):
    # Runs in the main thread. False = no Tk available (then continue without a window).
    try:
        import tkinter as tk
        root = tk.Tk()
        root.withdraw()
    except Exception as e:
        log("UI (Tk) not available: %s" % e)
        _UI["ready"].set()
        return False
    _UI["root"] = root
    _UI["ok"] = True
    _UI["ready"].set()

    def pump():
        # Reschedule FIRST: a task can start its own wait loop (consent prompt)
        # - the queue must keep running.
        if state["stop"]:
            try: root.quit()
            except Exception: pass
            return
        root.after(40, pump)
        try: guard_refresh()
        except Exception: pass
        while True:
            try:
                fn, box = _UI["q"].get_nowait()
            except _queue.Empty:
                break
            try:
                box["res"] = fn()
            except Exception as e:
                box["err"] = e
                log("UI: %s" % e)
            finally:
                box["done"].set()

    root.after(40, pump)
    try:
        root.mainloop()
    except Exception as e:
        log("UI ended: %s" % e)
    _UI["ok"] = False
    try: root.destroy()
    except Exception: pass
    return True


def _logo_images(win):
    # Logo (next to the helper) as the window icon. Keep references on the
    # window, otherwise Python cleans them up.
    try:
        import tkinter as tk
        p = os.path.join(os.path.dirname(os.path.abspath(__file__)), "logo.png")
        if not os.path.isfile(p):
            return None
        big = tk.PhotoImage(master=win, file=p)
        icons = [big.subsample(max(1, big.width() // t), max(1, big.width() // t)) for t in (64, 32, 16)]
        win._icon_refs = [big] + icons
        try: win.iconphoto(False, *icons)
        except Exception: pass
        return big
    except Exception as e:
        log("logo not loadable: %s" % e)
        return None


# --- File transfer during the session (like AnyDesk) -------------------------
# Admin -> user: chunks arrive as "file-chunk" and land in the "Downloads"
# folder of the logged-in user (the helper runs as that user, so the file
# belongs to them). Each chunk is acknowledged ("file-ack") - only then does
# the dashboard send the next one (flow control).
# User -> admin: "send file" in the session window reads the file in chunks
# and sends it as "file-out" to the dashboard.
FILE_CHUNK = 256 * 1024
FILE_MAX = 1024 * 1024 * 1024          # 1 GB per file


def downloads_dir():
    home = os.path.expanduser("~")
    for cand in (os.path.join(home, "Downloads"), home, tempfile.gettempdir()):
        if os.path.isdir(cand):
            return cand
    return tempfile.gettempdir()


def safe_name(name):
    name = os.path.basename(str(name or "").replace("\\", "/")).strip() or "file"
    bad = '<>:"/\\|?*'
    name = "".join("_" if (ch in bad or ord(ch) < 32) else ch for ch in name)
    return name[:180] or "file"


def unique_path(folder, name):
    base, ext = os.path.splitext(name)
    path, n = os.path.join(folder, name), 1
    while os.path.exists(path):
        path = os.path.join(folder, "%s (%d)%s" % (base, n, ext))
        n += 1
    return path


def open_folder(path):
    try:
        if sys.platform == "win32":
            import subprocess
            subprocess.Popen(["explorer", "/select,", path])
        elif sys.platform == "darwin":
            import subprocess
            subprocess.Popen(["open", "-R", path])
        else:
            import subprocess
            subprocess.Popen(["xdg-open", os.path.dirname(path)])
    except Exception as e:
        log("open folder: %s" % e)


# --- Session window on the user's side (modeled on AnyDesk) ------------------
# Shows WHO is connected and since when, a chat with the administrator, the
# permissions as switches (control, clipboard, administrator rights) and
# "end session". In silent mode it is NOT opened.
# Important about the layout: the input line, permissions and "end session" are
# placed from the bottom FIRST, the chat history only fills the rest. Previously
# the history came first, took its full desired height and pushed the input
# field and buttons out of the window - the user could only read.
# Everything here runs in the UI thread (ui_call).
class SessionWindow:
    BG = "#131c2b"; PANEL = "#0d1420"; TEXT = "#e6ecf5"; SUB = "#8ea0b8"
    ACC = "#4f8cff"; ON = "#2e7d57"; OFF = "#24304a"; DANGER = "#b4455a"; WARN = "#c98a1b"

    def __init__(self, root, who, reply, perms):
        import tkinter as tk
        self.tk = tk
        self.reply = reply
        self.closed = False
        self.started = time.time()
        self.perms = {"input": True, "clipboard": True, "files": True, "admin": False}
        self.perms.update(perms or {})
        BG, PANEL, TEXT, SUB = self.BG, self.PANEL, self.TEXT, self.SUB
        w = self.win = tk.Toplevel(root)
        w.title(ht("sess_window"))
        w.configure(bg=BG)
        w.attributes("-topmost", True)
        w.minsize(340, 470)
        try:
            W, H = 370, 560
            x = w.winfo_screenwidth() - W - 16
            y = max(10, w.winfo_screenheight() - H - 70)
            w.geometry("%dx%d+%d+%d" % (W, H, x, y))
        except Exception:
            pass
        _logo_images(w)

        # Header: avatar with initial, name, connection duration
        head = tk.Frame(w, bg=BG, padx=14, pady=12); head.pack(side="top", fill="x")
        initial = (str(who).strip()[:1] or "A").upper()
        tk.Label(head, text=initial, width=3, height=1, bg=self.ACC, fg="#ffffff",
                 font=("Segoe UI", 16, "bold")).pack(side="left", padx=(0, 10))
        info = tk.Frame(head, bg=BG); info.pack(side="left", fill="x", expand=True)
        tk.Label(info, text=str(who), font=("Segoe UI", 12, "bold"), bg=BG, fg=TEXT, anchor="w").pack(fill="x")
        self.timer = tk.Label(info, text=ht("sess_connected"), font=("Segoe UI", 9), bg=BG, fg=SUB, anchor="w")
        self.timer.pack(fill="x")

        # --- from the BOTTOM: end session, permissions, input line ---
        tk.Button(w, text="\u23F9  " + ht("sess_end"), command=self._end, bg=self.DANGER, fg="#ffffff",
                  activebackground="#9a3a4d", activeforeground="#ffffff", bd=0,
                  font=("Segoe UI", 10, "bold"), pady=9, cursor="hand2").pack(side="bottom", fill="x", padx=10, pady=(4, 10))

        perm = tk.Frame(w, bg=BG, padx=10); perm.pack(side="bottom", fill="x", pady=(6, 2))
        tk.Label(perm, text=ht("sess_perms"), font=("Segoe UI", 8, "bold"), bg=BG, fg=SUB, anchor="w").grid(
            row=0, column=0, columnspan=2, sticky="w", pady=(0, 4))
        self.perm_btns = {}
        for col, (key, icon) in enumerate((("input", "\U0001F5B1"), ("clipboard", "\U0001F4CB"),
                                           ("files", "\U0001F4C1"), ("admin", "\U0001F6E1"))):
            # 2 x 2 switches (four side by side got cut off with long texts)
            b = tk.Button(perm, text=icon + "  " + ht("perm_" + key), command=lambda k=key: self._toggle(k),
                          bd=0, font=("Segoe UI", 9, "bold"), fg="#ffffff", pady=7, cursor="hand2")
            b.grid(row=1 + col // 2, column=col % 2, sticky="nsew", padx=3, pady=2)
            perm.grid_columnconfigure(col % 2, weight=1, uniform="p")
            self.perm_btns[key] = b
        self.perm_hint = tk.Label(perm, text="", font=("Segoe UI", 8), bg=BG, fg=SUB, anchor="w", justify="left", wraplength=330)
        self.perm_hint.grid(row=3, column=0, columnspan=2, sticky="w", pady=(4, 0))

        # Administrator request (only visible when they request rights)
        self.req = tk.Frame(w, bg=self.WARN, padx=10, pady=8)
        tk.Label(self.req, text=ht("sess_req"), bg=self.WARN, fg="#ffffff", font=("Segoe UI", 9, "bold"),
                 anchor="w", justify="left", wraplength=320).pack(fill="x")
        rb = tk.Frame(self.req, bg=self.WARN); rb.pack(fill="x", pady=(6, 0))
        tk.Button(rb, text=ht("sess_req_allow"), command=lambda: self._answer_request(True), bg=self.ON, fg="#ffffff",
                  bd=0, padx=12, pady=4, cursor="hand2").pack(side="left")
        tk.Button(rb, text=ht("sess_req_deny"), command=lambda: self._answer_request(False), bg=self.OFF, fg="#ffffff",
                  bd=0, padx=12, pady=4, cursor="hand2").pack(side="left", padx=6)

        row = tk.Frame(w, bg=BG, padx=10); row.pack(side="bottom", fill="x", pady=(4, 0))
        self.row = row
        self.entry = tk.Entry(row, bg=PANEL, fg=TEXT, insertbackground=TEXT, bd=0, font=("Segoe UI", 10),
                              relief="flat", highlightthickness=1, highlightbackground="#24304a", highlightcolor=self.ACC)
        self.entry.pack(side="left", fill="x", expand=True, ipady=7, padx=(0, 6))
        self.entry.bind("<Return>", lambda e: self._send())
        tk.Button(row, text=ht("sess_send"), command=self._send, bg=self.ACC, fg="#ffffff", bd=0,
                  font=("Segoe UI", 9, "bold"), padx=14, pady=6, cursor="hand2").pack(side="right")
        # Send a file to the administrator (like "send file" in AnyDesk)
        tk.Button(row, text="\U0001F4CE", command=self._pick_file, bg=self.OFF, fg="#ffffff", bd=0,
                  font=("Segoe UI", 10), padx=8, pady=4, cursor="hand2").pack(side="right", padx=(0, 6))

        # --- Rest: chat history (start small, grows with the window) ---
        chat = tk.Frame(w, bg=PANEL); chat.pack(side="top", fill="both", expand=True, padx=10, pady=(0, 4))
        self.log = tk.Text(chat, height=6, bg=PANEL, fg=TEXT, bd=0, font=("Segoe UI", 10), wrap="word",
                           state="disabled", padx=8, pady=8)
        sb = tk.Scrollbar(chat, command=self.log.yview); sb.pack(side="right", fill="y")
        self.log.pack(side="left", fill="both", expand=True)
        self.log.config(yscrollcommand=sb.set)
        self.log.tag_config("you", foreground="#7fd6a0", font=("Segoe UI", 9, "bold"))
        self.log.tag_config("admin", foreground="#7fb4ff", font=("Segoe UI", 9, "bold"))
        self.log.tag_config("sys", foreground=SUB, font=("Segoe UI", 8, "italic"))
        self.log.tag_config("file", foreground="#f0c674", font=("Segoe UI", 9, "bold"))
        self._link_n = 0
        # Click anywhere in the history -> the input field gets focus
        self.log.bind("<Button-1>", lambda e: self.entry.focus_set())

        w.protocol("WM_DELETE_WINDOW", self._minimize)       # X minimizes (like AnyDesk), does not disconnect
        guard_add(w)
        _GUARD["notify"] = self._remote_blocked
        self._paint_perms()
        self._sys(ht("sess_sub", who=who))
        self._tick()
        try:
            w.lift()
            self.entry.focus_set()
        except Exception:
            pass

    # --- Rendering ---
    def _paint_perms(self):
        for key, b in self.perm_btns.items():
            on = bool(self.perms.get(key))
            b.config(bg=self.ON if on else self.OFF, activebackground=self.ON if on else self.OFF)
        hints = []
        if not self.perms.get("input"):
            hints.append(ht("hint_input_off"))
        if not self.perms.get("clipboard"):
            hints.append(ht("hint_clip_off"))
        if not self.perms.get("files"):
            hints.append(ht("hint_files_off"))
        if self.perms.get("admin"):
            hints.append(ht("sess_granted"))
        self.perm_hint.config(text="  ".join(hints))

    def _tick(self):
        if self.closed:
            return
        s = int(time.time() - self.started)
        self.timer.config(text="%s  %02d:%02d:%02d" % (ht("sess_connected"), s // 3600, s % 3600 // 60, s % 60))
        self.win.after(1000, self._tick)

    def _append(self, who_tag, who_text, text):
        self.log.config(state="normal")
        self.log.insert("end", time.strftime("%H:%M ") + who_text + ": ", who_tag)
        self.log.insert("end", text + "\n")
        self.log.see("end")
        self.log.config(state="disabled")

    def _sys(self, text):
        self.log.config(state="normal"); self.log.insert("end", text + "\n", "sys")
        self.log.see("end"); self.log.config(state="disabled")

    def _attention(self):
        try:
            self.win.deiconify(); self.win.lift(); self.win.bell()
        except Exception:
            pass

    # --- User actions ---
    def _send(self):
        txt = self.entry.get().strip()
        if not txt:
            return
        self.entry.delete(0, "end")
        self._append("you", ht("sess_you"), txt)
        try: self.reply({"session": "chat", "text": txt})
        except Exception: pass

    def _remote_blocked(self, what):
        # Any thread -> UI thread: short hint in the history + to the admin.
        def _do():
            if not self.closed:
                self._sys(ht("sess_remote_blocked"))
        try: ui_call(_do, wait=False)
        except Exception: pass
        try: self.reply({"session": "blocked", "what": str(what)})
        except Exception: pass

    def _user_click(self):
        # False = this button press came from the remote input, not the user.
        if guard_recent_remote():
            guard_blocked("button")
            return False
        return True

    def _toggle(self, key, value=None):
        if value is None and not self._user_click():
            return
        v = (not self.perms.get(key)) if value is None else bool(value)
        self.perms[key] = v
        self._paint_perms()
        self._sys(ht(("perm_on_" if v else "perm_off_") + key))
        try:
            if key == "admin":
                self.reply({"session": "grant", "granted": v})
            else:
                self.reply({"session": "perm", "perm": key, "value": v})
        except Exception:
            pass

    def _answer_request(self, ok):
        if ok and not self._user_click():
            return
        self.req.pack_forget()
        if ok:
            if not self.perms.get("admin"):
                self._toggle("admin", True)
        else:
            self._sys(ht("sess_req_denied"))
            try: self.reply({"session": "grant-denied"})
            except Exception: pass

    def _end(self):
        try: self.reply({"session": "disconnect"})
        except Exception: pass
        self._sys(ht("sess_ended"))
        self.close()

    def _minimize(self):
        try: self.win.iconify()
        except Exception: pass

    # --- Files ---
    def _pick_file(self):
        try:
            from tkinter import filedialog
            path = filedialog.askopenfilename(parent=self.win, title=ht("file_pick"))
        except Exception as e:
            log("file selection: %s" % e)
            return
        if not path:
            return
        try:
            size = os.path.getsize(path)
        except OSError:
            return
        if size > FILE_MAX:
            self._sys(ht("file_too_big"))
            return
        self._sys(ht("file_sending", name=os.path.basename(path)))
        threading.Thread(target=self._send_file, args=(path, size), daemon=True).start()

    def _send_file(self, path, size):
        tid = "u%d%04d" % (int(time.time() * 1000), os.getpid() % 10000)
        name = os.path.basename(path)
        import base64
        try:
            with open(path, "rb") as f:
                seq = 0
                while True:
                    data = f.read(FILE_CHUNK)
                    last = f.tell() >= size or not data
                    self.reply({"session": "file-out", "tid": tid, "name": name, "size": size, "seq": seq,
                                "data": base64.b64encode(data).decode("ascii"), "last": bool(last)})
                    seq += 1
                    if last:
                        break
                    time.sleep(0.01)          # do not slow down the frames
            msg = ht("file_sent", name=name)
        except Exception as e:
            log("send file: %s" % e)
            msg = ht("file_failed", name=name)
        try:
            ui_call(lambda: self._sys(msg), wait=False)
        except Exception:
            pass

    def on_file_received(self, name, path):
        # Line with a clickable "open folder"
        self._link_n += 1
        tag = "lnk%d" % self._link_n
        self.log.config(state="normal")
        self.log.insert("end", time.strftime("%H:%M ") + "\U0001F4E5 " + ht("file_received", name=name) + "  ", "file")
        self.log.insert("end", ht("file_open"), (tag,))
        self.log.insert("end", "\n")
        self.log.tag_config(tag, foreground="#7fb4ff", underline=True)
        self.log.tag_bind(tag, "<Button-1>", lambda e, p=path: open_folder(p))
        self.log.tag_bind(tag, "<Enter>", lambda e: self.log.config(cursor="hand2"))
        self.log.tag_bind(tag, "<Leave>", lambda e: self.log.config(cursor=""))
        self.log.see("end")
        self.log.config(state="disabled")
        self._attention()

    def on_audio(self, on):
        # Privacy: make visible that this PC's sound is being transmitted
        self._sys("\U0001F50A " + ht("audio_on") if on else "\U0001F507 " + ht("audio_off"))
        self.timer.config(fg="#f0c674" if on else self.SUB)

    # --- from the agent (via ui_call in the UI thread) ---
    def on_admin_chat(self, text):
        self._append("admin", ht("sess_admin"), text)
        self._attention()

    def on_admin_request(self):
        if self.perms.get("admin"):
            return
        self.req.pack(side="bottom", fill="x", padx=10, pady=(4, 0), before=self.row)
        self._sys(ht("sess_req"))
        self._attention()

    def close(self):
        if self.closed:
            return
        self.closed = True
        try: self.win.destroy()
        except Exception: pass


def consent_dialog(who, timeout_s):
    # Runs in the UI thread (ui_call). Its own Toplevel on the shared Tk;
    # waited on with wait_window - the queue keeps running meanwhile.
    import tkinter as tk
    root = _UI["root"]
    result = {"ok": False}
    top = tk.Toplevel(root)
    top.title(ht("window"))
    top.attributes("-topmost", True)
    top.configure(bg="#131c2b")
    top.resizable(False, False)
    big = _logo_images(top)
    small = None
    if big is not None:
        try:
            small = big.subsample(max(1, big.width() // 64), max(1, big.width() // 64))
            top._icon_refs.append(small)
        except Exception:
            small = None
    if small is not None:
        tk.Label(top, image=small, bg="#131c2b").pack(pady=(20, 4))
    else:
        tk.Label(top, text="\U0001F5A5", font=("Segoe UI Emoji", 30),
                 bg="#131c2b", fg="#e8eef7").pack(pady=(20, 4))
    tk.Label(top, text=ht("title"), bg="#131c2b", fg="#e8eef7",
             font=("Segoe UI", 14, "bold")).pack(pady=(4, 8))
    tk.Label(top, text=ht("body", who=str(who)), bg="#131c2b", fg="#8fa3bd",
             font=("Segoe UI", 10), justify="center").pack(padx=28)
    countdown = tk.Label(top, text="", bg="#131c2b", fg="#8fa3bd", font=("Segoe UI", 9))
    countdown.pack(pady=(10, 0))
    row = tk.Frame(top, bg="#131c2b"); row.pack(pady=18)
    def yes():
        # A click injected by the remote side never counts as "allow".
        if guard_recent_remote():
            guard_blocked("consent")
            return
        result["ok"] = True; top.destroy()
    def no():
        top.destroy()
    tk.Button(row, text=ht("deny"), command=no, width=14,
              bg="#243043", fg="#e8eef7", relief="flat").pack(side="left", padx=6)
    tk.Button(row, text=ht("allow"), command=yes, width=14,
              bg="#2f6fed", fg="#ffffff", relief="flat").pack(side="left", padx=6)
    left = {"n": int(timeout_s)}
    def tick():
        if not top.winfo_exists():
            return
        if left["n"] <= 0:
            try: top.destroy()
            except Exception: pass
            return
        countdown.config(text=ht("auto", secs=left["n"]))
        left["n"] -= 1
        top.after(1000, tick)
    tick()
    top.protocol("WM_DELETE_WINDOW", no)
    try:
        top.update_idletasks()
        w, h = top.winfo_width(), top.winfo_height()
        x = (top.winfo_screenwidth() - w) // 2
        y = (top.winfo_screenheight() - h) // 3
        top.geometry("+%d+%d" % (x, y))
        top.lift()
        top.focus_force()
    except Exception:
        pass
    guard_add(top)
    root.wait_window(top)
    return result["ok"]

def main():
    port, key = int(sys.argv[1]), sys.argv[2]
    # The third argument is the language (see AGENT_LANG in the agent).
    # If it is missing (an old agent starts a new helper), it falls back to English.
    global LANG
    LANG = sys.argv[3] if len(sys.argv) > 3 and sys.argv[3] in ("de", "en") else "en"
    global ELEVATED
    ELEVATED = len(sys.argv) > 4 and sys.argv[4] == "sys"
    log("Start (PID %s, Python %s)" % (os.getpid(), sys.executable))
    sock = socket.create_connection(("127.0.0.1", port), timeout=15)
    # Time limit ONLY for establishing the connection. If it stayed set, any
    # pause without a control command of more than 15 s (admin only watching,
    # not moving the mouse) ended the control channel - and with it the whole
    # helper: the image froze after a few dozen frames.
    sock.settimeout(None)
    send(sock, json.dumps({"key": key, "pid": os.getpid(), "log": LOG}).encode())
    log("connected to the agent on port %s" % port)

    state = {"quality": 60, "fps": 60, "fps_idle": 5, "monitor": 1, "audio": False, "width": 0,
             "left": 0, "top": 0, "stream": False, "stop": False, "sesswin": None,
             # adaptive rate + priority frame after an input (as in the agent)
             "boost_until": 0.0, "prio": False, "input_at": 0.0,
             "wake": threading.Event()}

    def kick():
        now = time.time()
        state["input_at"] = now
        state["prio"] = True
        state["boost_until"] = now + 1.5
        state["wake"].set()

    state["files"] = {}

    def receive_chunk(o):
        import base64
        tid = str(o.get("tid") or "")
        st = state["files"].get(tid)
        if st is None:
            if int(o.get("seq") or 0) != 0:
                raise RuntimeError("unknown transfer")
            if int(o.get("size") or 0) > FILE_MAX:
                raise RuntimeError("file too large")
            path = unique_path(downloads_dir(), safe_name(o.get("name")))
            st = state["files"][tid] = {"f": open(path, "wb"), "path": path, "n": 0}
        data = base64.b64decode(o.get("data") or "")
        st["n"] += len(data)
        if st["n"] > FILE_MAX:
            raise RuntimeError("file too large")
        st["f"].write(data)
        if o.get("last"):
            st["f"].close()
            state["files"].pop(tid, None)
            log("file received: %s (%d bytes)" % (st["path"], st["n"]))
            sess_do("on_file_received", os.path.basename(st["path"]), st["path"])
            return {"done": True, "path": st["path"]}
        return {}

    def sess_do(method, *args):
        # Call a method of the session window in the UI thread (without waiting).
        w = state.get("sesswin")
        if w is None:
            return
        try:
            ui_call(lambda: getattr(w, method)(*args), wait=False)
        except Exception as e:
            log("session window (%s): %s" % (method, e))

    mouse = keyboard = None
    try:
        from pynput.mouse import Controller as MC, Button as MB
        from pynput.keyboard import Controller as KC, Key as KK
        mouse, keyboard = MC(), KC()
    except Exception as e:
        log("input not available: %s" % e)
        MB = KK = None

    # --- The user has priority: if the person in front of the PC moves the
    # mouse themselves, the remote mouse commands are briefly ignored. We tell
    # our OWN remote movement (mouse.position = ...) from a real movement by
    # remembering the last position we set.
    user_mouse = {"last_local": 0.0, "set_pos": None, "set_at": 0.0, "recent": []}
    PRIORITY_WINDOW = 0.8          # s, how long the user counts as "active"

    def _on_local_move(x, y):
        now = time.time()
        # Did this movement come from US? Compare with ALL positions set in the
        # last moment, not only the newest one: during fast remote moves the
        # system reports the events of earlier positions late. Comparing only
        # with the newest made our own moves look like the user at the PC -
        # and the following click/release was thrown away ("clicks do not
        # work"). The tolerance covers rounding with display scaling.
        recent = [r for r in user_mouse["recent"] if now - r[2] < 0.6]
        user_mouse["recent"] = recent
        for rx, ry, _t in recent:
            if abs(x - rx) <= 4 and abs(y - ry) <= 4:
                return
        if recent and now - recent[-1][2] < 0.12:
            return                     # inside a remote move burst: not the user
        user_mouse["last_local"] = now

    try:
        from pynput.mouse import Listener as _MouseListener
        def _only_hardware(msg, data):
            # LLMHF_INJECTED: the event came from SendInput (our own remote
            # input) - only real hardware counts as "the user is active".
            try:
                if int(data.flags) & 0x01:
                    return False
            except Exception:
                pass
            return True
        try:
            _ml = _MouseListener(on_move=_on_local_move, win32_event_filter=_only_hardware)
        except TypeError:
            _ml = _MouseListener(on_move=_on_local_move)
        _ml.daemon = True
        _ml.start()
    except Exception as e:
        log("mouse observer not available: %s" % e)

    def user_active():
        return (time.time() - user_mouse["last_local"]) < PRIORITY_WINDOW

    # Browser key names -> pynput. MUST match the _SPECIAL_KEYS table in the
    # agent. Previously this was only getattr(Key, name): but the dashboard
    # sends browser names ("Enter", "Escape", "Control", "ArrowUp"), while
    # pynput calls them differently ("enter", "esc", "ctrl", "up"). Every lookup
    # was None, after which pynput tried to press the STRING and threw - so the
    # keyboard remote control did nothing at all.
    SPECIAL = {}
    if KK is not None:
        SPECIAL = {
            "Enter": KK.enter, "Backspace": KK.backspace, "Tab": KK.tab,
            "Escape": KK.esc, " ": KK.space,
            "ArrowUp": KK.up, "ArrowDown": KK.down,
            "ArrowLeft": KK.left, "ArrowRight": KK.right,
            "Delete": KK.delete, "Home": KK.home, "End": KK.end,
            "PageUp": KK.page_up, "PageDown": KK.page_down,
            "Control": KK.ctrl, "Alt": KK.alt, "Shift": KK.shift,
            "Meta": KK.cmd,
        }
        for bn, pn in (("Insert", "insert"), ("CapsLock", "caps_lock"), ("PrintScreen", "print_screen"),
                       ("ContextMenu", "menu"), ("NumLock", "num_lock"), ("ScrollLock", "scroll_lock"),
                       ("Pause", "pause"), ("AltGraph", "alt_gr"), ("OS", "cmd")):
            if getattr(KK, pn, None) is not None:
                SPECIAL[bn] = getattr(KK, pn)

    def to_key(name):
        # Browser name -> pynput key. Single characters stay characters.
        # NOTE: this code is in _HELPER_SOURCE, an r-string with triple quotes.
        # A docstring in it would end the string and break agent.py apart -
        # therefore only comments, no docstrings.
        if not name:
            return None
        if name in SPECIAL:
            return SPECIAL[name]
        if len(name) == 1:
            return name
        # F1..F12 and everything else pynput knows under a lowercase name.
        return getattr(KK, name.lower(), None)

    def set_clipboard(text):
        # Set the clipboard of the user session - via the ONE Tk in the UI
        # thread (no separate Tk per call anymore, see ui_call).
        def _do():
            r = _UI["root"]
            r.clipboard_clear(); r.clipboard_append(text)
            r.update()      # only this makes Windows take over the content
        ui_call(_do, timeout=5)

    def get_clipboard():
        return ui_call(lambda: _UI["root"].clipboard_get(), timeout=5)

    def do_input(d):
        k = d.get("type")
        # Keyboard/clipboard need no mouse - therefore handle them BEFORE the
        # mouse check.
        if k == "clipboard-set":
            try: set_clipboard(d.get("text", ""))
            except Exception as e: log("set clipboard: %s" % e)
            return
        if k in ("key", "combo", "text") and keyboard is None:
            return
        if k in ("key", "combo", "text") and _GUARD["focus"]:
            guard_blocked("keyboard")
            return
        if k == "text":
            keyboard.type(d.get("text", ""))
            return
        if k in ("key", "combo"):
            names = d.get("keys") or [d.get("key")]
            keys = [to_key(n) for n in names]
            keys = [x for x in keys if x is not None]
            for x in keys:
                keyboard.press(x)
            for x in reversed(keys):
                keyboard.release(x)
            return

        if mouse is None:
            return
        # User priority: if the person is moving the mouse themselves right now,
        # we leave their movement alone and drop the remote mouse action.
        # A release ("up") is never dropped - otherwise a button would stay
        # pressed on the PC.
        # Only movement and scrolling yield to the user. Button presses are
        # deliberate actions of the admin and always go through - before, a
        # misdetected "user is moving the mouse" swallowed the press while the
        # release still arrived, so clicks simply did nothing.
        if k in ("move", "scroll") and user_active():
            return
        ox, oy = state["left"], state["top"]
        def pos(x):
            return (int(x["x"]) + ox, int(x["y"]) + oy)
        if k in ("click", "down", "double", "dblclick", "scroll"):
            try:
                if k == "scroll":
                    cp = mouse.position
                    hit = guard_hit(int(cp[0]), int(cp[1]))
                else:
                    hit = guard_hit(*pos(d))
            except Exception:
                hit = False
            if hit:
                guard_blocked("mouse")
                return
            if k != "scroll":
                _GUARD["last_inj"] = time.time()
        btn = {"left": "left", "right": "right", "middle": "middle"}.get(
            d.get("button", "left"), "left")
        b = getattr(MB, btn)
        def _set(p):
            now = time.time()
            rec = user_mouse["recent"]
            rec.append((p[0], p[1], now))
            if len(rec) > 64:
                del rec[:-64]
            mouse.position = p
            user_mouse["set_pos"] = p
            user_mouse["set_at"] = now
        if k == "move":
            _set(pos(d))
        elif k == "click":
            p = pos(d); _set(p)
            if not (win_mouse_button(p[0], p[1], btn, True) and win_mouse_button(p[0], p[1], btn, False)):
                mouse.click(b, 1)
        elif k == "down":
            p = pos(d); _set(p)
            if not win_mouse_button(p[0], p[1], btn, True):
                mouse.press(b)
        elif k == "up":
            p = pos(d); _set(p)
            if not win_mouse_button(p[0], p[1], btn, False):
                mouse.release(b)
        elif k in ("double", "dblclick"):
            # The dashboard sends "double" - the helper previously only knew
            # "dblclick", so a double click never arrived.
            _set(pos(d)); mouse.click(MB.left, 2)
        elif k == "scroll":
            mouse.scroll(int(d.get("dx", 0) or 0), int(d.get("dy", 0) or 0))

    ctl_desk = {}

    def control():
        while not state["stop"]:
            try:
                msg = recv(sock)
            except Exception as e:
                log("control channel ended: %s" % e); break
            if msg is None or msg[:1] != b"C":
                if msg is None:
                    break
                continue
            try:
                o = json.loads(msg[1:].decode())
            except Exception:
                continue
            c = o.get("cmd")
            if c == "config":
                state["quality"] = int(o.get("quality", state["quality"]))
                state["fps"] = int(o.get("fps", state["fps"]))
                state["fps_idle"] = int(o.get("fps_idle", state["fps_idle"]))
                state["monitor"] = int(o.get("monitor", state["monitor"]))
                state["width"] = int(o.get("width", state.get("width", 0)) or 0)
                state["stream"] = bool(o.get("stream", state["stream"]))
            elif c == "refresh":
                state["force"] = True          # next frame even without a change
                state["wake"].set()
            elif c == "input":
                d = o.get("data") or {}
                follow_input_desktop(ctl_desk)
                try: do_input(d)
                except Exception as e: log("input: %s" % e)
                if d.get("type") not in ("move", "clipboard-set"):
                    kick()                     # priority frame with the reaction
            elif c == "consent":
                ok = False
                try:
                    secs = int(o.get("timeout", 30))
                    if sys.platform == "darwin":
                        ok = mac_consent(o.get("who") or ht("somebody"), secs)
                    else:
                        ok = ui_call(lambda: consent_dialog(o.get("who") or ht("somebody"), secs),
                                     timeout=secs + 30)
                except Exception as e:
                    log("consent dialog failed: %s" % e)
                try:
                    send(sock, b"R" + json.dumps({"consent": bool(ok)}).encode())
                except Exception:
                    pass
            elif c == "session-open":
                # Build the session window in the UI thread.
                old = state.get("sesswin")
                if old is not None and old.closed:
                    state["sesswin"] = old = None
                if old is None:
                    def _reply(obj):
                        send(sock, b"R" + json.dumps(obj).encode())
                    try:
                        who, perms = o.get("who") or ht("somebody"), o.get("perms") or {}
                        state["sesswin"] = ui_call(
                            lambda: SessionWindow(_UI["root"], who, _reply, perms), timeout=15)
                    except Exception as e:
                        log("session window start: %s" % e)
            elif c == "session-chat":
                sess_do("on_admin_chat", o.get("text") or "")
            elif c == "session-request-grant":
                sess_do("on_admin_request")
            elif c == "audio":
                state["audio"] = bool(o.get("enabled"))
                sess_do("on_audio", state["audio"])
            elif c == "file-chunk":
                ack = {"session": "file-ack", "tid": o.get("tid"), "seq": o.get("seq")}
                try:
                    ack.update(receive_chunk(o))
                except Exception as e:
                    log("file received: %s" % e)
                    ack["error"] = str(e)
                    st = state["files"].pop(o.get("tid"), None)
                    if st:
                        try: st["f"].close(); os.remove(st["path"])
                        except Exception: pass
                try:
                    send(sock, b"R" + json.dumps(ack).encode())
                except Exception:
                    pass
            elif c == "session-close":
                sess_do("close")
                state["sesswin"] = None
            elif c == "stop":
                sess_do("close")
                state["stop"] = True
                break
        state["stop"] = True

    threading.Thread(target=control, daemon=True).start()
    cap = threading.Thread(target=capture, args=(sock, state), daemon=True)
    cap.start()
    threading.Thread(target=audio_loop, args=(sock, state), daemon=True).start()
    # Main thread = UI (Tk likes the main thread best). Without Tk the helper
    # simply keeps running without a window until the agent stops it.
    if not ui_loop(state):
        while not state["stop"]:
            time.sleep(0.3)
    state["stop"] = True
    cap.join(timeout=3)
    log("end")


def audio_loop(sock, state):
    # Send the PC's sound along (like AnyDesk "transmit sound"): capture of what
    # comes out of the speakers (loopback), 16 kHz mono, as 8-bit mu-law
    # (~16 KB/s). Runs only while the admin has the sound turned on.
    # Needs the package "soundcard" (+ numpy); if it is missing, the helper
    # reports it once and the admin sees "sound not available".
    RATE, BLOCK = 16000, 1600            # 100 ms per chunk
    def status(**kw):
        try:
            send(sock, b"R" + json.dumps(dict({"session": "audio"}, **kw)).encode())
        except Exception:
            pass
    while not state["stop"]:
        if not state.get("audio"):
            time.sleep(0.2)
            continue
        try:
            if sys.platform == "win32":
                import ctypes
                ctypes.windll.ole32.CoInitializeEx(None, 0)   # COM for WASAPI in THIS thread
            import numpy as np
            import soundcard as sc
            spk = sc.default_speaker()
            mic = sc.get_microphone(id=str(spk.name), include_loopback=True)
        except Exception as e:
            log("sound not available: %s" % e)
            status(error=str(e), code="agent_audio_unavailable")
            state["audio"] = False
            continue
        log("sound on (%s)" % getattr(spk, "name", "?"))
        status(state="on")
        mu = 255.0
        try:
            with mic.recorder(samplerate=RATE, channels=1, blocksize=BLOCK) as rec:
                while state.get("audio") and not state["stop"]:
                    data = rec.record(numframes=BLOCK)
                    x = np.clip(np.asarray(data, dtype=np.float32).reshape(-1), -1.0, 1.0)
                    y = np.sign(x) * np.log1p(mu * np.abs(x)) / np.log1p(mu)
                    send(sock, b"A" + ((y + 1.0) * 127.5 + 0.5).astype(np.uint8).tobytes())
        except Exception as e:
            log("sound capture: %s" % e)
            status(error=str(e), code="agent_audio_failed")
            state["audio"] = False
            time.sleep(1.0)
            continue
        log("sound off")
        status(state="off")


def capture(sock, state):
    # Screen capture in its own thread (the mss object is created here and used
    # only here - mss keeps Windows handles per thread).
    try:
        import mss
        from PIL import Image
    except Exception as e:
        log("mss/Pillow missing: %s" % e)
        try:
            send(sock, b"F" + json.dumps({"error": "mss/Pillow missing: %s" % e}).encode() + b"\0")
        except Exception:
            pass
        return

    problem = mac_permission()
    if problem:
        log(problem)
        while not state["stop"]:               # only tell it once somebody wants to see the screen
            if state["stream"]:
                state["stream"] = False
                try: send(sock, b"F" + json.dumps({"error": problem}).encode() + b"\0")
                except Exception: break
                problem = mac_permission()
                if not problem:
                    break
            time.sleep(0.3)

    # Robust against short dropouts: lock screen, UAC prompt (secure desktop),
    # resolution or monitor changes make individual captures fail. Previously a
    # SINGLE error ended the whole transmission - the image just froze after a
    # few dozen frames. Now the capture is set up again and only given up after
    # persistent errors (~15 s).
    sct = None
    cap_desk = {}
    errors = 0
    frames_ok = 0            # >0 = session already ran -> errors are temporary
    paused = False
    last_crc = None
    last_frame = 0.0
    last_send = time.time()
    import zlib
    def _keepalive():
        nonlocal last_send
        if time.time() - last_send >= 4.0:
            try:
                send(sock, b"K")          # keep-alive - keeps the line awake
                last_send = time.time()
            except Exception:
                state["stop"] = True
    def _status(st, code="", detail=""):
        try:
            send(sock, b"S" + json.dumps({"state": st, "code": code, "detail": str(detail)[:300]}).encode())
        except Exception:
            state["stop"] = True
    # --- Auto-sync of the clipboard (user session -> dashboard) ---
    # Read directly via ctypes (CF_UNICODETEXT), so no detour through the Tk UI
    # thread is needed. Whether the text is an echo of content set by the
    # dashboard is filtered by the AGENT (suppress comparison).
    clip = {"last": None, "ts": 0.0, "first": True}
    def _clip_read():
        # IMPORTANT: handles and pointers are 64 bit. ctypes returns a plain
        # 32-bit int by default - GetClipboardData/GlobalLock then delivered a
        # TRUNCATED address and reading the text crashed the whole helper with
        # an access violation (no Python exception, process simply gone). That
        # happened at the first clipboard poll after the stream started, as
        # soon as the clipboard held text: helper gone -> agent restarts it ->
        # session window pops up and vanishes every ~3 s -> dashboard timeout.
        if sys.platform == "darwin":
            import subprocess
            return subprocess.run(["/usr/bin/pbpaste"], capture_output=True, timeout=3).stdout.decode("utf-8", "replace")
        import ctypes
        from ctypes import wintypes
        u32 = ctypes.windll.user32
        k32 = ctypes.windll.kernel32
        u32.OpenClipboard.argtypes = [wintypes.HWND]
        u32.OpenClipboard.restype = wintypes.BOOL
        u32.GetClipboardData.argtypes = [wintypes.UINT]
        u32.GetClipboardData.restype = wintypes.HANDLE
        u32.IsClipboardFormatAvailable.argtypes = [wintypes.UINT]
        u32.IsClipboardFormatAvailable.restype = wintypes.BOOL
        k32.GlobalLock.argtypes = [wintypes.HGLOBAL]
        k32.GlobalLock.restype = ctypes.c_void_p
        k32.GlobalUnlock.argtypes = [wintypes.HGLOBAL]
        k32.GlobalUnlock.restype = wintypes.BOOL
        if not u32.IsClipboardFormatAvailable(13):
            return ""
        if not u32.OpenClipboard(None):
            return None
        try:
            h = u32.GetClipboardData(13)       # CF_UNICODETEXT
            if not h:
                return ""
            p = k32.GlobalLock(h)
            if not p:
                return ""
            try:
                return ctypes.c_wchar_p(p).value or ""
            finally:
                k32.GlobalUnlock(h)
        finally:
            u32.CloseClipboard()
    def _clip_poll():
        now = time.time()
        if now - clip["ts"] < 1.5:
            return
        clip["ts"] = now
        try:
            text = _clip_read()
        except Exception:
            return
        if text is None:
            return
        if clip["first"]:
            clip["last"] = text                # do not push existing content at startup
            clip["first"] = False
            return
        if text and text != clip["last"]:
            clip["last"] = text
            if len(text) <= 512 * 1024:
                try:
                    send(sock, b"R" + json.dumps({"session": "clip", "text": text}).encode())
                except Exception:
                    pass

    next_due = 0.0
    while not state["stop"]:
        if not state["stream"]:
            _keepalive()
            state["wake"].wait(0.15)
            state["wake"].clear()
            continue
        _clip_poll()
        # Pacing (same rule as in the agent): full rate while the screen
        # changes or right after an input, otherwise fps_idle. The wait is an
        # event, so a click/key press wakes the loop at once.
        now = time.time()
        prio = bool(state.get("prio"))
        if prio:
            lag = state.get("input_at", 0) + 0.03 - now
            if lag > 0:
                time.sleep(min(lag, 0.03))
        elif now < next_due:
            _keepalive()
            state["wake"].wait(next_due - now)
            state["wake"].clear()
            continue
        if follow_input_desktop(cap_desk):
            # new desktop (e.g. UAC prompt): the old capture handles belong to
            # the previous desktop
            try:
                if sct is not None:
                    sct.close()
            except Exception:
                pass
            sct = None
            last_crc = None
            state["force"] = True
        try:
            if sct is None:
                sct = mss.mss()
            mons = sct.monitors
            count = max(1, len(mons) - 1)
            idx = state["monitor"] if 0 <= state["monitor"] <= count else 1
            mon = mons[idx]
            state["left"], state["top"] = mon.get("left", 0), mon.get("top", 0)
            t0 = time.time()
            shot = sct.grab(mon)
            errors = 0
            if paused:
                paused = False
                _status("live")
            fps_max = max(1, min(60, int(state.get("fps") or 60)))
            fps_idle = max(1, min(fps_max, int(state.get("fps_idle") or 5)))
            state["prio"] = False
            crc = zlib.crc32(shot.bgra)
            now = time.time()
            changed = crc != last_crc
            if changed:
                state["boost_until"] = max(state.get("boost_until", 0), now + 1.0)
            rate = fps_max if now < state.get("boost_until", 0) else fps_idle
            next_due = max(t0 + 1.0 / rate, now)
            # Do not resend an unchanged frame (one every 3 s anyway) - except
            # the priority frame after an input.
            if not changed and not state.get("force") and not prio and now - last_frame < 3.0:
                _keepalive()
                continue
            state["force"] = False
            img = Image.frombytes("RGB", shot.size, shot.bgra, "raw", "BGRX")
            # Same rule as in the agent's direct capture path:
            # high quality -> up to 1920 px, otherwise 1280 px.
            q = max(10, min(95, state["quality"]))
            _fw = int(state.get("width", 0) or 0)
            max_width = _fw if _fw > 0 else (1920 if q >= 70 else 1280)
            if img.width > max_width:
                ratio = max_width / img.width
                img = img.resize((max_width, int(img.height * ratio)), Image.BILINEAR, reducing_gap=2.0)
            buf = io.BytesIO()
            img.save(buf, "JPEG", quality=q)
            # The REAL screen size is reported (not that of the shrunk JPEG):
            # the dashboard uses it to map mouse clicks back.
            # macOS counts mouse positions in points, a Retina picture has more pixels.
            mac = sys.platform == "darwin"
            meta = {"width": mon["width"] if mac else shot.width, "height": mon["height"] if mac else shot.height, "index": idx,
                    "count": count, "left": state["left"], "top": state["top"],
                    "prio": prio}
            payload = b"F" + json.dumps(meta).encode() + b"\0" + buf.getvalue()
            last_crc = crc
            last_frame = now
        except Exception as e:
            errors += 1
            if errors in (1, 10) or errors % 50 == 0:
                log("capture (attempt %d): %s" % (errors, e))
            try:
                if sct is not None:
                    sct.close()
            except Exception:
                pass
            sct = None
            last_crc = None
            if frames_ok > 0:
                # Session already ran: lock screen, UAC, user switch ...
                # do NOT give up, but pause and keep trying.
                if not paused:
                    paused = True
                    _status("paused", "agent_screen_paused", e)
                _keepalive()
                time.sleep(min(2.0, 0.3 * errors))
                continue
            if errors >= 50:
                try:
                    send(sock, b"F" + json.dumps({"error": str(e)}).encode() + b"\0")
                except Exception:
                    pass
                break
            _keepalive()           # stay alive despite the capture error
            time.sleep(0.3)
            continue
        try:
            send(sock, payload)
            last_send = time.time()
            frames_ok += 1
        except Exception as e:
            log("connection to the agent lost: %s" % e)
            state["stop"] = True
            break
    try:
        if sct is not None:
            sct.close()
    except Exception:
        pass
    log("capture ended")

try:
    main()
except Exception:
    log(traceback.format_exc())
"""


def _write_helper_script() -> str:
    """Writes the helper script next to agent.py and returns the path.
    The agent runs as SYSTEM and may write there; the user may read and
    execute - which is exactly what is needed."""
    return _write_user_script(_HELPER_FILENAME, _HELPER_SOURCE)


def _write_user_script(name: str, source: str) -> str:
    """Writes a script that is run in the user's session (helper, screenshot)."""
    source = _helper_path_prefix() + source
    path = Path(__file__).resolve().parent / name
    try:
        if not path.is_file() or path.read_text(encoding="utf-8") != source:
            path.write_text(source, encoding="utf-8")
    except OSError as e:
        _print(f"[screen-helper] script not writable ({e}) - using TEMP")
        import tempfile
        path = Path(tempfile.gettempdir()) / name
        path.write_text(source, encoding="utf-8")
    return str(path)


def _helper_lib_dirs() -> list:
    """Folders the agent loads mss / Pillow from (Windows).

    With a system-wide Python without a venv, pip - run as SYSTEM - may have put them into
    SYSTEM's own profile ("user site"). The signed-in user has a different one: the helper
    then ended with an ImportError before it could report in, and the dashboard said that
    there was no user session. So the helper gets these folders explicitly."""
    out = []
    if not IS_WINDOWS:
        return out
    for name in ("mss", "PIL", "pynput"):
        try:
            import importlib.util
            spec = importlib.util.find_spec(name)
            d = str(Path(spec.origin).resolve().parent.parent) if spec and spec.origin else ""
            if d and d not in out:
                out.append(d)
        except Exception:
            pass
    return out


def _helper_path_prefix() -> str:
    dirs = _helper_lib_dirs()
    if not dirs:
        return ""
    return f"import sys\nsys.path.extend(p for p in {dirs!r} if p not in sys.path)\n"


_rx_granted: set = set()


def _win_let_users_read() -> None:
    """The helper runs as the signed-in user: Python and its libraries must be readable for him.
    They are not when Python lies in the profile of SYSTEM or of the administrator who
    installed it. Then "Users" get read + execute on exactly these folders - nothing else."""
    if not IS_WINDOWS:
        return
    profiles = [str(Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32" / "config" / "systemprofile"),
                str(Path(os.environ.get("SystemDrive", "C:") + "\\") / "Users")]
    dirs = {str(Path(sys.executable).resolve().parent), sys.prefix, sys.base_prefix, *_helper_lib_dirs()}
    for d in dirs:
        low = d.lower()
        if d in _rx_granted or not any(low.startswith(p.lower() + "\\") for p in profiles):
            continue
        # Never open up anything but a Python folder.
        if not ("python" in low or "venv" in low) or len(Path(d).parts) < 5:
            continue
        _rx_granted.add(d)
        try:
            r = _run(["icacls", d, "/grant", "*S-1-5-32-545:(OI)(CI)RX", "/C", "/Q"], timeout=120)
            _print(f"[screen-helper] Python lies in a private profile ({d}) - read access for the "
                   f"signed-in user {'granted' if r.returncode == 0 else 'could NOT be granted'}")
        except Exception as e:
            _print(f"[screen-helper] read access for {d} could not be granted: {e}")


def _helper_pythons() -> list:
    """Interpreters to try for the helper: our own one first, then the one the venv is based on."""
    out = [sys.executable]
    base = getattr(sys, "_base_executable", "") or ""
    for c in (base, os.path.join(sys.base_prefix, os.path.basename(sys.executable))):
        if c and os.path.isfile(c) and c.lower() not in [x.lower() for x in out]:
            out.append(c)
    return out


def _mac_ask_native(title: str, text: str, timeout_s: int, ask: bool):
    """Like _win_ask_native, with a dialog of macOS itself."""
    if not _mac_user():
        return None
    q = lambda s: '"' + str(s).replace("\\", "\\\\").replace('"', '\\"') + '"'        # noqa: E731
    if ask:
        script = (f"display dialog {q(text)} with title {q(title)} buttons {{{q(_at('deny'))}, {q(_at('allow'))}}} "
                  f"default button 1 with icon caution giving up after {int(timeout_s)}")
    else:
        script = f"display notification {q(text)} with title {q(title)}"
    try:
        r = subprocess.run(_mac_as_user(["/usr/bin/osascript", "-e", script]), capture_output=True, text=True,
                           timeout=timeout_s + 15)
        if r.returncode != 0:
            _print(f"[agent] macOS dialog not possible: {(r.stderr or '').strip()[:200]}")
            return None
        return True if not ask else f"button returned:{_at('allow')}" in r.stdout and "gave up:true" not in r.stdout
    except Exception as e:
        _print(f"[agent] macOS dialog not possible: {e}")
        return None


def _win_ask_native(title: str, text: str, timeout_s: int, ask: bool = True):
    """Message box of Windows itself in the user's session (WTSSendMessage) - needs no Python there.
    ask=True: yes/no question -> True | False (also without an answer) | None (not possible).
    ask=False: only a notice with OK, does not wait -> True | None."""
    if IS_MACOS:
        return _mac_ask_native(title, text, timeout_s, ask)
    if not IS_WINDOWS:
        return None
    try:
        import ctypes
        from ctypes import wintypes
        fn = ctypes.windll.wtsapi32.WTSSendMessageW
        fn.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR, wintypes.DWORD, wintypes.LPWSTR,
                       wintypes.DWORD, wintypes.DWORD, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD), wintypes.BOOL]
        fn.restype = wintypes.BOOL
        for sid in _win_user_sessions():
            res = wintypes.DWORD(0)
            style = (0x4 | 0x20 | 0x100 if ask else 0x40) | 0x10000 | 0x40000    # YESNO+QUESTION, "No" preselected | INFO; foreground, topmost
            if fn(None, sid, title, len(title) * 2, text, len(text) * 2, style, int(timeout_s), ctypes.byref(res), bool(ask)):
                return res.value == 6 if ask else True               # 6 = yes; 7 = no, 32000 = time over
            _print(f"[screen-helper] WTSSendMessage in session {sid} failed (error {ctypes.GetLastError()})")
    except Exception as e:
        _print(f"[screen-helper] native message not possible: {e}")
    return None



def _win_session_id() -> int:
    """Session ID of this process (-1 if it cannot be determined)."""
    if platform.system() != "Windows":
        return -1
    try:
        import ctypes
        from ctypes import wintypes
        sid = wintypes.DWORD()
        ok = ctypes.windll.kernel32.ProcessIdToSessionId(
            ctypes.windll.kernel32.GetCurrentProcessId(), ctypes.byref(sid))
        return sid.value if ok else -1
    except Exception:
        return -1


def _win_console_session_id() -> int:
    """
    ID of the active console session (the session with screen/keyboard).
    For diagnostics only: if it differs from our own session, the agent sits
    in a session WITHOUT a visible desktop - exactly the situation in which
    BitBlt fails. -1 if it cannot be determined.
    """
    if platform.system() != "Windows":
        return -1
    try:
        import ctypes
        sid = ctypes.windll.kernel32.WTSGetActiveConsoleSessionId()
        return -1 if sid == 0xFFFFFFFF else int(sid)
    except Exception:
        return -1


# Log file of the running helper (reported in its hello; lives in the user's TEMP).
_HELPER_LOG = [None]

# Session in which a helper was last started. The start runs across several
# functions (process start, then socket accept), so it is stored here instead
# of passed through.
_LAST_HELPER_SESSION = [None]

# Windows session chosen by the dashboard (multi-user: "pick a user first").
# None = automatically the most suitable session. Applies to the consent
# prompt AND capture/control, so both hit the same user.
_PREFERRED_SESSION = [None]


def _set_preferred_session(sid):
    try:
        _PREFERRED_SESSION[0] = int(sid) if sid is not None and str(sid) != "" else None
    except (TypeError, ValueError):
        _PREFERRED_SESSION[0] = None


def _win_session_user(session_id: int) -> str:
    """Login name (DOMAIN\\user) of a Windows session - '' if unknown."""
    if platform.system() != "Windows":
        return ""
    try:
        import ctypes
        from ctypes import wintypes
        wts = ctypes.windll.wtsapi32

        def q(info_class):
            buf = ctypes.c_void_p()
            n = wintypes.DWORD(0)
            if not wts.WTSQuerySessionInformationW(0, wintypes.DWORD(session_id), info_class,
                                                   ctypes.byref(buf), ctypes.byref(n)):
                return ""
            try:
                return ctypes.wstring_at(buf) if buf.value else ""
            finally:
                wts.WTSFreeMemory(buf)
        user = q(5)        # WTSUserName
        if not user:
            return ""
        domain = q(7)      # WTSDomainName
        return f"{domain}\\{user}" if domain else user
    except Exception:
        return ""


def _win_logged_in_users() -> list:
    """All Windows sessions with a logged-in user - for the selection in the
    dashboard. Each {session, user, state, console, active}. Order as in
    _win_user_sessions() (most suitable first)."""
    out = []
    try:
        console = _win_console_session_id()
        active = set(_win_user_sessions_by_state(0))
        for sid in _win_user_sessions():
            user = _win_session_user(sid)
            if not user:
                continue
            out.append({"session": sid, "user": user,
                        "state": "active" if sid in active else "disconnected",
                        "console": sid == console, "active": sid in active})
    except Exception as e:
        _print(f"[screen] user list not readable: {e}")
    return out


def _win_user_sessions_by_state(want_state: int) -> list:
    """Session IDs with exactly this WTS state (0=active, 4=disconnected)."""
    if platform.system() != "Windows":
        return []
    try:
        import ctypes
        from ctypes import wintypes

        class _SI(ctypes.Structure):
            _fields_ = [("SessionId", wintypes.DWORD), ("pWinStationName", wintypes.LPWSTR),
                        ("State", ctypes.c_int)]
        wts = ctypes.windll.wtsapi32
        count = wintypes.DWORD(0)
        arr = ctypes.POINTER(_SI)()
        if not wts.WTSEnumerateSessionsW(0, 0, 1, ctypes.byref(arr), ctypes.byref(count)):
            return []
        try:
            return [int(arr[i].SessionId) for i in range(count.value)
                    if int(arr[i].SessionId) != 0 and int(arr[i].State) == want_state]
        finally:
            try:
                wts.WTSFreeMemory(arr)
            except Exception:
                pass
    except Exception:
        return []


def _win_user_sessions() -> list[int]:
    """
    All Windows sessions in which a user is logged in - sorted by suitability
    for a screen capture.

    Why not just WTSGetActiveConsoleSessionId()? Because that returns ONLY the
    physical console (monitor/keyboard at the device). With an RDP connection -
    including via the RMM's Guacamole gateway - the user has their own session,
    and the console is empty. The helper was then never started even though
    someone was logged in.

    Order:
      1. WTSActive  (logged in AND connected - there really is a desktop here)
      2. WTSDisconnected (logged in but disconnected - the desktop still exists,
         the capture delivers the last shown image)
      3. The console session first within the same tier, because it is most
         likely to have a real monitor.
    Session 0 is always left out - the services run there, no desktop.
    macOS: the user id of the person at the screen (the helper then runs as that user).
    """
    if IS_MACOS:
        u = _mac_user()
        return [u[0]] if u else []
    if platform.system() != "Windows":
        return []
    try:
        import ctypes
        from ctypes import wintypes

        class _WTS_SESSION_INFOW(ctypes.Structure):
            _fields_ = [("SessionId", wintypes.DWORD),
                        ("pWinStationName", wintypes.LPWSTR),
                        ("State", ctypes.c_int)]

        wts = ctypes.windll.wtsapi32
        count = wintypes.DWORD(0)
        arr = ctypes.POINTER(_WTS_SESSION_INFOW)()
        # 0 = WTS_CURRENT_SERVER_HANDLE
        if not wts.WTSEnumerateSessionsW(0, 0, 1, ctypes.byref(arr), ctypes.byref(count)):
            return []
        try:
            console = _win_console_session_id()
            active, disconnected = [], []
            for i in range(count.value):
                info = arr[i]
                sid, state = int(info.SessionId), int(info.State)
                if sid == 0:
                    continue                    # service session, no desktop
                if state == 0:                  # WTSActive
                    active.append(sid)
                elif state == 4:                # WTSDisconnected
                    disconnected.append(sid)
            # Move the console session to the front within its tier.
            key = lambda x: (x != console, x)   # noqa: E731
            ordered = sorted(active, key=key) + sorted(disconnected, key=key)
            # If the dashboard chose a user (multi-user), that session comes
            # to the front - provided it still exists.
            pref = _PREFERRED_SESSION[0]
            if pref is not None and pref in ordered:
                ordered = [pref] + [x for x in ordered if x != pref]
            return ordered
        finally:
            try:
                wts.WTSFreeMemory(arr)
            except Exception:
                pass
    except Exception as e:
        _print(f"[screen-helper] session list not readable: {e}")
        # Fallback: at least try the console session.
        cid = _win_console_session_id()
        return [cid] if cid > 0 else []


def _needs_session_helper() -> bool:
    """Do we need to go through a helper? Windows from session 0, macOS as a root daemon."""
    if os.environ.get("RMM_SCREEN_HELPER") == "1":
        return False          # we ARE the helper
    if IS_MACOS:
        return os.geteuid() == 0
    if platform.system() != "Windows":
        return False
    return _win_session_id() == 0


def _win_start_in_user_session(args: list, system: bool = False) -> bool:
    """
    Starts a program in the logged-in user's session.

    The approach is the usual one for services: get the token of the active
    console session (WTSQueryUserToken), duplicate it, create an environment
    block and start the process on the visible desktop "winsta0\\default".
    The prerequisite is that we run as SYSTEM - otherwise the right is missing.

    system=True: the process gets a copy of OUR (SYSTEM) token, moved into the
    user's session (TokenSessionId), but the user's environment block (so
    "~" and the Downloads folder stay the user's). Only such a process may
    send input to elevated windows ("Run as administrator", UIPI) and attach
    to the secure desktop where UAC prompts appear. If that fails, it falls
    back to the user token (normal behaviour).
    """
    if IS_MACOS:
        u = _mac_user()
        if not u:
            _print("[screen-helper] nobody is signed in at the Mac")
            return False
        try:
            subprocess.Popen(_mac_as_user(args), stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                             stderr=subprocess.DEVNULL, start_new_session=True, cwd="/")
            _LAST_HELPER_SESSION[0] = u[0]
            return True
        except Exception as e:
            _print(f"[screen-helper] start in the user session failed: {e}")
            return False
    try:
        import ctypes
        from ctypes import wintypes

        k32 = ctypes.windll.kernel32
        advapi = ctypes.windll.advapi32
        wtsapi = ctypes.windll.wtsapi32
        userenv = ctypes.windll.userenv

        # Find a session in which someone is really logged in.
        #
        # IMPORTANT: previously this was only WTSGetActiveConsoleSessionId().
        # That returns exclusively the PHYSICAL console session (monitor +
        # keyboard at the device). But whoever connects via RDP - and thus also
        # via the RMM's Guacamole gateway - sits in their OWN session; the
        # console is then empty and returns 0 or the ID of a session without a
        # user. Result: "no active user session found" even though someone is
        # logged in. Exactly this case.
        #
        # Therefore ALL sessions are now gone through and the first one is taken
        # for which a user token can be obtained.
        candidates = _win_user_sessions()
        if not candidates:
            _print("[screen-helper] no session with a logged-in user found "
                   "(nobody logged in?)")
            return False

        session = None
        token = wintypes.HANDLE()
        last_err = 0
        for cand in candidates:
            if wtsapi.WTSQueryUserToken(wintypes.DWORD(cand), ctypes.byref(token)):
                session = cand
                break
            last_err = ctypes.GetLastError()
            _print(f"[screen-helper] session {cand}: WTSQueryUserToken "
                   f"failed (error {last_err})")
        if session is None:
            _print(f"[screen-helper] no user token obtained "
                   f"(last error {last_err}) - is the agent running as SYSTEM?")
            return False
        _print(f"[screen-helper] using session {session} of {candidates}")
        _LAST_HELPER_SESSION[0] = session

        dup = wintypes.HANDLE()
        # 2 = SecurityImpersonation, 1 = TokenPrimary
        if not advapi.DuplicateTokenEx(token, 0x02000000, None, 2, 1, ctypes.byref(dup)):
            _print(f"[screen-helper] DuplicateTokenEx failed "
                   f"(error {ctypes.GetLastError()})")
            k32.CloseHandle(token)
            return False
        k32.CloseHandle(token)

        env = ctypes.c_void_p()
        userenv.CreateEnvironmentBlock(ctypes.byref(env), dup, False)

        if system:
            sys_tok = _win_system_token_for_session(session)
            if sys_tok:
                k32.CloseHandle(dup)
                dup = sys_tok
                _print(f"[screen-helper] starting the helper as SYSTEM in session {session} "
                       f"(admin windows / UAC allowed)")
            else:
                _print("[screen-helper] SYSTEM token not available - helper runs as the user "
                       "(admin windows and UAC prompts stay blocked)")

        class STARTUPINFOW(ctypes.Structure):
            _fields_ = [("cb", wintypes.DWORD), ("lpReserved", wintypes.LPWSTR),
                        ("lpDesktop", wintypes.LPWSTR), ("lpTitle", wintypes.LPWSTR),
                        ("dwX", wintypes.DWORD), ("dwY", wintypes.DWORD),
                        ("dwXSize", wintypes.DWORD), ("dwYSize", wintypes.DWORD),
                        ("dwXCountChars", wintypes.DWORD), ("dwYCountChars", wintypes.DWORD),
                        ("dwFillAttribute", wintypes.DWORD), ("dwFlags", wintypes.DWORD),
                        ("wShowWindow", wintypes.WORD), ("cbReserved2", wintypes.WORD),
                        ("lpReserved2", ctypes.POINTER(ctypes.c_byte)),
                        ("hStdInput", wintypes.HANDLE), ("hStdOutput", wintypes.HANDLE),
                        ("hStdError", wintypes.HANDLE)]

        class PROCESS_INFORMATION(ctypes.Structure):
            _fields_ = [("hProcess", wintypes.HANDLE), ("hThread", wintypes.HANDLE),
                        ("dwProcessId", wintypes.DWORD), ("dwThreadId", wintypes.DWORD)]

        si = STARTUPINFOW()
        si.cb = ctypes.sizeof(si)
        si.lpDesktop = "winsta0\\default"     # the visible desktop
        si.dwFlags = 0x00000001               # STARTF_USESHOWWINDOW
        si.wShowWindow = 0                    # SW_HIDE
        pi = PROCESS_INFORMATION()

        cmdline = " ".join(f'"{a}"' for a in args)
        script_dir = next((str(Path(a).resolve().parent) for a in args[1:] if str(a).lower().endswith(".py")), None)
        CREATE_UNICODE_ENVIRONMENT = 0x00000400
        CREATE_NO_WINDOW = 0x08000000
        ok = advapi.CreateProcessAsUserW(
            dup, None, ctypes.create_unicode_buffer(cmdline), None, None, False,
            CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW, env,
            script_dir,
            ctypes.byref(si), ctypes.byref(pi))
        if not ok:
            _print(f"[screen-helper] CreateProcessAsUser failed "
                   f"(error {ctypes.GetLastError()})")
            return False
        _print(f"[screen-helper] helper started in session {session} "
               f"(PID {pi.dwProcessId})")
        k32.CloseHandle(pi.hProcess)
        k32.CloseHandle(pi.hThread)
        return True
    except Exception as e:
        _print(f"[screen-helper] start failed: {e}")
        return False


def _win_system_token_for_session(session: int):
    """Copy of the agent's own (SYSTEM) token, moved into <session>. None on error."""
    try:
        import ctypes
        from ctypes import wintypes
        k32 = ctypes.windll.kernel32
        advapi = ctypes.windll.advapi32
        k32.GetCurrentProcess.restype = wintypes.HANDLE
        advapi.OpenProcessToken.argtypes = [wintypes.HANDLE, wintypes.DWORD, ctypes.POINTER(wintypes.HANDLE)]
        advapi.DuplicateTokenEx.argtypes = [wintypes.HANDLE, wintypes.DWORD, ctypes.c_void_p,
                                            ctypes.c_int, ctypes.c_int, ctypes.POINTER(wintypes.HANDLE)]
        advapi.SetTokenInformation.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
        own = wintypes.HANDLE()
        # TOKEN_ALL_ACCESS
        if not advapi.OpenProcessToken(k32.GetCurrentProcess(), 0xF01FF, ctypes.byref(own)):
            _print(f"[screen-helper] OpenProcessToken failed (error {ctypes.GetLastError()})")
            return None
        dup = wintypes.HANDLE()
        ok = advapi.DuplicateTokenEx(own, 0x02000000, None, 2, 1, ctypes.byref(dup))
        k32.CloseHandle(own)
        if not ok:
            _print(f"[screen-helper] DuplicateTokenEx (SYSTEM) failed (error {ctypes.GetLastError()})")
            return None
        sid = wintypes.DWORD(int(session))
        # 12 = TokenSessionId (needs SeTcbPrivilege - SYSTEM has it)
        if not advapi.SetTokenInformation(dup, 12, ctypes.byref(sid), ctypes.sizeof(sid)):
            _print(f"[screen-helper] SetTokenInformation(session) failed (error {ctypes.GetLastError()})")
            k32.CloseHandle(dup)
            return None
        return dup
    except Exception as e:
        _print(f"[screen-helper] SYSTEM token: {e}")
        return None


def _sock_send(sock, payload: bytes) -> None:
    sock.sendall(len(payload).to_bytes(4, "big") + payload)


def _sock_recv(sock) -> bytes | None:
    def _exact(n):
        buf = b""
        while len(buf) < n:
            chunk = sock.recv(n - len(buf))
            if not chunk:
                return None
            buf += chunk
        return buf
    head = _exact(4)
    if not head:
        return None
    return _exact(int.from_bytes(head, "big"))


class _ScreenHelper:
    """Connection of the agent (session 0) to its helper in the user session."""

    def __init__(self, server, conn):
        self.server = server
        self.conn = conn
        self.alive = True
        # In which Windows session does this helper run? _ensure_helper()
        # compares that with the current user session.
        self.session = None
        # The socket is used by TWO threads: the event loop sends input
        # (every mouse move!), the capture thread reads frames and sends
        # configs. Without a lock two sendall() calls overlap and destroy the
        # length prefixes -> the helper reads garbage, the control channel dies
        # silently. That is exactly how remote control failed.
        self._send_lock = threading.Lock()

    def _readable(self, timeout: float) -> bool:
        """Waits with select() for data to arrive.
        Important: do NOT use socket.settimeout(). That applies to the whole
        socket - including sendall() in the other thread, which could then
        break off in the middle of a message."""
        import select as _select
        try:
            r, _w, _e = _select.select([self.conn], [], [], max(0.0, timeout))
            return bool(r)
        except Exception:
            return False

    @classmethod
    def start(cls, loop, timeout: float = 25.0):
        # The helper must start for the signed-in USER. That can fail although the agent
        # itself runs: Python in a private profile, broken venv, foreign PYTHON* variables.
        _win_let_users_read()
        pythons = _helper_pythons() if IS_WINDOWS else [sys.executable]
        for n, exe in enumerate(pythons):
            h = cls._start_with(exe, timeout if n == 0 else 15.0)
            if h is not None:
                return h
            if not IS_WINDOWS or not _win_user_sessions():
                return None                       # nobody signed in: another Python does not help
            if n + 1 < len(pythons):
                _print(f"[screen-helper] no answer with {exe} - trying {pythons[n + 1]}")
        return None

    @classmethod
    def _start_with(cls, exe: str, timeout: float):
        import secrets
        import socket as _socket

        server = _socket.socket(_socket.AF_INET, _socket.SOCK_STREAM)
        server.setsockopt(_socket.SOL_SOCKET, _socket.SO_REUSEADDR, 1)
        server.bind(("127.0.0.1", 0))       # local only, free port
        server.listen(1)
        server.settimeout(timeout)
        port = server.getsockname()[1]
        key = secrets.token_hex(16)

        # Do NOT start agent.py again - see the comment at _HELPER_SOURCE.
        script = _write_helper_script()
        # The language is passed as the third argument - the helper runs in its
        # own process and does not read the agent's .env.
        elevated = bool(IS_WINDOWS and _screen_stream.get("elevated"))
        in_session = IS_WINDOWS or (IS_MACOS and _needs_session_helper())
        # -E -s: no PYTHONHOME/PYTHONPATH and no private packages of the user - a system-wide
        # Python with such settings loaded wrong or broken libraries.
        flags = ["-E", "-s"] if IS_WINDOWS else []
        cmd = [exe, *flags, script, str(port), key, AGENT_LANG] + (["sys"] if elevated else [])
        if in_session:
            # Service in session 0 (macOS: root daemon) -> bring the helper into the user session.
            if not _win_start_in_user_session(cmd, system=elevated):
                server.close()
                return None
        else:
            # Linux/macOS: the agent already runs in the user's graphical
            # session (DISPLAY/XAUTHORITY set). The helper inherits the
            # environment and can thus show the chat/permissions window.
            if not os.environ.get("DISPLAY") and sys.platform != "darwin":
                _print("[screen-helper] no DISPLAY - chat/permissions window not possible")
                server.close()
                return None
            try:
                subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                 start_new_session=True)
            except Exception as e:
                _print(f"[screen-helper] helper start (Linux) failed: {e}")
                server.close()
                return None

        try:
            conn, _addr = server.accept()
        except Exception as e:
            _print(f"[screen-helper] helper did not report in: {e}")
            if _HELPER_LOG[0]:
                ship_file_tail("screen-helper", _HELPER_LOG[0], reason="helper did not report in")
            server.close()
            return None
        conn.settimeout(20.0)
        try:
            hello = _sock_recv(conn)
            _hello = json.loads(hello.decode()) if hello else {}
            if _hello.get("log"):
                # the helper's own log (user TEMP): errors are shipped to the backend
                _HELPER_LOG[0] = str(_hello["log"])
                watch_log_file("screen-helper", _HELPER_LOG[0])
            if not hello or _hello.get("key") != key:
                _print("[screen-helper] wrong key - connection discarded")
                conn.close()
                server.close()
                return None
        except Exception as e:
            _print(f"[screen-helper] handshake failed: {e}")
            conn.close()
            server.close()
            return None
        _print("[screen-helper] helper connected.")
        # Blocking from here on: waits are handled by select() per read
        # direction, so a timeout never tears apart a running sendall().
        try:
            conn.settimeout(None)
        except Exception:
            pass
        obj = cls(server, conn)
        # Remember the session: _ensure_helper() later compares it with the
        # current user session and restarts the helper if the user has moved
        # elsewhere in the meantime (console <-> RDP).
        obj.session = _LAST_HELPER_SESSION[0]
        obj.elevated = bool(IS_WINDOWS and _screen_stream.get("elevated"))
        return obj

    def send(self, obj) -> bool:
        try:
            with self._send_lock:
                _sock_send(self.conn, b"C" + json.dumps(obj).encode())
            return True
        except Exception:
            self.alive = False
            return False

    def recv(self, timeout: float | None = None):
        """
        Next message from the helper.
        Returns: ("frame", meta, jpeg) | ("reply", obj, None) | None
        """
        try:
            if timeout is not None and not self._readable(timeout):
                return None
            msg = _sock_recv(self.conn)
        except Exception:
            return None
        if not msg:
            # Reading worked but nothing came: the other side closed the
            # connection. Previously treated like a "timeout" -> ping() worked
            # on the half-open socket and the loop spun on endlessly without
            # frames.
            return ("eof", None, None) if msg is None else None
        if msg[:1] == b"S":
            try:
                return "status", json.loads(msg[1:].decode()), None
            except Exception:
                return "unknown", None, None
        if msg[:1] == b"F":
            sep = msg.index(b"\0", 1)
            return "frame", json.loads(msg[1:sep].decode()), msg[sep + 1:]
        if msg[:1] == b"R":
            return "reply", json.loads(msg[1:].decode()), None
        if msg[:1] == b"A":
            return "audio", None, msg[1:]          # sound: mu-law, mono, 16 kHz
        if msg[:1] == b"K":
            return "keepalive", None, None         # keep-alive from the helper
        return "unknown", None, None               # do not treat as "connection lost"

    def ping(self) -> bool:
        """Active connection test: a ping to the helper. True = line ok.
        The helper ignores unknown control commands; it is enough that the
        send does not fail (otherwise the socket is really dead)."""
        try:
            self.send({"cmd": "ping"})
            return True
        except Exception:
            return False

    def drain(self, seconds: float = 1.5) -> None:
        """
        Discard leftover messages from the PREVIOUS session.
        After a stop, frames are often still in the socket buffer. If those
        were not cleared, the next consent prompt spent its wait time reading
        old frames - the dashboard then showed 'denied' even though nobody had
        clicked anything.
        """
        end = time.time() + seconds
        while time.time() < end:
            if not self._readable(0.2):
                return          # nothing left - done
            try:
                if _sock_recv(self.conn) is None:
                    self.alive = False
                    return
            except Exception:
                self.alive = False
                return

    def ask_consent(self, who: str, timeout_s: int):
        """Have the consent dialog shown IN the user session.
        From session 0 a window is invisible to the user - which is exactly why
        'waiting for confirmation' used to appear without anything showing on
        the screen.

        Returns: True = allowed, False = denied/timed out,
        None = connection to the helper broken. Only on None may the caller
        restart the helper and try again - a real denial is NOT repeated.
        """
        # Stop the stream safely and clear leftovers, so the dialog's answer
        # does not get stuck behind old frames.
        self.send({"cmd": "config", "stream": False})
        self.drain()
        if not self.alive:
            return None
        if not self.send({"cmd": "consent", "who": who, "timeout": int(timeout_s)}):
            return None
        deadline = time.time() + timeout_s + 15
        while time.time() < deadline:
            got = self.recv(timeout=max(1.0, deadline - time.time()))
            if got is None:
                self.alive = False
                return None      # line dead -> NO silent denial
            kind, obj, _ = got
            if kind == "eof":
                self.alive = False
                return None      # helper gone -> caller may restart
            if kind == "reply" and "consent" in obj:
                return bool(obj["consent"])
        return False

    def close(self):
        self.alive = False
        for s in (self.conn, self.server):
            try:
                s.close()
            except Exception:
                pass


def _screen_helper_loop(loop, helper) -> bool:
    """Receives the frames from the helper and sends them to the dashboard.
    Returns True = the helper broke away DURING the session (the caller
    restarts it), False = ended normally or an error was reported.

    The frames go through _FLOW (flow control): if the line is full, the helper
    is NOT blocked (chat/permission replies go over the same socket), only the
    newest frame is remembered. The helper's quality/width follow the flow
    control's quality level."""
    def _cfg_tuple():
        return (_FLOW.quality(int(_screen_stream.get("quality", 60))),
                int(_screen_stream.get("fps", 60)),
                int(_screen_stream.get("monitor", 1) or 1),
                _FLOW.max_width(int(_screen_stream.get("width", 0) or 0)),
                int(_screen_stream.get("fps_idle", 5)))

    def _hcfg(cfg):
        q, fps, mon, w, idle = cfg
        return {"cmd": "config", "stream": True, "quality": q, "fps": fps,
                "monitor": mon, "width": w, "fps_idle": idle}

    _FLOW.reset()
    last_cfg = _cfg_tuple()
    helper.send(_hcfg(last_cfg))
    helper.send({"cmd": "refresh"})
    while _screen_stream["active"] and helper.alive:
        cfg = _cfg_tuple()
        if cfg != last_cfg:
            helper.send(_hcfg(cfg))
            last_cfg = cfg
        if _screen_stream.get("force"):
            _screen_stream["force"] = False
            helper.send({"cmd": "refresh"})
        got = helper.recv(timeout=15.0)
        if got is None:
            # 15 s COMPLETELY silent (the helper otherwise sends a keep-alive
            # every ~4 s): actively test the connection instead of giving up.
            if helper.ping():
                continue
            helper.alive = False
            break
        kind, meta, jpeg = got
        if kind == "eof":
            helper.alive = False
            break
        if kind == "keepalive":
            continue
        if kind == "status":
            st = (meta or {}).get("state") or ""
            _screen_status(loop, st, (meta or {}).get("code") or "", (meta or {}).get("detail") or "")
            continue
        if kind == "reply" and isinstance(meta, dict) and meta.get("session"):
            _handle_session_reply(loop, meta)
            continue
        if kind == "audio":
            _session_emit(loop, "screen-audio", {"data": base64.b64encode(jpeg).decode(),
                                                 "rate": 16000, "codec": "mulaw8"})
            continue
        if kind != "frame":
            continue
        if meta.get("error"):
            _notify_screen_error(loop, f"Helper reports: {meta['error']}",
                                 code="agent_err_helper", params={"err": meta["error"]})
            _screen_stream["active"] = False
            return False
        _screen_stream["mon_left"] = meta.get("left", 0)
        _screen_stream["mon_top"] = meta.get("top", 0)
        if not sio.connected:
            _FLOW.reset()                # ACKs of the old connection never arrive
            continue                     # backend gone right now - drop the frame
        _FLOW.offer({
            "id": DEVICE_ID, "image": base64.b64encode(jpeg).decode(),
            "width": meta.get("width"), "height": meta.get("height"),
            "monitor_index": meta.get("index", 0),
            "monitor_count": meta.get("count", 1),
        }, priority=bool(meta.get("prio")))
    died = bool(_screen_stream["active"] and not helper.alive)
    if not died:
        _screen_stream["active"] = False
    _print("[screen-helper] transfer finished." + (" (helper lost)" if died else ""))
    return died


def _ensure_helper(loop):
    """
    Get (or set up) the connection to the helper in the user session.
    Needed both for the consent prompt and for the capture - therefore bundled
    in one place.
    """
    helper = _screen_stream.get("helper")
    if helper is not None and helper.alive:
        # Does the running helper still sit in the RIGHT session?
        # If the user switches between console and RDP (or logs in again), they
        # get a DIFFERENT session ID. The old helper then keeps running but
        # captures a desktop nobody sees anymore - and its consent dialog
        # appears on an invisible screen. So compare here and replace it if
        # necessary.
        if not (IS_WINDOWS or IS_MACOS):
            return helper                      # Linux: one helper, no session IDs
        want = _win_user_sessions()
        have = getattr(helper, "session", None)
        mode_ok = bool(getattr(helper, "elevated", False)) == bool(_screen_stream.get("elevated"))
        if mode_ok and (not want or have is None or have == want[0]):
            return helper
        if not mode_ok:
            _print("[screen-helper] elevated mode changed - restarting the helper.")
        else:
            _print(f"[screen-helper] user is now in session {want[0]}, "
                   f"the helper runs in {have} - restarting it.")
        try:
            helper.close()
        except Exception:
            pass
        _screen_stream["helper"] = None
    helper = _ScreenHelper.start(loop)
    _screen_stream["helper"] = helper
    return helper


def _screen_capture_loop(loop):
    """Runs in its own thread and continuously sends screen frames."""
    is_linux = platform.system() == "Linux"

    # Windows special case: the agent runs as a scheduled task under SYSTEM
    # and thus in session 0. From there the logged-in user's desktop is
    # fundamentally unreachable ("session 0 isolation"). Therefore we start a
    # helper IN the user session and have the frames sent from there. See
    # _ScreenHelper for details.
    if _needs_session_helper():
        helper = _ensure_helper(loop)
        if helper is None:
            _notify_screen_error(
                loop,
                "The agent runs as a service in session 0 and cannot capture the "
                "desktop from there. The helper for the user session did not "
                "report in. Check whether anyone is signed in on the device. The "
                "helper log is in the signed-in user's TEMP folder as "
                "rmm-screen-helper.log (type %TEMP% in Explorer). "
                f"[Sessions with a signed-in user: {_win_user_sessions() or 'none'}; Python: {sys.executable}]",
                code="agent_err_no_helper",
                # Send along the sessions found: without this it was not
                # possible to tell whether NOBODY is logged in or whether the
                # helper start failed in a session that was found - two totally
                # different causes with the same text.
                params={"sessions": ", ".join(str(x) for x in _win_user_sessions()) or "-"})
            _screen_stream["active"] = False
            return
        # If the helper breaks away mid-session (crash, logoff, screen lock
        # with session switch), it is restarted up to three times and the
        # session continues - without new consent, since it was already granted
        # for THIS session. Previously the image just froze in that case,
        # without any message.
        restarts = 0
        while True:
            try:
                died = _screen_helper_loop(loop, helper)
            finally:
                # Keep the connection open: the next session needs it again
                # immediately for the consent prompt. Only stop the transfer.
                if helper.alive:
                    helper.send({"cmd": "config", "stream": False})
            if not died or not _screen_stream["active"]:
                return
            restarts += 1
            # The helper process is gone: ship its log (incl. faulthandler
            # stack of a hard crash) to the backend right away.
            if _HELPER_LOG[0]:
                ship_file_tail("screen-helper", _HELPER_LOG[0],
                               reason=f"screen helper lost during the session (restart {restarts}/3)")
            if restarts > 3:
                _notify_screen_error(loop, "The screen helper in the user session stopped repeatedly.",
                                     code="agent_err_helper_lost", params={})
                _screen_stream["active"] = False
                return
            _print(f"[screen-helper] helper broke away - restart {restarts}/3")
            try:
                helper.close()
            except Exception:
                pass
            _screen_stream["helper"] = None
            time.sleep(1.0)
            helper = _ensure_helper(loop)
            if helper is None:
                _notify_screen_error(loop, "The screen helper in the user session could not be restarted.",
                                     code="agent_err_helper_lost", params={})
                _screen_stream["active"] = False
                return
            if _session.get("active") and _session.get("window"):
                _open_session_window(_session.get("by") or "")

    try:
        sct = mss.mss()
    except Exception as e:
        # No display capturable. On Linux/headless switch directly to shell,
        # otherwise a normal error message (Windows -> RDP offer in the dashboard).
        if is_linux:
            _notify_screen_mode(loop, "shell", f"Screen not capturable: {e}",
                                code="agent_mode_no_screen", params={"err": str(e)})
        else:
            _notify_screen_error(loop, f"Screen capture not possible: {e}",
                                 code="agent_err_capture", params={"err": str(e)})
        _screen_stream["active"] = False
        return

    # Available individual screens: sct.monitors[0] is the whole area,
    # from index 1 the individual monitors. Count = len - 1.
    mon_count = max(1, len(sct.monitors) - 1)
    cur_idx = -1
    monitor = None
    screen_w = screen_h = 0

    def _select_monitor(idx):
        nonlocal monitor, screen_w, screen_h, cur_idx
        # Index 0 = whole area of ALL monitors (mss.monitors[0]),
        # 1..mon_count = individual screens.
        idx = max(0, min(int(idx), mon_count))
        monitor = sct.monitors[idx]
        screen_w, screen_h = monitor["width"], monitor["height"]
        _screen_stream["mon_left"] = monitor.get("left", 0)
        _screen_stream["mon_top"] = monitor.get("top", 0)
        cur_idx = idx
        return idx

    _select_monitor(_screen_stream.get("monitor", 1))
    consecutive_errors = 0
    helper_retry_done = False   # fall back to the user session only once
    frames_ok = 0               # >0 = the session already ran -> errors are temporary
    paused = False
    last_crc = None
    last_sent = 0.0
    next_due = 0.0
    _FLOW.reset()
    import zlib as _zlib

    while _screen_stream["active"]:
        try:
            # Backend not reachable right now: capture nothing, just wait.
            # The session stays and continues after the reconnect.
            if not sio.connected:
                # Discard open send slots: the ACKs of the old connection
                # never arrive - without a reset the "line" would stay marked
                # full after the reconnect (frozen image).
                _FLOW.reset()
                time.sleep(0.5)
                continue
            # Pacing: full rate (fps) while the screen changes or right after
            # an input, otherwise only fps_idle (default 5) - a still screen
            # costs almost nothing. The loop waits on an event, so a click or
            # key press wakes it at once instead of after the rest of a pause.
            now = time.time()
            prio = bool(_screen_stream.get("prio"))
            if prio:
                # Give the remote UI a few ms to react to the click/key.
                lag = _screen_stream.get("input_at", 0) + 0.03 - now
                if lag > 0:
                    time.sleep(min(lag, 0.03))
            elif now < next_due:
                _screen_stream["wake"].wait(next_due - now)
                _screen_stream["wake"].clear()
                continue
            # Line full? Do not keep encoding pointlessly - except for a
            # priority frame, which may use the extra slots.
            if not prio and _FLOW.congested():
                _screen_stream["wake"].wait(0.02)
                _screen_stream["wake"].clear()
                continue

            # Live switch: did the dashboard choose a different monitor?
            want = max(0, min(int(_screen_stream.get("monitor", 1)), mon_count))
            if want != cur_idx:
                _select_monitor(want)
                last_crc = None

            if sct is None:
                sct = mss.mss()
                mon_count = max(1, len(sct.monitors) - 1)
                _select_monitor(min(cur_idx if cur_idx >= 0 else 1, mon_count))
            t0 = time.time()
            raw = sct.grab(monitor)
            consecutive_errors = 0  # success -> reset the error counter
            if paused:
                paused = False
                _screen_status(loop, "live")

            fps_max = max(1, min(int(_screen_stream.get("fps", 60) or 60), 60))
            fps_idle = max(1, min(int(_screen_stream.get("fps_idle", 5) or 5), fps_max))
            _screen_stream["prio"] = False
            crc = _zlib.crc32(raw.bgra)
            now = time.time()
            changed = crc != last_crc
            if changed:
                _screen_stream["boost_until"] = max(_screen_stream.get("boost_until", 0), now + 1.0)
            boosted = now < _screen_stream.get("boost_until", 0)
            rate = fps_max if boosted else fps_idle
            # Deadline pacing (no drift, no bursts): the next capture is due
            # one period after THIS one started, not after the work is done.
            next_due = max(t0 + 1.0 / rate, now)
            force = bool(_screen_stream.get("force"))
            # Do not resend an unchanged frame (saves almost all bandwidth on
            # quiet screens). One every 3 s anyway, so the dashboard sees that
            # the session is alive - and always the priority frame after an input.
            if not changed and not force and not prio and now - last_sent < 3.0:
                continue
            _screen_stream["force"] = False

            img = Image.frombytes("RGB", raw.size, raw.bgra, "raw", "BGRX")
            _q_conf = max(10, min(int(_screen_stream.get("quality", 55)), 95))
            # Target width: a fixed choice (bytera://.../resolution=WxH) takes
            # precedence, otherwise automatic by quality (1920/1280). Flow
            # control additionally lowers quality/width on a slow line.
            _fixed_w = int(_screen_stream.get("width", 0) or 0)
            max_width = _fixed_w if _fixed_w > 0 else (1920 if _q_conf >= 70 else 1280)
            max_width = _FLOW.max_width(max_width)
            if img.width > max_width:
                ratio = max_width / img.width
                # BILINEAR + reducing_gap: several times faster than the
                # default filter at practically the same sharpness - the
                # encode time is what limits the frame rate.
                img = img.resize((max_width, int(img.height * ratio)),
                                 Image.BILINEAR, reducing_gap=2.0)

            buffer = io.BytesIO()
            img.save(buffer, format="JPEG", quality=_FLOW.quality(_q_conf))
            b64 = base64.b64encode(buffer.getvalue()).decode("ascii")

            _FLOW.offer({
                "id": DEVICE_ID,
                "image": b64,
                "width": screen_w,
                "height": screen_h,
                "monitor_index": cur_idx,      # currently streamed monitor
                "monitor_count": mon_count,    # number of available monitors
            }, priority=prio)
            last_crc = crc
            last_sent = now
            frames_ok += 1
        except Exception as e:
            consecutive_errors += 1
            msg = str(e)
            # If the session already ran (there were frames), a capture error
            # is almost always temporary: lock screen (Win+L), UAC prompt,
            # resolution/monitor change, user switch. Previously the session
            # ended after 5 errors - now it pauses and keeps trying until
            # someone ends the session.
            if frames_ok > 0:
                if not paused:
                    paused = True
                    _print(f"[agent] capture paused ({msg}) - keeping trying")
                    _screen_status(loop, "paused", "agent_screen_paused", msg)
                try:
                    sct.close()
                except Exception:
                    pass
                sct = None
                time.sleep(min(2.0, 0.3 * consecutive_errors))
                continue
            # Linux/headless: no point in trying further -> offer a shell.
            if is_linux:
                _notify_screen_mode(loop, "shell", f"Screen capture aborted: {msg}",
                                    code="agent_mode_aborted", params={"err": msg})
                _screen_stream["active"] = False
                break
            # Windows: typical case headless/no desktop -> RDP offer.
            if "denied" in msg.lower() or "bitblt" in msg.lower():
                # SECOND ATTEMPT via the user session (disconnected RDP
                # session, task start "independent of sign-in" etc.).
                # Try only ONCE, otherwise an endless loop.
                if IS_WINDOWS and not helper_retry_done and os.environ.get("RMM_SCREEN_HELPER") != "1":
                    helper_retry_done = True
                    _print(f"[agent] direct capture fails ({msg}) - "
                           f"trying the helper in the active user session.")
                    helper = _ensure_helper(loop)
                    if helper is not None:
                        try:
                            _screen_helper_loop(loop, helper)
                        finally:
                            helper.send({"cmd": "config", "stream": False})
                        break
                    _print("[agent] helper unreachable - giving up.")
                tech = (f"{msg} | session {_win_session_id()} | "
                        f"active console session {_win_console_session_id()} | "
                        f"helper path {'yes' if _needs_session_helper() else 'no'}")
                _notify_screen_error(
                    loop,
                    "The screen cannot be captured. Common cause: the PC is a "
                    "headless VM/server WITHOUT an active graphical session (no "
                    "monitor, nobody signed in, or reachable only via RDP). Without "
                    "a real screen session there is nothing to transmit. Fix: stay "
                    "signed in on the device, provide a (virtual) monitor, or "
                    f"install a virtual display driver. [Technical: {tech}]",
                    code="agent_err_no_display", params={"tech": tech}
                )
                _screen_stream["active"] = False
                break
            # Other errors at startup: tolerate a few times, then give up
            if consecutive_errors >= 5:
                _notify_screen_error(loop, f"Screen capture aborted: {msg}",
                                     code="agent_err_aborted", params={"err": msg})
                _screen_stream["active"] = False
                break
            time.sleep(1)

    try:
        if sct is not None:
            sct.close()
    except Exception:
        pass


def _notify_screen_error(loop, message, code=None, params=None):
    """
    Sends an error message to the dashboard (once).

    WHY code/params in addition to the text?
    The agent does not know the dashboard user's language - several people with
    different language settings can view the same device. So instead of a ready
    sentence, the agent sends a translation KEY (`code`) and the substitution
    values (`params`); translation happens in the browser.

    `message` is kept as a fallback and is deliberately ENGLISH:
      - An older dashboard that does not know `code` still shows text.
      - The agent console and the log stay readable.
    The backend forwards the payload unchanged, so it needs NO adjustment for
    the new fields.
    """
    _print(f"[agent] Screen error: {message}")
    payload = {"id": DEVICE_ID, "error": message}
    if code:
        payload["code"] = code
        payload["params"] = params or {}
    try:
        asyncio.run_coroutine_threadsafe(
            sio.emit("screen-error", payload, namespace="/agent"),
            loop,
        )
    except Exception:
        pass


def _notify_screen_mode(loop, mode, reason="", code=None, params=None):
    """
    Tells the dashboard HOW remote access is possible. Most important case:
    mode='shell' -> the dashboard opens a shell directly (headless/shell-only).

    `reason` is the English fallback, `code`/`params` are translated in the
    dashboard (see _notify_screen_error).
    """
    _print(f"[agent] Screen mode: {mode} ({reason})")
    payload = {"id": DEVICE_ID, "mode": mode, "reason": reason}
    if code:
        payload["code"] = code
        payload["params"] = params or {}
    try:
        asyncio.run_coroutine_threadsafe(
            sio.emit("screen-mode", payload, namespace="/agent"),
            loop,
        )
    except Exception:
        pass


# ====================================================================
# Virtual display (module "vdisplay")
# --------------------------------------------------------------------
# Gives a device without a monitor a screen the remote screen can capture.
#
# Windows: the open-source, signed "Virtual Display Driver" (VirtualDrivers/
#   Virtual-Display-Driver, IddCx, hardware ID Root\MttVDD). The RMM server
#   holds the package (x64/ and ARM64/ folder); installing means
#     1. driver package into the driver store      (pnputil /add-driver)
#     2. root device node with our hardware ID     (SetupAPI, like "devcon install")
#     3. bind the driver to that device            (UpdateDriverForPlugAndPlayDevices,
#                                                   fallback pnputil /add-driver /install)
#   Without step 2+3 Windows only "knows" the driver - no display appears;
#   a node without step 3 is the dreaded "code 28" (no driver installed).
#   Status is determined ONLY by the exact hardware ID / INF name - never by
#   guessing names (that once reported other drivers as "installed").
#   If anything fails, the result carries a diagnosis: device state + problem
#   code, signature state, OS build and the matching part of setupapi.dev.log.
#
# Linux: the Xorg "dummy" video driver with a 1920x1080 configuration (X11).
#
# Requests from the backend (request/response, answer "fs-op-result"):
#   vd2-status   -> state
#   vd2-install  {url, sha256, force}
#   vd2-remove
# ====================================================================
_VD2_DIR = (Path(os.environ.get("ProgramData") or r"C:\ProgramData") / "ByteraRMM" / "vdisplay"
            if platform.system() == "Windows" else Path("/var/lib/bytera-rmm/vdisplay"))
_VD2_HWIDS = ("Root\\MttVDD", "MttVDD")
_VD2_INF_NAMES = ("mttvdd.inf",)
_XORG_DUMMY_CONF = Path("/etc/X11/xorg.conf.d/10-bytera-headless.conf")

_VD2_PROBLEMS = {
    1: "the device is not configured correctly (code 1)",
    10: "the device cannot start (code 10)",
    18: "the driver must be reinstalled (code 18)",
    22: "the device is disabled (code 22)",
    28: "no driver is bound to the device (code 28)",
    31: "Windows cannot load the driver (code 31)",
    37: "the driver returned an error while loading (code 37)",
    39: "Windows cannot load the driver - damaged or missing (code 39)",
    43: "the driver reported a problem (code 43)",
    52: "Windows blocks the driver because of its signature (code 52)",
}


def IS_LINUX_LIKE() -> bool:
    return platform.system() == "Linux"


def _vd2_ps(script: str, timeout: int = 90) -> str:
    try:
        r = _run(["powershell", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
                  "-Command", script], timeout=timeout)
        return r.stdout or ""
    except Exception as e:      # noqa: BLE001
        _print(f"[vdisplay] powershell: {e}")
        return ""


def _vd2_admin() -> bool:
    try:
        import ctypes
        return bool(ctypes.windll.shell32.IsUserAnAdmin())
    except Exception:
        return False


def _vd2_build() -> str:
    try:
        v = sys.getwindowsversion()
        return f"{v.major}.{v.minor}.{v.build}"
    except Exception:
        return platform.version()


def _vd2_pnputil(args: list, ok=(0, 3010, 259)) -> tuple:
    try:
        r = _run(["pnputil", *args], timeout=300)
    except Exception as e:      # noqa: BLE001
        return False, -1, str(e)
    txt = ((r.stdout or "") + (r.stderr or "")).strip()
    return r.returncode in ok, r.returncode, txt


def _vd2_devices() -> list:
    """All device nodes (present AND left-over) with our hardware ID.
    -> [{"id", "present", "status", "code"}]"""
    ids = ",".join("'" + i + "'" for i in _VD2_HWIDS)
    ps = ("$ids=@(" + ids + "); "
          "$cim=@{}; Get-CimInstance Win32_PnPEntity -ErrorAction SilentlyContinue | ForEach-Object { "
          "$cim[$_.PNPDeviceID]=$_ }; "
          "Get-PnpDevice -ErrorAction SilentlyContinue | Where-Object { "
          "$h=$_.HardwareID; $h -and ($h | Where-Object { $ids -contains $_ }) } | ForEach-Object { "
          "$c=$cim[$_.InstanceId]; $code= if ($c) { $c.ConfigManagerErrorCode } else { 0 }; "
          "$_.InstanceId + '|' + [int][bool]$_.Present + '|' + $_.Status + '|' + $code }")
    out, seen = [], set()
    for line in _vd2_ps(ps).splitlines():
        p = line.strip().split("|")
        if len(p) < 4 or not p[0] or p[0] in seen:
            continue
        seen.add(p[0])
        try:
            code = int(p[3] or 0)
        except ValueError:
            code = 0
        out.append({"id": p[0], "present": p[1] == "1", "status": p[2], "code": code})
    return out


def _vd2_packages() -> list:
    """Our driver packages in the driver store -> [(published, original)].
    pnputil prints field names in the system language, so the values are
    used: oemNN.inf = published name, the other *.inf = original name."""
    import re as _re
    ok, _rc, text = _vd2_pnputil(["/enum-drivers"], ok=(0,))
    found = []
    for block in _re.split(r"\r?\n\s*\r?\n", text or ""):
        vals = [ln.split(":", 1)[1].strip() for ln in block.splitlines() if ":" in ln]
        pub = next((v for v in vals if _re.fullmatch(r"(?i)oem\d+\.inf", v)), None)
        orig = next((v for v in vals if v.lower().endswith(".inf") and v != pub), None)
        if pub and orig and orig.lower() in _VD2_INF_NAMES:
            found.append((pub, orig))
    return found


def _vd2_monitors() -> int:
    try:
        import ctypes
        return int(ctypes.windll.user32.GetSystemMetrics(80))      # SM_CMONITORS
    except Exception:
        return -1


def _vd2_status_windows() -> dict:
    devs = _vd2_devices()
    present = [d for d in devs if d["present"]]
    working = [d for d in present if (d["status"] or "").upper() == "OK" and not d["code"]]
    pkgs = _vd2_packages()
    st = {"supported": True, "platform": "windows", "admin": _vd2_admin(), "os": _vd2_build(),
          "session": _win_session_id(), "monitors": _vd2_monitors(),
          "packages": [p for p, _o in pkgs], "devices": devs,
          "state": "missing", "detail": ""}
    if working:
        st["state"] = "active"
        st["detail"] = "Virtual display installed and working."
    elif present:
        st["state"] = "broken"
        c = present[0]["code"]
        st["detail"] = "Display device present, but " + _VD2_PROBLEMS.get(c, f"status {present[0]['status']} (code {c})") + "."
    elif pkgs:
        st["state"] = "staged"
        st["detail"] = "Driver is in the driver store, but there is no display device."
    else:
        st["detail"] = "Not installed."
    if not st["admin"]:
        st["warning"] = ("The agent runs WITHOUT administrator rights - it cannot install or remove "
                         "drivers. Run elevate.ps1 once on the device so the agent runs as a service.")
    return st


def _vd2_status_linux() -> dict:
    import shutil as _sh
    pkg = any(Path(p).exists() for p in ("/usr/lib/xorg/modules/drivers/dummy_drv.so",
                                         "/usr/lib64/xorg/modules/drivers/dummy_drv.so"))
    xorg = bool(_sh.which("Xorg") or Path("/usr/lib/xorg/Xorg").exists())
    conf = _XORG_DUMMY_CONF.exists()
    st = {"supported": True, "platform": "linux", "admin": os.geteuid() == 0, "os": platform.release(),
          "package": pkg, "xorg": xorg, "config": conf, "state": "missing", "detail": "Not installed."}
    if conf and pkg:
        st["state"] = "active"
        st["detail"] = "Dummy display configured (active after the next X11 start)."
    elif conf:
        st["state"] = "broken"
        st["detail"] = "Configuration present, but the dummy driver package is missing."
    if not xorg:
        st["warning"] = "No X.Org server installed (Wayland only or no desktop) - the dummy display needs X11."
    return st


def _vd2_status() -> dict:
    if IS_WINDOWS:
        return _vd2_status_windows()
    if IS_LINUX_LIKE():
        return _vd2_status_linux()
    return {"supported": False, "state": "unsupported", "detail": "Only Windows and Linux (X11)."}


# --- Windows: helpers for the installation -----------------------------------
def _vd2_pick_inf(xdir: Path):
    """INF for THIS processor: x64/ or ARM64/ folder of the package."""
    arm = "arm" in (platform.machine() or "").lower()
    infs = [p for p in xdir.rglob("*.inf") if p.name.lower() in _VD2_INF_NAMES] or list(xdir.rglob("*.inf"))
    infs = [p for p in infs if "audio" not in str(p).lower()]
    infs.sort(key=lambda p: 0 if (("arm" in str(p).lower()) == arm) else 1)
    return infs[0] if infs else None


def _vd2_trust(xdir: Path) -> str:
    """Signer of the driver catalog -> "Trusted Publishers" of the machine.
    Without it Windows wants to ask "install this device software?" - nobody
    can answer that as SYSTEM, the driver is then NOT bound (code 28).
    Only a VALID signature (trusted chain) is taken over. -> state text."""
    ps = ("Get-ChildItem -LiteralPath '" + str(xdir).replace("'", "''") + "' -Recurse -Filter *.cat | "
          "ForEach-Object { $s=Get-AuthenticodeSignature -LiteralPath $_.FullName; "
          "if ($s.Status -eq 'Valid' -and $s.SignerCertificate) { "
          "$st=New-Object System.Security.Cryptography.X509Certificates.X509Store('TrustedPublisher','LocalMachine'); "
          "$st.Open('ReadWrite'); $st.Add($s.SignerCertificate); $st.Close(); "
          "'Valid: ' + $s.SignerCertificate.Subject } else { [string]$s.Status + ': ' + $s.StatusMessage } }")
    return _vd2_ps(ps, timeout=60).strip()[:400]


def _vd2_create_node(inf: Path, hwid: str) -> None:
    """Root device node with our hardware ID (devcon install, part 1)."""
    import ctypes
    from ctypes import wintypes
    setupapi = ctypes.WinDLL("setupapi", use_last_error=True)

    class GUID(ctypes.Structure):
        _fields_ = [("Data1", wintypes.DWORD), ("Data2", wintypes.WORD), ("Data3", wintypes.WORD),
                    ("Data4", ctypes.c_ubyte * 8)]

    class SP_DEVINFO_DATA(ctypes.Structure):
        _fields_ = [("cbSize", wintypes.DWORD), ("ClassGuid", GUID), ("DevInst", wintypes.DWORD),
                    ("Reserved", ctypes.c_void_p)]

    HDI = ctypes.c_void_p
    setupapi.SetupDiGetINFClassW.argtypes = [wintypes.LPCWSTR, ctypes.POINTER(GUID), wintypes.LPWSTR,
                                             wintypes.DWORD, ctypes.POINTER(wintypes.DWORD)]
    setupapi.SetupDiCreateDeviceInfoList.argtypes = [ctypes.POINTER(GUID), wintypes.HWND]
    setupapi.SetupDiCreateDeviceInfoList.restype = HDI
    setupapi.SetupDiCreateDeviceInfoW.argtypes = [HDI, wintypes.LPCWSTR, ctypes.POINTER(GUID), wintypes.LPCWSTR,
                                                 wintypes.HWND, wintypes.DWORD, ctypes.POINTER(SP_DEVINFO_DATA)]
    setupapi.SetupDiSetDeviceRegistryPropertyW.argtypes = [HDI, ctypes.POINTER(SP_DEVINFO_DATA), wintypes.DWORD,
                                                          ctypes.c_void_p, wintypes.DWORD]
    setupapi.SetupDiCallClassInstaller.argtypes = [wintypes.DWORD, HDI, ctypes.POINTER(SP_DEVINFO_DATA)]
    setupapi.SetupDiDestroyDeviceInfoList.argtypes = [HDI]
    guid = GUID()
    cls = ctypes.create_unicode_buffer(256)
    if not setupapi.SetupDiGetINFClassW(str(inf), ctypes.byref(guid), cls, 256, None):
        raise OSError(f"SetupDiGetINFClass failed (error {ctypes.get_last_error()})")
    hdi = setupapi.SetupDiCreateDeviceInfoList(ctypes.byref(guid), None)
    if not hdi or hdi == ctypes.c_void_p(-1).value:
        raise OSError(f"SetupDiCreateDeviceInfoList failed (error {ctypes.get_last_error()})")
    try:
        dev = SP_DEVINFO_DATA()
        dev.cbSize = ctypes.sizeof(SP_DEVINFO_DATA)
        # DICD_GENERATE_ID (1): instance ROOT\DISPLAY\000n
        if not setupapi.SetupDiCreateDeviceInfoW(hdi, cls.value, ctypes.byref(guid), None, None, 1,
                                                 ctypes.byref(dev)):
            raise OSError(f"SetupDiCreateDeviceInfo failed (error {ctypes.get_last_error()})")
        multi = hwid + "\0\0"                                    # REG_MULTI_SZ
        buf = ctypes.create_unicode_buffer(multi, len(multi))
        if not setupapi.SetupDiSetDeviceRegistryPropertyW(hdi, ctypes.byref(dev), 1, buf, len(multi) * 2):
            raise OSError(f"setting the hardware ID failed (error {ctypes.get_last_error()})")
        if not setupapi.SetupDiCallClassInstaller(0x19, hdi, ctypes.byref(dev)):     # DIF_REGISTERDEVICE
            raise OSError(f"registering the device failed (error {ctypes.get_last_error()})")
    finally:
        setupapi.SetupDiDestroyDeviceInfoList(hdi)


def _vd2_bind(inf: Path, hwid: str) -> str:
    """Bind the driver to the device node (devcon install, part 2). -> '' or error text."""
    import ctypes
    from ctypes import wintypes
    newdev = ctypes.WinDLL("newdev", use_last_error=True)
    newdev.UpdateDriverForPlugAndPlayDevicesW.argtypes = [wintypes.HWND, wintypes.LPCWSTR, wintypes.LPCWSTR,
                                                         wintypes.DWORD, ctypes.POINTER(wintypes.BOOL)]
    reboot = wintypes.BOOL(False)
    if newdev.UpdateDriverForPlugAndPlayDevicesW(None, hwid, str(inf), 1, ctypes.byref(reboot)):   # INSTALLFLAG_FORCE
        return ""
    err = ctypes.get_last_error()
    names = {0xE0000203: "no matching device (ERROR_NO_SUCH_DEVINST)",
             0xE0000247: "the publisher is not trusted (ERROR_AUTHENTICODE_PUBLISHER_NOT_TRUSTED)",
             0xE0000244: "unknown publisher (ERROR_AUTHENTICODE_TRUST_NOT_ESTABLISHED)",
             0xE0000242: "the signature is invalid (ERROR_AUTHENTICODE_DISALLOWED)",
             0xE000022F: "the driver package has no valid signature (ERROR_NO_CATALOG_FOR_OEM_INF)",
             0xE0000235: "the driver is not for this processor (ERROR_IN_WOW64)",
             1460: "timeout", 5: "access denied"}
    return f"UpdateDriverForPlugAndPlayDevices: {names.get(err & 0xFFFFFFFF, 'error 0x%08X' % (err & 0xFFFFFFFF))}"


def _vd2_setupapi_log(lines: int = 60) -> str:
    """The part of C:\\Windows\\INF\\setupapi.dev.log about our driver - there
    Windows writes WHY a driver was not installed."""
    p = Path(os.environ.get("SystemRoot") or r"C:\Windows") / "INF" / "setupapi.dev.log"
    try:
        with open(p, "rb") as f:
            f.seek(0, 2)
            size = f.tell()
            f.seek(max(0, size - 1_500_000))
            text = f.read().decode("utf-8", "replace")
    except Exception as e:      # noqa: BLE001
        return f"(setupapi.dev.log not readable: {e})"
    sections = text.split("\n>>>  ")
    hits = [s for s in sections if "mttvdd" in s.lower()]
    if not hits:
        return "(no entry about MttVDD in setupapi.dev.log)"
    last = hits[-1].splitlines()
    keep = [ln for ln in last if any(k in ln.lower() for k in ("!", "fail", "error", "sig:", "dvi:", "ndv:", "<<<", "exit status"))]
    return "\n".join((keep or last)[-lines:])


def _vd2_wait(seconds: int) -> dict:
    end = time.time() + seconds
    st = _vd2_status_windows()
    while st["state"] != "active" and time.time() < end:
        time.sleep(2)
        st = _vd2_status_windows()
    return st


def _vd2_fetch_package(url: str, sha256: str) -> bytes:
    import hashlib
    import urllib.request
    full = url if "://" in url else (BACKEND_URL.rstrip("/") + "/" + url.lstrip("/"))
    if full.startswith(BACKEND_URL.rstrip("/") + "/"):        # own server: agent token, encrypted
        blob = _backend_fetch("/" + full[len(BACKEND_URL.rstrip("/")):].lstrip("/"), timeout=600,
                              limit=1024 * 1024 * 1024)
    else:
        req = urllib.request.Request(full, headers={
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) BYTERA-RMM-Agent", "Accept": "*/*"})
        with urllib.request.urlopen(req, timeout=300) as resp:
            blob = resp.read(1024 * 1024 * 1024 + 1)
    if sha256 and hashlib.sha256(blob).hexdigest().lower() != sha256.lower():
        raise RuntimeError("checksum of the driver package does not match")
    if blob[:2] != b"PK":
        raise RuntimeError("the driver package is not a ZIP file")
    return blob


def _vd2_install_windows(url: str, sha256: str, rid=None) -> dict:
    import shutil as _sh
    import zipfile
    import io as _io
    steps = []

    def step(txt, pct=None):
        steps.append(txt)
        _print(f"[vdisplay] {txt}")
        _job_progress(rid, pct=pct, detail=txt)

    def fail(msg, **extra):
        st = _vd2_status_windows()
        diag = {"steps": steps, "status": st, "setupapi": _vd2_setupapi_log(), **extra}
        return {"ok": False, "error": msg, "state": st, "diagnosis": diag}

    if os.environ.get("RMM_SCREEN_HELPER") == "1":
        return {"ok": False, "error": "Only the agent service can install the driver."}
    if not _vd2_admin():
        return {"ok": False, "error": "The agent runs without administrator rights - drivers cannot be "
                                      "installed. Run elevate.ps1 once on the device."}
    if not url:
        return {"ok": False, "error": "No driver package on the server (module \"Virtual display\")."}
    try:
        step("downloading the driver package from the server", 5)
        blob = _vd2_fetch_package(url, sha256)
        xdir = _VD2_DIR / "pkg"
        _sh.rmtree(xdir, ignore_errors=True)
        xdir.mkdir(parents=True, exist_ok=True)
        with zipfile.ZipFile(_io.BytesIO(blob)) as zf:
            for name in zf.namelist():
                if name.startswith(("/", "\\")) or ".." in Path(name).parts:
                    return {"ok": False, "error": f"unsafe path in the package: {name}"}
            zf.extractall(xdir)
        inf = _vd2_pick_inf(xdir)
        if not inf:
            return {"ok": False, "error": "the driver package contains no MttVDD.inf"}
        hwid = _VD2_HWIDS[0]
        step(f"package {len(blob) // 1024} KB, INF {inf.relative_to(xdir)} ({platform.machine()})", 15)
        # Settings file of the Virtual Display Driver (read from C:\VirtualDisplayDriver)
        cfg = next(iter(inf.parent.glob("vdd_settings.xml")), None)
        if cfg:
            try:
                dst = Path(r"C:\VirtualDisplayDriver")
                dst.mkdir(exist_ok=True)
                if not (dst / "vdd_settings.xml").exists():
                    _sh.copyfile(cfg, dst / "vdd_settings.xml")
            except Exception:
                pass
        sig = _vd2_trust(inf.parent)
        step(f"signature: {sig or 'no catalog found'}", 25)
        # 1) fresh start: remove every old device node of ours (also "code 28" ones)
        for d in _vd2_devices():
            ok, rc, txt = _vd2_pnputil(["/remove-device", d["id"]])
            step(f"old device {d['id']} removed" if ok else f"old device {d['id']}: pnputil code {rc}")
        # 2) driver into the store
        ok, rc, txt = _vd2_pnputil(["/add-driver", str(inf), "/install"])
        if not ok and not _vd2_packages():
            return fail(f"pnputil could not add the driver (code {rc}): {txt[-300:]}", signature=sig)
        step("driver added to the driver store", 40)
        # 3) device node
        try:
            _vd2_create_node(inf, hwid)
        except Exception as e:      # noqa: BLE001
            return fail(f"the display device could not be created: {e}", signature=sig)
        step("display device created", 55)
        # 4) bind the driver - three ways, until the device works
        err = _vd2_bind(inf, hwid)
        step("driver bound to the device" if not err else f"bind via SetupAPI failed: {err}", 70)
        st = _vd2_wait(8)
        if st["state"] != "active":
            ok, rc, txt = _vd2_pnputil(["/add-driver", str(inf), "/install"])
            step(f"bind via pnputil /install: code {rc}", 80)
            st = _vd2_wait(8)
        if st["state"] != "active":
            _vd2_pnputil(["/scan-devices"])
            step("device scan requested", 85)
            st = _vd2_wait(15)
        if st["state"] != "active":
            return fail("The virtual display does not work: " + st.get("detail", ""), signature=sig, bind=err)
        step("virtual display active", 100)
        detail = "Virtual display installed and active."
        if st.get("monitors", 0) > 1:
            detail += " Signed-in users see it as an additional monitor."
        return {"ok": True, "detail": detail, "state": st, "diagnosis": {"steps": steps}}
    except Exception as e:      # noqa: BLE001
        msg = str(e)
        if "403" in msg:
            msg += " - the server refused the download (update the backend or check the module)."
        return fail(f"Installation failed: {msg}")


def _vd2_remove_windows() -> dict:
    if not _vd2_admin():
        return {"ok": False, "error": "The agent runs without administrator rights - drivers cannot be removed."}
    devs, pkgs = _vd2_devices(), _vd2_packages()
    if not devs and not pkgs:
        return {"ok": True, "detail": "Nothing to remove - no virtual display is installed.",
                "state": _vd2_status_windows()}
    notes = []
    for d in devs:
        ok, rc, txt = _vd2_pnputil(["/remove-device", d["id"]])
        if not ok:
            notes.append(f"device {d['id']}: code {rc} {txt[-120:]}")
    for pub, orig in pkgs:
        ok, rc, txt = _vd2_pnputil(["/delete-driver", pub, "/uninstall", "/force"])
        if not ok:
            notes.append(f"{pub} ({orig}): code {rc} {txt[-120:]}")
    st = _vd2_status_windows()
    if st["devices"] or st["packages"]:
        return {"ok": False, "state": st, "error": "Removal incomplete: " + ("; ".join(notes) or
                "still present - a restart of the device may be needed.")}
    return {"ok": True, "state": st,
            "detail": f"Virtual display removed ({len(devs)} device(s), {len(pkgs)} driver package(s))."}


# --- Linux -------------------------------------------------------------------
_XORG_DUMMY_TEXT = """# BYTERA RMM - virtual display for headless devices (Xorg dummy driver)
Section "Device"
    Identifier  "ByteraDummy"
    Driver      "dummy"
    VideoRam    256000
EndSection
Section "Monitor"
    Identifier  "ByteraMonitor"
    HorizSync   5.0 - 1000.0
    VertRefresh 5.0 - 200.0
    Modeline "1920x1080" 148.50 1920 2008 2052 2200 1080 1084 1089 1125 +hsync +vsync
EndSection
Section "Screen"
    Identifier  "ByteraScreen"
    Device      "ByteraDummy"
    Monitor     "ByteraMonitor"
    DefaultDepth 24
    SubSection "Display"
        Depth 24
        Modes "1920x1080"
    EndSubSection
EndSection
"""


def _vd2_install_linux(force: bool) -> dict:
    import shutil as _sh
    if os.geteuid() != 0:
        return {"ok": False, "error": "The agent needs root rights to install the dummy display."}
    if not _vd2_status_linux()["package"]:
        for mgr, cmd in (("apt-get", ["apt-get", "install", "-y", "xserver-xorg-video-dummy"]),
                         ("dnf", ["dnf", "install", "-y", "xorg-x11-drv-dummy"]),
                         ("yum", ["yum", "install", "-y", "xorg-x11-drv-dummy"]),
                         ("zypper", ["zypper", "--non-interactive", "install", "xf86-video-dummy"]),
                         ("pacman", ["pacman", "-S", "--noconfirm", "xf86-video-dummy"])):
            if _sh.which(mgr):
                r = subprocess.run(cmd, capture_output=True, text=True, timeout=900,
                                   env=dict(os.environ, DEBIAN_FRONTEND="noninteractive"))
                if r.returncode != 0:
                    return {"ok": False, "error": f"{mgr} could not install the dummy driver: "
                                                  f"{((r.stdout or '') + (r.stderr or ''))[-400:]}"}
                break
        else:
            return {"ok": False, "error": "No supported package manager (apt, dnf, yum, zypper, pacman)."}
    try:
        drm = [Path(p).read_text().strip() for p in Path("/sys/class/drm").glob("card*-*/status")]
    except Exception:
        drm = []
    if "connected" in drm and not force:
        return {"ok": False, "need_force": True, "state": _vd2_status_linux(),
                "error": "A monitor (or a VM console screen) is connected - the dummy display replaces it "
                         "at the next X11 start. Use \"Install anyway\" if that is intended."}
    _XORG_DUMMY_CONF.parent.mkdir(parents=True, exist_ok=True)
    _XORG_DUMMY_CONF.write_text(_XORG_DUMMY_TEXT, encoding="utf-8")
    st = _vd2_status_linux()
    if st["state"] != "active":
        return {"ok": False, "state": st, "error": st["detail"]}
    return {"ok": True, "state": st, "detail": "Dummy display configured (1920x1080). Restart the display "
                                               "manager or the device so that X11 starts with it."}


def _vd2_remove_linux() -> dict:
    if not _XORG_DUMMY_CONF.exists():
        return {"ok": True, "state": _vd2_status_linux(), "detail": "Nothing to remove - no dummy display configured."}
    try:
        _XORG_DUMMY_CONF.unlink()
    except Exception as e:      # noqa: BLE001
        return {"ok": False, "error": f"Removal failed: {e}"}
    return {"ok": True, "state": _vd2_status_linux(), "detail": "Dummy display removed - takes effect after restarting X11."}


def _vd2_install(url: str, sha256: str, force: bool, rid=None) -> dict:
    if IS_WINDOWS:
        return _vd2_install_windows(url, sha256, rid)
    if IS_LINUX_LIKE():
        return _vd2_install_linux(force)
    return {"ok": False, "error": "Only Windows and Linux (X11)."}


def _vd2_remove() -> dict:
    if IS_WINDOWS:
        return _vd2_remove_windows()
    if IS_LINUX_LIKE():
        return _vd2_remove_linux()
    return {"ok": False, "error": "Only Windows and Linux (X11)."}


def _vd2_in_thread(fn, *args):
    """Run in an OWN thread, not in the shared executor: a hanging remote
    screen start can occupy all executor threads - the status request then
    waited in the queue and the dashboard reported "agent outdated"."""
    loop = asyncio.get_running_loop()
    fut = loop.create_future()

    def work():
        try:
            res = fn(*args)
        except Exception as e:      # noqa: BLE001
            res = {"ok": False, "error": f"{type(e).__name__}: {e}"}
        loop.call_soon_threadsafe(lambda: fut.done() or fut.set_result(res))
    threading.Thread(target=work, daemon=True, name="vdisplay").start()
    return fut


async def _vd2_reply(rid, res: dict):
    try:
        await sio.emit("fs-op-result", {"requestId": rid, "result": res}, namespace="/agent")
    except Exception as e:      # noqa: BLE001
        _print(f"[vdisplay] answer not sent: {e}")


@sio.on("vd2-status", namespace="/agent")
async def on_vd2_status(data):
    rid = (data or {}).get("requestId")
    res = await _vd2_in_thread(_vd2_status)
    await _vd2_reply(rid, res)


@sio.on("vd2-install", namespace="/agent")
async def on_vd2_install(data):
    d = data or {}
    rid = d.get("requestId")
    res = await _vd2_in_thread(_vd2_install, d.get("url") or "", d.get("sha256") or "",
                               bool(d.get("force")), rid)
    await _vd2_reply(rid, res)


@sio.on("vd2-remove", namespace="/agent")
async def on_vd2_remove(data):
    rid = (data or {}).get("requestId")
    res = await _vd2_in_thread(_vd2_remove)
    await _vd2_reply(rid, res)


# ====================================================================
# Registry (Windows only) - read/write/list/delete
# ====================================================================
_REG_HIVES = {}
if IS_WINDOWS:
    import winreg as _wr
    _REG_HIVES = {
        "HKLM": _wr.HKEY_LOCAL_MACHINE, "HKEY_LOCAL_MACHINE": _wr.HKEY_LOCAL_MACHINE,
        "HKCU": _wr.HKEY_CURRENT_USER, "HKEY_CURRENT_USER": _wr.HKEY_CURRENT_USER,
        "HKCR": _wr.HKEY_CLASSES_ROOT, "HKEY_CLASSES_ROOT": _wr.HKEY_CLASSES_ROOT,
        "HKU": _wr.HKEY_USERS, "HKEY_USERS": _wr.HKEY_USERS,
        "HKCC": _wr.HKEY_CURRENT_CONFIG, "HKEY_CURRENT_CONFIG": _wr.HKEY_CURRENT_CONFIG,
    }
_REG_TYPES = {}
if IS_WINDOWS:
    import winreg as _wr
    _REG_TYPES = {"REG_SZ": _wr.REG_SZ, "REG_EXPAND_SZ": _wr.REG_EXPAND_SZ,
                  "REG_DWORD": _wr.REG_DWORD, "REG_QWORD": getattr(_wr, "REG_QWORD", 11),
                  "REG_MULTI_SZ": _wr.REG_MULTI_SZ, "REG_BINARY": _wr.REG_BINARY}
    _REG_TYPE_NAME = {v: k for k, v in _REG_TYPES.items()}


def _reg_split(path: str):
    """'HKLM\\Software\\Foo' -> (hive_const, 'Software\\Foo'). Accepts / and \\."""
    import winreg as _wr
    path = (path or "").replace("/", "\\").strip("\\ ")
    if "\\" in path:
        root, sub = path.split("\\", 1)
    else:
        root, sub = path, ""
    hive = _REG_HIVES.get(root.upper())
    if hive is None:
        raise ValueError(f"Unknown registry hive: {root}")
    return hive, sub


def _reg_list(path: str) -> dict:
    """List values + subkeys of a key."""
    import winreg as _wr
    hive, sub = _reg_split(path)
    key = _wr.OpenKey(hive, sub, 0, _wr.KEY_READ)
    try:
        values, subkeys = [], []
        i = 0
        while True:
            try:
                name, data, typ = _wr.EnumValue(key, i)
            except OSError:
                break
            values.append({"name": name or "(Default)", "type": _REG_TYPE_NAME.get(typ, str(typ)),
                           "data": _reg_jsonable(data)})
            i += 1
        i = 0
        while True:
            try:
                subkeys.append(_wr.EnumKey(key, i))
            except OSError:
                break
            i += 1
        return {"path": path, "values": values, "subkeys": sorted(subkeys)}
    finally:
        _wr.CloseKey(key)


def _reg_jsonable(data):
    if isinstance(data, bytes):
        return data.hex()
    if isinstance(data, (list, tuple)):
        return list(data)
    return data


def _reg_get(path: str, name: str) -> dict:
    import winreg as _wr
    hive, sub = _reg_split(path)
    key = _wr.OpenKey(hive, sub, 0, _wr.KEY_READ)
    try:
        data, typ = _wr.QueryValueEx(key, name)
        return {"name": name, "type": _REG_TYPE_NAME.get(typ, str(typ)), "data": _reg_jsonable(data)}
    finally:
        _wr.CloseKey(key)


def _reg_set(path: str, name: str, type_name: str, data) -> dict:
    import winreg as _wr
    hive, sub = _reg_split(path)
    typ = _REG_TYPES.get((type_name or "REG_SZ").upper(), _wr.REG_SZ)
    if typ in (_wr.REG_DWORD, getattr(_wr, "REG_QWORD", 11)):
        data = int(data)
    elif typ == _wr.REG_MULTI_SZ:
        data = list(data) if isinstance(data, (list, tuple)) else str(data).split("\n")
    elif typ == _wr.REG_BINARY:
        data = bytes.fromhex(data) if isinstance(data, str) else bytes(data)
    else:
        data = str(data)
    key = _wr.CreateKeyEx(hive, sub, 0, _wr.KEY_SET_VALUE | _wr.KEY_CREATE_SUB_KEY)
    try:
        _wr.SetValueEx(key, name, 0, typ, data)
    finally:
        _wr.CloseKey(key)
    return {"ok": True}


def _reg_delete(path: str, name: str | None) -> dict:
    import winreg as _wr
    hive, sub = _reg_split(path)
    if name:
        key = _wr.OpenKey(hive, sub, 0, _wr.KEY_SET_VALUE)
        try:
            _wr.DeleteValue(key, name)
        finally:
            _wr.CloseKey(key)
    else:
        _wr.DeleteKey(hive, sub)
    return {"ok": True}


def registry_op(op: str, data: dict) -> dict:
    if not IS_WINDOWS:
        return {"ok": False, "error": "The registry only exists on Windows."}
    try:
        path = data.get("path") or ""
        if op == "list":
            return {"ok": True, **_reg_list(path)}
        if op == "get":
            return {"ok": True, **_reg_get(path, data.get("name") or "")}
        if op == "set":
            return _reg_set(path, data.get("name") or "", data.get("type") or "REG_SZ", data.get("data"))
        if op == "delete":
            return _reg_delete(path, data.get("name"))
        return {"ok": False, "error": f"Unknown registry action: {op}"}
    except FileNotFoundError:
        return {"ok": False, "error": "Key/value not found"}
    except PermissionError:
        return {"ok": False, "error": "No permission (administrator required)"}
    except Exception as e:      # noqa: BLE001
        return {"ok": False, "error": str(e)}


# ====================================================================
# Windows Update: turn automatic updates off/on (policy)
# ====================================================================
# Sets HKLM\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU
#   NoAutoUpdate = 1 (off) / 0 (on).  Installation still runs via the patch
#   function (patch-scan/patch-apply), even when the automatic mode is off.
_WU_AU_KEY = r"SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU"


def wu_auto_status() -> dict:
    if not IS_WINDOWS:
        return {"supported": False}
    try:
        import winreg as _wr
        try:
            key = _wr.OpenKey(_wr.HKEY_LOCAL_MACHINE, _WU_AU_KEY, 0, _wr.KEY_READ)
            try:
                val = _wr.QueryValueEx(key, "NoAutoUpdate")[0]
            finally:
                _wr.CloseKey(key)
            disabled = bool(int(val))
        except FileNotFoundError:
            disabled = False
        return {"supported": True, "auto_disabled": disabled}
    except Exception as e:      # noqa: BLE001
        return {"supported": True, "error": str(e)}


def wu_set_auto(disabled: bool) -> dict:
    if not IS_WINDOWS:
        return {"ok": False, "error": "Windows only."}
    try:
        import winreg as _wr
        key = _wr.CreateKeyEx(_wr.HKEY_LOCAL_MACHINE, _WU_AU_KEY, 0, _wr.KEY_SET_VALUE)
        try:
            _wr.SetValueEx(key, "NoAutoUpdate", 0, _wr.REG_DWORD, 1 if disabled else 0)
            # 2 = "notify, do not download/install automatically"
            _wr.SetValueEx(key, "AUOptions", 0, _wr.REG_DWORD, 2 if disabled else 4)
        finally:
            _wr.CloseKey(key)
        # Notify the service (best effort)
        try:
            subprocess.run(["gpupdate", "/target:computer", "/force"], timeout=60,
                           capture_output=True)
        except Exception:
            pass
        return {"ok": True, **wu_auto_status()}
    except PermissionError:
        return {"ok": False, "error": "No permission (administrator/SYSTEM required)"}
    except Exception as e:      # noqa: BLE001
        return {"ok": False, "error": str(e)}


def _someone_logged_in() -> bool:
    """
    Checks whether someone is currently logged in at the device. Only then is
    consent requested - on unattended devices (nobody logged in) the remote
    screen connects directly. In an unclear situation "logged in" is assumed
    for safety (then it asks).
    """
    try:
        if IS_WINDOWS:
            r = _run(["quser"])           # exit code 1 + empty list if nobody is logged in
            out = (r.stdout or "").strip()
            return r.returncode == 0 and len(out.splitlines()) > 1
        if IS_MACOS:
            return _mac_user() is not None
        # Linux: 'who' captures classic logins; 'loginctl' additionally
        # xrdp/Wayland/seat sessions that 'who' sometimes does not list.
        r = _run(["who"])
        if (r.stdout or "").strip():
            return True
        r = _run(["loginctl", "list-sessions", "--no-legend"])
        return r.returncode == 0 and bool((r.stdout or "").strip())
    except Exception:
        return True


def _tk_consent_dialog(who: str, timeout_s: int) -> bool:
    """
    Nicely designed Tkinter consent window (dark theme, countdown,
    allow/deny). Runs blocking in the executor thread. Raises on problems
    (no Tkinter/no display) - the caller then falls back to the native
    dialogs (MessageBox/zenity/...).
    """
    import tkinter as tk

    BG = "#0f1520"; PANEL = "#161e2c"; TEXT = "#e6ecf5"; SUB = "#8ea0b8"
    ACCENT = "#4f8cff"; DANGER = "#3a4356"

    result = {"allow": False}
    # Windows taskbar: without its own AppUserModelID, Windows groups the
    # window under pythonw.exe and shows the Python icon in the TASKBAR, no
    # matter what iconphoto sets. With its own ID the taskbar takes the
    # window icon (our logo).
    if IS_WINDOWS:
        try:
            import ctypes
            ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID("ByteraRMM.Agent.Consent")
        except Exception:
            pass
    root = tk.Tk()
    root.withdraw()
    root.title("BYTERA RMM")
    # Logo: logo.png (PNG!) sits next to agent.py since install/update.
    # iconphoto can do PNG on Windows AND Linux - iconbitmap only real .ico
    # files (the old favicon.ico was a PNG -> blank icon).
    # Pass several sizes so the title bar (small) AND taskbar (medium) each
    # get a sharp variant.
    _logo_img = None
    try:
        _logo_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "logo.png")
        if os.path.isfile(_logo_path):
            _logo_img = tk.PhotoImage(file=_logo_path)
            _sizes = []
            for target in (64, 32, 16):
                f = max(1, _logo_img.width() // target)
                _sizes.append(_logo_img.subsample(f, f))
            root._icon_refs = [_logo_img, *_sizes]   # GC protection
            root.iconphoto(True, *_sizes, _logo_img)
    except Exception:
        _logo_img = None
    root.configure(bg=BG)
    root.resizable(False, False)
    root.attributes("-topmost", True)
    try:
        root.overrideredirect(False)
    except Exception:
        pass

    frame = tk.Frame(root, bg=BG, padx=28, pady=22)
    frame.pack()
    if _logo_img is not None:
        try:
            # Scale the 1024px logo down to ~64 px for the window.
            _factor = max(1, _logo_img.width() // 64)
            _logo_small = _logo_img.subsample(_factor, _factor)
            root._logo_refs = (_logo_img, _logo_small)   # GC protection
            tk.Label(frame, image=_logo_small, bg=BG).pack()
        except Exception:
            tk.Label(frame, text="🖥️", font=("Segoe UI Emoji", 30), bg=BG, fg=TEXT).pack()
    else:
        tk.Label(frame, text="🖥️", font=("Segoe UI Emoji", 30), bg=BG, fg=TEXT).pack()
    tk.Label(frame, text=_at("consent_requested"), font=("Segoe UI", 14, "bold"),
             bg=BG, fg=TEXT, pady=6).pack()
    tk.Label(frame,
             text=_at("consent_body", who=who),
             font=("Segoe UI", 10), bg=BG, fg=SUB, justify="center").pack()
    countdown = tk.Label(frame, text="", font=("Segoe UI", 9), bg=BG, fg=SUB, pady=8)
    countdown.pack()

    btns = tk.Frame(frame, bg=BG)
    btns.pack(pady=(4, 0))

    def _finish(allow):
        result["allow"] = allow
        try:
            root.destroy()
        except Exception:
            pass

    def _mkbtn(parent, text, bg, fg, cmd):
        b = tk.Label(parent, text=text, font=("Segoe UI", 10, "bold"),
                     bg=bg, fg=fg, padx=22, pady=8, cursor="hand2")
        b.bind("<Button-1>", lambda e: cmd())
        return b

    deny_btn = _mkbtn(btns, _at("deny"), DANGER, TEXT, lambda: _finish(False))
    allow_btn = _mkbtn(btns, _at("allow_check"), ACCENT, "#ffffff", lambda: _finish(True))
    deny_btn.pack(side="left", padx=6)
    allow_btn.pack(side="left", padx=6)

    remaining = {"s": timeout_s}
    def _tick():
        remaining["s"] -= 1
        if remaining["s"] <= 0:
            _finish(False)   # no answer -> deny
            return
        countdown.config(text=_at("auto_deny_in", secs=remaining["s"]))
        root.after(1000, _tick)
    countdown.config(text=_at("auto_deny_in", secs=timeout_s))
    root.after(1000, _tick)

    # Center + bring to the front
    root.update_idletasks()
    w, h = root.winfo_reqwidth(), root.winfo_reqheight()
    x = (root.winfo_screenwidth() - w) // 2
    y = (root.winfo_screenheight() - h) // 3
    root.geometry(f"+{x}+{y}")
    root.deiconify()
    try:
        root.lift(); root.focus_force()
    except Exception:
        pass
    root.protocol("WM_DELETE_WINDOW", lambda: _finish(False))   # X = deny
    root.mainloop()
    return result["allow"]


def _ask_screen_consent(requested_by: str, timeout_s: int = 30) -> bool:
    """
    Shows a prompt "Allow remote screen?" on the device and returns True if the
    user consents. No answer within the timeout, a denial or an error (no
    dialog possible) mean NO - a connection is made only on explicit
    confirmation.
    Runs blocking and is therefore executed in the executor.
    """
    who = requested_by or "An administrator"

    # Session 0: a window WE open here is never seen by the user - the desktop
    # belongs to another session. Therefore the helper shows the dialog there.
    # That was exactly the reason the dashboard showed "waiting for
    # confirmation" while nothing appeared on the screen.
    if _needs_session_helper():
        # Two attempts: on the first, the line to the helper may still be dead
        # from the previous session (helper ended, logoff, user switch).
        # Previously this was treated as "denied" - which is why after a
        # stop/restart of a session it ALWAYS showed "denied".
        for attempt in (1, 2):
            try:
                helper = _ensure_helper(_AGENT_LOOP)
                if helper is None:
                    # Ask with the message box of Windows instead - without Python in the session.
                    answer = _win_ask_native(_at("consent_window"), _at("consent_body_1line", who=who) + "\n\n"
                                             + _at("consent_ask", secs=timeout_s), timeout_s)
                    if answer is not None:
                        _print(f"[agent] asked with the native message box: {'allowed' if answer else 'denied'}")
                        return answer
                    _print("[agent] no helper in the user session - "
                           "cannot ask for consent (nobody logged in?)")
                    return False
                answer = helper.ask_consent(who, timeout_s)
                if answer is not None:
                    return bool(answer)
                _print(f"[agent] helper not responding (attempt {attempt}) - "
                       f"reconnecting.")
            except Exception as e:
                _print(f"[agent] consent via the helper failed "
                       f"(attempt {attempt}): {e}")
            # Discard the dead connection so _ensure_helper starts a new
            # helper in the current user session.
            old = _screen_stream.get("helper")
            if old is not None:
                try:
                    old.close()
                except Exception:
                    pass
            _screen_stream["helper"] = None
        _print("[agent] consent could not be obtained on the second attempt "
               "- session is denied.")
        return False

    title = _at("consent_window")
    text = (_at("consent_body_1line", who=who) + "\n\n"
            + _at("consent_ask", secs=timeout_s))
    # 1) Preferred: the nicely designed Tkinter window (Windows + Linux).
    try:
        return _tk_consent_dialog(who, timeout_s)
    except Exception as e:
        _print(f"[agent] tkinter dialog not possible ({e}) - using native dialog")
    # 2) Fallbacks: the native dialogs of the respective system.
    try:
        if IS_WINDOWS:
            import ctypes
            MB_YESNO = 0x4; MB_ICONQUESTION = 0x20
            MB_SYSTEMMODAL = 0x1000; MB_SETFOREGROUND = 0x10000; MB_TOPMOST = 0x40000
            flags = MB_YESNO | MB_ICONQUESTION | MB_SYSTEMMODAL | MB_SETFOREGROUND | MB_TOPMOST
            user32 = ctypes.windll.user32
            try:
                # MessageBoxTimeoutW: like MessageBox but with a timeout (ms).
                # Returns 6 = Yes, 7 = No, 32000 = timeout.
                res = user32.MessageBoxTimeoutW(0, text, title, flags, 0, timeout_s * 1000)
            except AttributeError:
                res = user32.MessageBoxW(0, text, title, flags)
            return res == 6
        # Linux (desktop): zenity -> kdialog -> xmessage, whichever is available.
        import shutil as _shutil
        if _shutil.which("zenity"):
            r = _run(["zenity", "--question", f"--title={title}", f"--text={text}",
                      f"--timeout={timeout_s}", f"--ok-label={_at('allow')}", f"--cancel-label={_at('deny')}"],
                     capture_output=True)
            return r.returncode == 0   # 0=Yes, 1=No, 5=timeout
        if _shutil.which("kdialog"):
            try:
                r = _run(["kdialog", "--title", title, "--yesno", text],
                         capture_output=True, timeout=timeout_s + 5)
                return r.returncode == 0
            except Exception:
                return False           # timeout/error -> denied
        if _shutil.which("xmessage"):
            # Exit code = button value; timeout returns 0 -> hence 101/102.
            r = _run(["xmessage", "-center", "-timeout", str(timeout_s),
                      "-buttons", f"{_at('allow')}:101,{_at('deny')}:102", text],
                     capture_output=True)
            return r.returncode == 101
        _print("[agent] no dialog tool (zenity/kdialog/xmessage) found - remote screen denied")
        return False
    except Exception as e:
        _print(f"[agent] consent dialog failed ({e}) - remote screen denied")
        return False


# --- Chat/control window of the running remote session (agent side) ----------
# Opens in the helper (user session) the window where the person in front of
# the PC can chat, allow admin rights and disconnect. In silent mode
# (require_consent == False) it is NOT opened.
_session = {"active": False, "by": "", "granted": False, "window": False,
            # permissions the user toggles in the session window (like AnyDesk)
            "perms": {"input": True, "clipboard": True, "files": True}}


def _session_perm(name: str) -> bool:
    """May the administrator currently do <name> (input|clipboard)? Without an active session: yes."""
    if not _session.get("active"):
        return True
    return bool((_session.get("perms") or {}).get(name, True))


def _session_perm_payload() -> dict:
    p = dict(_session.get("perms") or {})
    p["admin"] = bool(_session.get("granted"))
    return {"perms": p}


def _open_session_window(requested_by: str) -> None:
    helper = _screen_stream.get("helper")
    if helper is None or not helper.alive:
        # Direct capture path (agent itself sits in the user session): there is
        # no helper yet. But the chat/permissions window lives IN the helper -
        # so start one here for the UI (Windows: into the user session,
        # Linux/macOS: as a process with inherited DISPLAY). Former cause of
        # "chat does not work" / "no permissions window": without a helper no
        # window ever appeared.
        try:
            helper = _ensure_helper(_AGENT_LOOP)
        except Exception as e:
            _print(f"[agent] session window: helper start failed: {e}")
            helper = None
    if helper is None or not helper.alive:
        _print("[agent] note: chat/permissions window could not be opened "
               "(no helper/desktop).")
        return
    perms = dict(_session.get("perms") or {})
    perms["admin"] = bool(_session.get("granted"))
    _session["window"] = helper.send({"cmd": "session-open", "who": requested_by or _at("consent_requested"),
                                      "perms": perms})


def _close_session_window() -> None:
    helper = _screen_stream.get("helper")
    if helper is not None and helper.alive and _session.get("window"):
        helper.send({"cmd": "session-close"})
    _session["window"] = False


def _handle_session_reply(loop, obj: dict) -> None:
    """Event from the window (user session) -> report to the dashboard."""
    kind = obj.get("session")
    if kind == "chat":
        text = (obj.get("text") or "")[:2000]
        _session_emit(loop, "screen-session-chat", {"from": "user", "text": text})
    elif kind == "grant":
        _session["granted"] = bool(obj.get("granted"))
        _session_emit(loop, "screen-session-grant", {"granted": _session["granted"]})
        _session_emit(loop, "screen-session-perms", _session_perm_payload())
        _print(f"[agent] admin rights {'granted' if _session['granted'] else 'revoked'} by the user")
    elif kind == "grant-denied":
        _session_emit(loop, "screen-session-grant", {"granted": False, "denied": True})
        _print("[agent] user denied the request for admin rights.")
    elif kind == "perm":
        name = obj.get("perm")
        if name in ("input", "clipboard", "files"):
            _session.setdefault("perms", {})[name] = bool(obj.get("value"))
            _session_emit(loop, "screen-session-perms", _session_perm_payload())
            _print(f"[agent] permission '{name}' {'allowed' if obj.get('value') else 'blocked'} by the user")
    elif kind == "clip":
        # The user session's clipboard changed (helper watcher).
        # Echo filter: do not send back content set by the dashboard.
        text = str(obj.get("text") or "")
        if (_session_perm("clipboard") and text
                and text != _clip_watch.get("suppress") and len(text) <= _CLIP_MAX):
            _session_emit(loop, "screen-clipboard", {"text": text, "push": True})
    elif kind == "audio":
        _session_emit(loop, "screen-audio", {k: obj.get(k) for k in ("state", "error", "code")})
    elif kind == "file-ack":
        _session_emit(loop, "screen-file-ack", {k: obj.get(k) for k in ("tid", "seq", "done", "error")})
    elif kind == "file-out":
        if not _session_perm("files"):
            return
        _session_emit(loop, "screen-file-out", {k: obj.get(k) for k in
                                                ("tid", "name", "size", "seq", "data", "last")})
    elif kind == "blocked":
        _session_emit(loop, "screen-session-blocked", {"what": str(obj.get("what") or "")[:20]})
    elif kind == "disconnect":
        _print("[agent] user disconnected the remote session.")
        _session_emit(loop, "screen-session-disconnect", {})
        _screen_stream["active"] = False
        _screen_stream["epoch"] += 1
        _session["active"] = False


def _session_emit(loop, event: str, payload: dict) -> None:
    try:
        asyncio.run_coroutine_threadsafe(
            sio.emit(event, {"id": DEVICE_ID, **payload}, namespace="/agent"), loop)
    except Exception as e:      # noqa: BLE001
        _print(f"[agent] session event {event}: {e}")


def session_grant_active() -> bool:
    """May the agent work with elevated rights during this session?
    (Commands used by the dashboard may check this.)"""
    return bool(_session.get("active") and _session.get("granted"))


# --- File transfer in the session (admin -> user) ----------------------------
# Without a helper (Linux, agent runs directly in the user session) the agent
# itself writes into its user's Downloads folder.
_direct_files: dict = {}


def _direct_receive(d: dict) -> dict:
    tid = str(d.get("tid") or "")
    st = _direct_files.get(tid)
    if st is None:
        if int(d.get("seq") or 0) != 0:
            raise RuntimeError("unknown transfer")
        home = os.path.expanduser("~")
        folder = os.path.join(home, "Downloads") if os.path.isdir(os.path.join(home, "Downloads")) else home
        name = os.path.basename(str(d.get("name") or "file").replace("\\", "/")) or "file"
        name = "".join("_" if ch in '<>:"/\\|?*' or ord(ch) < 32 else ch for ch in name)[:180]
        base, ext = os.path.splitext(name)
        path, n = os.path.join(folder, name), 1
        while os.path.exists(path):
            path, n = os.path.join(folder, f"{base} ({n}){ext}"), n + 1
        st = _direct_files[tid] = {"f": open(path, "wb"), "path": path}
    st["f"].write(base64.b64decode(d.get("data") or ""))
    if d.get("last"):
        st["f"].close()
        _direct_files.pop(tid, None)
        return {"done": True}
    return {}


@sio.on("screen-file-chunk", namespace="/agent")
async def on_screen_file_chunk(data):
    d = data or {}
    ack = {"id": DEVICE_ID, "tid": d.get("tid"), "seq": d.get("seq")}
    if not _session_perm("files"):
        ack.update(error="blocked", code="agent_files_blocked")
        await sio.emit("screen-file-ack", ack, namespace="/agent")
        return
    helper = _screen_stream.get("helper")
    if helper is not None and helper.alive:
        # The acknowledgement comes from the helper (file-ack -> _handle_session_reply)
        helper.send({"cmd": "file-chunk", **{k: d.get(k) for k in ("tid", "seq", "name", "size", "data", "last")}})
        return
    try:
        ack.update(await asyncio.get_event_loop().run_in_executor(None, _direct_receive, d))
    except Exception as e:      # noqa: BLE001
        ack["error"] = str(e)
    await sio.emit("screen-file-ack", ack, namespace="/agent")


@sio.on("screen-audio", namespace="/agent")
async def on_screen_audio_toggle(data):
    """Send the PC's sound along on/off (capture in the helper, i.e. in the user session)."""
    on = bool((data or {}).get("enabled"))
    _screen_stream["audio"] = on
    helper = _screen_stream.get("helper")
    if helper is not None and helper.alive:
        helper.send({"cmd": "audio", "enabled": on})
    elif on:
        await sio.emit("screen-audio", {"id": DEVICE_ID, "error": "no helper", "code": "agent_audio_unavailable"},
                       namespace="/agent")


@sio.on("screen-session-request-grant", namespace="/agent")
async def on_screen_session_request_grant(data):
    """Administrator requests administrator rights -> note in the session window."""
    if not _session.get("active"):
        return
    if not _session.get("window"):
        _open_session_window(_session.get("by") or "")   # open the window (and helper) if needed
    helper = _screen_stream.get("helper")
    if _session.get("window") and helper is not None and helper.alive:
        helper.send({"cmd": "session-request-grant"})


@sio.on("screen-session-chat", namespace="/agent")
async def on_screen_session_chat(data):
    """Chat message from the administrator -> show in the user session window."""
    text = (data or {}).get("text") or ""
    helper = _screen_stream.get("helper")
    if (helper is None or not helper.alive) and _session.get("active"):
        _open_session_window(_session.get("by") or "")   # open the window (and helper) if needed
        helper = _screen_stream.get("helper")
    if helper is not None and helper.alive:
        if not _session.get("window"):
            _open_session_window(_session.get("by") or "")
        helper.send({"cmd": "session-chat", "text": str(text)[:2000]})


def _win_session_locked(session_id: int) -> bool:
    """Is this session locked (lock screen)? WTSSessionInfoEx -> SessionFlags
    (0 = WTS_SESSIONSTATE_LOCK, 1 = UNLOCK). Unknown -> False."""
    try:
        import ctypes
        from ctypes import wintypes
        wts = ctypes.windll.wtsapi32
        buf = ctypes.c_void_p()
        size = wintypes.DWORD(0)
        # 25 = WTSSessionInfoEx
        if not wts.WTSQuerySessionInformationW(0, wintypes.DWORD(session_id), 25,
                                               ctypes.byref(buf), ctypes.byref(size)):
            return False
        try:
            vals = ctypes.cast(buf, ctypes.POINTER(ctypes.c_int32))
            # WTSINFOEXW: Level, then LEVEL1: SessionId, SessionState, SessionFlags
            if vals[0] != 1:
                return False
            return vals[3] == 0
        finally:
            wts.WTSFreeMemory(buf)
    except Exception:
        return False


def _win_nobody_connected() -> bool:
    """Windows: nobody could answer a consent prompt - no session is CONNECTED
    (RDP closed, console at the sign-in screen) or every connected session is
    LOCKED (lock screen; the prompt would wait invisibly behind it until the
    timeout)."""
    if not IS_WINDOWS:
        return False
    try:
        active = _win_user_sessions_by_state(0)
        free = [x for x in active if not _win_session_locked(x)]
        if active and not free:
            _print(f"[agent] connected sessions {active} are all locked")
        return not free
    except Exception:
        return False


def _win_attach_to_console(loop) -> int | None:
    """A disconnected session (typical: RDP window closed on a headless
    server/VM) has NO screen any more - capturing it times out, even with the
    virtual display. Such a session is moved onto the console (tscon, as
    SYSTEM no password needed): it becomes active again and shows on the
    console display - with the virtual display installed on that one.
    Only if no other user is active on the console. -> moved session ID."""
    if not IS_WINDOWS or not _needs_session_helper():
        return None
    try:
        active = set(_win_user_sessions_by_state(0))
        disconnected = _win_user_sessions_by_state(4)
        if not disconnected:
            return None
        console = _win_console_session_id()
        if console in active and _win_session_user(console):
            return None                       # somebody works at the console - leave it alone
        pref = _PREFERRED_SESSION[0]
        sid = pref if pref in disconnected else (None if pref in active else disconnected[0])
        if sid is None:
            return None
        windir = os.environ.get("SystemRoot") or r"C:\Windows"
        tscon = os.path.join(windir, "System32", "tscon.exe")
        r = _run([tscon if os.path.exists(tscon) else "tscon", str(sid), "/dest:console"], timeout=30)
        if r.returncode != 0:
            _print(f"[screen] tscon {sid} failed (code {r.returncode}): {(r.stdout or '') + (r.stderr or '')}")
            return None
        for _ in range(20):                   # wait until the session is active on the console
            time.sleep(0.5)
            if sid in _win_user_sessions_by_state(0):
                break
        _set_preferred_session(sid)
        _print(f"[screen] disconnected session {sid} moved to the console (screen capture possible)")
        _notify_screen_mode(loop, "info", f"The disconnected session of {_win_session_user(sid) or 'the user'} "
                                          "was moved to the console screen for the remote screen.",
                            code="agent_mode_tscon", params={"session": sid})
        return sid
    except Exception as e:      # noqa: BLE001
        _print(f"[screen] moving the session to the console failed: {e}")
        return None


@sio.on("screen-start", namespace="/agent")
async def on_screen_start(data):
    """Starts the screen streaming - or signals shell mode on headless."""
    loop = asyncio.get_event_loop()

    # Take capture quality/FPS from the backend (from the settings).
    if isinstance(data, dict):
        if data.get("quality"):
            _screen_stream["quality"] = int(data["quality"])
        if data.get("fps"):
            _screen_stream["fps"] = max(1, min(60, int(data["fps"])))
        if data.get("fps_idle"):
            _screen_stream["fps_idle"] = max(1, min(30, int(data["fps_idle"])))
        # Admin windows / UAC prompts allowed for this dashboard user? Then the
        # Windows helper runs as SYSTEM in the user session (see
        # _win_start_in_user_session) and follows the secure desktop.
        _screen_stream["elevated"] = bool(data.get("elevated"))

    # Without screen-capture packages there is nothing to stream. But first try
    # to repair them ONCE - usually the packages are not gone but broken.
    if not _SCREEN_AVAILABLE:
        await loop.run_in_executor(None, _repair_screen)
    if not _SCREEN_AVAILABLE:
        _notify_screen_mode(loop, "shell",
                            "Screen streaming not possible: mss/Pillow cannot be "
                            f"loaded ({_SCREEN_ERROR}). Python: {sys.executable}. "
                            "A shell will be opened instead.",
                            code="agent_mode_no_packages",
                            params={"err": str(_SCREEN_ERROR), "python": sys.executable})
        return

    # Is there a graphical screen at all? (sets DISPLAY on Linux if needed)
    available, reason, dcode, dparams = _detect_graphical_display()
    if not available:
        _notify_screen_mode(loop, "shell", reason, code=dcode, params=dparams)
        return

    # Is a stream already running? Previously this simply returned here -
    # so a NEWLY started session got NO fresh consent prompt and silently
    # attached to the running stream. Now we end the old stream and let the
    # normal flow (incl. consent) run again, so that every new session must be
    # confirmed cleanly.
    if _screen_stream["active"]:
        _print("[agent] screen-start while a stream is already active -> ending the old stream, obtaining consent again")
        _screen_stream["active"] = False
        old = _screen_stream.get("thread")
        if old and old.is_alive():
            try:
                old.join(timeout=2.0)
            except Exception:
                pass

    # Obtain consent at the device (physical devices only; the backend sends
    # require_consent accordingly - and as a double safeguard, VMs and LXCs
    # never ask even with the flag set).
    # Multi-user: if the dashboard chose a user (Windows session), the choice
    # applies to both the consent prompt and the capture.
    _set_preferred_session((data or {}).get("session") if isinstance(data, dict) else None)
    require_consent = bool(isinstance(data, dict) and data.get("require_consent"))
    _print(f"[agent] screen-start received (require_consent={require_consent}, "
           f"device_type={DETECTED_DEVICE_TYPE or 'physical'})")
    # Only containers never ask (nobody signs in graphically there).
    # VMs do ask - e.g. when someone works in the VM via RDP.
    if DETECTED_DEVICE_TYPE in ("lxc", "ct"):
        require_consent = False
    # Nobody logged in? Then there is nobody who could consent ->
    # connect directly (typical: unattended physical machine).
    if require_consent and not await loop.run_in_executor(None, _someone_logged_in):
        _print(f"[agent] {_at('log_nobody_home')}")
        require_consent = False
    # Logged in, but no session connected (RDP closed): nobody could answer.
    if require_consent and await loop.run_in_executor(None, _win_nobody_connected):
        _print("[agent] users are logged in, but no session is connected and unlocked - nobody can "
               "confirm, connecting without a prompt.")
        require_consent = False
    # A disconnected session has no screen: move it to the console (virtual display).
    moved = await loop.run_in_executor(None, _win_attach_to_console, loop)
    if moved is not None:
        _screen_stream["tscon_session"] = moved
    # Marker for THIS request. If a "screen-stop" arrives during the prompt
    # (dashboard window closed), on_screen_stop increments the counter and we
    # abort afterwards instead of streaming into the void.
    _screen_stream["epoch"] += 1
    my_epoch = _screen_stream["epoch"]

    if require_consent:
        requested_by = (data or {}).get("requested_by") or ""
        _notify_screen_mode(loop, "consent", "Waiting for confirmation on the device…",
                            code="agent_mode_consent")
        allowed = await loop.run_in_executor(None, _ask_screen_consent, requested_by)
        if _screen_stream["epoch"] != my_epoch:
            _print("[agent] consent arrived too late - the session has meanwhile "
                   "ended or been requested again. No stream is started.")
            return
        if _screen_stream["active"]:
            return  # started elsewhere in the meantime
        if not allowed:
            _print(f"[agent] {_at('log_screen_denied')}")
            try:
                await sio.emit("screen-error", {
                    "id": DEVICE_ID, "consent_denied": True,
                    "error": "The user at the device did not confirm remote screen access.",
        "code": "agent_err_consent_denied", "params": {},
                }, namespace="/agent")
            except Exception:
                pass
            return
        _print(f"[agent] {_at('log_screen_allowed')}")

    _screen_stream["active"] = True
    _screen_stream["thread"] = threading.Thread(target=_screen_capture_loop, args=(loop,), daemon=True)
    _screen_stream["thread"].start()
    # Clipboard sync (device -> dashboard) for the duration of the session.
    _start_clipboard_watch(loop)
    _print(f"[agent] {_at('log_screen_started')}")

    # Chat/control window in the user session - ONLY when not in silent mode
    # (in silent mode the backend sends require_consent=False). Wait briefly
    # until the helper is connected, then open it.
    # Silent mode (require_consent == False): no window for the user AND the
    # admin has elevated rights immediately, without anyone at the device
    # consenting.
    # With user approval (require_consent == True): rights only after a click in the window.
    _session.update(active=True, by=(data or {}).get("requested_by") or "",
                    granted=not require_consent, perms={"input": True, "clipboard": True, "files": True})
    _session_emit(loop, "screen-session-perms", _session_perm_payload())
    if require_consent:
        def _later():
            for _ in range(20):
                if _screen_stream.get("helper") and _screen_stream["helper"].alive:
                    break
                time.sleep(0.25)
            _open_session_window(_session["by"])
        threading.Thread(target=_later, daemon=True).start()
    else:
        # Inform the dashboard that admin rights already apply in silent mode.
        _session_emit(loop, "screen-session-grant", {"granted": True, "silent": True})
        _print("[agent] silent mode: admin rights active without user approval.")


# ============================================================================
# Digital USB stick (temp-usb): folder sync between /storage/temp-usb/<id>
# and a local folder (default C:\bytera or /mnt/bytera). The user can place/run
# files there; what they place comes back into the area and is visible in the
# relay. "usb" mode (virtual stick via driver) falls back to folder sync when
# no driver is stored/installed.
# ============================================================================
_tempusb = {}          # id -> {"path": folder, "mode", "known": {relpath: mtime}, "stop": Event}
_tempusb_lock = threading.Lock()
_TEMPUSB_PUT = {}      # (id,name) -> bytes (ongoing receive from the server)


def _tempusb_default_dir() -> str:
    return r"C:\bytera" if IS_WINDOWS else "/Users/Shared/bytera" if IS_MACOS else "/mnt/bytera"


def _tempusb_emit(event: str, data: dict) -> None:
    try:
        asyncio.run_coroutine_threadsafe(
            sio.emit(event, {"id": DEVICE_ID, **data}, namespace="/agent"), _AGENT_LOOP)
    except Exception as e:
        _print(f"[temp-usb] emit {event}: {e}")


def _tempusb_upload_file(area_id: str, root: str, rel: str) -> None:
    import base64 as _b64
    full = os.path.join(root, rel.replace("/", os.sep))
    try:
        data = open(full, "rb").read()
    except OSError:
        return
    chunk = 256 * 1024
    n = max(1, (len(data) + chunk - 1) // chunk)
    for seq in range(n):
        _tempusb_emit("temp-usb-upload", {"id": area_id, "name": rel.replace(os.sep, "/"),
                                          "seq": seq, "last": seq == n - 1,
                                          "data": _b64.b64encode(data[seq * chunk:(seq + 1) * chunk]).decode()})


def _tempusb_watch(area_id: str) -> None:
    # Polls the folder; new/changed files (that did NOT just come from the
    # server) are uploaded. No extra package needed.
    import time as _t
    while True:
        with _tempusb_lock:
            st = _tempusb.get(area_id)
        if not st or st["stop"].is_set():
            return
        root = st["path"]
        try:
            for dp, _dn, fn in os.walk(root):
                for f in fn:
                    full = os.path.join(dp, f)
                    rel = os.path.relpath(full, root).replace(os.sep, "/")
                    try:
                        m = os.path.getmtime(full)
                    except OSError:
                        continue
                    if st["known"].get(rel) != m:
                        st["known"][rel] = m
                        _tempusb_upload_file(area_id, root, rel)
        except Exception as e:
            _print(f"[temp-usb] watch {area_id}: {e}")
        _t.sleep(3.0)


@sio.on("temp-usb-attach", namespace="/agent")
async def on_tempusb_attach(data):
    d = data or {}
    area_id = str(d.get("id") or "")
    if not area_id:
        return
    path = (d.get("path") or "").strip() or _tempusb_default_dir()
    mode = d.get("mode") or "folder"
    note = ""
    if mode == "usb" and not (d.get("driver") or "").strip():
        mode = "folder"                       # no driver stored -> folder sync
        note = "no USB driver stored - using folder sync"
    try:
        os.makedirs(path, exist_ok=True)
    except OSError as e:
        _tempusb_emit("temp-usb-status", {"id": area_id, "error": str(e), "code": "agent_tempusb_mkdir"})
        return
    with _tempusb_lock:
        old = _tempusb.get(area_id)
        if old:
            old["stop"].set()
        # "known" is filled by temp-usb-put (server files); everything else in
        # the folder counts as local and is uploaded.
        _tempusb[area_id] = {"path": path, "mode": mode, "known": {}, "stop": threading.Event()}
    threading.Thread(target=_tempusb_watch, args=(area_id,), name=f"tempusb-{area_id}", daemon=True).start()
    _print(f"[agent] temp-usb attached: {area_id} -> {path} ({mode})")
    _tempusb_emit("temp-usb-status", {"id": area_id, "state": "attached", "path": path, "mode": mode, "note": note})


@sio.on("temp-usb-put", namespace="/agent")
async def on_tempusb_put(data):
    d = data or {}
    area_id, name = str(d.get("id") or ""), str(d.get("name") or "")
    with _tempusb_lock:
        st = _tempusb.get(area_id)
    if not st or not name:
        return
    key = (area_id, name)
    try:
        _TEMPUSB_PUT[key] = _TEMPUSB_PUT.get(key, b"") + base64.b64decode(d.get("data") or "")
    except Exception:
        _TEMPUSB_PUT.pop(key, None)
        return
    if not d.get("last"):
        return
    buf = _TEMPUSB_PUT.pop(key, b"")
    full = os.path.join(st["path"], name.replace("/", os.sep))
    try:
        os.makedirs(os.path.dirname(full) or st["path"], exist_ok=True)
        with open(full, "wb") as f:
            f.write(buf)
        with _tempusb_lock:
            st["known"][name] = os.path.getmtime(full)      # do not mirror back
    except OSError as e:
        _print(f"[temp-usb] put {name}: {e}")


@sio.on("temp-usb-detach", namespace="/agent")
async def on_tempusb_detach(data):
    area_id = str((data or {}).get("id") or "")
    with _tempusb_lock:
        st = _tempusb.pop(area_id, None)
    if st:
        st["stop"].set()
        _print(f"[agent] temp-usb detached: {area_id}")
    _tempusb_emit("temp-usb-status", {"id": area_id, "state": "detached"})


@sio.on("screen-stop", namespace="/agent")
async def on_screen_stop(data):
    """Stops the screen streaming."""
    _screen_stream["audio"] = False                       # always turn off the sound too
    _h = _screen_stream.get("helper")
    if _h is not None and _h.alive:
        _h.send({"cmd": "audio", "enabled": False})
    _screen_stream["active"] = False
    # Also invalidate any still-open consent prompt (see "epoch"): otherwise a
    # late consent would start a stream nobody sees anymore - and would block
    # the next session.
    _screen_stream["epoch"] += 1
    _close_session_window()
    _session.update(active=False, granted=False)
    # A session that WE moved to the console is locked again at the end -
    # otherwise its desktop would stay open on the console screen.
    moved = _screen_stream.pop("tscon_session", None)
    if moved is not None and IS_WINDOWS:
        def _lock():
            try:
                _win_start_in_user_session(["rundll32.exe", "user32.dll,LockWorkStation"])
                _print(f"[screen] session {moved} locked again after the remote screen")
            except Exception as e:      # noqa: BLE001
                _print(f"[screen] locking session {moved} failed: {e}")
        threading.Thread(target=_lock, daemon=True).start()
    _print(f"[agent] {_at('log_screen_stopped')}")


@sio.on("screen-config", namespace="/agent")
async def on_screen_config(data):
    """Change quality/FPS during the session. The capture loop (or the helper
    via _screen_helper_loop) picks up the values automatically."""
    if not isinstance(data, dict):
        return
    try:
        if data.get("fps") is not None:
            _screen_stream["fps"] = max(1, min(60, int(data["fps"])))
        if data.get("quality") is not None:
            _screen_stream["quality"] = max(10, min(95, int(data["quality"])))
        if data.get("width") is not None:
            w = int(data["width"])
            _screen_stream["width"] = 0 if w <= 0 else max(320, min(3840, w))   # 0 = automatic
    except Exception:
        pass


@sio.on("screen-refresh", namespace="/agent")
async def on_screen_refresh(data=None):
    """Dashboard (reconnected / watchdog) wants a current frame immediately -
    even if nothing changed on the screen."""
    _screen_stream["force"] = True
    _screen_stream["wake"].set()
    _FLOW.reset()                     # discard possibly lost acknowledgements
    loop = asyncio.get_event_loop()
    if not _screen_stream.get("active"):
        # No stream here (agent restarted, session ended on the device ...):
        # tell the dashboard instead of letting it wait for frames forever.
        _screen_status(loop, "stopped", "agent_screen_stopped")
        return
    t = _screen_stream.get("thread")
    if t is None or not t.is_alive():
        # The session is granted but the capture thread died (crash in a
        # capture backend): restart it - no new consent needed, the stream
        # was never ended.
        _print("[agent] screen-refresh: capture thread not running -> restarting it")
        try:
            _screen_stream["thread"] = threading.Thread(target=_screen_capture_loop, args=(loop,), daemon=True)
            _screen_stream["thread"].start()
        except Exception as e:
            _print(f"[agent] restarting the capture thread failed: {e!r}")
            _screen_status(loop, "stopped", "agent_screen_stopped", str(e))
        return
    else:
        pass
    h = _screen_stream.get("helper")
    if h is not None and h.alive:
        h.send({"cmd": "refresh"})


@sio.on("screen-set-monitor", namespace="/agent")
async def on_screen_set_monitor(data):
    """Switches the streamed screen (multi-monitor). The capture loop picks up
    the choice automatically on the next frame."""
    if isinstance(data, dict) and data.get("monitor") is not None:
        try:
            # 0 = "all screens" (mss.monitors[0] = whole area of all monitors)
            _screen_stream["monitor"] = max(0, int(data["monitor"]))
            _print(f"[agent] {_at('log_monitor_switched', n=_screen_stream['monitor'])}")
        except Exception:
            pass


@sio.on("screen-users", namespace="/agent")
async def on_screen_users(data):
    """Dashboard asks: which users are logged in? (multi-user selection,
    Windows only). Reply back via 'screen-users'."""
    loop = asyncio.get_event_loop()
    users = []
    multi = False
    if IS_WINDOWS:
        users = await loop.run_in_executor(None, _win_logged_in_users)
        multi = len(users) > 1
    try:
        await sio.emit("screen-users", {
            "id": DEVICE_ID, "users": users, "multi": multi,
            "platform": platform.system(),
        }, namespace="/agent")
    except Exception:
        pass


@sio.on("registry", namespace="/agent")
async def on_registry(data):
    """Registry action (list/get/set/delete). Reply via 'registry-result'."""
    loop = asyncio.get_event_loop()
    op = (data or {}).get("op") or "list"
    rid = (data or {}).get("rid") or ""
    res = await loop.run_in_executor(None, registry_op, op, data or {})
    try:
        await sio.emit("registry-result", {"id": DEVICE_ID, "rid": rid, "op": op, **res}, namespace="/agent")
    except Exception:
        pass


@sio.on("wu-auto", namespace="/agent")
async def on_wu_auto(data):
    """Automatic Windows updates off/on (or status only when 'set' is missing)."""
    loop = asyncio.get_event_loop()
    if isinstance(data, dict) and "disabled" in data:
        res = await loop.run_in_executor(None, wu_set_auto, bool(data.get("disabled")))
    else:
        res = await loop.run_in_executor(None, wu_auto_status)
    try:
        await sio.emit("wu-auto", {"id": DEVICE_ID, **res}, namespace="/agent")
    except Exception:
        pass


# Conversion table for special keys from the browser to pynput
_SPECIAL_KEYS = {}
if _INPUT_AVAILABLE:
    _SPECIAL_KEYS = {
        "Enter": KeyboardKey.enter, "Backspace": KeyboardKey.backspace,
        "Tab": KeyboardKey.tab, "Escape": KeyboardKey.esc, " ": KeyboardKey.space,
        "ArrowUp": KeyboardKey.up, "ArrowDown": KeyboardKey.down,
        "ArrowLeft": KeyboardKey.left, "ArrowRight": KeyboardKey.right,
        "Delete": KeyboardKey.delete, "Home": KeyboardKey.home, "End": KeyboardKey.end,
        "PageUp": KeyboardKey.page_up, "PageDown": KeyboardKey.page_down,
        "Control": KeyboardKey.ctrl, "Alt": KeyboardKey.alt, "Shift": KeyboardKey.shift,
        "Meta": KeyboardKey.cmd,
    }
    for _bn, _pn in (("Insert", "insert"), ("CapsLock", "caps_lock"), ("PrintScreen", "print_screen"),
                     ("ContextMenu", "menu"), ("NumLock", "num_lock"), ("ScrollLock", "scroll_lock"),
                     ("Pause", "pause"), ("AltGraph", "alt_gr"), ("OS", "cmd")):
        if getattr(KeyboardKey, _pn, None) is not None:
            _SPECIAL_KEYS[_bn] = getattr(KeyboardKey, _pn)


def _resolve_key(name):
    """Browser key name -> pynput key (single characters stay characters,
    F1..F24 and other names pynput knows by their lowercase name)."""
    if not name:
        return None
    if name in _SPECIAL_KEYS:
        return _SPECIAL_KEYS[name]
    if len(name) == 1:
        return name
    return getattr(KeyboardKey, name.lower(), None) if _INPUT_AVAILABLE else None


@sio.on("update-agent", namespace="/agent")
async def on_update_agent(data):
    """
    Updates the agent by running the client install/update command in its own
    shell session (exactly as on the first install). The update script stops
    the running agent, replaces agent.py and restarts the service - so the
    command runs DETACHED from the agent process.
    """
    _print("[agent] update requested - starting the update command in its own shell...")
    await _emit_action_log("update", "received", "update command received")
    loop = asyncio.get_event_loop()
    detail = await loop.run_in_executor(None, _run_dist_command, "update")
    await _emit_action_log("update", detail.get("stage", "launched"), detail.get("detail", ""))
    try:
        asyncio.ensure_future(_watch_update_result())
    except Exception:
        pass


@sio.on("uninstall-agent", namespace="/agent")
async def on_uninstall_agent(data):
    """
    Uninstalls the agent: runs the uninstall script in its own shell (remove
    service/task, delete the program folder). Runs detached, since it ends its
    own process.
    """
    try:                       # a node without an agent would be orphaned
        _node_service_remove(); shutil.rmtree(NODE_DIR, ignore_errors=True)
    except Exception:
        pass
    _print("[agent] uninstall requested - starting the uninstall command in its own shell...")
    await _emit_action_log("uninstall", "received", "uninstall command received")
    loop = asyncio.get_event_loop()
    detail = await loop.run_in_executor(None, _run_dist_command, "uninstall")
    await _emit_action_log("uninstall", detail.get("stage", "launched"), detail.get("detail", ""))


async def _report_update_failure() -> bool:
    """Did the update script leave a failure (.update_failed)?
    Then report to the dashboard: the update was aborted or rolled back, the
    agent keeps running with the previous version."""
    f = Path(__file__).resolve().parent / ".update_failed"
    try:
        if not f.exists():
            return False
        reason = f.read_text(encoding="utf-8", errors="replace").strip()[:500]
        f.unlink()
    except Exception:
        return False
    _print(f"[agent] UPDATE FAILED - continuing with the previous version: {reason}")
    await _emit_action_log("update", "error",
                           f"Update failed, agent continues with version {AGENT_VERSION}: {reason}")
    return True


async def _watch_update_result(minutes: int = 20):
    """After starting an update: if the script aborts BEFORE the swap, this
    agent is never restarted - then fetch the reason here and report it."""
    for _ in range(minutes * 6):
        await asyncio.sleep(10)
        try:
            if await _report_update_failure():
                return
        except Exception:
            pass


async def _emit_action_log(kind: str, stage: str, detail: str = ""):
    """Reports to the backend (and thus the dashboard) what happens during update/uninstall.
    Offline -> kept in the offline queue and sent after reconnecting."""
    payload = {"id": DEVICE_ID, "kind": kind, "stage": stage, "detail": detail, "agent_version": AGENT_VERSION}
    if not sio.connected:
        _offline_queue_add("agent-action-log", payload)
        return
    try:
        await sio.emit("agent-action-log", payload, namespace="/agent")
    except Exception:
        _offline_queue_add("agent-action-log", payload)


def _win_task_started(name: str, wait_s: int = 20) -> bool:
    """Did the scheduled task really start (running now, or last run within
    the last 2 minutes with a result other than "has not run yet")?"""
    ps = ("$i=Get-ScheduledTaskInfo -TaskName '" + name.replace("'", "''") + "' -ErrorAction SilentlyContinue; "
          "$t=Get-ScheduledTask -TaskName '" + name.replace("'", "''") + "' -ErrorAction SilentlyContinue; "
          "if($t -and $t.State -eq 'Running'){'RUN'} elseif($i -and $i.LastRunTime -gt (Get-Date).AddMinutes(-2) "
          "-and $i.LastTaskResult -ne 267011){'RAN ' + $i.LastTaskResult} else {'NO'}")
    end = time.time() + wait_s
    while True:
        try:
            r = _run(["powershell", "-NoProfile", "-NonInteractive", "-Command", ps], timeout=30)
            out = (r.stdout or "").strip()
            if out.startswith(("RUN", "RAN")):
                _print(f"[agent] task '{name}': {out}")
                return True
        except Exception:
            pass
        if time.time() > end:
            return False
        time.sleep(2)


def _run_dist_command(kind: str):
    """
    Starts the update or uninstall command as a STANDALONE process that
    survives the death of the agent process (the script stops the agent itself).

    Linux: we start the command as a TRANSIENT systemd service
    (`systemd-run --collect`). Such a service runs in its OWN cgroup,
    independent of the agent's service. This way it reliably survives the
    `systemctl stop bytera-agent` (whose KillMode=control-group would otherwise
    drag along all child processes - that was the reason the uninstall
    previously appeared to do nothing).

    kind: 'update' | 'uninstall'

    The exact command is written to the agent log, so it can be run by hand on
    the client for testing.
    """
    import shutil

    try:
        if IS_WINDOWS:
            import base64
            fname = "update.ps1" if kind == "update" else "uninstall.ps1"
            url = f"{BACKEND_URL}/agent-dist/{fname}"
            inner_ps = f"iwr '{url}' -UseBasicParsing | iex"
            enc = base64.b64encode(inner_ps.encode("utf-16-le")).decode()
            taskname = "ByteraRmmUpdate" if kind == "update" else "ByteraRmmUninstall"
            event_id = "812" if kind == "update" else "811"
            tr = f"powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand {enc}"

            _print(f"[agent] {kind}: exact command (Windows, ELEVATED PowerShell):")
            _print(f'         powershell -NoProfile -ExecutionPolicy Bypass -Command "{inner_ps}"')

            # (A) Preferred: trigger a pre-authorized SYSTEM task via an EVENT.
            #     This needs NO admin rights in the agent - the task scheduler
            #     runs the script as SYSTEM. Prerequisite: elevate.ps1 was run
            #     once (or the installer set up the tasks).
            try:
                q = _run(["schtasks", "/query", "/tn", taskname],
                                   capture_output=True, text=True)
                task_exists = (q.returncode == 0)
            except Exception:
                task_exists = False
            # With admin rights (agent as service = SYSTEM) the agent creates
            # the task itself with the CURRENT command (B) and checks that it
            # really starts. The pre-installed event task (A) is only for agents
            # without admin rights: it was created once by elevate.ps1, may hold
            # an old command/address - and if its event subscription does not
            # fire, nothing happened and the dashboard waited 7 minutes.
            admin = _vd2_admin()
            if task_exists and not admin:
                triggered = False
                trig_err = ""
                # Primary: Write-EventLog -> the provider is guaranteed 'ByteraRMM'
                # (reliably matches the SYSTEM task's event subscription).
                try:
                    w = _run(
                        ["powershell", "-NoProfile", "-Command",
                         f"Write-EventLog -LogName Application -Source 'ByteraRMM' "
                         f"-EventId {event_id} -EntryType Information -Message 'rmm {kind}'"],
                        capture_output=True, text=True,
                    )
                    triggered = (w.returncode == 0)
                    if not triggered:
                        trig_err = (w.stderr or w.stdout or "").strip()
                except Exception as e:
                    trig_err = str(e)
                # Fallback: eventcreate (if Write-EventLog is unavailable/faulty)
                if not triggered:
                    try:
                        ev = _run(
                            ["eventcreate", "/L", "Application", "/SO", "ByteraRMM",
                             "/T", "INFORMATION", "/ID", event_id, "/D", f"rmm {kind}"],
                            capture_output=True, text=True,
                        )
                        triggered = (ev.returncode == 0)
                        if not triggered:
                            trig_err = (ev.stderr or ev.stdout or "").strip()
                    except Exception as e:
                        trig_err = str(e)
                if triggered and _win_task_started(taskname, 25):
                    _print(f"[agent] {kind}: SYSTEM task '{taskname}' triggered via event {event_id} (elevated).")
                    return {"stage": "launched",
                            "detail": f"SYSTEM task '{taskname}' triggered via event (elevated)."}
                if triggered:
                    _print(f"[agent] event {event_id} written, but task '{taskname}' did not start - "
                           f"trying schtasks /run")
                    try:
                        _run(["schtasks", "/run", "/tn", taskname], capture_output=True, text=True)
                    except Exception:
                        pass
                    if _win_task_started(taskname, 20):
                        return {"stage": "launched",
                                "detail": f"SYSTEM task '{taskname}' started directly (event did not fire)."}
                else:
                    _print(f"[agent] event trigger failed: {trig_err}")

            # (B) Otherwise: create the SYSTEM task directly (only works if the agent is elevated).
            #     Own task name, so the event task of elevate.ps1 stays untouched.
            created = False
            schtasks_err = ""
            now_task = taskname + "Now"
            try:
                r = _run(
                    ["schtasks", "/create", "/tn", now_task, "/ru", "SYSTEM",
                     "/rl", "HIGHEST", "/sc", "ONCE", "/st", "00:00", "/f", "/tr", tr],
                    capture_output=True, text=True,
                )
                if r.returncode == 0:
                    _run(["schtasks", "/run", "/tn", now_task],
                                   capture_output=True, text=True)
                    created = _win_task_started(now_task, 25)
                    if created:
                        _print(f"[agent] {kind} command started as SYSTEM task '{now_task}'.")
                    else:
                        schtasks_err = f"task '{now_task}' was created but did not start"
                        _print(f"[agent] {schtasks_err} - fallback.")
                else:
                    schtasks_err = (r.stderr or r.stdout or "").strip()
                    _print(f"[agent] schtasks (SYSTEM) failed: {schtasks_err} - fallback.")
            except Exception as e:
                schtasks_err = str(e)
                _print(f"[agent] schtasks call failed ({e}) - fallback.")
            if created:
                return {"stage": "launched", "detail": f"SYSTEM task '{now_task}' started (current update command)."}

            # (C) Fallback: detached PowerShell with the agent's rights (only
            #     enough if the agent already runs elevated). Antivirus/ASR rules
            #     or the job object of the task often refuse this with
            #     "[WinError 5] Access is denied" -> (D).
            flags = 0x00000008 | 0x00000200  # DETACHED_PROCESS | NEW_PROCESS_GROUP
            try:
                subprocess.Popen(
                    ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass",
                     "-Command", inner_ps],
                    creationflags=flags, close_fds=True,
                )
            except OSError as e:
                _print(f"[agent] starting PowerShell refused ({e}) - Python updater.")
                if kind == "update":
                    try:
                        return _py_self_update()
                    except Exception as e2:
                        return {"stage": "error", "detail": (
                            f"Update could not be started. SYSTEM task: {'missing' if not task_exists else 'trigger failed'}"
                            f"{(' (' + schtasks_err[:160] + ')') if schtasks_err else ''}; PowerShell: {e}; "
                            f"Python updater: {e2}. Fix once as administrator on the device: "
                            f"powershell -NoProfile -ExecutionPolicy Bypass -Command "
                            f"\"iwr '{BACKEND_URL}/agent-dist/elevate.ps1' -UseBasicParsing | iex\"")}
                raise
            _print(f"[agent] {kind} command (Windows fallback, detached) started.")
            return {"stage": "launched-fallback",
                    "detail": ("No elevated path available (agent not running as admin and "
                               "no maintenance tasks installed). Run ONCE as administrator: "
                               f"powershell -NoProfile -ExecutionPolicy Bypass -Command "
                               f"\"iwr '{BACKEND_URL}/agent-dist/elevate.ps1' -UseBasicParsing | iex\"")}
        else:
            fname = "update.sh" if kind == "update" else "uninstall.sh"
            url = f"{BACKEND_URL}/agent-dist/{fname}"
            inner = f"curl -fsSL '{url}' | bash"
            logf = f"/tmp/bytera-agent-{kind}.log"
            _print(f"[agent] {kind}: exact command (Linux, as root):")
            _print(f"         {inner}   (Log: {logf})")

            if IS_MACOS:
                # Own session; the launchd job has AbandonProcessGroup, so the script survives
                # stopping the agent.
                subprocess.Popen(["/bin/bash", "-c", f"{inner} >{logf} 2>&1"], start_new_session=True, close_fds=True,
                                 stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                return {"stage": "launched", "detail": f"script started (log: {logf})"}
            systemd_run = shutil.which("systemd-run") or (
                "/usr/bin/systemd-run" if os.path.exists("/usr/bin/systemd-run") else None
            )
            launched = False
            if systemd_run:
                try:
                    # Transient, independent service (own cgroup) -> survives
                    # stopping the agent service. --collect cleans it up at the end.
                    subprocess.Popen(
                        [systemd_run, "--collect", "--quiet",
                         "bash", "-c", f"{inner} >{logf} 2>&1"],
                        start_new_session=True, close_fds=True,
                    )
                    launched = True
                    _print(f"[agent] {kind} command started via systemd-run (transient service).")
                except Exception as e:
                    _print(f"[agent] systemd-run failed ({e}) - using fallback.")
            if not launched:
                # Fallback without systemd: fully detached shell (setsid+nohup+&).
                subprocess.Popen(
                    ["setsid", "bash", "-c", f"nohup {inner} >{logf} 2>&1 &"],
                    start_new_session=True, close_fds=True,
                )
                _print(f"[agent] {kind} command started via setsid/nohup (fallback).")
                return {"stage": "launched-fallback",
                        "detail": f"started without systemd (log: {logf})"}
            return {"stage": "launched", "detail": f"systemd-run started (log: {logf})"}
    except Exception as e:
        _print(f"[agent] {kind} command failed: {e}")
        return {"stage": "error", "detail": str(e)}
    return {"stage": "launched", "detail": ""}


# --------------------------------------------------------------
# Python self-update (Windows fallback without PowerShell)
# --------------------------------------------------------------
# Used when neither the SYSTEM maintenance task nor a PowerShell process can
# be started (e.g. "[WinError 5] Access is denied" from antivirus/ASR rules).
# The agent downloads agent.zip ITSELF, unpacks it next to the installation and
# starts a small updater with ITS OWN Python (python -> python is allowed where
# python -> powershell is blocked). The updater waits for the agent to exit,
# keeps a backup of the replaced files, copies the new version (identity files
# .env/.device-id/.agent-key and the venv stay), updates the packages and starts
# the agent task again. Not connected within 180 s -> restore the backup and
# write .update_failed (the old agent reports it to the dashboard).
_PY_UPDATER = r"""
import os, sys, time, shutil, subprocess, pathlib
inst = pathlib.Path(sys.argv[1]); new = pathlib.Path(sys.argv[2]); pid = int(sys.argv[3]); task = sys.argv[4]
bak = new.parent / "backup"
log = open(new.parent / "py-update.log", "a", encoding="utf-8")
def p(*a):
    print(time.strftime("%H:%M:%S"), *a, file=log, flush=True)
def alive(pid):
    try:
        out = subprocess.run(["tasklist", "/FI", f"PID eq {pid}", "/NH"], capture_output=True, text=True, timeout=20).stdout
        return str(pid) in out
    except Exception:
        return False
KEEP = {".env", ".device-id", ".agent-key", "venv", "agent.log", ".connected", ".updated", ".update_failed", "node"}
def fail(reason):
    p("ROLLBACK:", reason)
    try:
        if bak.exists():
            for f in bak.iterdir():
                d = inst / f.name
                if d.is_dir() and not d.is_symlink(): shutil.rmtree(d, ignore_errors=True)
                (shutil.copytree if f.is_dir() else shutil.copy2)(f, d)
        (inst / ".update_failed").write_text(reason, encoding="utf-8")
    except Exception as e:
        p("rollback error", e)
    subprocess.run(["schtasks", "/run", "/tn", task], capture_output=True)
    sys.exit(1)
p("waiting for agent pid", pid)
for _ in range(60):
    if not alive(pid): break
    time.sleep(1)
subprocess.run(["schtasks", "/end", "/tn", task], capture_output=True)
time.sleep(2)
try:
    shutil.rmtree(bak, ignore_errors=True); bak.mkdir(parents=True)
    for f in new.iterdir():
        if f.name in KEEP: continue
        d = inst / f.name
        if d.exists():
            (shutil.copytree if d.is_dir() else shutil.copy2)(d, bak / f.name)
    for f in new.iterdir():
        if f.name in KEEP: continue
        d = inst / f.name
        if d.is_dir() and not d.is_symlink(): shutil.rmtree(d, ignore_errors=True)
        (shutil.copytree if f.is_dir() else shutil.copy2)(f, d)
except Exception as e:
    fail(f"copying the new files failed: {e}")
py = inst / "venv" / "Scripts" / "python.exe"
if py.exists() and (inst / "requirements.txt").exists():
    r = subprocess.run([str(py), "-m", "pip", "install", "-r", str(inst / "requirements.txt"), "--quiet"],
                       capture_output=True, text=True, timeout=900)
    p("pip rc", r.returncode, (r.stdout + r.stderr)[-800:])
for f in (".connected", ".update_failed"):
    try: (inst / f).unlink()
    except FileNotFoundError: pass
(inst / ".updated").write_text("py-updater", encoding="utf-8")
subprocess.run(["schtasks", "/run", "/tn", task], capture_output=True)
for _ in range(180):
    if (inst / ".connected").exists():
        p("new agent connected"); shutil.rmtree(bak, ignore_errors=True); sys.exit(0)
    time.sleep(1)
fail("new version did not connect to the server within 180 s (Python updater)")
"""


def _py_self_update() -> dict:
    import io
    import zipfile
    inst = Path(__file__).resolve().parent
    work = Path(os.environ.get("ProgramData") or r"C:\ProgramData") / "ByteraRmmAgent-update"
    shutil.rmtree(work, ignore_errors=True)
    (work / "new").mkdir(parents=True, exist_ok=True)
    blob = _backend_fetch("/agent-dist/agent.zip", timeout=300)
    with zipfile.ZipFile(io.BytesIO(blob)) as z:
        for n in z.namelist():
            if n.startswith(("/", "\\")) or ".." in Path(n).parts:
                raise RuntimeError(f"unsafe path in agent.zip: {n}")
        z.extractall(work / "x")
    src = work / "x" / "agent"
    if not (src / "agent.py").exists():
        raise RuntimeError("agent.zip is incomplete (agent/agent.py missing)")
    shutil.rmtree(work / "new", ignore_errors=True)
    shutil.copytree(src, work / "new")
    (work / "updater.py").write_text(_PY_UPDATER, encoding="utf-8")
    pyw = Path(sys.executable)                       # venv pythonw.exe (windowless) of the agent
    task = "ByteraRmmAgent"
    args = [str(pyw), str(work / "updater.py"), str(inst), str(work / "new"), str(os.getpid()), task]
    base = 0x00000008 | 0x00000200 | 0x08000000      # DETACHED | NEW_PROCESS_GROUP | NO_WINDOW
    try:
        subprocess.Popen(args, creationflags=base | 0x01000000, close_fds=True)   # + BREAKAWAY_FROM_JOB
    except OSError:
        subprocess.Popen(args, creationflags=base, close_fds=True)
    _print("[agent] Python updater started - the agent exits in 3 s for the swap.")
    def _bye():
        time.sleep(3)
        os._exit(0)
    threading.Thread(target=_bye, daemon=True).start()
    return {"stage": "launched-fallback",
            "detail": "PowerShell was refused ([WinError 5]) - Python updater started "
                      f"(log: {work}\\py-update.log)."}


# ====================================================================
# Quarantine / isolation
# --------------------------------------------------------------------
# The device may only talk to the RMM backend (and the relay on the same
# server) - everything else in and out is blocked. Remote access (terminal,
# explorer, screen, scripts) keeps working because it runs over the backend.
#   Windows: own firewall rule group "BYTERA Quarantine" + firewall policy
#            block inbound/outbound (previous policy is saved and restored)
#   Linux:   own nftables table "inet bytera_quarantine" (policy drop)
# DNS: the backend name is pinned in the hosts file, DNS itself is blocked -
# so only the backend name resolves.
# Lockout protection (chosen in the dashboard): auto_release_min = None ->
# stays until released from the dashboard (or on site); a number -> released
# automatically when the backend was unreachable for that many minutes.
# The state survives a reboot (.quarantine.json) and is re-applied at start.
# ====================================================================
_QUAR_FILE = Path(__file__).resolve().parent / ".quarantine.json"
_QUAR_GROUP = "BYTERA Quarantine"
_HOSTS_MARK = "# bytera-quarantine"
_QUAR_MSG = "Dieses Gerät wurde durch BYTERA RMM isoliert."
_quar_state = {"last_ok": time.time(), "watch": None}


def _quar_load() -> dict:
    try:
        return json.loads(_QUAR_FILE.read_text(encoding="utf-8"))
    except Exception:
        return {}


def _quar_targets(extra: list | None = None) -> list:
    """[(ip, port|None)] the device may still reach."""
    import socket as _so
    from urllib.parse import urlparse
    out = []
    u = urlparse(BACKEND_URL)
    hosts = [(u.hostname, None)]                     # all ports of the backend server (relay runs there too)
    for e in extra or []:
        h, _, pt = str(e).strip().rpartition(":") if str(e).count(":") == 1 else (str(e).strip(), "", "")
        hosts.append((h or str(e).strip(), int(pt) if pt.isdigit() else None))
    for h, pt in hosts:
        if not h:
            continue
        try:
            for info in _so.getaddrinfo(h, None):
                ip = info[4][0]
                if (ip, pt) not in out:
                    out.append((ip, pt))
        except Exception:
            _print(f"[quarantine] could not resolve {h}")
    return out


def _quar_hosts_pin(enable: bool) -> None:
    from urllib.parse import urlparse
    hf = Path(r"C:\Windows\System32\drivers\etc\hosts") if IS_WINDOWS else Path("/etc/hosts")
    try:
        lines = [l for l in hf.read_text(encoding="utf-8", errors="replace").splitlines() if _HOSTS_MARK not in l]
        if enable:
            import socket as _so
            host = urlparse(BACKEND_URL).hostname or ""
            if host and not host.replace(".", "").isdigit():
                try:
                    ip = _so.gethostbyname(host)
                    lines.append(f"{ip} {host} {_HOSTS_MARK}")
                except Exception:
                    pass
        hf.write_text("\n".join(lines) + "\n", encoding="utf-8")
    except Exception as e:
        _print(f"[quarantine] hosts file: {e}")


def _quar_apply_windows(targets: list) -> None:
    st = _quar_load()
    if "prev_policy" not in st:
        r = _run(["netsh", "advfirewall", "show", "allprofiles", "firewallpolicy"])
        st["prev_policy"] = (r.stdout or "")[:4000]
        r2 = _run(["netsh", "advfirewall", "show", "allprofiles", "state"])
        st["prev_state"] = (r2.stdout or "")[:4000]
        _QUAR_FILE.write_text(json.dumps(st), encoding="utf-8")
    _run(["netsh", "advfirewall", "firewall", "delete", "rule", f"name={_QUAR_GROUP}"])
    for ip, pt in targets:
        for d in ("out", "in"):
            cmd = ["netsh", "advfirewall", "firewall", "add", "rule", f"name={_QUAR_GROUP}", f"dir={d}",
                   "action=allow", f"remoteip={ip}", "enable=yes", "profile=any"]
            if pt:
                cmd += ["protocol=tcp", f"remoteport={pt}" if d == "out" else "localport=any"]
            r = _run(cmd)
            if r.returncode != 0:
                raise RuntimeError(f"firewall rule for {ip} failed: {(r.stdout or r.stderr or '').strip()[:200]}")
    r = _run(["netsh", "advfirewall", "set", "allprofiles", "state", "on"])
    r = _run(["netsh", "advfirewall", "set", "allprofiles", "firewallpolicy", "blockinbound,blockoutbound"])
    if r.returncode != 0:
        raise RuntimeError(f"setting the firewall policy failed: {(r.stdout or r.stderr or '').strip()[:200]}")


def _quar_release_windows() -> None:
    st = _quar_load()
    _run(["netsh", "advfirewall", "firewall", "delete", "rule", f"name={_QUAR_GROUP}"])
    prev = st.get("prev_policy") or ""
    # Restore per profile what was there (default: block inbound, allow outbound).
    for prof in ("domainprofile", "privateprofile", "publicprofile"):
        pol = "blockinbound,allowoutbound"
        sect = prev.lower().split(prof.replace("profile", " profile"))
        if len(sect) > 1:
            seg = sect[1][:400]
            if "allowinbound" in seg:
                pol = "allowinbound," + ("blockoutbound" if "blockoutbound" in seg else "allowoutbound")
            elif "blockinboundalways" in seg:
                pol = "blockinboundalways," + ("blockoutbound" if "blockoutbound" in seg else "allowoutbound")
            else:
                pol = "blockinbound," + ("blockoutbound" if "blockoutbound" in seg else "allowoutbound")
        _run(["netsh", "advfirewall", "set", prof, "firewallpolicy", pol])
    prev_state = (st.get("prev_state") or "").lower()
    if prev_state and "off" in prev_state and "on" not in prev_state.replace("off", ""):
        _run(["netsh", "advfirewall", "set", "allprofiles", "state", "off"])


def _quar_apply_linux(targets: list) -> None:
    import shutil as _sh
    if not _sh.which("nft"):
        raise RuntimeError("nftables (nft) is not installed - quarantine needs it on Linux.")
    rules = ["table inet bytera_quarantine {",
             " chain input { type filter hook input priority -10; policy drop;",
             "  iif lo accept", "  ct state established,related accept"]
    outr = [" chain output { type filter hook output priority -10; policy drop;",
            "  oif lo accept", "  ct state established,related accept"]
    for ip, pt in targets:
        fam = "ip6" if ":" in ip else "ip"
        rules.append(f"  {fam} saddr {ip} accept")
        outr.append(f"  {fam} daddr {ip} {'tcp dport ' + str(pt) + ' ' if pt else ''}accept")
    script = "\n".join(rules + [" }"] + outr + [" }", "}"]) + "\n"
    _run(["nft", "delete", "table", "inet", "bytera_quarantine"])
    r = subprocess.run(["nft", "-f", "-"], input=script, capture_output=True, text=True, timeout=30)
    if r.returncode != 0:
        raise RuntimeError(f"nft failed: {(r.stderr or r.stdout).strip()[:300]}")


def _quar_release_linux() -> None:
    _run(["nft", "delete", "table", "inet", "bytera_quarantine"])


def _quar_user_message(text: str) -> None:
    try:
        if IS_WINDOWS:
            import ctypes
            from ctypes import wintypes
            wts = ctypes.WinDLL("wtsapi32")
            sid = ctypes.windll.kernel32.WTSGetActiveConsoleSessionId()
            title = "BYTERA RMM"
            resp = wintypes.DWORD()
            wts.WTSSendMessageW(None, sid, title, len(title) * 2, text, len(text) * 2,
                                0x40 | 0x1000, 0, ctypes.byref(resp), False)   # MB_ICONINFORMATION|SYSTEMMODAL, no wait
        else:
            subprocess.run(["wall", text], capture_output=True, timeout=10)
    except Exception as e:
        _print(f"[quarantine] user message: {e}")


def _quarantine_set(enable: bool, extra: list | None = None, auto_release_min=None,
                    message: str = "", by: str = "") -> dict:
    if enable and IS_MACOS:
        return {"ok": False, "error": "Quarantine is not available on macOS yet."}
    if enable:
        targets = _quar_targets(extra)
        if not targets:
            return {"ok": False, "error": "The backend address could not be resolved - not isolating "
                                          "(the device would lose the connection)."}
        _quar_hosts_pin(True)
        try:
            (_quar_apply_windows if IS_WINDOWS else _quar_apply_linux)(targets)
        except Exception as e:
            try:
                (_quar_release_windows if IS_WINDOWS else _quar_release_linux)()
            except Exception:
                pass
            _quar_hosts_pin(False)
            return {"ok": False, "error": str(e)}
        st = _quar_load()
        st.update({"active": True, "since": int(time.time()), "by": by, "extra": extra or [],
                   "auto_release_min": auto_release_min, "targets": [list(t) for t in targets]})
        _QUAR_FILE.write_text(json.dumps(st), encoding="utf-8")
        _quar_state["last_ok"] = time.time()
        _quar_start_watch()
        _quar_user_message(message or _QUAR_MSG)
        shown = ["%s:%s" % (i, p or "*") for i, p in targets]
        _print("[quarantine] ACTIVE - allowed: " + ", ".join(shown))
        return {"ok": True, "active": True, "targets": shown}
    try:
        (_quar_release_windows if IS_WINDOWS else _quar_release_linux)()
    finally:
        _quar_hosts_pin(False)
        try:
            _QUAR_FILE.unlink()
        except FileNotFoundError:
            pass
    _print("[quarantine] released")
    return {"ok": True, "active": False}


def _quar_start_watch() -> None:
    if _quar_state.get("watch"):
        return

    def loop():
        while True:
            time.sleep(30)
            st = _quar_load()
            if not st.get("active"):
                _quar_state["watch"] = None
                return
            if sio.connected:
                _quar_state["last_ok"] = time.time()
                continue
            lim = st.get("auto_release_min")
            if lim and time.time() - _quar_state["last_ok"] > float(lim) * 60:
                _print(f"[quarantine] backend unreachable for {lim} min - automatic release (lockout protection)")
                _quarantine_set(False)
                _offline_queue_add("agent-action-log", {"id": DEVICE_ID, "kind": "quarantine", "stage": "released",
                                                       "detail": f"automatically released: backend unreachable for {lim} min",
                                                       "agent_version": AGENT_VERSION})
                _quar_state["watch"] = None
                return
    t = threading.Thread(target=loop, daemon=True, name="quarantine-watch")
    _quar_state["watch"] = t
    t.start()


def _quarantine_boot() -> None:
    """At agent start: re-apply an active quarantine (nftables is not persistent)."""
    st = _quar_load()
    if st.get("active"):
        try:
            if not IS_WINDOWS:
                _quar_apply_linux([tuple(x) for x in st.get("targets") or []] or _quar_targets(st.get("extra")))
            _quar_start_watch()
            _print("[quarantine] still active (re-applied after start)")
        except Exception as e:
            _print(f"[quarantine] re-apply failed: {e}")


@sio.on("quarantine", namespace="/agent")
async def on_quarantine(data):
    rid = data.get("requestId")
    loop = asyncio.get_event_loop()
    try:
        res = await loop.run_in_executor(None, _quarantine_set, bool(data.get("enable")), data.get("allow") or [],
                                         data.get("auto_release_min"), data.get("message") or "", data.get("by") or "")
        if not res.get("ok"):
            await sio.emit("fs-op-result", {"requestId": rid, "error": res.get("error")}, namespace="/agent")
        else:
            await sio.emit("fs-op-result", {"requestId": rid, **res}, namespace="/agent")
    except Exception as e:
        await sio.emit("fs-op-result", {"requestId": rid, "error": str(e)}, namespace="/agent")


# --------------------------------------------------------------
# Offline queue: reports made while the backend is unreachable are kept
# (.offline-queue.jsonl, max 2000) and sent on the next connection.
# --------------------------------------------------------------
_OFFLINE_Q = Path(__file__).resolve().parent / ".offline-queue.jsonl"


def _offline_queue_add(event: str, payload: dict) -> None:
    try:
        payload = {**payload, "offline_ts": int(time.time())}
        with _OFFLINE_Q.open("a", encoding="utf-8") as f:
            f.write(json.dumps({"e": event, "p": payload}) + "\n")
        lines = _OFFLINE_Q.read_text(encoding="utf-8").splitlines()
        if len(lines) > 2000:
            _OFFLINE_Q.write_text("\n".join(lines[-2000:]) + "\n", encoding="utf-8")
    except Exception:
        pass


async def _offline_queue_flush() -> None:
    try:
        if not _OFFLINE_Q.exists():
            return
        lines = _OFFLINE_Q.read_text(encoding="utf-8").splitlines()
        _OFFLINE_Q.unlink()
    except Exception:
        return
    for ln in lines:
        try:
            m = json.loads(ln)
            await sio.emit(m["e"], m["p"], namespace="/agent")
        except Exception:
            continue
    if lines:
        _print(f"[agent] {len(lines)} queued offline report(s) sent")


# --------------------------------------------------------------
# Clipboard synchronization (Remote Screen)
# --------------------------------------------------------------
# The dashboard can send the local clipboard to this PC
# (screen-input type="clipboard-set") or query this PC's clipboard
# (screen-clipboard-get -> reply event "screen-clipboard").
# pyperclip is used (installed automatically via bootstrap); if that fails,
# a clear error is reported back.

def _clipboard_get() -> str:
    import pyperclip
    return pyperclip.paste() or ""


def _clipboard_set(text: str) -> None:
    import pyperclip
    pyperclip.copy(text or "")


# --- Automatic clipboard sync (like AnyDesk) ---------------------------------
# During an active screen session a thread watches this PC's clipboard and
# PUSHES changes to the dashboard on its own (event "screen-clipboard" with
# push=True). The reverse direction (dashboard -> device) still goes via
# screen-input type="clipboard-set".
# "suppress" remembers the text last set BY THE DASHBOARD, so the watcher does
# not send it back as a "new change" (ping-pong).
_clip_watch = {"thread": None, "suppress": ""}
_CLIP_MAX = 512 * 1024          # do not auto-transfer very large contents


def _clipboard_watch_loop(loop):
    last = None
    first = True
    while _screen_stream["active"]:
        try:
            if sio.connected and _session_perm("clipboard"):
                text = _clipboard_get()
                if first:
                    last = text          # do not push existing content at startup
                    first = False
                elif text and text != last:
                    last = text
                    if text != _clip_watch.get("suppress") and len(text) <= _CLIP_MAX:
                        _session_emit(loop, "screen-clipboard",
                                      {"text": text, "push": True})
        except Exception:
            pass                        # no clipboard access: quietly keep trying
        time.sleep(1.2)
    _clip_watch["thread"] = None


def _start_clipboard_watch(loop) -> None:
    # Windows service (session 0): the user's clipboard is not visible from
    # here - there the HELPER in the user session watches it
    # (reply "clip" -> _handle_session_reply).
    if _needs_session_helper():
        return
    t = _clip_watch.get("thread")
    if t is not None and t.is_alive():
        return
    t = threading.Thread(target=_clipboard_watch_loop, args=(loop,), daemon=True)
    _clip_watch["thread"] = t
    t.start()


@sio.on("screen-clipboard-get", namespace="/agent")
async def on_screen_clipboard_get(data):
    """Reads the local clipboard and sends it back to the dashboard."""
    if not _session_perm("clipboard"):
        await sio.emit("screen-clipboard", {"id": DEVICE_ID, "error": "Clipboard blocked by the user.",
                                            "code": "agent_clip_blocked"}, namespace="/agent")
        return
    loop = asyncio.get_event_loop()
    try:
        text = await loop.run_in_executor(None, _clipboard_get)
        await sio.emit("screen-clipboard", {"id": DEVICE_ID, "text": text},
                       namespace="/agent")
    except Exception as e:
        await sio.emit("screen-clipboard", {"id": DEVICE_ID, "error": str(e)},
                       namespace="/agent")


@sio.on("screen-input", namespace="/agent")
async def on_screen_input(data):
    """
    Simulates a mouse/keyboard input coming from the dashboard.
    data.type is one of: "move", "click", "scroll", "key", "text", "combo"
    """
    # Permissions from the session window (toggled by the user).
    kind = (data or {}).get("type")
    if kind == "clipboard-set":
        if not _session_perm("clipboard"):
            return
        # Remember the text set by the dashboard, so the clipboard watcher does
        # not send it right back as a "change at the device".
        _clip_watch["suppress"] = str((data or {}).get("text") or "")
    elif not _session_perm("input"):
        return
    # Is a helper running in the user session? Then the input MUST be performed
    # there - from session 0 no click reaches the desktop.
    if kind not in ("move", "clipboard-set"):
        _screen_kick()               # a reaction is coming -> priority frame
    helper = _screen_stream.get("helper")
    if helper is not None and helper.alive:
        helper.send({"cmd": "input", "data": data})
        return

    if not _INPUT_AVAILABLE:
        return
    # Input simulation is blocking -> ONE worker thread in arrival order.
    # Previously every event went to the shared thread pool: "down" and "up"
    # or two typed letters could overtake each other there, so clicks landed
    # as drags and typed text came out scrambled.
    _input_queue_put(data)


def _screen_kick() -> None:
    """Someone clicked/typed: capture a priority frame right away and keep the
    full frame rate for a moment (the reaction usually takes a few frames)."""
    now = time.time()
    _screen_stream["input_at"] = now
    _screen_stream["prio"] = True
    _screen_stream["boost_until"] = now + 1.5
    _screen_stream["wake"].set()


_INPUT_Q: "_queue_mod.Queue | None" = None


def _input_queue_put(data) -> None:
    global _INPUT_Q
    import queue as _queue_mod
    if _INPUT_Q is None:
        _INPUT_Q = _queue_mod.Queue()
        threading.Thread(target=_input_worker, name="screen-input", daemon=True).start()
    _INPUT_Q.put(data)


def _input_worker() -> None:
    import queue as _queue_mod
    while True:
        data = _INPUT_Q.get()
        # Pure mouse moves pile up when the line stutters: only the last one
        # counts, intermediate positions are skipped (clicks/keys never are).
        if data.get("type") == "move":
            while True:
                try:
                    nxt = _INPUT_Q.get_nowait()
                except _queue_mod.Empty:
                    break
                if nxt.get("type") == "move":
                    data = nxt
                    continue
                _apply_input(data)
                data = nxt
                break
        _apply_input(data)


def _apply_input(data):
    """Performs the actual input simulation (runs in the thread pool)."""
    try:
        kind = data.get("type")
        # The streamed monitor can have an offset from the whole area (e.g. a
        # second monitor on the right). Browser coordinates are relative to the
        # streamed image -> add the offset so the click lands on the right
        # monitor.
        ox = int(_screen_stream.get("mon_left", 0) or 0)
        oy = int(_screen_stream.get("mon_top", 0) or 0)

        def _pos(d):
            return (int(d["x"]) + ox, int(d["y"]) + oy)

        def _btn(d):
            return {"right": MouseButton.right, "middle": MouseButton.middle}.get(
                d.get("button"), MouseButton.left)

        if kind == "move":
            _mouse.position = _pos(data)

        elif kind == "click":
            _mouse.position = _pos(data)
            _mouse.click(_btn(data), 1)

        elif kind == "down":
            # PRESS the mouse button and hold it (start of a drag)
            _mouse.position = _pos(data)
            _mouse.press(_btn(data))

        elif kind == "up":
            # RELEASE the mouse button (end of a drag)
            _mouse.position = _pos(data)
            _mouse.release(_btn(data))

        elif kind == "double":
            # double click
            _mouse.position = _pos(data)
            _mouse.click(MouseButton.left, 2)

        elif kind == "scroll":
            _mouse.scroll(int(data.get("dx", 0) or 0), int(data.get("dy", 0) or 0))

        elif kind == "text":
            # type a single character / short text
            _keyboard.type(data.get("text", ""))

        elif kind == "key":
            # a special key (Enter, Backspace, arrows, ...)
            key = _resolve_key(data.get("key"))
            if key:
                _keyboard.press(key)
                _keyboard.release(key)

        elif kind == "clipboard-set":
            # set the dashboard clipboard on this PC (clipboard sync)
            _clipboard_set(data.get("text", ""))

        elif kind == "combo":
            # key combination, e.g. Ctrl+C: data.keys = ["Control", "c"]
            keys = data.get("keys", [])
            resolved = [r for r in (_resolve_key(k) for k in keys) if r is not None]
            for k in resolved:
                _keyboard.press(k)
            for k in reversed(resolved):
                _keyboard.release(k)
    except Exception as e:
        _print(f"[agent] {_at('log_input_error', err=e)}")


# --------------------------------------------------------------
# Programmstart
# --------------------------------------------------------------

def _install_exception_logging():
    """Ensures NOTHING dies silently anymore: unhandled errors from threads
    and asyncio tasks land in agent.log instead of in the void."""
    def _thread_hook(args):
        log.error("[agent] Unhandled error in thread %s: %r",
                  getattr(args.thread, "name", "?"), args.exc_value,
                  exc_info=(args.exc_type, args.exc_value, args.exc_traceback))
    try:
        threading.excepthook = _thread_hook
    except Exception:
        pass
    def _loop_handler(loop, context):
        exc = context.get("exception")
        log.error("[agent] Unhandled error in the event loop: %s%s",
                  context.get("message", ""), f" ({exc!r})" if exc else "")
    try:
        _AGENT_LOOP.set_exception_handler(_loop_handler)
    except Exception:
        pass


# ====================================================================
# Rename RAPALLE.net RMM -> BYTERA RMM: leftovers of the old installation
# --------------------------------------------------------------------
# The update script already moves the agent into the new folder
# (/opt/bytera-rmm-agent or C:\Program Files\ByteraRmmAgent) and removes
# the old services. If something does not go through (e.g. because the old
# maintenance task started the script and Windows ends it on deletion), the
# NEW agent cleans up itself at startup. Everything is idempotent and only
# touches the old names - never its own folder.
# ====================================================================
_LEGACY_LINUX_DIR = "/opt/rapalle-rmm-agent"
_LEGACY_WIN_DIR = r"C:\Program Files\RapalleRmmAgent"
_LEGACY_UNIT = "rapalle-agent"
_LEGACY_NODE_UNIT = "rapalle-node"
_LEGACY_WIN_TASKS = ("RapalleRmmAgent", "RapalleRmmUpdate", "RapalleRmmUninstall", "RapalleNode")
_LEGACY_NODE_PLIST = "/Library/LaunchDaemons/net.rapalle.node.plist"


def _legacy_rebrand_cleanup() -> None:
    if os.environ.get("RMM_SCREEN_HELPER") == "1":
        return
    me = os.path.normcase(os.path.dirname(os.path.abspath(__file__)))
    try:
        if IS_WINDOWS:
            legacy = os.path.normcase(_LEGACY_WIN_DIR)
            if me == legacy:
                return                       # we ARE still the old installation -> touch nothing
            for t in _LEGACY_WIN_TASKS:
                if _run(["schtasks", "/query", "/tn", t], capture_output=True, text=True).returncode == 0:
                    _run(["schtasks", "/end", "/tn", t], capture_output=True, text=True)
                    _run(["schtasks", "/delete", "/tn", t, "/f"], capture_output=True, text=True)
                    _print(f"[agent] rename: removed old task '{t}'")
            try:
                _run(["powershell", "-NoProfile", "-Command",
                      "if ([System.Diagnostics.EventLog]::SourceExists('RapalleRMM')) "
                      "{ Remove-EventLog -Source 'RapalleRMM' }"], capture_output=True, text=True)
            except Exception:
                pass
            pd = os.environ.get("ProgramData") or r"C:\ProgramData"
            # Move the virtual display's driver cache into the new folder
            # (The old WireGuard files under ProgramData\\Rapalle stay while a
            #  tunnel service might still use them - _wg_down removes them on teardown.)
            for old, new in ((os.path.join(pd, "RapalleRMM", "vdisplay"), os.path.join(pd, "ByteraRMM", "vdisplay")),):
                if os.path.isdir(old):
                    os.makedirs(new, exist_ok=True)
                    for n in os.listdir(old):
                        if not os.path.exists(os.path.join(new, n)):
                            try:
                                shutil.move(os.path.join(old, n), os.path.join(new, n))
                            except Exception:
                                pass
                    shutil.rmtree(old, ignore_errors=True)
                    try:
                        os.rmdir(os.path.dirname(old))
                    except OSError:
                        pass
            if os.path.isdir(_LEGACY_WIN_DIR):
                shutil.rmtree(_LEGACY_WIN_DIR, ignore_errors=True)
                _print("[agent] rename: removed old program folder")
        else:
            if me == os.path.normcase(_LEGACY_LINUX_DIR):
                return
            if hasattr(os, "geteuid") and os.geteuid() != 0:
                return
            for unit in (_LEGACY_UNIT, _LEGACY_NODE_UNIT):
                f = f"/etc/systemd/system/{unit}.service"
                if os.path.exists(f):
                    _run(["systemctl", "disable", "--now", unit], capture_output=True, text=True)
                    try:
                        os.unlink(f)
                    except OSError:
                        pass
                    _run(["systemctl", "daemon-reload"], capture_output=True, text=True)
                    _run(["systemctl", "reset-failed", unit], capture_output=True, text=True)
                    _print(f"[agent] rename: removed old service '{unit}'")
            if sys.platform == "darwin" and os.path.exists(_LEGACY_NODE_PLIST):
                _run(["launchctl", "unload", "-w", _LEGACY_NODE_PLIST], capture_output=True, text=True)
                try:
                    os.unlink(_LEGACY_NODE_PLIST)
                except OSError:
                    pass
            if os.path.isdir(_LEGACY_LINUX_DIR):
                shutil.rmtree(_LEGACY_LINUX_DIR, ignore_errors=True)
                _print("[agent] rename: removed old program folder")
    except Exception as e:
        _print(f"[agent] rename: cleanup of the old installation failed: {e}")


def _install_going_down_signal() -> None:
    """On SIGTERM (system shutdown/reboot, service stop) tell the backend
    BEFORE the connection drops, so the dashboards (topology, sidebar, panel)
    show the device offline at once instead of after the grace period.
    Then exit as before."""
    try:
        import signal as _signal
    except Exception:
        return
    if IS_WINDOWS or not hasattr(_signal, "SIGTERM"):
        return
    loop = asyncio.get_event_loop()

    async def _announce_and_exit():
        reason = "stopping"
        try:
            # systemd sets the target while the system goes down
            r = _run(["systemctl", "is-system-running"], timeout=2)
            if "stopping" in (r.stdout or ""):
                reason = "shutting_down"
        except Exception:
            pass
        try:
            if sio.connected:
                await asyncio.wait_for(sio.emit("agent-going-down", {"id": DEVICE_ID, "reason": reason},
                                                namespace="/agent"), 2)
                await asyncio.sleep(0.3)
        except Exception:
            pass
        os._exit(0)

    try:
        loop.add_signal_handler(_signal.SIGTERM, lambda: loop.create_task(_announce_and_exit()))
    except Exception as e:
        _print(f"[agent] SIGTERM handler not installed: {e}")


async def main():
    _install_exception_logging()
    try:
        _quarantine_boot()                     # active quarantine survives a restart
    except Exception as e:
        _print(f"[quarantine] boot: {e}")
    _print(f"[agent] {_at('log_device_name', name=DEVICE_NAME)}")
    _print(f"[agent] {_at('log_device_id', id=DEVICE_ID)}")
    _print(f"[agent] {_at('log_backend', url=BACKEND_URL)}")
    _print(f"[agent] Remote Screen: "
           + ("available" if _SCREEN_AVAILABLE
              else f"disabled - mss/Pillow not loadable ({_SCREEN_ERROR})"))
    if not _INPUT_AVAILABLE:
        _print(f"[agent] {_at('log_remote_ctl', state=_at('log_disabled'))} - pynput ({_INPUT_ERROR})")
    _print(f"[agent] {_at('log_remote_ctl', state=_at('log_available') if _INPUT_AVAILABLE else _at('log_disabled'))}")
    # Proof line: if it is NOT in the log, the client is running an older
    # agent.py - no matter what the version number claims.
    if IS_WINDOWS:
        _print("[agent] " + _at("log_session",
               sid=_win_session_id(), csid=_win_console_session_id(),
               helper=_at("log_helper_used") if _needs_session_helper()
                      else _at("log_helper_unused")))

    # The heartbeat runs as its own background task, independent of the connection.
    # Install diagnostics BEFORE anything else starts - everything that goes
    # wrong afterwards should already land in the buffer.
    _diag_install()
    start_log_shipping()                    # errors of agent + side processes -> backend/logs/agents
    _install_going_down_signal()            # SIGTERM (shutdown/service stop) -> backend shows offline at once
    _e2e_ensure_lib()                       # encryption library (older installations)
    _node_cfg_sync()                        # installed node: same pinned key
    # Keep monitoring temp-user expiry (survives agent restarts).
    if _tempusers_load():
        t = threading.Thread(target=_tempuser_watch_loop, daemon=True)
        _tempuser_thread["t"] = t
        t.start()
    # Clean up leftovers of the installation under the old name (RAPALLE.net RMM)
    threading.Thread(target=_legacy_rebrand_cleanup, name="legacy-cleanup", daemon=True).start()

    # All long-running loops run under the supervisor. If one dies from an
    # exception, it is restarted instead of vanishing silently.
    _agent_supervise("loop-heartbeat", loop_heartbeat_agent)
    _agent_supervise("heartbeat", heartbeat_loop)
    _agent_supervise("diag-upload", diag_upload_loop)
    _agent_supervise("node-watchdog", node_watchdog_loop)

    # Connection loop: WE control reconnecting ourselves. Disconnect cleanly
    # before each attempt, so the internal client state does not get stuck on
    # "Already connected".
    if any(x in BACKEND_URL for x in ("localhost", "127.0.0.1")):
        _print(f"[agent] WARNING: BACKEND_URL points to {BACKEND_URL} - a remote/"
               f"public client can NOT reach that. Set the public address "
               f"(e.g. https://domain), or set it in the dashboard under "
               f"Settings -> General -> 'Server URL'.")
    # --- Staggered first start --------------------------------------
    # A fixed wait within CONNECT_SPREAD_S is derived from the device ID. This
    # way, after a server restart, not all agents knock in the same second but
    # spread across the window - and the server onboards them in turn.
    if CONNECT_SPREAD_S > 0:
        import hashlib as _hl
        _fingerprint = int(_hl.sha256(str(DEVICE_ID).encode("utf-8")).hexdigest()[:8], 16)
        offset = (_fingerprint % (CONNECT_SPREAD_S * 1000)) / 1000.0
        _print(f"[agent] staggered start: waiting {offset:.1f}s before the first connection attempt")
        await asyncio.sleep(offset)

    backoff = 3.0            # current wait between two attempts
    attempts = 0             # failed attempts in a row
    # Upper bound of the wait. After a few failed attempts the agent settles
    # into a calm 10-minute cadence. It NEVER gives up: if the backend is gone
    # for days, it keeps knocking every ten minutes and is back within ten
    # minutes once it returns. An agent that gives up would have to be touched
    # by hand - exactly what an RMM should spare you.
    BACKOFF_MAX = 600.0

    while True:
        _REGISTERED.clear()
        refused_busy = False
        try:
            if sio.connected:
                try:
                    await sio.disconnect()
                except Exception:
                    pass
            await _sio_connect_secure()
            backoff = 3.0    # connection was up -> reset the backoff
            attempts = 0
            # Blocks while the connection is up - with a watchdog: if the line
            # is up but the server does not confirm registration for 5 minutes
            # (hanging/half-open connection, server fault), the agent used to
            # stay "connected" and offline in the dashboard. Now it reconnects.
            _wait_task = asyncio.ensure_future(sio.wait())
            _t_conn = time.time()
            while not _wait_task.done():
                await asyncio.wait({_wait_task}, timeout=20)
                if (not _wait_task.done() and not _REGISTERED.is_set()
                        and time.time() - _t_conn > 300):
                    _print("[agent] connected, but no registration confirmation "
                           "from the server for 5 minutes - reconnecting")
                    break
            if not _wait_task.done():
                _wait_task.cancel()
            _print(f"[agent] {_at('log_disconnected')}")
        except Exception as e:
            # The server rejects us because it is currently onboarding other
            # agents. This is NOT an error but the queue at work - log it calmly
            # and retry at leisure.
            refused_busy = "busy" in repr(e).lower()
            if refused_busy:
                _print("[agent] server is currently onboarding other agents - waiting and retrying")
            else:
                _print(f"[agent] {_at('log_conn_failed', url=BACKEND_URL, err=repr(e))}")
        finally:
            _REGISTERED.clear()
            _E2E["ch"] = None

        # Always disconnect cleanly before the next attempt starts.
        try:
            await sio.disconnect()
        except Exception:
            pass

        # Wait before the next attempt: gradually longer, plus a random
        # component. Without it, rejected agents run in sync and storm the
        # server in lockstep again ("thundering herd") - exactly the behavior
        # that killed the container.
        attempts += 1
        wait_s = min(BACKOFF_MAX, backoff) + random.uniform(0, min(30.0, backoff))
        if attempts in (5, 20) or attempts % 50 == 0:
            # Do not log every round - otherwise a longer outage fills the log
            # and hides the essentials.
            _print(f"[agent] {attempts} connection attempts unsuccessful, "
                   f"next in {wait_s / 60:.1f} min - the agent does not give up")
        await asyncio.sleep(wait_s)
        backoff = min(BACKOFF_MAX, backoff * 2 if refused_busy else backoff * 1.5)


# ==========================================================================
# SOFTWARE PATCHING  (protocol 2)
# --------------------------------------------------------------------------
# Guiding idea of this version: the agent says of its own accord what it can
# do and what it is doing. The previous version stayed silent on errors -
# every source that did not start simply returned an empty list. Whether
# "no updates available" or "winget never even started" was meant could not
# be told from the outside. Therefore now:
#
#   * Every source returns a result WITH a state (ok / error text), never
#     just an empty list.
#   * The agent reports its capabilities already at registration
#     (PATCH_PROTOCOL in 'register'), not only on request. This lets the
#     backend know BEFORE each job whether the client can patch at all.
#   * Every handler ALWAYS answers - even when it fails itself.
#     A silent handler cannot be told from a missing one, and exactly this
#     confusion cost a lot of time recently.
#   * Continuous progress messages during a scan, so nobody stares at a
#     stalled bar for minutes.
#
# Sources: Windows Update (COM API), winget, apt, dnf.
# Levels:  security | critical | important | moderate | low | feature | other
# ==========================================================================

# Capability level of this agent. Sent at registration; the backend decides
# from it whether to send a patch job at all.
#   1 = first version (patch-scan/patch-apply, no patch-ping)
#   2 = this version (self-report, progress, error per source)
PATCH_PROTOCOL = 2

PATCH_EVENTS = ("patch-ping", "patch-scan", "patch-apply", "patch-selftest")

_PATCH_LEVELS = ("security", "critical", "important", "moderate",
                 "low", "feature", "other")


def _patch_log(msg: str) -> None:
    _print(f"[patch] {msg}")


# --------------------------------------------------------------------------
# Tools
# --------------------------------------------------------------------------

def _winget_exe() -> "str | None":
    """
    Path to winget.exe.

    The agent runs as a service under SYSTEM. There winget is NOT on the PATH:
    the app-execution aliases under %LOCALAPPDATA%\\Microsoft\\WindowsApps exist
    only for logged-in users. A bare "winget" therefore ended in a
    FileNotFoundError - which previously turned silently into "no updates".
    """
    if not IS_WINDOWS:
        return None
    found = shutil.which("winget")
    if found:
        return found
    base = Path(os.environ.get("ProgramW6432") or r"C:\Program Files") / "WindowsApps"
    try:
        for pattern in ("Microsoft.DesktopAppInstaller_*_x64__*/winget.exe",
                        "Microsoft.DesktopAppInstaller_*/winget.exe"):
            for cand in sorted(base.glob(pattern), reverse=True):
                if cand.exists():
                    return str(cand)
    except Exception:
        pass
    return None


def _source(name: str, ok: bool, patches=None, error: str = "",
            note: str = "") -> dict:
    """
    Uniform result of ONE source.

    'ok=False' means: the source could not be queried. That is explicitly
    different from 'ok=True' with an empty list ("queried, nothing found").
    Exactly this distinction was missing before.
    """
    return {"source": name, "ok": bool(ok), "patches": patches or [],
            "count": len(patches or []), "error": error[:500], "note": note[:300]}


def _is_admin() -> bool:
    """Does the agent run with the rights needed to install?"""
    try:
        if IS_WINDOWS:
            import ctypes
            return bool(ctypes.windll.shell32.IsUserAnAdmin())
        return os.geteuid() == 0
    except Exception:
        return False


# --------------------------------------------------------------------------
# Windows Update (COM)
# --------------------------------------------------------------------------
# Via the COM API instead of the PSWindowsUpdate module: that is not installed
# on most systems, and installing it remotely does more harm than good.

_WU_SEARCH_PS = r"""
$ErrorActionPreference = 'Stop'
try {
  $session  = New-Object -ComObject Microsoft.Update.Session
  $searcher = $session.CreateUpdateSearcher()
  $result   = $searcher.Search("IsInstalled=0 and IsHidden=0")
  $out = @()
  foreach ($u in $result.Updates) {
    $cats = @()
    foreach ($c in $u.Categories) { $cats += $c.Name }
    $kb = @()
    foreach ($k in $u.KBArticleIDs) { $kb += "KB$k" }
    $out += [PSCustomObject]@{
      id        = $u.Identity.UpdateID
      name      = $u.Title
      version   = ($kb -join ',')
      severity  = [string]$u.MsrcSeverity
      categories= ($cats -join ',')
      size      = [int64]$u.MaxDownloadSize
      reboot    = [int]$u.InstallationBehavior.RebootBehavior
    }
  }
  # Always output an array: without the comma operator PowerShell turns a
  # single element into an object and zero elements into nothing.
  ConvertTo-Json -InputObject @($out) -Compress -Depth 3
} catch {
  Write-Output ('{"__error__":"' + ($_.Exception.Message -replace '"','') + '"}')
}
"""

_WU_INSTALL_PS = r"""
$ErrorActionPreference = 'Stop'
$wanted = '__IDS__'.Split(',') | Where-Object { $_ -ne '' }
try {
  $session  = New-Object -ComObject Microsoft.Update.Session
  $searcher = $session.CreateUpdateSearcher()
  $result   = $searcher.Search("IsInstalled=0 and IsHidden=0")
  $coll = New-Object -ComObject Microsoft.Update.UpdateColl
  foreach ($u in $result.Updates) {
    if ($wanted -contains $u.Identity.UpdateID) {
      if (-not $u.EulaAccepted) { $u.AcceptEula() | Out-Null }
      $coll.Add($u) | Out-Null
    }
  }
  if ($coll.Count -eq 0) {
    Write-Output '{"installed":0,"reboot":false,"code":0,"note":"nothing matching found"}'
    exit
  }
  $dl = $session.CreateUpdateDownloader(); $dl.Updates = $coll; $dl.Download() | Out-Null
  $inst = $session.CreateUpdateInstaller(); $inst.Updates = $coll
  $r = $inst.Install()
  $reboot = [bool]$r.RebootRequired
  Write-Output ('{"installed":' + $coll.Count + ',"reboot":' + $reboot.ToString().ToLower() + ',"code":' + $r.ResultCode + '}')
} catch {
  Write-Output ('{"__error__":"' + ($_.Exception.Message -replace '"','') + '"}')
}
"""


def _ps(script: str, timeout: int = 600):
    """
    Run PowerShell.

    The output encoding is explicitly set to UTF-8. Without it, PowerShell
    uses the console code page (German: cp850) - update titles with umlauts
    arrived as garbled text or made the parsing fail entirely.
    """
    prelude = "[Console]::OutputEncoding = [Text.Encoding]::UTF8; "
    return _run(["powershell", "-NoProfile", "-NonInteractive",
                 "-ExecutionPolicy", "Bypass", "-Command", prelude + script],
                timeout=timeout)


def _level_from_windows(severity: str, categories: str) -> str:
    """
    Determine the severity of a Windows update.

    The category takes precedence over MsrcSeverity: Microsoft leaves the
    severity empty for many security updates. Filtering only by MsrcSeverity
    misses exactly the updates one wanted.
    """
    cats = (categories or "").lower()
    sev = (severity or "").strip().lower()
    if "security" in cats:
        return "security"
    if "critical" in cats:
        return "critical"
    if sev in ("critical", "important", "moderate", "low"):
        return sev
    if "definition" in cats:
        return "security"          # virus definitions: security-relevant
    if "driver" in cats:
        return "other"
    if "feature pack" in cats or "upgrade" in cats:
        return "feature"
    return "other"


def _scan_windows_os() -> dict:
    if not IS_WINDOWS:
        return _source("windows-update", True, note="not Windows")
    try:
        res = _ps(_WU_SEARCH_PS, timeout=420)
    except subprocess.TimeoutExpired:
        return _source("windows-update", False,
                       error="Timeout on the Windows Update query (>7 min)")
    except Exception as e:
        return _source("windows-update", False, error=f"{e.__class__.__name__}: {e}")

    raw = (res.stdout or "").strip()
    if not raw:
        err = (res.stderr or "").strip()[:400]
        if err:
            return _source("windows-update", False,
                           error=f"PowerShell reported: {err}")
        return _source("windows-update", True, note="no output - nothing found")

    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        return _source("windows-update", False,
                       error=f"Response was not JSON: {raw[:200]}")

    if isinstance(data, dict):
        if data.get("__error__"):
            return _source("windows-update", False, error=str(data["__error__"]))
        data = [data]

    out = []
    for u in data or []:
        uid = str(u.get("id") or "").strip()
        if not uid:
            continue
        out.append({
            "uid": uid,
            "name": u.get("name") or "Unnamed update",
            "current_version": "",
            "available_version": u.get("version") or "",
            "source": "windows-update",
            "level": _level_from_windows(u.get("severity"), u.get("categories")),
            "size": int(u.get("size") or 0),
            # RebootBehavior: 0 = never, 1 = always, 2 = maybe
            "needs_reboot": 1 if int(u.get("reboot") or 0) else 0,
        })
    return _source("windows-update", True, out)


# --------------------------------------------------------------------------
# winget
# --------------------------------------------------------------------------

def _winget_columns(header: str) -> "dict | None":
    """
    Derive column starts from the header row - without naming the columns.

    The earlier approach searched for the words "Id" and "Available". On a
    German Windows the columns are called "Kennung" and "Verfügbar", on a
    French one again differently: the header was never recognized and the
    scan reported zero application updates across the board.

    What one can rely on is the formatting: winget always separates its
    columns by AT LEAST two spaces and aligns the values below left-justified
    at the same position. So we only read the start columns and ignore what
    the heading says.

    Column order in winget is stable: name, id, version, available, source.
    """
    starts = [m.start() for m in re.finditer(r"(?<=\s)\S", "  " + header)]
    # "  " prepended so the first column is recognized too; the shift of two
    # characters is factored back out.
    starts = sorted({max(0, s - 2) for s in starts})
    # Keep only real column starts: those preceded by two spaces (within a
    # heading like "Verfügbare Version" there is only one).
    cols = [0] + [s for s in starts if s >= 2 and header[s - 2:s] == "  "]
    cols = sorted(set(cols))
    if len(cols) < 4:
        return None
    return {"name": cols[0], "id": cols[1], "cur": cols[2],
            "avail": cols[3], "end": cols[4] if len(cols) > 4 else None}


def _scan_winget() -> dict:
    if not IS_WINDOWS:
        return _source("winget", True, note="not Windows")
    exe = _winget_exe()
    if not exe:
        return _source("winget", False, error=(
            "winget was not found. Under the SYSTEM service account it is not "
            "on the PATH; the 'App Installer' package may also be missing."))
    try:
        res = _run([exe, "upgrade", "--include-unknown",
                    "--accept-source-agreements", "--disable-interactivity"],
                   timeout=240)
    except subprocess.TimeoutExpired:
        return _source("winget", False, error="Timeout on winget (>4 min)")
    except Exception as e:
        return _source("winget", False, error=f"{e.__class__.__name__}: {e}")

    lines = [l.rstrip() for l in (res.stdout or "").splitlines()]
    # The separator line only serves to FIND the header: in every language it
    # consists of dashes. The column positions then come from the line above.
    sep_idx = next((i for i, l in enumerate(lines)
                    if l.strip() and set(l.strip()) == {"-"}
                    and len(l.strip()) > 20), None)
    if sep_idx is None or sep_idx == 0:
        # No table header: either really nothing to do, or winget complained.
        # Make both distinguishable instead of staying silent.
        text = " ".join(l.strip() for l in lines if l.strip())
        if res.returncode != 0:
            return _source("winget", False,
                           error=f"winget ended with code {res.returncode}: {text[:300]}")
        return _source("winget", True,
                       note="no table in the output - nothing to update")

    cols = _winget_columns(lines[sep_idx - 1])
    if not cols:
        return _source("winget", False, error=(
            "Could not detect the column layout of the winget table. Header: "
            f"{lines[sep_idx - 1][:160]}"))

    out = []
    for line in lines[sep_idx + 1:]:
        if not line.strip() or set(line.strip()) <= {"-", " "}:
            continue
        name = line[cols["name"]:cols["id"]].strip()
        pkg = line[cols["id"]:cols["cur"]].strip()
        cur = line[cols["cur"]:cols["avail"]].strip()
        avail_field = line[cols["avail"]:cols["end"]] if cols["end"] else line[cols["avail"]:]
        avail = avail_field.strip().split(" ")[0] if avail_field.strip() else ""
        # Footer lines ("2 upgrades available.") run across the columns:
        # the id column would then contain text with spaces.
        if not pkg or not name or " " in pkg:
            continue
        if not avail or avail.lower() in ("unknown", "unbekannt"):
            continue
        out.append({
            "uid": pkg, "name": name,
            "current_version": cur, "available_version": avail,
            "source": "winget",
            # winget has no severity levels. Guessing 'security' would be
            # dangerous - then security rules would update arbitrary apps too.
            "level": "other",
            "size": 0, "needs_reboot": 0,
        })
    return _source("winget", True, out)


# --------------------------------------------------------------------------
# apt / dnf
# --------------------------------------------------------------------------

def _has(binary: str) -> bool:
    return bool(shutil.which(binary))


def _scan_apt() -> dict:
    """
    LC_ALL=C forces English output - otherwise German systems say
    "aktualisierbar von:" instead of "upgradable from:". Both spellings are
    recognized anyway, in case the locale does not take effect.
    """
    env = {**os.environ, "LC_ALL": "C", "LANG": "C",
           "DEBIAN_FRONTEND": "noninteractive"}
    note = ""
    try:
        upd = _run(["apt-get", "update", "-qq"], timeout=240, env=env)
        if upd.returncode != 0:
            # No abort: the package list may be outdated but usable.
            note = f"apt-get update reported code {upd.returncode}"
    except Exception as e:
        note = f"apt-get update skipped ({e})"
    try:
        res = _run(["apt", "list", "--upgradable"], timeout=180, env=env)
    except Exception as e:
        return _source("apt", False, error=f"{e.__class__.__name__}: {e}")

    pattern = re.compile(
        r"^(?P<pkg>[^/\s]+)/(?P<repo>\S+)\s+(?P<avail>\S+)\s+\S+"
        r"\s+\[(?:upgradable from|aktualisierbar von):\s*(?P<cur>[^\]]+)\]")
    out = []
    for line in (res.stdout or "").splitlines():
        m = pattern.match(line.strip())
        if not m:
            continue
        out.append({
            "uid": m.group("pkg"), "name": m.group("pkg"),
            "current_version": m.group("cur").strip(),
            "available_version": m.group("avail"),
            "source": "apt",
            # Debian/Ubuntu mark security updates via the source
            # ("...-security"). That is the only reliable indicator.
            "level": "security" if "security" in m.group("repo").lower() else "other",
            "size": 0, "needs_reboot": 0,
        })
    return _source("apt", True, out, note=note)


def _scan_dnf() -> dict:
    try:
        # check-update ends with code 100 by design when there are updates.
        res = _run(["dnf", "-q", "check-update"], timeout=240)
    except Exception as e:
        return _source("dnf", False, error=f"{e.__class__.__name__}: {e}")
    if res.returncode not in (0, 100):
        return _source("dnf", False, error=(
            f"dnf check-update ended with code {res.returncode}: "
            f"{(res.stderr or '').strip()[:300]}"))

    sec = set()
    try:
        s = _run(["dnf", "-q", "updateinfo", "list", "security"], timeout=240)
        for line in (s.stdout or "").splitlines():
            parts = line.split()
            if len(parts) >= 3:
                sec.add(parts[-1].rsplit("-", 2)[0])
    except Exception:
        pass

    out = []
    for line in (res.stdout or "").splitlines():
        parts = line.split()
        if len(parts) < 3 or line.startswith(("Last metadata", "Obsoleting", "Security")):
            continue
        pkg = parts[0].rsplit(".", 1)[0]
        out.append({
            "uid": pkg, "name": pkg, "current_version": "",
            "available_version": parts[1], "source": "dnf",
            "level": "security" if pkg in sec else "other",
            "size": 0, "needs_reboot": 0,
        })
    return _source("dnf", True, out)


# --------------------------------------------------------------------------
# Self-report
# --------------------------------------------------------------------------

def _patch_sources() -> list:
    """Which sources are even applicable on THIS system?"""
    if IS_WINDOWS:
        src = ["windows-update"]
        if _winget_exe():
            src.append("winget")
        return src
    src = []
    if _has("apt"):
        src.append("apt")
    elif _has("dnf"):
        src.append("dnf")
    return src


def _patch_capabilities() -> dict:
    """
    What is this agent capable of regarding patching? Reported at registration
    and on every 'patch-ping' - this way the backend no longer has to guess
    whether a job makes sense at all.
    """
    return {
        "protocol": PATCH_PROTOCOL,
        "agent_version": AGENT_VERSION,
        "agent_code_hash": AGENT_CODE_HASH,
        "platform": platform.system(),
        "release": OS_RELEASE,
        "sources": _patch_sources(),
        "winget": _winget_exe() or "",
        "elevated": _is_admin(),
        "events": list(PATCH_EVENTS),
    }


# --------------------------------------------------------------------------
# Collecting and installing
# --------------------------------------------------------------------------

def _collect_patches(progress=None) -> dict:
    """
    Query all sources (blocking, runs in a thread).

    'progress' is a callback(stage, detail, done, total) for the progress
    messages. It must never carry an exception outward - a broken progress
    bar must not abort a scan.
    """
    def tell(stage, detail, done, total):
        if not progress:
            return
        try:
            progress(stage, detail, done, total)
        except Exception:
            pass

    scanners = []
    if IS_WINDOWS:
        scanners.append(("windows-update", _scan_windows_os))
        scanners.append(("winget", _scan_winget))
    elif _has("apt"):
        scanners.append(("apt", _scan_apt))
    elif _has("dnf"):
        scanners.append(("dnf", _scan_dnf))

    total = len(scanners)
    sources, patches = [], []
    for idx, (name, fn) in enumerate(scanners):
        tell("scanning", name, idx, total)
        try:
            result = fn()
        except Exception as e:
            result = _source(name, False, error=f"{e.__class__.__name__}: {e}")
        sources.append({k: v for k, v in result.items() if k != "patches"})
        patches += result["patches"]
        state = f"{result['count']}" if result["ok"] else f"ERROR: {result['error'][:120]}"
        _patch_log(f"{name}: {state}")
        tell("scanned", name, idx + 1, total)

    # Remove duplicates (same source + same id).
    seen, unique = set(), []
    for p in patches:
        key = (p["source"], p["uid"])
        if key in seen:
            continue
        seen.add(key)
        unique.append(p)

    return {
        "patches": unique,
        "sources": sources,
        "capabilities": _patch_capabilities(),
        "scanned_at": int(time.time() * 1000),
    }


def _apply_patches(items: list, progress=None) -> dict:
    """
    Install selected updates.

    'items' are entries from the last scan ({uid, source, name}). NOTHING is
    ever installed that was not explicitly named - no "update everything" by
    remote control.
    """
    def tell(stage, detail, done, total):
        if not progress:
            return
        try:
            progress(stage, detail, done, total)
        except Exception:
            pass

    installed, failed, reboot = [], [], False
    total = len(items)
    done = 0

    # --- Windows Update: all in ONE pass, which is much faster
    wu = [i for i in items if i.get("source") == "windows-update"]
    if wu and IS_WINDOWS:
        names = ", ".join(str(i.get("name") or i.get("uid"))[:40] for i in wu[:3])
        tell("installing", f"Windows Update ({len(wu)}): {names}", done, total)
        try:
            ids = ",".join(str(i["uid"]) for i in wu)
            res = _ps(_WU_INSTALL_PS.replace("__IDS__", ids), timeout=5400)
            lines = [l for l in (res.stdout or "").strip().splitlines() if l.strip()]
            data = json.loads(lines[-1]) if lines else {}
            if data.get("__error__"):
                for i in wu:
                    failed.append({"name": i.get("name") or i.get("uid"),
                                   "error": str(data["__error__"])})
            else:
                installed += [i.get("name") or i.get("uid") for i in wu]
                reboot = reboot or bool(data.get("reboot"))
        except Exception as e:
            for i in wu:
                failed.append({"name": i.get("name") or i.get("uid"),
                               "error": f"{e.__class__.__name__}: {e}"})
        done += len(wu)
        tell("installed", f"Windows Update: {len(wu)}", done, total)

    # --- everything else individually
    for item in items:
        src = item.get("source")
        uid = item.get("uid")
        name = item.get("name") or uid or "?"
        if src == "windows-update":
            continue
        tell("installing", str(name), done, total)
        try:
            if src == "winget":
                exe = _winget_exe()
                if not exe:
                    raise RuntimeError("winget is not available on this client")
                r = _run([exe, "upgrade", "--id", uid, "--exact", "--silent",
                          "--accept-package-agreements", "--accept-source-agreements",
                          "--disable-interactivity"], timeout=3600)
            elif src == "apt":
                env = {**os.environ, "DEBIAN_FRONTEND": "noninteractive",
                       "LC_ALL": "C", "LANG": "C"}
                r = _run(["apt-get", "install", "-y", "--only-upgrade", uid],
                         timeout=3600, env=env)
            elif src == "dnf":
                r = _run(["dnf", "-y", "upgrade", uid], timeout=3600)
            else:
                raise RuntimeError(f"Unknown source: {src}")

            if r.returncode == 0:
                installed.append(name)
            else:
                err = (r.stderr or r.stdout or "").strip()[-400:]
                failed.append({"name": name, "error": err or f"Code {r.returncode}"})
        except Exception as e:
            failed.append({"name": name, "error": f"{e.__class__.__name__}: {e}"})
        done += 1
        tell("installed", str(name), done, total)

    if IS_WINDOWS:
        # A pending reboot can be reliably read from this registry key.
        try:
            chk = _ps("if (Test-Path 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\"
                      "CurrentVersion\\WindowsUpdate\\Auto Update\\RebootRequired')"
                      " { 'yes' } else { 'no' }", timeout=60)
            if "yes" in (chk.stdout or ""):
                reboot = True
        except Exception:
            pass
    elif Path("/var/run/reboot-required").exists():
        reboot = True

    return {"installed": installed, "failed": failed, "needs_reboot": reboot}


# --------------------------------------------------------------------------
# Event handlers
# --------------------------------------------------------------------------
# Basic rule: EVERY handler answers, even when it fails itself. A silent
# handler cannot be told from a missing one - the backend then wrongly
# reports "agent too old" when in truth an exception was thrown.

async def _patch_reply(event: str, payload: dict) -> None:
    try:
        await sio.emit(event, payload, namespace="/agent")
    except Exception as e:
        _patch_log(f"could not send reply '{event}': {e}")


def _patch_progress_sender(request_id: str, kind: str):
    """
    Builds a callback that reports progress from the worker thread. The
    emission must go back onto the event loop - hence
    run_coroutine_threadsafe.
    """
    loop = _AGENT_LOOP

    def send(stage: str, detail: str, done: int, total: int) -> None:
        payload = {"id": DEVICE_ID, "requestId": request_id, "kind": kind,
                   "stage": stage, "detail": detail, "done": done, "total": total}
        try:
            asyncio.run_coroutine_threadsafe(
                sio.emit("patch-progress", payload, namespace="/agent"), loop)
        except Exception:
            pass
    return send


@sio.on("patch-ping", namespace="/agent")
async def on_patch_ping(data):
    """Self-report. Answers immediately without starting anything."""
    request_id = (data or {}).get("requestId")
    _patch_log("capability query received")
    try:
        caps = _patch_capabilities()
    except Exception as e:
        caps = {"protocol": PATCH_PROTOCOL, "error": f"{e.__class__.__name__}: {e}"}
    await _patch_reply("patch-ping-result",
                       {"requestId": request_id, "ok": True, **caps})


@sio.on("patch-selftest", namespace="/agent")
async def on_patch_selftest(data):
    """
    Short functional test WITHOUT a full scan: checks whether the sources are
    reachable. Takes seconds instead of minutes and answers the question
    "is it the agent or the system?".
    """
    request_id = (data or {}).get("requestId")
    _patch_log("self-test requested")
    checks = []

    def check(name, fn):
        try:
            checks.append({"name": name, **fn()})
        except Exception as e:
            checks.append({"name": name, "ok": False,
                           "detail": f"{e.__class__.__name__}: {e}"})

    if IS_WINDOWS:
        def wu():
            r = _ps("try { $s = New-Object -ComObject Microsoft.Update.Session; "
                    "if ($s) { 'ok' } } catch { 'ERR ' + $_.Exception.Message }",
                    timeout=90)
            txt = (r.stdout or "").strip()
            return {"ok": txt.startswith("ok"), "detail": txt[:300] or "no output"}
        check("Windows-Update-COM", wu)

        def wg():
            exe = _winget_exe()
            if not exe:
                return {"ok": False, "detail": "winget.exe not found"}
            r = _run([exe, "--version"], timeout=60)
            return {"ok": r.returncode == 0,
                    "detail": (r.stdout or r.stderr or "").strip()[:200] or exe}
        check("winget", wg)
    else:
        for tool in ("apt", "dnf"):
            if _has(tool):
                check(tool, lambda t=tool: {
                    "ok": True, "detail": shutil.which(t) or t})

    check("Privileges", lambda: {"ok": _is_admin(),
                             "detail": "elevated" if _is_admin() else
                                       "NOT elevated - installing will fail"})

    await _patch_reply("patch-selftest-result", {
        "requestId": request_id, "ok": True,
        "capabilities": _patch_capabilities(), "checks": checks})


@sio.on("patch-scan", namespace="/agent")
async def on_patch_scan(data):
    """Search for available updates and report them."""
    request_id = (data or {}).get("requestId")
    _patch_log("search for updates started")
    progress = _patch_progress_sender(request_id, "scan")
    try:
        result = await _AGENT_LOOP.run_in_executor(
            None, functools.partial(_collect_patches, progress))
        _patch_log(f"search finished: {len(result['patches'])} update(s)")
        await _patch_reply("patch-scan-result", {"requestId": request_id, **result})
    except Exception as e:
        _patch_log(f"search failed: {e.__class__.__name__}: {e}")
        await _patch_reply("patch-scan-result", {
            "requestId": request_id,
            "error": f"{e.__class__.__name__}: {e}",
            "capabilities": _patch_capabilities()})


@sio.on("patch-apply", namespace="/agent")
async def on_patch_apply(data):
    """Install named updates."""
    request_id = (data or {}).get("requestId")
    items = (data or {}).get("items") or []
    if not items:
        await _patch_reply("patch-apply-result", {
            "requestId": request_id, "error": "No updates specified"})
        return

    _patch_log(f"installing {len(items)} update(s)")
    await _emit_action_log("patch", "started", f"{len(items)} update(s)")
    progress = _patch_progress_sender(request_id, "apply")
    try:
        result = await _AGENT_LOOP.run_in_executor(
            None, functools.partial(_apply_patches, items, progress))
        note = (f"{len(result['installed'])} installed, "
                f"{len(result['failed'])} failed")
        _patch_log(note)
        await _emit_action_log("patch", "finished", note)
        await _patch_reply("patch-apply-result", {"requestId": request_id, **result})
    except Exception as e:
        msg = f"{e.__class__.__name__}: {e}"
        _patch_log(f"installation failed: {msg}")
        await _emit_action_log("patch", "failed", msg)
        await _patch_reply("patch-apply-result", {"requestId": request_id, "error": msg})


# On load, print once WHICH patch events this agent knows. This way the agent
# console shows in black and white whether the new version is really running -
# exactly the question that otherwise cannot be answered remotely.
_patch_log(f"module loaded - protocol {PATCH_PROTOCOL}, "
           f"events: {', '.join(PATCH_EVENTS)}")


if __name__ == "__main__":
    # Helper mode: the agent started itself in the user session to capture the
    # screen there (see _ScreenHelper). In this mode NO connection to the
    # backend is made - the helper only talks to the main agent on 127.0.0.1.
    # IMPORTANT: run on the loop set ABOVE (not asyncio.run(), which would create
    # a new loop) -> the same loop on which 'sio' was created.
    asyncio.set_event_loop(_AGENT_LOOP)
    try:
        _AGENT_LOOP.run_until_complete(main())
    except KeyboardInterrupt:
        pass
    except SystemExit:
        raise
    except BaseException:
        # CRASH GUARD: save the traceback to last_crash.txt (reported to the
        # backend on the next successful registration and shown to the user),
        # wait briefly and RESTART the agent.
        import traceback
        tb = traceback.format_exc()
        try:
            _crash_file = os.path.join(os.path.dirname(os.path.abspath(__file__)), "last_crash.txt")
            with open(_crash_file, "w", encoding="utf-8") as f:
                f.write(time.strftime("%Y-%m-%d %H:%M:%S") + "\n" + tb)
        except OSError:
            pass
        # RESTART GUARD: if the agent crashes IMMEDIATELY over and over, a
        # 5-second cadence would permanently load the machine and flood the log.
        # So it counts how often it restarted in quick succession, and the wait
        # grows up to 10 minutes. It still NEVER gives up - the agent keeps
        # coming back.
        _restart_state = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                      "restart_count.txt")
        _count, _last = 0, 0.0
        try:
            with open(_restart_state, "r", encoding="utf-8") as f:
                _parts = f.read().split(",")
                _count, _last = int(_parts[0]), float(_parts[1])
        except (OSError, ValueError, IndexError):
            pass
        # If the agent runs stably for more than 10 minutes, the next crash
        # counts as a one-off again.
        _count = _count + 1 if (time.time() - _last) < 600 else 1
        try:
            with open(_restart_state, "w", encoding="utf-8") as f:
                f.write(f"{_count},{time.time()}")
        except OSError:
            pass
        _wait = min(5 * (2 ** min(_count - 1, 7)), 600)
        _print(f"[agent] CRASH no. {_count} - restarting in {_wait} seconds:\n" + tb)
        try:
            time.sleep(_wait)
        except Exception:
            pass
        os.execv(sys.executable, [sys.executable] + sys.argv)
    finally:
        try:
            _AGENT_LOOP.close()
        except Exception:
            pass

