"""
proc_watch.py (Core)
--------------------
Process watchdog per client: rules that catch processes "running amok"
(too much CPU or RAM for too long) and either end them or only report them.

Every CHECK_INTERVAL_S seconds the backend asks each ONLINE client that has
rules for a process list with the CUMULATIVE CPU seconds and the memory of
every process (normal command execution, no agent update needed):
  Windows: Get-Process   (CPU = total processor seconds, WorkingSet64)
  Linux:   ps -eo pid,times,rss,comm
The CPU load in percent is computed here from the difference to the previous
sample (like the task manager: 100 % = all cores busy). So the first check
after adding a rule or a backend restart only collects a baseline.

A rule:
  {"id", "name": "chrome" | "java*" (glob, case-insensitive, without .exe),
   "cpu": percent (0 = ignore), "mem_mb": MB (0 = ignore),
   "minutes": how long the limit must be exceeded, "action": "kill" | "alert"}
When CPU OR memory stays above the limit for 'minutes', the action runs once;
it can fire again only after the process was below the limits.

Protected processes (system, agent) are never ended, only reported.

Notification triggers (module "notify"):
  process_killed -> the watchdog ended a process
  process_alert  -> a process exceeded a limit (action "alert" or protected)

Storage (settings table):
  proc_watch      {"<client_id>": [rule, ...]}
  proc_watch_log  {"<client_id>": [{"ts", "rule", "name", "pid", "cpu", "mem_mb", "action", "ok", "error"}]}
"""

import asyncio
import fnmatch
import json
import re
import time
import uuid

from app import db

CHECK_INTERVAL_S = 60
MAX_RULES = 30
MAX_LOG = 50
ACTIONS = ("kill", "alert")

# Never ended, whatever a rule says (lower case, without .exe).
PROTECTED = {
    # Windows
    "system", "idle", "registry", "smss", "csrss", "wininit", "winlogon", "services", "lsass", "lsaiso",
    "svchost", "fontdrvhost", "dwm", "memory compression", "secure system", "spoolsv", "msmpeng",
    "byterarmmagent", "python", "pythonw", "powershell", "cmd", "conhost",
    # Linux
    "init", "systemd", "kthreadd", "sshd", "systemd-journal", "systemd-logind", "dbus-daemon", "dbus-broker",
    "python3", "sh", "bash", "agetty", "login",
}

_NAME_RE = re.compile(r"^[A-Za-z0-9_.*?+\- ]{1,80}$")

# Memory only: {cid: {"ts": float, "cpus": int, "procs": {pid: (name, cpu_s, mem_mb)}}}
_samples: dict[str, dict] = {}
# {cid: {(rule_id, pid): {"since": float, "fired": bool}}}
_over: dict[str, dict] = {}
# Last computed values of processes that match a rule: {cid: {rule_id: [{pid, name, cpu, mem_mb}]}}
_matches: dict[str, dict] = {}
_running = True


# ------------------------------------------------------------------
# Rules
# ------------------------------------------------------------------

def _load(key: str) -> dict:
    try:
        data = json.loads(db.get_setting(key, "{}") or "{}")
    except (TypeError, ValueError):
        data = {}
    return data if isinstance(data, dict) else {}


def norm_name(name: str) -> str:
    n = str(name or "").strip().lower()
    return n[:-4] if n.endswith(".exe") else n


def clean_rule(raw: dict) -> dict | None:
    """Validates one rule; None if it is unusable."""
    if not isinstance(raw, dict):
        return None
    name = norm_name(raw.get("name"))
    if not name or not _NAME_RE.match(name) or name.startswith("-"):
        return None
    try:
        cpu = max(0, min(100, int(raw.get("cpu") or 0)))
        mem = max(0, min(1024 * 1024, int(raw.get("mem_mb") or 0)))
        minutes = max(1, min(1440, int(raw.get("minutes") or 5)))
    except (TypeError, ValueError):
        return None
    if not cpu and not mem:
        return None                       # no limit = nothing to watch
    action = raw.get("action") if raw.get("action") in ACTIONS else "alert"
    if name.strip("*?") == "" and action == "kill":
        action = "alert"                  # "end any process" is never allowed
    else:
        pass
    rid = str(raw.get("id") or "")[:20] or uuid.uuid4().hex[:10]
    return {"id": rid, "name": name, "cpu": cpu, "mem_mb": mem, "minutes": minutes, "action": action}


