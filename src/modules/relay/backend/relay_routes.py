"""
routers/relay_routes.py
-----------------------
Explorer relay as a minimal WebDAV server.

Idea (from the user's point of view):
  1. Map a network drive in the operating system that points to the backend:
        Windows:  \\\\<backend-ip>@<port>\\dav\\<client-id>   (or http://<ip>:<port>/dav/<client-id>)
        Linux:    davs?://<backend-ip>:<port>/dav/<client-id>
     Login uses the SAME credentials as in the dashboard
     (local login OR SSO/realm via "user@realm-id" as user name).
  2. In the dashboard switch the explorer of a client to "Relay" -> there
     the ready URL is shown that you enter for the network drive.

When the drive is mapped, ALL drives of the client appear as folders:
  <network drive>\\C\\Windows\\...   (Windows client)
  <network drive>\\root\\etc\\...    (Linux client, drives = mount points)

Technique: we only implement the WebDAV methods that Windows Explorer,
macOS Finder and the Linux file manager really need (OPTIONS, PROPFIND,
GET, PUT, MKCOL, DELETE, MOVE, HEAD). Every operation is run on the target client via the existing
agent channel (request_fs_*) - NO
additional library is needed.

IMPORTANT: these routes must NOT sit behind the normal JWT auth, because
network drive clients speak HTTP basic auth. Therefore we check ourselves here.
"""

import base64
import hashlib
import logging
import os
import time
import uuid as _uuid
import xml.sax.saxutils as _xml
from datetime import datetime, timezone
from email.utils import formatdate

from fastapi import APIRouter, Request, Response
from starlette.responses import PlainTextResponse, StreamingResponse

from app import db
from app.auth import authenticate_local, authenticate_realm, can_access_client
from app.sockets import (
    state, request_fs_list, request_fs_read, request_fs_op,
)

router = APIRouter(tags=["relay"])
_log = logging.getLogger("relay")

RELAY_VERSION = "5"
REALM = db.RELAY_REALM

# Simple nonce store for digest auth (in-memory, enough for the purpose).
_nonces: dict[str, float] = {}
_NONCE_TTL = 300  # seconds

# Decoration/metadata files that Windows Explorer and macOS Finder request
# automatically in every folder. Answered with 404 without an agent round trip.
# (Real files with these names are then not visible via the relay -
# deliberate trade-off, behaves like IIS/common WebDAV servers.)
_EXPLORER_JUNK = {
    "folder.jpg", "folder.gif", "folder.ico", "thumbs.db",
    "desktop.ini", "autorun.inf", ".ds_store", "._.ds_store",
}


def webdav_enabled() -> bool:
    """
    Is the WebDAV network drive running? Own switch, independent of FTP/SFTP -
    the three accesses can be combined freely (WebDAV is HTTP and therefore
    client-first, FTP/SFTP are server-first; only the latter two
    exclude each other).
    Default: on (that is how it was before the switch was introduced).
    """
    try:
        raw = db.get_setting("relay_webdav_enabled")
        if raw is None or str(raw).strip() == "":
            return True
        return str(raw).strip().lower() in ("1", "true", "yes", "on")
    except Exception:
        return True


@router.get("/relay-health")
def relay_health():
    """Health check WITHOUT login (to check whether the module is loaded)."""
    return {"relay": "ok", "version": RELAY_VERSION}


# ------------------------------------------------------------------
# Management API (normal dashboard auth via JWT). Sharing HAPPENS PER CLIENT.
# ------------------------------------------------------------------
from app.auth import get_current_user, require_admin, require_perm, user_has_permission, can_access_client  # noqa: E402
from pydantic import BaseModel  # noqa: E402
from fastapi import Depends, HTTPException  # noqa: E402


@router.get("/api/relay/status")
def relay_status(client_id: str, user: dict = Depends(get_current_user)):
    """Is the relay shared for THIS client?"""
    if not can_access_client(user, client_id):
        raise HTTPException(403, "No access to this client")
    return {"enabled": db.is_client_relay_enabled(client_id),
            "client_id": client_id}


@router.post("/api/relay/toggle")
def relay_toggle(client_id: str, auto_close_minutes: int = 0,
                       user: dict = Depends(get_current_user)):
    """Relay sharing for this client on/off.

    Needs the permission 'Start relay' (c_relay) for this client. An
    unlimited sharing (auto_close_minutes = 0 = "never") additionally requires
    'Relay unlimited' (global relay_unlimited OR per client
    c_relay_unlimited).
    """
    require_perm(user, "c_relay", client_id)
    new_state = not db.is_client_relay_enabled(client_id)
    # Only allow "never close" with the unlimited permission.
    if new_state and (not auto_close_minutes or auto_close_minutes <= 0):
        may_unlimited = (user_has_permission(user, "relay_unlimited")
                         or user_has_permission(user, "c_relay_unlimited", client_id))
        if not may_unlimited:
            raise HTTPException(
                403, "Unlimited relay sharing not allowed – please choose an "
                     "automatic closing time.")
    expires_at = 0
    if new_state and auto_close_minutes and auto_close_minutes > 0:
        expires_at = int(time.time() * 1000) + int(auto_close_minutes) * 60_000
    db.set_client_relay_enabled(client_id, new_state, expires_at)
    if new_state:
        detail = "shared"
        if auto_close_minutes and auto_close_minutes > 0:
            detail += f" (auto-close after {int(auto_close_minutes)} min)"
    else:
        detail = "locked"
    db.add_audit_entry(user["username"], "relay.toggle", target=client_id,
                       details=detail)
    return {"enabled": new_state, "client_id": client_id,
            "relay_expires_at": expires_at}


# ------------------------------------------------------------------
# Auth helpers
# ------------------------------------------------------------------
def _resolve_user(username: str):
    """username -> (user_dict|None). 'name@realm-id' is recognized as an SSO user.
    Additionally DOMAIN\\user / COMPUTER\\user are caught."""
    username = (username or "").strip()
    if "\\" in username:
        username = username.split("\\", 1)[1]
    # Cut off the realm suffix only for the lookup - the user is searched in the DB.
    lookup = username.rsplit("@", 1)[0] if "@" in username else username
    return db.get_user_by_username_any(lookup)


