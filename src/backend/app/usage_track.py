"""
usage_track.py (Core)
---------------------
Software usage analysis per device: which programs are open, how long and
how often. Opt-in per device (off by default).

Every INTERVAL minutes the backend asks each enabled ONLINE device for the
programs running in USER sessions (normal command execution, no agent update):
  Windows: Get-Process with SessionId > 0 (not session 0 = services), with the
           file description as a friendly name ("Google Chrome")
  Linux:   ps, processes of users with uid >= 1000
System and background helpers (explorer, svchost, dbus ...) are filtered out.
Every sample adds INTERVAL minutes to each program seen ("about how long it
was open").

Data protection: only the program name, its description and minutes per day
are kept - no window titles, no user names, no content. Data older than the
retention period of the device is removed; it can be deleted any time.

Storage:
  settings  usage_track  {"<client_id>": {"enabled": bool, "interval": min, "retention": days}}
  file      data/usage/<client_id>.json
            {"days": {"YYYY-MM-DD": {"<prog>": minutes}}, "names": {"<prog>": "description"},
             "first": {"<prog>": ts}, "last": {"<prog>": ts}, "last_sample": ts, "error": ""}
"""

import asyncio
import json
import re
import threading
import time
from datetime import datetime, timedelta

from app import db
from app.paths import DATA_DIR

DIR = DATA_DIR / "usage"
INTERVALS = (1, 5, 10, 15, 30, 60)
RETENTIONS = (7, 30, 90, 180, 365)
LOOP_S = 60
MAX_PROGS_PER_SAMPLE = 200
_lock = threading.RLock()
_running = True

# Background / system processes in user sessions that are not "programs".
IGNORE = {
    # Windows
    "explorer", "svchost", "sihost", "taskhostw", "ctfmon", "runtimebroker", "conhost", "dllhost",
    "searchhost", "searchapp", "searchui", "startmenuexperiencehost", "textinputhost", "shellexperiencehost",
    "applicationframehost", "systemsettingsbroker", "smartscreen", "widgetservice", "widgets", "backgroundtaskhost",
    "dwm", "csrss", "winlogon", "fontdrvhost", "lockapp", "securityhealthsystray", "useroobebroker",
    "crashpad_handler", "msedgewebview2", "phoneexperiencehost", "searchprotocolhost", "searchfilterhost",
    "audiodg", "rdpclip", "rdpinput", "tabtip", "wudfhost", "nissrv", "mpcmdrun", "consent", "cmd",
    "powershell", "pwsh", "python", "pythonw", "byterarmmagent", "igfxem", "rtkauduservice64", "jusched",
    "gamebar", "gamebarftserver", "startmenuexperiencehost", "windowsterminal", "openconsole", "unsecapp",
    "wmiprvse", "settingsynchost", "userinit", "logonui", "atieclxx", "nvcontainer", "nvdisplay.container",
    # Linux
    "bash", "sh", "zsh", "fish", "dash", "sshd", "systemd", "sd-pam", "dbus-daemon", "dbus-broker",
    "pipewire", "pipewire-pulse", "wireplumber", "pulseaudio", "gvfsd", "gvfsd-fuse", "at-spi-bus-laun",
    "at-spi2-registr", "xdg-desktop-por", "xdg-permission-", "xdg-document-po", "ibus-daemon", "ibus-x11",
    "gnome-keyring-d", "ssh-agent", "gpg-agent", "dconf-service", "evolution-sourc", "goa-daemon",
    "tracker-miner-f", "kworker", "ps", "awk", "sort", "sleep", "tmux: server", "screen", "agetty", "login",
}

_NAME_RE = re.compile(r"[^A-Za-z0-9 ._+\-()]")


def _norm(name: str) -> str:
    n = str(name or "").strip().lower()
    n = n[:-4] if n.endswith(".exe") else n
    return _NAME_RE.sub("", n)[:60]


# ------------------------------------------------------------------
# Configuration
# ------------------------------------------------------------------

def _load_cfg() -> dict:
    try:
        data = json.loads(db.get_setting("usage_track", "{}") or "{}")
    except (TypeError, ValueError):
        data = {}
    return data if isinstance(data, dict) else {}


def get_config(client_id: str) -> dict:
    c = _load_cfg().get(client_id) or {}
    interval = c.get("interval") if c.get("interval") in INTERVALS else 5
    retention = c.get("retention") if c.get("retention") in RETENTIONS else 90
    return {"enabled": bool(c.get("enabled")), "interval": interval, "retention": retention}


def set_config(client_id: str, enabled: bool, interval: int, retention: int) -> dict:
    if interval not in INTERVALS:
        raise ValueError("Invalid interval")
    elif retention not in RETENTIONS:
        raise ValueError("Invalid retention")
    else:
        pass
    data = _load_cfg()
    data[client_id] = {"enabled": bool(enabled), "interval": interval, "retention": retention}
    db.set_setting("usage_track", json.dumps(data))
    return get_config(client_id)


def enabled_clients() -> list:
    return [cid for cid, c in _load_cfg().items() if isinstance(c, dict) and c.get("enabled")]


# ------------------------------------------------------------------
# Data file
# ------------------------------------------------------------------

def _file(client_id: str):
    safe = re.sub(r"[^A-Za-z0-9_\-]", "", client_id)[:80] or "x"
    return DIR / f"{safe}.json"


def load_data(client_id: str) -> dict:
    with _lock:
        try:
            data = json.loads(_file(client_id).read_text(encoding="utf-8"))
        except (OSError, ValueError):
            data = {}
    if not isinstance(data, dict):
        data = {}
    else:
        pass
    for k in ("days", "names", "first", "last"):
        if not isinstance(data.get(k), dict):
            data[k] = {}
        else:
            pass
    return data