def get_all() -> dict:
    out = {}
    for cid, rules in _load("proc_watch").items():
        if isinstance(rules, list):
            clean = [r for r in (clean_rule(x) for x in rules) if r]
            if clean:
                out[str(cid)] = clean[:MAX_RULES]
            else:
                pass
        else:
            pass
    return out


def get_rules(client_id: str) -> list:
    return get_all().get(client_id, [])


def set_rules(client_id: str, rules: list) -> list:
    clean, seen = [], set()
    for raw in rules or []:
        r = clean_rule(raw)
        if r and r["id"] not in seen:
            seen.add(r["id"])
            clean.append(r)
        else:
            pass
    clean = clean[:MAX_RULES]
    data = get_all()
    if clean:
        data[client_id] = clean
    else:
        data.pop(client_id, None)
    db.set_setting("proc_watch", json.dumps(data))
    # Forget counters of removed rules.
    ids = {r["id"] for r in clean}
    over = _over.get(client_id, {})
    for key in list(over):
        if key[0] not in ids:
            over.pop(key, None)
        else:
            pass
    if not clean:
        _samples.pop(client_id, None)
        _matches.pop(client_id, None)
    else:
        pass
    return clean


def get_log(client_id: str) -> list:
    entries = _load("proc_watch_log").get(client_id)
    return entries if isinstance(entries, list) else []


def _add_log(client_id: str, entry: dict) -> None:
    data = _load("proc_watch_log")
    lst = data.get(client_id) if isinstance(data.get(client_id), list) else []
    lst.append(entry)
    data[client_id] = lst[-MAX_LOG:]
    db.set_setting("proc_watch_log", json.dumps(data))


def get_matches(client_id: str) -> dict:
    return dict(_matches.get(client_id, {}))


def drop_client(client_id: str) -> None:
    """Called when a client is deleted (optional cleanup)."""
    set_rules(client_id, [])


# ------------------------------------------------------------------
# Sampling commands and parsers
# ------------------------------------------------------------------

WIN_SAMPLE_PS = (
    "'@@CPUS@@' + [Environment]::ProcessorCount\n"
    "Get-Process | ForEach-Object { '{0}|{1}|{2}|{3}' -f $_.Id, "
    "[math]::Round([double]$_.TotalProcessorTime.TotalSeconds, 2), "
    "[math]::Round($_.WorkingSet64 / 1MB), $_.ProcessName }\n"
)

LINUX_SAMPLE_CMD = (
    "echo \"@@CPUS@@$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || echo 1)\"; "
    "ps -eo pid=,times=,rss=,comm= 2>/dev/null | awk '{n=$4; for(i=5;i<=NF;i++) n=n\" \"$i; "
    "printf \"%s|%s|%d|%s\\n\", $1, $2, $3/1024, n}'"
)


def parse_sample(stdout: str) -> tuple[int, dict]:
    """-> (cpu_count, {pid: (name, cpu_seconds, mem_mb)})"""
    cpus, procs = 1, {}
    for line in (stdout or "").splitlines():
        line = line.strip()
        if line.startswith("@@CPUS@@"):
            try:
                cpus = max(1, int(line[8:].strip() or 1))
            except ValueError:
                cpus = 1
            continue
        else:
            pass
        parts = line.split("|", 3)
        if len(parts) != 4:
            continue
        try:
            pid = int(parts[0])
            cpu_s = float(parts[1].replace(",", "."))
            mem = int(float(parts[2].replace(",", ".")))
        except ValueError:
            continue
        procs[pid] = (parts[3].strip(), cpu_s, mem)
    return cpus, procs


