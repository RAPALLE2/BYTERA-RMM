# tui_cmd.py (module "console") - the "tui" command: full-screen TUI (Textual)
# ---------------------------------------------------------------------------
# Runs tui_app.py as its own process in a pseudo terminal and bridges it to
# the console session - so it works everywhere the console works: over SSH,
# in the dashboard and in the client app. Ctrl+] leaves it at any time.
#
# The TUI gets its data through a socket pair (no network, no port, no
# token in the environment): every request is answered here through the real
# dashboard routes as the signed-in user (apicall.call).
#
# Needs a POSIX backend (Linux/macOS, the Docker image) for the pseudo
# terminal, and the Python package "textual" (installed with the module).

from __future__ import annotations

import asyncio
import json
import os
import shlex
import signal
import socket
import struct
import sys
from pathlib import Path

from app import db

from . import apicall
from .commands import command
from .shell import GREY, RST, CommandError

TUI_SCRIPT = Path(__file__).with_name("tui_app.py")


class PtyApp:
    """A child process in a pseudo terminal - same interface as RemoteShell
    (send / resize / close / wait), so Console.run_remote can drive it."""

    def __init__(self, con):
        self.con = con
        self.pid = 0
        self.master = -1
        self.rpc_sock: socket.socket | None = None
        self.done = asyncio.Event()
        self.next_cmd: str | None = None
        self._tasks: list[asyncio.Task] = []

    async def open(self) -> None:
        import pty
        import termios
        import fcntl
        parent_sock, child_sock = socket.socketpair()
        env = dict(os.environ)
        env.update({"TERM": "xterm-256color", "COLORTERM": "truecolor", "LANG": env.get("LANG") or "C.UTF-8",
                    "RMM_TUI_FD": str(child_sock.fileno()), "RMM_TUI_USER": self.con.user["username"],
                    "TEXTUAL_ANIMATIONS": "none", "PYTHONUNBUFFERED": "1"})
        env.pop("TEXTUAL", None)
        pid, master = pty.fork()
        if pid == 0:                                        # child
            try:
                os.set_inheritable(child_sock.fileno(), True)
                parent_sock.close()
                # -P: do not put the module folder on sys.path (its file names
                # must not shadow anything the TUI imports).
                flags = ["-P"] if sys.version_info >= (3, 11) else []
                os.chdir("/")
                os.execve(sys.executable, [sys.executable, *flags, str(TUI_SCRIPT)], env)
            finally:
                os._exit(127)
        child_sock.close()
        self.pid, self.master, self.rpc_sock = pid, master, parent_sock
        try:
            fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", self.con.rows, self.con.cols, 0, 0))
        except OSError:
            pass
        os.set_blocking(master, False)
        loop = asyncio.get_running_loop()
        loop.add_reader(master, self._on_output)
        self._tasks.append(asyncio.create_task(self._serve_rpc()))
        self._tasks.append(asyncio.create_task(self._reap()))

    def _on_output(self) -> None:
        try:
            data = os.read(self.master, 65536)
        except BlockingIOError:
            return
        except OSError:
            data = b""
        if not data:
            self._stop_reading()
            return
        self.con.w(data.decode("utf-8", "replace"))

    def _stop_reading(self) -> None:
        try:
            asyncio.get_running_loop().remove_reader(self.master)
        except Exception:
            pass

    async def _serve_rpc(self) -> None:
        reader, writer = await asyncio.open_connection(sock=self.rpc_sock, limit=16 * 1024 * 1024)

        async def answer(msg: dict) -> None:
            rid = msg.get("id")
            try:
                data = await apicall.call(self.con.user, str(msg.get("m") or "GET"), str(msg.get("p") or ""),
                                          msg.get("q") or None, msg.get("b"), self.con.ip)
                out = {"id": rid, "s": 200, "d": data}
            except apicall.ApiError as e:
                out = {"id": rid, "s": e.status, "e": str(e)}
            except Exception as e:      # noqa: BLE001
                out = {"id": rid, "s": 500, "e": str(e)}
            try:
                writer.write(json.dumps(out, default=str).encode() + b"\n")
                await writer.drain()
            except Exception:
                pass

        try:
            while True:
                line = await reader.readline()
                if not line:
                    break
                try:
                    msg = json.loads(line)
                except ValueError:
                    continue
                if "next" in msg:
                    self.next_cmd = str(msg["next"])[:500]
                    continue
                asyncio.create_task(answer(msg))     # requests run side by side
        finally:
            try:
                writer.close()
            except Exception:
                pass

    async def _reap(self) -> None:
        while True:
            try:
                pid, _status = os.waitpid(self.pid, os.WNOHANG)
            except ChildProcessError:
                break
            if pid:
                break
            await asyncio.sleep(0.2)
        # Give the last output a moment, then finish.
        await asyncio.sleep(0.1)
        try:
            self._on_output()
        except Exception:
            pass
        self._cleanup()
        self.done.set()

    async def send(self, data: str) -> None:
        try:
            os.write(self.master, data.encode("utf-8", "replace"))
        except OSError:
            pass

    def resize(self, cols: int, rows: int) -> None:
        import fcntl
        import termios
        try:
            fcntl.ioctl(self.master, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
            os.kill(self.pid, signal.SIGWINCH)
        except OSError:
            pass

    def close(self) -> None:
        if self.pid:
            try:
                os.kill(self.pid, signal.SIGTERM)
            except OSError:
                pass
        self.done.set()
        asyncio.get_running_loop().call_later(2.0, self._kill_hard)

    def _kill_hard(self) -> None:
        try:
            os.kill(self.pid, signal.SIGKILL)
        except OSError:
            pass
        self._cleanup()

    def _cleanup(self) -> None:
        self._stop_reading()
        if self.master >= 0:
            try:
                os.close(self.master)
            except OSError:
                pass
            self.master = -1
        if self.rpc_sock is not None:
            try:
                self.rpc_sock.close()
            except OSError:
                pass
        for t in self._tasks:
            if not t.done() and t is not asyncio.current_task():
                t.cancel()

    async def wait(self) -> None:
        await self.done.wait()


def tui_available() -> str:
    """Empty string = usable, otherwise the reason."""
    if os.name != "posix":
        return "the TUI needs a Linux/macOS backend (pseudo terminal) - use the normal console commands"
    try:
        import textual  # noqa: F401
    except Exception:
        return "the Python package 'textual' is missing - re-enable the console module or run: pip install textual"
    return ""


@command("tui-classic", "tui-classic", "Old full-screen dashboard (Textual) - the new one is \"menu\" (also \"tui\")",
         aliases=("dash",), group="General")
async def _tui(con, argv):
    why = tui_available()
    if why:
        raise CommandError(f"TUI not available: {why}")
    if con.cols < 60 or con.rows < 16:
        raise CommandError(f"The terminal is too small for the TUI ({con.cols}×{con.rows}, needs at least 60×16)")
    app = PtyApp(con)
    await app.open()
    db.add_audit_entry(con.user["username"], "console.tui", details=f"via {con.via} {con.ip}")
    # The TUI draws on the alternate screen; leaving restores the console.
    await con.run_remote(app)
    if app.next_cmd:
        # The TUI asked for a follow-up (e.g. "shell <device>" after Enter on a device).
        con.line(f"{GREY}→ {app.next_cmd}{RST}")
        try:
            argv2 = shlex.split(app.next_cmd)
        except ValueError:
            return
        cmd = con.commands.get(argv2[0])
        if cmd and cmd.allowed(con.user):
            await cmd.run(con, argv2[1:])
