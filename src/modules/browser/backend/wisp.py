# wisp.py (module "browser") - Wisp server: the ONLY thing the backend does for a page
# ---------------------------------------------------------------------------------------
# The browser runs completely in the dashboard (Scramjet, service worker + iframe).
# HTTP, TLS, cookies, JavaScript and rendering happen in the user's own browser; TLS
# is end to end (epoxy-tls in WebAssembly), so the backend never sees page content
# in clear text. What it gets is raw TCP over ONE WebSocket per browser origin,
# multiplexed with the Wisp protocol (v1):
#
#   packet  = [type u8][stream id u32 LE][payload]
#   CONNECT 0x01  [stream type u8 (1=TCP, 2=UDP)][port u16 LE][hostname utf-8]
#   DATA    0x02  raw bytes
#   CONTINUE0x03  [buffer remaining u32 LE]   (flow control, server -> client)
#   CLOSE   0x04  [reason u8]
#
# Each TCP stream is opened exactly like the old SOCKS exits (netsel router):
#   direct      from the RMM server (loopback / link-local / metadata blocked)
#   via agent   app/agent_streams -> the agent connects in ITS network (VPN module
#               "Backend <-> Agent" link): internal pages, nas.local, 10.x … work
#               without WireGuard on the server.
# The permission is checked again for EVERY stream (link deleted -> blocked at once).
from __future__ import annotations

import asyncio
import socket
import struct
import time

from . import netsel
from .socks import _blocked_ip, _resolve_direct

CONNECT, DATA, CONTINUE, CLOSE = 1, 2, 3, 4
BUFFER = 128                 # packets a client may send per stream before it must wait
CONTINUE_EVERY = 32          # after this many processed packets the window is reopened

R_VOLUNTARY, R_NETERR = 0x02, 0x03
R_INVALID, R_UNREACHABLE, R_TIMEOUT, R_REFUSED, R_BLOCKED = 0x41, 0x42, 0x43, 0x44, 0x48

MAX_STREAMS = 512
DRAIN_RATE = 4 * 1024 * 1024  # bytes/s a client reads at least (see _down)

# small live statistics for the admin (status route)
SESSIONS: set = set()        # open WispSession objects (for "Restart browser")
STATS = {"sessions": 0, "streams": 0, "opened": 0, "blocked": 0, "errors": [], "bytes_up": 0, "bytes_down": 0}


def _note(msg: str) -> None:
    STATS["errors"] = (STATS["errors"] + [f"{time.strftime('%H:%M:%S')} {msg}"])[-30:]


def _pkt(kind: int, sid: int, payload: bytes = b"") -> bytes:
    return struct.pack("<BI", kind, sid) + payload


class _Stream:
    __slots__ = ("sid", "queue", "task", "write", "close", "seen", "closed")

    def __init__(self, sid: int):
        self.sid = sid
        self.queue: asyncio.Queue = asyncio.Queue()
        self.task: asyncio.Task | None = None
        self.write = None            # async fn(bytes)
        self.close = None            # async fn()
        self.seen = 0
        self.closed = False


