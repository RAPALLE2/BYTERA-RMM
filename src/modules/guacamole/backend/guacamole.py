"""
app/guacamole.py
----------------
Full Apache Guacamole support: a WebSocket tunnel between the browser
(guacamole-common-js) and the guacd daemon.

Architecture (as usual with Guacamole):

    Browser (guacamole-common-js, Canvas)
        │  WebSocket  (Guacamole protocol as text)
        ▼
    This backend  (tunnel below)
        │  TCP 4822   (Guacamole protocol)
        ▼
    guacd  ── RDP/VNC/SSH/Telnet ──►  Zielrechner (Client)

guacd itself is a native daemon (C). It is NOT shipped with Python,
but run separately (most easily via Docker):

    docker run --name guacd -d -p 4822:4822 guacamole/guacd

The tunnel here:
  1. Accepts a WebSocket connection from the browser (with a one-time token).
  2. Sets up the TCP connection to guacd and performs the Guacamole handshake
     (select → args → size/audio/video/image → connect → ready).
  3. Then forwards the instruction stream 1:1 in both directions.

Credentials (passwords etc.) do NOT land in the URL: the frontend gets
a short-lived one-time token with an authenticated REST call, which references the
connection parameters on the server. Only this token stands in the
WebSocket-URL.
"""

import asyncio
import codecs
import os
import secrets
import time

# guacd address preferably from the central config; otherwise from the environment with
# default values (so this module also loads without an updated config.py).
try:
    from app.config import GUACD_HOST as _CFG_HOST, GUACD_PORT as _CFG_PORT
except ImportError:
    _CFG_HOST = os.getenv("GUACD_HOST", "127.0.0.1")
    _CFG_PORT = int(os.getenv("GUACD_PORT", "4822"))


def _guacd_target() -> tuple[str, int]:
    """
    Returns (host, port) of the - typically EXTERNALLY hosted - guacd.
    Prefers the values stored in the general settings
    (guacd_host / guacd_port), otherwise the config/environment.
    """
    host, port = _CFG_HOST, _CFG_PORT
    try:
        from app import db
        h = (db.get_setting("guacd_host") or "").strip()
        p = (db.get_setting("guacd_port") or "").strip()
        if h:
            host = h
        if p:
            port = int(p)
    except Exception:
        pass
    return host, port

# ------------------------------------------------------------------
# Token store (connection parameters on the server, single use)
# ------------------------------------------------------------------
_tokens: dict[str, dict] = {}
_TOKEN_TTL = 60  # seconds until an unused token expires


def create_token(protocol: str, params: dict, username: str = "",
                 client_id: str = "", hostname: str = "", record: bool = False) -> str:
    """Creates a one-time token for a Guacamole connection and returns it."""
    _prune_tokens()
    token = secrets.token_urlsafe(24)
    _tokens[token] = {
        "protocol": protocol,
        "params": params,
        "by": username,
        "client_id": client_id,
        "hostname": hostname,
        "record": record,
        "expires": time.time() + _TOKEN_TTL,
    }
    return token


def consume_token(token: str) -> dict | None:
    """Gets (and removes) the connection data of a token."""
    _prune_tokens()
    entry = _tokens.pop(token, None)
    if not entry:
        return None
    if entry["expires"] < time.time():
        return None
    return entry


def _prune_tokens() -> None:
    now = time.time()
    for tok in [t for t, e in _tokens.items() if e["expires"] < now]:
        _tokens.pop(tok, None)


# ------------------------------------------------------------------
# Guacamole protocol (text): "LEN.VALUE,LEN.VALUE,...;"
# ------------------------------------------------------------------

def encode_instruction(*elements) -> bytes:
    """Encodes a Guacamole instruction. Length = number of characters of the value."""
    parts = []
    for el in elements:
        s = str(el)
        parts.append(f"{len(s)}.{s}")
    return (",".join(parts) + ";").encode("utf-8")


def parse_instruction(text: str) -> list[str]:
    """Splits a single instruction (with or without the closing ';')."""
    text = text.rstrip(";")
    elements: list[str] = []
    i = 0
    n = len(text)
    while i < n:
        dot = text.find(".", i)
        if dot == -1:
            break
        try:
            length = int(text[i:dot])
        except ValueError:
            break
        value = text[dot + 1: dot + 1 + length]
        elements.append(value)
        i = dot + 1 + length
        if i < n and text[i] == ",":
            i += 1
    return elements


def _parse_instructions(data: str) -> list[list[str]]:
    """
    Splits a string of COMPLETE Guacamole instructions into a
    list of [opcode, arg1, ...]. Expects 'data' to contain only complete
    instructions (output of _split_complete_instructions).
    On protocol errors it stops and returns what was parsed so far.
    """
    out: list[list[str]] = []
    pos = 0
    n = len(data)
    while pos < n:
        elements: list[str] = []
        while True:
            dot = data.find(".", pos)
            if dot == -1:
                return out
            try:
                length = int(data[pos:dot])
            except ValueError:
                return out
            start = dot + 1
            end = start + length
            if end >= n:
                return out
            elements.append(data[start:end])
            term = data[end]
            pos = end + 1
            if term == ";":
                out.append(elements)
                break
            elif term != ",":
                return out
    return out


