"""
logbundle.py
------------
The log bundle: ONE ZIP with everything a developer needs to understand a
problem, without asking back (Settings -> Source -> Diagnostics -> Errors).

What is inside
--------------
  README.txt               what is in the bundle, period, hints
  error-code.txt           the exact error code(s): most recent error with its
                           full log entry and stack trace, all codes with
                           counters, codes found in the logs of the period
  error-codes.json         the same, machine readable
  system.txt / system.json the exact layout: Docker or native, container
                           limits, RAM / CPU / disk of the host, of the
                           backend process and of the frontend (the browser
                           of the person who downloads), versions, modules,
                           database, agents
  backend/                 console output, ring buffer, diagnostics files,
                           metrics, module crash reports
  frontend/                errors the dashboard reported (audit log)
  agents/<host>_<id>/      error logs the agents shipped to the backend
  audit-errors.txt         audit entries about errors and crashes

Principles
----------
  * NEVER throws. Every section is guarded; a section that fails is listed in
    bundle-problems.txt and the rest of the bundle is still delivered.
  * Bounded. Per-file and total size limits, so the download stays small.
  * Time window. Only the last N hours (lines are cut by their timestamp).
  * Secrets are scrubbed (best effort): tokens, passwords, JWTs, API keys.
    The bundle may still contain host names, paths and IP addresses of your
    network - check it before posting it publicly.
"""

from __future__ import annotations

import io
import json
import os
import platform
import re
import shutil
import sys
import time
import zipfile
from collections import Counter
from pathlib import Path

from app.paths import (
    DATA_DIR, DB_FILE, FRONTEND_DIR, LOGS_DIR, MODULE_CRASH_DIR, RECORDINGS_DIR, STORAGE_DIR,
)

# ---------------------------------------------------------------- limits
MAX_TOTAL_BYTES = 60 * 1024 * 1024     # uncompressed, whole bundle
MAX_FILE_BYTES = 5 * 1024 * 1024       # one text file
MAX_AGENT_FILE_BYTES = 1024 * 1024     # one agent log file
MAX_AUDIT_ROWS = 5000
MIN_HOURS, MAX_HOURS, DEFAULT_HOURS = 1, 720, 24   # audit retention is 30 days

_TS_LINE = re.compile(r"^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})")
_TS_BLOCK = re.compile(r"^===== (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) \[")
_ANSI = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")
_CODE = re.compile(r"\[ERROR (RMM-[A-Z0-9]+-\d+)\]")


# ---------------------------------------------------------------- scrubbing
_REDACT = [
    (re.compile(r"(?i)(authorization:\s*bearer\s+)[A-Za-z0-9._~+/=\-]+"), r"\1[redacted]"),
    (re.compile(r"eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{5,}"), "[jwt redacted]"),
    (re.compile(r"rmmak_[A-Za-z0-9._\-]+"), "[api-key redacted]"),
    (re.compile(r"(?i)(://[^/\s:@]+:)[^/\s@]+(@)"), r"\1[redacted]\2"),
    (re.compile(r"(?i)([?&](?:token|key|secret|password|pass|auth)=)[^&\s\"']+"), r"\1[redacted]"),
    (re.compile(r"(?i)\b((?:agent_)?token|jwt_secret|secret|password|passwd|pwd|api[_-]?key)"
                r"([\"']?\s*[=:]\s*)([\"'])?[^\s\"',;&}]{3,}"), r"\1\2\3[redacted]"),
]


def _redact(text: str) -> str:
    for rx, repl in _REDACT:
        text = rx.sub(repl, text)
    return text


# ---------------------------------------------------------------- helpers
def _ts_of(line: str) -> float | None:
    m = _TS_BLOCK.match(line) or _TS_LINE.match(line)
    if not m:
        return None
    try:
        return time.mktime(time.strptime(f"{m.group(1)} {m.group(2)}", "%Y-%m-%d %H:%M:%S"))
    except (ValueError, OverflowError):
        return None


