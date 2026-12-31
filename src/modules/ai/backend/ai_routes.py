"""
routers/ai_routes.py
--------------------
AI chat: users create API connections (API URL, API key, model) and
then chat with the model via a backend proxy.

Visibility per connection (chosen by the creator):
  'private' -> only the creator
  'all'     -> all users
  'shared'  -> only certain users/groups (ai_connection_shares)

IMPORTANT: the API key never leaves the backend - even the owner does not get
it back after saving (only the "set" status). The chat
runs as a proxy: the frontend sends messages, the backend calls the
API (OpenAI-compatible /chat/completions format; Anthropic URLs are
addressed automatically in the Messages format).

Attachments (images, videos, PDF, Office, ZIP, text ...) come as tokens of the
module "spaces" and are prepared for the model in attachments.py.
"""

import json
import time
import urllib.request
import urllib.error
import uuid
import asyncio

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from app import db
from app import bgjobs
from app.auth import get_current_user, is_super_admin

from . import attachments

router = APIRouter(prefix="/api/ai", tags=["ai"])


# ------------------------------------------------------------------
# Database helpers (deliberately here instead of in db.py to keep db.py lean;
# the central connection via db._conn is used like in other routers).
# ------------------------------------------------------------------

def _conn():
    return db._conn


def _shares_of(conn_id: str) -> list[dict]:
    rows = _conn().execute(
        "SELECT subject_type, subject_id FROM ai_connection_shares WHERE connection_id = ?",
        (conn_id,)).fetchall()
    return [dict(r) for r in rows]


def _user_may_use(user: dict, row: dict) -> bool:
    """May the user SEE/USE this connection?"""
    if is_super_admin(user) or row["owner_user_id"] == user["id"]:
        return True
    vis = row["visibility"]
    if vis == "all":
        return True
    if vis != "shared":
        return False
    group_ids = set(db.get_user_group_ids(user["id"]))
    for s in _shares_of(row["id"]):
        if s["subject_type"] == "user" and s["subject_id"] == user["id"]:
            return True
        if s["subject_type"] == "group" and s["subject_id"] in group_ids:
            return True
    return False


def _public(row: dict, user: dict) -> dict:
    """Deliver a connection WITHOUT the API key."""
    out = {
        "id": row["id"], "name": row["name"], "model": row["model"],
        "visibility": row["visibility"],
        "api_url": row["api_url"],
        "owner_user_id": row["owner_user_id"],
        "is_owner": row["owner_user_id"] == user["id"] or is_super_admin(user),
        "created_at": row["created_at"],
        "has_key": bool(row["api_key"]),
    }
    if out["is_owner"]:
        out["shares"] = _shares_of(row["id"])
    return out


# ------------------------------------------------------------------
# CRUD for connections
# ------------------------------------------------------------------

class ShareEntry(BaseModel):
    subject_type: str   # 'user' | 'group'
    subject_id: str


class ConnectionBody(BaseModel):
    name: str
    api_url: str
    model: str
    api_key: str | None = None            # when editing: None = keep the key
    visibility: str = "private"           # 'private' | 'all' | 'shared'
    shares: list[ShareEntry] = []


def _validate_body(body: ConnectionBody, need_key: bool):
    if not body.name.strip():
        raise HTTPException(400, "Name missing")
    url = (body.api_url or "").strip()
    if not url.lower().startswith(("http://", "https://")):
        raise HTTPException(400, "The API URL must start with http(s)://")
    if not body.model.strip():
        raise HTTPException(400, "Model missing")
    if body.visibility not in ("private", "all", "shared"):
        raise HTTPException(400, "Invalid visibility")
    if need_key and not (body.api_key or "").strip():
        raise HTTPException(400, "API key missing")


