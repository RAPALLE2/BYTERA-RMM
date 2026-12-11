#!/usr/bin/env python3
"""
rmm_api_client.py - example client for the REST API of BYTERA RMM
==========================================================================
Python standard library only (Python 3.8+), no installation needed.
Detailed description: docs/REST-API.md

As a library:

    from rmm_api_client import RmmApi

    with RmmApi("https://rmm.company.com", "apibot", api_key="rmmak_...") as rmm:
        for c in rmm.get("/clients"):
            print(c["hostname"], "online" if c.get("online") else "offline")

Als Kommandozeilenwerkzeug:

    export RMM_SERVER=https://rmm.company.com RMM_USER=apibot RMM_API_KEY=rmmak_...
    python3 rmm_api_client.py status
    python3 rmm_api_client.py clients
    python3 rmm_api_client.py offline
    python3 rmm_api_client.py exec <client-id> "hostname"
    python3 rmm_api_client.py get /modules
    python3 rmm_api_client.py call GET /spaces/fs/list path=My%20space
    python3 rmm_api_client.py routes

Login:
  * API account (template "API user"): user name + API key (rmmak_...)
  * normal account with the right "Use REST API": user name + password (+ 2FA code)
The client detects the server mode (secure / with user / without user)
itself via GET /api/v1/status.

Key rotation: if "Rotate API keys automatically" is active on the server,
the login returns a new key (new_api_key) at some point. The client
uses it at once and calls on_key_rotated(new_key) - store it there!
Command line: with RMM_API_KEY_FILE=<file> the key is read from the file
and a new one is written into it automatically.
"""
from __future__ import annotations

import json
import os
import ssl
import sys
import urllib.error
import urllib.parse
import urllib.request
from http.cookiejar import CookieJar


class RmmApiError(Exception):
    """Error of the API (status = HTTP status, detail = message of the server)."""

    def __init__(self, status: int, detail: str):
        super().__init__(f"HTTP {status}: {detail}")
        self.status = status
        self.detail = detail


class RmmApi:
    """Small client for /api/v1 with automatic login.

    server     base address of the RMM, e.g. "https://rmm.company.com"
    username   Kontoname
    api_key    API key of an API account (rmmak_...)                 OR
    password   password of a normal account with the right "use_api" (+ code for 2FA)
    verify_tls False only with a self-signed certificate (insecure!)
    label      shown in the modules app under "Logins" (e.g. name of the script)
    on_key_rotated  function(new_key) - called when the server has rotated the
               API key. Store the new key permanently there,
               the old one stays valid only for the configured transition time.
    """

    def __init__(self, server: str, username: str = "", api_key: str = "", password: str = "",
                 code: str = "", realm: str = "local", verify_tls: bool = True, label: str = "rmm_api_client.py",
                 timeout: int = 60, on_key_rotated=None):
        self.base = server.rstrip("/") + "/api/v1"
        self.username, self.api_key, self.password = username, api_key, password
        self.code, self.realm, self.label, self.timeout = code, realm, label, timeout
        self.on_key_rotated = on_key_rotated
        self.token = ""                       # secure mode: long code
        self.session = ""                     # mode "with user": session ID
        self.mode = ""
        ctx = None
        if not verify_tls:
            ctx = ssl.create_default_context()
            ctx.check_hostname = False
            ctx.verify_mode = ssl.CERT_NONE
        self._opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(CookieJar()),
                                                   urllib.request.HTTPSHandler(context=ctx))

    # ------------------------------------------------------------ basics
    def _raw(self, method: str, path: str, body=None, params: dict | None = None, auth: bool = True):
        url = self.base + path
        if params:
            url += ("&" if "?" in url else "?") + urllib.parse.urlencode(params)
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(url, data=data, method=method.upper())
        req.add_header("Accept", "application/json")
        if data is not None:
            req.add_header("Content-Type", "application/json")
        if auth and self.token:
            req.add_header("Authorization", f"Bearer {self.token}")
        if auth and self.session:
            req.add_header("X-API-Session", self.session)
        try:
            with self._opener.open(req, timeout=self.timeout) as r:
                raw = r.read()
                ctype = r.headers.get("Content-Type", "")
                return json.loads(raw) if raw and "json" in ctype else raw
        except urllib.error.HTTPError as e:
            detail = e.reason
            try:
                detail = json.loads(e.read() or b"{}").get("detail") or detail
            except ValueError:
                pass
            raise RmmApiError(e.code, str(detail)) from None

    def request(self, method: str, path: str, body=None, params: dict | None = None):
        """Call with automatic (re-)login if the code has expired."""
        if not self.mode:
            self.login()
        try:
            return self._raw(method, path, body, params)
        except RmmApiError as e:
            if e.status == 401 and self.mode in ("secure", "user"):
                self.login()                       # sign in again once and repeat
                return self._raw(method, path, body, params)
            raise

    def get(self, path, **params):
        return self.request("GET", path, params=params or None)

    def post(self, path, body=None, **params):
        return self.request("POST", path, body if body is not None else {}, params or None)

    def put(self, path, body=None):
        return self.request("PUT", path, body if body is not None else {})

    def patch(self, path, body=None):
        return self.request("PATCH", path, body if body is not None else {})

    def delete(self, path, **params):
        return self.request("DELETE", path, params=params or None)

    def call(self, method: str, dashboard_path: str, body=None, **params):
        """Every dashboard function via the bridge: call("GET", "/clients") == /api/clients."""
        return self.request(method, "/call/" + dashboard_path.lstrip("/"), body, params or None)

    # ------------------------------------------------------------ login
    def status(self) -> dict:
        return self._raw("GET", "/status", auth=False)

    def login(self) -> dict:
        st = self.status()
        self.mode = st["mode"]
        if self.mode == "open":
            return st                               # without login
        body = {"username": self.username, "label": self.label}
        if self.api_key:
            body["api_key"] = self.api_key
        else:
            body.update({"password": self.password, "realm": self.realm})
            if self.code:
                body["code"] = self.code
        res = self._raw("POST", "/auth/login", body, auth=False)
        self.token = res.get("token", "")
        self.session = res.get("session", "")
        if res.get("new_api_key"):
            # The server has rotated: use the new key at once and let it be stored.
            self.api_key = res["new_api_key"]
            if self.on_key_rotated:
                self.on_key_rotated(self.api_key)
            else:
                print("WARNING: the API key was rotated - store the new key "
                      "(use on_key_rotated):\n" + self.api_key, file=sys.stderr)
        elif res.get("api_key_replaced"):
            print("WARNING: this API key was replaced and expires soon - please use the new one.",
                  file=sys.stderr)
        return res

    def logout(self) -> None:
        if self.mode in ("secure", "user") and (self.token or self.session):
            try:
                self._raw("POST", "/auth/logout", {})
            finally:
                self.token = self.session = ""

    def __enter__(self):
        self.login()
        return self

    def __exit__(self, *exc):
        self.logout()

    # ------------------------------------------------------------ convenience helpers
    def clients(self) -> list:
        return self.get("/clients")

    def offline_clients(self) -> list:
        return [c for c in self.clients() if not c.get("online")]

    def exec(self, client_id: str, command: str, shell: str = "auto", elevated: bool = False):
        """Run a command on a client (right "Terminal" = c_terminal on this client).
        shell: "auto" | "cmd" | "powershell" (Windows); elevated=True = als Administrator (Windows)."""
        body = {"command": command, "shell": shell, "elevated": elevated}
        return self.post(f"/clients/{urllib.parse.quote(client_id)}/exec", body)

    def enable_module(self, module_id: str):
        return self.post(f"/modules/{urllib.parse.quote(module_id)}/enable")


