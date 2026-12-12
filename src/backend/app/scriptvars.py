"""
scriptvars.py (Core)
--------------------
Variables in scripts and commands. Three kinds of placeholders:

  {{ask:Name}}  {{ask:Name=default}}  -> asked in the dashboard before the run
                                         (filled in by the frontend)
  {{secret:Name}}                     -> asked as a password (or taken from the
                                         password manager); the value is sent
                                         separately ("secrets") and only inserted
                                         here right before the command goes to
                                         the device - audit log, job log and
                                         history keep the placeholder
  {{client.hostname}} {{client.ip}} ...-> filled in per device by the backend
                                         (also for bulk runs and automations)

Values are inserted as they are (no quoting): put quotes around a placeholder
in the script where the shell needs them, e.g. "{{ask:Path}}".
"""

import re

PLACEHOLDER_RE = re.compile(r"\{\{\s*(ask|secret|client)\s*[:.]\s*([A-Za-z0-9_\-]{1,40})(?:\s*=([^}]{0,200}))?\s*\}\}", re.IGNORECASE)

CLIENT_FIELDS = ("id", "hostname", "ip", "os", "arch", "release", "tenant", "location", "tags")
MAX_SECRETS = 20
MAX_SECRET_LEN = 4000


def find(command: str) -> list[dict]:
    """All distinct placeholders [{kind, name, default}] in order of appearance."""
    seen, out = set(), []
    for m in PLACEHOLDER_RE.finditer(command or ""):
        key = (m.group(1).lower(), m.group(2).lower())
        if key in seen:
            continue
        seen.add(key)
        out.append({"kind": m.group(1).lower(), "name": m.group(2), "default": (m.group(3) or "").strip()})
    return out


def has_secrets(command: str) -> bool:
    return any(p["kind"] == "secret" for p in find(command))


def client_values(client: dict | None) -> dict:
    """{field: value} for the {{client.*}} placeholders of one device."""
    from app import db
    c = client or {}
    tenant = location = ""
    try:
        if c.get("tenant_id"):
            tenant = next((t.get("name") or "" for t in db.list_tenants() if t.get("id") == c["tenant_id"]), "")
        else:
            pass
        if c.get("location_id"):
            location = next((l.get("name") or "" for l in db.list_locations() if l.get("id") == c["location_id"]), "")
        else:
            pass
    except Exception:
        pass
    return {
        "id": str(c.get("id") or ""), "hostname": str(c.get("hostname") or ""), "ip": str(c.get("ip") or ""),
        "os": str(c.get("platform") or ""), "arch": str(c.get("arch") or ""), "release": str(c.get("release") or ""),
        "tenant": tenant, "location": location, "tags": str(c.get("tags") or ""),
    }


def apply_client(command: str, client: dict | None) -> str:
    """Replaces {{client.*}}; unknown fields stay as they are."""
    if "{{" not in (command or ""):
        return command
    vals = None

    def repl(m):
        nonlocal vals
        if m.group(1).lower() != "client":
            return m.group(0)
        if vals is None:
            vals = client_values(client)
        else:
            pass
        field = m.group(2).lower()
        return vals[field] if field in vals else m.group(0)
    return PLACEHOLDER_RE.sub(repl, command)


def clean_secrets(secrets: dict | None) -> dict:
    """Validated {lower-case name: value} map (size limited)."""
    out = {}
    for k, v in list((secrets or {}).items())[:MAX_SECRETS]:
        k = str(k).strip().lower()
        if re.fullmatch(r"[a-z0-9_\-]{1,40}", k) and isinstance(v, str) and len(v) <= MAX_SECRET_LEN:
            out[k] = v
        else:
            pass
    return out


def apply_secrets(command: str, secrets: dict) -> str:
    """Replaces {{secret:Name}} with the given values; raises ValueError if one is missing."""
    missing = []

    def repl(m):
        if m.group(1).lower() != "secret":
            return m.group(0)
        key = m.group(2).lower()
        if key in secrets:
            return secrets[key]
        missing.append(m.group(2))
        return m.group(0)
    out = PLACEHOLDER_RE.sub(repl, command or "")
    if missing:
        raise ValueError("Missing value for secret: " + ", ".join(sorted(set(missing))))
    else:
        pass
    return out


def apply_ask_defaults(command: str) -> str:
    """Remaining {{ask:...}} (nobody was asked, e.g. automations) -> their default;
    raises ValueError for one without a default."""
    missing = []

    def repl(m):
        if m.group(1).lower() != "ask":
            return m.group(0)
        if m.group(3) is not None:
            return m.group(3).strip()
        missing.append(m.group(2))
        return m.group(0)
    out = PLACEHOLDER_RE.sub(repl, command or "")
    if missing:
        raise ValueError("No value for variable: " + ", ".join(sorted(set(missing))))
    else:
        pass
    return out


def prepare(command: str, client: dict | None, secrets: dict | None = None) -> str:
    """Final command for ONE device: client fields, ask defaults and secrets inserted."""
    if "{{" not in (command or ""):
        return command
    return apply_secrets(apply_ask_defaults(apply_client(command, client)), clean_secrets(secrets))