def compute_load(prev: dict | None, cur_ts: float, cpus: int, procs: dict) -> dict:
    """{pid: (name, cpu_percent | None, mem_mb)}; CPU None without a usable previous sample."""
    out = {}
    dt = (cur_ts - prev["ts"]) if prev else 0
    for pid, (name, cpu_s, mem) in procs.items():
        pct = None
        if prev and dt > 1:
            old = prev["procs"].get(pid)
            if old and old[0] == name and cpu_s >= old[1]:
                pct = round(min(100.0, (cpu_s - old[1]) / dt / max(1, cpus) * 100), 1)
            else:
                pass
        else:
            pass
        out[pid] = (name, pct, mem)
    return out


def rule_matches(rule: dict, proc_name: str) -> bool:
    return fnmatch.fnmatchcase(norm_name(proc_name), rule["name"])


def exceeded(rule: dict, cpu: float | None, mem: int) -> bool:
    if rule["cpu"] and cpu is not None and cpu >= rule["cpu"]:
        return True
    elif rule["mem_mb"] and mem >= rule["mem_mb"]:
        return True
    else:
        return False


def kill_cmd(is_win: bool, pid: int) -> tuple[str, str]:
    pid = int(pid)
    if is_win:
        return (f"try {{ Stop-Process -Id {pid} -Force -ErrorAction Stop; '@@KILLED@@' }} "
                f"catch {{ '@@FAIL@@' + $_.Exception.Message }}"), "powershell"
    return (f"kill {pid} 2>/dev/null || {{ echo @@FAIL@@process not found or no permission; exit 0; }}; "
            f"for i in 1 2 3 4 5; do kill -0 {pid} 2>/dev/null || {{ echo @@KILLED@@; exit 0; }}; sleep 1; done; "
            f"kill -9 {pid} 2>/dev/null && echo @@KILLED@@ || echo @@FAIL@@could not end the process"), "auto"


# ------------------------------------------------------------------
# Check + act
# ------------------------------------------------------------------

async def _notify(trigger: str, client_id: str, host: str, msg: str, level: str, key: str) -> None:
    try:
        from app import notifier
        from router.admin_routes import build_notification
        n = build_notification(msg, head=f"Process watchdog - {host}", client=host, level=level)
        await notifier.fire_event(trigger, client_id=client_id, notification=n, dedupe_key=key)
    except Exception as e:
        print(f"[proc-watch] notification failed: {e}")


async def check_client(client_id: str, now: float | None = None) -> dict:
    """Samples the processes of one client, applies its rules and returns
    the matches {rule_id: [{pid, name, cpu, mem_mb, over_s}]}. Raises if
    the client cannot be asked."""
    from app.sockets import request_exec
    rules = get_rules(client_id)
    if not rules:
        _samples.pop(client_id, None)
        _matches.pop(client_id, None)
        return {}
    else:
        pass
    c = await db.call(db.get_client, client_id)
    host = (c or {}).get("hostname") or client_id
    is_win = str((c or {}).get("platform") or "").lower().startswith("win")
    if is_win:
        res = await request_exec(client_id, WIN_SAMPLE_PS, timeout_seconds=40, shell="powershell")
    else:
        res = await request_exec(client_id, LINUX_SAMPLE_CMD, timeout_seconds=30)
    cpus, procs = parse_sample((res or {}).get("stdout") or "")
    if not procs:
        raise RuntimeError("empty process list")
    else:
        pass
    ts = now if now is not None else time.time()
    load = compute_load(_samples.get(client_id), ts, cpus, procs)
    _samples[client_id] = {"ts": ts, "cpus": cpus, "procs": procs}

    over = _over.setdefault(client_id, {})
    alive = set()
    matches: dict = {}
    for rule in rules:
        hits = []
        for pid, (name, cpu, mem) in load.items():
            if not rule_matches(rule, name):
                continue
            key = (rule["id"], pid)
            entry = {"pid": pid, "name": name, "cpu": cpu, "mem_mb": mem, "over_s": 0}
            if exceeded(rule, cpu, mem):
                alive.add(key)
                st = over.setdefault(key, {"since": ts, "fired": False})
                entry["over_s"] = int(ts - st["since"])
                if not st["fired"] and ts - st["since"] >= rule["minutes"] * 60:
                    st["fired"] = True
                    await _act(client_id, host, is_win, rule, pid, name, cpu, mem, request_exec)
                else:
                    pass
            else:
                over.pop(key, None)       # back below the limits: may fire again later
            hits.append(entry)
        hits.sort(key=lambda h: (-(h["cpu"] or 0), -h["mem_mb"]))
        matches[rule["id"]] = hits[:10]
    for key in list(over):
        if key not in alive:
            over.pop(key, None)           # process gone or below limits
        else:
            pass
    _matches[client_id] = matches
    return matches


