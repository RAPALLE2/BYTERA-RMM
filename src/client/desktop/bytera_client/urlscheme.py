# urlscheme.py - link scheme bytera-rmm:// for "open externally from the dashboard"
# --------------------------------------------------------------------------------
# The dashboard (in the app window) opens bytera-rmm://launch?s=<server>&t=<start ticket>;
# the operating system then starts this app with the link as an argument (launcher.py).
#   Windows  HKCU\Software\Classes\bytera-rmm   (only this user, without admin)
#   Linux    ~/.local/share/applications/bytera-client-link.desktop + xdg-mime
#   macOS    part of the .app (CFBundleURLTypes); the link arrives in gui.py (LaunchURL)
# Checked/renewed on every start of the app (the path can change after updates).
from __future__ import annotations

import os
import shutil
import subprocess
import sys
from pathlib import Path

SCHEME = "bytera-rmm"
LEGACY_SCHEME = "rapalle-rmm"           # scheme before the rename - is unregistered


def _command() -> list[str]:
    if getattr(sys, "frozen", False):
        return [sys.executable]
    launcher = Path(sys.argv[0]).resolve()
    if os.name == "nt":
        pyw = Path(sys.executable).with_name("pythonw.exe")
        return [str(pyw if pyw.exists() else sys.executable), str(launcher)]
    if launcher.name == "bytera-client" or os.access(launcher, os.X_OK):
        return [str(launcher)]
    return [sys.executable, str(launcher)]


def _unregister_legacy() -> None:
    try:
        if os.name == "nt":
            import winreg
            base = rf"Software\Classes\{LEGACY_SCHEME}"
            for sub in (r"\shell\open\command", r"\shell\open", r"\shell", ""):
                try:
                    winreg.DeleteKey(winreg.HKEY_CURRENT_USER, base + sub)
                except OSError:
                    pass
            return
        apps = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share") / "applications"
        (apps / "rapalle-client-link.desktop").unlink(missing_ok=True)
    except Exception:
        pass


# Two schemes: bytera-rmm:// (RDP/VNC/SSH externally) and bytera:// (internal
# address scheme like steam://, opens an area of the dashboard).
SCHEMES = (SCHEME, "bytera")


def _register_one(scheme: str) -> None:
    if os.name == "nt":
        import winreg
        cmd = " ".join(f'"{c}"' for c in _command()) + ' "%1"'
        base = rf"Software\Classes\{scheme}"
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, base) as k:
            winreg.SetValueEx(k, "", 0, winreg.REG_SZ, "URL:BYTERA RMM")
            winreg.SetValueEx(k, "URL Protocol", 0, winreg.REG_SZ, "")
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, base + r"\shell\open\command") as k:
            winreg.SetValueEx(k, "", 0, winreg.REG_SZ, cmd)
        return
    apps = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share") / "applications"
    apps.mkdir(parents=True, exist_ok=True)
    exe = " ".join(f'"{c}"' if " " in c else c for c in _command())
    f = apps / f"bytera-client-link-{scheme}.desktop"
    text = ("[Desktop Entry]\nType=Application\nName=BYTERA RMM (Links)\nNoDisplay=true\n"
            f"Exec={exe} %u\nMimeType=x-scheme-handler/{scheme};\nTerminal=false\n")
    if not f.exists() or f.read_text(encoding="utf-8") != text:
        f.write_text(text, encoding="utf-8")
        if shutil.which("update-desktop-database"):
            subprocess.run(["update-desktop-database", str(apps)], capture_output=True, timeout=20)
    if shutil.which("xdg-mime"):
        subprocess.run(["xdg-mime", "default", f.name, f"x-scheme-handler/{scheme}"], capture_output=True, timeout=20)


def register() -> str:
    """-> short status message (errors are swallowed - the scheme is an extra)."""
    if sys.platform == "darwin":
        return "registered by the app bundle (Info.plist)"
    _unregister_legacy()
    # Clean up the old single launcher (before the two-scheme switch) (Linux).
    try:
        if os.name != "nt":
            apps = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share") / "applications"
            (apps / "bytera-client-link.desktop").unlink(missing_ok=True)
    except Exception:
        pass
    ok = []
    for sc in SCHEMES:
        try:
            _register_one(sc)
            ok.append(sc)
        except Exception as e:      # noqa: BLE001
            return f"{sc} not registered: {e}"
    return "registered (" + ", ".join(ok) + ")"
