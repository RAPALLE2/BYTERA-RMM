# vdriver.py (module "headless-screen") - driver package for the virtual display
# ---------------------------------------------------------------------------------
# Provides the ZIP with the "Indirect Display Driver" (IDD) that the agent
# installs as SYSTEM with pnputil. The RMM ships NO driver binaries itself:
# - If the module settings contain an own driver_url, the BACKEND downloads it
#   once (checked against driver_sha256 if set) and keeps it under
#   storage/headless-screen/.
# - Otherwise the module downloads the current release of the open-source,
#   signed "Virtual Display Driver" when it is enabled.
# In both cases the agent fetches the package from the RMM itself
# (/api/headless-screen/driver.zip, with the agent token). Previously an own
# URL was handed to every agent to download directly - which failed with
# "HTTP Error 403: Forbidden" whenever the source blocks scripts (GitHub rate
# limit, Cloudflare/CDNs reject the Python user agent) or the device has no
# internet access. Only if the backend itself cannot get the package does the
# agent still try the source directly, as a last resort.

from __future__ import annotations

import hashlib
import json
import re
import threading
import urllib.request
from pathlib import Path

from app import modules
from app.paths import STORAGE_DIR

DIR = STORAGE_DIR / "headless-screen"
ZIP = DIR / "driver.zip"
SHA = DIR / "driver.zip.sha256"
SRC = DIR / "driver.zip.source"          # which URL the cached package came from

# Default driver for people without an own package: the open-source, signed
# "Virtual Display Driver" (successor of IddSampleDriver). Instead of a fixed -
# and therefore ageing - file URL, the module resolves the CURRENT release when
# it is enabled (first matching .zip file) and downloads it.
DEFAULT_REPO = "VirtualDrivers/Virtual-Display-Driver"
DEFAULT_PROJECT_URL = f"https://github.com/{DEFAULT_REPO}/releases/latest"
DEFAULT_MARK = "default:" + DEFAULT_REPO   # SRC value of a package from the "newest release" source

# Standard (setting driver_source = "pinned"): the tested release 26.12.3
# (IddCx 1.11). It ships small "driver only" packages per processor - both are
# fetched and merged into ONE zip (x64/, ARM64/); the agent picks its folder.
# (Earlier releases only had big bundles with the control app - too large.)
PINNED_TAG = "26.12.3"
PINNED_ASSETS = {
    "x64": f"https://github.com/{DEFAULT_REPO}/releases/download/{PINNED_TAG}/VirtualDisplayDriver-x64.Driver.Only.zip",
    "ARM64": f"https://github.com/{DEFAULT_REPO}/releases/download/{PINNED_TAG}/VirtualDisplayDriver-ARM64.Driver.Only.zip",
}
PINNED_MARK = f"pinned:{DEFAULT_REPO}@{PINNED_TAG}"
PINNED_PROJECT_URL = f"https://github.com/{DEFAULT_REPO}/releases/tag/{PINNED_TAG}"

# A normal browser user agent: several download hosts answer the Python
# default ("Python-urllib/3.x") with 403 Forbidden.
_UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
       "(KHTML, like Gecko) Chrome/124.0 Safari/537.36 BYTERA-RMM")

_lock = threading.Lock()
_state = {"downloading": False, "error": "", "have": False}


def _settings() -> dict:
    try:
        return modules.get_settings("headless-screen") or {}
    except Exception:
        return {}


def _source() -> str:
    """pinned (standard: 26.12.3) | latest (newest release) | custom (driver_url)."""
    v = (_settings().get("driver_source") or "").strip().lower()
    if v not in ("pinned", "latest", "custom"):
        # Old installations: an own URL that was entered stays in use.
        v = "custom" if (_settings().get("driver_url") or "").strip() else "pinned"
    return v


def _custom_url() -> str:
    if _source() != "custom":
        return ""
    return (_settings().get("driver_url") or "").strip()


def local_sha() -> str:
    try:
        return SHA.read_text(encoding="utf-8").strip()
    except OSError:
        return ""


def local_source() -> str:
    try:
        return SRC.read_text(encoding="utf-8").strip()
    except OSError:
        return ""


def have_local() -> bool:
    return ZIP.is_file() and ZIP.stat().st_size > 0


def _local_matches() -> bool:
    """Is the cached package the one the current settings ask for?"""
    if not have_local():
        return False
    custom = _custom_url()
    src = local_source()
    if custom:
        return src == custom
    if _source() == "pinned":
        return src == PINNED_MARK and _zip_has_display_inf()
    if _source() == "custom":
        return False                       # "custom" without URL: nothing to load
    # Newest release: any package from the default source - or an older/hand-placed
    # driver.zip without a source note - is fine, as long as it really holds a
    # DISPLAY driver (an earlier resolver could pick the audio driver or the
    # control app of a release -> then load it again).
    if src == DEFAULT_MARK and not _zip_has_display_inf():
        return False
    return src in ("", DEFAULT_MARK) or not src.startswith(("http://", "https://"))


