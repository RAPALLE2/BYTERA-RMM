"""
errorbundle.py - ONE bundle for ONE error ID (Settings -> Errors)
==================================================================

Starting point is the error ID the user saw ("E-…" from the dashboard, or a
backend code "RMM-…-n"). The backend finds out WHEN and WHERE it happened
(audit log, logs) and builds the normal log bundle (app/logbundle.py) for the
time around it, plus everything that belongs to that error:

  error/<id>.txt            what is known about the error: time, user, app,
                            window, client, message, where it was found
  error/audit-window.txt    ALL audit entries 30 min before .. 10 min after
  error/jobs-window.json    backend jobs (bgjobs) of that period, failed first
  error/client.json         the client row of the involved device (secrets cut)
  error/node.json + .log    node state and node log of that device
  error/agent/<file>        the logs this device's agent shipped (whole tail)
  error/frontend-browser.log the browser's own log of the person who downloads
                            (console errors, failed requests, error IDs)

Never throws; secrets are scrubbed like in the log bundle.
"""

from __future__ import annotations

import json
import re
import time

from app import logbundle

BEFORE_S = 30 * 60
AFTER_S = 10 * 60
_ID_RE = re.compile(r"^(E-[A-Z0-9]+-[A-Z0-9]+|RMM-[A-Z0-9]+-\d+)$")
_SECRET_COLS = re.compile(r"(?i)token|secret|password|key|hash|salt")


def valid_id(error_id: str) -> bool:
    return bool(_ID_RE.match((error_id or "").strip().upper()))


def _iso(ts: float) -> str:
    return time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(ts))


def locate(error_id: str) -> dict:
    """{found, ts, user, action, details, where, client_id, app, win}."""
    from app import db
    eid = error_id.strip().upper()
    out = {"id": eid, "found": False, "ts": None, "where": ""}
    try:
        row = db._conn.execute(
            "SELECT ts, username, action, target, details FROM audit_log WHERE details LIKE ? "
            "ORDER BY ts DESC LIMIT 1", (f"%{eid}%",)).fetchone()
    except Exception:
        row = None
    if row:
        r = dict(row)
        out.update(found=True, ts=r["ts"] / 1000, user=r.get("username") or "", action=r.get("action"),
                   details=r.get("details") or "", where="audit log")
        m = re.search(r"client=([A-Za-z0-9\-]+)", out["details"])
        if m:
            out["client_id"] = m.group(1)
        for k in ("app", "win"):
            m = re.search(rf"\b{k}=([^\s\]]+)", out["details"])
            if m:
                out[k] = m.group(1)
        return out
    # backend codes: search the console history / ring buffer
    try:
        from app import diagnostics
        from app.loghub import hub
        for text in (hub.history(), "\n".join(diagnostics.tail(diagnostics.RING_SIZE))):
            for line in reversed(text.splitlines()):
                if eid in line:
                    out.update(found=True, where="backend log", details=line[:2000])
                    m = re.match(r"^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})", line)
                    if m:
                        out["ts"] = time.mktime(time.strptime(m.group(1), "%Y-%m-%d %H:%M:%S"))
                    return out
    except Exception:
        pass
    # frontend IDs carry their time: E-<ms base36>-<n>
    m = re.match(r"^E-([A-Z0-9]+)-", eid)
    if m:
        try:
            ts = int(m.group(1), 36) / 1000
            if 1.5e9 < ts < time.time() + 86400:
                out["ts"] = ts
                out["where"] = "time from the ID only (not reported to the backend)"
        except ValueError:
            pass
    return out


def _scrub_row(row: dict | None) -> dict | None:
    if not row:
        return row
    return {k: ("[redacted]" if _SECRET_COLS.search(k) and v else v) for k, v in dict(row).items()}


def build(error_id: str, frontend_log: list | None = None, browser: dict | None = None,
          username: str = "", context: dict | None = None) -> bytes:
    info = locate(error_id)
    ctx = context or {}
    for k in ("client_id", "app", "win"):
        if ctx.get(k) and not info.get(k):
            info[k] = str(ctx[k])[:120]
    now = time.time()
    t0 = info.get("ts") or now
    start, end = t0 - BEFORE_S, t0 + AFTER_S
    hours = max(1, int((now - start) // 3600) + 1)

    def extra(b):
        from app import db
        eid = info["id"]
        lines = [f"Error ID:   {eid}",
                 f"Found:      {'yes – ' + info['where'] if info.get('found') else 'no' + (' (' + info['where'] + ')' if info.get('where') else '')}",
                 f"Time:       {_iso(t0) if info.get('ts') else 'unknown – bundle covers the last hour'}",
                 f"Window:     {_iso(start)} .. {_iso(end)}",
                 f"User:       {info.get('user') or '-'}",
                 f"App/window: {info.get('app') or '-'} / {info.get('win') or '-'}",
                 f"Client:     {info.get('client_id') or '-'}",
                 "", "Message / entry:", info.get("details") or "-"]
        b.add(f"error/{eid}.txt", "\n".join(lines) + "\n")
        # all audit entries around the error
        rows = db._conn.execute(
            "SELECT ts, username, action, target, details FROM audit_log WHERE ts BETWEEN ? AND ? "
            "ORDER BY ts ASC LIMIT 5000", (int(start * 1000), int(end * 1000))).fetchall()
        b.add("error/audit-window.txt", "\n".join(
            f"{_iso(r['ts'] / 1000)}  {(r['username'] or '-'):<14} {r['action']:<28} {r['target'] or '-'}  "
            f"{(r['details'] or '').replace(chr(10), ' ')}" for r in rows) or "(no entries)\n")
        # backend jobs of that period
        try:
            jobs = [dict(r) for r in db._conn.execute(
                "SELECT id, kind, key, title, by_user, status, phase, detail, error, started, finished, logs "
                "FROM bgjobs WHERE started BETWEEN ? AND ? ORDER BY (status = 'error') DESC, started ASC LIMIT 300",
                (int(start * 1000), int(end * 1000))).fetchall()]
            b.add("error/jobs-window.json", jobs)
        except Exception as e:
            b.problem("error/jobs", e)
        cid = info.get("client_id")
        if cid:
            b.add("error/client.json", _scrub_row(db.get_client(cid)) or {"error": "client not found"})
            try:
                from app import node_manager
                b.add("error/node.json", _scrub_row(db.node_get(cid)) or {"node": None})
                b.add("error/node.log", "\n".join(node_manager.logs(cid)) or "(empty)\n")
            except Exception as e:
                b.problem("error/node", e)
            try:
                from app.agentlogs import AGENT_LOGS_DIR
                for d in AGENT_LOGS_DIR.iterdir():
                    if d.is_dir() and d.name.endswith(cid):
                        for f in sorted(d.glob("*.log*")):
                            b.add(f"error/agent/{f.name}", logbundle._tail_text(f, logbundle.MAX_AGENT_FILE_BYTES))
            except Exception as e:
                b.problem("error/agent logs", e)
        fl = frontend_log or []
        b.add("error/frontend-browser.log", "\n".join(
            f"{str(x.get('ts', ''))[:23]}  {str(x.get('level', '')):<9} {str(x.get('msg', ''))[:2000]}"
            for x in fl[-400:] if isinstance(x, dict)) or "(the browser sent no log)\n")

    head = (f"ERROR BUNDLE for {info['id']}\n"
            f"Start with error/{info['id']}.txt, then error/audit-window.txt and the logs.\n\n")
    return logbundle.build(hours, logbundle.clean_browser(browser), username, extra=extra, readme_extra=head)
