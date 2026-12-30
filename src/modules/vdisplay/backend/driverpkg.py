# driverpkg.py (module "vdisplay") - the driver package kept on the server
# -------------------------------------------------------------------------
# Agents never download from GitHub themselves. The server keeps exactly one
# package - storage/vdisplay/driver.zip - and serves it to the agents with
# their agent token (GET /api/vdisplay/driver.zip).
#
# Setting driver_source:
#   pinned  (standard) Virtual Display Driver 26.12.3: the release has two
#           small "Driver.Only" ZIPs (x64, ARM64). Both are merged into one
#           package with the folders x64/ and ARM64/.
#   latest  the newest release (its driver-only ZIPs, otherwise its first
#           driver ZIP)
#   custom  driver_url (+ optional driver_sha256)
# storage/vdisplay/source.txt says which source the package came from; when the
# setting changes, the matching package is fetched automatically.
from __future__ import annotations

import hashlib
import io
import json
import re
import threading
import time
import urllib.request
import zipfile

from app import modules
from app.paths import STORAGE_DIR

ROOT = STORAGE_DIR / "vdisplay"
PKG = ROOT / "driver.zip"
SOURCE = ROOT / "source.txt"
DIGEST = ROOT / "sha256.txt"

REPO = "VirtualDrivers/Virtual-Display-Driver"
STANDARD_TAG = "26.12.3"
LIMIT = 512 * 1024 * 1024
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36 BYTERA-RMM"

_mx = threading.Lock()
_run = {"busy": False, "error": "", "at": 0.0}


def _cfg() -> dict:
    try:
        return modules.get_settings("vdisplay") or {}
    except Exception:
        return {}


def mode() -> str:
    m = str(_cfg().get("driver_source") or "pinned").strip().lower()
    return m if m in ("pinned", "latest", "custom") else "pinned"


def _want() -> str:
    m = mode()
    if m == "pinned":
        return f"{REPO}@{STANDARD_TAG}"
    if m == "latest":
        return f"{REPO}@latest"
    return "url:" + str(_cfg().get("driver_url") or "").strip()


def _have() -> str:
    try:
        return SOURCE.read_text(encoding="utf-8").strip()
    except OSError:
        return ""


def files() -> list[str]:
    try:
        with zipfile.ZipFile(PKG) as z:
            return sorted(n for n in z.namelist() if not n.endswith("/"))
    except Exception:
        return []


def is_ready() -> bool:
    return PKG.is_file() and _have() == _want() and any(f.lower().endswith("mttvdd.inf") for f in files())


def checksum() -> str:
    try:
        return DIGEST.read_text(encoding="utf-8").strip()
    except OSError:
        return ""


# ------------------------------------------------------------------ download
def _http(url: str, accept: str = "*/*", timeout: int = 120) -> bytes:
    rq = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": accept})
    with urllib.request.urlopen(rq, timeout=timeout) as r:
        data = r.read(LIMIT + 1)
    if len(data) > LIMIT:
        raise RuntimeError(f"{url.rsplit('/', 1)[-1]}: larger than {LIMIT // 2**20} MB")
    return data


# The two files of the standard release - fixed addresses, no GitHub API needed
# (the API allows only 60 requests per hour per IP).
STANDARD_ASSETS = [
    (f"VirtualDisplayDriver-{arch}.Driver.Only.zip",
     f"https://github.com/{REPO}/releases/download/{STANDARD_TAG}/VirtualDisplayDriver-{arch}.Driver.Only.zip")
    for arch in ("x64", "ARM64")
]


def _assets(tag: str | None) -> list[tuple[str, str]]:
    if tag == STANDARD_TAG:
        return list(STANDARD_ASSETS)
    api = (f"https://api.github.com/repos/{REPO}/releases/tags/{tag}" if tag
           else f"https://api.github.com/repos/{REPO}/releases/latest")
    try:
        rel = json.loads(_http(api, "application/vnd.github+json", 30) or b"{}")
        got = [(a.get("name") or "", a.get("browser_download_url") or "") for a in rel.get("assets") or []]
        if got:
            return got
    except Exception as e:      # noqa: BLE001
        print(f"[vdisplay] GitHub API not usable ({e}) - using the release page")
    if not tag:
        rq = urllib.request.Request(f"https://github.com/{REPO}/releases/latest", headers={"User-Agent": UA})
        with urllib.request.urlopen(rq, timeout=30) as r:
            m = re.search(r"/releases/tag/([^/?#]+)", r.geturl())
        if not m:
            return []
        tag = m.group(1)
    page = _http(f"https://github.com/{REPO}/releases/expanded_assets/{tag}", "text/html", 30).decode("utf-8", "replace")
    hrefs = sorted(set(re.findall(r'href="(/[^"]+/releases/download/[^"]+)"', page)))
    return [(h.rsplit("/", 1)[-1], "https://github.com" + h) for h in hrefs]


