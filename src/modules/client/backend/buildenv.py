# buildenv.py (module "client") - build environment for the client packages
# ------------------------------------------------------------------
# Docker mode (default, all formats):
#   When the module is enabled, ONE build image is created:
#       bytera/rmm-client-builder:<tag>
#   Content: Ubuntu 24.04 + Wine + Windows Python with PyInstaller + wixl/msitools (MSI wizard) + rpmbuild
#           + JDK 17 + Android tools (aapt, dx, zipalign, apksigner, android-23)
#           + Python for macOS and rcodesign (macOS app).
#   It is created WITHOUT a Dockerfile build (the build endpoint changes depending on the
#   Docker version): pull the base image -> run a setup container ->
#   save it as an image (commit). That works with every Docker version.
#   Each build then runs at the push of a button in a throwaway container (without network):
#   copy the source src/client + previous packages in -> build_installers.py
#   -> result back to backend/storage/dist/client. The RMM image stays small.
#   Module off -> the build image is removed again (contains no data).
#
# Without Docker (native):
#   Linux   -> .deb/.tar/.tar.gz/.tgz/.pkg.tar.xz always, .rpm/.exe/.msi/.apk only
#              if the tools happen to be installed.
#   Windows -> additionally .exe/.zip/.msi (PyInstaller via pip, WiX as a download -
#              fetched into data/modules/client/buildtools when enabling).

from __future__ import annotations

import hashlib
import io
import json
import os
import struct
import sys
import tarfile
import threading
import time
import urllib.parse
from pathlib import Path

from app.paths import MODULES_DATA_DIR

CLIENT_DIR = Path(__file__).resolve().parents[3] / "client"
SCRIPT = CLIENT_DIR / "build_installers.py"
TOOLS_DIR = MODULES_DATA_DIR / "client" / "buildtools"      # native Windows: PyInstaller cache/WiX

BASE_IMAGE = os.environ.get("RMM_CLIENT_BUILDER_BASE", "ubuntu:24.04")
REPO = "bytera/rmm-client-builder"
LABEL = "net.bytera.rmm.client-builder"
LEGACY_LABEL = "net.rapalle.rmm.client-builder"     # build images from before the rename
NETWORK = os.environ.get("RMM_CLIENT_BUILDER_NET", "")       # empty = Docker default (bridge)
WIN_PY_FALLBACK = ("https://github.com/astral-sh/python-build-standalone/releases/download/20241016/"
                   "cpython-3.12.7+20241016-x86_64-pc-windows-msvc-install_only.tar.gz")
ALL_FORMATS = ["exe", "zip", "msi", "deb", "rpm", "pkg", "tar", "tgz", "apk", "app"]

# Setup of the build image (runs ONCE when enabling, in a container)
SETUP_SCRIPT = r"""set -e
export DEBIAN_FRONTEND=noninteractive
echo "== system packages (Wine, wixl, rpm, JDK, Android tools) ..."
apt-get update -q
apt-get install -y -q --no-install-recommends ca-certificates curl python3 python3-pip xz-utils \
    wine64 wixl msitools rpm openjdk-17-jdk-headless \
    android-sdk-platform-23 aapt apksigner zipalign dalvik-exchange
echo "== Windows-Python (python-build-standalone) ..."
URL=$(python3 - <<'PY' || true
import json, re, urllib.request
try:
    r = urllib.request.urlopen("https://api.github.com/repos/astral-sh/python-build-standalone/releases/latest", timeout=30)
    for a in json.load(r).get("assets", []):
        if re.fullmatch(r"cpython-3\.12\.\d+\+\d+-x86_64-pc-windows-msvc-install_only\.tar\.gz", a["name"]):
            print(a["browser_download_url"]); break
except Exception:
    pass
PY
)
[ -n "$URL" ] || URL="__WIN_PY_FALLBACK__"
echo "   $URL"
mkdir -p /opt/winpy
curl -fsSL -o /tmp/winpy.tgz "$URL"
tar xzf /tmp/winpy.tgz -C /opt/winpy
rm -f /tmp/winpy.tgz
echo "== PyInstaller under Wine ..."
export WINEDEBUG=-all WINEPREFIX=/opt/wineprefix PATH="$PATH:/usr/lib/wine"
WINE=$(command -v wine64 || echo /usr/lib/wine/wine64)
"$WINE" wineboot -i 2>&1 | cat || true
"$WINE" /opt/winpy/python/python.exe -m pip install -q --disable-pip-version-check --no-warn-script-location "pyinstaller>=6.0,<7" 2>&1 | cat
"$WINE" /opt/winpy/python/python.exe -c "import PyInstaller; print('   PyInstaller', PyInstaller.__version__)" 2>&1 | cat
test -d /opt/winpy/python/Lib/site-packages/PyInstaller || { echo "PyInstaller missing after the installation"; exit 3; }
echo "== parts for the macOS app ..."
KIT=/opt/mackit
for A in "arm64 aarch64 macosx_11_0_arm64" "x64 x86_64 macosx_11_0_x86_64"; do
  set -- $A
  mkdir -p "$KIT/$1"
  curl -fsSL "https://github.com/astral-sh/python-build-standalone/releases/download/20261215/cpython-3.12.16+20261215-$2-apple-darwin-install_only.tar.gz" | tar xz -C "$KIT/$1"
  python3 -m pip install -q --break-system-packages --target "$KIT/$1/site" --platform "$3" --python-version 3.12 --only-binary=:all: "cryptography>=41"
done
curl -fsSL "https://github.com/indygreg/apple-platform-rs/releases/download/apple-codesign%2F0.29.0/apple-codesign-0.29.0-x86_64-unknown-linux-musl.tar.gz" | tar xz -C "$KIT" --strip-components=1
test -x "$KIT/rcodesign" || { echo "parts for macOS missing"; exit 4; }
apt-get clean
rm -rf /var/lib/apt/lists/* /tmp/* 2>/dev/null || true
echo "RMM-BUILDER-READY"
""".replace("__WIN_PY_FALLBACK__", WIN_PY_FALLBACK)

