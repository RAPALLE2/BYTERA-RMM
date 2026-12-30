"""
offline_cache.py - local package cache for air-gapped installations (Core)
=========================================================================

Goal: after the installation the RMM works WITHOUT any connection to the
internet. The only thing new agents still fetched from outside were the
Python packages (PyPI) and - on Windows without Python - the Python
installer (python.org). Both are now served by the RMM itself:

    storage/dist/offline/            -> public under /dist/offline/
        python-3.12.4-amd64.exe      Windows Python installer
        *.whl                        wheels of agent/requirements.txt for
                                     Windows x64 and Linux x86_64/arm64,
                                     Python 3.9 - 3.13

The install/update scripts (enrollment_routes.py) and the agent itself
(PIP_FIND_LINKS in its .env) use /dist/offline/ as additional package
source; pip takes the local files first and only asks PyPI for what is
missing - with short timeouts, so an offline network does not hang.

Fill the cache ONCE while the server is online (install time):
    * automatically on the first start (background job "offline.build"),
    * Dashboard: Distribution -> "Prepare offline packages", or
    * CLI: python -m app.offline_cache   (inside src/backend)

Limits (logged): packages that only exist as source (e.g. evdev for pynput
on Linux) cannot be downloaded as wheels; the client needs them from its
own package mirror or a compiler. Linux system packages (python3-venv,
unzip, curl) still come from the distribution's own repositories/mirror.
"""
from __future__ import annotations

import asyncio
import re
import shutil
import sys
import tempfile
import urllib.request
from pathlib import Path

from app.paths import AGENT_DIR, DIST_DIR

FOLDER = "offline"
PY_WIN_VERSION = "3.12.4"
PY_WIN_FILE = f"python-{PY_WIN_VERSION}-amd64.exe"
PY_WIN_URL = f"https://www.python.org/ftp/python/{PY_WIN_VERSION}/{PY_WIN_FILE}"

PY_VERSIONS = ["3.9", "3.10", "3.11", "3.12", "3.13"]
# (label, pip --platform tags, sys_platform for evaluating the markers)
TARGETS = [
    ("Windows x64", ["win_amd64"], "win32"),
    ("Linux x86_64", ["manylinux2014_x86_64", "manylinux_2_17_x86_64", "manylinux_2_28_x86_64", "musllinux_1_1_x86_64"], "linux"),
    ("Linux arm64", ["manylinux2014_aarch64", "manylinux_2_17_aarch64", "manylinux_2_28_aarch64"], "linux"),
]


def folder() -> Path:
    d = DIST_DIR / FOLDER
    d.mkdir(parents=True, exist_ok=True)
    return d


def status() -> dict:
    d = folder()
    wheels = list(d.glob("*.whl"))
    return {
        "folder": str(d),
        "wheels": len(wheels),
        "python_installer": (d / PY_WIN_FILE).is_file(),
        "size": sum(f.stat().st_size for f in d.iterdir() if f.is_file()),
        "ready": bool(wheels),
    }


def _requirements_for(sys_platform: str) -> list[str]:
    """agent/requirements.txt with the environment markers evaluated for the
    TARGET platform (pip download evaluates markers for the running server,
    which is Linux - Windows-only packages would be skipped otherwise)."""
    out = []
    for line in (AGENT_DIR / "requirements.txt").read_text(encoding="utf-8").splitlines():
        line = line.split("#", 1)[0].strip()
        if not line:
            continue
        req, _, marker = line.partition(";")
        marker = marker.strip()
        if marker:
            m = re.search(r'sys_platform\s*==\s*["\']([^"\']+)["\']', marker)
            if m and m.group(1) != sys_platform:
                continue
            m = re.search(r'sys_platform\s*!=\s*["\']([^"\']+)["\']', marker)
            if m and m.group(1) == sys_platform:
                continue
        out.append(req.strip())
    return out


# Packages whose own dependencies pip evaluates for the RUNNING server (Linux)
# instead of the target: fetched with --no-deps + these pure-Python deps.
# evdev (pynput on Linux) only exists as source -> the source archive is
# stored too, a client with a compiler can build it offline.
NO_DEPS_EXTRA = {"pynput": {"win32": ["six"], "linux": ["six", "python-xlib"]}}
SOURCE_ONLY = {"linux": ["evdev"]}


async def _pip_download(args: list[str], log, binary_only: bool = True) -> tuple[int, str]:
    proc = await asyncio.create_subprocess_exec(
        sys.executable, "-m", "pip", "download", "--disable-pip-version-check", "--no-input",
        *(["--only-binary=:all:"] if binary_only else []), *args,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT)
    out, _ = await proc.communicate()
    text = out.decode("utf-8", "replace")
    return proc.returncode, text


