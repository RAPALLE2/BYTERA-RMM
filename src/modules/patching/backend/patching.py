"""
patching.py
-----------
Core logic of software patching. That keeps the router thin, and the
automation uses exactly the same functions as a manual click -
otherwise differences between "manual" and "automatic" are pre-programmed.

Rewritten because the previous version stayed silent on errors. Three
principles:

  1. A job ALWAYS has a state that can be fetched. Crashed,
     expired or never started is a state too - "nothing at all" is not.
  2. The agent reports its capabilities on login (patch_protocol).
     There is no more guessing whether a client can patch.
  3. Errors are passed on, not swallowed. Whoever finds nothing
     must be able to say why.

Rule resolution (deliberately exactly like the agent auto-update):
    clients.patch_policy = 'off'    -> never automatic
                         = 'on'     -> client rule, otherwise the global rule
                         = 'global' -> only when the global switch is on
A rule with scope='client' always beats the global rule.

Levels, in descending urgency:
    security > critical > important > moderate > low > feature > other
"""

import asyncio
import time
import uuid

from app import db

LEVELS = ["security", "critical", "important", "moderate", "low", "feature", "other"]

# 'other' is deliberately not called "misc" but names the reason:
# winget & co. simply deliver no classification. Whoever knows that sets
# their rules differently.
LEVEL_LABELS = {
    "security": "Security",
    "critical": "Critical",
    "important": "Important",
    "moderate": "Moderate",
    "low": "Low",
    "feature": "Funktionsupdate",
    "other": "Unclassified",
}

SOURCE_LABELS = {
    "windows-update": "Windows Update",
    "winget": "winget (applications)",
    "apt": "APT",
    "dnf": "DNF",
}

# Capability level this backend expects from the agent.
REQUIRED_PROTOCOL = 2


def _conn():
    return db._conn


def _now() -> int:
    return int(time.time() * 1000)


def _new_id() -> str:
    return str(uuid.uuid4())


# ==================================================================
# Jobs (scan / installation)
# ==================================================================
# Why background jobs at all: a Windows Update scan regularly takes
# several minutes. It does not hang on the open HTTP request -
# a reverse proxy in front aborts long before (Cloudflare after
# about 100 s with error 524, nginx after 60 s). So the job runs
# on its own, the UI polls the state.

# client_id -> job
_jobs: dict[str, dict] = {}

# Strong references to running tasks. asyncio only keeps a WEAK reference
# to the result of create_task - without this set the garbage
# collector may collect a running scan in the middle of operation.
_tasks: set = set()

# Upper limit per job kind. If it is exceeded, the job counts as
# lost. Without this limit 'running' would stay forever after a backend restart
# - and because job_running() evaluates it, the
# client could NEVER be scanned again afterwards.
_MAX_AGE_MS = {"scan": 20 * 60 * 1000, "apply": 3 * 60 * 60 * 1000,
               "fullupgrade": 7 * 60 * 60 * 1000}


def _empty_job(client_id: str) -> dict:
    return {"client_id": client_id, "kind": "", "known": False, "running": False,
            "phase": "", "detail": "", "done": 0, "total": 0,
            "error": None, "hint": "", "found": None, "sources": [],
            "started_at": None, "finished_at": None, "actor": ""}


def job(client_id: str) -> dict:
    """
    State of the last job of a client.

    'known' distinguishes "never started anything" from "just
    finished". Without this flag the UI read a {"running": false} right after the
    start and concluded that the job had already
    ended - the progress vanished at once, the result never arrived.
    """
    j = _jobs.get(client_id)
    if not j:
        return _empty_job(client_id)
    j = dict(j)
    if j.get("running"):
        limit = _MAX_AGE_MS.get(j.get("kind"), 20 * 60 * 1000)
        if _now() - int(j.get("started_at") or 0) > limit:
            j.update({"running": False, "phase": "lost", "finished_at": _now(),
                      "error": ("The job was not completed. "
                                "The backend may have been restarted "
                                "in the meantime.")})
            _jobs[client_id] = j
    return j


def job_running(client_id: str) -> bool:
    return bool(job(client_id).get("running"))


def job_start(client_id: str, kind: str, actor: str = "", total: int = 0) -> None:
    """Mark the job as running SYNCHRONOUSLY - still inside the HTTP request."""
    j = _empty_job(client_id)
    j.update({"kind": kind, "known": True, "running": True, "phase": "queued",
              "detail": "", "total": total, "started_at": _now(), "actor": actor})
    _jobs[client_id] = j


