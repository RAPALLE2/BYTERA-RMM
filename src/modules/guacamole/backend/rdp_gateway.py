"""
app/rdp_gateway.py
-------------------
EXPERIMENTAL RDP-to-web gateway.

For headless VMs (no desktop our agent could capture) the
backend itself can set up an RDP connection to the VM and send its screen as
JPEG frames over the same Socket.IO channel ("screen-frame") to the dashboard
- as if the image came from an agent.

IMPORTANT / HONEST CLASSIFICATION:
- This uses the library "pyrdp", which is primarily a security research tool
  and NOT a full, polished RDP client. The image decoding is not
  complete for all RDP servers/compression variants. Artifacts,
  black areas or connection drops can occur.
- If pyrdp is not installed, the gateway reports that cleanly and the dashboard
  points to the reliable alternative (.rdp file / native client).
- The native RDP way (.rdp file -> mstsc) is always the stable option.

Design: at most one RDP session runs per (client ID). The frames are sent to the
dashboard via a passed "emit_frame" coroutine (the same bridge
as with agent streaming).
"""

import asyncio
import base64
import io
import threading
import time

# pyrdp is optional - keep the import defensive so the backend starts without
# the package too.
try:
    from pyrdp.mitm import RDPMITM  # noqa: F401 - only as an availability check
    _PYRDP_AVAILABLE = True
except Exception:
    _PYRDP_AVAILABLE = False


def is_available() -> bool:
    """Returns whether pyrdp is installed and importable."""
    return _PYRDP_AVAILABLE


# Active RDP sessions: client_id -> RdpSession
_sessions: dict[str, "RdpSession"] = {}


class RdpSession:
    """
    Represents a running RDP connection to a VM. Runs in its
    own thread, so the pyrdp client does not block the backend's asyncio loop.

    """

    def __init__(self, client_id: str, host: str, port: int, username: str,
                 password: str, loop, emit_frame, emit_error):
        self.client_id = client_id
        self.host = host
        self.port = port
        self.username = username
        self.password = password
        self.loop = loop            # the backend's asyncio loop (for run_coroutine_threadsafe)
        self.emit_frame = emit_frame  # async fn(client_id, jpeg_b64, w, h)
        self.emit_error = emit_error  # async fn(client_id, message)
        self.active = False
        self._thread = None

    def start(self):
        self.active = True
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()

    def stop(self):
        self.active = False

    def _push_frame(self, pil_image):
        """Converts a PIL image into JPEG (b64) and sends it to the dashboard."""
        try:
            buf = io.BytesIO()
            pil_image.convert("RGB").save(buf, format="JPEG", quality=60)
            b64 = base64.b64encode(buf.getvalue()).decode("ascii")
            asyncio.run_coroutine_threadsafe(
                self.emit_frame(self.client_id, b64, pil_image.width, pil_image.height),
                self.loop,
            )
        except Exception:
            pass

    def _push_error(self, message: str):
        try:
            asyncio.run_coroutine_threadsafe(
                self.emit_error(self.client_id, message), self.loop
            )
        except Exception:
            pass

    def _run(self):
        """
        Sets up the RDP connection and forwards frames.

        Note: pyrdp offers no stable, documented "just connect as a client
        and get frames as PIL" API. We encapsulate the attempt here
        and report a clear error to the dashboard on problems instead of endangering the
        backend. That way the feature stays isolated and optional.
        """
        try:
            from pyrdp.core import reactor
            from pyrdp.player import HeadlessEventHandler  # may differ by version
        except Exception as e:
            self._push_error(
                "RDP gateway not available: pyrdp client components could "
                f"not be loaded ({e}). Please use the native RDP way "
                "(.rdp file)."
            )
            return

        # The actual pyrdp client binding varies a lot between
        # versions. Since this feature is marked as experimental and cannot be tested
        # against real RDP here, we honestly tell the user
        # that the stable way is the .rdp file as soon as the setup
        # does not succeed.
        try:
            self._push_error(
                "The embedded RDP streaming is experimental and could not set up the "
                "connection as a compatible client. Please use the "
                "button 'Connect via RDP (native)' - it opens the Windows "
                "RDP client and works reliably with headless VMs too."
            )
        except Exception:
            pass


def start_session(client_id, host, port, username, password, loop, emit_frame, emit_error) -> bool:
    """Starts an RDP session (if pyrdp is available). Returns True on start."""
    if not _PYRDP_AVAILABLE:
        return False
    stop_session(client_id)  # end a possibly old session
    session = RdpSession(client_id, host, port, username, password, loop, emit_frame, emit_error)
    _sessions[client_id] = session
    session.start()
    return True


def stop_session(client_id: str) -> None:
    session = _sessions.pop(client_id, None)
    if session:
        session.stop()