BUILD_ENV = ["WINEDEBUG=-all", "WINEPREFIX=/opt/wineprefix", "RMM_WINPYTHON=/opt/winpy/python/python.exe",
             "RMM_MACKIT=/opt/mackit",
             "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/lib/wine",
             "PYTHONUNBUFFERED=1", "HOME=/root", "LANG=C.UTF-8"]

TAG = hashlib.sha256((BASE_IMAGE + SETUP_SCRIPT).encode()).hexdigest()[:12]
IMAGE = f"{REPO}:{TAG}"

_state: dict = {"preparing": False, "log": [], "error": "", "started": None, "finished": None,
                "container": None, "cancel": False}
_lock = threading.Lock()


# ===================================================================== Docker-API
def _ds():
    from app import docker_services
    return docker_services


def _raw(method: str, path: str, body: bytes | None = None, ctype: str = "application/json",
         timeout: float | None = 120, stream: bool = False):
    """Raw Docker call (also for tar archives and data streams)."""
    ds = _ds()
    conn = ds._UnixHTTPConnection(ds.DOCKER_SOCKET, timeout=timeout)
    headers = {"Content-Type": ctype} if body is not None else {}
    conn.request(method, path, body=body, headers=headers)
    resp = conn.getresponse()
    if resp.status >= 400:
        raw = resp.read()
        conn.close()
        try:
            msg = json.loads(raw).get("message", raw.decode(errors="replace"))
        except Exception:
            msg = raw.decode(errors="replace")
        raise RuntimeError(f"Docker: {msg} (HTTP {resp.status})")
    if stream:
        return conn, resp
    data = resp.read()
    conn.close()
    return data


def _json(method: str, path: str, body=None, timeout: float | None = 120):
    data = _raw(method, path, json.dumps(body).encode() if body is not None else None, timeout=timeout)
    try:
        return json.loads(data) if data else None
    except Exception:
        return data


def mode() -> str:
    """docker | native-windows | native-linux (+ reason if Docker is not usable)."""
    return env_info()["mode"]


def env_info() -> dict:
    try:
        from app.runtime_env import is_docker
        docker = is_docker()
    except Exception:
        docker = False
    sock = False
    if docker:
        try:
            sock = _ds().socket_available()
        except Exception:
            sock = False
    if docker and sock:
        return {"mode": "docker", "docker": True, "socket": True}
    return {"mode": "native-windows" if os.name == "nt" else "native-linux", "docker": docker, "socket": sock}


def image_ready() -> bool:
    try:
        _json("GET", f"/images/{urllib.parse.quote(IMAGE, safe='')}/json", timeout=15)
        return True
    except Exception:
        return False


def image_size() -> int:
    try:
        return int((_json("GET", f"/images/{urllib.parse.quote(IMAGE, safe='')}/json", timeout=15) or {}).get("Size") or 0)
    except Exception:
        return 0


def _log(line: str) -> None:
    line = line.rstrip()
    if not line:
        return
    _state["log"].append(line)
    del _state["log"][:-300]


