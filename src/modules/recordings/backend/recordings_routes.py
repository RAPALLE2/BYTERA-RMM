"""
routers/recordings_routes.py
------------------------------
REST interface for the recorded remote screen sessions.

Endpoints:
  GET    /api/recordings              -> list of all recordings (metadata)
  GET    /api/recordings/{id}/frames  -> all frames of a recording (for playback)
  DELETE /api/recordings/{id}         -> delete a recording (file + entry)
"""

import json
import pathlib
import time

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import FileResponse

from app import db
from app.auth import get_current_user, require_perm, can_access_client
from rmm_mod_recordings.recording import RECORDINGS_DIR

router = APIRouter(prefix="/api/recordings", tags=["recordings"])


@router.post("/upload")
async def upload_recording(
    request: Request,
    client_id: str,
    started_at: int,
    ended_at: int,
    hostname: str = "",
    user: dict = Depends(get_current_user),
):
    """Takes a 1:1 video recording (WebM) recorded in the browser as a
    raw body and stores it. Metadata as query parameters -
    so no multipart library is needed."""
    if not can_access_client(user, client_id):
        raise HTTPException(403, "No access to this client")

    data = await request.body()
    if not data:
        raise HTTPException(400, "Empty recording")

    RECORDINGS_DIR.mkdir(exist_ok=True)
    dest = RECORDINGS_DIR / f"{client_id}_{int(time.time())}.webm"
    with open(dest, "wb") as f:
        f.write(data)

    rec_id = db.create_video_recording(
        client_id, hostname or client_id, user["username"],
        str(dest), int(started_at), int(ended_at),
    )
    db.add_audit_entry(user["username"], "guac.recording", target=client_id,
                       details=f"Video: /api/recordings/{rec_id}")
    return {"id": rec_id}


@router.get("/{rec_id}/video")
def get_recording_video(rec_id: str, user: dict = Depends(get_current_user)):
    """Streams the WebM file of a video recording."""
    require_perm(user, "see_replay")
    rec = db.get_recording(rec_id)
    if not rec:
        raise HTTPException(404, "Recording not found")
    path = pathlib.Path(rec["file_path"])
    if not path.exists():
        raise HTTPException(404, "Recording file missing")
    # Viewing a recording is itself an intrusion into the rights of the
    # recorded person and is therefore logged (Art. 32 GDPR - control
    # over WHO accesses the data is part of security).
    db.add_audit_entry(user.get("username"), "recording.viewed",
                       target=rec.get("client_hostname"),
                       details=f"Video recording of {rec.get('username') or 'unknown'} viewed")
    return FileResponse(str(path), media_type="video/webm", filename=path.name)


@router.get("")
def list_recordings(user: dict = Depends(get_current_user)):
    """All recordings as a list (newest first)."""
    require_perm(user, "see_replay")
    # Cleanup: remove replays whose file no longer exists (was deleted)
    # from the database. The audit log stays untouched.
    pruned = db.prune_missing_recordings()
    if pruned:
        print(f"[recordings] removed {pruned} replay entry/entries without a file from the DB.")
    recordings = db.list_recordings()
    # Compute the duration for the display + check whether the file (still) exists.
    # (After the prune above normally always true - the flag protects against
    # files that vanish DURING the session.)
    for r in recordings:
        try:
            r["file_exists"] = bool(r.get("file_path")) and pathlib.Path(r["file_path"]).exists()
        except OSError:
            r["file_exists"] = True   # cannot be checked -> do not block wrongly
        if r["ended_at"]:
            r["duration_ms"] = r["ended_at"] - r["started_at"]
        else:
            r["duration_ms"] = None
    return recordings


@router.get("/{rec_id}/frames")
def get_recording_frames(rec_id: str, user: dict = Depends(get_current_user)):
    """
    Returns all frames of a recording for playback.
    Each frame: {t: time offset in ms, w, h, img: Base64 JPEG}.
    """
    require_perm(user, "see_replay")
    rec = db.get_recording(rec_id)
    if not rec:
        raise HTTPException(404, "Recording not found")

    path = pathlib.Path(rec["file_path"])
    if not path.exists():
        raise HTTPException(404, "Recording file missing (maybe already deleted)")

    db.add_audit_entry(user.get("username"), "recording.viewed",
                       target=rec.get("client_hostname"),
                       details=f"Recording of {rec.get('username') or 'unknown'} played")

    frames = []
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line:
                try:
                    frames.append(json.loads(line))
                except json.JSONDecodeError:
                    continue

    return {"id": rec_id, "hostname": rec["client_hostname"], "frames": frames}


@router.delete("/{rec_id}")
def delete_recording(rec_id: str, user: dict = Depends(get_current_user)):
    """Deletes a recording (file + database entry)."""
    require_perm(user, "delete_replay")
    rec = db.delete_recording(rec_id)
    if rec:
        try:
            pathlib.Path(rec["file_path"]).unlink(missing_ok=True)
        except Exception:
            pass
        db.add_audit_entry(user["username"], "recording.deleted", target=rec_id)
    return {"ok": True}