def _cut_window(text: str, cutoff: float) -> str:
    """Keeps only lines newer than `cutoff`. Lines without a timestamp (stack
    traces, continuation lines) belong to the line before them. A text with no
    timestamps at all is returned unchanged."""
    lines = text.splitlines()
    if not any(_ts_of(l) is not None for l in lines):
        return text
    out, keep = [], True          # lines before the first timestamp are kept
    for line in lines:
        ts = _ts_of(line)
        if ts is not None:
            keep = ts >= cutoff
        if keep:
            out.append(line)
    return "\n".join(out) + ("\n" if out else "")


def _tail_text(path: Path, max_bytes: int) -> str:
    try:
        size = path.stat().st_size
        with open(path, "rb") as f:
            if size > max_bytes:
                f.seek(size - max_bytes)
            data = f.read()
        text = data.decode("utf-8", errors="replace")
        if size > max_bytes:
            text = text.split("\n", 1)[-1]          # drop the cut first line
        return text
    except OSError:
        return ""


def _read(path: str) -> str:
    try:
        return Path(path).read_text(errors="ignore").strip()
    except OSError:
        return ""


def _mb(n) -> float | None:
    try:
        return round(float(n) / 1048576, 1)
    except (TypeError, ValueError):
        return None


def _iso(ts: float) -> str:
    return time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(ts))


def _dir_size(path: Path, budget_s: float = 3.0, max_files: int = 300000) -> dict:
    """Size and file count of a folder; bounded in time so a huge storage
    cannot hold the download up."""
    total, files, t0, truncated = 0, 0, time.monotonic(), False
    stack = [str(path)]
    while stack:
        cur = stack.pop()
        try:
            with os.scandir(cur) as it:
                for e in it:
                    try:
                        if e.is_dir(follow_symlinks=False):
                            stack.append(e.path)
                        elif e.is_file(follow_symlinks=False):
                            total += e.stat(follow_symlinks=False).st_size
                            files += 1
                    except OSError:
                        continue
                    if files >= max_files or time.monotonic() - t0 > budget_s:
                        truncated = True
                        stack.clear()
                        break
        except OSError:
            continue
    return {"mb": _mb(total), "files": files, "truncated": truncated}


def _disk(path: Path) -> dict:
    try:
        u = shutil.disk_usage(str(path))
        return {"total_gb": round(u.total / 1073741824, 1),
                "used_gb": round(u.used / 1073741824, 1),
                "free_gb": round(u.free / 1073741824, 1),
                "used_percent": round(u.used * 100 / u.total, 1) if u.total else None}
    except OSError as e:
        return {"error": str(e)}


# ---------------------------------------------------------------- bundle
class _Bundle:
    """A ZIP with a size budget and a list of problems."""

    def __init__(self):
        self.buf = io.BytesIO()
        self.z = zipfile.ZipFile(self.buf, "w", zipfile.ZIP_DEFLATED)
        self.used = 0
        self.problems: list[str] = []
        self.names: list[str] = []

    def add(self, name: str, content, scrub: bool = True) -> bool:
        if isinstance(content, (dict, list)):
            content = json.dumps(content, indent=1, ensure_ascii=False, default=str)
        if isinstance(content, str):
            if scrub:
                content = _redact(content)
            data = content.encode("utf-8", errors="replace")
        else:
            data = content
        if len(data) > MAX_FILE_BYTES:
            data = data[-MAX_FILE_BYTES:]
        if self.used + len(data) > MAX_TOTAL_BYTES:
            self.problems.append(f"{name}: skipped, the bundle size limit was reached")
            return False
        self.z.writestr(name, data)
        self.used += len(data)
        self.names.append(name)
        return True

    def problem(self, where: str, exc: BaseException) -> None:
        self.problems.append(f"{where}: {type(exc).__name__}: {exc}")

    def close(self) -> bytes:
        self.z.close()
        return self.buf.getvalue()


# ================================================================ error codes
def _code_catalog() -> dict:
    """code -> {name, meaning, hint}, read from the Codes class itself so the
    catalog can never drift away from the code."""
    import inspect
    from app import errors
    cat: dict = {}
    try:
        src = inspect.getsource(errors.Codes)
    except (OSError, TypeError):
        src = ""
    for m in re.finditer(r'^\s+([A-Z0-9_]+)\s*=\s*"(RMM-[A-Z0-9]+-\d+)"[ \t]*(?:#[ \t]*(.*))?$',
                         src, re.M):
        cat[m.group(2)] = {"name": m.group(1), "meaning": (m.group(3) or "").strip(),
                           "hint": errors.HINTS.get(m.group(2), "")}
    return cat