def _new_nonce() -> str:
    now = time.time()
    # clean up expired nonces
    for n, ts in list(_nonces.items()):
        if now - ts > _NONCE_TTL:
            _nonces.pop(n, None)
    nonce = hashlib.md5(f"{now}:{os.urandom(8).hex()}".encode()).hexdigest()
    _nonces[nonce] = now
    return nonce


def _parse_digest(header: str) -> dict:
    """Splits a 'Digest ...' authorization header into a dict."""
    out = {}
    body = header[len("Digest "):]
    # Fields are comma-separated; values partly in quotation marks.
    import re
    for m in re.finditer(r'(\w+)=(?:"([^"]*)"|([^,]+))', body):
        out[m.group(1)] = m.group(2) if m.group(2) is not None else m.group(3).strip()
    return out


def _check_digest(header: str, method: str) -> tuple[dict | None, str]:
    """Checks digest auth. HA1 is computed AT RUNTIME from the (decrypted)
    account password and EXACTLY the user name sent by the client -
    so it also works when Windows sends 'COMPUTER\\user' or similar."""
    d = _parse_digest(header)
    sent_user = d.get("username", "")
    nonce = d.get("nonce", "")
    uri = d.get("uri", "")
    _log.info("Digest attempt: username=%r realm=%r uri=%r nc=%r qop=%r",
              sent_user, d.get("realm"), uri, d.get("nc"), d.get("qop"))
    if nonce not in _nonces:
        return None, "nonce unknown/expired"
    user = _resolve_user(sent_user)
    if not user:
        return None, f"User '{sent_user}' not found"
    password = db.get_relay_secret(user["id"])
    if not password:
        return None, "no stored password (please log in to the dashboard once)"

    # Build HA1 exactly with the user name + realm sent by the client.
    # Windows hashes digest credentials in Latin-1/CP1252, we store UTF-8.
    # With passwords/user names containing umlauts the bytes differ,
    # therefore we try both encodings.
    ha2 = hashlib.md5(f"{method}:{uri}".encode()).hexdigest()
    a1 = f"{sent_user}:{d.get('realm','')}:{password}"
    for enc in ("utf-8", "cp1252", "latin-1"):
        try:
            ha1 = hashlib.md5(a1.encode(enc)).hexdigest()
        except UnicodeEncodeError:
            continue
        if d.get("qop"):
            resp = hashlib.md5(
                f"{ha1}:{nonce}:{d.get('nc','')}:{d.get('cnonce','')}:{d.get('qop')}:{ha2}".encode()
            ).hexdigest()
        else:
            resp = hashlib.md5(f"{ha1}:{nonce}:{ha2}".encode()).hexdigest()
        if resp == d.get("response"):
            return user, f"ok (digest/{enc})"
    return None, "digest answer wrong (password?)"


def _check_basic(header: str) -> tuple[dict | None, str]:
    """Basic auth with the normal account password (local or SSO name@realm-id)."""
    try:
        raw = base64.b64decode(header.split(" ", 1)[1]).decode("utf-8", "replace")
        username, _, password = raw.partition(":")
    except Exception as e:
        return None, f"header not decodable: {e}"

    username = username.strip()
    if "\\" in username:
        username = username.split("\\", 1)[1]

    if "@" in username:
        name, _, realm_id = username.rpartition("@")
        try:
            user = authenticate_realm(name, password, realm_id)
            if user:
                try: db.store_relay_secret(user["id"], password)
                except Exception: pass
                return user, "ok (basic/realm)"
        except Exception:
            pass
    try:
        user = authenticate_local(username, password)
        if user:
            try: db.store_relay_secret(user["id"], password)
            except Exception: pass
            return user, "ok (basic/local)"
    except Exception:
        pass
    from rmm_mod_relay import relay_storage as _rs
    user = _rs.device_user(username, password)          # client app: device token instead of password
    if user:
        return user, "ok (basic/device)"
    return None, "user name/password rejected"


def _check_bearer(header: str) -> tuple[dict | None, str]:
    """Dashboard session (JWT) - for the relay explorer in the dashboard.
    Same check as the REST API (incl. signed-out client app devices)."""
    try:
        from app.auth import decode_access_token
        payload = decode_access_token(header.split(" ", 1)[1].strip())
        user = db.get_user_by_id(payload.get("sub"))
        return (user, "ok (bearer)") if user else (None, "user unknown")
    except Exception as e:      # noqa: BLE001
        return None, f"session invalid: {getattr(e, 'detail', e)}"


def _authenticate(request: Request, method: str) -> tuple[dict | None, str]:
    header = request.headers.get("authorization", "")
    if header.lower().startswith("bearer "):
        return _check_bearer(header)
    if header.lower().startswith("digest "):
        return _check_digest(header, method)
    if header.lower().startswith("basic "):
        return _check_basic(header)
    return None, "no auth header"


def _need_auth() -> Response:
    """
    Requests authentication. We offer digest AND basic:
    Windows automatically uses digest over HTTP (without a registry change!),
    macOS/Linux/browsers can use basic.
    """
    nonce = _new_nonce()
    digest = (f'Digest realm="{REALM}", qop="auth", '
              f'nonce="{nonce}", algorithm=MD5')
    basic = f'Basic realm="{REALM}"'
    # Offer digest first (Windows prefers it over HTTP).
    resp = Response(status_code=401)
    resp.headers.append("WWW-Authenticate", digest)
    resp.headers.append("WWW-Authenticate", basic)
    return resp


# ------------------------------------------------------------------
# Path splitting:  /dav/<client_id>/<DRIVE>/<rest...>
# <DRIVE> is a "safe" drive name (e.g. "C" for "C:\\", "root" for "/").
# We map it uniquely to the real path of the client.
# ------------------------------------------------------------------
def _drive_map(client_id: str, drives: list[dict]) -> dict:
    """Maps a URL-safe drive name -> real root path (Windows only)."""
    mapping = {}
    for d in drives:
        real = d.get("path", "")
        if not real:
            continue
        if real == "/":
            key = "root"
        elif len(real) >= 2 and real[1] == ":":
            key = real[0].upper()             # "C:\\" -> "C"
        else:
            key = real.strip("/").replace("/", "_") or "root"
        mapping[key] = real
    return mapping