def _split_complete_instructions(buf: str) -> tuple[str, str]:
    """
    Splits a Guacamole text stream into (complete instructions, rest).

    The protocol is "LEN.VALUE,LEN.VALUE,...;" - LEN counts CHARACTERS (not bytes),
    therefore we work on the already decoded str. The separator ';' may occur
    inside values (e.g. clipboard, window title), therefore we must
    NOT split naively at ';' but only guided by the length prefix.

    Returns: (buf[:x], buf[x:]) - x = end of the last complete instruction.
    On protocol errors everything is passed through (the client then reports the error
    itself), so nothing hangs silently here.
    """
    pos = 0
    last_complete = 0
    n = len(buf)
    while pos < n:
        dot = buf.find(".", pos)
        if dot == -1:
            break  # length prefix still incomplete
        try:
            length = int(buf[pos:dot])
        except ValueError:
            return buf, ""  # protocol error -> pass through
        end = dot + 1 + length  # index of the terminator (',' or ';')
        if end >= n:
            break  # value or terminator not completely received yet
        term = buf[end]
        pos = end + 1
        if term == ";":
            last_complete = pos
        elif term != ",":
            return buf, ""  # protocol error -> pass through
    return buf[:last_complete], buf[last_complete:]


async def _read_instruction(reader: asyncio.StreamReader, timeout: float = 15.0) -> list[str]:
    """Reads exactly one instruction (up to the ';') from guacd."""
    data = await asyncio.wait_for(reader.readuntil(b";"), timeout=timeout)
    return parse_instruction(data.decode("utf-8", errors="replace"))


async def _handshake(reader, writer, protocol: str, params: dict,
                     width: int, height: int, dpi: int) -> str:
    """
    Performs the Guacamole handshake with guacd and returns the connection id
    from the 'ready' instruction. Raises an exception on errors.
    """
    # 1) choose the protocol
    writer.write(encode_instruction("select", protocol))
    await writer.drain()

    # 2) guacd answers with the list of required parameters ('args')
    instr = await _read_instruction(reader)
    if not instr or instr[0] != "args":
        raise RuntimeError(f"Unexpected guacd answer: {instr[:1]}")
    server_args = instr[1:]

    # 3) image size + supported media.
    #    IMPORTANT: the list of IMAGE mimetypes supported by the client MUST be
    #    given here. guacd encodes the (RDP/VNC) desktop as an image stream
    #    (img/blob/end) and picks one of these mimetypes for it. If the list is empty,
    #    guacd finds no common image codec: the first frames still come
    #    (cursor/size), then the image stands still or the connection breaks
    #    ("freezes after the first frames"). Therefore announce PNG/JPEG/WebP -
    #    exactly what guacamole-common-js can render in the browser.
    #    audio/video stay deliberately empty (no A/V streaming, less load).
    writer.write(encode_instruction("size", width, height, dpi))
    writer.write(encode_instruction("audio"))
    writer.write(encode_instruction("video"))
    writer.write(encode_instruction("image", "image/png", "image/jpeg", "image/webp"))
    await writer.drain()

    # 4) 'connect' with one value per expected argument (in exactly this
    #    order). The version pseudo argument is mirrored back.
    values = []
    for arg in server_args:
        if arg.startswith("VERSION_"):
            values.append(arg)
        else:
            values.append(str(params.get(arg, "")))
    writer.write(encode_instruction("connect", *values))
    await writer.drain()

    # 5) guacd confirms with 'ready' + connection ID
    instr = await _read_instruction(reader)
    if not instr or instr[0] != "ready":
        raise RuntimeError(f"guacd not ready: {instr[:2]}")
    return instr[1] if len(instr) > 1 else ""


async def guacd_available(timeout: float = 3.0) -> bool:
    """Checks whether guacd is reachable (short TCP connection attempt)."""
    try:
        host, port = _guacd_target()
        reader, writer = await asyncio.wait_for(
            asyncio.open_connection(host, port), timeout=timeout
        )
        writer.close()
        try:
            await writer.wait_closed()
        except Exception:
            pass
        return True
    except Exception:
        return False


