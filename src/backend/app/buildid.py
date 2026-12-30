# buildid.py - "which frontend version is on this server right now?"
# -------------------------------------------------------------------------
# Goal: after EVERY update every user runs the newest frontend - no browser,
# proxy or CDN may keep old files.
#
# How:
#   * The build ID is a hash over path, size and modification time of all
#     frontend files plus the frontend files of all ACTIVE modules (and the
#     list of active modules). Any change -> new ID. Cheap (a few hundred
#     stat calls), cached for 3 s.
#   * index.html is delivered with an import map that redirects every module
#     import from /js/, /css/, /modules/frontend/ ... to /_v/<build>/... The
#     versioned URLs are cached by the browser "forever" (immutable) - a new
#     build has NEW URLs, so nothing old can ever be served from a cache, and
#     a reload costs no revalidation burst (proxy rate limits).
#   * watch_loop() notices a new build while the backend keeps running
#     (hotfix ZIP, source editor, module enabled) and tells every dashboard
#     via "frontend:build"; the dashboards then clear their caches and reload.
from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
import time
from pathlib import Path

_cache = {"t": 0.0, "id": ""}
PREFIX = "/_v/"
# URL prefixes that the import map / the HTML rewrite redirects
# (not /image/: branding pictures change at runtime and are served "no-cache")
MAPPED = ("/js/", "/css/", "/modules/frontend/", "/browserhost/")
# Changed at runtime (logo upload) - must not count as a new frontend build
_SKIP_TOP = {"image"}
_VERSIONED_RE = re.compile(r"^/_v/([0-9a-f]{6,32})(/.*)$")


def _roots() -> list[tuple[str, Path]]:
    from app.paths import FRONTEND_DIR
    roots = [("f", Path(FRONTEND_DIR))]
    try:
        from app import modules
        for mid in sorted(modules._loaded):
            mod = modules._registry.get(mid)
            fp = mod.parts.get("frontend") if mod else None
            if fp:
                roots.append(("m:" + mid, Path(fp.path)))
    except Exception:
        pass
    return roots


def current(force: bool = False) -> str:
    now = time.time()
    if not force and _cache["id"] and now - _cache["t"] < 3:
        return _cache["id"]
    h = hashlib.sha1()
    for tag, root in _roots():
        h.update(tag.encode() + b"\0")
        for dirpath, dirs, files in os.walk(root):
            if Path(dirpath) == root and tag == "f":
                dirs[:] = [d for d in dirs if d not in _SKIP_TOP]
            dirs[:] = sorted(d for d in dirs if d != "__pycache__")
            for name in sorted(files):
                p = os.path.join(dirpath, name)
                try:
                    st = os.stat(p)
                except OSError:
                    continue
                rel = os.path.relpath(p, root)
                h.update(f"{rel}|{st.st_size}|{st.st_mtime_ns}\n".encode("utf-8", "replace"))
    _cache["id"] = h.hexdigest()[:12]
    _cache["t"] = now
    return _cache["id"]


def split_versioned(path: str):
    """'/_v/<id>/js/app.js' -> ('<id>', '/js/app.js'); otherwise (None, path)."""
    m = _VERSIONED_RE.match(path or "")
    if not m:
        return None, path
    return m.group(1), m.group(2)


def render_index(html: str, build: str) -> str:
    """index.html with import map + versioned asset URLs + window.__rmmBuild."""
    base = PREFIX + build
    imap = {"imports": {p: base + p for p in MAPPED}}
    head = ('<script>window.__rmmBuild=' + json.dumps(build) + ';</script>\n'
            '  <script type="importmap">' + json.dumps(imap) + '</script>\n')
    # The import map must come before anything that loads modules: right after <head>.
    html = re.sub(r"(<head[^>]*>)", lambda m: m.group(1) + "\n  " + head, html, count=1, flags=re.I)
    # Classic <script src> / <link href> in the page itself
    for p in MAPPED:
        html = html.replace(f'src="{p}', f'src="{base}{p}').replace(f'href="{p}', f'href="{base}{p}')
    return html


async def watch_loop():
    """Report a changed build to all dashboards (they reload)."""
    from app.sockets import sio
    last = await asyncio.get_running_loop().run_in_executor(None, current, True)
    while True:
        await asyncio.sleep(5)
        try:
            cur = await asyncio.get_running_loop().run_in_executor(None, current, True)
        except Exception:
            continue
        if cur != last:
            # Wait until a running copy/extract has settled (several files
            # change one after another) - otherwise half an update is loaded.
            await asyncio.sleep(3)
            settled = await asyncio.get_running_loop().run_in_executor(None, current, True)
            if settled != cur:
                continue
            print(f"[frontend] new build {last} -> {cur}: dashboards reload")
            last = cur
            try:
                await sio.emit("frontend:build", {"build": cur}, namespace="/dashboard")
            except Exception:
                pass
