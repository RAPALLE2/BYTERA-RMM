"""
sftp_relay.py
-------------
SFTP access to the client files - the alternative to FTP, with the same
content as the WebDAV relay.

Why this works after all
-------------------------
It used to say: SFTP does not fit on the same port. That is true as long as FTP
runs there too. Both are "server-first": after the connection is established
the server speaks first, the client waits silently. Two such protocols
cannot be told apart at the start of a connection.

With a switch that allows exactly ONE of the two, the problem
disappears: the switch (front_door.py) then knows whom to call on silence.
Therefore the setting is deliberately a choice (off / FTP / SFTP) and not a
pair of checkboxes - so the case "both at once" cannot arise at all.

Technique
-------
SFTP is a sub channel of SSH. `paramiko` takes care of the SSH part; on top of it
sits a small layer here that hands file access on to the agent
- the same calls as WebDAV and FTP.

Without paramiko SFTP cannot be switched on; the UI then says
what to do. FTP is not affected.
"""

from __future__ import annotations

import asyncio
import base64
import io
import os
import stat
import threading
import time

from app import db

HOST_KEY_SETTING = "relay_sftp_host_key"


def available() -> tuple[bool, str]:
    """Is paramiko there? Otherwise return the reason."""
    try:
        import paramiko  # noqa: F401
        return True, ""
    except ImportError:
        return False, ("The package 'paramiko' is missing. It is needed for the SSH part "
                       "of SFTP: pip install paramiko")


def _host_key():
    """
    The server key by which clients recognize the server.

    It is created once and stored in the settings. That is important:
    a new key on every start would trigger the warning
    "REMOTE HOST IDENTIFICATION HAS CHANGED" on all clients - and exactly this warning
    should mean something.
    """
    import paramiko
    stored = db.get_setting(HOST_KEY_SETTING)
    if stored:
        try:
            return paramiko.RSAKey(file_obj=io.StringIO(stored))
        except Exception:
            pass          # unusable -> create a new one
    key = paramiko.RSAKey.generate(3072)
    buf = io.StringIO()
    key.write_private_key(buf)
    db.set_setting(HOST_KEY_SETTING, buf.getvalue())
    return key


# ==========================================================================
# Access to the client files (as with FTP, just different packaging)
# ==========================================================================

