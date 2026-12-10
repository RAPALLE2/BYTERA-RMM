"""
Error logs of agents and their side processes (screen helper, update,
node, ...), sent automatically by the agent.

The agent ships every warning/error (with the surrounding log lines as
context) and the new part of watched side-process logs as soon as it contains
an error. Nothing has to be fetched by hand any more - after a problem the
logs are already on the server:

    backend/logs/agents/<hostname>_<client-id>/<source>.log

<source> is "agent", "screen-helper", "update", "node", "crash" ...
Each file is rotated at 2 MB (one .1 backup), so a crash loop cannot fill the
disk. Entries are written off the event loop (asyncio.to_thread).
"""
from __future__ import annotations

import asyncio
import re
import threading
import time
from pathlib import Path

from app.paths import LOGS_DIR

AGENT_LOGS_DIR = LOGS_DIR / "agents"
MAX_FILE_BYTES = 2 * 1024 * 1024
MAX_ENTRY_CHARS = 64 * 1024
MAX_ENTRIES_PER_BATCH = 200

_lock = threading.Lock()
_SAFE = re.compile(r"[^A-Za-z0-9._-]+")


def _safe(name: str, fallback: str = "unknown") -> str:
    s = _SAFE.sub("_", str(name or "")).strip("._")[:80]
    return s or fallback


def client_dir(client_id: str, hostname: str | None = None) -> Path:
    """Folder of one client. If the hostname changed, the existing folder of
    the client id is reused (found by its suffix)."""
    cid = _safe(client_id)
    AGENT_LOGS_DIR.mkdir(parents=True, exist_ok=True)
    for p in AGENT_LOGS_DIR.glob(f"*_{cid}"):
        if p.is_dir():
            return p
    return AGENT_LOGS_DIR / f"{_safe(hostname or 'client')}_{cid}"


def _rotate(path: Path) -> None:
    try:
        if path.is_file() and path.stat().st_size > MAX_FILE_BYTES:
            bak = path.with_suffix(path.suffix + ".1")
            if bak.exists():
                bak.unlink()
            path.rename(bak)
    except OSError:
        pass


def _write(client_id: str, hostname: str | None, entries: list[dict]) -> int:
    d = client_dir(client_id, hostname)
    d.mkdir(parents=True, exist_ok=True)
    written = 0
    with _lock:
        by_source: dict[str, list[str]] = {}
        for e in entries[:MAX_ENTRIES_PER_BATCH]:
            if not isinstance(e, dict):
                continue
            src = _safe(e.get("source") or "agent", "agent")
            try:
                ts = float(e.get("ts") or time.time())
            except (TypeError, ValueError):
                ts = time.time()
            stamp = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(ts))
            level = _safe(e.get("level") or "error", "error").upper()
            text = str(e.get("text") or "")[-MAX_ENTRY_CHARS:].rstrip()
            ctx = str(e.get("context") or "")[-MAX_ENTRY_CHARS:].rstrip()
            block = f"===== {stamp} [{level}] =====\n{text}\n"
            if ctx:
                block += f"--- context (last agent log lines) ---\n{ctx}\n"
            by_source.setdefault(src, []).append(block)
            written += 1
        for src, blocks in by_source.items():
            path = d / f"{src}.log"
            _rotate(path)
            with open(path, "a", encoding="utf-8", errors="replace") as f:
                f.write("\n".join(blocks) + "\n")
    return written


async def store(client_id: str, hostname: str | None, entries: list[dict]) -> int:
    if not client_id or not isinstance(entries, list) or not entries:
        return 0
    try:
        return await asyncio.to_thread(_write, client_id, hostname, entries)
    except Exception as e:  # a log problem must never break the agent connection
        print(f"[agent-logs] could not store logs of {client_id}: {e!r}")
        return 0


def list_files(client_id: str) -> list[dict]:
    d = client_dir(client_id)
    if not d.is_dir():
        return []
    out = []
    for p in sorted(d.iterdir()):
        if p.is_file():
            st = p.stat()
            out.append({"name": p.name, "size": st.st_size, "modified": int(st.st_mtime)})
    return out


def read_file(client_id: str, name: str, tail_bytes: int = 512 * 1024) -> str:
    d = client_dir(client_id)
    p = (d / _safe(name, "x")).resolve()
    if p.parent != d.resolve() or not p.is_file():
        raise FileNotFoundError(name)
    size = p.stat().st_size
    with open(p, "rb") as f:
        if size > tail_bytes:
            f.seek(size - tail_bytes)
        return f.read().decode("utf-8", errors="replace")