def job_update(client_id: str, **fields) -> None:
    j = _jobs.get(client_id)
    if not j:
        return
    j.update(fields)
    _jobs[client_id] = j
    _mirror(client_id)


# ------------------------------------------------------------------
# Mirror into the core job service (app/bgjobs.py): scan/installation
# appear live in the task view - for everyone allowed, also after
# reloading. The patch job state of its own (_jobs) stays the source.
# ------------------------------------------------------------------
_bg: dict = {}       # client_id -> BgJob

_PHASE_TEXT = {"queued": "waiting", "asking": "job sent to the agent", "scanning": "searching updates",
               "installing": "installing", "downloading": "downloading", "done": "done", "failed": "error"}


def _mirror(client_id: str) -> None:
    bj = _bg.get(client_id)
    j = _jobs.get(client_id)
    if not bj or not j:
        return
    total, done = int(j.get("total") or 0), int(j.get("done") or 0)
    ph = str(j.get("phase") or "")
    detail = " · ".join(x for x in (_PHASE_TEXT.get(ph, ph), str(j.get("detail") or ""),
                                    f"{done}/{total}" if total else "") if x)
    bj.update(phase=ph, pct=(done / total * 100) if total else None, detail=detail,
              done=done, total=total)


def start_bg(kind: str, client_id: str, user: dict | None, coro_factory, hostname: str = ""):
    """Start a patch job (scan/apply) as a backend job. coro_factory() returns
    the coroutine (run_scan/run_apply). Returns: BgJob."""
    from app import bgjobs

    async def runner(bj):
        _bg[client_id] = bj
        _mirror(client_id)
        try:
            await coro_factory()
        finally:
            if _bg.get(client_id) is bj:
                _bg.pop(client_id, None)
        j = job(client_id)
        if j.get("error"):
            raise RuntimeError(j["error"])
        return {k: j.get(k) for k in ("kind", "found", "done", "total", "detail", "sources", "hint")}

    label = {"scan": "Update scan", "apply": "Install updates", "fullupgrade": "OS full upgrade"}.get(kind, kind)
    title = f"{label}: {hostname or client_id}"
    bj, _ = bgjobs.start(f"patch.{kind}", client_id, title=title, user=user, runner=runner,
                         perm="patching", client_id=client_id, meta={"client": client_id})
    return bj


def job_finish(client_id: str, error: str | None = None, **fields) -> None:
    j = _jobs.get(client_id) or _empty_job(client_id)
    j.update({"known": True, "running": False, "finished_at": _now(),
              "error": error, "phase": "failed" if error else "done"})
    j.update(fields)
    _jobs[client_id] = j
    _mirror(client_id)


def track(task) -> None:
    """Keep the task alive until it finishes by itself."""
    _tasks.add(task)
    task.add_done_callback(_tasks.discard)


def on_progress(client_id: str, payload: dict) -> None:
    """Take over a progress report of the agent (called from sockets.py)."""
    j = _jobs.get(client_id)
    if not j or not j.get("running"):
        return
    j.update({"phase": str(payload.get("stage") or j.get("phase") or ""),
              "detail": str(payload.get("detail") or "")[:200],
              "done": int(payload.get("done") or 0),
              "total": int(payload.get("total") or j.get("total") or 0)})
    _jobs[client_id] = j
    _mirror(client_id)


# ==================================================================
# Capabilities of the agent
# ==================================================================

def capabilities(client_id: str) -> dict:
    """
    What the client said about itself on login.

    This replaces the earlier guessing. Before, a ping was sent before every scan;
    if it did not come back, the answer was simply "agent too old" - even
    when the agent was brand new and only the handler had raised an
    exception. Now what counts is what the agent reported by itself.
    """
    from app import sockets
    caps = dict(sockets.agent_capabilities(client_id) or {})
    caps.setdefault("protocol", 0)
    caps.setdefault("sources", [])
    caps["online"] = sockets.state.is_online(client_id)
    caps["supported"] = int(caps.get("protocol") or 0) >= REQUIRED_PROTOCOL
    return caps