class _Files:
    """
    Translates SFTP paths into agent calls.

    Runs in its own thread (paramiko is synchronous), the agent calls
    are asynchronous though. Therefore they are scheduled on the backend's event loop
    and the result is awaited.
    """

    def __init__(self, user, loop: asyncio.AbstractEventLoop):
        self.user = user
        self.loop = loop

    def _run(self, coro, timeout: float = 30.0):
        fut = asyncio.run_coroutine_threadsafe(coro, self.loop)
        return fut.result(timeout)

    # ---- server-owned folders (storage / deployment) -------------------
    def _server(self, vpath: str):
        """(section, rest path) or (None, None) if it is a client path."""
        from rmm_mod_relay import relay_storage as _rs
        parts = [p for p in vpath.split("/") if p]
        if not parts:
            return None, None
        section = _rs.section_of(parts[0])
        return (section, parts[1:]) if section else (None, None)

    def _need_write(self, section: str) -> None:
        from rmm_mod_relay import relay_storage as _rs
        if not _rs.may_write(self.user, section):
            raise PermissionError(f"Writing into '{section}' not allowed")

    def listdir(self, vpath: str) -> list[dict]:
        from rmm_mod_relay import relay_routes as rr
        from app.sockets import request_fs_list
        from rmm_mod_relay import relay_storage as _rs

        parts = [p for p in vpath.split("/") if p]
        if not parts:
            names = rr._client_display_names(rr._relay_clients(self.user))
            return ([{"name": n, "is_dir": True, "size": 0, "mtime": 0}
                     for n in _rs.display_names()]
                    + [{"name": n, "is_dir": True, "size": 0, "mtime": 0}
                       for n in sorted(names)])

        section, sub = self._server(vpath)
        if section:
            if not _rs.may_read(self.user):
                raise PermissionError("No access to the relay")
            return _rs.listdir(section, sub, user=self.user)

        client_id, err = rr._resolve_client_segment(parts[0], self.user)
        if not client_id:
            raise PermissionError(err or "Unknown client")
        real, drives = self._run(rr._resolve_real_path(client_id, parts[1:]))
        if real is None:
            return [{"name": d.get("name") or d.get("letter", "C"), "is_dir": True,
                     "size": 0, "mtime": 0} for d in (drives or [])]
        raw = self._run(request_fs_list(client_id, real))
        return [{"name": e.get("name", ""),
                 "is_dir": bool(e.get("is_dir") or e.get("dir")),
                 "size": int(e.get("size") or 0),
                 "mtime": int(e.get("mtime") or 0)} for e in raw]

    def real(self, vpath: str) -> tuple[str, str]:
        from rmm_mod_relay import relay_routes as rr
        parts = [p for p in vpath.split("/") if p]
        if not parts:
            raise PermissionError("Not possible on this level")
        client_id, err = rr._resolve_client_segment(parts[0], self.user)
        if not client_id:
            raise PermissionError(err or "Unknown client")
        real, _ = self._run(rr._resolve_real_path(client_id, parts[1:]))
        if real is None:
            raise PermissionError("Please choose a drive first")
        return client_id, real

    def read(self, vpath: str) -> bytes:
        from app.sockets import request_fs_read
        section, sub = self._server(vpath)
        if section:
            from rmm_mod_relay import relay_storage as _rs
            return _rs.read(section, sub, user=self.user)
        client_id, real = self.real(vpath)
        res = self._run(request_fs_read(client_id, real), timeout=120)
        data = res.get("data") or ""
        return base64.b64decode(data) if isinstance(data, str) else bytes(data)

    def write(self, vpath: str, payload: bytes) -> None:
        from app.sockets import request_fs_op
        section, sub = self._server(vpath)
        if section:
            from rmm_mod_relay import relay_storage as _rs
            self._need_write(section)
            _rs.write(section, sub, payload, user=self.user)
            return
        client_id, real = self.real(vpath)
        self._run(request_fs_op(client_id, "fs_write",
                                {"path": real,
                                 "data": base64.b64encode(payload).decode()}),
                  timeout=120)

    def op(self, event: str, vpath: str, extra: dict | None = None) -> None:
        from app.sockets import request_fs_op
        section, sub = self._server(vpath)
        if section:
            from rmm_mod_relay import relay_storage as _rs
            self._need_write(section)
            if event == "fs_mkdir":
                _rs.mkdir(section, sub, user=self.user)
            elif event == "fs_delete":
                _rs.delete(section, sub, user=self.user)
            elif event == "fs_move":
                dst_section, dst_sub = self._server((extra or {}).get("dst", ""))
                if dst_section != section:
                    raise PermissionError("Only possible within the same folder")
                _rs.move(section, sub, dst_sub, user=self.user)
            return
        client_id, real = self.real(vpath)
        data = {"path": real}
        data.update(extra or {})
        self._run(request_fs_op(client_id, event, data))


def _attrs(entry: dict):
    """Bring a directory entry into the form SFTP expects."""
    import paramiko
    a = paramiko.SFTPAttributes()
    a.filename = entry["name"]
    a.st_size = 0 if entry["is_dir"] else entry["size"]
    ts = entry.get("mtime") or 0
    a.st_mtime = int(ts / 1000 if ts > 10_000_000_000 else ts)
    a.st_mode = (stat.S_IFDIR | 0o755) if entry["is_dir"] else (stat.S_IFREG | 0o644)
    return a