def _demux(resp, on_line) -> None:
    """Pass on the Docker log stream without TTY (8-byte frames) line by line."""
    buf = b""
    while True:
        hdr = resp.read(8)
        if len(hdr) < 8:
            break
        size = struct.unpack(">I", hdr[4:8])[0]
        chunk = resp.read(size)
        buf += chunk
        while b"\n" in buf:
            ln, buf = buf.split(b"\n", 1)
            on_line(ln.decode("utf-8", "replace").replace("\r", ""))
    if buf:
        on_line(buf.decode("utf-8", "replace"))


def _host_config(network: str | None) -> dict:
    hc: dict = {"AutoRemove": False}
    if network:
        hc["NetworkMode"] = network
    return hc


def _remove_container(cid: str | None) -> None:
    if cid:
        try:
            _raw("DELETE", f"/containers/{cid}?force=1&v=1", timeout=60)
        except Exception:
            pass


# ===================================================================== create the build image
def status() -> dict:
    info = env_info()
    out = {**info, "image": IMAGE, "preparing": _state["preparing"], "log": _state["log"][-120:],
           "error": _state["error"], "started": _state["started"], "finished": _state["finished"]}
    if info["mode"] == "docker":
        out["ready"] = image_ready() if not _state["preparing"] else False
        out["size"] = image_size() if out["ready"] else 0
    else:
        out["ready"] = not _state["preparing"]
    return out


def remove_image_async() -> None:
    t = threading.Thread(target=remove_image, daemon=True, name="client-buildenv-rm")
    _state["remover"] = t
    t.start()


def prepare_async(force: bool = False) -> bool:
    """Prepare the build environment in the background. -> False if already in progress/finished."""
    rm = _state.get("remover")
    if rm is not None and rm.is_alive():          # module just switched off and on again:
        def later():                              # let the deletion finish first, then create it again
            rm.join(timeout=600)
            prepare_async(force)
        threading.Thread(target=later, daemon=True, name="client-buildenv-wait").start()
        return True
    with _lock:
        if _state["preparing"]:
            return False
        info = env_info()
        if info["mode"] == "docker" and image_ready() and not force:
            return False
        if info["mode"] == "native-linux":
            return False                # nothing to download
        _state.update({"preparing": True, "log": [], "error": "", "started": time.time(), "finished": None,
                       "cancel": False, "apt_done": False})
    target = _prepare_docker if info["mode"] == "docker" else _prepare_windows
    threading.Thread(target=_guarded, args=(target, force), daemon=True, name="client-buildenv").start()
    return True


def _guarded(fn, force) -> None:
    try:
        fn(force)
    except Exception as e:      # noqa: BLE001
        _state["error"] = str(e)
        _log(f"!! {e}")
        print(f"[client] build environment: {e}")
    finally:
        _state["preparing"] = False
        _state["finished"] = time.time()
        _state["container"] = None


def _prepare_windows(_force) -> None:
    import subprocess
    TOOLS_DIR.mkdir(parents=True, exist_ok=True)
    _log("Getting PyInstaller (pip) and WiX 3 (download) …")
    p = subprocess.run([sys.executable, str(SCRIPT), "--prepare"], capture_output=True, text=True,
                       env=dict(os.environ, RMM_CLIENT_TOOLS=str(TOOLS_DIR)), cwd=str(CLIENT_DIR), timeout=1800)
    for ln in (p.stdout + p.stderr).splitlines():
        _log(ln)
    if p.returncode:
        raise RuntimeError("The tools could not be loaded")
    _log("Build environment ready.")