def _save_shares(conn_id: str, shares: list[ShareEntry]):
    c = _conn()
    c.execute("DELETE FROM ai_connection_shares WHERE connection_id = ?", (conn_id,))
    for s in shares:
        if s.subject_type in ("user", "group") and s.subject_id:
            c.execute(
                "INSERT OR IGNORE INTO ai_connection_shares (connection_id, subject_type, subject_id) "
                "VALUES (?, ?, ?)", (conn_id, s.subject_type, s.subject_id))
    c.commit()


@router.get("/connections")
def list_connections(user: dict = Depends(get_current_user)):
    rows = [dict(r) for r in _conn().execute(
        "SELECT * FROM ai_connections ORDER BY created_at").fetchall()]
    return [_public(r, user) for r in rows if _user_may_use(user, r)]


@router.post("/connections")
def create_connection(body: ConnectionBody, user: dict = Depends(get_current_user)):
    _validate_body(body, need_key=True)
    cid = uuid.uuid4().hex
    _conn().execute(
        "INSERT INTO ai_connections (id, name, api_url, api_key, model, visibility, owner_user_id, created_at) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        (cid, body.name.strip(), body.api_url.strip(), body.api_key.strip(),
         body.model.strip(), body.visibility, user["id"], int(time.time() * 1000)))
    _conn().commit()
    if body.visibility == "shared":
        _save_shares(cid, body.shares)
    db.add_audit_entry(user["username"], "ai.connection_created", details=body.name.strip())
    row = dict(_conn().execute("SELECT * FROM ai_connections WHERE id = ?", (cid,)).fetchone())
    return _public(row, user)


@router.put("/connections/{conn_id}")
def update_connection(conn_id: str, body: ConnectionBody,
                            user: dict = Depends(get_current_user)):
    row = _conn().execute("SELECT * FROM ai_connections WHERE id = ?", (conn_id,)).fetchone()
    if not row:
        raise HTTPException(404, "Connection not found")
    row = dict(row)
    if row["owner_user_id"] != user["id"] and not is_super_admin(user):
        raise HTTPException(403, "Only the creator can edit the connection")
    _validate_body(body, need_key=False)
    new_key = (body.api_key or "").strip() or row["api_key"]   # empty = keep the key
    _conn().execute(
        "UPDATE ai_connections SET name=?, api_url=?, api_key=?, model=?, visibility=? WHERE id=?",
        (body.name.strip(), body.api_url.strip(), new_key, body.model.strip(),
         body.visibility, conn_id))
    _conn().commit()
    _save_shares(conn_id, body.shares if body.visibility == "shared" else [])
    row = dict(_conn().execute("SELECT * FROM ai_connections WHERE id = ?", (conn_id,)).fetchone())
    return _public(row, user)


@router.delete("/connections/{conn_id}")
def delete_connection(conn_id: str, user: dict = Depends(get_current_user)):
    row = _conn().execute("SELECT * FROM ai_connections WHERE id = ?", (conn_id,)).fetchone()
    if not row:
        raise HTTPException(404, "Connection not found")
    if row["owner_user_id"] != user["id"] and not is_super_admin(user):
        raise HTTPException(403, "Only the creator can delete the connection")
    _conn().execute("DELETE FROM ai_connections WHERE id = ?", (conn_id,))
    _conn().execute("DELETE FROM ai_connection_shares WHERE connection_id = ?", (conn_id,))
    _conn().commit()
    db.add_audit_entry(user["username"], "ai.connection_deleted", details=row["name"])
    return {"ok": True}


# Selection lists for the share dialog (name + ID are enough).
@router.get("/share-subjects")
def share_subjects(user: dict = Depends(get_current_user)):
    users = [{"id": u["id"], "label": u.get("display_name") or u["username"]}
             for u in db.list_users()]
    groups = [{"id": g["id"], "label": g["name"]} for g in db.list_groups()]
    return {"users": users, "groups": groups}


# ------------------------------------------------------------------
# Chat-Proxy
# ------------------------------------------------------------------

class ChatMessage(BaseModel):
    role: str      # 'user' | 'assistant' | 'system'
    content: str
    attachments: list[str] = []      # tokens from /api/spaces/attach


