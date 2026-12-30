# package.py (module "headless-screen", version 2) - the driver package on the server
# --------------------------------------------------------------------------------
# The agents never download the driver from the internet themselves: the server
# keeps ONE package (storage/headless-screen/driver.zip) and hands it to the
# agents with their agent token (/api/headless-screen/driver.zip).
#
# Sources (module setting driver_source):
#   pinned  (standard) Virtual Display Driver 26.12.3 - the two small
#           "Driver.Only" packages (x64 + ARM64, ~190 KB each) are merged into
#           one zip with the folders x64/ and ARM64/; the agent takes its own.
#   latest  newest release of the Virtual Display Driver (driver-only packages
#           if the release has them, otherwise the best matching zip)
#   custom  own URL (driver_url, optionally checked with driver_sha256)
# The package remembers which source it came from (driver.zip.source); if the
# setting changes, the right package is fetched again automatically.
from __future__ import annotations

import hashlib
import io
import json
import re
import threading
import urllib.request
import zipfile

from app import modules
from app.paths import STORAGE_DIR

DIR = STORAGE_DIR / "headless-screen"
ZIP = DIR / "driver.zip"
SRC = DIR / "driver.zip.source"
SHA = DIR / "driver.zip.sha256"

REPO = "VirtualDrivers/Virtual-Display-Driver"
PINNED_TAG = "26.12.3"
MAX_BYTES = 512 * 1024 * 1024

_UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
       "(KHTML, like Gecko) Chrome/124.0 Safari/537.36 BYTERA-RMM")
_lock = threading.Lock()
_state = {"busy": False, "error": "", "log": None}


# --- settings ------------------------------------------------------------------
def _settings() -> dict:
    try:
        return modules.get_settings("headless-screen") or {}
    except Exception:
        return {}


def source() -> str:
    v = (_settings().get("driver_source") or "pinned").strip().lower()
    return v if v in ("pinned", "latest", "custom") else "pinned"


def wanted_mark() -> str:
    """Identifier of the package the settings ask for."""
    s = source()
    if s == "pinned":
        return f"pinned:{REPO}@{PINNED_TAG}"
    if s == "latest":
        return f"latest:{REPO}"
    return "custom:" + (_settings().get("driver_url") or "").strip()


def _local_mark() -> str:
    try:
        return SRC.read_text(encoding="utf-8").strip()
    except OSError:
        return ""


def ready() -> bool:
    return ZIP.is_file() and _local_mark() == wanted_mark() and _has_inf()


def sha256() -> str:
    try:
        return SHA.read_text(encoding="utf-8").strip()
    except OSError:
        return ""


def _has_inf() -> bool:
    try:
        with zipfile.ZipFile(ZIP) as z:
            return any(n.lower().endswith("mttvdd.inf") for n in z.namelist())
    except Exception:
        return False


def contents() -> list[str]:
    try:
        with zipfile.ZipFile(ZIP) as z:
            return sorted(n for n in z.namelist() if not n.endswith("/"))
    except Exception:
        return []


