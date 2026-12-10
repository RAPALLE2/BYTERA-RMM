# sandbox.py (module "browser") - where the in-dashboard browser (Scramjet) runs
# ------------------------------------------------------------------------------
# Every browser tab is an <iframe> with the small host page /browserhost/index.html.
# It starts Scramjet (service worker + rewriter) and the epoxy transport, which talks
# Wisp to the backend (wisp.py). Two ways to run it:
#
#   ISOLATED (recommended, setting "proxy_host" e.g. "bx-*.example.com"):
#     the host page runs on its OWN hostname per network, e.g. bx-sj3k…example.com.
#     A visited website can therefore never read the dashboard's login (other
#     origin), and every network has its own service worker, cookies and Wisp
#     connection - tabs with different networks work side by side.
#   SAME ORIGIN (fallback, no extra DNS/certificate needed):
#     the host page runs on the dashboard's own origin. Works everywhere, but a
#     page could in theory reach the dashboard storage, and all tabs share ONE
#     network (one transport per origin). The UI shows a hint.
#
# Access: the dashboard asks /api/browser/frame for a signed ticket (user + network,
# 12 h). The host page hands it to the Wisp URL; every Wisp stream re-checks the
# permission through netsel (link deleted -> blocked).
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import re
import time
from pathlib import Path

from app import db
from app.config import JWT_SECRET
from app.paths import FRONTEND_DIR

from . import proxy

TICKET_TTL = 12 * 3600
_KEY = hashlib.sha256(b"rmm-browser-sandbox:" + str(JWT_SECRET).encode()).digest()
LABEL_RX = re.compile(r"^sj[a-z0-9]{12}$")

# files the sandbox host may serve (nothing else of the dashboard!)
_SERVE = ("browserhost/", "js/vendor/scramjet/", "js/vendor/bare-mux/", "js/vendor/epoxy-transport/")
_TYPES = {".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
          ".wasm": "application/wasm", ".html": "text/html; charset=utf-8", ".json": "application/json",
          ".map": "application/json", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml",
          ".png": "image/png", ".ico": "image/x-icon"}


# ------------------------------------------------------------------ configuration
def isolated() -> bool:
    return proxy.enabled()


def label_for(network: str) -> str:
    d = hmac.new(_KEY, ("net|" + (network or "direct")).encode(), hashlib.sha256).digest()
    return "sj" + base64.b32encode(d).decode().lower().rstrip("=")[:12].replace("=", "a")


def _host_rx():
    p = re.sub(r":\d+$", "", proxy.pattern())
    if not p:
        return None
    a, b = p.split("*")
    return re.compile("^" + re.escape(a) + r"(sj[a-z0-9]{12})" + re.escape(b) + "$")


def match_host(host: str) -> bool:
    rx = _host_rx()
    return bool(rx and rx.match(host))


def label_of_host(host: str) -> str:
    rx = _host_rx()
    m = rx.match(host) if rx else None
    return m.group(1) if m else ""


def origin_for(network: str, parent: str) -> str:
    scheme = "https" if str(parent).startswith("https:") else "http"
    return f"{scheme}://" + proxy.pattern().replace("*", label_for(network))


# ------------------------------------------------------------------ tickets
def _sign(obj: dict) -> str:
    raw = base64.urlsafe_b64encode(json.dumps(obj, separators=(",", ":")).encode()).decode().rstrip("=")
    sig = base64.urlsafe_b64encode(hmac.new(_KEY, raw.encode(), hashlib.sha256).digest()[:18]).decode()
    return raw + "." + sig


def ticket(uid: str, network: str) -> str:
    return _sign({"k": "sj", "u": uid, "n": network or "direct", "exp": int(time.time()) + TICKET_TTL})