def _ring_entry_for(code: str) -> str:
    """The newest full ring-buffer entry (head, hint, stack trace) of a code."""
    try:
        from app import diagnostics
        needle = f"[ERROR {code}]"
        for entry in reversed(diagnostics.tail(diagnostics.RING_SIZE)):
            if needle in entry:
                return entry
    except Exception:
        pass
    return ""


def _error_code_files(b: _Bundle, hours: int, logs_text: list[str]) -> None:
    from app import errors
    cat = _code_catalog()
    summ = errors.summary()
    recent = list(errors.recent)
    counters = dict(errors.counters)

    # Codes found in the log texts of the period - includes earlier runs of
    # the backend, which the in-memory counters do not know.
    found: dict = {}
    for text in logs_text:
        for line in text.splitlines():
            m = _CODE.search(line)
            if not m:
                continue
            code = m.group(1)
            f = found.setdefault(code, {"count": 0, "last_line": ""})
            f["count"] += 1
            f["last_line"] = line.strip()[:400]

    last = recent[-1] if recent else None
    lines = ["BYTERA log bundle - error codes",
             f"Generated: {_iso(time.time())}   Period: last {hours} h", ""]

    lines.append("MOST RECENT ERROR (since the backend started)")
    if last:
        code = last["code"]
        meta = cat.get(code, {})
        lines += [
            f"Code:      {code}" + (f"   ({meta['name']})" if meta.get("name") else ""),
            f"Meaning:   {meta.get('meaning') or '-'}",
            f"When:      {_iso(last['at'] / 1000)}",
            f"Doing:     {last.get('doing') or '-'}",
            f"Context:   {', '.join(f'{k}={v}' for k, v in (last.get('context') or {}).items()) or '-'}",
            f"Error:     {last.get('error') or '-'}",
            f"Hint:      {meta.get('hint') or '-'}",
            f"Count:     {counters.get(code, 0)}x since the backend started",
        ]
        entry = _ring_entry_for(code)
        if entry:
            lines += ["", "--- full log entry with stack trace ---", entry]
    else:
        lines.append("No error code was reported since the backend started.")
    lines.append("")

    lines.append("ALL ERROR CODES SINCE THE BACKEND STARTED")
    if counters:
        last_by_code = {}
        for r in recent:
            last_by_code[r["code"]] = r
        for code, n in sorted(counters.items(), key=lambda x: -x[1]):
            r = last_by_code.get(code, {})
            meta = cat.get(code, {})
            lines.append(f"{code:<16} {n:>6}x  last {_iso(r['at'] / 1000) if r else '-':<19}  "
                         f"{meta.get('meaning') or r.get('doing') or ''}")
    else:
        lines.append("(none)")
    lines.append("")

    lines.append(f"CODES FOUND IN THE LOGS OF THE LAST {hours} H (includes earlier runs)")
    if found:
        for code, f in sorted(found.items(), key=lambda x: -x[1]["count"]):
            lines.append(f"{code:<16} {f['count']:>6}x  {cat.get(code, {}).get('meaning', '')}")
            lines.append(f"    {f['last_line']}")
    else:
        lines.append("(none)")
    lines += ["", "Errors of the dashboard (frontend) have no code; see frontend/errors.txt.",
              "Errors of the agents are in agents/<host>_<id>/."]
    b.add("error-code.txt", "\n".join(lines) + "\n")

    b.add("error-codes.json", {
        "generated": _iso(time.time()), "period_hours": hours,
        "most_recent": ({**last, "at_iso": _iso(last["at"] / 1000),
                         **cat.get(last["code"], {})} if last else None),
        "since_backend_start": {c: {"count": n, **cat.get(c, {})} for c, n in counters.items()},
        "found_in_logs": {c: {**f, **cat.get(c, {})} for c, f in found.items()},
        "recent": summ.get("recent", []),
    })


