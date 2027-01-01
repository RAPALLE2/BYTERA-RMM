"""
routers/mobile_agent_routes.py
------------------------------
Distribution of the agents for phones and tablets (source: src/agent/mobile and src/agent/ios).

  /enroll/{token}/mobile.json   what the app needs to connect (same data as the .env in agent.zip)
  /enroll/{token}/ios.plist     install manifest for a SIGNED .ipa (itms-services, needs https)
  /agent-mobile/info            newest package per system {version, url, size, sha256}
  /agent-mobile/file/{name}     the package itself (contains no secrets)

Packages: src/agent/mobile/release and src/agent/ios/release (included) and storage/dist/agent-mobile (put your own signed
.ipa here). The highest version wins; with the same version the own one.
File name: ByteraAgent-<version>-android.apk / ByteraAgent-<version>-ios.ipa
"""

import hashlib
import re
from html import escape
from urllib.parse import urlencode

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse, Response

from app.config import AGENT_TOKEN
from app.paths import AGENT_ROOT, DIST_DIR

router = APIRouter(tags=["agent-mobile"])

_DIRS = (AGENT_ROOT / "mobile" / "release", AGENT_ROOT / "ios" / "release", DIST_DIR / "agent-mobile")
_NAME = re.compile(r"^ByteraAgent-(\d+(?:\.\d+)*)(-unsigned)?-(?:android\.apk|ios\.ipa)$")
_hashes: dict = {}


def packages() -> dict:
    """Newest package per platform: {"android": {...}, "ios": {...}} (missing = none available)."""
    best: dict = {}
    for own, folder in enumerate(_DIRS):
        if not folder.is_dir():
            continue
        for f in folder.iterdir():
            m = _NAME.match(f.name)
            if not m or not f.is_file():
                continue
            plat = "android" if f.name.endswith(".apk") else "ios"
            signed = not m.group(2)
            rank = (signed, tuple(int(x) for x in m.group(1).split(".")), own)
            if plat not in best or rank > best[plat][0]:
                best[plat] = (rank, m.group(1), f, signed)
    out = {}
    for plat, (_rank, version, f, signed) in best.items():
        st = f.stat()
        key = (str(f), st.st_mtime_ns, st.st_size)
        if key not in _hashes:
            _hashes[key] = hashlib.sha256(f.read_bytes()).hexdigest()
        out[plat] = {"version": version, "name": f.name, "url": f"/agent-mobile/file/{f.name}", "size": st.st_size,
                     "sha256": _hashes[key], "signed": signed}
    return out


def latest_version(platform: str) -> str:
    return (packages().get(platform.lower()) or {}).get("version", "")


@router.get("/agent-mobile/info")
def info():
    return packages()


@router.get("/agent-mobile/file/{name}")
def download(name: str):
    for p in packages().values():
        if p["name"] == name:
            for folder in reversed(_DIRS):
                if (folder / name).is_file():
                    return FileResponse(folder / name, filename=name, media_type="application/vnd.android.package-archive"
                                        if name.endswith(".apk") else "application/octet-stream")
    raise HTTPException(404, "Package not found")


def _base(token: str, request: Request) -> str:
    from router.enrollment_routes import _require_valid_token, _token_backend_url
    return _token_backend_url(request, _require_valid_token(token))


@router.get("/enroll/{token}/mobile.json")
def mobile_config(token: str, request: Request):
    from app import security
    base = _base(token, request)
    return Response(headers={"Cache-Control": "no-store"}, media_type="application/json", content=__import__("json").dumps({
        "url": base, "token": AGENT_TOKEN, "enroll": token, "key": security.server_pub_b64(),
        "pin": security.tls_pin(), "tls_port": security.tls_port()}))


@router.get("/enroll/{token}/ios.plist")
def ios_manifest(token: str, request: Request):
    base, p = _base(token, request), packages().get("ios")
    if not p or not p["signed"]:
        raise HTTPException(404, "No signed iOS package")
    return Response(media_type="application/xml", content=f"""<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>items</key><array><dict>
<key>assets</key><array><dict><key>kind</key><string>software-package</string><key>url</key><string>{escape(base + p['url'])}</string></dict></array>
<key>metadata</key><dict><key>bundle-identifier</key><string>net.bytera.rmmagent</string><key>bundle-version</key><string>{p['version']}</string>
<key>kind</key><string>software</string><key>title</key><string>BYTERA RMM Agent</string></dict>
</dict></array></dict></plist>""")


def deep_link(base: str, token: str) -> str:
    return "bytera-agent://enroll?" + urlencode({"u": base, "t": token})


def landing_block(base: str, token: str) -> str:
    """Section for phones on the invitation page."""
    p, link = packages(), escape(deep_link(base, token), quote=True)
    android, ios = p.get("android"), p.get("ios")
    out = '<div id="android"><h3>Android phone or tablet</h3>'
    if android:
        out += (f'<p>1. <a class="btn" href="{android["url"]}">Download the app</a><br>'
                f'<span class="note">Version {android["version"]}, Android 6 or newer. Android asks once whether this browser may install apps.</span></p>'
                f'<p>2. <a class="btn" href="{link}">Connect this device</a></p>')
    else:
        out += '<p class="note">No Android package on this server.</p>'
    out += '</div><div id="ios"><h3>iPhone or iPad</h3>'
    if ios and ios["signed"] and base.startswith("https://"):
        out += (f'<p>1. <a class="btn" href="itms-services://?action=download-manifest&amp;url={escape(base)}/enroll/{escape(token)}/ios.plist">Install the app</a></p>'
                f'<p>2. <a class="btn" href="{link}">Connect this device</a></p>')
    else:
        out += (f'<p>If the app is already installed: <a class="btn" href="{link}">Connect this device</a></p>'
                '<p class="note">Apple only installs apps that are signed for your organisation. Ask your administrator for the app.</p>')
    return out + "</div>"