async def build(log=print, progress=lambda pct, detail: None, cancelled=lambda: False) -> dict:
    """Downloads the Python installer + all agent wheels into storage/dist/offline/."""
    d = folder()
    missing: set[str] = set()
    steps = len(TARGETS) * len(PY_VERSIONS) + 1
    step = 0

    # 1) Windows Python installer
    target = d / PY_WIN_FILE
    if target.is_file() and target.stat().st_size > 10_000_000:
        log(f"✓ {PY_WIN_FILE} already present")
    else:
        log(f"Downloading {PY_WIN_URL} …")
        try:
            tmp = target.with_suffix(".part")
            await asyncio.to_thread(urllib.request.urlretrieve, PY_WIN_URL, str(tmp))
            tmp.replace(target)
            log(f"✓ {PY_WIN_FILE} ({target.stat().st_size // 1_000_000} MB)")
        except Exception as e:                       # offline -> the rest still makes sense
            log(f"⚠ Python installer not downloaded: {e}")
    step += 1
    progress(step / steps * 100, "Python installer")

    # 2) wheels per platform and Python version
    for label, platforms, sys_plat in TARGETS:
        reqs = _requirements_for(sys_plat) + ["pip", "setuptools", "wheel"]
        for ver in PY_VERSIONS:
            if cancelled():
                raise asyncio.CancelledError()
            step += 1
            progress(step / steps * 100, f"{label} · Python {ver}")
            plat_args = [a for p in platforms for a in ("--platform", p)]
            base = [*plat_args, "--python-version", ver, "--implementation", "cp", "-d", str(d)]
            code, text = await _pip_download([*base, *reqs], log)
            if code == 0:
                log(f"✓ {label} · Python {ver}")
                continue
            # one package without wheel lets the whole call fail -> one by one
            ok = 0
            for r in reqs:
                c2, t2 = await _pip_download([*base, r], log)
                name = re.split(r"[<>=!\[ ;]", r, 1)[0]
                if c2 != 0 and name.lower() in NO_DEPS_EXTRA:
                    extra = NO_DEPS_EXTRA[name.lower()].get(sys_plat, [])
                    c2, t2 = await _pip_download([*base, "--no-deps", r, *extra], log)
                if c2 == 0:
                    ok += 1
                else:
                    missing.add(f"{name} ({label}, py{ver})")
            log(f"◐ {label} · Python {ver}: {ok}/{len(reqs)} packages as wheels")
        for src in SOURCE_ONLY.get(sys_plat, []):       # once per platform
            c3, _ = await _pip_download(["--no-deps", "--no-binary=:all:", "-d", str(d), src], log, binary_only=False)
            log(("✓ " if c3 == 0 else "⚠ ") + f"{src} (source, needs a compiler on the client)")

    # pip writes no duplicates; remove broken leftovers
    for f in d.glob("*.part"):
        f.unlink(missing_ok=True)
    st = status()
    if missing:
        log("Not available as wheel (client needs its own mirror/compiler): "
            + ", ".join(sorted(missing)[:40]) + (" …" if len(missing) > 40 else ""))
    log(f"Done: {st['wheels']} wheels, {st['size'] // 1_000_000} MB in /dist/{FOLDER}/")
    return {**st, "missing": sorted(missing)}


def pip_find_links(backend_url: str) -> str:
    """Value for pip --find-links / PIP_FIND_LINKS (HTML list of the folder)."""
    return f"{backend_url.rstrip('/')}/dist/{FOLDER}/"


def pip_trusted_host(backend_url: str) -> str:
    """Host for pip's trusted-host (plain http or a self-signed certificate)."""
    from urllib.parse import urlsplit
    return urlsplit(backend_url).hostname or ""


async def auto_build_on_first_start() -> None:
    """First start of a fresh installation: fill the cache in the background if
    it is empty and the internet is reachable. Never blocks the start."""
    try:
        if status()["wheels"]:
            return
        try:
            await asyncio.to_thread(urllib.request.urlopen, "https://pypi.org/simple/pip/", None, 6)
        except Exception:
            print("[offline] cache empty and no internet - skipped (Distribution -> 'Prepare offline packages')")
            return
        from app import bgjobs

        async def work(job):
            return await build(log=job.log, progress=lambda p, t: job.update(pct=p, detail=t),
                               cancelled=lambda: job.cancelled)
        bgjobs.start("offline.build", None, title="Prepare offline packages (first start)",
                     user=None, runner=work, perm="manage_dist")
    except Exception as e:
        print(f"[offline] auto build failed: {e}")


if __name__ == "__main__":       # python -m app.offline_cache
    res = asyncio.run(build())
    sys.exit(0 if res.get("wheels") else 1)