def _zip_has_display_inf() -> bool:
    import zipfile
    try:
        with zipfile.ZipFile(ZIP) as z:
            infs = [n.lower() for n in z.namelist() if n.lower().endswith(".inf")]
    except Exception:
        return False
    return any("audio" not in n and "arm64" not in n for n in infs)


def package_info() -> dict:
    """What should the agent load? {url, sha256}."""
    if _local_matches():
        # Relative server address: the agent resolves it against ITS known
        # server URL and fetches it with the agent token. This also works
        # without a configured server_url and behind a reverse proxy/tunnel.
        return {"url": "/api/headless-screen/driver.zip", "sha256": local_sha(),
                "relative": True, "needs_agent_token": True}
    custom = _custom_url()
    if custom:
        # Last resort: the backend could not get it - let the agent try itself.
        return {"url": custom, "sha256": (_settings().get("driver_sha256") or "").strip()}
    return {"url": "", "sha256": ""}


def prepare() -> dict:
    """Make sure the package for the current settings is cached on the server
    (blocking - call it in a worker thread) and return package_info()."""
    if not _local_matches():
        custom = _custom_url()
        if custom:
            _download(custom, source=custom,
                      sha256=(_settings().get("driver_sha256") or "").strip())
        elif _source() == "pinned":
            _download_pinned()
        elif _source() == "custom":
            _state["error"] = "Source \"own URL\" is chosen, but no driver_url is set."
        else:
            url = resolve_default_url()
            if url:
                _download(url, source=DEFAULT_MARK)
            elif not _state["error"]:
                _state["error"] = ("The default driver could not be resolved (no internet "
                                   "access from the server?).")
    return package_info()


def status() -> dict:
    # Source changed (e.g. update to the pinned standard 26.12.3) and the
    # package on the server is the old one -> fetch the right one now.
    if not _local_matches() and not _state["downloading"] and not _state["error"] \
            and not (_source() == "custom" and not _custom_url()):
        ensure_async()
    custom = _custom_url()
    return {"custom_url": bool(custom),
            "have_local": _local_matches(), "downloading": _state["downloading"],
            "error": _state["error"],
            "source": custom or (PINNED_PROJECT_URL if _source() == "pinned" else DEFAULT_PROJECT_URL),
            "mode": _source(), "pinned_tag": PINNED_TAG,
            "auto_default": not custom}


def _get(url: str, timeout: int = 30, accept: str = "*/*"):
    req = urllib.request.Request(url, headers={"User-Agent": _UA, "Accept": accept})
    return urllib.request.urlopen(req, timeout=timeout)


def _score(name: str) -> int:
    """Pick the DISPLAY driver for x64 from a release. Releases also contain the
    control app (VDD.Control*.zip, *.exe), an audio driver and ARM64 builds;
    release 25.7.23 named the x64 build "x86"."""
    n = name.lower()
    if not n.endswith(".zip"):
        return -99
    s = 5
    if "virtualdisplaydriver" in n or "signed-driver" in n or "iddsample" in n:
        s += 4
    if "driver.only" in n or "driver" in n:
        s += 1
    if "x64" in n or "amd64" in n or "x86" in n:
        s += 2
    if "arm" in n:
        s -= 6
    if "audio" in n or "control" in n:
        s -= 10
    return s


def resolve_default_url() -> str:
    """URL of the default driver (current release of the open-source VDD).
    Takes the best matching .zip file of the newest release. Empty on error.

    First the GitHub API; it allows only 60 requests per hour per IP without a
    login and then answers 403. In that case the public release page is read
    instead (no rate limit for normal page views)."""
    try:
        with _get(f"https://api.github.com/repos/{DEFAULT_REPO}/releases/latest",
                  timeout=20, accept="application/vnd.github+json") as r:
            rel = json.loads(r.read() or b"{}")
        zips = [a for a in rel.get("assets") or [] if (a.get("name") or "").lower().endswith(".zip")]
        zips.sort(key=lambda a: _score(a.get("name") or ""), reverse=True)
        if zips and zips[0].get("browser_download_url"):
            return zips[0]["browser_download_url"]
    except Exception as e:      # noqa: BLE001
        print(f"[headless-screen] GitHub API not usable ({e}) - trying the release page")
    try:
        with _get(DEFAULT_PROJECT_URL, timeout=20, accept="text/html") as r:
            final = r.geturl()                      # .../releases/tag/<tag>
        m = re.search(r"/releases/tag/([^/?#]+)", final)
        if not m:
            return ""
        with _get(f"https://github.com/{DEFAULT_REPO}/releases/expanded_assets/{m.group(1)}",
                  timeout=20, accept="text/html") as r:
            html = r.read().decode("utf-8", "replace")
        links = sorted(set(re.findall(r'href="(/[^"]+/releases/download/[^"]+\.zip)"', html)),
                       key=lambda h: _score(h.rsplit("/", 1)[-1]), reverse=True)
        if links:
            return "https://github.com" + links[0]
    except Exception as e:      # noqa: BLE001
        print(f"[headless-screen] default driver not resolved: {e}")
    return ""