def _prepare_docker(force) -> None:
    name, _, tag = BASE_IMAGE.partition(":")
    _log(f"Lade Basis-Image {BASE_IMAGE} …")
    try:
        conn, resp = _raw("POST", f"/images/create?fromImage={urllib.parse.quote(name)}&tag={tag or 'latest'}",
                          body=b"", timeout=1800, stream=True)
        try:
            for raw in resp:
                try:
                    ev = json.loads(raw)
                except Exception:
                    continue
                if ev.get("error"):
                    raise RuntimeError(ev["error"])
                st = ev.get("status", "")
                if st and "Downloading" not in st and "Extracting" not in st and "Waiting" not in st:
                    _log(f"  {st} {ev.get('id', '')}".rstrip())
        finally:
            conn.close()
    except Exception as e:      # noqa: BLE001 - offline? then a locally present base image is enough
        try:
            _json("GET", f"/images/{urllib.parse.quote(BASE_IMAGE, safe='')}/json", timeout=15)
            _log(f"  Loading not possible ({e}) – using the locally present {BASE_IMAGE}")
        except Exception:
            raise RuntimeError(f"Base image {BASE_IMAGE} could not be loaded: {e}") from None
    if _state["cancel"]:
        raise RuntimeError("cancelled")
    _log("Setting up tools (Wine, Windows Python, PyInstaller, wixl, rpm, JDK, Android) – takes a few minutes …")
    cfg = {"Image": BASE_IMAGE, "Cmd": ["bash", "-c", SETUP_SCRIPT], "Labels": {LABEL: "setup"},
           "HostConfig": _host_config(NETWORK or None)}
    cid = _json("POST", "/containers/create", cfg)["Id"]
    _state["container"] = cid
    try:
        _raw("POST", f"/containers/{cid}/start", body=b"", timeout=60)
        conn, resp = _raw("GET", f"/containers/{cid}/logs?follow=1&stdout=1&stderr=1", timeout=None, stream=True)
        try:
            _demux(resp, _setup_line)
        finally:
            conn.close()
        rc = (_json("POST", f"/containers/{cid}/wait", body={}, timeout=None) or {}).get("StatusCode", 1)
        if _state["cancel"]:
            raise RuntimeError("cancelled")
        if rc != 0 or not any("RMM-BUILDER-READY" in ln for ln in _state["log"]):
            raise RuntimeError(f"Setup failed (code {rc}) – see the log")
        _log("Saving the build image (can take a few minutes) …")
        q = urllib.parse.urlencode({"container": cid, "repo": REPO, "tag": TAG,
                                    "comment": "BYTERA RMM client build environment"})
        _json("POST", f"/commit?{q}", {"Env": BUILD_ENV, "WorkingDir": "/work/client", "Cmd": ["bash"],
                                       "Labels": {LABEL: TAG}}, timeout=600)
    finally:
        _remove_container(cid)
    _remove_stale_images()
    _log(f"Build environment ready: {IMAGE}")


def _setup_line(ln: str) -> None:
    low = ln.lower()
    if ln.startswith("== Windows-Python"):
        _state["apt_done"] = True
    # shorten the apt progress, pass on the rest
    if not _state.get("apt_done") and ln.startswith(("Get:", "Hit:", "Selecting previously", "Preparing to unpack", "Unpacking ", "Setting up ",
                      "Processing triggers", "(Reading database", "  ", "The following", "Suggested packages",
                      "Recommended packages", "Reading package lists", "Building dependency tree",
                      "Reading state information", "update-alternatives:", "Created symlink", "invoke-rc.d",
                      "Adding ", "debconf:", "Current default time zone", "Local time is", "Universal Time is",
                      "Run 'dpkg-reconfigure")):
        return
    if "debconf" in low and "falling back" in low:
        return
    _log(ln)


def _remove_stale_images() -> None:
    try:                                   # old build images (RAPALLE.net) only take up space
        for im in _json("GET", "/images/json?filters=" + urllib.parse.quote(json.dumps({"label": [LEGACY_LABEL]})),
                        timeout=30) or []:
            _raw("DELETE", f"/images/{im['Id']}?force=1", timeout=300)
    except Exception:
        pass
    try:
        imgs = _json("GET", "/images/json?filters=" + urllib.parse.quote(json.dumps({"label": [LABEL]})), timeout=30) or []
    except Exception:
        return
    for im in imgs:
        tags = im.get("RepoTags") or []
        if IMAGE in tags:
            continue
        try:
            _raw("DELETE", f"/images/{im['Id']}?force=1", timeout=120)
        except Exception:
            pass


def remove_image() -> None:
    """Module off: remove the build image (and leftovers) - it contains no data."""
    _state["cancel"] = True
    _remove_container(_state.get("container"))
    if env_info()["mode"] != "docker":
        return
    try:
        cs = _json("GET", "/containers/json?all=1&filters=" + urllib.parse.quote(json.dumps({"label": [LABEL]})),
                   timeout=30) or []
        for c in cs:
            _remove_container(c.get("Id"))
    except Exception:
        pass
    try:
        imgs = _json("GET", "/images/json?filters=" + urllib.parse.quote(json.dumps({"label": [LABEL]})), timeout=30) or []
        for im in imgs:
            _raw("DELETE", f"/images/{im['Id']}?force=1", timeout=300)
    except Exception as e:      # noqa: BLE001
        print(f"[client] the build image could not be removed: {e}")