class ChatBody(BaseModel):
    connection_id: str
    messages: list[ChatMessage]


def _call_ai(api_url: str, api_key: str, model: str, messages: list[dict]) -> str:
    """Blocking API call (runs in the executor). Uses only the
    standard library (urllib), so no new dependency is needed."""
    url = api_url.rstrip("/")
    is_anthropic = "anthropic" in url.lower()
    messages = [attachments.build(m, is_anthropic, native_pdf=is_anthropic) for m in messages]
    has_media = any(isinstance(m["content"], list) for m in messages)

    if is_anthropic:
        # Anthropic Messages API: system separately, own auth header.
        if not url.endswith("/v1/messages"):
            url += "/v1/messages"
        system = "\n".join(m["content"] for m in messages if m["role"] == "system")
        payload = {
            "model": model, "max_tokens": 8192 if has_media else 4096,
            "messages": [m for m in messages if m["role"] in ("user", "assistant")],
        }
        if system:
            payload["system"] = system
        headers = {"Content-Type": "application/json", "x-api-key": api_key,
                   "anthropic-version": "2023-06-01"}
    else:
        # OpenAI-compatible (OpenAI, Azure gateways, Ollama, LM Studio,
        # OpenRouter, vLLM, ...): /chat/completions with a bearer token.
        if not url.endswith("/chat/completions"):
            if url.endswith("/v1"):
                url += "/chat/completions"
            else:
                url += "/v1/chat/completions"
        payload = {"model": model, "messages": messages}
        headers = {"Content-Type": "application/json",
                   "Authorization": f"Bearer {api_key}"}

    req = urllib.request.Request(url, data=json.dumps(payload).encode("utf-8"),
                                 headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=300 if has_media else 120) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="replace"))
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", errors="replace")[:500]
        hint = " - does this model support images?" if has_media and e.code in (400, 404, 415, 422) else ""
        raise HTTPException(502, f"AI API error {e.code}{hint}: {detail}")
    except Exception as e:
        raise HTTPException(502, f"AI API not reachable: {e}")

    # Extract the answer text from both formats.
    if is_anthropic:
        parts = data.get("content") or []
        text = "".join(p.get("text", "") for p in parts if isinstance(p, dict))
        if text:
            return text
    else:
        choices = data.get("choices") or []
        if choices:
            msg = choices[0].get("message") or {}
            if msg.get("content"):
                return msg["content"]
    raise HTTPException(502, "The AI API returned no usable answer")


@router.post("/chat")
async def chat(body: ChatBody, background: bool = False, user: dict = Depends(get_current_user)):
    """As a BACKEND JOB (app/bgjobs.py): reloading/closing aborts nothing,
    progress + result in the task view. ?background=1 -> job immediately."""
    async def _work(job):
        job.update(phase='ai.chat', detail="Creating the AI answer")
        return await _chat_impl(body=body, user=user)
    return await bgjobs.run('ai.chat', None, title="Creating the AI answer", user=user, work=_work,
                            background=background, private=True)


async def _chat_impl(body: ChatBody, user: dict = Depends(get_current_user)):
    row = _conn().execute("SELECT * FROM ai_connections WHERE id = ?",
                          (body.connection_id,)).fetchone()
    if not row:
        raise HTTPException(404, "Connection not found")
    row = dict(row)
    if not _user_may_use(user, row):
        raise HTTPException(403, "No permission for this connection")
    if len(body.messages) > 100:
        raise HTTPException(400, "Too many messages")
    messages = [{"role": m.role, "content": m.content, "attachments": m.attachments} for m in body.messages
                if m.role in ("user", "assistant", "system")]
    loop = asyncio.get_event_loop()
    text = await loop.run_in_executor(
        None, _call_ai, row["api_url"], row["api_key"], row["model"], messages)
    return {"reply": text, "model": row["model"]}