def readiness(client_id: str) -> dict:
    """
    Can this client be patched now - and if not, why not?
    Exactly one clear sentence instead of a guess.
    """
    caps = capabilities(client_id)
    if not caps["online"]:
        return {"ready": False, "reason": "offline",
                "message": "The client is not connected.", "capabilities": caps}
    proto = int(caps.get("protocol") or 0)
    if proto == 0:
        return {"ready": False, "reason": "no_protocol", "message": (
            "The agent on this client reports no patch capability. It runs "
            "agent code that does not contain the patch module. Update the agent "
            "and let the client reconnect once."), "capabilities": caps}
    if proto < REQUIRED_PROTOCOL:
        return {"ready": True, "reason": "old_protocol", "message": (
            f"The agent reports patch protocol {proto}, this backend expects "
            f"{REQUIRED_PROTOCOL}. Scan and installation work, but without "
            "a progress display and without an error message per source."),
            "capabilities": caps}
    if not caps.get("sources"):
        return {"ready": False, "reason": "no_sources", "message": (
            "The agent knows no update source on this system (neither Windows "
            "Update nor winget/apt/dnf)."), "capabilities": caps}
    return {"ready": True, "reason": "ok", "message": "", "capabilities": caps}


# ==================================================================
# Inventory
# ==================================================================

def store_scan(client_id: str, patches: list[dict]) -> dict:
    """
    Take over the result of a scan. The inventory of the client is REPLACED,
    not extended - otherwise long installed updates would stay around forever.

    Manually excluded entries ('excluded') survive the scan, so that
    an exclusion does not show up again on the next scan.
    """
    c = _conn()
    now = _now()
    excluded = {
        (r["source"], r["uid"]) for r in c.execute(
            "SELECT source, uid FROM patches WHERE client_id = ? AND status = 'excluded'",
            (client_id,)).fetchall()
    }
    c.execute("DELETE FROM patches WHERE client_id = ? AND status != 'excluded'",
              (client_id,))

    for p in patches or []:
        uid = str(p.get("uid") or "").strip()
        source = str(p.get("source") or "").strip()
        if not uid or not source:
            continue
        if (source, uid) in excluded:
            continue
        level = p.get("level") if p.get("level") in LEVELS else "other"
        c.execute(
            "INSERT OR REPLACE INTO patches (id, client_id, uid, name, current_version,"
            " available_version, source, level, size, needs_reboot, status, error,"
            " found_at, updated_at)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', '', ?, ?)",
            (_new_id(), client_id, uid, str(p.get("name") or uid)[:300],
             str(p.get("current_version") or "")[:80],
             str(p.get("available_version") or "")[:80],
             source, level, int(p.get("size") or 0),
             1 if p.get("needs_reboot") else 0, now, now))

    c.commit()
    return refresh_summary(client_id, scanned=True)


def refresh_summary(client_id: str, scanned: bool = False) -> dict:
    """
    Write the summary onto the client. The numbers end up as columns
    in 'clients' because list_clients() does a SELECT * - so they are
    available in every dashboard widget without an extra query.
    """
    row = _conn().execute(
        "SELECT COUNT(*) AS total,"
        " SUM(CASE WHEN level = 'security' THEN 1 ELSE 0 END) AS sec,"
        " SUM(CASE WHEN level = 'critical' THEN 1 ELSE 0 END) AS crit,"
        " SUM(needs_reboot) AS reboot"
        " FROM patches WHERE client_id = ? AND status = 'pending'",
        (client_id,)).fetchone()
    total = row["total"] or 0
    sets = "patch_count = ?, patch_security = ?, patch_critical = ?, patch_reboot = ?"
    params = [total, row["sec"] or 0, row["crit"] or 0, 1 if (row["reboot"] or 0) else 0]
    if scanned:
        sets += ", patch_last_scan = ?"
        params.append(_now())
    params.append(client_id)
    _conn().execute(f"UPDATE clients SET {sets} WHERE id = ?", params)
    _conn().commit()
    return {"total": total, "security": row["sec"] or 0,
            "critical": row["crit"] or 0, "needs_reboot": bool(row["reboot"])}