def _is_posix(drives: list[dict]) -> bool:
    """True if the client is a POSIX system (Linux/Mac): paths start with
    '/' and are no Windows drives ('C:\\'). Then we host '/' directly
    instead of an intermediate level 'root'."""
    for d in drives:
        p = d.get("path", "")
        if len(p) >= 2 and p[1] == ":":
            return False   # Windows drive found
    return True


def _client_display_names(clients: list[dict]) -> dict:
    """display_name -> client_id, for the clients shared as relay.
    Uses the host name (display name); for duplicates the short ID is appended."""
    counts = {}
    for c in clients:
        h = (c.get("hostname") or c["id"]).strip() or c["id"]
        counts[h.lower()] = counts.get(h.lower(), 0) + 1
    mapping = {}
    for c in clients:
        h = (c.get("hostname") or c["id"]).strip() or c["id"]
        name = h if counts[h.lower()] == 1 else f"{h}-{c['id'][:8]}"
        mapping[name] = c["id"]
    return mapping


def _resolve_client_segment(segment: str, user) -> tuple[str | None, str]:
    """Translates the first path segment (display name OR client ID) into the
    client ID. Returns: (client_id|None, display_segment)."""
    import urllib.parse
    seg = urllib.parse.unquote(segment or "")
    enabled = [c for c in db.list_relay_enabled_clients() if can_access_client(user, c["id"])]
    names = _client_display_names(enabled)
    # 1) exact display name
    for name, cid in names.items():
        if name.lower() == seg.lower():
            return cid, name
    # 2) backwards compatible: direct client ID
    for c in enabled:
        if c["id"] == seg:
            # return the display name for this ID
            for name, cid in names.items():
                if cid == c["id"]:
                    return c["id"], name
            return c["id"], seg
    return None, seg


async def _drives_for(client_id: str) -> list[dict]:
    """The "drives" (top level) of a client = fs-list with an empty path."""
    return await request_fs_list(client_id, "")


def _join(root: str, rest: str) -> str:
    """Joins root path + rest, respects Windows vs. POSIX separators."""
    rest = rest.strip("/")
    if not rest:
        return root
    if "\\" in root or (len(root) >= 2 and root[1] == ":"):
        # Windows path
        base = root.rstrip("\\")
        return base + "\\" + rest.replace("/", "\\")
    return root.rstrip("/") + "/" + rest


def _parse(path: str) -> tuple[str | None, list[str]]:
    """/dav/<segment>/<a>/<b> -> (segment, [a, b]). segment = Anzeigename ODER ID."""
    parts = [p for p in path.split("/") if p not in ("", "dav")]
    if not parts:
        return None, []
    return parts[0], parts[1:]


# ==================================================================
# Hierarchy navigation: tenant -> location -> (folder...) -> client
# ==================================================================
NO_TENANT = "(no tenant)"
NO_LOCATION = "(no location)"


def _relay_clients(user) -> list[dict]:
    """All clients shared for the relay and visible to the user."""
    return [c for c in db.list_relay_enabled_clients() if can_access_client(user, c["id"])]


def _dedup(pairs: list[tuple[str, str]]) -> dict:
    """[(name, key)] -> {display_name: key}. For name duplicates the
    short ID is appended so that every folder is unique."""
    from collections import Counter
    cnt = Counter(n.lower() for n, _ in pairs)
    out = {}
    for n, k in pairs:
        disp = n if cnt[n.lower()] == 1 else f"{n}-{str(k)[:8]}"
        out[disp] = k
    return out


def _match(dispmap: dict, seg: str):
    """Resolve a URL-decoded segment against display names (case-insensitive)."""
    import urllib.parse
    s = urllib.parse.unquote(seg or "").lower()
    for disp, key in dispmap.items():
        if disp.lower() == s:
            return disp, key
    return None, None


def _tenant_display(clients: list[dict]) -> dict:
    names = {t["id"]: t["name"] for t in db.list_tenants()}
    seen = {}
    for c in clients:
        tid = c.get("tenant_id") or ""
        seen[tid] = names.get(tid, NO_TENANT) if tid else NO_TENANT
    return _dedup([(n, k or "\u0000") for k, n in seen.items()])


def _location_display(clients: list[dict]) -> dict:
    names = {l["id"]: l["name"] for l in db.list_locations()}
    seen = {}
    for c in clients:
        lid = c.get("location_id") or ""
        seen[lid] = names.get(lid, NO_LOCATION) if lid else NO_LOCATION
    return _dedup([(n, k or "\u0000") for k, n in seen.items()])


def _folder_parent_map() -> dict:
    return {f["id"]: f.get("parent_folder_id") for f in db.list_folders()}


def _populated_folders(clients: list[dict], parent_map: dict) -> set:
    """Folder IDs that contain shared clients (directly or via sub folders)."""
    pop = set()
    for c in clients:
        fid = c.get("folder_id")
        while fid and fid not in pop:
            pop.add(fid)
            fid = parent_map.get(fid)
    return pop


def _folder_display(location_key: str, parent_folder, pop: set) -> dict:
    fnames = {f["id"]: f["name"] for f in db.list_folders()}
    pairs = []
    for f in db.list_folders(location_key or None):
        if f["id"] in pop and (f.get("parent_folder_id") or None) == (parent_folder or None):
            pairs.append((fnames[f["id"]], f["id"]))
    return _dedup(pairs)


def _client_display_at(clients: list[dict], folder) -> dict:
    pairs = [((c.get("hostname") or c["id"]), c["id"])
             for c in clients if (c.get("folder_id") or None) == (folder or None)]
    return _dedup(pairs)


def _key_real(key: str):
    """'\u0000' sentinel -> '' (no tenant/no location)."""
    return "" if key == "\u0000" else key


