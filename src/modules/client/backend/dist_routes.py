# dist_routes.py (Modul "client")
# -------------------------------
# Installation of the client app - as with the agent in three ways:
#
#   1) Command (one-liner, downloads the matching package and sets everything up):
#        PowerShell  irm <server>/client-dist/install.ps1 | iex
#        CMD         curl -fsSLo %TEMP%\rmmc.cmd <server>/client-dist/install.cmd && %TEMP%\rmmc.cmd
#        Linux       curl -fsSL <server>/client-dist/install.sh | sh
#   2) Package:  .zip (Windows), .tar / .tar.gz / .tgz (Linux)
#   3) File:     .exe, .msi (Windows), .deb, .rpm, .pkg.tar.xz (Linux), .apk (Android)
#
# All ways enter the server address into the app right away (settings.json),
# so you only have to sign in. The files contain NO
# secrets - therefore these addresses are reachable without login
# (just like /agent-dist for the agent).
#
# Where the packages come from (newer/same-named files in storage win):
#   src/client/release/        included, built by src/client/build_installers.py
#   backend/storage/dist/client/  uploaded (module settings) or self-built
#                                 (= also rmm.url/dist/client; included packages are
#                                 mirrored there but still count as "release")

from __future__ import annotations

import json
import re
from pathlib import Path

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse, PlainTextResponse

from app.paths import DIST_CLIENT_DIR

router = APIRouter(tags=["client-dist"])

RELEASE_DIR = Path(__file__).resolve().parents[3] / "client" / "release"
UPLOAD_DIR = DIST_CLIENT_DIR

PLATFORM_EXT = {
    "windows": (".exe", ".msi", ".msix", ".zip"),
    "linux": (".deb", ".rpm", ".pkg.tar.xz", ".tar.gz", ".tgz", ".tar", ".appimage", ".flatpak", ".run"),
    "macos": (".dmg", ".zip"),
    "android": (".apk", ".aab"),
    "ios": (".ipa",),
}
KIND = {".exe": "file", ".msi": "file", ".msix": "file", ".deb": "file", ".rpm": "file", ".pkg.tar.xz": "file",
        ".appimage": "file",
        ".apk": "file", ".aab": "file", ".dmg": "file", ".ipa": "file", ".zip": "package", ".tar": "package", ".tar.gz": "package", ".tgz": "package",
        ".run": "package", ".flatpak": "package"}


def ext_of(name: str) -> str:
    low = name.lower()
    for e in (".pkg.tar.xz", ".tar.gz"):
        if low.endswith(e):
            return e
    return Path(low).suffix


def platform_of(name: str) -> str | None:
    low = name.lower()
    for plat, exts in PLATFORM_EXT.items():
        if low.endswith(exts):
            if low.endswith(".zip") and (plat == "macos") != ("macos" in low):
                continue
            if low.endswith(".zip") and plat == "windows" and "win" not in low:
                continue
            return plat
    return None


def arch_of(name: str) -> str:
    """macOS packages exist per processor: arm64 (Apple chip) | x64 (Intel). Others: ""."""
    m = re.search(r"-macos-(arm64|x64)\.", name.lower())
    return m.group(1) if m else ""


def _source(f: Path) -> str:
    """'release' = included (also the copy mirrored into dist/client), otherwise 'upload'."""
    if f.parent != UPLOAD_DIR:
        return "release"
    rel = RELEASE_DIR / f.name
    try:
        if rel.is_file() and rel.stat().st_size == f.stat().st_size:
            return "release"
    except OSError:
        pass
    return "upload"


