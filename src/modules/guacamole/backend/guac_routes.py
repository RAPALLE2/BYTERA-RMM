"""
app/routers/guac_routes.py
--------------------------
REST and WebSocket endpoints for the Apache Guacamole support.

  POST /api/guac/token   -> creates a one-time token for a connection
                            (protocol + parameters are kept on the server)
  GET  /api/guac/status  -> is guacd reachable?
  WS   /guac/tunnel      -> the actual tunnel browser <-> guacd
                            (the WS route is mounted in main.py)
"""

from fastapi import APIRouter, Depends, WebSocket, WebSocketDisconnect, HTTPException
from pydantic import BaseModel

from app import db
from rmm_mod_guacamole import guacamole
from app.auth import get_current_user, require_perm, can_access_client

router = APIRouter(prefix="/api/guac", tags=["guacamole"])

# Allowed protocols (what guacd can do by default)
_ALLOWED_PROTOCOLS = {"rdp", "vnc", "ssh", "telnet", "kubernetes"}


class GuacTokenBody(BaseModel):
    protocol: str
    params: dict = {}
    client_id: str | None = None   # for the audit log AND the replay
    hostname: str | None = None    # Anzeigename im Replay
    record: bool = True            # record the session as a replay (default: yes)


@router.get("/status")
async def guac_status(user: dict = Depends(get_current_user)):
    """Reports whether the (externally hosted) guacd is reachable."""
    return {"available": await guacamole.guacd_available()}


@router.post("/token")
def guac_token(body: GuacTokenBody, user: dict = Depends(get_current_user)):
    """
    Creates a short-lived one-time token with which the browser can open the WebSocket
    tunnel. The (possibly sensitive) connection parameters stay
    on the server and do not appear in the URL.
    """
    protocol = (body.protocol or "").lower()
    if protocol not in _ALLOWED_PROTOCOLS:
        from fastapi import HTTPException
        raise HTTPException(400, f"Protocol not supported: {protocol}")
    # Permission check: Guacamole use (client-related if applicable).
    from fastapi import HTTPException as _HTTPException
    if body.client_id and not can_access_client(user, body.client_id):
        raise _HTTPException(404, "Client not found")
    require_perm(user, "c_guacamole", body.client_id or None)

    token = guacamole.create_token(
        protocol, dict(body.params or {}), user.get("username", ""),
        client_id=body.client_id or "", hostname=body.hostname or "",
        record=bool(body.record),
    )
    db.add_audit_entry(
        user["username"], "guac.connect",
        target=body.client_id or "", details=protocol,
    )
    return {"token": token}


# ------------------------------------------------------------------
# Saved Guacamole logins PER CLIENT (everything except the password).
# Stored as JSON in the settings key/value store (key
# "guacprofile:<client_id>"). The password is deliberately NEVER stored.
# ------------------------------------------------------------------
import json as _json
from pydantic import BaseModel as _BaseModel


class GuacProfileBody(_BaseModel):
    protocol: str | None = None
    host: str | None = None
    port: str | None = None
    username: str | None = None
    domain: str | None = None
    resolution: str | None = None
    quality: str | None = None


def _guac_profile_key(client_id: str) -> str:
    return f"guacprofile:{client_id}"


@router.get("/profile/{client_id}")
def get_guac_profile(client_id: str, user: dict = Depends(get_current_user)):
    """Read the saved Guacamole login of a client (without password)."""
    if not can_access_client(user, client_id):
        from fastapi import HTTPException
        raise HTTPException(404, "Client not found")
    require_perm(user, "c_guacamole", client_id)
    raw = db.get_setting(_guac_profile_key(client_id), "")
    try:
        return {"profile": _json.loads(raw) if raw else None}
    except Exception:
        return {"profile": None}