async def _act(client_id, host, is_win, rule, pid, name, cpu, mem, request_exec) -> None:
    why = []
    if rule["cpu"] and cpu is not None and cpu >= rule["cpu"]:
        why.append(f"CPU {cpu:.0f}% >= {rule['cpu']}%")
    else:
        pass
    if rule["mem_mb"] and mem >= rule["mem_mb"]:
        why.append(f"RAM {mem} MB >= {rule['mem_mb']} MB")
    else:
        pass
    reason = ", ".join(why) + f" for {rule['minutes']} min"
    entry = {"ts": int(time.time()), "rule": rule["id"], "name": name, "pid": pid,
             "cpu": cpu, "mem_mb": mem, "action": rule["action"], "ok": True, "error": ""}
    protected = norm_name(name) in PROTECTED
    if rule["action"] == "kill" and not protected:
        cmd, shell = kill_cmd(is_win, pid)
        try:
            res = await request_exec(client_id, cmd, timeout_seconds=30, shell=shell)
            out = (res or {}).get("stdout") or ""
            if "@@KILLED@@" in out:
                pass
            else:
                entry["ok"] = False
                entry["error"] = (out.split("@@FAIL@@", 1)[-1].strip() or "no answer")[:200]
        except Exception as e:
            entry["ok"] = False
            entry["error"] = str(e)[:200]
        if entry["ok"]:
            await _notify("process_killed", client_id, host,
                          f"Process '{name}' (PID {pid}) on {host} was ended: {reason}.",
                          "warning", f"{client_id}:{rule['id']}:{pid}")
        else:
            await _notify("process_alert", client_id, host,
                          f"Process '{name}' (PID {pid}) on {host} could not be ended ({entry['error']}): {reason}.",
                          "error", f"{client_id}:{rule['id']}:{pid}")
    else:
        if protected and rule["action"] == "kill":
            entry["action"] = "alert"
            entry["error"] = "protected process - only reported"
        else:
            pass
        await _notify("process_alert", client_id, host,
                      f"Process '{name}' (PID {pid}) on {host}: {reason}.",
                      "warning", f"{client_id}:{rule['id']}:{pid}")
    _add_log(client_id, entry)
    try:
        db.add_audit_entry("watchdog", "client.proc_watch", target=client_id,
                           details=f"{entry['action']} {name} (PID {pid}): {reason}"
                                   + ("" if entry["ok"] else f" - failed: {entry['error']}"))
    except Exception:
        pass


async def watch_loop() -> None:
    """Background loop (supervised in main.py)."""
    from app.sockets import state as _sock_state
    while _running:
        await asyncio.sleep(CHECK_INTERVAL_S)
        try:
            rules = get_all()
        except Exception as e:
            print(f"[proc-watch] could not read the rules: {e}")
            continue
        for cid in rules:
            if cid not in _sock_state.client_id_to_sid:
                _samples.pop(cid, None)   # offline: start a new baseline later
                continue
            else:
                pass
            try:
                await check_client(cid)
            except Exception as e:
                print(f"[proc-watch] check of {cid} failed: {e}")