def files() -> list[dict]:
    """All available packages (uploaded ones override included ones)."""
    found: dict[str, Path] = {}
    for d in (RELEASE_DIR, UPLOAD_DIR):
        if d.is_dir():
            for f in d.iterdir():
                if f.is_file() and platform_of(f.name):
                    found[f.name] = f
    out = []
    for name, f in found.items():
        m = re.search(r"(\d+\.\d+(?:\.\d+)?)", name)
        out.append({"name": name, "platform": platform_of(name), "ext": ext_of(name), "kind": KIND.get(ext_of(name), "file"),
                    "version": m.group(1) if m else "", "arch": arch_of(name), "size": f.stat().st_size, "mtime": int(f.stat().st_mtime * 1000),
                    "url": f"/client-dist/files/{name}", "source": _source(f)})
    # Per platform + format only offer the NEWEST version (same version: built/uploaded before included)
    def _vt(x):
        try:
            return tuple(int(p) for p in (x["version"] or "0").split("."))
        except ValueError:
            return (0,)
    best: dict[tuple, dict] = {}
    for x in out:
        k = (x["platform"], x["ext"], x["arch"])
        cur = best.get(k)
        if cur is None or (_vt(x), x["source"] == "upload") > (_vt(cur), cur["source"] == "upload"):
            best[k] = x
    out = list(best.values())
    # recommended format first (e.g. Windows: .exe before .msi before .zip)
    pref = {p: list(e) for p, e in PLATFORM_EXT.items()}
    rank = lambda x: pref[x["platform"]].index(x["ext"]) if x["ext"] in pref[x["platform"]] else 99   # noqa: E731
    return sorted(out, key=lambda x: (x["platform"], rank(x), -x["mtime"]))


def path_of(name: str) -> Path:
    if "/" in name or "\\" in name or name.startswith(".") or not platform_of(name):
        raise HTTPException(400, "Invalid file name")
    for d in (UPLOAD_DIR, RELEASE_DIR):
        p = d / name
        if p.is_file():
            return p
    raise HTTPException(404, "Not found")


def newest(plat: str, exts: tuple[str, ...]) -> dict | None:
    for e in exts:
        cand = [f for f in files() if f["platform"] == plat and f["ext"] == e]
        if cand:
            return sorted(cand, key=lambda x: -x["mtime"])[0]
    return None


def _base(request: Request) -> str:
    try:
        from router.enrollment_routes import _backend_url
        return _backend_url(request).rstrip("/")
    except Exception:
        return str(request.base_url).rstrip("/")


@router.get("/client-dist/files/{name}")
def dist_file(name: str):
    p = path_of(name)
    return FileResponse(p, filename=p.name, media_type="application/octet-stream")


# ------------------------------------------------------------------ Windows
@router.get("/client-dist/install.ps1", response_class=PlainTextResponse)
def install_ps1(request: Request):
    base = _base(request)
    exe = newest("windows", (".exe",))
    if not exe:
        return PlainTextResponse('Write-Host "There is no Windows package (.exe) on the server yet." -ForegroundColor Red\n')
    settings = json.dumps({"server": base})
    return PlainTextResponse(f"""# BYTERA RMM client - installation for the current user (Windows 10/11)
#   irm {base}/client-dist/install.ps1 | iex
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$dir  = Join-Path $env:LOCALAPPDATA 'Programs\\ByteraClient'
$exe  = Join-Path $dir 'ByteraClient.exe'
New-Item -ItemType Directory -Force -Path $dir | Out-Null
Write-Host 'Lade BYTERA RMM Client {exe["version"]} ...'
Get-Process ByteraClient -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Invoke-WebRequest -UseBasicParsing -Uri '{base}{exe["url"]}' -OutFile $exe
# Preset the server address (only if nothing is set up yet)
$cfgDir = Join-Path $env:APPDATA 'ByteraClient'
$cfg = Join-Path $cfgDir 'settings.json'
# Rename: take over the settings of the installation under the old name (RAPALLE.net RMM)
$oldCfg = Join-Path $env:APPDATA 'RapalleClient'
if ((Test-Path $oldCfg) -and -not (Test-Path $cfgDir)) {{ Copy-Item $oldCfg $cfgDir -Recurse -Force }}
if (-not (Test-Path $cfg)) {{
  New-Item -ItemType Directory -Force -Path $cfgDir | Out-Null
  [IO.File]::WriteAllText($cfg, '{settings}')
}}
# Shortcuts: start menu + desktop
$sh = New-Object -ComObject WScript.Shell
foreach ($lnkDir in @([Environment]::GetFolderPath('Programs'), [Environment]::GetFolderPath('Desktop'))) {{
  $l = $sh.CreateShortcut((Join-Path $lnkDir 'BYTERA RMM.lnk'))
  $l.TargetPath = $exe; $l.WorkingDirectory = $dir; $l.IconLocation = "$exe,0"; $l.Save()
}}
# Remove the old program file + shortcuts (RAPALLE.net RMM)
Get-Process RapalleClient -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Remove-Item -Recurse -Force (Join-Path $env:LOCALAPPDATA 'Programs\\RapalleClient') -ErrorAction SilentlyContinue
foreach ($lnkDir in @([Environment]::GetFolderPath('Programs'), [Environment]::GetFolderPath('Desktop'))) {{
  Remove-Item -Force (Join-Path $lnkDir 'RAPALLE.net RMM.lnk') -ErrorAction SilentlyContinue
}}
Write-Host 'Installed. Starting the client ...' -ForegroundColor Green
Start-Process $exe
""", media_type="text/plain; charset=utf-8")