# ================================================================ system
def _cgroup() -> dict:
    out: dict = {}
    mem_max = _read("/sys/fs/cgroup/memory.max")
    if mem_max:                                           # cgroup v2
        out["cgroup"] = "v2"
        out["memory_limit"] = "unlimited" if mem_max == "max" else f"{_mb(mem_max)} MB"
        out["memory_used_mb"] = _mb(_read("/sys/fs/cgroup/memory.current") or None)
        cpu = _read("/sys/fs/cgroup/cpu.max").split()
        if len(cpu) == 2 and cpu[0] != "max":
            try:
                out["cpu_limit"] = round(int(cpu[0]) / int(cpu[1]), 2)
            except (ValueError, ZeroDivisionError):
                pass
        else:
            out["cpu_limit"] = "unlimited"
        pids = _read("/sys/fs/cgroup/pids.max")
        if pids:
            out["pids_limit"] = pids
            out["pids_current"] = _read("/sys/fs/cgroup/pids.current")
        return out
    lim = _read("/sys/fs/cgroup/memory/memory.limit_in_bytes")
    if lim:                                               # cgroup v1
        out["cgroup"] = "v1"
        try:
            out["memory_limit"] = "unlimited" if int(lim) > 1 << 60 else f"{_mb(lim)} MB"
        except ValueError:
            out["memory_limit"] = lim
        out["memory_used_mb"] = _mb(_read("/sys/fs/cgroup/memory/memory.usage_in_bytes") or None)
        q = _read("/sys/fs/cgroup/cpu/cpu.cfs_quota_us")
        p = _read("/sys/fs/cgroup/cpu/cpu.cfs_period_us")
        try:
            out["cpu_limit"] = "unlimited" if int(q) <= 0 else round(int(q) / int(p), 2)
        except (ValueError, ZeroDivisionError):
            pass
    return out


def _cpu_model() -> str:
    for line in _read("/proc/cpuinfo").splitlines():
        if line.lower().startswith("model name"):
            return line.split(":", 1)[-1].strip()
    return platform.processor() or platform.machine()


def _backend_process() -> dict:
    out: dict = {"pid": os.getpid(), "python": sys.version.split()[0]}
    try:
        import psutil
        p = psutil.Process()
        with p.oneshot():
            out["ram_rss_mb"] = _mb(p.memory_info().rss)
            out["ram_vms_mb"] = _mb(p.memory_info().vms)
            out["cpu_percent"] = p.cpu_percent(interval=0.3)
            out["threads"] = p.num_threads()
            out["uptime_s"] = int(time.time() - p.create_time())
            try:
                out["open_files"] = p.num_fds()
            except Exception:
                pass
            try:
                out["connections"] = len(p.net_connections(kind="inet"))
            except Exception:
                pass
        kids = []
        for c in p.children(recursive=True):
            try:
                kids.append({"pid": c.pid, "name": c.name(), "ram_mb": _mb(c.memory_info().rss)})
            except Exception:
                continue
        kids.sort(key=lambda k: -(k["ram_mb"] or 0))
        out["child_processes"] = kids[:15]
        out["child_ram_mb"] = round(sum(k["ram_mb"] or 0 for k in kids), 1)
    except Exception as e:
        out["error"] = f"psutil unavailable: {e}"
    try:
        from app import diagnostics
        out["event_loop_worst_block_s"] = round(diagnostics._loop_beat["worst"], 2)
        out["event_loop_dumps"] = diagnostics._loop_beat["dumps"]
    except Exception:
        pass
    return out


def _host() -> dict:
    out: dict = {"os": platform.platform(), "machine": platform.machine(),
                 "cpu_model": _cpu_model(), "cpu_threads": os.cpu_count()}
    try:
        import psutil
        vm, sw = psutil.virtual_memory(), psutil.swap_memory()
        out.update({
            "cpu_cores": psutil.cpu_count(logical=False),
            "cpu_percent_now": psutil.cpu_percent(interval=0.4),
            "ram_total_mb": _mb(vm.total), "ram_used_mb": _mb(vm.total - vm.available),
            "ram_available_mb": _mb(vm.available), "ram_used_percent": round(vm.percent, 1),
            "swap_total_mb": _mb(sw.total), "swap_used_mb": _mb(sw.used),
            "uptime_s": int(time.time() - psutil.boot_time()),
        })
    except Exception as e:
        out["error"] = f"psutil unavailable: {e}"
    try:
        out["load_average"] = [round(x, 2) for x in os.getloadavg()]
    except (OSError, AttributeError):
        pass
    return out


