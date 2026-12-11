"""
recording.py
------------
Records remote screen sessions. Instead of a real video (which would need costly
encoding) we store the single JPEG frames as a "JSONL" file:
one line per frame with a timestamp + Base64 image. That is easy to
write, and on playback the frontend can simply show the frames one after
the other with the right time gaps (like a flip book).

Advantages of this approach:
- No video codec/ffmpeg needed (runs everywhere)
- Very easy to play and to seek
- The frames already exist as JPEG Base64 anyway (from the agent)

Retention: see cleanup_old_recordings() - default 10 days.
"""

import json
import pathlib
import time

from app import db

# Folder holding the recording files (next to the database)
from app.paths import RECORDINGS_DIR
RECORDINGS_DIR.mkdir(parents=True, exist_ok=True)

# Retention in days
RETENTION_DAYS = 10


class ActiveRecording:
    """Holds a currently running recording (open file + counter)."""

    def __init__(self, rec_id: str, file_handle, file_path: str):
        self.rec_id = rec_id
        self.file = file_handle
        self.file_path = file_path
        self.frame_count = 0
        self.start_time = time.time()


# client_id -> ActiveRecording (one recording can run per client)
_active: dict[str, ActiveRecording] = {}


def start_recording(client_id: str, client_hostname: str, username: str) -> str | None:
    """Starts a recording for a client. Returns the recording ID."""
    if client_id in _active:
        return _active[client_id].rec_id  # already running

    filename = f"{client_id}_{int(time.time())}.jsonl"
    file_path = RECORDINGS_DIR / filename
    fh = open(file_path, "w", encoding="utf-8")

    rec_id = db.create_recording(client_id, client_hostname, username, str(file_path))
    _active[client_id] = ActiveRecording(rec_id, fh, str(file_path))
    return rec_id


def record_frame(client_id: str, image_b64: str, width: int, height: int) -> None:
    """Writes a frame into the running recording (if one is running)."""
    rec = _active.get(client_id)
    if not rec:
        return
    # Time offset since the start of the recording (for correct playback timing)
    offset_ms = int((time.time() - rec.start_time) * 1000)
    line = json.dumps({"t": offset_ms, "w": width, "h": height, "img": image_b64})
    rec.file.write(line + "\n")
    rec.frame_count += 1


def stop_recording(client_id: str) -> None:
    """Ends the recording of a client and stores the metadata."""
    rec = _active.pop(client_id, None)
    if not rec:
        return
    try:
        rec.file.close()
    except Exception:
        pass
    db.finish_recording(rec.rec_id, rec.frame_count)


def abort_recording(client_id: str, only_if_empty: bool = True) -> bool:
    """
    Aborts a running recording and deletes it again AT ONCE
    (file + DB entry). Used when screen streaming starts with an
    error (e.g. headless VM) - otherwise an empty 0-frame replay
    stays in the list.

    only_if_empty=True (default): only delete when NO frame has been
    recorded yet - a session with real footage is not thrown away on a
    late error but finished normally.

    IMPORTANT: the audit log entry (screen.session_started) is deliberately
    NOT touched - the access attempt stays traceable.
    """
    rec = _active.get(client_id)
    if not rec:
        return False
    if only_if_empty and rec.frame_count > 0:
        # There is footage already -> end regularly instead of deleting.
        stop_recording(client_id)
        return False
    _active.pop(client_id, None)
    try:
        rec.file.close()
    except Exception:
        pass
    try:
        pathlib.Path(rec.file_path).unlink(missing_ok=True)
    except Exception:
        pass
    db.delete_recording(rec.rec_id)
    return True


# ------------------------------------------------------------------
# TERMINAL SESSIONS as a replay ("screen recorder" for the terminal)
# ------------------------------------------------------------------
# Instead of logging every command/output separately, the WHOLE
# PTY output of a terminal session is recorded with timestamps
# (format 'term': one JSONL line per output chunk {"t": ms, "d": text}).
# The recordings player plays it like a video through the terminal emulator.
# Keyed per SESSION (not per client), because several terminal windows
# can be open on the same client at the same time.

_active_term: dict[str, ActiveRecording] = {}


def start_term_recording(session: str, client_id: str, client_hostname: str,
                         username: str) -> str | None:
    """Starts the recording of a terminal session. Returns the recording ID."""
    if session in _active_term:
        return _active_term[session].rec_id
    filename = f"{client_id}_{int(time.time())}.term.jsonl"
    file_path = RECORDINGS_DIR / filename
    fh = open(file_path, "w", encoding="utf-8")
    rec_id = db.create_recording(client_id, client_hostname, username, str(file_path),
                                 fmt="term")
    _active_term[session] = ActiveRecording(rec_id, fh, str(file_path))
    return rec_id


def record_term_data(session: str, data: str) -> None:
    """Writes an output chunk of the shell into the running terminal recording."""
    rec = _active_term.get(session)
    if not rec or not data:
        return
    offset_ms = int((time.time() - rec.start_time) * 1000)
    rec.file.write(json.dumps({"t": offset_ms, "d": data}) + "\n")
    rec.frame_count += 1


def stop_term_recording(session: str) -> str | None:
    """Ends the terminal recording. Empty recordings (0 outputs) are
    deleted again at once. Returns the recording ID (or None)."""
    rec = _active_term.pop(session, None)
    if not rec:
        return None
    try:
        rec.file.close()
    except Exception:
        pass
    if rec.frame_count == 0:
        try:
            pathlib.Path(rec.file_path).unlink(missing_ok=True)
        except Exception:
            pass
        db.delete_recording(rec.rec_id)
        return None
    db.finish_recording(rec.rec_id, rec.frame_count)
    return rec.rec_id


def cleanup_old_recordings() -> int:
    """
    Deletes recordings older than RETENTION_DAYS (file + DB entry).
    Returns the number of deleted recordings.
    """
    days = db.get_int_setting("replay_retention_days") or RETENTION_DAYS
    old = db.list_old_recordings(days)
    for rec in old:
        try:
            pathlib.Path(rec["file_path"]).unlink(missing_ok=True)
        except Exception:
            pass
        db.delete_recording(rec["id"])
    return len(old)