def _walk_relay(segments: list[str], user) -> dict:
    """Walks the path segments through the hierarchy. Returns among others:
    node = 'root'|'tenant'|'location'|'folder'|'client'|None(=404),
    consumed = consumed display names (for building hrefs),
    for 'client': client_id, client_display, rest (path after it),
    for lists: the matching client subset + level info."""
    clients = _relay_clients(user)
    consumed: list[str] = []

    if not segments:
        return {"node": "root", "consumed": consumed, "clients": clients}

    # --- server-owned folders (storage / deployment) ---
    # They live on the same level as the tenants and do not belong to
    # a client but to the server itself.
    from rmm_mod_relay import relay_storage as _rs
    _sec = _rs.section_of(segments[0])
    if _sec:
        # The DIRECT access has to be checked too: hiding the display list
        # is not enough, otherwise you would still get in via a typed
        # path.
        if user is not None and not user_has_permission(user, _rs.read_perm(_sec)):
            return {"node": None}
        return {"node": "server", "consumed": [_sec], "section": _sec,
                "rest": segments[1:]}

    # --- Tenant ---
    tmap = _tenant_display(clients)
    tdisp, tkey = _match(tmap, segments[0])
    if tkey is None:
        return {"node": None}
    consumed.append(tdisp)
    tkey_r = _key_real(tkey)
    t_clients = [c for c in clients if (c.get("tenant_id") or "") == tkey_r]
    if len(segments) == 1:
        return {"node": "tenant", "consumed": consumed, "clients": t_clients}

    # --- Location ---
    lmap = _location_display(t_clients)
    ldisp, lkey = _match(lmap, segments[1])
    if lkey is None:
        return {"node": None}
    consumed.append(ldisp)
    lkey_r = _key_real(lkey)
    l_clients = [c for c in t_clients if (c.get("location_id") or "") == lkey_r]
    if len(segments) == 2:
        return {"node": "location", "consumed": consumed, "clients": l_clients,
                "location_key": lkey_r}

    # --- folders (nested) + client ---
    parent_map = _folder_parent_map()
    pop = _populated_folders(l_clients, parent_map)
    cur_folder = None
    i = 2
    while i < len(segments):
        seg = segments[i]
        fmap = _folder_display(lkey_r, cur_folder, pop)
        fdisp, fkey = _match(fmap, seg)
        if fkey is not None:
            consumed.append(fdisp)
            cur_folder = fkey
            i += 1
            continue
        cmap = _client_display_at(l_clients, cur_folder)
        cdisp, ckey = _match(cmap, seg)
        if ckey is not None:
            consumed.append(cdisp)
            return {"node": "client", "consumed": consumed, "client_id": ckey,
                    "client_display": cdisp, "rest": segments[i + 1:]}
        return {"node": None}

    # Path ends on a folder -> list its content
    return {"node": "folder", "consumed": consumed, "clients": l_clients,
            "location_key": lkey_r, "folder_key": cur_folder}


def _relay_children(walk: dict, user) -> list[str]:
    """Display names of the child folders of an intermediate node (all are folders)."""
    node = walk["node"]
    if node == "root":
        from rmm_mod_relay import relay_storage as _rs
        # Only show server folders if the user may read them.
        # "Source" contains the source code and needs 'see_source' - without
        # this check it would be visible to every relay user.
        secs = [n for n in _rs.display_names()
                if user_has_permission(user, _rs.read_perm(n))]
        return secs + list(_tenant_display(walk["clients"]).keys())
    if node == "tenant":
        return list(_location_display(walk["clients"]).keys())
    if node in ("location", "folder"):
        parent_map = _folder_parent_map()
        pop = _populated_folders(walk["clients"], parent_map)
        parent = walk.get("folder_key")
        folders = list(_folder_display(walk["location_key"], parent, pop).keys())
        cl = list(_client_display_at(walk["clients"], parent).keys())
        return folders + cl
    return []


async def _resolve_real_path(client_id: str, sub: list[str]) -> tuple[str | None, list[dict] | None]:
    """
    Translates [drive/path...] into the real client path.
    - POSIX (Linux/Mac): the client folder IS '/' -> no 'root' intermediate folder.
    - Windows: first level = drive (C, D, ...).
    Returns: (real_path or None=drive list, drives).
    """
    drives = await _drives_for(client_id)
    if _is_posix(drives):
        # host '/' directly: /dav/<client>/etc -> /etc ; root -> '/'
        return _join("/", "/".join(sub)), drives
    # Windows: drive level
    if not sub:
        return None, drives          # root: drive list (C:, D:, ...)
    mapping = _drive_map(client_id, drives)
    drive = sub[0]
    if drive not in mapping:
        return "__404__", drives
    return _join(mapping[drive], "/".join(sub[1:])), drives


# ------------------------------------------------------------------
# WebDAV XML helpers
# ------------------------------------------------------------------
def _http_date(ms: int) -> str:
    if not ms:
        return formatdate(usegmt=True)
    return formatdate(ms / 1000, usegmt=True)


def _iso_date(ms: int) -> str:
    if not ms:
        ms = 0
    return datetime.fromtimestamp(ms / 1000, tz=timezone.utc).strftime(
        "%Y-%m-%dT%H:%M:%SZ")


def _propfind_response(href: str, name: str, is_dir: bool, size: int, mtime: int) -> str:
    href = _xml.escape(href)
    disp = _xml.escape(name)
    if is_dir:
        restype = "<D:collection/>"
        content = ""
    else:
        restype = ""
        content = (f"<D:getcontentlength>{size}</D:getcontentlength>"
                   f"<D:getcontenttype>application/octet-stream</D:getcontenttype>")
    return f"""<D:response>
  <D:href>{href}</D:href>
  <D:propstat>
    <D:prop>
      <D:displayname>{disp}</D:displayname>
      <D:resourcetype>{restype}</D:resourcetype>
      {content}
      <D:getlastmodified>{_http_date(mtime)}</D:getlastmodified>
      <D:creationdate>{_iso_date(mtime)}</D:creationdate>
    </D:prop>
    <D:status>HTTP/1.1 200 OK</D:status>
  </D:propstat>
</D:response>"""


