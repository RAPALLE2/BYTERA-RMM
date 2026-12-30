"""
ftp_relay.py
------------
FTP access to the client files - the same content as the WebDAV relay, just
over FTP. Useful for tools that do not speak WebDAV (FileZilla, WinSCP,
Total Commander, scripts with `curl ftp://…`).

Why not SFTP in addition?
---------------------------
SFTP is not a protocol of its own but a sub channel of SSH: the server
would have to run a full SSH handshake with key exchange. On the
same port as the dashboard that is impossible, because with HTTP the
CLIENT speaks first, with SSH and FTP however the SERVER. A port can therefore serve HTTP plus
EXACTLY ONE server-first protocol - otherwise FTP and SSH could not be told apart
while the connection is established. Hence: FTP on port 4000, SFTP
stays out (see Settings → General → Relay).

How FTP and HTTP share a port
---------------------------------------
In front of the dashboard sits a small switch (`front_door.py`): it accepts the
connection and waits briefly for data from the client.
  * Data arrives     -> HTTP. The connection is handed through to the dashboard.
  * Nothing arrives  -> FTP. The client waits for the server's 220 greeting.

Scope
------
Implemented are the commands that common FTP programs really use:
USER, PASS, SYST, FEAT, PWD, CWD, CDUP, TYPE, PASV, EPSV, LIST, NLST, RETR,
STOR, DELE, MKD, RMD, SIZE, MDTM, RNFR/RNTO, NOOP, QUIT.
Active mode (PORT) is deliberately NOT included: the server would have to open a
connection to the client, which almost never works behind firewalls and
creates additional attack surface. All programs can do passive.
"""

from __future__ import annotations

import asyncio
import time
from datetime import datetime, timezone

from app import db
from app.sockets import request_fs_list, request_fs_read, request_fs_op

ENCODING = "utf-8"

# ==========================================================================
# Passive data connections WITHOUT an own port range
# --------------------------------------------------------------------------
# FTP needs a SECOND connection for every transfer - the control
# connection is busy meanwhile. Classically the server opens a port
# from a fixed range for that (previously 40100-40199 here), which has to be
# opened in the firewall.
#
# That is gone now: the data connection runs over THE SAME port as the
# dashboard. This is possible because a switch sits in front of the port anyway
# (front_door.py). Flow:
#
#   1. The client sends PASV/EPSV.
#   2. The session "announces" that a data connection from exactly
#      this IP is coming (arm_data) and names the normal port to the client.
#   3. The switch sees a new connection from an IP with an announcement and
#      hands it through as a data connection (deliver_data) instead of treating
#      it as HTTP or as a new FTP session.
#
# So only ONE port has to be open - the one that is open anyway.
#
# Limit of the method: the assignment goes by the sender IP. If someone
# opens a normal connection from the same IP at exactly the same moment,
# it could wrongly count as a data connection. Therefore the
# switch additionally checks whether the first bytes look like an HTTP request
# (see front_door._looks_like_http) - then HTTP wins. The time window
# is also only a few milliseconds.
# ==========================================================================

# peer_ip -> list of waiting queues (FIFO, one per announced
# data connection).
_pending_data: dict[str, list] = {}

# Several FTP sessions from the SAME IP (several users behind one NAT/router, or
# one FTP program with parallel transfers) used to announce data connections at
# the same time. The incoming connections were then handed out in FIFO order -
# and a session could get the data connection of ANOTHER session (wrong
# listings, a download into the wrong upload ...). Therefore only ONE
# announcement per IP may be open at a time: the next PASV/EPSV from that IP
# waits until the previous data connection has arrived (normally milliseconds).
_ip_gates: dict[str, asyncio.Lock] = {}
PASV_GATE_WAIT_S = 20.0     # max. wait of a session for the gate of its IP
PASV_GATE_HOLD_S = 10.0     # max. time a session may hold the gate without connecting