def _install() -> dict:
    from app import runtime_env
    info = runtime_env.runtime_info()
    docker = bool(info.get("is_docker"))
    out = {
        "kind": info.get("install_kind"), "docker": docker,
        "container": info.get("container_name"), "compose_project": info.get("compose_project"),
        "listen": f"{info.get('host')}:{info.get('port')}", "guacd": info.get("guacd"),
        "locked_settings": info.get("locked_settings"),
    }
    if docker:
        out["docker_socket_mounted"] = Path("/var/run/docker.sock").exists()
        out["tun_device"] = Path("/dev/net/tun").exists()
        out["resource_env"] = {k: os.getenv(k) for k in
                               ("RMM_CPUS", "RMM_MEMORY", "RMM_MEMORY_MIN", "RMM_SHM",
                                "GUACD_CPUS", "GUACD_MEMORY", "TZ") if os.getenv(k)}
        out["limits"] = _cgroup()
        try:
            import subprocess
            if shutil.which("docker"):
                r = subprocess.run(["docker", "version", "--format", "{{.Server.Version}}"],
                                   capture_output=True, text=True, timeout=4)
                if r.returncode == 0:
                    out["docker_engine_version"] = r.stdout.strip()
        except Exception:
            pass
    else:
        out["limits"] = _cgroup()
    return out


def _frontend(browser: dict | None) -> dict:
    out: dict = {
        "served_by": "the backend process (static files, same process and port)",
        "dir": str(FRONTEND_DIR), **_dir_size(FRONTEND_DIR, budget_s=2.0),
        "browser_of_the_downloader": browser or "not sent",
    }
    return out


def _storage() -> dict:
    out: dict = {"filesystem_of_data": _disk(DATA_DIR)}
    for label, path in (("data", DATA_DIR), ("storage", STORAGE_DIR), ("logs", LOGS_DIR),
                        ("recordings", RECORDINGS_DIR)):
        out[label] = _dir_size(path, budget_s=2.0) if path.exists() else {"mb": 0, "files": 0}
    return out


def _database() -> dict:
    out: dict = {}
    try:
        from app import dbsync
        cfg = dbsync.load_config()
        out["mode"] = cfg.get("mode")
        if cfg.get("mode") == "external":
            out["external"] = {k: cfg.get(k) for k in ("type", "host", "port", "database")}
    except Exception as e:
        out["config_error"] = str(e)
    for suffix in ("", "-wal", "-shm"):
        p = Path(str(DB_FILE) + suffix)
        if p.exists():
            out[f"sqlite{suffix or '_file'}_mb"] = _mb(p.stat().st_size)
    return out


def _modules() -> dict:
    out: dict = {}
    try:
        from app import modules
        data = modules.list_all()
        keys = ("id", "name", "version", "enabled", "active", "loaded", "crashed", "disabled")
        mods = [{k: m.get(k) for k in keys if k in m} for m in data.get("modules", [])]
        out["modules"] = mods
        out["active"] = [m.get("id") for m in mods if m.get("enabled") or m.get("active")]
        out["discover_errors"] = data.get("errors", [])
    except Exception as e:
        out["error"] = str(e)
    return out


def _agents() -> dict:
    from app import db
    from app.main import get_agent_version
    try:
        from app.sockets import state as sock
    except Exception:
        sock = None
    rows = []
    for c in db.list_clients():
        cid = c.get("id")
        rows.append({
            "id": cid, "hostname": c.get("hostname"), "platform": c.get("platform"),
            "arch": c.get("arch"), "release": c.get("release"),
            "agent_version": c.get("agent_version"),
            "online": bool(sock.is_online(cid)) if sock else None,
            "last_seen": _iso(c["last_seen"] / 1000) if c.get("last_seen") else None,
        })
    versions = Counter(r["agent_version"] or "unknown" for r in rows)
    return {"total": len(rows), "online": sum(1 for r in rows if r["online"]),
            "agent_version_on_server": get_agent_version(),
            "versions": dict(versions), "list": rows}


def _versions() -> dict:
    from app.main import get_agent_version, get_backend_version
    return {"backend": get_backend_version(), "agent_on_server": get_agent_version(),
            "python": sys.version.split()[0]}


