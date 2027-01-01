# updater.py - updates of the desktop app (Windows/Linux/macOS), standard library only
# ----------------------------------------------------------------------------
# Source: GET <server>/client-dist/info (public) - newest packages per format.
# The app detects itself how it was installed and takes the matching package:
#   exe   Windows, single ByteraClient.exe (e.g. installed via a PowerShell command)
#         -> load the new .exe, a helper script swaps it after exit and restarts
#   msi   Windows, installed under "Program Files" (.msi)
#         -> install the new MSI silently (MajorUpgrade), then restart
#   deb   Linux, /opt/bytera-client (.deb) -> pkexec apt-get install (admin prompt)
#   rpm   Linux, /opt/bytera-client (.rpm) -> pkexec dnf/zypper/yum/rpm (admin prompt)
#   pkg   Linux, /opt/bytera-client (.pkg.tar.xz, Arch) -> pkexec pacman -U (admin prompt)
#   tar   Linux, ~/.local/share/bytera-client (.tar.gz) -> replace the files, restart
#   app   macOS, "BYTERA RMM.app" -> a helper script swaps the app after exit and restarts
# Downloads can be cancelled (cancel()).

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import threading
import urllib.request
from pathlib import Path

from . import __version__
from .features import FeatureError

_cancel = threading.Event()
EXT = {"exe": ".exe", "msi": ".msi", "deb": ".deb", "rpm": ".rpm", "pkg": ".pkg.tar.xz", "tar": ".tar.gz", "app": ".zip"}


class Cancelled(Exception):
    pass


def cancel() -> None:
    _cancel.set()


def vtuple(v: str) -> tuple:
    try:
        return tuple(int(x) for x in (v or "0").split("."))
    except ValueError:
        return (0,)


def app_dir() -> Path:
    return Path(__file__).resolve().parents[1]


MARKER = ".bytera-install"      # only in installed packages (.deb/.rpm/.pkg/.tar) - content: deb | rpm | pkg | tar


def mac_bundle() -> Path | None:
    """…/BYTERA RMM.app (None = not started from an app)."""
    return next((p for p in Path(sys.executable).resolve().parents if p.suffix == ".app"), None)


def mac_arch() -> str:
    import platform
    return "arm64" if platform.machine() == "arm64" else "x64"


def install_kind() -> str | None:
    """How is the app installed? None = started from source (then NO auto update -
    otherwise an update would overwrite the source folder)."""
    if os.name == "nt":
        if not getattr(sys, "frozen", False):
            return None
        exe = str(Path(sys.executable).resolve()).lower()
        pf = [os.environ.get(k, "").lower() for k in ("ProgramFiles", "ProgramFiles(x86)", "ProgramW6432")]
        return "msi" if any(p and exe.startswith(p) for p in pf) else "exe"
    if sys.platform == "darwin":
        return "app" if getattr(sys, "frozen", False) and mac_bundle() else None
    try:
        kind = (app_dir() / MARKER).read_text(encoding="utf-8").strip()
    except OSError:
        return None
    return kind if kind in ("deb", "rpm", "pkg", "tar") else None


def check(api) -> dict:
    """-> {current, latest, newer: bool, kind, file: {...}|None, reason}"""
    kind = install_kind()
    out = {"current": __version__, "latest": None, "newer": False, "kind": kind, "file": None, "reason": ""}
    if kind is None:
        out["reason"] = "Started from source – please install updates via the package."
        return out
    info = api.request("GET", "/client-dist/info", auth=False)
    plat = "windows" if os.name == "nt" else "macos" if kind == "app" else "linux"
    cand = [f for f in info.get("files", []) if f.get("platform") == plat and f.get("ext") == EXT[kind]
            and (kind != "app" or f.get("arch") == mac_arch())]
    if not cand:
        out["reason"] = "There is no matching package on the server."
        return out
    best = max(cand, key=lambda f: vtuple(f.get("version")))
    out["latest"], out["file"] = best.get("version"), best
    out["newer"] = vtuple(best.get("version")) > vtuple(__version__)
    return out


def download(api, file: dict, progress=None) -> Path:
    """Load a package into a temp folder (cancellable)."""
    _cancel.clear()
    dest = Path(tempfile.mkdtemp(prefix="bytera-update-")) / file["name"]
    req = urllib.request.Request(api.server + file["url"], headers={"User-Agent": f"ByteraClient/{__version__}"})
    with urllib.request.urlopen(req, timeout=60, context=api._ctx()) as r, open(dest, "wb") as fh:
        total = int(r.headers.get("Content-Length") or 0)
        done = 0
        while True:
            if _cancel.is_set():
                fh.close()
                shutil.rmtree(dest.parent, ignore_errors=True)
                raise Cancelled()
            chunk = r.read(256 * 1024)
            if not chunk:
                break
            fh.write(chunk)
            done += len(chunk)
            if progress and total:
                progress(done, total)
    return dest


