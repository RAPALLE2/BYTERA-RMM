"""
front_door.py
-------------
A small switch in front of the dashboard, so HTTP and FTP share port 4000.

How do you tell the two apart?
---------------------------------
By how they talk right after the connection is established:

  * HTTP: the CLIENT speaks first ("GET / HTTP/1.1 …").
  * FTP:  the SERVER speaks first ("220 …") - the client waits silently.

The switch accepts the connection and listens briefly (default: 400 ms).
If data arrives it is HTTP and the connection is passed on unchanged to the dashboard,
which listens internally on its own port. If nothing arrives,
the FTP server takes over.

Third case: FTP DATA connections
-----------------------------------
FTP transfers files over a second connection. Previously the server opened
ports from a fixed range for that, which had to be opened in the firewall.
That is gone: before every transfer the FTP session announces that
a connection from a certain IP is about to come (ftp_relay.arm_data).
The switch recognizes it by that and hands it through as a data connection.
Safeguard against mix-ups: if the first bytes look like an HTTP request,
HTTP always wins. So everything - dashboard, FTP control and
FTP data - runs over a single port.

Exactly therefore SFTP does NOT work here in addition: SSH is server-first too,
and two server-first protocols cannot be told apart at the start of a
connection.

If FTP access is switched off, this switch is not started at all
- the dashboard then listens directly on port 4000 as usual.
That is intended: what does not run cannot break anything.
"""

from __future__ import annotations

import asyncio

PEEK_TIMEOUT = 0.4          # seconds we wait for the client
CHUNK = 65536

# Detection of an HTTP request: method, path, protocol version, line break.
# Needed to separate an FTP DATA connection (which comes from the same IP and
# starts sending right away on uploads) from a real HTTP request.
import re as _re
_HTTP_RE = _re.compile(rb"^[A-Z]{3,10} \S+ HTTP/1\.[01]\r\n")

# Diagnosis for the UI: is the switch running in THIS process? Without it
# nobody accepts FTP/SFTP connections - then only a restart
# of the backend helps (the switch is only built up/torn down at start).
STATUS = {"active": False, "port": None, "error": ""}


def _looks_like_http(first: bytes) -> bool:
    return bool(_HTTP_RE.match(first or b""))


async def _pipe(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    """Pass data through in one direction until the end."""
    try:
        while True:
            data = await reader.read(CHUNK)
            if not data:
                break
            writer.write(data)
            await writer.drain()
    except Exception:
        pass
    finally:
        try:
            writer.close()
        except Exception:
            pass


async def _proxy_http(reader: asyncio.StreamReader, writer: asyncio.StreamWriter,
                      first: bytes, upstream_host: str, upstream_port: int,
                      peer_ip: str = "") -> None:
    """
    Hand an HTTP connection on to the dashboard.

    The real client address is lost in the process (from the dashboard's view
    everything comes from 127.0.0.1). So that login log and block lists stay
    right, an X-Forwarded-For header is inserted on the first request -
    uvicorn evaluates it with --proxy-headers.
    """
    try:
        up_r, up_w = await asyncio.open_connection(upstream_host, upstream_port)
    except Exception:
        writer.close()
        return

    if peer_ip and b"\r\n" in first and b"x-forwarded-for" not in first.lower():
        head, sep, rest = first.partition(b"\r\n")
        first = head + sep + f"X-Forwarded-For: {peer_ip}\r\n".encode() + rest

    up_w.write(first)
    try:
        await up_w.drain()
    except Exception:
        pass

    await asyncio.gather(_pipe(reader, up_w), _pipe(up_r, writer))


def start(listen_host: str, listen_port: int,
          upstream_host: str, upstream_port: int,
          advertise_host: str = "127.0.0.1") -> asyncio.AbstractServer:
    """
    Starts the switch. Returns a coroutine that has to run in its own
    event loop (see run.py).
    """
    async def handle(reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
        peer_ip = ""
        try:
            info = writer.get_extra_info("peername")
            if info:
                peer_ip = info[0]
        except Exception:
            pass

        # Is an FTP data connection from this IP currently awaited? Then we only
        # listen very briefly - on downloads the client sends nothing at all
        # and should not wait for the full time window needlessly.
        pending = False
        try:
            from rmm_mod_relay import ftp_relay
            # Pure memory lookup (no database access): entries only exist
            # while an FTP session has announced a
            # transfer.
            pending = ftp_relay.has_pending(peer_ip)
        except Exception:
            pending = False

        try:
            first = await asyncio.wait_for(reader.read(CHUNK),
                                           0.05 if pending else PEEK_TIMEOUT)
        except asyncio.TimeoutError:
            first = b""
        except Exception:
            writer.close()
            return

        # Hand through an announced data connection - unless the first bytes
        # are clearly an HTTP request, then HTTP wins.
        # This way FTP no longer needs an own port range.
        if pending and not _looks_like_http(first):
            try:
                from rmm_mod_relay import ftp_relay as _fr
                if _fr.deliver_data(peer_ip, reader, writer, first):
                    return
            except Exception:
                pass

        if first:
            # The client started -> HTTP (or WebSocket setup).
            await _proxy_http(reader, writer, first,
                              upstream_host, upstream_port, peer_ip)
        else:
            # Silence -> the client waits for a greeting. Who that is, the
            # setting says: FTP or SFTP. Both at once cannot
            # exist - they would not be distinguishable here.
            from rmm_mod_relay import ftp_relay
            if ftp_relay.mode() == "sftp":
                from rmm_mod_relay import sftp_relay
                sock = writer.get_extra_info("socket")
                if sock is None:
                    writer.close()
                    return
                # paramiko needs its own blocking socket.
                # asyncio must not touch it afterwards.
                try:
                    dup = sock.dup()
                    dup.setblocking(True)
                finally:
                    writer.transport.abort()
                sftp_relay.serve_in_thread(dup)
            else:
                await ftp_relay.handle_connection(reader, writer, advertise_host,
                                                  listen_port)

    return asyncio.start_server(handle, listen_host, listen_port)


async def serve_forever(listen_host: str, listen_port: int,
                        upstream_host: str, upstream_port: int,
                        advertise_host: str = "127.0.0.1") -> None:
    server = await start(listen_host, listen_port, upstream_host, upstream_port,
                         advertise_host)
    STATUS["active"] = True
    STATUS["port"] = listen_port
    STATUS["error"] = ""
    addr = ", ".join(str(s.getsockname()) for s in server.sockets or [])
    print(f"[front-door] HTTP + FTP on {addr} "
          f"(dashboard internally on {upstream_host}:{upstream_port})")
    async with server:
        await server.serve_forever()