@router.put("/profile/{client_id}")
def save_guac_profile(client_id: str, body: GuacProfileBody, user: dict = Depends(get_current_user)):
    """Save the Guacamole login of a client. The password is NEVER stored."""
    if not can_access_client(user, client_id):
        from fastapi import HTTPException
        raise HTTPException(404, "Client not found")
    require_perm(user, "c_guacamole", client_id)
    profile = {k: v for k, v in body.model_dump().items() if v not in (None, "")}
    db.set_setting(_guac_profile_key(client_id), _json.dumps(profile))
    db.add_audit_entry(user["username"], "guac.profile_saved", target=client_id)
    return {"ok": True, "profile": profile}


# ------------------------------------------------------------------
# SEVERAL saved Guacamole logins PER CLIENT - WITH password.
# ------------------------------------------------------------------
# New compared to the old profile above: ANY NUMBER of logins can be saved per client
# (e.g. separate logins for RDP and SSH/Telnet) and the
# password is saved WITH them, so the connection works with a selection + click.
# Stored as a JSON list in the settings store under the key
# "guacprofiles:<client_id>". The password is stored Base64 encoded
# (obfuscation against casual reading, NO real encryption -
# access is protected by the use_guacamole permission).
import base64 as _b64
import uuid as _uuid


class GuacProfileV2Body(_BaseModel):
    name: str | None = None
    protocol: str | None = None
    host: str | None = None
    port: str | None = None
    username: str | None = None
    password: str | None = None
    domain: str | None = None
    resolution: str | None = None
    quality: str | None = None


def _guac_profiles_key(client_id: str) -> str:
    return f"guacprofiles:{client_id}"


def _load_profiles(client_id: str) -> list[dict]:
    raw = db.get_setting(_guac_profiles_key(client_id), "")
    try:
        lst = _json.loads(raw) if raw else []
        return lst if isinstance(lst, list) else []
    except Exception:
        return []


def _save_profiles(client_id: str, profiles: list[dict]) -> None:
    db.set_setting(_guac_profiles_key(client_id), _json.dumps(profiles))


def _with_password(p: dict) -> dict:
    """Prepare a profile for the frontend: decode the password."""
    out = {k: v for k, v in p.items() if k != "password_b64"}
    try:
        out["password"] = _b64.b64decode(p.get("password_b64") or "").decode("utf-8")
    except Exception:
        out["password"] = ""
    return out


@router.get("/profiles/{client_id}")
def list_guac_profiles(client_id: str, user: dict = Depends(get_current_user)):
    """All saved Guacamole logins of a client (including password)."""
    if not can_access_client(user, client_id):
        raise HTTPException(404, "Client not found")
    require_perm(user, "c_guacamole", client_id)
    return {"profiles": [_with_password(p) for p in _load_profiles(client_id)]}


@router.post("/profiles/{client_id}")
def add_guac_profile(client_id: str, body: GuacProfileV2Body,
                           user: dict = Depends(get_current_user)):
    """Save a new Guacamole login for a client (WITH password)."""
    if not can_access_client(user, client_id):
        raise HTTPException(404, "Client not found")
    require_perm(user, "c_guacamole", client_id)
    data = {k: v for k, v in body.model_dump().items() if v not in (None,)}
    password = data.pop("password", "") or ""
    profile = {
        "id": _uuid.uuid4().hex[:12],
        "name": (data.get("name") or "").strip() or
                f"{data.get('protocol', '?')} {data.get('username', '')}@{data.get('host', '')}".strip(),
        "protocol": data.get("protocol") or "",
        "host": data.get("host") or "",
        "port": data.get("port") or "",
        "username": data.get("username") or "",
        "domain": data.get("domain") or "",
        "resolution": data.get("resolution") or "",
        "quality": data.get("quality") or "",
        "password_b64": _b64.b64encode(password.encode("utf-8")).decode("ascii"),
    }
    profiles = _load_profiles(client_id)
    profiles.append(profile)
    _save_profiles(client_id, profiles)
    db.add_audit_entry(user["username"], "guac.profile_saved", target=client_id,
                       details=f"{profile['protocol']} {profile['name']}")
    return {"ok": True, "profile": _with_password(profile)}


