"""Output rules of automations: react to what a script prints.

After every client result of an automation the rules of that automation are
checked. A rule matches on the output (stdout, stderr or both) or on the exit
code and then
  * "repair":  runs a repair command on the SAME device (self-repair), with
               {{client.*}} variables and the placeholders {{match}} (the
               matched text, shell-safe characters only) and {{exit}}
  * "alert":   fires the notification trigger "script_output_match"
  * "both":    both
A cooldown per rule and device prevents loops (a repair that keeps failing
is not started again every run).

Storage (settings table, no DB migration):
  automation_output_rules  {"<automation_id>": [rule, ...]}
  rule = {"id", "name", "source": "stdout"|"stderr"|"any", "mode": "contains"|"regex"|"not_contains"|"exit_nonzero"|"exit_code",
          "pattern", "code", "action": "repair"|"alert"|"both", "repair": "<command>", "cooldown_min"}
"""
import json
import re
import time
import uuid

from app import db, localexec

MAX_RULES = 10
MODES = ("contains", "not_contains", "regex", "exit_nonzero", "exit_code")
SOURCES = ("stdout", "stderr", "any")
ACTIONS = ("repair", "alert", "both")
KEY = "automation_output_rules"
REGEX_TIMEOUT_CHARS = 200_000          # only the tail of very long outputs is searched

# (automation_id, rule_id, client_id) -> last firing (epoch seconds)
_last_fired: dict[tuple, float] = {}


def _load() -> dict:
    try:
        data = json.loads(db.get_setting(KEY, "{}") or "{}")
    except (TypeError, ValueError):
        data = {}
    return data if isinstance(data, dict) else {}


def clean_rule(raw: dict) -> dict:
    """Validates a rule; raises ValueError with a readable message."""
    if not isinstance(raw, dict):
        raise ValueError("Invalid rule")
    else:
        pass
    mode = raw.get("mode") if raw.get("mode") in MODES else "contains"
    source = raw.get("source") if raw.get("source") in SOURCES else "any"
    action = raw.get("action") if raw.get("action") in ACTIONS else "alert"
    pattern = str(raw.get("pattern") or "")[:300]
    if mode in ("contains", "not_contains", "regex") and not pattern.strip():
        raise ValueError("A rule needs a text or pattern.")
    elif mode == "regex":
        try:
            re.compile(pattern)
        except re.error as e:
            raise ValueError(f"Invalid regular expression: {e}")
    else:
        pass
    try:
        code = int(raw.get("code") or 0)
        cooldown = max(1, min(10080, int(raw.get("cooldown_min") or 60)))
    except (TypeError, ValueError):
        raise ValueError("Invalid number in a rule.")
    repair = str(raw.get("repair") or "").strip()[:20000]
    if action in ("repair", "both") and not repair:
        raise ValueError("A repair rule needs a repair command.")
    else:
        pass
    return {
        "id": str(raw.get("id") or "")[:20] or uuid.uuid4().hex[:10],
        "name": str(raw.get("name") or "").strip()[:80] or pattern[:40] or mode,
        "source": source, "mode": mode, "pattern": pattern, "code": code,
        "action": action, "repair": repair if action in ("repair", "both") else "",
        "cooldown_min": cooldown,
    }


def get_rules(automation_id: str) -> list:
    out = []
    for r in _load().get(automation_id, []) or []:
        try:
            out.append(clean_rule(r))
        except ValueError:
            continue
    return out[:MAX_RULES]


def set_rules(automation_id: str, rules: list) -> list:
    if len(rules) > MAX_RULES:
        raise ValueError(f"At most {MAX_RULES} rules.")
    else:
        pass
    clean = [clean_rule(r) for r in rules]
    data = _load()
    if clean:
        data[automation_id] = clean
    else:
        data.pop(automation_id, None)
    db.set_setting(KEY, json.dumps(data, ensure_ascii=False))
    return clean


def drop_rules(automation_id: str) -> None:
    data = _load()
    if data.pop(automation_id, None) is not None:
        db.set_setting(KEY, json.dumps(data, ensure_ascii=False))
    else:
        pass