@router.get("/client-dist/install.cmd", response_class=PlainTextResponse)
def install_cmd(request: Request):
    base = _base(request)
    return PlainTextResponse(
        "@echo off\r\n"
        "rem BYTERA RMM client - installation (calls the PowerShell script)\r\n"
        f"powershell -NoProfile -ExecutionPolicy Bypass -Command \"irm '{base}/client-dist/install.ps1' | iex\"\r\n"
        "if errorlevel 1 pause\r\n", media_type="text/plain; charset=utf-8")


# ------------------------------------------------------------------ Linux
def _install_mac(base: str) -> str:
    """Start of install.sh: on a Mac it installs "BYTERA RMM.app" (loaded with curl, so macOS does not block it)."""
    urls = {f["arch"]: base + f["url"] for f in files() if f["platform"] == "macos" and f["ext"] == ".zip"}
    settings = json.dumps({"server": base})
    return f"""if [ "$(uname -s)" = "Darwin" ]; then
  if [ "$(sysctl -n hw.optional.arm64 2>/dev/null)" = "1" ]; then URL="{urls.get('arm64', '')}"; else URL="{urls.get('x64', '')}"; fi
  if [ -z "$URL" ]; then echo "There is no macOS package for this processor on the server yet."; exit 1; fi
  set -e
  TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
  DIR=/Applications; [ -w "$DIR" ] || {{ DIR="$HOME/Applications"; mkdir -p "$DIR"; }}
  echo "Downloading BYTERA RMM ..."
  curl -fsSL "$URL" -o "$TMP/client.zip"
  ditto -x -k "$TMP/client.zip" "$TMP/new"
  [ -d "$TMP/new/BYTERA RMM.app" ] || {{ echo "The package is incomplete."; exit 1; }}
  pkill -f "BYTERA RMM.app/Contents/MacOS" 2>/dev/null || true
  rm -rf "$DIR/BYTERA RMM.app"
  mv "$TMP/new/BYTERA RMM.app" "$DIR/"
  CFG="$HOME/Library/Application Support/ByteraClient"
  if [ ! -f "$CFG/settings.json" ]; then mkdir -p "$CFG"; printf '%s' '{settings}' > "$CFG/settings.json"; fi
  open "$DIR/BYTERA RMM.app"
  echo "Done. BYTERA RMM is in $DIR."
  exit 0
fi
"""