def _settings_flags() -> dict:
    from app import db
    out = {}
    for key in ("maintenance_agents", "security_require_e2e"):
        try:
            out[key] = db.get_setting(key, "")
        except Exception:
            pass
    return out


def _system_text(s: dict) -> str:
    def g(d, *keys, default="-"):
        for k in keys:
            d = d.get(k) if isinstance(d, dict) else None
        return default if d in (None, "") else d

    inst, host, proc = s["install"], s["host"], s["backend_process"]
    fe, st, db_, ag = s["frontend"], s["storage"], s["database"], s["agents"]
    br = fe.get("browser_of_the_downloader")
    lim = inst.get("limits", {})
    L = [
        "BYTERA system layout", f"Generated: {s['generated']}", "",
        "INSTALLATION",
        f"  Runs as:        {'DOCKER container' if inst['docker'] else 'native program (no Docker)'}",
        f"  Container:      {g(inst, 'container')}   compose project: {g(inst, 'compose_project')}",
        f"  Listens on:     {inst['listen']}   guacd: {g(inst, 'guacd')}",
        f"  Docker socket:  {g(inst, 'docker_socket_mounted')}   /dev/net/tun: {g(inst, 'tun_device')}"
        f"   engine: {g(inst, 'docker_engine_version')}",
        f"  Limits:         memory {g(lim, 'memory_limit')}, cpus {g(lim, 'cpu_limit')}"
        f" (cgroup {g(lim, 'cgroup')}); env {g(inst, 'resource_env')}",
        "",
        "VERSIONS",
        f"  Backend {s['versions']['backend']}   Agent on server {s['versions']['agent_on_server']}"
        f"   Python {s['versions']['python']}",
        "",
        "HOST (the machine or VM the backend runs on)",
        f"  OS:    {host['os']} ({host['machine']})",
        f"  CPU:   {host['cpu_model']} - {g(host, 'cpu_cores')} cores / {host['cpu_threads']} threads,"
        f" now {g(host, 'cpu_percent_now')} %, load {g(host, 'load_average')}",
        f"  RAM:   {g(host, 'ram_used_mb')} / {g(host, 'ram_total_mb')} MB used"
        f" ({g(host, 'ram_used_percent')} %), swap {g(host, 'swap_used_mb')} / {g(host, 'swap_total_mb')} MB",
        f"  Disk:  {g(st, 'filesystem_of_data', 'used_gb')} / {g(st, 'filesystem_of_data', 'total_gb')} GB used,"
        f" {g(st, 'filesystem_of_data', 'free_gb')} GB free",
        "",
        "BACKEND PROCESS",
        f"  RAM {g(proc, 'ram_rss_mb')} MB (virtual {g(proc, 'ram_vms_mb')} MB), CPU {g(proc, 'cpu_percent')} %,"
        f" threads {g(proc, 'threads')}, open files {g(proc, 'open_files')}, connections {g(proc, 'connections')}",
        f"  Uptime {g(proc, 'uptime_s')} s   worst event-loop block {g(proc, 'event_loop_worst_block_s')} s"
        f" ({g(proc, 'event_loop_dumps')} stack dumps)",
        f"  Child processes: {len(proc.get('child_processes', []))}, together {g(proc, 'child_ram_mb')} MB",
        "",
        "FRONTEND",
        f"  Delivered by: {fe['served_by']}",
        f"  Files on disk: {g(fe, 'files')} files, {g(fe, 'mb')} MB",
    ]
    if isinstance(br, dict):
        L += [
            f"  Browser: {g(br, 'userAgent')}",
            f"  Screen {g(br, 'screen')}, window {g(br, 'viewport')}, pixel ratio {g(br, 'devicePixelRatio')}",
            f"  CPU threads {g(br, 'hardwareConcurrency')}, device RAM ~{g(br, 'deviceMemoryGB')} GB,"
            f" JS heap {g(br, 'jsHeapUsedMB')} / {g(br, 'jsHeapLimitMB')} MB",
            f"  Network: {g(br, 'connectionType')}, {g(br, 'downlinkMbps')} Mbit/s, rtt {g(br, 'rttMs')} ms;"
            f" page load {g(br, 'pageLoadMs')} ms; language {g(br, 'language')}; time zone {g(br, 'timeZone')}",
        ]
    else:
        L.append("  Browser info: not sent")
    L += [
        "",
        "STORAGE",
        f"  data {g(st, 'data', 'mb')} MB, storage {g(st, 'storage', 'mb')} MB,"
        f" logs {g(st, 'logs', 'mb')} MB, recordings {g(st, 'recordings', 'mb')} MB",
        f"  Database: mode {g(db_, 'mode')}, sqlite file {g(db_, 'sqlite_file_mb')} MB"
        f" (wal {g(db_, 'sqlite-wal_mb')} MB)",
        "",
        "MODULES",
        f"  Active: {', '.join(s['modules'].get('active', [])) or '-'}",
        "",
        "AGENTS",
        f"  {ag['online']} online of {ag['total']}; versions {ag['versions']}",
    ]
    return "\n".join(L) + "\n"


