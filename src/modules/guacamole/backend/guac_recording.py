"""
guac_recording.py
-----------------
Records a Guacamole session (RDP/VNC/SSH via guacd) as a replay - in the
SAME .jsonl format as the agent screen recordings, so the existing
player and the audit link work unchanged.

How it works (deliberately simple, "best effort"):
- guacd draws the desktop as a sequence of image operations: 'size' (layer
  size), 'img' + 'blob' + 'end' (a PNG/JPEG tile update at position x,y).
- We decode these tiles with Pillow and paint them on a canvas
  (one image per session). That way a complete image is built on the server.
- From this canvas we take AT MOST ~5 snapshots per second
  (throttling) and store them at the LOWEST quality (JPEG q=25, half
  resolution). That keeps the files small - replays are meant for traceability,
  not as an HD recording.

Only the instructions we need for the image are evaluated; everything
else (audio, cursor, sync…) is ignored. If Pillow cannot decode a blob,
it is skipped - the recording continues.

If Pillow is not installed, the guac recording is silently disabled
(no crash of the tunnel).
"""

from __future__ import annotations

import base64
import io
import time

from app import modules as _modules
from app import db as _db

# Recording belongs to the module 'recordings' - without it nothing is recorded.
_rec = _modules.optional("recordings", "recording")

try:
    from PIL import Image
    _PIL_OK = True
except Exception:
    _PIL_OK = False


def _guac_record_params() -> tuple[float, int, float]:
    """Reads (min_frame_interval, jpeg_quality, downscale) from the settings."""
    fps = _db.get_float_setting("guac_record_fps") or 8.0
    fps = max(1.0, min(fps, 30.0))
    quality = _db.get_int_setting("guac_record_quality") or 50
    quality = max(1, min(quality, 95))
    scale = _db.get_float_setting("guac_record_scale") or 0.75
    scale = max(0.1, min(scale, 1.0))
    return (1.0 / fps, quality, scale)


class GuacSessionRecorder:
    """Builds throttled frames from the guacd instruction stream and writes them."""

    def __init__(self, client_id: str, client_hostname: str, username: str):
        self.client_id = client_id
        self.hostname = client_hostname
        self.username = username
        self.rec_id: str | None = None
        self.enabled = _PIL_OK

        # Recording parameters from the settings (read once at the start).
        self._min_interval, self._quality, self._scale = _guac_record_params()

        self._canvas = None            # PIL.Image of the default layer (layer 0)
        self._w = 0
        self._h = 0
        self._last_frame_ts = 0.0
        self._dirty = False
        # Buffer for running img/blob/end sequences: stream -> dict
        self._streams: dict[str, dict] = {}

    def start(self) -> str | None:
        if not self.enabled:
            return None
        self.rec_id = _rec.start_recording(self.client_id, self.hostname, self.username)
        return self.rec_id

    def stop(self) -> None:
        if not self.enabled or self.rec_id is None:
            return
        # Save the last state, then end regularly (or delete an empty one).
        if self._dirty:
            self._emit_frame(force=True)
        _rec.abort_recording(self.client_id)  # only deletes if 0 frames

    # -- instruction processing -------------------------------------------

    def feed(self, instruction: list[str]) -> None:
        """Processes ONE parsed Guacamole instruction (opcode + args)."""
        if not self.enabled or not instruction:
            return
        op = instruction[0]
        try:
            if op == "size":
                self._on_size(instruction)
            elif op == "img":
                self._on_img(instruction)
            elif op == "blob":
                self._on_blob(instruction)
            elif op == "end":
                self._on_end(instruction)
            elif op == "sync":
                # guacd marks a finished frame with 'sync' -> a good moment
                # for a (throttled) snapshot.
                self._emit_frame()
        except Exception:
            # A single broken blob must not tear down the recording.
            pass

    def _on_size(self, instr: list[str]) -> None:
        # size,<layer>,<w>,<h>  - only the default layer (layer "0") matters.
        if len(instr) < 4 or instr[1] != "0":
            return
        w, h = int(instr[2]), int(instr[3])
        if w <= 0 or h <= 0:
            return
        new = Image.new("RGB", (w, h), (0, 0, 0))
        if self._canvas is not None:
            new.paste(self._canvas, (0, 0))
        self._canvas, self._w, self._h = new, w, h

    def _on_img(self, instr: list[str]) -> None:
        # img,<stream>,<mask>,<layer>,<mimetype>,<x>,<y>
        if len(instr) < 7:
            return
        stream = instr[1]
        layer = instr[3]
        try:
            x, y = int(instr[5]), int(instr[6])
        except ValueError:
            return
        # Only record drawings onto the visible default layer.
        if layer != "0":
            self._streams.pop(stream, None)
            return
        self._streams[stream] = {"x": x, "y": y, "data": bytearray()}

    def _on_blob(self, instr: list[str]) -> None:
        # blob,<stream>,<base64 data>
        if len(instr) < 3:
            return
        st = self._streams.get(instr[1])
        if st is None:
            return
        try:
            st["data"].extend(base64.b64decode(instr[2]))
        except Exception:
            self._streams.pop(instr[1], None)

    def _on_end(self, instr: list[str]) -> None:
        # end,<stream>  - tile finished: decode it and paint it onto the canvas.
        if len(instr) < 2:
            return
        st = self._streams.pop(instr[1], None)
        if not st or not st["data"] or self._canvas is None:
            return
        try:
            tile = Image.open(io.BytesIO(bytes(st["data"]))).convert("RGB")
            self._canvas.paste(tile, (st["x"], st["y"]))
            self._dirty = True
        except Exception:
            pass

    # -- frame output (throttled) -----------------------------------------

    def _emit_frame(self, force: bool = False) -> None:
        if self._canvas is None or not self._dirty:
            return
        now = time.time()
        if not force and (now - self._last_frame_ts) < self._min_interval:
            return  # throttling according to the configured FPS
        self._last_frame_ts = now
        self._dirty = False

        img = self._canvas
        if self._scale and self._scale != 1.0:
            img = img.resize(
                (max(1, int(self._w * self._scale)), max(1, int(self._h * self._scale)))
            )
        buf = io.BytesIO()
        img.save(buf, format="JPEG", quality=self._quality)
        b64 = base64.b64encode(buf.getvalue()).decode("ascii")
        _rec.record_frame(self.client_id, b64, img.width, img.height)