@router.get("/client-dist/install.sh", response_class=PlainTextResponse)
def install_sh(request: Request):
    base = _base(request)
    deb = newest("linux", (".deb",))
    rpm = newest("linux", (".rpm",))
    pkg = newest("linux", (".pkg.tar.xz",))
    tgz = newest("linux", (".tar.gz", ".tgz", ".tar"))
    mac = _install_mac(base)
    if not (deb or rpm or pkg or tgz):
        return PlainTextResponse("#!/bin/sh\n" + mac + 'echo "There is no Linux package on the server yet."; exit 1\n')
    settings = json.dumps({"server": base})
    u = lambda f: f"{base}{f['url']}" if f else ""          # noqa: E731
    n = lambda f: f["name"] if f else ""                     # noqa: E731
    return PlainTextResponse(f"""#!/bin/sh
# BYTERA RMM Client - Installation (Linux)
#   curl -fsSL {base}/client-dist/install.sh | sh
# With root/sudo: the distribution's package including dependencies (python3-tk):
#   Debian/Ubuntu .deb (apt) | Fedora/RHEL .rpm (dnf/yum) | openSUSE .rpm (zypper) | Arch .pkg.tar.xz (pacman)
# Otherwise: .tar.gz for the current user (~/.local, without root).
{mac}set -e
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
dl() {{ if command -v curl >/dev/null; then curl -fsSL "$1" -o "$2"; else wget -qO "$2" "$1"; fi; }}
SUDO=""; [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null && SUDO="sudo"
ROOT=0; {{ [ "$(id -u)" -eq 0 ] || [ -n "$SUDO" ]; }} && ROOT=1
DEB_URL="{u(deb)}"; RPM_URL="{u(rpm)}"; PKG_URL="{u(pkg)}"; TGZ_URL="{u(tgz)}"
DONE=0
if [ $ROOT = 1 ] && [ -n "$DEB_URL" ] && command -v apt-get >/dev/null; then
  echo "Lade {n(deb)} ..."; dl "$DEB_URL" "$TMP/bytera-client.deb"
  $SUDO apt-get install -y "$TMP/bytera-client.deb" && DONE=1
elif [ $ROOT = 1 ] && [ -n "$RPM_URL" ] && {{ command -v dnf >/dev/null || command -v yum >/dev/null || command -v zypper >/dev/null; }}; then
  echo "Lade {n(rpm)} ..."; dl "$RPM_URL" "$TMP/bytera-client.rpm"
  if command -v dnf >/dev/null; then $SUDO dnf install -y "$TMP/bytera-client.rpm" && DONE=1
  elif command -v zypper >/dev/null; then $SUDO zypper --non-interactive install --allow-unsigned-rpm "$TMP/bytera-client.rpm" && DONE=1
  else $SUDO yum install -y "$TMP/bytera-client.rpm" && DONE=1; fi
elif [ $ROOT = 1 ] && [ -n "$PKG_URL" ] && command -v pacman >/dev/null; then
  echo "Lade {n(pkg)} ..."; dl "$PKG_URL" "$TMP/bytera-client.pkg.tar.xz"
  $SUDO pacman -U --noconfirm "$TMP/bytera-client.pkg.tar.xz" && DONE=1
fi
if [ $DONE = 0 ]; then
  [ -n "$TGZ_URL" ] || {{ echo "No matching package for this system on the server."; exit 1; }}
  echo "Lade {n(tgz)} ..."
  dl "$TGZ_URL" "$TMP/client.tar.gz"
  tar xf "$TMP/client.tar.gz" -C "$TMP"
  sh "$TMP"/*-client-*/install.sh
  command -v python3 >/dev/null && python3 -c "import tkinter" 2>/dev/null || \\
    echo "Please also install Python Tk: sudo apt install python3-tk  |  sudo dnf install python3-tkinter  |  sudo pacman -S tk"
fi
CFG="${{XDG_CONFIG_HOME:-$HOME/.config}}/bytera-client"
OLDCFG="${{XDG_CONFIG_HOME:-$HOME/.config}}/rapalle-client"           # rename: take over the old settings
if [ -d "$OLDCFG" ] && [ ! -d "$CFG" ]; then cp -a "$OLDCFG" "$CFG"; fi
if [ ! -f "$CFG/settings.json" ]; then mkdir -p "$CFG"; printf '%s' '{settings}' > "$CFG/settings.json"; fi
echo "Done. Start via the application menu: “BYTERA RMM” (or: bytera-client)."
""", media_type="text/plain; charset=utf-8")


@router.get("/client-dist/info")
def dist_info(request: Request):
    """For the profile page: commands + all packages."""
    base = _base(request)
    return {
        "base": base,
        "commands": {
            "powershell": f"irm {base}/client-dist/install.ps1 | iex",
            "cmd": f'curl -fsSLo "%TEMP%\\rmm-client.cmd" {base}/client-dist/install.cmd && "%TEMP%\\rmm-client.cmd"',
            "shell": f"curl -fsSL {base}/client-dist/install.sh | sh",
        },
        "files": files(),
    }