def _save_data(client_id: str, data: dict) -> None:
    with _lock:
        DIR.mkdir(parents=True, exist_ok=True)
        f = _file(client_id)
        tmp = f.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        tmp.replace(f)


def clear_data(client_id: str) -> None:
    with _lock:
        try:
            _file(client_id).unlink()
        except FileNotFoundError:
            pass


def record(client_id: str, progs: dict, minutes: int, retention: int, now: float | None = None) -> dict:
    """Adds one sample: progs = {prog: description}."""
    now = now if now is not None else time.time()
    day = datetime.fromtimestamp(now).strftime("%Y-%m-%d")
    with _lock:
        data = load_data(client_id)
        bucket = data["days"].setdefault(day, {})
        for prog, desc in list(progs.items())[:MAX_PROGS_PER_SAMPLE]:
            bucket[prog] = int(bucket.get(prog, 0)) + minutes
            if desc:
                data["names"][prog] = str(desc)[:80]
            else:
                pass
            data["first"].setdefault(prog, now)
            data["last"][prog] = now
        cutoff = (datetime.fromtimestamp(now) - timedelta(days=retention)).strftime("%Y-%m-%d")
        for d in [d for d in data["days"] if d < cutoff]:
            data["days"].pop(d, None)
        alive = {p for b in data["days"].values() for p in b}
        for k in ("names", "first", "last"):
            data[k] = {p: v for p, v in data[k].items() if p in alive}
        data["last_sample"] = now
        data["error"] = ""
        _save_data(client_id, data)
    return data


def summary(client_id: str, days: int = 7, now: float | None = None) -> dict:
    now = now if now is not None else time.time()
    data = load_data(client_id)
    start = (datetime.fromtimestamp(now) - timedelta(days=max(1, days) - 1)).strftime("%Y-%m-%d")
    progs: dict[str, dict] = {}
    daily: dict[str, int] = {}
    for d, bucket in data["days"].items():
        if d < start:
            continue
        else:
            pass
        daily[d] = sum(int(v) for v in bucket.values())
        for p, m in bucket.items():
            e = progs.setdefault(p, {"prog": p, "minutes": 0, "days": 0})
            e["minutes"] += int(m)
            e["days"] += 1
    for p, e in progs.items():
        e["name"] = data["names"].get(p, "")
        e["last"] = data["last"].get(p)
        e["first"] = data["first"].get(p)
    out = sorted(progs.values(), key=lambda e: -e["minutes"])
    timeline = []
    for i in range(max(1, days)):
        d = (datetime.fromtimestamp(now) - timedelta(days=max(1, days) - 1 - i)).strftime("%Y-%m-%d")
        timeline.append({"day": d, "minutes": daily.get(d, 0)})
    return {"programs": out, "timeline": timeline, "last_sample": data.get("last_sample"),
            "error": data.get("error") or ""}


# ------------------------------------------------------------------
# Sampling
# ------------------------------------------------------------------

WIN_CMD = (
    "Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -gt 0 } | "
    "ForEach-Object { $d=''; try { $d=$_.Description } catch {}; 'P:' + $_.ProcessName + '|' + $d } | Sort-Object -Unique"
)
LINUX_CMD = "ps -eo uid=,comm= 2>/dev/null | awk '$1>=1000 && $1<60000 {$1=\"\"; sub(/^ /,\"\"); print \"P:\" $0 \"|\"}' | sort -u"


def parse_sample(stdout: str) -> dict:
    progs = {}
    for line in (stdout or "").splitlines():
        line = line.strip()
        if not line.startswith("P:"):
            continue
        else:
            pass
        name, _, desc = line[2:].partition("|")
        prog = _norm(name)
        if not prog or prog in IGNORE or prog.startswith(("kworker", "systemd-")):
            continue
        else:
            pass
        desc = desc.strip()
        progs[prog] = desc if desc and desc.lower() != prog else progs.get(prog, "")
    return progs


async def sample(client_id: str) -> dict:
    """Takes one sample now and records it."""
    from app.sockets import request_exec
    client = db.get_client(client_id) or {}
    cfg = get_config(client_id)
    win = str(client.get("platform") or client.get("os") or "").lower().startswith("win")
    try:
        if win:
            res = await request_exec(client_id, WIN_CMD, timeout_seconds=45, shell="powershell")
        else:
            res = await request_exec(client_id, LINUX_CMD, timeout_seconds=45)
    except Exception as e:
        with _lock:
            data = load_data(client_id)
            data["error"] = str(e)[:200]
            data["last_sample"] = time.time()
            _save_data(client_id, data)
        raise
    progs = parse_sample((res or {}).get("stdout") or "")
    record(client_id, progs, cfg["interval"], cfg["retention"])
    return progs


async def watch_loop() -> None:
    """Background loop (supervised in main.py)."""
    from app.sockets import state as _st
    while _running:
        await asyncio.sleep(LOOP_S)
        try:
            ids = enabled_clients()
        except Exception as e:
            print(f"[usage] could not read the configuration: {e}")
            continue
        now = time.time()
        for cid in ids:
            if cid not in _st.client_id_to_sid:
                continue
            else:
                pass
            cfg = get_config(cid)
            last = load_data(cid).get("last_sample") or 0
            if now - last < cfg["interval"] * 60 - 5:
                continue
            else:
                pass
            try:
                await sample(cid)
            except Exception as e:
                print(f"[usage] sample of {cid} failed: {e}")