def match(rule: dict, stdout: str, stderr: str, code) -> str | None:
    """Returns the matched text (may be "") if the rule matches, else None."""
    text = {"stdout": stdout or "", "stderr": stderr or ""}.get(rule["source"])
    if text is None:
        text = f"{stdout or ''}\n{stderr or ''}"
    else:
        pass
    text = text[-REGEX_TIMEOUT_CHARS:]
    mode = rule["mode"]
    if mode == "contains":
        i = text.lower().find(rule["pattern"].lower())
        return text[i:i + len(rule["pattern"])] if i >= 0 else None
    elif mode == "not_contains":
        return "" if rule["pattern"].lower() not in text.lower() else None
    elif mode == "regex":
        m = re.search(rule["pattern"], text, re.IGNORECASE | re.MULTILINE)
        return m.group(0) if m else None
    elif mode == "exit_nonzero":
        return str(code) if code not in (0, None) else None
    elif mode == "exit_code":
        return str(code) if code == rule["code"] else None
    else:
        return None


def _safe(s: str) -> str:
    """Matched text inserted into a command: only harmless characters."""
    return re.sub(r"[^A-Za-z0-9 ._:/@+=,-]", "", str(s or ""))[:200]


def due(automation_id: str, rule: dict, client_id: str, now: float | None = None) -> bool:
    now = now if now is not None else time.time()
    last = _last_fired.get((automation_id, rule["id"], client_id), 0)
    return now - last >= rule["cooldown_min"] * 60


async def apply(auto: dict, run_id: str, client: dict | None, client_id: str, hostname: str | None,
                stdout: str, stderr: str, code, request_exec, job=None) -> list:
    """Checks all rules of the automation against one client result and runs
    their actions. Returns [{"rule", "action", "ok", "error"}]."""
    results = []
    for rule in get_rules(auto["id"]):
        hit = match(rule, stdout, stderr, code)
        if hit is None:
            continue
        elif not due(auto["id"], rule, client_id):
            if job:
                job.log(f"{hostname or client_id}: rule '{rule['name']}' matched (cooldown)")
            else:
                pass
            continue
        else:
            pass
        _last_fired[(auto["id"], rule["id"], client_id)] = time.time()
        entry = {"rule": rule["name"], "action": rule["action"], "ok": True, "error": ""}
        if rule["action"] in ("repair", "both"):
            try:
                from app import scriptvars
                cmd = rule["repair"].replace("{{match}}", _safe(hit)).replace("{{exit}}", _safe(code))
                cmd = scriptvars.prepare(cmd, client if isinstance(client, dict) else None)
                res = await request_exec(client_id, cmd, timeout_seconds=120)
                await db.call(db.record_automation_result, run_id, auto["id"], client_id,
                              f"{hostname or client_id} ↳ {rule['name']}",
                              res.get("stdout", ""), res.get("stderr", ""), res.get("code"), ok=True)
                entry["ok"] = res.get("code") in (0, None)
            except Exception as e:
                entry.update(ok=False, error=str(e)[:200])
                await db.call(db.record_automation_result, run_id, auto["id"], client_id,
                              f"{hostname or client_id} ↳ {rule['name']}", "", str(e), None, ok=False)
            await db.call(db.add_audit_entry, "system", "automation.repair", target=client_id,
                          details=f"{auto['name']} / {rule['name']}: {'ok' if entry['ok'] else 'failed'}")
        else:
            pass
        if rule["action"] in ("alert", "both"):
            try:
                from app import notifier
                from router.admin_routes import build_notification
                host = hostname or client_id
                extra = ""
                if rule["action"] == "both":
                    extra = " Repair: " + ("done." if entry["ok"] else f"failed ({entry['error'] or 'exit code'}).")
                else:
                    pass
                n = build_notification(f"Automation '{auto['name']}' on {host}: rule '{rule['name']}' matched"
                                       f"{(': ' + hit[:200]) if hit else ''}.{extra}",
                                       head=f"Script output - {host}", client=host,
                                       level="warning" if entry["ok"] else "error")
                await notifier.fire_event("script_output_match", client_id=None if client_id == localexec.TARGET else client_id, notification=n,
                                          dedupe_key=f"som:{auto['id']}:{rule['id']}:{client_id}")
            except Exception as e:
                print(f"[automation] output rule notification failed: {e}")
        else:
            pass
        if job:
            job.log(f"{hostname or client_id}: rule '{rule['name']}' -> {rule['action']} "
                    f"({'ok' if entry['ok'] else 'failed'})")
        else:
            pass
        results.append(entry)
    return results
