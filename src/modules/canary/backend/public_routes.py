# public_routes.py (module "canary") - PUBLIC endpoints (without login!)
# ---------------------------------------------------------------------------
# These routes trigger the hit. They must be openly reachable.
#   GET /t/{slug}            IP tracker: collect info -> immediate redirect (302)
#   GET /c/{slug}            canary web/qr: 1x1 pixel (or redirect), hit
#   GET /c/{slug}/pixel.png  canary e-mail: transparent pixel (mail opening)
#   GET /cf/{slug}           file token: delivers the created file for download
# The DNS canary runs over its own mini DNS server (dns_server.py), not here.

from __future__ import annotations

import asyncio
import base64

from fastapi import APIRouter, Request
from fastapi.responses import FileResponse, RedirectResponse, Response

from . import alert, collect, store

router = APIRouter(tags=["canary-public"])

# 1x1 transparent PNG
_PIXEL = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==")


async def _hit(kind: str, obj: dict, request: Request) -> dict:
    info = await asyncio.to_thread(collect.collect, request)
    hit = store.record_hit(kind, obj["id"], obj.get("name") or obj.get("slug") or "", info)
    await alert.fire(kind, obj.get("name") or obj.get("slug") or "", hit)
    return hit


@router.get("/t/{slug}")
async def tracker(slug: str, request: Request):
    t = store.find_tracker_by_slug(slug)
    if not t:
        return Response("Not found", status_code=404)
    await _hit("tracker", t, request)
    target = (t.get("redirect") or "").strip()
    if target:
        return RedirectResponse(target, status_code=302)
    # No redirect set -> inconspicuous empty page
    return Response("", media_type="text/html")


@router.get("/c/{slug}")
async def canary_web(slug: str, request: Request):
    t = store.find_token_by_slug(slug)
    if not t or t.get("kind") not in ("web", "qr"):
        return Response(_PIXEL, media_type="image/png")     # do not reveal whether it exists
    await _hit("token", t, request)
    target = (t.get("redirect") or "").strip()
    if target:
        return RedirectResponse(target, status_code=302)
    return Response(_PIXEL, media_type="image/png")


@router.get("/c/{slug}/pixel.png")
async def canary_pixel(slug: str, request: Request):
    t = store.find_token_by_slug(slug)
    if t and t.get("kind") == "email":
        await _hit("token", t, request)
    return Response(_PIXEL, media_type="image/png",
                    headers={"Cache-Control": "no-store, no-cache, must-revalidate, max-age=0"})


@router.get("/cf/{slug}")
async def canary_file(slug: str, request: Request):
    """Download of the file token. Opening the file itself reports later via
    the embedded pixel/link; the download here is not counted as a hit."""
    t = store.find_token_by_slug(slug)
    if not t or t.get("kind") != "file":
        return Response("Not found", status_code=404)
    path = store.FILES_DIR / (t.get("file_name") or "")
    if not path.is_file():
        return Response("Not found", status_code=404)
    return FileResponse(str(path), filename=t.get("file_name"),
                        media_type="application/octet-stream")