def list_patches(client_id: str | None = None, level: str | None = None,
                 status: str = "pending") -> list[dict]:
    sql = ("SELECT p.*, c.hostname FROM patches p"
           " JOIN clients c ON c.id = p.client_id WHERE 1=1")
    params: list = []
    if client_id:
        sql += " AND p.client_id = ?"
        params.append(client_id)
    if level:
        sql += " AND p.level = ?"
        params.append(level)
    if status:
        sql += " AND p.status = ?"
        params.append(status)
    # Sort by urgency, not alphabetically - the user wants to
    # see security holes at the top, not "Adobe" before "Windows Update".
    order = " ".join(f"WHEN '{lvl}' THEN {i}" for i, lvl in enumerate(LEVELS))
    sql += f" ORDER BY CASE p.level {order} ELSE 99 END, c.hostname, p.name"
    return [dict(r) for r in _conn().execute(sql, params).fetchall()]


def overview() -> dict:
    """Fleet-wide numbers: by level, by source, affected clients."""
    c = _conn()
    by_level = {r["level"]: r["n"] for r in c.execute(
        "SELECT level, COUNT(*) AS n FROM patches WHERE status = 'pending'"
        " GROUP BY level").fetchall()}
    by_source = {r["source"]: r["n"] for r in c.execute(
        "SELECT source, COUNT(*) AS n FROM patches WHERE status = 'pending'"
        " GROUP BY source").fetchall()}
    per_client = [dict(r) for r in c.execute(
        "SELECT c.id, c.hostname, c.patch_count, c.patch_security, c.patch_critical,"
        " c.patch_last_scan, c.patch_policy"
        " FROM clients c WHERE c.active = 1 ORDER BY c.patch_security DESC,"
        " c.patch_count DESC, c.hostname").fetchall()]

    # Online state and patch capability are not in the database but
    # only in the socket connection list - so add them here at runtime.
    try:
        from app import sockets
        for entry in per_client:
            entry["online"] = sockets.state.is_online(entry["id"])
            caps = sockets.agent_capabilities(entry["id"]) or {}
            entry["patch_protocol"] = int(caps.get("protocol") or 0)
    except Exception:
        for entry in per_client:
            entry["online"] = False
            entry["patch_protocol"] = 0

    return {
        "by_level": {lvl: by_level.get(lvl, 0) for lvl in LEVELS},
        "by_source": by_source,
        "clients": per_client,
        "total": sum(by_level.values()),
        "affected_clients": sum(1 for x in per_client if (x.get("patch_count") or 0) > 0),
        "never_scanned": sum(1 for x in per_client if not x.get("patch_last_scan")),
        "unsupported_clients": sum(
            1 for x in per_client
            if x.get("online") and x.get("patch_protocol", 0) < REQUIRED_PROTOCOL),
    }


# ==================================================================
# Rules
# ==================================================================

DEFAULT_RULE = {
    "enabled": 0, "levels": "security,critical", "sources": "",
    "window_start": "02:00", "window_end": "05:00", "weekdays": "1,2,3,4,5,6,7",
    "auto_reboot": 0, "exclusions": "", "scan_interval_hours": 24,
}


def get_rule(client_id: str | None = None) -> dict:
    """Get a rule. Without client_id the global one."""
    if client_id:
        row = _conn().execute(
            "SELECT * FROM patch_rules WHERE scope = 'client' AND client_id = ?",
            (client_id,)).fetchone()
    else:
        row = _conn().execute(
            "SELECT * FROM patch_rules WHERE scope = 'global'").fetchone()
    if row:
        return dict(row)
    return {"id": None, "scope": "client" if client_id else "global",
            "client_id": client_id, **DEFAULT_RULE}


def save_rule(client_id: str | None, values: dict) -> dict:
    scope = "client" if client_id else "global"
    existing = get_rule(client_id)
    merged = {**DEFAULT_RULE,
              **{k: v for k, v in existing.items() if k in DEFAULT_RULE},
              **values}
    levels = ",".join(l for l in str(merged["levels"]).split(",") if l in LEVELS)
    now = _now()
    if existing.get("id"):
        _conn().execute(
            "UPDATE patch_rules SET enabled = ?, levels = ?, sources = ?,"
            " window_start = ?, window_end = ?, weekdays = ?, auto_reboot = ?,"
            " exclusions = ?, scan_interval_hours = ?, updated_at = ? WHERE id = ?",
            (int(bool(merged["enabled"])), levels, str(merged["sources"]),
             str(merged["window_start"]), str(merged["window_end"]),
             str(merged["weekdays"]), int(bool(merged["auto_reboot"])),
             str(merged["exclusions"]), int(merged["scan_interval_hours"] or 24),
             now, existing["id"]))
    else:
        _conn().execute(
            "INSERT INTO patch_rules (id, scope, client_id, enabled, levels, sources,"
            " window_start, window_end, weekdays, auto_reboot, exclusions,"
            " scan_interval_hours, created_at, updated_at)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (_new_id(), scope, client_id, int(bool(merged["enabled"])), levels,
             str(merged["sources"]), str(merged["window_start"]),
             str(merged["window_end"]), str(merged["weekdays"]),
             int(bool(merged["auto_reboot"])), str(merged["exclusions"]),
             int(merged["scan_interval_hours"] or 24), now, now))
    _conn().commit()
    return get_rule(client_id)


