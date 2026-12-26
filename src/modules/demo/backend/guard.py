"""
guard.py - the demo guard in front of the whole REST API.

One pure ASGI middleware, put in front of everything at runtime (and taken out
again on disabling). Rules, in this order:

  1. Reading (GET/HEAD/OPTIONS) passes - except pages that would show secrets
     (source files, database browser, server files, logs, enrollment tokens,
     module settings). Those are hidden for everyone but the owners.
     The file explorer of a device is confined to ONE folder (setting
     "files_root"): the backend and the agent may live in the same container,
     and an explorer that can read everything could read the backend's .env.
  2. Requests with the real agent token pass (agents are not visitors).
  3. Changing requests that are harmless and needed for normal use pass:
     login, window layout/preferences, the browser's error reports, the
     encrypted envelope (the request inside is checked again), and - with
     their switch on - terminal/command execution, file changes and ending
     processes on devices. The profile only passes when it changes
     language, theme, accent or design (name and e-mail stay as they are).
  4. Owner accounts (module setting "owner_users") pass everything.
  5. Everything else is answered with 403 "Demo mode ...".

So a new route of any module is blocked by default - nobody has to remember to
list it. If something harmless is blocked, add it in the setting "Extra
allowed changing requests".

The guard must never take the whole API down: any error in the decision
itself blocks changing requests and lets reading ones pass.
"""
from __future__ import annotations

import hmac
import json
import re

from starlette.middleware import Middleware
from starlette.responses import JSONResponse

from app import modules

MSG = "Demo mode: this action is disabled so the demo stays usable for everyone."

_SAFE = {"GET", "HEAD", "OPTIONS"}
_MAX_BODY = 64 * 1024


def _r(p: str):
    return re.compile(p)


_ALWAYS = [
    ({"POST"}, _r(r"^/api/auth/login$")),
    ({"PUT", "PATCH"}, _r(r"^/api/auth/ui-prefs$")),
    ({"POST"}, _r(r"^/api/audit/log-error$")),
    ({"POST"}, _r(r"^/api/e2e$")),   # the envelope; the request inside passes this guard again
    ({"POST"}, _r(r"^/api/clients/[^/]+/usage/sample$")),
    ({"POST"}, _r(r"^/api/clients/[^/]+/procwatch/check$")),
]
_TERMINAL = [({"POST"}, _r(r"^/api/clients/[^/]+/exec$"))]
_FILES = [({"POST"}, _r(r"^/api/clients/[^/]+/fs/(write|mkdir|delete|rename)$"))]
_PROCESSES = [({"POST"}, _r(r"^/api/clients/[^/]+/processes/kill$"))]

# Reading these would show secrets (JWT secret, agent token, password hashes,
# enrollment tokens, host names, logs).
_HIDDEN_GET = _r(
    r"^/api/(source|server-files|diag|migration|enrollment)(/|$)"
    r"|^/api/admin/(update|docker)(/|$)"
    r"|^/api/modules/[^/]+/settings$"
)

_PROFILE_LOOK = {"language", "theme", "accent", "design"}
_FS_LIST = _r(r"^/api/clients/[^/]+/fs$")
_FS_READ = _r(r"^/api/clients/[^/]+/fs/read$")
MSG_FILES = "Demo mode: only the demo folder can be browsed."


# ----------------------------------------------------------------- settings
def _s(key: str, default=None):
    return modules.setting("demo", key, default)


def _flag(key: str, default: bool = True) -> bool:
    v = _s(key, default)
    if isinstance(v, str):
        return v.strip().lower() in ("1", "true", "yes", "on")
    return bool(v)


_extra_cache: tuple[str, list] = ("", [])


def _extra_rules() -> list:
    """'METHOD /regex' per line (or just '/regex' = any changing method)."""
    global _extra_cache
    raw = str(_s("extra_allow", "") or "")
    if raw != _extra_cache[0]:
        rules = []
        for line in raw.splitlines():
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            parts = line.split(None, 1)
            if len(parts) == 2 and parts[0].upper() in ("POST", "PUT", "PATCH", "DELETE"):
                methods, pat = {parts[0].upper()}, parts[1].strip()
            else:
                methods, pat = None, line
            try:
                rules.append((methods, re.compile(pat)))
            except re.error:
                continue
        _extra_cache = (raw, rules)
    return _extra_cache[1]


def _match(rules, method: str, path: str) -> bool:
    return any((m is None or method in m) and rx.search(path) for m, rx in rules)


def _owners() -> set[str]:
    raw = str(_s("owner_users", "admin") or "")
    return {x.strip().lower() for x in re.split(r"[,\s;]+", raw) if x.strip()}


# ----------------------------------------------------------------- identity
def _header(scope, name: bytes) -> str:
    for k, v in scope.get("headers") or []:
        if k == name:
            return v.decode("latin-1")
    return ""


def _is_agent(scope) -> bool:
    """Only the REAL agent token counts - a made-up header must not open the guard."""
    given = _header(scope, b"x-agent-token")
    if not given:
        return False
    try:
        from app.config import AGENT_TOKEN
        return hmac.compare_digest(given.encode(), str(AGENT_TOKEN).encode())
    except Exception:
        return False


async def _user(scope) -> dict | None:
    """The signed-in user of this request (from the JWT), or None."""
    bearer = _header(scope, b"authorization")
    if not bearer.startswith("Bearer "):
        return None
    try:
        from app import auth, db
        payload = auth.decode_access_token(bearer[7:].strip())
        u = await db.call(db.get_user_by_id, payload["sub"])
        return dict(u) if u else None
    except Exception:
        return None