# ================================================================ main
def clean_browser(info) -> dict | None:
    """Only known keys, only plain values, short strings."""
    if not isinstance(info, dict):
        return None
    out: dict = {}
    for k in ("userAgent", "platform", "language", "timeZone", "screen", "viewport", "devicePixelRatio",
              "hardwareConcurrency", "deviceMemoryGB", "jsHeapUsedMB", "jsHeapLimitMB", "connectionType",
              "downlinkMbps", "rttMs", "pageLoadMs", "origin", "frontendVersion", "theme", "openWindows"):
        v = info.get(k)
        if isinstance(v, (int, float, bool)):
            out[k] = v
        elif isinstance(v, str):
            out[k] = v[:300]
    return out or None


def build(hours: int = DEFAULT_HOURS, browser: dict | None = None, username: str = "",
          extra=None, readme_extra: str = "") -> bytes:
    """Builds the bundle. Never throws.
    extra(b): optional callback that adds own files (error bundle, errorbundle.py)."""
    hours = max(MIN_HOURS, min(int(hours or DEFAULT_HOURS), MAX_HOURS))
    now = time.time()
    cutoff = now - hours * 3600
    b = _Bundle()
    logs_text: list[str] = []          # texts scanned for error codes later

    def guard(where: str, fn):
        try:
            return fn()
        except Exception as e:         # noqa: BLE001 - a section must never break the bundle
            b.problem(where, e)
            return None

    # ----------------------------------------------------------- backend logs
    def backend_logs():
        from app import diagnostics
        from app.loghub import hub
        console = _ANSI.sub("", hub.history().replace("\r\n", "\n"))
        console = _cut_window(console, cutoff)
        b.add("backend/console-output.txt", console)
        logs_text.append(console)

        ring = _cut_window("\n".join(diagnostics.tail(diagnostics.RING_SIZE)), cutoff)
        b.add("backend/ringbuffer.txt", ring)
        logs_text.append(ring)

        samples = [x for x in list(diagnostics.st.samples) if x.get("t", 0) / 1000 >= cutoff]
        b.add("backend/metrics.json", samples)
        b.add("backend/metrics-now.json", diagnostics.sample())

        seen = set()
        for folder in (diagnostics.LOG_DIR, LOGS_DIR):
            try:
                files = sorted(p for p in folder.iterdir() if p.is_file())
            except OSError:
                continue
            for p in files:
                if p in seen:
                    continue
                seen.add(p)
                try:
                    if p.stat().st_mtime < cutoff:
                        continue
                except OSError:
                    continue
                text = _cut_window(_tail_text(p, MAX_FILE_BYTES), cutoff)
                if text.strip():
                    b.add(f"backend/{p.name}", text)
                    logs_text.append(text)

    guard("backend logs", backend_logs)

    def crashes():
        if not MODULE_CRASH_DIR.is_dir():
            return
        for mod_dir in sorted(MODULE_CRASH_DIR.iterdir()):
            if not mod_dir.is_dir():
                continue
            for f in sorted(mod_dir.glob("crash-*.json")):
                try:
                    if f.stat().st_mtime >= cutoff:
                        b.add(f"backend/module-crashes/{mod_dir.name}/{f.name}",
                              _tail_text(f, 256 * 1024))
                except OSError:
                    continue

    guard("module crash reports", crashes)

    # ----------------------------------------------------------- frontend + audit
    def audit_files():
        from app import db
        rows = db.list_audit_errors_since(int(cutoff * 1000), MAX_AUDIT_ROWS)
        fe_lines, other = [], []
        for r in rows:
            line = (f"{_iso(r['ts'] / 1000)}  {r.get('username') or '-':<14} {r['action']:<26} "
                    f"{r.get('target') or '-'}  {(r.get('details') or '').replace(chr(10), ' ')}")
            (fe_lines if str(r["action"]).startswith(("frontend.", "error.")) else other).append(line)
        b.add("frontend/errors.txt",
              "Errors and crashes the dashboard (browser side) reported, newest last.\n"
              "Actions: error.reported, error.warn, frontend.crash, frontend.crash_recovered\n\n"
              + ("\n".join(fe_lines) if fe_lines else "(none in this period)") + "\n")
        b.add("audit-errors.txt",
              "Audit entries about crashes, failures and diagnostics, newest last.\n\n"
              + ("\n".join(other) if other else "(none in this period)") + "\n")

    guard("frontend errors / audit", audit_files)

    # ----------------------------------------------------------- agent logs
    def agent_logs():
        from app.agentlogs import AGENT_LOGS_DIR
        if not AGENT_LOGS_DIR.is_dir():
            b.add("agents/README.txt", "No agent has shipped logs to this backend yet.\n")
            return
        count = 0
        for d in sorted(p for p in AGENT_LOGS_DIR.iterdir() if p.is_dir()):
            for f in sorted(d.glob("*.log*")):
                try:
                    if f.stat().st_mtime < cutoff:
                        continue
                except OSError:
                    continue
                text = _cut_window(_tail_text(f, MAX_AGENT_FILE_BYTES), cutoff)
                if text.strip() and b.add(f"agents/{d.name}/{f.name}", text):
                    count += 1
        if not count:
            b.add("agents/README.txt", f"No agent shipped an error in the last {hours} h.\n")

    guard("agent logs", agent_logs)

    # ----------------------------------------------------------- error codes
    guard("error codes", lambda: _error_code_files(b, hours, logs_text))

    # ----------------------------------------------------------- layout
    system: dict = {"generated": _iso(now), "period_hours": hours}
    for key, fn in (("install", _install), ("versions", _versions), ("host", _host),
                    ("backend_process", _backend_process), ("frontend", lambda: _frontend(browser)),
                    ("storage", _storage), ("database", _database), ("modules", _modules),
                    ("agents", _agents), ("settings", _settings_flags)):
        system[key] = guard(f"system/{key}", fn) or {"error": "could not be collected"}
    b.add("system.json", system)
    try:
        b.add("system.txt", _system_text(system))
    except Exception as e:             # noqa: BLE001
        b.problem("system.txt", e)

    if extra is not None:
        guard("error bundle", lambda: extra(b))

    # ----------------------------------------------------------- README + problems
    readme = readme_extra + f"""BYTERA log bundle
=================
Created:     {_iso(now)}   by {username or '-'}
Period:      the last {hours} hours
Backend:     {system['versions'].get('backend', '?') if isinstance(system.get('versions'), dict) else '?'}

Files
-----
error-code.txt       THE exact error code(s) - start here
error-codes.json     the same, machine readable
system.txt / .json   exact layout: Docker or native, limits, RAM / CPU / disk of
                     host, backend process and frontend (the browser that
                     downloaded this bundle), modules, database, agents
backend/             console output, ring buffer, diagnostics files, metrics,
                     module crash reports
frontend/errors.txt  errors the dashboard reported
audit-errors.txt     audit entries about errors and crashes
agents/<host>_<id>/  error logs shipped by the agents

Privacy
-------
Tokens, passwords, JWTs, API keys and URL credentials are replaced by
[redacted] (best effort). Host names, IP addresses and paths of your network
can still appear - look through the bundle before you post it publicly.
"""
    b.add("README.txt", readme, scrub=False)
    if b.problems:
        b.add("bundle-problems.txt",
              "Some parts could not be collected. The rest of the bundle is complete.\n\n"
              + "\n".join(b.problems) + "\n", scrub=False)
    return b.close()