def delete_rule(client_id: str) -> None:
    _conn().execute("DELETE FROM patch_rules WHERE scope = 'client' AND client_id = ?",
                    (client_id,))
    _conn().commit()


def effective_rule(client_id: str) -> dict | None:
    """
    Which rule applies to this client - or None if it should not be patched
    automatically. Same logic as the agent auto-update.
    """
    client = db.get_client(client_id)
    if not client or not client.get("active"):
        return None
    policy = (client.get("patch_policy") or "global").lower()
    if policy == "off":
        return None

    own = _conn().execute(
        "SELECT * FROM patch_rules WHERE scope = 'client' AND client_id = ?",
        (client_id,)).fetchone()
    if own:
        rule = dict(own)
        return rule if rule["enabled"] else None

    if policy == "global" and db.get_setting("patch_auto_enabled", "0") != "1":
        return None
    glob = _conn().execute("SELECT * FROM patch_rules WHERE scope = 'global'").fetchone()
    if not glob:
        return None
    rule = dict(glob)
    if not rule["enabled"]:
        return None
    # policy='on' means: this client patches automatically even when the
    # global switch is off - as long as a global rule is defined.
    return rule


def in_window(rule: dict, now: time.struct_time | None = None) -> bool:
    """
    Is the maintenance window running right now? Windows across midnight (e.g. 22:00
    to 04:00) are handled correctly - that is the normal case for
    maintenance work and goes wrong with a naive comparison.
    """
    now = now or time.localtime()
    weekday = str(now.tm_wday + 1)          # 1 = Monday
    allowed = [d.strip() for d in (rule.get("weekdays") or "").split(",") if d.strip()]
    if allowed and weekday not in allowed:
        return False

    def mins(text, fallback: int) -> int:
        try:
            h, m = str(text).split(":")
            return int(h) * 60 + int(m)
        except (ValueError, AttributeError):
            return fallback

    start = mins(rule.get("window_start"), 120)
    end = mins(rule.get("window_end"), 300)
    cur = now.tm_hour * 60 + now.tm_min
    if start == end:
        return True                          # window = whole day
    if start < end:
        return start <= cur < end
    return cur >= start or cur < end         # across midnight


def selectable(client_id: str, rule: dict) -> list[dict]:
    """Which open patches does this rule cover?"""
    levels = {l.strip() for l in (rule.get("levels") or "").split(",") if l.strip()}
    sources = {s.strip() for s in (rule.get("sources") or "").split(",") if s.strip()}
    excl = {e.strip().lower() for e in (rule.get("exclusions") or "").split(",") if e.strip()}
    out = []
    for p in list_patches(client_id=client_id, status="pending"):
        if levels and p["level"] not in levels:
            continue
        if sources and p["source"] not in sources:
            continue
        if p["uid"].lower() in excl or p["name"].lower() in excl:
            continue
        out.append(p)
    return out


# ==================================================================
# History
# ==================================================================

def start_run(client_id: str, trigger: str, actor: str, requested: int) -> str:
    rid = _new_id()
    _conn().execute(
        "INSERT INTO patch_runs (id, client_id, trigger, actor, requested,"
        " installed, failed, needs_reboot, detail, started_at, finished_at)"
        " VALUES (?, ?, ?, ?, ?, 0, 0, 0, '', ?, NULL)",
        (rid, client_id, trigger, actor, requested, _now()))
    _conn().commit()
    return rid


def finish_run(run_id: str, installed: int, failed: int, reboot: bool,
               detail: str) -> None:
    _conn().execute(
        "UPDATE patch_runs SET installed = ?, failed = ?, needs_reboot = ?,"
        " detail = ?, finished_at = ? WHERE id = ?",
        (installed, failed, 1 if reboot else 0, detail[:2000], _now(), run_id))
    _conn().commit()