# ================================================================ command line
def _main(argv: list[str]) -> int:
    server = os.environ.get("RMM_SERVER", "")
    user = os.environ.get("RMM_USER", "")
    key = os.environ.get("RMM_API_KEY", "")
    key_file = os.environ.get("RMM_API_KEY_FILE", "")
    if key_file and os.path.isfile(key_file):
        with open(key_file, encoding="utf-8") as fh:
            key = fh.read().strip()

    def save_key(new_key: str) -> None:
        if key_file:
            tmp = key_file + ".tmp"
            with open(tmp, "w", encoding="utf-8") as fh:
                fh.write(new_key + "\n")
            os.chmod(tmp, 0o600)
            os.replace(tmp, key_file)
            print(f"Note: the API key was rotated and stored in {key_file}.", file=sys.stderr)
        else:
            print("WARNING: the API key was rotated - new key (update RMM_API_KEY!):\n"
                  + new_key, file=sys.stderr)
    pw = os.environ.get("RMM_PASSWORD", "")
    insecure = os.environ.get("RMM_INSECURE", "") == "1"
    if not argv or argv[0] in ("-h", "--help"):
        print(__doc__)
        return 0
    if not server:
        print("Please set RMM_SERVER (and RMM_USER + RMM_API_KEY or RMM_PASSWORD).", file=sys.stderr)
        return 2
    rmm = RmmApi(server, user, api_key=key, password=pw, verify_tls=not insecure, on_key_rotated=save_key)
    cmd, args = argv[0], argv[1:]
    out = None
    try:
        if cmd == "status":
            out = rmm.status()
        else:
            with rmm:
                if cmd == "clients":
                    for c in rmm.clients():
                        print(f"{'●' if c.get('online') else '○'} {c.get('hostname', '?'):<28} {c.get('platform', ''):<10} {c['id']}")
                elif cmd == "offline":
                    for c in rmm.offline_clients():
                        print(c.get("hostname"), c["id"])
                elif cmd == "exec" and len(args) >= 2:
                    out = rmm.exec(args[0], " ".join(args[1:]))
                elif cmd == "routes":
                    r = rmm.get("/routes")
                    for s in r["shortcuts"]:
                        print(f"{','.join(s['methods']):<12} {s['path']:<52} {s['summary']}")
                    print(f"\n+ {len(r['bridge'])} dashboard routes via /api/v1/call/...")
                elif cmd in ("get", "delete") and args:
                    params = dict(a.split("=", 1) for a in args[1:] if "=" in a)
                    out = getattr(rmm, cmd)(args[0], **params)
                elif cmd in ("post", "put", "patch") and args:
                    body = json.loads(args[1]) if len(args) > 1 else {}
                    out = getattr(rmm, cmd)(args[0], body)
                elif cmd == "call" and len(args) >= 2:
                    params = dict(a.split("=", 1) for a in args[2:] if "=" in a)
                    out = rmm.call(args[0], args[1], **params)
                elif cmd == "me":
                    out = rmm.get("/auth/me")
                else:
                    print(f"Unknown command: {cmd} (see --help)", file=sys.stderr)
                    return 2
    except RmmApiError as e:
        print(f"Error: {e}", file=sys.stderr)
        return 1
    if out is not None:
        print(json.dumps(out, indent=2, ensure_ascii=False) if not isinstance(out, bytes) else out.decode(errors="replace"))
    return 0


if __name__ == "__main__":
    sys.exit(_main(sys.argv[1:]))