def apply(kind: str, pkg: Path) -> str:
    """Apply the update. -> "exit" (the app must exit now) | "restart" (the app restarts itself)."""
    if kind == "exe":
        exe = Path(sys.executable).resolve()
        bat = pkg.parent / "update.cmd"
        bat.write_text(
            "@echo off\r\n"
            f":waitloop\r\ntasklist /FI \"PID eq {os.getpid()}\" | find \"{os.getpid()}\" >nul && (timeout /t 1 /nobreak >nul & goto waitloop)\r\n"
            f"move /y \"{pkg}\" \"{exe}\" >nul\r\nstart \"\" \"{exe}\"\r\n(goto) 2>nul & del \"%~f0\"\r\n", encoding="utf-8")
        subprocess.Popen(["cmd", "/c", str(bat)], creationflags=0x00000008 | 0x08000000, close_fds=True)
        return "exit"
    if kind == "msi":
        exe = Path(sys.executable).resolve()
        bat = pkg.parent / "update.cmd"
        bat.write_text("@echo off\r\n"
                       f"msiexec /i \"{pkg}\" /passive /norestart\r\n"
                       f"start \"\" \"{exe}\"\r\n", encoding="utf-8")
        subprocess.Popen(["cmd", "/c", str(bat)], creationflags=0x00000008 | 0x08000000, close_fds=True)
        return "exit"
    if kind == "app":
        app, new = mac_bundle(), pkg.parent / "new"
        if not os.access(app.parent, os.W_OK):
            raise FeatureError(f"No permission to replace the app in {app.parent}. Please install the new version by hand.")
        r = subprocess.run(["/usr/bin/ditto", "-x", "-k", str(pkg), str(new)], capture_output=True, text=True)
        src = next(new.glob("*.app"), None)
        if r.returncode != 0 or not src:
            raise FeatureError("Update package incomplete")
        # paths as arguments ($1..$4), never inside the script text
        script = ('while kill -0 "$1" 2>/dev/null; do sleep 1; done; rm -rf "$3.old"; '
                  'mv "$3" "$3.old" && { mv "$2" "$3" || mv "$3.old" "$3"; }; '
                  'rm -rf "$3.old" "$4"; /usr/bin/open "$3"')
        subprocess.Popen(["/bin/sh", "-c", script, "update", str(os.getpid()), str(src), str(app), str(pkg.parent)],
                         start_new_session=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        return "exit"
    if kind == "tar":
        tmp = Path(tempfile.mkdtemp(prefix="bytera-tar-"))
        with tarfile.open(pkg) as tf:
            for m in tf.getmembers():                 # only extract clean paths
                if m.name.startswith("/") or ".." in Path(m.name).parts:
                    raise FeatureError("Invalid update package")
            tf.extractall(tmp)
        src = next(tmp.glob("bytera-client-*/app"), None)
        if not src:
            raise FeatureError("Update package incomplete")
        shutil.copytree(src, app_dir(), dirs_exist_ok=True)
        shutil.rmtree(tmp, ignore_errors=True)
        return "restart"
    if kind == "deb":
        if not shutil.which("pkexec"):
            raise FeatureError(f"Please install the update as administrator:\nsudo apt install {pkg}")
        r = subprocess.run(["pkexec", "apt-get", "install", "-y", str(pkg)], capture_output=True, text=True)
        if r.returncode != 0:
            raise FeatureError(f"Installation cancelled or failed:\n{(r.stderr or r.stdout)[-500:]}")
        return "restart"
    if kind in ("rpm", "pkg"):
        if kind == "pkg":
            cmd, hint = ["pacman", "-U", "--noconfirm", str(pkg)], f"sudo pacman -U {pkg}"
        elif shutil.which("dnf"):
            cmd, hint = ["dnf", "install", "-y", str(pkg)], f"sudo dnf install {pkg}"
        elif shutil.which("zypper"):
            cmd, hint = ["zypper", "--non-interactive", "install", "--allow-unsigned-rpm", str(pkg)], f"sudo zypper install {pkg}"
        elif shutil.which("yum"):
            cmd, hint = ["yum", "install", "-y", str(pkg)], f"sudo yum install {pkg}"
        else:
            cmd, hint = ["rpm", "-U", "--replacepkgs", str(pkg)], f"sudo rpm -U {pkg}"
        if not shutil.which("pkexec"):
            raise FeatureError(f"Please install the update as administrator:\n{hint}")
        r = subprocess.run(["pkexec", *cmd], capture_output=True, text=True)
        if r.returncode != 0:
            raise FeatureError(f"Installation cancelled or failed:\n{(r.stderr or r.stdout)[-500:]}")
        return "restart"
    raise FeatureError("Unknown installation type")


def restart() -> None:
    """Restart the app (Linux)."""
    launcher = "/usr/bin/bytera-client" if install_kind() in ("deb", "rpm", "pkg") else str(app_dir() / "bytera-client.py")
    args = [launcher] if launcher.startswith("/usr/bin") else [sys.executable, launcher]
    os.execv(args[0], args)