async def _is_owner(scope) -> bool:
    u = await _user(scope)
    return bool(u and str(u.get("username", "")).lower() in _owners())


# ----------------------------------------------------------------- decision
async def _read_body(receive) -> bytes:
    body, more = b"", True
    while more:
        msg = await receive()
        if msg["type"] != "http.request":
            break
        body += msg.get("body", b"")
        more = msg.get("more_body", False)
        if len(body) > _MAX_BODY:
            break
    return body


def _replay(body: bytes):
    sent = {"v": False}

    async def receive():
        if not sent["v"]:
            sent["v"] = True
            return {"type": "http.request", "body": body, "more_body": False}
        return {"type": "http.disconnect"}
    return receive


async def _profile_ok(scope, body: bytes) -> bool:
    """Language, theme, accent and design may change; name and e-mail may not."""
    try:
        data = json.loads(body or b"{}")
        if not isinstance(data, dict):
            return False
    except ValueError:
        return False
    u = await _user(scope)
    if not u:
        return False
    for key in ("display_name", "email"):
        if data.get(key) is not None and str(data[key]).strip() != str(u.get(key) or "").strip():
            return False
    return set(data) <= _PROFILE_LOOK | {"display_name", "email"}


def _inside(root: str, p: str) -> bool:
    """Is path `p` inside folder `root`? ('..' and '.' are resolved first.)"""
    if "\x00" in p or not root:
        return False
    if "\\" in root or (len(root) > 1 and root[1] == ":"):          # Windows device
        import ntpath
        r = ntpath.normcase(ntpath.normpath(root))
        q = ntpath.normcase(ntpath.normpath(p))
        return q == r or q.startswith(r.rstrip("\\") + "\\")
    import posixpath
    r, q = posixpath.normpath(root), posixpath.normpath(p)
    if r == "/" or not q.startswith("/"):
        return False
    return q == r or q.startswith(r.rstrip("/") + "/")


def _fs_check(scope):
    """The explorer of a device: only the demo folder. -> (message|None, scope)"""
    from urllib.parse import parse_qsl, urlencode
    root = str(_s("files_root", "") or "").strip()
    params = parse_qsl(scope.get("query_string", b"").decode("latin-1"), keep_blank_values=True)
    paths = [v for k, v in params if k == "path"]
    if not root or len(paths) > 1:
        return MSG_FILES, scope
    is_list = bool(_FS_LIST.match(scope["path"]))
    p = paths[0] if paths else ""
    if is_list and not p.strip():                      # the explorer starts empty -> start in the demo folder
        params = [(k, v) for k, v in params if k != "path"] + [("path", root)]
        scope = {**scope, "query_string": urlencode(params).encode("latin-1")}
        return None, scope
    if not _inside(root, p):
        return MSG_FILES, scope
    return None, scope


async def decide(scope, receive):
    """-> (message to refuse with or None, receive to hand on, scope to hand on)."""
    method = scope["method"].upper()
    path = scope["path"]

    if method in _SAFE:
        if _HIDDEN_GET.search(path) and not await _is_owner(scope):
            return MSG, receive, scope
        if method == "GET" and (_FS_LIST.match(path) or _FS_READ.match(path)):
            if await _is_owner(scope):
                return None, receive, scope
            msg, scope = _fs_check(scope)
            return msg, receive, scope
        return None, receive, scope

    if _is_agent(scope):
        return None, receive, scope

    if _match(_ALWAYS, method, path) or _match(_extra_rules(), method, path):
        return None, receive, scope
    if _flag("allow_terminal", False) and _match(_TERMINAL, method, path):
        return None, receive, scope
    if _flag("allow_files", False) and _match(_FILES, method, path):
        return None, receive, scope
    if _flag("allow_processes", False) and _match(_PROCESSES, method, path):
        return None, receive, scope

    if method == "PUT" and path == "/api/auth/profile":
        body = await _read_body(receive)
        replay = _replay(body)
        if await _profile_ok(scope, body):
            return None, replay, scope
        receive = replay           # the owner check below still hands the body on

    if await _is_owner(scope):
        return None, receive, scope
    return MSG, receive, scope


class DemoGuard:
    """Pure ASGI middleware (no BaseHTTPMiddleware: no streaming problems)."""
    _bytera_demo = True            # marker, so uninstall can find it again

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope.get("type") != "http":
            return await self.app(scope, receive, send)
        try:
            msg, receive, scope = await decide(scope, receive)
        except Exception:          # never take the API down - fail closed for changes only
            msg = MSG if scope.get("method", "GET").upper() not in _SAFE else None
        if msg:
            resp = JSONResponse({"detail": msg, "demo": True}, status_code=403)
            return await resp(scope, receive, send)
        return await self.app(scope, receive, send)


# ----------------------------------------------------------------- install
def _is_ours(m) -> bool:
    return bool(getattr(getattr(m, "cls", None), "_bytera_demo", False))


def install(ctx) -> None:
    api = ctx.api
    api.user_middleware[:] = [m for m in api.user_middleware if not _is_ours(m)]   # reload-safe
    api.user_middleware.insert(0, Middleware(DemoGuard))                            # outermost
    api.middleware_stack = None        # Starlette builds the new chain on the next request


def uninstall(ctx) -> None:
    api = ctx.api
    api.user_middleware[:] = [m for m in api.user_middleware if not _is_ours(m)]
    api.middleware_stack = None