def _multistatus(responses: list[str]) -> Response:
    body = ('<?xml version="1.0" encoding="utf-8"?>\n'
            '<D:multistatus xmlns:D="DAV:">\n' + "\n".join(responses) + "\n</D:multistatus>")
    return Response(content=body, status_code=207,
                    media_type='application/xml; charset="utf-8"',
                    headers={"DAV": "1, 2", "MS-Author-Via": "DAV"})


# ------------------------------------------------------------------
# ------------------------------------------------------------------
# IMPORTANT for "net use \\host@port\dav" (Windows mini redirector):
# BEFORE connecting, Windows checks the SERVER ROOT with "OPTIONS /",
# not /dav. If only the static frontend answers there (without DAV headers),
# Windows aborts with "System error 67: The network name cannot be found".
# Therefore we answer OPTIONS and PROPFIND on "/" here as a WebDAV
# server (GET "/" still delivers the dashboard as usual).
# ------------------------------------------------------------------
@router.api_route("/", methods=["OPTIONS", "PROPFIND"], include_in_schema=False)
def dav_root_probe(request: Request):
    if request.method.upper() == "OPTIONS":
        return Response(status_code=200, headers={
            "DAV": "1, 2",
            "Allow": "OPTIONS, PROPFIND, GET, HEAD, PUT, MKCOL, DELETE, MOVE, PROPPATCH, LOCK, UNLOCK",
            "MS-Author-Via": "DAV",
        })
    # PROPFIND on "/": minimal answer - root as a folder, "dav" inside.
    # Reveals nothing sensitive and makes the redirector happy.
    responses = [_propfind_response("/", "RMM", True, 0, 0)]
    if request.headers.get("depth", "1") != "0":
        responses.append(_propfind_response("/dav/", "dav", True, 0, 0))
    return _multistatus(responses)


# The actual WebDAV endpoint: catches ALL methods under /dav.
# ------------------------------------------------------------------
@router.api_route("/dav",
                  methods=["OPTIONS", "PROPFIND", "GET", "HEAD", "PUT",
                           "MKCOL", "DELETE", "MOVE", "PROPPATCH", "LOCK", "UNLOCK"])
@router.api_route("/dav/{full_path:path}",
                  methods=["OPTIONS", "PROPFIND", "GET", "HEAD", "PUT",
                           "MKCOL", "DELETE", "MOVE", "PROPPATCH", "LOCK", "UNLOCK"])