# ===================================================================== building in the container
def _is_pkg(name: str) -> bool:
    low = name.lower()
    return low.startswith(("bytera", "rapalle")) and low.endswith(   # rapalle* = packages from before the rename
        (".exe", ".msi", ".zip", ".deb", ".rpm", ".pkg.tar.xz", ".tar.gz", ".tgz", ".tar", ".apk"))


def _source_tar(out_dir: Path) -> bytes:
    """tar with work/client (source, without release/tests) and out/ (previous packages)."""
    buf = io.BytesIO()
    skip = {"release", "tests", "__pycache__", ".buildtools", ".pytest_cache"}
    with tarfile.open(fileobj=buf, mode="w") as tf:
        def add_dir(arc):
            ti = tarfile.TarInfo(arc)
            ti.type, ti.mode, ti.mtime = tarfile.DIRTYPE, 0o755, int(time.time())
            tf.addfile(ti)
        add_dir("work")
        add_dir("work/client")
        add_dir("out")
        for p in sorted(CLIENT_DIR.rglob("*")):
            rel = p.relative_to(CLIENT_DIR)
            if any(part in skip for part in rel.parts):
                continue
            tf.add(p, arcname=f"work/client/{rel.as_posix()}", recursive=False)
        if out_dir.is_dir():
            for p in out_dir.iterdir():
                if p.is_file() and _is_pkg(p.name):
                    tf.add(p, arcname=f"out/{p.name}", recursive=False)
    return buf.getvalue()


def run_in_container(args: list[str], out_dir: Path, on_line, on_container) -> int:
    """Run build_installers.py in the build image and sync out_dir with the result.
    on_container(cid) gets the container ID (for stopping). Returns: exit code (-1 = cancelled)."""
    if not image_ready():
        raise RuntimeError("The build environment is not ready yet (module settings → “Prepare build environment”).")
    # create /out beforehand: if the build fails early, the sync would otherwise not find "/out"
    cfg = {"Image": IMAGE, "Cmd": ["sh", "-c", 'mkdir -p /out && exec python3 -u /work/client/build_installers.py --out /out "$@"',
                                   "sh", *args],
           "WorkingDir": "/work/client", "Env": BUILD_ENV, "Labels": {LABEL: "build"},
           "HostConfig": {"AutoRemove": False, "NetworkMode": "none"}}
    cid = _json("POST", "/containers/create", cfg)["Id"]
    on_container(cid)
    try:
        _raw("PUT", f"/containers/{cid}/archive?path=/", body=_source_tar(out_dir), ctype="application/x-tar",
             timeout=600)
        _raw("POST", f"/containers/{cid}/start", body=b"", timeout=60)
        conn, resp = _raw("GET", f"/containers/{cid}/logs?follow=1&stdout=1&stderr=1", timeout=None, stream=True)
        try:
            _demux(resp, on_line)
        finally:
            conn.close()
        try:
            rc = (_json("POST", f"/containers/{cid}/wait", body={}, timeout=None) or {}).get("StatusCode", 1)
        except Exception:
            return -1                    # the container was removed (by stopping)
        if rc in (137, 143):             # SIGKILL/SIGTERM -> stop
            return -1
        # Get the result: /out completely, then sync storage/dist/client
        try:
            conn, resp = _raw("GET", f"/containers/{cid}/archive?path=/out", timeout=600, stream=True)
        except Exception as e:  # noqa: BLE001
            on_line(f"No packages to collect (/out): {e}")
            return rc or 1
        try:
            data = resp.read()
        finally:
            conn.close()
        result: dict[str, bytes] = {}
        with tarfile.open(fileobj=io.BytesIO(data)) as tf:
            for m in tf.getmembers():
                name = Path(m.name).name
                if m.isfile() and _is_pkg(name) and "/" not in name:
                    f = tf.extractfile(m)
                    if f:
                        result[name] = f.read()
        out_dir.mkdir(parents=True, exist_ok=True)
        for p in out_dir.iterdir():                  # also remove (old) versions removed by the script here
            if p.is_file() and _is_pkg(p.name) and p.name not in result:
                p.unlink()
        for name, b in result.items():
            dest = out_dir / name
            if not dest.exists() or dest.read_bytes() != b:
                tmp = dest.with_name("." + name + ".tmp")
                tmp.write_bytes(b)
                os.replace(tmp, dest)
        return rc
    finally:
        _remove_container(cid)


def kill_container(cid: str | None) -> None:
    if not cid:
        return
    try:
        _raw("POST", f"/containers/{cid}/kill", body=b"", timeout=30)
    except Exception:
        pass