def list_runs(client_id: str | None = None, limit: int = 50) -> list[dict]:
    sql = ("SELECT r.*, c.hostname FROM patch_runs r"
           " LEFT JOIN clients c ON c.id = r.client_id")
    params: list = []
    if client_id:
        sql += " WHERE r.client_id = ?"
        params.append(client_id)
    sql += " ORDER BY r.started_at DESC LIMIT ?"
    params.append(limit)
    return [dict(r) for r in _conn().execute(sql, params).fetchall()]


def _result_detail(installed: list, failed: list) -> str:
    return "; ".join(
        [f"OK: {n}" for n in installed[:25]]
        + [f"ERROR:{f.get('name')} - {str(f.get('error', ''))[:120]}"
           for f in failed[:25]])


def apply_result(client_id: str, items: list[dict], result: dict) -> None:
    """Write the result of an installation back into the inventory."""
    installed = {str(n).lower() for n in (result.get("installed") or [])}
    failed = {str(f.get("name", "")).lower(): f.get("error", "")
              for f in (result.get("failed") or [])}
    now = _now()
    for it in items:
        name = str(it.get("name") or "").lower()
        uid = it.get("uid")
        if name in failed:
            _conn().execute(
                "UPDATE patches SET status = 'failed', error = ?, updated_at = ?"
                " WHERE client_id = ? AND source = ? AND uid = ?",
                (str(failed[name])[:500], now, client_id, it.get("source"), uid))
        elif name in installed:
            _conn().execute(
                "UPDATE patches SET status = 'installed', error = '', updated_at = ?"
                " WHERE client_id = ? AND source = ? AND uid = ?",
                (now, client_id, it.get("source"), uid))
    _conn().commit()
    refresh_summary(client_id)


# ==================================================================
# Execution: scan
# ==================================================================

async def run_scan(client_id: str, actor: str = "") -> None:
    """
    Searches for updates. Runs as a task of its own; the
    triggering HTTP request has been answered long ago.
    """
    from app import sockets

    if not job_running(client_id):
        job_start(client_id, "scan", actor)
    job_update(client_id, phase="asking", detail="Job sent to the agent")

    ready = readiness(client_id)
    if ready["reason"] in ("offline", "no_protocol", "no_sources"):
        # Do not even send it: the agent cannot run the job,
        # and running into a timeout for ten minutes
        # answers not a single question.
        job_finish(client_id, error=ready["message"])
        return
    if ready["message"]:
        job_update(client_id, hint=ready["message"])

    # An agent with protocol 2 answers 'patch-scan' in any case -
    # if need be with an error message. If it still stays silent, something
    # is blocked on the client; a generous but finite timeout.
    try:
        result = await sockets.request_patch_scan(client_id, timeout_seconds=900.0)
    except asyncio.TimeoutError:
        job_finish(client_id, error=(
            "The agent did not answer the scan job for 15 minutes. "
            "Look for lines with '[patch]' in the agent console on the client - "
            "if there is nothing, the job was never processed."))
        return
    except Exception as e:
        job_finish(client_id, error=f"{e.__class__.__name__}: {e}")
        return

    if result.get("error"):
        job_finish(client_id, error=str(result["error"]),
                   sources=result.get("sources") or [])
        return

    sources = result.get("sources") or []
    summary = store_scan(client_id, result.get("patches") or [])
    broken = [s for s in sources if not s.get("ok")]
    job_finish(client_id, error=None, found=summary.get("total", 0),
               sources=sources,
               hint="; ".join(f"{s['source']}: {s.get('error', '')}" for s in broken))

    db.add_audit_entry(actor or None, "patch.scan", target=client_id,
                       details=f"{summary.get('total', 0)} update(s) found")


# ==================================================================
# Execution: installation
# ==================================================================

