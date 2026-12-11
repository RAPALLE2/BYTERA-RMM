# apicall.py (module "console") - call dashboard interfaces from the console
# -------------------------------------------------------------------------------
# Like "pvesh" with Proxmox: the console calls the REAL dashboard routes internally
# (ASGI, without network) - as the signed-in user (own session token).
# So exactly the same rights, checks and audit entries apply as in the dashboard.

from __future__ import annotations

import asyncio
import json
from urllib.parse import urlencode


class ApiError(Exception):
    def __init__(self, status: int, detail: str):
        super().__init__(detail)
        self.status = status


async def call(user: dict, method: str, path: str, query: dict | None = None, body=None, ip: str = "") -> object:
    """-> JSON answer (or text). Errors (>= 400) as ApiError with the message of the route."""
    from app import modules
    from app.auth import create_access_token
    app = modules._api
    if not path.startswith("/"):
        path = "/" + path
    if not path.startswith("/api/") or path.startswith(("/api/v1/", "/api/apimod")):
        raise ApiError(400, "Only dashboard paths under /api/… (without /api/v1 and /api/apimod)")
    data = b"" if body is None else json.dumps(body).encode()
    headers = [(b"authorization", f"Bearer {create_access_token(user)}".encode()), (b"host", b"localhost"),
               (b"accept", b"application/json"), (b"user-agent", b"rmm-console"), (b"x-rmm-console", b"1")]
    if data:
        headers += [(b"content-type", b"application/json"), (b"content-length", str(len(data)).encode())]
    qs = urlencode({k: v for k, v in (query or {}).items() if v is not None}, doseq=True).encode()
    scope = {"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": method.upper(),
             "scheme": "http", "path": path, "raw_path": path.encode(), "root_path": "", "query_string": qs,
             "headers": headers, "client": (ip or "127.0.0.1", 0), "server": ("localhost", 0)}
    sent, status, chunks = False, 500, []

    async def receive():
        nonlocal sent
        if not sent:
            sent = True
            return {"type": "http.request", "body": data, "more_body": False}
        await asyncio.sleep(3600)

    async def send(msg):
        nonlocal status
        if msg["type"] == "http.response.start":
            status = msg["status"]
        elif msg["type"] == "http.response.body":
            chunks.append(msg.get("body", b""))
    await app(scope, receive, send)
    raw = b"".join(chunks)
    try:
        out = json.loads(raw) if raw else None
    except ValueError:
        out = raw.decode("utf-8", errors="replace")
    if status >= 400:
        detail = out.get("detail") if isinstance(out, dict) else out
        if not isinstance(detail, str):
            detail = json.dumps(detail, ensure_ascii=False)
        raise ApiError(status, detail or f"Error {status}")
    return out


def route_paths() -> list[tuple[str, list[str]]]:
    """All dashboard routes (for "api ls" and tab completion)."""
    from app import modules
    out = {}
    for r in modules._api.router.routes:
        p = getattr(r, "path", "")
        if p.startswith("/api/") and not p.startswith(("/api/v1", "/api/apimod")) and getattr(r, "methods", None):
            out.setdefault(p, set()).update(m for m in r.methods if m not in ("HEAD", "OPTIONS"))
    return sorted((p, sorted(m)) for p, m in out.items())