def _build_classes():
    """
    Build the paramiko classes only when needed - so this module
    can be imported even if paramiko is not installed at all.
    """
    import paramiko

    class Server(paramiko.ServerInterface):
        def __init__(self):
            self.user = None

        def check_auth_password(self, username, password):
            from rmm_mod_relay.ftp_relay import _authenticate
            from app.auth import user_has_permission
            user = _authenticate(username, password)
            if not user:
                db.add_audit_entry(username, "relay.sftp.login_failed")
                time.sleep(1.0)
                return paramiko.AUTH_FAILED
            if not user_has_permission(user, "use_relay"):
                return paramiko.AUTH_FAILED
            self.user = user
            db.add_audit_entry(user["username"], "relay.sftp.login")
            return paramiko.AUTH_SUCCESSFUL

        def get_allowed_auths(self, username):
            return "password"

        def check_channel_request(self, kind, chanid):
            return (paramiko.OPEN_SUCCEEDED if kind == "session"
                    else paramiko.OPEN_FAILED_ADMINISTRATIVELY_PROHIBITED)

    class Handle(paramiko.SFTPHandle):
        """An opened file. It is always read and written as a whole."""

        def __init__(self, files: _Files, path: str, writing: bool):
            super().__init__()
            self.files = files
            self.path = path
            self.writing = writing
            self.buf = bytearray() if writing else files.read(path)

        def read(self, offset, length):
            return bytes(self.buf[offset:offset + length])

        def write(self, offset, data):
            if len(self.buf) < offset:
                self.buf.extend(b"\0" * (offset - len(self.buf)))
            self.buf[offset:offset + len(data)] = data
            return paramiko.SFTP_OK

        def close(self):
            if self.writing:
                try:
                    self.files.write(self.path, bytes(self.buf))
                except Exception:
                    pass
            return paramiko.SFTP_OK

    class SFTP(paramiko.SFTPServerInterface):
        def __init__(self, server, *args, **kwargs):
            super().__init__(server, *args, **kwargs)
            self.files = _Files(server.user, kwargs.get("loop") or _LOOP[0])

        # --- helper: translate errors into SFTP codes ---
        def _fail(self, e):
            if isinstance(e, PermissionError):
                return paramiko.SFTP_PERMISSION_DENIED
            return paramiko.SFTP_FAILURE

        def list_folder(self, path):
            try:
                return [_attrs(e) for e in self.files.listdir(path)]
            except Exception as e:
                return self._fail(e)

        def stat(self, path):
            try:
                parts = [p for p in path.split("/") if p]
                if not parts:
                    return _attrs({"name": "/", "is_dir": True, "size": 0, "mtime": 0})
                parent = "/" + "/".join(parts[:-1])
                for e in self.files.listdir(parent):
                    if e["name"] == parts[-1]:
                        return _attrs(e)
                return paramiko.SFTP_NO_SUCH_FILE
            except Exception as e:
                return self._fail(e)

        lstat = stat

        def open(self, path, flags, attr):
            try:
                writing = bool(flags & (os.O_WRONLY | os.O_RDWR | os.O_CREAT))
                return Handle(self.files, path, writing)
            except Exception as e:
                return self._fail(e)

        def remove(self, path):
            try:
                self.files.op("fs_delete", path)
                return paramiko.SFTP_OK
            except Exception as e:
                return self._fail(e)

        def rmdir(self, path):
            return self.remove(path)

        def mkdir(self, path, attr):
            try:
                self.files.op("fs_mkdir", path)
                return paramiko.SFTP_OK
            except Exception as e:
                return self._fail(e)

        def rename(self, oldpath, newpath):
            try:
                # Server folders (storage/deployment) go through the local
                # storage, not through the agent.
                section, _ = self.files._server(oldpath)
                if section:
                    self.files.op("fs_move", oldpath, {"dst": newpath})
                    return paramiko.SFTP_OK
                client_id, src = self.files.real(oldpath)
                _, dst = self.files.real(newpath)
                from app.sockets import request_fs_op
                self.files._run(request_fs_op(client_id, "fs_move",
                                              {"src": src, "dst": dst}))
                return paramiko.SFTP_OK
            except Exception as e:
                return self._fail(e)

    return Server, SFTP


# Event loop of the backend - the threads need it for the agent calls.
_LOOP: list = [None]


def set_loop(loop: asyncio.AbstractEventLoop) -> None:
    _LOOP[0] = loop


# ==========================================================================
# Entry point for the switch
# ==========================================================================

def handle_socket(sock) -> None:
    """
    Serves an SFTP connection on an already accepted socket.
    Runs in its own thread because paramiko works blocking.
    """
    import paramiko
    Server, SFTP = _build_classes()

    transport = paramiko.Transport(sock)
    try:
        transport.add_server_key(_host_key())
        transport.set_subsystem_handler("sftp", paramiko.SFTPServer, SFTP)
        server = Server()
        transport.start_server(server=server)
        chan = transport.accept(30)
        if chan is None:
            return
        # As long as the connection stands, paramiko works in the background.
        while transport.is_active():
            time.sleep(1)
    except Exception as e:
        print(f"[sftp] connection ended: {e}")
    finally:
        try:
            transport.close()
        except Exception:
            pass


def serve_in_thread(sock) -> None:
    threading.Thread(target=handle_socket, args=(sock,), daemon=True).start()