async def run_apply(client_id: str, items: list[dict], actor: str,
                    trigger: str = "manual", hostname: str = "") -> None:
    """Installs the named updates in the background."""
    from app import sockets

    if not job_running(client_id):
        job_start(client_id, "apply", actor, total=len(items))
    job_update(client_id, phase="asking", total=len(items))

    ready = readiness(client_id)
    if not ready["ready"]:
        job_finish(client_id, error=ready["message"])
        return

    run_id = start_run(client_id, trigger, actor, len(items))
    try:
        result = await sockets.request_patch_apply(client_id, items)
    except asyncio.TimeoutError:
        finish_run(run_id, 0, len(items), False, "Timeout")
        job_finish(client_id, error="The client did not answer in time.")
        return
    except Exception as e:
        msg = f"{e.__class__.__name__}: {e}"
        finish_run(run_id, 0, len(items), False, msg)
        job_finish(client_id, error=msg)
        return

    if result.get("error"):
        finish_run(run_id, 0, len(items), False, str(result["error"]))
        job_finish(client_id, error=str(result["error"]))
        return

    installed = result.get("installed") or []
    failed = result.get("failed") or []
    finish_run(run_id, len(installed), len(failed),
               bool(result.get("needs_reboot")), _result_detail(installed, failed))
    apply_result(client_id, items, result)

    note = f"{len(installed)} installed, {len(failed)} failed"
    if result.get("needs_reboot"):
        note += " - reboot required"
    job_finish(client_id, error=None, detail=note,
               found=len(installed), done=len(items), total=len(items),
               sources=[{"source": f.get("name"), "ok": False,
                         "error": str(f.get("error", ""))} for f in failed])
    db.add_audit_entry(actor, "patch.apply", target=hostname or client_id, details=note)


# ==================================================================
# Automation
# ==================================================================

def _set_reboot_flag(client_id: str) -> None:
    """Mark the client as 'reboot required' (shown in the patch overview)."""
    _conn().execute("UPDATE clients SET patch_reboot = 1 WHERE id = ?", (client_id,))
    _conn().commit()


async def run_full_upgrade(client_id: str, actor: str, os_: str, reboot: bool = False,
                           winget: bool = False, drivers: bool = False, hostname: str = "") -> None:
    """OS full upgrade (all Windows Updates / apt full-upgrade & co.) in the
    background. Runs detached on the client, see osupgrade.py."""
    from rmm_mod_patching import osupgrade

    if not job_running(client_id):
        job_start(client_id, "fullupgrade", actor)
    else:
        pass
    lines: list = []

    def log(line: str) -> None:
        lines.append(str(line)[:500])
        del lines[:-400]
        job_update(client_id, log=list(lines))

    def progress(st: dict) -> None:
        job_update(client_id, phase="installing", detail=str(st.get("step") or "")[:200])

    job_update(client_id, phase="asking", detail="Upgrade script sent to the client", log=[])
    run_id = start_run(client_id, "full", actor, 0)
    try:
        res = await osupgrade.run_on_client(client_id, os_, osupgrade.render(os_, reboot, winget, drivers),
                                            log, progress=progress)
    except Exception as e:
        res = {"ok": False, "error": f"{e.__class__.__name__}: {e}"}
    installed, errors = int(res.get("installed") or 0), int(res.get("errors") or 0)
    need_reboot = bool(res.get("reboot"))
    note = f"OS full upgrade: {installed} installed, {errors} error(s)"
    if need_reboot:
        note += " - reboot required" + (" (restarting)" if reboot else "")
    else:
        pass
    finish_run(run_id, installed, errors, need_reboot, note if res.get("ok") else f"{note}: {res.get('error')}")
    if need_reboot:
        try:
            _set_reboot_flag(client_id)
        except Exception:
            pass
    else:
        pass
    job_finish(client_id, error=None if res.get("ok") else str(res.get("error") or "failed"),
               detail=note, found=installed, log=list(lines))
    db.add_audit_entry(actor, "patch.fullupgrade", target=hostname or client_id, details=note)
    # No automatic rescan here: it would replace this job state and with it
    # the result and log of the upgrade. The UI asks for a new search instead.