def ensure_async(ctx=None) -> None:
    """When enabled: get the package in the background if it is not there yet.
    Without an own URL the open-source default driver is loaded automatically -
    meant for people who are not experts (no input needed)."""
    if _local_matches():
        return

    def worker():
        info = prepare()
        if ctx:
            if info.get("relative"):
                ctx.log(f"Driver package ready ({ZIP.stat().st_size // 1024} KB).")
            else:
                ctx.log("Driver package could not be loaded: " + (_state["error"] or "unknown error")
                        + " - set a driver_url in the module settings or place a driver.zip "
                          "in storage/headless-screen/.")
    threading.Thread(target=worker, daemon=True, name="hs-driver-dl").start()


def _download_pinned() -> None:
    """Fetch the driver-only packages of release 26.12.3 (x64 + ARM64) and merge
    them into one driver.zip with the folders x64/ and ARM64/."""
    import io
    import zipfile
    with _lock:
        if _state["downloading"]:
            return
        _state.update(downloading=True, error="")
    try:
        DIR.mkdir(parents=True, exist_ok=True)
        out = io.BytesIO()
        with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as dst:
            for arch, url in PINNED_ASSETS.items():
                try:
                    with _get(url, timeout=120) as r:
                        blob = r.read(64 * 1024 * 1024 + 1)
                except Exception as e:      # noqa: BLE001
                    if arch == "x64":
                        raise RuntimeError(f"{url.rsplit('/', 1)[-1]}: {e}") from None
                    print(f"[headless-screen] {arch} package not loaded ({e}) - x64 only")
                    continue
                if len(blob) > 64 * 1024 * 1024 or blob[:2] != b"PK":
                    raise RuntimeError(f"{url.rsplit('/', 1)[-1]} is not a usable ZIP")
                with zipfile.ZipFile(io.BytesIO(blob)) as src:
                    for info in src.infolist():
                        name = info.filename.replace("\\", "/")
                        if info.is_dir() or name.startswith("/") or ".." in name.split("/"):
                            continue
                        dst.writestr(f"{arch}/{name}", src.read(info))
        data = out.getvalue()
        tmp = ZIP.with_suffix(".part")
        tmp.write_bytes(data)
        tmp.replace(ZIP)
        if not _zip_has_display_inf():
            raise RuntimeError("the release packages contain no display driver INF")
        SHA.write_text(hashlib.sha256(data).hexdigest(), encoding="utf-8")
        SRC.write_text(PINNED_MARK, encoding="utf-8")
        _state["have"] = True
        print(f"[headless-screen] driver {PINNED_TAG} loaded ({len(data) // 1024} KB, x64 + ARM64)")
    except Exception as e:      # noqa: BLE001
        msg = str(e)
        if "403" in msg:
            msg += (" - GitHub refuses the server. Download the two Driver.Only ZIPs in a browser, "
                    "or place a driver.zip in storage/headless-screen/ and choose \"own URL\".")
        _state["error"] = msg
        print(f"[headless-screen] driver package could not be loaded: {msg}")
    finally:
        _state["downloading"] = False


def _download(url: str, source: str, sha256: str = "") -> None:
    with _lock:
        if _state["downloading"]:
            return
        _state.update(downloading=True, error="")
    try:
        DIR.mkdir(parents=True, exist_ok=True)
        with _get(url, timeout=180) as r:
            blob = r.read(256 * 1024 * 1024 + 1)
        if len(blob) > 256 * 1024 * 1024:
            raise RuntimeError("package larger than 256 MB")
        if blob[:2] != b"PK":
            raise RuntimeError("the download is not a ZIP file (wrong URL or a login page?)")
        digest = hashlib.sha256(blob).hexdigest()
        if sha256 and digest.lower() != sha256.lower():
            raise RuntimeError("SHA256 of the package does not match the module setting")
        tmp = ZIP.with_suffix(".part")
        tmp.write_bytes(blob)
        tmp.replace(ZIP)
        SHA.write_text(digest, encoding="utf-8")
        SRC.write_text(source, encoding="utf-8")
        _state["have"] = True
        print(f"[headless-screen] driver package loaded ({len(blob) // 1024} KB) from {url}")
    except Exception as e:      # noqa: BLE001
        msg = str(e)
        if "403" in msg:
            msg += (" - the download source refuses the server. Download the ZIP in a "
                    "browser and place it as storage/headless-screen/driver.zip, or "
                    "use another driver_url.")
        _state["error"] = msg
        print(f"[headless-screen] driver package could not be loaded: {msg}")
    finally:
        _state["downloading"] = False