def _from_release(tag: str | None) -> bytes:
    assets = _assets(tag)
    per_arch = {}
    for name, url in assets:
        n = name.lower()
        if n.endswith(".zip") and "driver" in n and "control" not in n and "audio" not in n:
            if "arm64" in n:
                per_arch.setdefault("ARM64", url)
            elif "x64" in n or "amd64" in n:
                per_arch.setdefault("x64", url)
    if "x64" not in per_arch:
        zips = [u for n, u in assets if n.lower().endswith(".zip") and "control" not in n.lower()
                and "audio" not in n.lower()]
        if not zips:
            raise RuntimeError("the release contains no driver ZIP")
        return _http(zips[0])
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as dst:
        for arch, url in per_arch.items():
            try:
                blob = _http(url)
            except Exception as e:      # noqa: BLE001
                if arch == "x64":
                    raise
                print(f"[vdisplay] {arch} package skipped: {e}")
                continue
            with zipfile.ZipFile(io.BytesIO(blob)) as src:
                for item in src.infolist():
                    name = item.filename.replace("\\", "/")
                    if item.is_dir() or name.startswith("/") or ".." in name.split("/"):
                        continue
                    dst.writestr(f"{arch}/{name}", src.read(item))
    return out.getvalue()


def _produce() -> bytes:
    m = mode()
    if m == "custom":
        url = str(_cfg().get("driver_url") or "").strip()
        if not url:
            raise RuntimeError("source \"Own URL\" is chosen, but no URL is entered")
        blob = _http(url)
        want = str(_cfg().get("driver_sha256") or "").strip().lower()
        if want and hashlib.sha256(blob).hexdigest() != want:
            raise RuntimeError("the SHA256 of the own package does not match")
        return blob
    return _from_release(STANDARD_TAG if m == "pinned" else None)


def fetch(log=print) -> None:
    with _mx:
        if _run["busy"]:
            return
        _run.update(busy=True, error="")
    try:
        ROOT.mkdir(parents=True, exist_ok=True)
        data = _produce()
        if data[:2] != b"PK":
            raise RuntimeError("the download is not a ZIP file")
        part = PKG.with_suffix(".part")
        part.write_bytes(data)
        part.replace(PKG)
        DIGEST.write_text(hashlib.sha256(data).hexdigest(), encoding="utf-8")
        SOURCE.write_text(_want(), encoding="utf-8")
        if not is_ready():
            raise RuntimeError("the package contains no MttVDD.inf")
        log(f"[vdisplay] driver package ready: {_want()} ({len(data) // 1024} KB)")
    except Exception as e:      # noqa: BLE001
        msg = str(e)
        if "403" in msg or "429" in msg:
            msg += " - GitHub refuses the server for now; try \"Load again\" later or use an own URL."
        _run["error"] = msg
        log(f"[vdisplay] driver package failed: {msg}")
    finally:
        _run["busy"] = False
        _run["at"] = time.time()


def ensure(log=print) -> None:
    if is_ready() or _run["busy"]:
        return
    threading.Thread(target=fetch, args=(log,), daemon=True, name="vdisplay-pkg").start()


def info() -> dict:
    # Automatic retry at most every 5 minutes after an error.
    if not is_ready() and not _run["busy"] and (not _run["error"] or time.time() - _run["at"] > 300):
        ensure()
    m = mode()
    return {"ready": is_ready(), "busy": _run["busy"], "error": "" if is_ready() else _run["error"],
            "mode": m, "release": STANDARD_TAG if m == "pinned" else ("newest" if m == "latest" else ""),
            "url": str(_cfg().get("driver_url") or "") if m == "custom" else "",
            "bytes": PKG.stat().st_size if PKG.is_file() else 0, "files": files() if is_ready() else []}


def reload() -> dict:
    _run["error"] = ""
    try:
        SOURCE.unlink()
    except OSError:
        pass
    fetch()
    return info()


def for_agent() -> dict:
    if not is_ready():
        fetch()
    if not is_ready():
        raise RuntimeError(_run["error"] or "no driver package on the server")
    return {"url": "/api/vdisplay/driver.zip", "sha256": checksum()}