async def run_auto_cycle() -> dict:
    """
    One run of the automation.

    At most ONE thing is done per client (scan OR install),
    so a slow machine does not block the rest of the fleet - the
    next run handles the rest. Errors of a client are
    logged but never abort the run: a device that goes offline in the middle
    of a scan must not stop the others.
    """
    from app import sockets

    scanned = patched = errors = skipped = 0

    for client in db.list_clients():
        cid = client["id"]
        if not sockets.state.is_online(cid):
            continue
        if job_running(cid):
            continue                          # this client is busy
        rule = effective_rule(cid)
        if not rule:
            continue
        if not readiness(cid)["ready"]:
            skipped += 1                      # agent cannot patch (yet)
            continue

        try:
            interval_ms = max(1, int(rule.get("scan_interval_hours") or 24)) * 3600_000
            last_scan = int(client.get("patch_last_scan") or 0)
            if _now() - last_scan > interval_ms:
                job_start(cid, "scan", "System")
                bj = start_bg("scan", cid, None, lambda cid=cid: run_scan(cid, "System"),
                              client.get("hostname") or "")
                await bj.done.wait()
                scanned += 1
                continue                     # install on the next run

            # Maintenance mode (core): updates are allowed at any time then.
            if not in_window(rule) and not db.in_maintenance(cid):
                continue
            items = selectable(cid, rule)
            if not items:
                continue

            payload = [{"uid": p["uid"], "source": p["source"], "name": p["name"]}
                       for p in items]
            job_start(cid, "apply", "System", total=len(payload))
            bj = start_bg("apply", cid, None,
                          lambda cid=cid, payload=payload, client=client: run_apply(
                              cid, payload, "System", trigger="auto", hostname=client.get("hostname") or ""),
                          client.get("hostname") or "")
            await bj.done.wait()
            patched += 1

            # Reboot only when it was explicitly allowed. An
            # unannounced reboot in the middle of working hours does more
            # damage than an update that waits one night longer.
            state = job(cid)
            if rule.get("auto_reboot") and any(w in str(state.get("detail") or "").lower() for w in ("reboot", "neustart")):
                try:
                    await sockets.request_exec(cid, _reboot_command(client),
                                               timeout_seconds=30)
                    db.add_audit_entry("system", "patch.auto_reboot",
                                       target=client.get("hostname"),
                                       details="Reboot after update requested")
                except Exception as e:
                    print(f"[patch] Reboot of {cid} failed: {e}")
        except Exception as e:
            errors += 1
            print(f"[patch] Client {client.get('hostname') or cid}: {e}")

    return {"scanned": scanned, "patched": patched,
            "errors": errors, "skipped": skipped}


def _reboot_command(client: dict) -> str:
    """Reboot with a lead time so work can still be saved on the device."""
    osr = (client.get("os_release") or "").lower()
    if "windows" in osr:
        return ('shutdown /r /t 120 /c '
                '"Reboot to finish automatic updates"')
    return "shutdown -r +2 'Reboot to finish automatic updates'"


async def engine():
    """
    Background loop of the automation. Every 10 minutes - fine enough to hit a
    maintenance window of two hours reliably, coarse enough not to flood the
    agents with scans.
    """
    await asyncio.sleep(180)          # wait for the start rush
    while True:
        try:
            res = await run_auto_cycle()
            if any(res.values()):
                print(f"[patch] automation: {res}")
        except Exception as e:
            print(f"[patch] automation failed: {e}")
        await asyncio.sleep(600)


async def queue_run(client_id: str, payload: dict) -> dict:
    """Offline queue (core, kind "mod:patching:patching"): a scan or an
    installation that was requested while the client was offline runs as soon
    as it is back. The readiness check is repeated here - the agent may still
    be announcing its patch protocol right after reconnecting."""
    op = (payload or {}).get("op") or "scan"
    actor = (payload or {}).get("actor") or "queue"
    for _ in range(12):                       # up to ~60 s for the protocol announcement
        ready = readiness(client_id)
        if ready.get("reason") not in ("no_protocol",):
            break
        await asyncio.sleep(5)
    if op == "scan":
        if ready.get("reason") in ("offline", "no_protocol", "no_sources"):
            return {"ok": False, "output": ready.get("message") or "not ready"}
        if job_running(client_id):
            return {"ok": False, "output": "another patch job is already running"}
        job_start(client_id, "scan", actor)
        await run_scan(client_id, actor)
        return {"ok": True, "output": "update search finished"}
    if not ready.get("ready"):
        return {"ok": False, "output": ready.get("message") or "not ready"}
    if job_running(client_id):
        return {"ok": False, "output": "another patch job is already running"}
    items = (payload or {}).get("items") or [
        {"uid": p["uid"], "source": p["source"], "name": p["name"]}
        for p in list_patches(client_id=client_id, status="pending")]
    if not items:
        return {"ok": True, "output": "no pending updates"}
    job_start(client_id, "apply", actor, total=len(items))
    c = db.get_client(client_id) or {}
    await run_apply(client_id, items, actor, trigger="queue", hostname=c.get("hostname") or "")
    return {"ok": True, "output": f"{len(items)} update(s) processed"}