def _gate(peer_ip: str) -> asyncio.Lock:
    """The lock that serializes data-connection announcements of one IP."""
    key = peer_ip or ""
    lock = _ip_gates.get(key)
    if lock is None:
        lock = asyncio.Lock()
        _ip_gates[key] = lock
    else:
        pass
    return lock


def arm_data(peer_ip: str) -> asyncio.Queue:
    """Announces that a data connection from this IP is about to come."""
    q: asyncio.Queue = asyncio.Queue(maxsize=1)
    _pending_data.setdefault(peer_ip or "", []).append(q)
    return q


def disarm_data(peer_ip: str, q) -> None:
    """Withdraw the announcement (transfer finished or aborted)."""
    lst = _pending_data.get(peer_ip or "")
    if not lst:
        return
    try:
        lst.remove(q)
    except ValueError:
        pass
    if not lst:
        _pending_data.pop(peer_ip or "", None)


def has_pending(peer_ip: str) -> bool:
    """Is a data connection from this IP currently awaited?"""
    return bool(_pending_data.get(peer_ip or ""))


def deliver_data(peer_ip: str, reader, writer, first: bytes = b"") -> bool:
    """Hand over an incoming connection as a data connection."""
    lst = _pending_data.get(peer_ip or "")
    if not lst:
        return False
    q = lst.pop(0)
    if not lst:
        _pending_data.pop(peer_ip or "", None)
    try:
        q.put_nowait((reader, writer, first))
    except Exception:
        return False
    return True


def mode() -> str:
    """
    Which file access runs next to the dashboard? "off", "ftp" or "sftp".

    Deliberately ONE value instead of two switches: FTP and SFTP are both
    server-first and cannot be told apart on a shared port. A single value
    makes "both at once" impossible - that is not a limitation of the UI but
    the only way that works
    technically.
    """
    try:
        value = str(db.get_setting("relay_file_mode") or "").strip().lower()
        if value in ("off", "ftp", "sftp"):
            return value
        # Legacy: there used to be only the on/off switch for FTP.
        if str(db.get_setting("relay_ftp_enabled") or "0") in ("1", "true", "True"):
            return "ftp"
    except Exception:
        pass
    return "off"


def enabled() -> bool:
    """True if any file access should run next to the dashboard."""
    return mode() in ("ftp", "sftp")


# ==========================================================================
# Login
# ==========================================================================

def _authenticate(username: str, password: str):
    """
    Checks the network-drive login: own relay password or a client-app
    device token.
    """
    from rmm_mod_relay.relay_routes import _resolve_user
    from rmm_mod_relay import relay_storage as _rs_dev
    dev_user = _rs_dev.device_user(username, password)   # client app: device token instead of password
    if dev_user:
        return dev_user
    user = _resolve_user(username)
    if not user:
        return None
    # Own network-drive password (Profile -> Network drive password) - the
    # account password is deliberately not accepted for the relay any more.
    try:
        import hmac as _hmac
        stored = db.get_relay_secret(user["id"])
        if stored and _hmac.compare_digest(stored.encode(), (password or "").encode()):
            return user
    except Exception:
        return None
    return None


# ==========================================================================
# An FTP session
# ==========================================================================