async def dav(request: Request, full_path: str = ""):
    method = request.method.upper()

    # WebDAV can be switched off (Settings -> General -> Relay). The switch
    # applies to network drives from outside; the relay explorer IN the dashboard
    # (login via session/bearer) still works.
    _bearer = request.headers.get("authorization", "").lower().startswith("bearer ")
    if not webdav_enabled() and not _bearer:
        return PlainTextResponse(
            "The WebDAV relay is disabled.", status_code=503)

    # Windows/macOS often answer OPTIONS BEFORE the authentication.
    if method == "OPTIONS":
        return Response(status_code=200, headers={
            "DAV": "1, 2",
            "Allow": "OPTIONS, PROPFIND, GET, HEAD, PUT, MKCOL, DELETE, MOVE, PROPPATCH, LOCK, UNLOCK",
            "MS-Author-Via": "DAV",
        })

    user, reason = _authenticate(request, method)
    has_auth = "authorization" in {k.lower() for k in request.headers.keys()}
    if not user:
        _log.warning("Relay auth rejected [%s %s] auth_header=%s: %s",
                     method, full_path, has_auth, reason)
        return _need_auth()
    _log.info("Relay-Auth OK [%s %s] user=%s (%s)", method, full_path,
              user.get("username"), reason)

    import urllib.parse as _up
    segments = [p for p in full_path.split("/") if p not in ("", "dav")]
    walk = _walk_relay(segments, user)
    node = walk.get("node")

    if node is None:
        return PlainTextResponse("Not Found", status_code=404)

    def _href_base(consumed):
        return "/dav" + ("/" + "/".join(_up.quote(s) for s in consumed) if consumed else "")

    # --- list the intermediate levels (tenant/location/folder) as folders ---
    if node in ("root", "tenant", "location", "folder"):
        base_href = _href_base(walk["consumed"])
        self_name = walk["consumed"][-1] if walk["consumed"] else "RMM Relay"
        children = _relay_children(walk, user)
        if method == "PROPFIND":
            responses = [_propfind_response(base_href + "/", self_name, True, 0, 0)]
            if request.headers.get("depth", "1") != "0":
                for n in children:
                    responses.append(_propfind_response(
                        f"{base_href}/{_up.quote(n)}/", n, True, 0, 0))
            return _multistatus(responses)
        if method in ("GET", "HEAD"):
            if method == "HEAD":
                return Response(status_code=200)
            rows = "".join(
                f'<li>📁 <a href="{base_href}/{_up.quote(n)}/">{_xml.escape(n)}</a></li>'
                for n in children)
            html = ("<!doctype html><meta charset=utf-8><title>RMM Relay</title>"
                    f"<body style='font-family:sans-serif'><h3>🔌 {_xml.escape(self_name)}</h3>"
                    f"<ul>{rows or '<li>(empty)</li>'}</ul></body>")
            return Response(content=html, media_type="text/html")
        return PlainTextResponse("Read only", status_code=403)

    # --- server-owned folders (storage / deployment) ---
    if node == "server":
        from rmm_mod_relay import relay_storage as _rs
        section = walk["section"]
        sub = walk.get("rest", [])
        if not _rs.may_read(user, section):
            return PlainTextResponse("No access to the relay", status_code=403)
        writable = _rs.may_write(user, section)
        base_href = "/dav/" + _up.quote(section) + (
            "/" + "/".join(_up.quote(x) for x in sub) if sub else "")
        try:
            entry = _rs.stat_entry(section, sub, user=user)
        except PermissionError as e:
            return PlainTextResponse(str(e), status_code=403)

        if method == "PROPFIND":
            if not entry:
                return PlainTextResponse("Not Found", status_code=404)
            responses = [_propfind_response(
                base_href + ("/" if entry["is_dir"] else ""),
                entry["name"] or section, entry["is_dir"], entry["size"], entry["mtime"])]
            if entry["is_dir"] and request.headers.get("depth", "1") != "0":
                for e in _rs.listdir(section, sub, user=user):
                    responses.append(_propfind_response(
                        f"{base_href}/{_up.quote(e['name'])}" + ("/" if e["is_dir"] else ""),
                        e["name"], e["is_dir"], e["size"], e["mtime"]))
            return _multistatus(responses)

        if method in ("GET", "HEAD"):
            if not entry:
                return PlainTextResponse("Not Found", status_code=404)
            if entry["is_dir"]:
                if method == "HEAD":
                    return Response(status_code=200)
                rows = "".join(
                    f'<li>{"📁" if e["is_dir"] else "📄"} '
                    f'<a href="{base_href}/{_up.quote(e["name"])}">{_xml.escape(e["name"])}</a></li>'
                    for e in _rs.listdir(section, sub, user=user))
                html = ("<!doctype html><meta charset=utf-8><title>RMM Relay</title>"
                        f"<body style='font-family:sans-serif'><h3>📦 {_xml.escape(section)}</h3>"
                        f"<ul>{rows or '<li>(empty)</li>'}</ul></body>")
                return Response(content=html, media_type="text/html")
            if method == "HEAD":
                return Response(status_code=200, headers={
                    "Content-Length": str(entry["size"])})
            data = _rs.read(section, sub, user=user)
            return Response(content=data, media_type="application/octet-stream")

        if not writable:
            return PlainTextResponse(
                f"Writing into '{section}' not allowed", status_code=403)

        try:
            if method == "PUT":
                _rs.write(section, sub, await request.body(), user=user)
                db.add_audit_entry(user["username"], "relay.storage.write",
                                   target=section, details="/".join(sub))
                return Response(status_code=201)
            if method == "MKCOL":
                _rs.mkdir(section, sub, user=user)
                return Response(status_code=201)
            if method == "DELETE":
                _rs.delete(section, sub, user=user)
                db.add_audit_entry(user["username"], "relay.storage.delete",
                                   target=section, details="/".join(sub))
                return Response(status_code=204)
            if method == "MOVE":
                dest = request.headers.get("destination", "")
                idx = dest.find("/dav/")
                if idx < 0:
                    return PlainTextResponse("Target unclear", status_code=400)
                dparts = [_up.unquote(p) for p in dest[idx + 5:].split("/") if p]
                if not dparts or _rs.section_of(dparts[0]) != section:
                    return PlainTextResponse(
                        "Moving only within the same folder",
                        status_code=502)
                _rs.move(section, sub, dparts[1:], user=user)
                return Response(status_code=201)
        except PermissionError as e:
            return PlainTextResponse(str(e), status_code=403)
        except FileNotFoundError:
            return PlainTextResponse("Not Found", status_code=404)
        except OSError as e:
            return PlainTextResponse(f"Error: {e}", status_code=502)

        if method in ("LOCK", "UNLOCK", "PROPPATCH"):
            return Response(status_code=204)
        return PlainTextResponse("Not supported", status_code=405)

    # --- concrete client ---
    client_id = walk["client_id"]
    display_name = walk["client_display"]
    sub = walk.get("rest", [])
    if not can_access_client(user, client_id):
        return PlainTextResponse("No access to this client", status_code=403)

    # Windows Explorer probes decoration/metadata files in EVERY folder (folder.jpg,
    # Thumbs.db, desktop.ini, ...). Every one of these requests would trigger a full
    # fs_list at the agent - and for protected folders even an
    # elevation. We answer them at once with 404 WITHOUT asking the agent.
    if (sub and method in ("PROPFIND", "GET", "HEAD")
            and sub[-1].lower() in _EXPLORER_JUNK):
        return Response(status_code=404)

    if not state.is_online(client_id):
        return PlainTextResponse("Client is offline", status_code=503)

    try:
        real_path, drives = await _resolve_real_path(client_id, sub)
    except Exception as e:
        return PlainTextResponse(f"Error: {e}", status_code=502)
    if real_path == "__404__":
        return PlainTextResponse("Drive not found", status_code=404)

    base_href = _href_base(walk["consumed"])

    # ---------------- PROPFIND (directory/file info) ----------------
    if method == "PROPFIND":
        depth = request.headers.get("depth", "1")

        # Root of the client -> drives as folders
        if real_path is None:
            mapping = _drive_map(client_id, drives)
            responses = [_propfind_response(base_href + "/", display_name, True, 0, 0)]
            if depth != "0":
                for key in mapping:
                    responses.append(_propfind_response(
                        f"{base_href}/{key}/", key, True, 0, 0))
            return _multistatus(responses)

        # Concrete path: first try to list it as a folder.
        href_self = base_href + "/" + "/".join(sub)
        try:
            entries = await request_fs_list(client_id, real_path)
            is_dir = True
        except Exception:
            entries = None
            is_dir = False

        if is_dir:
            responses = [_propfind_response(href_self.rstrip("/") + "/",
                                            sub[-1] if sub else display_name, True, 0, 0)]
            if depth != "0":
                for e in entries:
                    child_href = href_self.rstrip("/") + "/" + _xml.escape(e["name"])
                    if e.get("isDir"):
                        child_href += "/"
                    responses.append(_propfind_response(
                        child_href, e["name"], bool(e.get("isDir")),
                        e.get("size", 0), e.get("mtime", 0)))
            return _multistatus(responses)

        # File: get metadata via the parent listing. If the file does NOT
        # exist there, a 404 has to be returned - Windows asks for the target name
        # via PROPFIND when creating new files and expects "does not exist
        # yet". A fake 207 (as before) messes up the flow.
        parent_real = real_path.rsplit("\\", 1)[0] if "\\" in real_path else real_path.rsplit("/", 1)[0]
        name = real_path.rsplit("\\", 1)[-1] if "\\" in real_path else real_path.rsplit("/", 1)[-1]
        size, mtime = 0, 0
        found = False
        try:
            for e in await request_fs_list(client_id, parent_real):
                if e["name"] == name:
                    size, mtime = e.get("size", 0), e.get("mtime", 0)
                    found = True
                    break
        except Exception:
            pass
        if not found:
            return Response(status_code=404)
        return _multistatus([_propfind_response(href_self, name, False, size, mtime)])

    # ---------------- GET / HEAD (download file / browse folder) ----------------
    if method in ("GET", "HEAD"):
        # First check whether it is a folder (or the drive root) -> then
        # show a clickable list in the browser (handy for TESTING the login).
        items = None
        title = ""
        try:
            if real_path is None:
                mapping = _drive_map(client_id, drives)
                items = [(k, f"{base_href}/{k}/", True) for k in mapping]
                title = f"Drives of {client_id}"
            else:
                entries = await request_fs_list(client_id, real_path)
                href_self = base_href + "/" + "/".join(sub)
                items = [(e["name"],
                          href_self.rstrip("/") + "/" + e["name"] + ("/" if e.get("isDir") else ""),
                          bool(e.get("isDir"))) for e in entries]
                title = "/".join(sub)
        except Exception:
            items = None   # not a folder -> handled as a file below

        if items is not None:
            if method == "HEAD":
                return Response(status_code=200)
            rows = "".join(
                f'<li>{"📁" if d else "📄"} <a href="{_xml.escape(h)}">{_xml.escape(n)}</a></li>'
                for n, h, d in items)
            html = (f"<!doctype html><meta charset=utf-8>"
                    f"<title>{_xml.escape(title)}</title>"
                    f"<body style='font-family:sans-serif'>"
                    f"<h3>✅ Relay connected — {_xml.escape(title)}</h3>"
                    f"<ul>{rows}</ul></body>")
            return Response(content=html, media_type="text/html")

        # download file
        try:
            res = await request_fs_read(client_id, real_path)
        except Exception as e:
            return PlainTextResponse(f"Lesefehler: {e}", status_code=404)
        data = base64.b64decode(res.get("data", ""))
        headers = {"Content-Length": str(len(data))}
        if method == "HEAD":
            return Response(status_code=200, headers=headers)
        return Response(content=data, media_type="application/octet-stream", headers=headers)

    # ---------------- PUT (upload/overwrite file) ----------------
    if method == "PUT":
        if real_path is None:
            return PlainTextResponse("No target", status_code=400)
        body = await request.body()
        try:
            await request_fs_op(client_id, "fs-write", {
                "path": real_path,
                "data": base64.b64encode(body).decode("ascii"),
            })
        except Exception as e:
            return PlainTextResponse(f"Write error: {e}", status_code=502)
        db.add_audit_entry(user["username"], "relay.put", target=client_id, details=real_path)
        return Response(status_code=201)

    # ---------------- MKCOL (create folder) ----------------
    if method == "MKCOL":
        if real_path is None:
            return PlainTextResponse("No target", status_code=400)
        try:
            await request_fs_op(client_id, "fs-mkdir", {"path": real_path})
        except Exception as e:
            return PlainTextResponse(f"Error: {e}", status_code=409)
        return Response(status_code=201)

    # ---------------- DELETE ----------------
    if method == "DELETE":
        if real_path is None:
            return PlainTextResponse("Root cannot be deleted", status_code=403)
        try:
            await request_fs_op(client_id, "fs-delete", {"path": real_path})
        except Exception as e:
            return PlainTextResponse(f"Error: {e}", status_code=502)
        db.add_audit_entry(user["username"], "relay.delete", target=client_id, details=real_path)
        return Response(status_code=204)

    # ---------------- MOVE (rename/move) ----------------
    if method == "MOVE":
        dest = request.headers.get("destination", "")
        idx = dest.find("/dav/")
        if idx < 0 or real_path is None:
            return PlainTextResponse("Invalid target", status_code=400)
        # Resolve the target through the hierarchy (has to stay within the same client).
        dsegs = [p for p in dest[idx:].split("/") if p not in ("", "dav")]
        dwalk = _walk_relay(dsegs, user)
        if dwalk.get("node") != "client" or dwalk.get("client_id") != client_id:
            return PlainTextResponse("Target must be in the same client", status_code=400)
        try:
            dreal, _ = await _resolve_real_path(client_id, dwalk.get("rest", []))
        except Exception as e:
            return PlainTextResponse(f"Error: {e}", status_code=502)
        if not dreal or dreal == "__404__":
            return PlainTextResponse("Invalid target", status_code=400)
        try:
            await request_fs_op(client_id, "fs-rename", {"src": real_path, "dst": dreal})
        except Exception as e:
            return PlainTextResponse(f"Error: {e}", status_code=502)
        db.add_audit_entry(user["username"], "relay.move", target=client_id,
                           details=f"{real_path} -> {dreal}")
        return Response(status_code=201)

    # ---------------- LOCK / UNLOCK / PROPPATCH ----------------
    # IMPORTANT for Windows: when CREATING a file the Windows
    # WebClient first locks it via LOCK and strictly expects a correct
    # answer with <D:lockdiscovery> XML and a lock token header. An
    # empty 200 answer (as before) crashes Windows Explorer on
    # "Create new file". Therefore we hand out a real
    # (not further checked) token - the relay is single-writer per operation
    # anyway, real lock management is not needed here.
    if method == "LOCK":
        token = "opaquelocktoken:" + _uuid.uuid4().hex
        timeout = request.headers.get("timeout") or "Second-3600"
        # On a lock refresh (If header with the old token) keep using the old token.
        if_hdr = request.headers.get("if") or ""
        if "opaquelocktoken:" in if_hdr:
            try:
                token = "opaquelocktoken:" + if_hdr.split("opaquelocktoken:")[1].split(">")[0].strip()
            except Exception:
                pass
        href_lock = "/dav/" + "/".join(_up.quote(s) for s in segments)
        lock_xml = (
            '<?xml version="1.0" encoding="utf-8"?>\n'
            '<D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock>\n'
            '<D:locktype><D:write/></D:locktype>\n'
            '<D:lockscope><D:exclusive/></D:lockscope>\n'
            '<D:depth>infinity</D:depth>\n'
            f'<D:timeout>{_xml.escape(timeout)}</D:timeout>\n'
            f'<D:locktoken><D:href>{token}</D:href></D:locktoken>\n'
            f'<D:lockroot><D:href>{_xml.escape(href_lock)}</D:href></D:lockroot>\n'
            '</D:activelock></D:lockdiscovery></D:prop>')
        return Response(content=lock_xml, status_code=200,
                        media_type="application/xml; charset=utf-8",
                        headers={"Lock-Token": f"<{token}>"})

    if method == "UNLOCK":
        # Successful unlocking = 204 No Content (an empty 200 confuses clients).
        return Response(status_code=204)

    if method == "PROPPATCH":
        # Properties (timestamps etc.) we assume "successful" -
        # correctly as 207 multi-status with a 200 propstat, not as an empty 200.
        href_pp = "/dav/" + "/".join(_up.quote(s) for s in segments)
        pp_xml = (
            '<?xml version="1.0" encoding="utf-8"?>\n'
            '<D:multistatus xmlns:D="DAV:"><D:response>\n'
            f'<D:href>{_xml.escape(href_pp)}</D:href>\n'
            '<D:propstat><D:prop/><D:status>HTTP/1.1 200 OK</D:status></D:propstat>\n'
            '</D:response></D:multistatus>')
        return Response(content=pp_xml, status_code=207,
                        media_type="application/xml; charset=utf-8")

    return PlainTextResponse("Not supported", status_code=405)