def verify(tok: str) -> dict | None:
    try:
        raw, sig = str(tok).split(".", 1)
        good = base64.urlsafe_b64encode(hmac.new(_KEY, raw.encode(), hashlib.sha256).digest()[:18]).decode()
        if not hmac.compare_digest(sig, good):
            return None
        obj = json.loads(base64.urlsafe_b64decode(raw + "=" * (-len(raw) % 4)))
        if obj.get("k") != "sj" or obj.get("exp", 0) < time.time():
            return None
        return obj
    except Exception:
        return None


def user_for_ticket(tok: str, host_label: str = "") -> tuple[dict | None, str, str]:
    """-> (user, network, error). host_label: must match the ticket's network (isolated mode)."""
    t = verify(tok)
    if not t:
        return None, "", "ticket invalid or expired"
    if host_label and host_label != label_for(t["n"]):
        return None, "", "ticket belongs to another network"
    user = db.get_user_by_id(t["u"])
    if not user:
        return None, "", "user not found"
    from .browser_routes import _perm
    if not _perm(user):
        return None, "", "missing permission"
    return user, t["n"], ""


# ------------------------------------------------------------------ ASGI app of the sandbox hostnames
def _file_for(path: str) -> Path | None:
    rel = path.lstrip("/")
    if not any(rel.startswith(p) for p in _SERVE):
        return None
    root = FRONTEND_DIR.resolve()
    full = (FRONTEND_DIR / rel).resolve()
    if root not in full.parents or not full.is_file():
        return None
    return full


async def _respond(send, status: int, body: bytes, ctype: str = "text/plain; charset=utf-8", extra=None):
    headers = [(b"content-type", ctype.encode()), (b"content-length", str(len(body)).encode()),
               (b"cache-control", b"no-cache"), (b"x-content-type-options", b"nosniff"),
               (b"referrer-policy", b"no-referrer")]
    for k, v in (extra or []):
        headers.append((k.encode(), v.encode()))
    await send({"type": "http.response.start", "status": status, "headers": headers})
    await send({"type": "http.response.body", "body": body})


async def app(scope, receive, send):
    from app.hostapps import _host
    path = scope.get("path") or "/"
    if scope["type"] == "websocket":
        if path.rstrip("/") == "/wisp":
            from urllib.parse import parse_qs
            q = parse_qs((scope.get("query_string") or b"").decode())
            from starlette.websockets import WebSocket
            ws = WebSocket(scope, receive, send)
            await serve_wisp(ws, (q.get("t") or [""])[0], label_of_host(_host(scope)))
            return
        await send({"type": "websocket.close", "code": 4404})
        return
    if scope["type"] != "http":
        return
    if scope.get("method") not in ("GET", "HEAD"):
        await _respond(send, 405, b"method not allowed")
        return
    if path in ("/", ""):
        await _respond(send, 302, b"", extra=[("location", "/browserhost/index.html")])
        return
    f = _file_for(path)
    if not f:
        await _respond(send, 404, b"not found")
        return
    body = f.read_bytes()
    etag = '"' + hashlib.sha1(body).hexdigest()[:20] + '"'
    inm = dict(scope.get("headers") or []).get(b"if-none-match", b"").decode("latin-1")
    if inm and etag in inm:
        await _respond(send, 304, b"", extra=[("etag", etag)])
        return
    await _respond(send, 200, body if scope["method"] == "GET" else b"",
                   _TYPES.get(f.suffix.lower(), "application/octet-stream"), extra=[("etag", etag)])


async def serve_wisp(ws, tok: str, host_label: str = "") -> None:
    """Accept a Wisp WebSocket after checking the ticket, then run the session."""
    from . import wisp
    user, network, err = user_for_ticket(tok, host_label)
    await ws.accept(subprotocol=None)
    if not user:
        await ws.close(code=4403, reason=err[:100])
        return
    from . import netsel
    if not netsel.valid(user, network):
        await ws.close(code=4403, reason="network not available")
        return
    sess = wisp.WispSession(ws, user, network)
    try:
        await sess.run()
    finally:
        try:
            await ws.close()
        except Exception:
            pass