@router.delete("/profiles/{client_id}/{profile_id}")
def delete_guac_profile(client_id: str, profile_id: str,
                              user: dict = Depends(get_current_user)):
    """Delete a saved Guacamole login."""
    if not can_access_client(user, client_id):
        raise HTTPException(404, "Client not found")
    require_perm(user, "c_guacamole", client_id)
    profiles = [p for p in _load_profiles(client_id) if p.get("id") != profile_id]
    _save_profiles(client_id, profiles)
    db.add_audit_entry(user["username"], "guac.profile_deleted", target=client_id)
    return {"ok": True}


# ------------------------------------------------------------------
# WebSocket tunnel. Registered by main.py as /guac/tunnel.
# Authentication runs via the one-time token (WS cannot set headers).
# ------------------------------------------------------------------
async def tunnel_endpoint(ws: WebSocket):
    # guacamole-common-js requires the subprotocol "guacamole".
    await ws.accept(subprotocol="guacamole")
    print("[guac] WebSocket tunnel opened (browser connected).")

    token = ws.query_params.get("token", "")
    entry = guacamole.consume_token(token)
    if not entry:
        print(f"[guac] ERROR: invalid/expired token (len={len(token)}).")
        try:
            await ws.send_text(
                guacamole.encode_instruction("error", "Invalid or expired token", "0").decode()
            )
            await ws.close()
        except Exception:
            pass
        return

    # Optimal size from the browser (guacamole-common-js appends it to the URL)
    def _int(name, default):
        try:
            return int(ws.query_params.get(name, default))
        except (TypeError, ValueError):
            return default

    width = _int("GUAC_WIDTH", _int("width", 1024))
    height = _int("GUAC_HEIGHT", _int("height", 768))
    dpi = _int("GUAC_DPI", _int("dpi", 96))

    # Optional replay: record the guacd session on the server as .jsonl.
    # Quality/FPS/scaling come from the settings; the global
    # master switch "recording_enabled" can switch everything off. Works
    # for ALL protocols with an image stream (RDP, VNC and also SSH/Telnet, which
    # guacd renders as a terminal image).
    # By default the BROWSER now records 1:1 (exactly what the user
    # sees) and uploads the video at the end. The old server-side guacd recording
    # (Pillow) only remains as a fallback and is OFF by default. With the setting
    # "server_side_recording"=1 it can be enabled again.
    recorder = None
    _rec_on = db.get_setting("recording_enabled", "1") == "1"
    _server_rec = db.get_setting("server_side_recording", "0") == "1"
    if entry.get("record") and _rec_on and _server_rec:
        try:
            from rmm_mod_guacamole.guac_recording import GuacSessionRecorder
            recorder = GuacSessionRecorder(
                entry.get("client_id") or "guac",
                entry.get("hostname") or entry.get("params", {}).get("hostname") or "Guacamole",
                entry.get("by") or "",
            )
            if recorder.start() is None:
                recorder = None  # Pillow missing / recording off -> continue without
        except Exception as e:
            print(f"[guac] replay recording not possible: {e}")
            recorder = None

    try:
        await guacamole.run_tunnel(
            ws, entry["protocol"], entry["params"],
            width=width, height=height, dpi=dpi, recorder=recorder,
        )
    except WebSocketDisconnect:
        pass
    except Exception:
        pass
    finally:
        if recorder is not None:
            try:
                recorder.stop()
                if recorder.rec_id:
                    # Audit entry with a direct link to the replay.
                    db.add_audit_entry(
                        entry.get("by") or "", "guac.recording",
                        target=entry.get("client_id") or "",
                        details=f"Replay: /api/recordings/{recorder.rec_id}",
                    )
            except Exception:
                pass
        try:
            await ws.close()
        except Exception:
            pass