# ==================================================================
# FTP access (Settings → General → Relay)
# ------------------------------------------------------------------
# The FTP server shares the port with the dashboard (see
# app/front_door.py). Switching on and off only takes effect after a restart
# of the backend, because the switch in front of the port is built up or torn down then.
#
# SFTP is deliberately NOT included: it is an SSH sub channel and therefore - like FTP -
# server-first. Two server-first protocols cannot be told apart on one port
# while the connection is established.
# ==================================================================

@router.get("/api/relay/ftp")
def relay_ftp_config(user: dict = Depends(get_current_user)):
    require_admin(user)
    from rmm_mod_relay import ftp_relay, sftp_relay
    from app.config import PORT
    sftp_ok, sftp_reason = sftp_relay.available()
    # Is the switch really running? It is only built up or torn down when the
    # backend starts - without it nobody accepts FTP/SFTP, no matter what
    # is configured. Exactly that is the most common reason for "does not work".
    try:
        from rmm_mod_relay import front_door
        door = dict(front_door.STATUS)
    except Exception:
        door = {"active": False, "port": None, "error": "switch not loadable"}
    mode_now = ftp_relay.mode()
    return {
        "mode": mode_now,                  # "off" | "ftp" | "sftp"
        "webdav": webdav_enabled(),
        "port": PORT,
        "sftp_available": sftp_ok,
        "sftp_reason": sftp_reason,
        # Diagnosis for the user interface.
        "listener_active": bool(door.get("active")),
        "listener_error": door.get("error") or "",
        "restart_pending": mode_now in ("ftp", "sftp") and not door.get("active"),
        "advertise_host": (db.get_setting("server_host") or "").strip(),
        # May THIS user restart the backend themselves? Otherwise the
        # user interface shows the hint to ask an administrator for it.
        "may_restart": (user.get("role") == "admin"
                        or user_has_permission(user, "admin_settings")
                        or user_has_permission(user, "manage_settings")),
        "note": ("FTP and SFTP exclude each other: with both the server speaks "
                 "first, they would not be distinguishable on a shared "
                 "port. WebDAV is HTTP and runs independently of that."),
    }