async def run_tunnel(ws, protocol: str, params: dict,
                     width: int = 1024, height: int = 768, dpi: int = 96,
                     recorder=None) -> None:
    """
    Connects an already accepted browser WebSocket with guacd and forwards
    the Guacamole instruction stream in both directions until one side
    closes the connection.

    'ws' is a Starlette/FastAPI WebSocket (with .send_text / .receive_text).
    'recorder' (optional) is a GuacSessionRecorder: gets every parsed
    guacd->browser instruction and writes a throttled replay from it.
    """
    host, port = _guacd_target()
    safe = {k: ("***" if k == "password" else v) for k, v in params.items()}
    print(f"[guac] Tunnel: protocol={protocol} guacd={host}:{port} target={safe.get('hostname')}:{safe.get('port')} size={width}x{height}")
    try:
        reader, writer = await asyncio.wait_for(
            asyncio.open_connection(host, port), timeout=10
        )
    except Exception as e:
        print(f"[guac] ERROR: guacd {host}:{port} not reachable: {e}")
        # guacd not reachable -> send the client a Guacamole error instruction,
        # so guacamole-common-js shows a meaningful message.
        try:
            await ws.send_text(encode_instruction("error", f"guacd not reachable: {e}", "0").decode())
            await ws.send_text(encode_instruction("disconnect").decode())
        except Exception:
            pass
        return

    # TCP_NODELAY: switch off the Nagle algorithm. The Guacamole stream consists of
    # many small, latency-critical instructions (frame updates AND the
    # 'sync' pings/ACKs for flow control). If Nagle buffers these small packets,
    # (a) delayed/misdetected frame boundaries arise -> the screen updates
    # jerkily/incompletely, and (b) late sync ACKs -> guacd considers the client
    # unresponsive and DISCONNECTS after a short time. Sending immediately fixes both.
    try:
        import socket as _socket
        sock = writer.get_extra_info("socket")
        if sock is not None:
            sock.setsockopt(_socket.IPPROTO_TCP, _socket.TCP_NODELAY, 1)
    except Exception:
        pass

    try:
        ready_id = await _handshake(reader, writer, protocol, params, width, height, dpi)
        print(f"[guac] Handshake OK, connection-id={ready_id}")
        # Pass 'ready' on to the browser as well (guacamole-common-js expects it)
        await ws.send_text(encode_instruction("ready", ready_id).decode())
    except Exception as e:
        print(f"[guac] ERROR during the handshake with guacd: {e}")
        try:
            await ws.send_text(encode_instruction("error", f"Handshake failed: {e}", "0").decode())
            await ws.send_text(encode_instruction("disconnect").decode())
        except Exception:
            pass
        writer.close()
        return

    stop = asyncio.Event()

    async def guacd_to_browser():
        # Lossless UTF-8 stream: the incremental decoder correctly buffers multi-byte
        # characters split at chunk boundaries. NO 'ignore'/'replace',
        # because that would swallow/replace characters and thus shift the length-prefixed
        # Guacamole instructions -> graphics artifacts.
        #
        # IMPORTANT (framing): Guacamole.WebSocketTunnel in the browser parses EVERY
        # WebSocket message on its own - there is NO buffer across message
        # boundaries. A WS message may therefore only contain COMPLETE
        # instructions. Raw chunk forwarding (read(8192) -> send)
        # cuts big image blobs in the middle of the Base64:
        #   -> "InvalidStateError: The source image could not be decoded"
        #      (graphics artifacts), and
        #   -> tunnel abort with "Incomplete instruction" after a short time.
        # Therefore: buffer and only pass on up to the last complete instruction
        # (length-prefix correct, ';' may occur in values!).
        decoder = codecs.getincrementaldecoder("utf-8")()
        buf = ""
        try:
            while not stop.is_set():
                data = await reader.read(65536)
                if not data:
                    break
                if stop.is_set():
                    break
                buf += decoder.decode(data)
                complete, buf = _split_complete_instructions(buf)
                if complete:
                    await ws.send_text(complete)
                    # For the replay: parse the (complete) instructions just passed on
                    # and give them to the recorder. Runs after
                    # sending -> does not slow down the image stream to the browser.
                    if recorder is not None:
                        for instr in _parse_instructions(complete):
                            recorder.feed(instr)
        except Exception:
            # The browser closed or similar - the normal case, do not log loudly.
            pass
        finally:
            stop.set()

    async def browser_to_guacd():
        try:
            while not stop.is_set():
                msg = await ws.receive_text()
                writer.write(msg.encode("utf-8"))
                await writer.drain()
        except Exception:
            pass
        finally:
            stop.set()

    task_a = asyncio.create_task(guacd_to_browser())
    task_b = asyncio.create_task(browser_to_guacd())
    try:
        # As soon as ONE direction ends (browser disconnects or guacd closes),
        # the other must end immediately as well. asyncio.gather() alone
        # would often wait forever here on a blocking reader.read()/receive_text()
        # of the side still running -> the guacd TCP connection would stay
        # open (leak), the old target session would stay active, and with the next
        # connect/disconnect more live connections are added until
        # guacd/the target system freezes or crashes at some point.
        await asyncio.wait({task_a, task_b}, return_when=asyncio.FIRST_COMPLETED)
    finally:
        stop.set()
        task_a.cancel()
        task_b.cancel()
        await asyncio.gather(task_a, task_b, return_exceptions=True)
        print("[guac] tunnel closed.")
        try:
            writer.close()
        except Exception:
            pass