# --- downloading -----------------------------------------------------------------
def _get(url: str, accept: str = "*/*", timeout: int = 120) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": _UA, "Accept": accept})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        data = r.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise RuntimeError(f"{url.rsplit('/', 1)[-1]} is larger than {MAX_BYTES // 1024 // 1024} MB")
    return data


def _release_assets(tag: str | None) -> list[tuple[str, str]]:
    """[(name, url)] of a release (tag=None -> newest). GitHub API, release
    page as fallback (the API allows only 60 requests per hour per IP)."""
    api = (f"https://api.github.com/repos/{REPO}/releases/tags/{tag}" if tag
           else f"https://api.github.com/repos/{REPO}/releases/latest")
    try:
        rel = json.loads(_get(api, "application/vnd.github+json", 30) or b"{}")
        out = [(a.get("name") or "", a.get("browser_download_url") or "") for a in rel.get("assets") or []]
        if out:
            return out
    except Exception as e:      # noqa: BLE001
        print(f"[headless-screen] GitHub API not usable ({e}) - reading the release page")
    if not tag:
        req = urllib.request.Request(f"https://github.com/{REPO}/releases/latest", headers={"User-Agent": _UA})
        with urllib.request.urlopen(req, timeout=30) as r:
            m = re.search(r"/releases/tag/([^/?#]+)", r.geturl())
        if not m:
            return []
        tag = m.group(1)
    html = _get(f"https://github.com/{REPO}/releases/expanded_assets/{tag}", "text/html", 30).decode("utf-8", "replace")
    links = sorted(set(re.findall(r'href="(/[^"]+/releases/download/[^"]+)"', html)))
    return [(h.rsplit("/", 1)[-1], "https://github.com" + h) for h in links]


def _driver_only(assets: list[tuple[str, str]]) -> dict[str, str]:
    """{"x64": url, "ARM64": url} from the driver-only packages of a release."""
    found = {}
    for name, url in assets:
        n = name.lower()
        if not n.endswith(".zip") or "driver" not in n or "control" in n or "audio" in n:
            continue
        if "arm64" in n:
            found.setdefault("ARM64", url)
        elif "x64" in n or "amd64" in n:
            found.setdefault("x64", url)
    return found


def _merge(parts: dict[str, bytes]) -> bytes:
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as dst:
        for arch, blob in parts.items():
            with zipfile.ZipFile(io.BytesIO(blob)) as src:
                for info in src.infolist():
                    name = info.filename.replace("\\", "/")
                    if info.is_dir() or name.startswith("/") or ".." in name.split("/"):
                        continue
                    dst.writestr(f"{arch}/{name}", src.read(info))
    return out.getvalue()


def _build() -> bytes:
    s = source()
    if s == "custom":
        url = (_settings().get("driver_url") or "").strip()
        if not url:
            raise RuntimeError("driver source \"Own URL\" is chosen, but no URL is set")
        blob = _get(url)
        want = (_settings().get("driver_sha256") or "").strip().lower()
        if want and hashlib.sha256(blob).hexdigest() != want:
            raise RuntimeError("SHA256 of the own package does not match")
        if blob[:2] != b"PK":
            raise RuntimeError("the own URL does not deliver a ZIP file")
        return blob
    assets = _release_assets(PINNED_TAG if s == "pinned" else None)
    urls = _driver_only(assets)
    if not urls.get("x64"):
        zips = [(n, u) for n, u in assets if n.lower().endswith(".zip")
                and "control" not in n.lower() and "audio" not in n.lower()]
        if not zips:
            raise RuntimeError("the release contains no driver package")
        return _get(zips[0][1])
    parts = {}
    for arch, url in urls.items():
        try:
            blob = _get(url)
        except Exception as e:      # noqa: BLE001
            if arch == "x64":
                raise
            print(f"[headless-screen] {arch} package skipped: {e}")
            continue
        if blob[:2] != b"PK":
            raise RuntimeError(f"{url.rsplit('/', 1)[-1]} is not a ZIP file")
        parts[arch] = blob
    return _merge(parts)


def fetch(log=print) -> None:
    """Fetch the package for the current setting (blocking)."""
    with _lock:
        if _state["busy"]:
            return
        _state.update(busy=True, error="")
    try:
        DIR.mkdir(parents=True, exist_ok=True)
        data = _build()
        tmp = ZIP.with_suffix(".part")
        tmp.write_bytes(data)
        tmp.replace(ZIP)
        SHA.write_text(hashlib.sha256(data).hexdigest(), encoding="utf-8")
        SRC.write_text(wanted_mark(), encoding="utf-8")
        if not _has_inf():
            raise RuntimeError("the package contains no MttVDD.inf (no display driver)")
        log(f"[headless-screen] driver package ready ({len(data) // 1024} KB, {wanted_mark()})")
    except Exception as e:      # noqa: BLE001
        msg = str(e)
        if "403" in msg or "429" in msg:
            msg += (" - GitHub refuses the server for now. Try again later, or put a driver.zip into "
                    "storage/headless-screen/ and choose the source \"Own URL\".")
        _state["error"] = msg
        log(f"[headless-screen] driver package could not be loaded: {msg}")
    finally:
        _state["busy"] = False


def ensure_async(log=print) -> None:
    if ready() or _state["busy"]:
        return
    threading.Thread(target=fetch, args=(log,), daemon=True, name="hs-driver").start()


def status() -> dict:
    if not ready() and not _state["busy"] and not _state["error"]:
        ensure_async()
    s = source()
    return {
        "ready": ready(), "busy": _state["busy"], "error": _state["error"],
        "source": s, "tag": PINNED_TAG if s == "pinned" else "",
        "size": ZIP.stat().st_size if ZIP.is_file() else 0,
        "files": contents() if ready() else [],
        "project": f"https://github.com/{REPO}/releases/tag/{PINNED_TAG}" if s == "pinned"
                   else (f"https://github.com/{REPO}/releases/latest" if s == "latest"
                         else (_settings().get("driver_url") or "")),
    }


def refetch() -> dict:
    """Fetch again (button "Load again")."""
    _state["error"] = ""
    try:
        SRC.unlink()
    except OSError:
        pass
    fetch()
    return status()


def for_agent() -> dict:
    """What the agent gets: relative server address + checksum."""
    if not ready():
        fetch()
    if not ready():
        raise RuntimeError(_state["error"] or "no driver package on the server")
    return {"url": "/api/headless-screen/driver.zip", "sha256": sha256()}