def ftp_relay_mode_before() -> str:
    """Current FTP/SFTP mode - needed to recognize whether a restart is really
    needed (for a pure WebDAV change it is not)."""
    from rmm_mod_relay import ftp_relay
    return ftp_relay.mode()


class FtpModeBody(BaseModel):
    mode: str = "off"                      # "off" | "ftp" | "sftp"
    webdav: bool | None = None             # None = leave unchanged


@router.post("/api/relay/ftp")
def relay_ftp_toggle(body: FtpModeBody, user: dict = Depends(get_current_user)):
    """
    Switch the file access. Exactly ONE value - so the case
    "FTP and SFTP at the same time" cannot arise at all.
    """
    require_admin(user)
    _mode_before = ftp_relay_mode_before()
    mode = (body.mode or "off").strip().lower()
    if mode not in ("off", "ftp", "sftp"):
        raise HTTPException(400, "Invalid mode (allowed: off, ftp, sftp)")

    if mode == "sftp":
        from rmm_mod_relay import sftp_relay
        ok, reason = sftp_relay.available()
        if not ok:
            raise HTTPException(400, reason)

    db.set_setting("relay_file_mode", mode)
    # Carry the old switch along so that older versions read nothing wrong.
    db.set_setting("relay_ftp_enabled", "1" if mode == "ftp" else "0")
    if body.webdav is not None:
        db.set_setting("relay_webdav_enabled", "1" if body.webdav else "0")
    detail = mode + (f" + webdav={'on' if body.webdav else 'off'}"
                     if body.webdav is not None else "")
    db.add_audit_entry(user["username"], "relay.file_mode", details=detail)
    return {
        "ok": True,
        "mode": mode,
        "webdav": webdav_enabled(),
        # WebDAV takes effect at once (only one query in the request path). FTP/SFTP
        # need a restart, because the switch in front of the port is built up
        # or torn down then.
        "needs_restart": mode != _mode_before,
        "note": ("A change to FTP/SFTP only takes effect after a restart of the "
                 "backend." if mode != _mode_before
                 else "Saved."),
    }