class WispSession:
    """One WebSocket (= one browser origin of one user) with many TCP streams."""

    def __init__(self, ws, user: dict, network: str):
        self.ws = ws
        self.user = user
        self.network = network or "direct"
        self.router = netsel.make_router(user, self.network)
        self.streams: dict[int, _Stream] = {}
        self.send_lock = asyncio.Lock()
        self.alive = True

    async def send(self, data: bytes) -> None:
        if not self.alive:
            return
        async with self.send_lock:
            try:
                await self.ws.send_bytes(data)
            except Exception:
                # the socket is broken: close it, otherwise run() keeps waiting in
                # receive() and the browser keeps using a dead connection (every
                # page then fails until the backend restarts)
                self.alive = False
                try:
                    await self.ws.close()
                except Exception:
                    pass

    async def close_stream(self, sid: int, reason: int, notify: bool = True) -> None:
        s = self.streams.pop(sid, None)
        if not s or s.closed:
            return
        s.closed = True
        STATS["streams"] = max(0, STATS["streams"] - 1)
        try:
            s.queue.put_nowait(None)
        except Exception:
            pass
        if s.close:
            try:
                await s.close()
            except Exception:
                pass
        if notify:
            await self.send(_pkt(CLOSE, sid, bytes([reason])))

    # ------------------------------------------------------------ main loop
    async def run(self) -> None:
        STATS["sessions"] += 1
        SESSIONS.add(self)
        try:
            await self.send(_pkt(CONTINUE, 0, struct.pack("<I", BUFFER)))
            while self.alive:
                msg = await self.ws.receive()
                if msg.get("type") == "websocket.disconnect":
                    break
                data = msg.get("bytes")
                if data is None:
                    continue                       # text frames are not part of Wisp
                if len(data) < 5:
                    continue
                kind, sid = struct.unpack_from("<BI", data)
                body = data[5:]
                if kind == CONNECT:
                    await self._connect(sid, body)
                elif kind == DATA:
                    s = self.streams.get(sid)
                    if s and not s.closed:
                        s.queue.put_nowait(body)
                elif kind == CLOSE:
                    await self.close_stream(sid, R_VOLUNTARY, notify=False)
        finally:
            self.alive = False
            SESSIONS.discard(self)
            STATS["sessions"] = max(0, STATS["sessions"] - 1)
            for sid in list(self.streams):
                await self.close_stream(sid, R_VOLUNTARY, notify=False)

    async def _connect(self, sid: int, body: bytes) -> None:
        if len(body) < 3 or sid in self.streams:
            await self.send(_pkt(CLOSE, sid, bytes([R_INVALID])))
            return
        stype, port = struct.unpack_from("<BH", body)
        host = body[3:].decode("utf-8", "replace").strip().strip("[]")
        if stype != 1 or not host or not port:       # TCP only (no UDP extension)
            await self.send(_pkt(CLOSE, sid, bytes([R_INVALID])))
            return
        if len(self.streams) >= MAX_STREAMS:
            await self.send(_pkt(CLOSE, sid, bytes([R_REFUSED])))
            return
        s = _Stream(sid)
        self.streams[sid] = s
        STATS["streams"] += 1
        s.task = asyncio.create_task(self._stream(s, host, port))

    # ------------------------------------------------------------ one TCP stream
    async def _stream(self, s: _Stream, host: str, port: int) -> None:
        try:
            kind, ref = await self.router(host, port)
        except Exception as e:
            kind, ref = "block", str(e)
        if kind == "block":
            STATS["blocked"] += 1
            _note(f"{host}:{port} blocked ({ref})")
            await self.close_stream(s.sid, R_BLOCKED)
            return
        try:
            if kind == "agent":
                await self._open_agent(s, ref, host, port)
            else:
                await self._open_direct(s, host, port, local=(kind == "direct-local"))
        except _WispFail as e:
            _note(f"{host}:{port} {e.text}")
            await self.close_stream(s.sid, e.reason)
            return
        except Exception as e:
            _note(f"{host}:{port} {e}")
            await self.close_stream(s.sid, R_NETERR)
            return
        STATS["opened"] += 1
        await self._pump_up(s)

    async def _pump_up(self, s: _Stream) -> None:
        """client -> target, with Wisp flow control (CONTINUE)."""
        try:
            while not s.closed:
                data = await s.queue.get()
                if data is None:
                    break
                await s.write(data)
                STATS["bytes_up"] += len(data)
                s.seen += 1
                if s.seen >= CONTINUE_EVERY:
                    s.seen = 0
                    await self.send(_pkt(CONTINUE, s.sid, struct.pack("<I", BUFFER)))
        except Exception:
            await self.close_stream(s.sid, R_NETERR)

    async def _down(self, s: _Stream, read) -> None:
        """target -> client."""
        total, t0 = 0, time.monotonic()
        try:
            while not s.closed:
                data = await read()
                if not data:
                    break
                STATS["bytes_down"] += len(data)
                total += len(data)
                await self.send(_pkt(DATA, s.sid, data))
                if not self.alive:
                    break
        except Exception:
            pass
        # The client (epoxy) throws away what it has not read yet as soon as CLOSE arrives.
        # A server that hangs up right after the last byte (HTTP/1.0, "Connection: close")
        # therefore cut downloads off: give the client time to read, depending on the size.
        backlog = total - max(0.0, time.monotonic() - t0) * DRAIN_RATE / 4
        if self.alive and not s.closed and total:
            await asyncio.sleep(min(20.0, 0.05 + max(0.0, backlog) / DRAIN_RATE))
        await self.close_stream(s.sid, R_VOLUNTARY)

    async def _open_direct(self, s: _Stream, host: str, port: int, local: bool = False) -> None:
        try:
            ips = await asyncio.wait_for(_resolve_direct(host, port), timeout=10)
        except Exception as e:
            raise _WispFail(R_UNREACHABLE, f"DNS: {e}")
        ips = [ip for ip in ips if not _blocked_ip(ip, allow_loopback=local)]
        if not ips:
            STATS["blocked"] += 1
            raise _WispFail(R_BLOCKED, "address of the server itself")
        last = None
        for ip in ips:
            try:
                r, w = await asyncio.wait_for(asyncio.open_connection(ip, port), timeout=15)
                break
            except asyncio.TimeoutError as e:
                last = e
            except OSError as e:
                last = e
        else:
            if isinstance(last, asyncio.TimeoutError):
                raise _WispFail(R_TIMEOUT, "timeout")
            if isinstance(last, ConnectionRefusedError):
                raise _WispFail(R_REFUSED, "refused")
            raise _WispFail(R_UNREACHABLE, str(last))
        try:
            sock = w.get_extra_info("socket")
            if sock is not None:
                sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except Exception:
            pass

        async def write(data: bytes) -> None:
            w.write(data)
            await w.drain()

        async def close() -> None:
            try:
                w.close()
            except Exception:
                pass
        s.write, s.close = write, close
        asyncio.create_task(self._down(s, lambda: r.read(65536)))

    async def _open_agent(self, s: _Stream, client_id: str, host: str, port: int) -> None:
        from app import agent_streams
        try:
            st = await agent_streams.open_stream(client_id, host, port, tag="browser")
        except Exception as e:
            raise _WispFail(R_UNREACHABLE, f"via agent: {e}")
        s.write, s.close = st.write, st.close
        asyncio.create_task(self._down(s, st.read))


class _WispFail(Exception):
    def __init__(self, reason: int, text: str):
        super().__init__(text)
        self.reason = reason
        self.text = text


async def close_user(uid: str) -> int:
    """Close every Wisp connection of a user ("Restart browser"); returns the count."""
    n = 0
    for sess in list(SESSIONS):
        if str(sess.user.get("id")) != str(uid):
            continue
        sess.alive = False
        try:
            await sess.ws.close(code=1012, reason="browser restart")
        except Exception:
            pass
        n += 1
    return n


def stats() -> dict:
    return {k: (list(v) if isinstance(v, list) else v) for k, v in STATS.items()}