class FTPSession:
    def __init__(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter,
                 host: str, port: int = 0):
        self.reader = reader
        self.writer = writer
        self.host = host              # address we name to the client for PASV
        self.port = int(port or 0)    # data port = the same port as the dashboard
        self.user = None
        self.pending_user = ""
        self.cwd = "/"                # virtual path as in WebDAV: /<client>/...
        self.pasv_queue = None        # waits for the announced data connection
        self._gate_held = None        # announcement gate of our IP while we hold it
        self._gate_timer = None       # releases the gate if no data connection comes
        self.rename_from = None
        self.peer = ""
        self.peer_ip = ""

    # ---------------- basics ----------------

    async def send(self, line: str) -> None:
        self.writer.write((line + "\r\n").encode(ENCODING, "replace"))
        await self.writer.drain()

    def _log(self, action: str, details: str = "") -> None:
        try:
            db.add_audit_entry(self.user["username"] if self.user else "",
                               f"relay.ftp.{action}", details=details)
        except Exception:
            pass

    # ---------------- virtual paths ----------------

    def _abs(self, path: str) -> str:
        """Bring an entered path to an absolute virtual path."""
        path = (path or "").strip().replace("\\", "/")
        if not path:
            return self.cwd
        base = "/" if path.startswith("/") else self.cwd
        parts: list[str] = []
        for seg in (base + "/" + path).split("/"):
            if seg in ("", "."):
                continue
            if seg == "..":
                if parts:
                    parts.pop()          # never beyond the root
                continue
            parts.append(seg)
        return "/" + "/".join(parts)

    async def _entries(self, vpath: str) -> list[dict]:
        """
        Directory content of a virtual path.

        The top level are the shared clients - exactly as in the
        WebDAV relay. Below come the real files from the agent.
        """
        from rmm_mod_relay import relay_routes as rr

        from rmm_mod_relay import relay_storage as _rs

        parts = [p for p in vpath.split("/") if p]
        if not parts:
            # Top level: the server folders first, then the clients.
            names = rr._client_display_names(rr._relay_clients(self.user))
            return ([{"name": n, "is_dir": True, "size": 0, "mtime": 0}
                     for n in _rs.display_names()]
                    + [{"name": n, "is_dir": True, "size": 0, "mtime": 0}
                       for n in sorted(names)])

        # Server-owned folders (storage / deployment) - no client behind them.
        section = _rs.section_of(parts[0])
        if section:
            if not _rs.may_read(self.user):
                raise PermissionError("No access to the relay")
            return _rs.listdir(section, parts[1:], user=self.user)

        client_id, err = rr._resolve_client_segment(parts[0], self.user)
        if not client_id:
            raise PermissionError(err or "Unknown client")

        real, drives = await rr._resolve_real_path(client_id, parts[1:])
        if real is None:
            # Windows without a drive -> list the drives
            return [{"name": d.get("name") or d.get("letter", "C"), "is_dir": True,
                     "size": 0, "mtime": 0} for d in (drives or [])]
        raw = await request_fs_list(client_id, real)
        out = []
        for e in raw:
            out.append({
                "name": e.get("name", ""),
                "is_dir": bool(e.get("is_dir") or e.get("dir")),
                "size": int(e.get("size") or 0),
                "mtime": int(e.get("mtime") or 0),
            })
        return out

    def _server_path(self, vpath: str):
        """Return (section, rest path) if the path lies in a
        server folder - otherwise (None, None)."""
        from rmm_mod_relay import relay_storage as _rs
        parts = [p for p in vpath.split("/") if p]
        if not parts:
            return None, None
        section = _rs.section_of(parts[0])
        return (section, parts[1:]) if section else (None, None)

    async def _real(self, vpath: str) -> tuple[str, str]:
        """virtual path -> (client_id, real path on the client)."""
        from rmm_mod_relay import relay_routes as rr
        parts = [p for p in vpath.split("/") if p]
        if not parts:
            raise PermissionError("Not possible on this level")
        client_id, err = rr._resolve_client_segment(parts[0], self.user)
        if not client_id:
            raise PermissionError(err or "Unknown client")
        real, _ = await rr._resolve_real_path(client_id, parts[1:])
        if real is None:
            raise PermissionError("Please choose a drive first")
        return client_id, real

    # ---------------- data connection (passive only) ----------------

    async def _open_pasv(self) -> int:
        """
        Prepare passive mode: NO own port anymore, but an announcement
        at the switch. Returned is the normal dashboard port.
        Waits until no other session of the same IP has an open announcement
        (see _ip_gates) - so data connections can never be mixed up.
        """
        await self._close_pasv()
        gate = _gate(self.peer_ip)
        try:
            await asyncio.wait_for(gate.acquire(), PASV_GATE_WAIT_S)
        except asyncio.TimeoutError:
            raise RuntimeError("Too many parallel transfers from this address - please try again")
        else:
            self._gate_held = gate
        self.pasv_queue = arm_data(self.peer_ip)
        # Safety net: a client that announces but never connects must not block
        # the other sessions of its IP for long.
        queue = self.pasv_queue
        self._gate_timer = asyncio.get_event_loop().call_later(
            PASV_GATE_HOLD_S, self._gate_expired, queue)
        return self.port

    def _release_gate(self) -> None:
        """Free the announcement gate of this IP (idempotent)."""
        timer = getattr(self, "_gate_timer", None)
        if timer is not None:
            timer.cancel()
            self._gate_timer = None
        else:
            pass
        gate = getattr(self, "_gate_held", None)
        if gate is not None:
            self._gate_held = None
            if gate.locked():
                gate.release()
            else:
                pass
        else:
            pass

    def _gate_expired(self, queue) -> None:
        """Hold time over without a data connection: withdraw and free the gate."""
        if self.pasv_queue is queue and queue is not None and queue.empty():
            disarm_data(self.peer_ip, queue)
        else:
            pass
        self._gate_timer = None
        self._release_gate()

    async def _close_pasv(self) -> None:
        self._release_gate()
        if self.pasv_queue is not None:
            disarm_data(self.peer_ip, self.pasv_queue)
            # Close a connection that was delivered but never used.
            while not self.pasv_queue.empty():
                try:
                    _, w, _ = self.pasv_queue.get_nowait()
                    w.close()
                except Exception:
                    break
            self.pasv_queue = None

    async def _data(self, timeout: float = 30.0):
        """
        Waits for the data connection the client opens after PASV/EPSV.
        Returns: (reader, writer, first) - 'first' are bytes already read
        (on uploads the client starts sending right away).
        """
        if self.pasv_queue is None:
            raise RuntimeError("Send PASV/EPSV first")
        try:
            conn = await asyncio.wait_for(self.pasv_queue.get(), timeout)
        except asyncio.TimeoutError:
            raise RuntimeError("The data connection did not come about")
        else:
            return conn
        finally:
            # The connection arrived (or never will): the next session of this
            # IP may announce its data connection now.
            self._release_gate()

    # ---------------- Hauptschleife ----------------

    async def run(self) -> None:
        try:
            info = self.writer.get_extra_info("peername")
            self.peer = str(info or "")
            if info:
                self.peer_ip = info[0]
        except Exception:
            pass
        await self.send("220 BYTERA RMM Relay (FTP)")
        try:
            while True:
                raw = await self.reader.readline()
                if not raw:
                    break
                line = raw.decode(ENCODING, "replace").strip()
                if not line:
                    continue
                cmd, _, arg = line.partition(" ")
                cmd = cmd.upper()
                # never log passwords
                if cmd not in ("PASS",):
                    pass
                handler = getattr(self, f"cmd_{cmd}", None)
                if not self.user and cmd not in ("USER", "PASS", "QUIT", "FEAT",
                                                 "SYST", "NOOP", "AUTH", "OPTS"):
                    await self.send("530 Please log in first.")
                    continue
                if not handler:
                    await self.send(f"502 Command '{cmd}' is not supported.")
                    continue
                try:
                    if await handler(arg.strip()) is False:
                        break
                except PermissionError as e:
                    await self.send(f"550 {e}")
                except Exception as e:
                    await self.send(f"550 Error: {e}")
        finally:
            await self._close_pasv()
            try:
                self.writer.close()
            except Exception:
                pass

    # ---------------- commands: login ----------------

    async def cmd_USER(self, arg: str):
        self.pending_user = arg
        await self.send("331 Password required.")

    async def cmd_PASS(self, arg: str):
        user = _authenticate(self.pending_user, arg)
        if not user:
            db.add_audit_entry(self.pending_user, "relay.ftp.login_failed",
                               details=self.peer)
            await asyncio.sleep(1.0)     # make guessing unattractive
            await self.send("530 Login failed.")
            return
        # The same right as for the WebDAV relay.
        from app.auth import user_has_permission
        if not user_has_permission(user, "use_relay"):
            await self.send("530 No right to use the relay.")
            return
        self.user = user
        self._log("login", self.peer)
        await self.send(f"230 Logged in as {user['username']}.")

    async def cmd_QUIT(self, arg: str):
        await self.send("221 Goodbye.")
        return False

    # ---------------- commands: information ----------------

    async def cmd_SYST(self, arg: str):
        await self.send("215 UNIX Type: L8")

    async def cmd_FEAT(self, arg: str):
        await self.send("211-Supported:")
        for f in ("UTF8", "PASV", "EPSV", "SIZE", "MDTM", "REST STREAM"):
            await self.send(f" {f}")
        await self.send("211 End")

    async def cmd_OPTS(self, arg: str):
        await self.send("200 OK" if arg.upper().startswith("UTF8") else "501 Unknown")

    async def cmd_NOOP(self, arg: str):
        await self.send("200 OK")

    async def cmd_TYPE(self, arg: str):
        # We always transfer binary - text conversion would damage files.
        await self.send("200 Binary mode.")

    async def cmd_PWD(self, arg: str):
        await self.send(f'257 "{self.cwd}" is the current directory.')

    async def cmd_CWD(self, arg: str):
        target = self._abs(arg)
        await self._entries(target)      # raises if it does not exist
        self.cwd = target
        await self.send(f'250 Directory changed to "{target}".')

    async def cmd_CDUP(self, arg: str):
        return await self.cmd_CWD("..")

    # ---------------- commands: listing ----------------

    async def cmd_PASV(self, arg: str):
        port = await self._open_pasv()
        ip = (self._advertise_ip() or "127.0.0.1").replace(".", ",")
        await self.send(f"227 Passivmodus ({ip},{port >> 8},{port & 255})")

    def _advertise_ip(self) -> str:
        """
        Address we name to the client for the data connection.

        This is the most common reason why FTP "does not work": an address is named
        that the client cannot reach at all. In a container that is
        the container IP (e.g. 172.17.0.2), behind NAT the internal one. The FTP
        program then reports a timeout or "connection refused" -
        although login and directory changes worked before.

        Order:
          1. Server address from the settings (server_host, otherwise the host
             from server_url). That is exactly the address under which people
             open the RMM - and therefore the only one that surely fits.
          2. Local side of THIS control connection (always right without NAT).
          3. The configured host, unless it is a placeholder address.
        """
        def _ok(v: str) -> bool:
            v = (v or "").strip()
            return bool(v) and v not in ("0.0.0.0", "::", "*", "127.0.0.1", "localhost")

        try:
            from app import db as _db
            host = (_db.get_setting("server_host") or "").strip()
            if not host:
                url = (_db.get_setting("server_url") or "").strip()
                if url:
                    import urllib.parse as _up
                    host = (_up.urlparse(url).hostname or "").strip()
            # The classic 227 answer can only do IPv4 (four numbers).
            if _ok(host) and host.count(".") == 3 and host.replace(".", "").isdigit():
                return host
        except Exception:
            pass

        try:
            sockname = self.writer.get_extra_info("sockname")
            if sockname and _ok(str(sockname[0])):
                return str(sockname[0])
        except Exception:
            pass

        host = (self.host or "").strip()
        if _ok(host):
            return host
        return "127.0.0.1"

    async def cmd_EPSV(self, arg: str):
        port = await self._open_pasv()
        await self.send(f"229 Passivmodus (|||{port}|)")

    def _line(self, e: dict) -> str:
        """One line in UNIX format - all FTP programs understand it."""
        perm = "drwxr-xr-x" if e["is_dir"] else "-rw-r--r--"
        size = 0 if e["is_dir"] else e["size"]
        ts = e.get("mtime") or 0
        try:
            dt = datetime.fromtimestamp(ts / 1000 if ts > 10_000_000_000 else ts,
                                        tz=timezone.utc)
            stamp = dt.strftime("%b %d %H:%M")
        except Exception:
            stamp = "Jan 01 00:00"
        return f"{perm} 1 rmm rmm {size:>12} {stamp} {e['name']}"

    async def _send_data(self, payload: bytes):
        r, w, _first = await self._data()
        try:
            w.write(payload)
            await w.drain()
        finally:
            w.close()
            await self._close_pasv()

    async def cmd_LIST(self, arg: str):
        path = self._abs(arg if arg and not arg.startswith("-") else "")
        entries = await self._entries(path)
        await self.send("150 Directory listing follows.")
        body = "\r\n".join(self._line(e) for e in entries)
        await self._send_data((body + "\r\n").encode(ENCODING, "replace") if body else b"")
        await self.send("226 Transfer complete.")

    async def cmd_NLST(self, arg: str):
        path = self._abs(arg if arg and not arg.startswith("-") else "")
        entries = await self._entries(path)
        await self.send("150 Directory listing follows.")
        body = "\r\n".join(e["name"] for e in entries)
        await self._send_data((body + "\r\n").encode(ENCODING, "replace") if body else b"")
        await self.send("226 Transfer complete.")

    # ---------------- commands: files ----------------

    def _need_write(self, section: str) -> None:
        from rmm_mod_relay import relay_storage as _rs
        if not _rs.may_write(self.user, section):
            raise PermissionError(f"Writing into '{section}' not allowed")

    async def cmd_RETR(self, arg: str):
        vpath = self._abs(arg)
        section, sub = self._server_path(vpath)
        if section:
            from rmm_mod_relay import relay_storage as _rs
            payload = _rs.read(section, sub, user=self.user)
            await self.send("150 Sending file.")
            await self._send_data(payload)
            self._log("download", f"{section}:/{'/'.join(sub)} ({len(payload)} Bytes)")
            await self.send("226 Transfer complete.")
            return
        client_id, real = await self._real(vpath)
        await self.send("150 Sending file.")
        res = await request_fs_read(client_id, real)
        import base64
        data = res.get("data") or ""
        payload = base64.b64decode(data) if isinstance(data, str) else bytes(data)
        await self._send_data(payload)
        self._log("download", f"{client_id}:{real} ({len(payload)} Bytes)")
        await self.send("226 Transfer complete.")

    async def cmd_STOR(self, arg: str):
        vpath = self._abs(arg)
        section, sub = self._server_path(vpath)
        if section:
            self._need_write(section)
        client_id = real = None
        if not section:
            client_id, real = await self._real(vpath)
        await self.send("150 Ready for the data.")
        r, w, first = await self._data()
        try:
            # 'first' are bytes the switch had already read.
            chunks = [first] if first else []
            while True:
                chunk = await r.read(65536)
                if not chunk:
                    break
                chunks.append(chunk)
        finally:
            w.close()
            await self._close_pasv()
        import base64
        payload = b"".join(chunks)
        if section:
            from rmm_mod_relay import relay_storage as _rs
            _rs.write(section, sub, payload, user=self.user)
            self._log("upload", f"{section}:/{'/'.join(sub)} ({len(payload)} Bytes)")
            await self.send("226 Transfer complete.")
            return
        await request_fs_op(client_id, "fs_write",
                            {"path": real,
                             "data": base64.b64encode(payload).decode()})
        self._log("upload", f"{client_id}:{real} ({len(payload)} Bytes)")
        await self.send("226 Transfer complete.")

    async def cmd_SIZE(self, arg: str):
        vpath = self._abs(arg)
        parent = vpath.rsplit("/", 1)[0] or "/"
        name = vpath.rsplit("/", 1)[-1]
        for e in await self._entries(parent):
            if e["name"] == name and not e["is_dir"]:
                await self.send(f"213 {e['size']}")
                return
        await self.send("550 File not found.")

    async def cmd_MDTM(self, arg: str):
        vpath = self._abs(arg)
        parent = vpath.rsplit("/", 1)[0] or "/"
        name = vpath.rsplit("/", 1)[-1]
        for e in await self._entries(parent):
            if e["name"] == name:
                ts = e.get("mtime") or 0
                dt = datetime.fromtimestamp(ts / 1000 if ts > 10_000_000_000 else ts,
                                            tz=timezone.utc)
                await self.send("213 " + dt.strftime("%Y%m%d%H%M%S"))
                return
        await self.send("550 Not found.")

    async def cmd_DELE(self, arg: str):
        vpath = self._abs(arg)
        section, sub = self._server_path(vpath)
        if section:
            from rmm_mod_relay import relay_storage as _rs
            self._need_write(section)
            _rs.delete(section, sub, user=self.user)
            self._log("delete", f"{section}:/{'/'.join(sub)}")
            await self.send("250 Deleted.")
            return
        client_id, real = await self._real(vpath)
        await request_fs_op(client_id, "fs_delete", {"path": real})
        self._log("delete", f"{client_id}:{real}")
        await self.send("250 Deleted.")

    async def cmd_MKD(self, arg: str):
        vpath = self._abs(arg)
        section, sub = self._server_path(vpath)
        if section:
            from rmm_mod_relay import relay_storage as _rs
            self._need_write(section)
            _rs.mkdir(section, sub, user=self.user)
            await self.send(f'257 "{arg}" created.')
            return
        client_id, real = await self._real(vpath)
        await request_fs_op(client_id, "fs_mkdir", {"path": real})
        await self.send(f'257 "{arg}" created.')

    async def cmd_RMD(self, arg: str):
        vpath = self._abs(arg)
        section, sub = self._server_path(vpath)
        if section:
            from rmm_mod_relay import relay_storage as _rs
            self._need_write(section)
            _rs.delete(section, sub, user=self.user)
            await self.send("250 Deleted.")
            return
        client_id, real = await self._real(vpath)
        await request_fs_op(client_id, "fs_delete", {"path": real})
        await self.send("250 Deleted.")

    async def cmd_RNFR(self, arg: str):
        self.rename_from = self._abs(arg)
        await self.send("350 Ready for the target.")

    async def cmd_RNTO(self, arg: str):
        if not self.rename_from:
            await self.send("503 Send RNFR first.")
            return
        src_section, src_sub = self._server_path(self.rename_from)
        dst_section, dst_sub = self._server_path(self._abs(arg))
        if src_section or dst_section:
            if src_section != dst_section:
                self.rename_from = None
                await self.send("550 Only possible within the same folder.")
                return
            from rmm_mod_relay import relay_storage as _rs
            self._need_write(src_section)
            _rs.move(src_section, src_sub, dst_sub, user=self.user)
            self.rename_from = None
            await self.send("250 Renamed.")
            return
        client_id, src = await self._real(self.rename_from)
        _, dst = await self._real(self._abs(arg))
        self.rename_from = None
        await request_fs_op(client_id, "fs_move", {"src": src, "dst": dst})
        await self.send("250 Renamed.")


# ==========================================================================
# Entry point for the switch
# ==========================================================================

async def handle_connection(reader: asyncio.StreamReader,
                            writer: asyncio.StreamWriter,
                            advertise_host: str = "127.0.0.1",
                            advertise_port: int = 0) -> None:
    """Called by front_door.py when an FTP connection was detected.
    'advertise_port' is the port we name to the client for the data connection
    - the same the dashboard runs on."""
    session = FTPSession(reader, writer, advertise_host, advertise_port)
    await session.run()
