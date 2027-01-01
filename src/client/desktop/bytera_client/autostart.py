# autostart.py - "Start with the computer login" (standard library only)
#   Windows  HKCU\Software\Microsoft\Windows\CurrentVersion\Run  (only this user)
#   Linux    ~/.config/autostart/bytera-client.desktop           (XDG, all common desktops)
#   macOS    ~/Library/LaunchAgents/net.bytera.rmmclient.plist
from __future__ import annotations

import os
import sys
from pathlib import Path

NAME = "ByteraRmmClient"
LEGACY_NAME = "RapalleRmmClient"          # name before the rename (RAPALLE.net RMM)


def _command() -> str:
    if getattr(sys, "frozen", False):                      # PyInstaller-.exe
        return f'"{sys.executable}" --minimized'
    launcher = Path(sys.argv[0]).resolve()
    if os.name == "nt":
        pyw = Path(sys.executable).with_name("pythonw.exe")
        return f'"{pyw if pyw.exists() else sys.executable}" "{launcher}" --minimized'
    return f'"{launcher}" --minimized' if os.access(launcher, os.X_OK) else f'"{sys.executable}" "{launcher}" --minimized'


def _launch_agent() -> Path:
    return Path.home() / "Library" / "LaunchAgents" / "net.bytera.rmmclient.plist"


def _set_launch_agent(on: bool) -> None:
    import plistlib
    f = _launch_agent()
    if not on:
        f.unlink(missing_ok=True)
        return
    cmd = [sys.executable] if getattr(sys, "frozen", False) else [sys.executable, str(Path(sys.argv[0]).resolve())]
    f.parent.mkdir(parents=True, exist_ok=True)
    f.write_bytes(plistlib.dumps({"Label": "net.bytera.rmmclient", "ProgramArguments": [*cmd, "--minimized"],
                                  "RunAtLoad": True, "ProcessType": "Interactive"}))


def _desktop_file() -> Path:
    return Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config") / "autostart" / "bytera-client.desktop"


def is_enabled() -> bool:
    if os.name == "nt":
        try:
            import winreg
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\Microsoft\Windows\CurrentVersion\Run") as k:
                winreg.QueryValueEx(k, NAME)
                return True
        except OSError:
            return False
    return (_launch_agent() if sys.platform == "darwin" else _desktop_file()).exists()


def set_enabled(on: bool) -> None:
    if os.name == "nt":
        import winreg
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\Microsoft\Windows\CurrentVersion\Run", 0,
                            winreg.KEY_SET_VALUE) as k:
            if on:
                winreg.SetValueEx(k, NAME, 0, winreg.REG_SZ, _command())
            else:
                try:
                    winreg.DeleteValue(k, NAME)
                except OSError:
                    pass
        return
    if sys.platform == "darwin":
        return _set_launch_agent(on)
    f = _desktop_file()
    if on:
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_text("[Desktop Entry]\nType=Application\nName=BYTERA RMM\n"
                     f"Exec={_command()}\nX-GNOME-Autostart-enabled=true\n", encoding="utf-8")
    else:
        f.unlink(missing_ok=True)


def migrate_legacy() -> None:
    """Switch the app's autostart under the old name (RAPALLE.net RMM) to the new one."""
    try:
        was_on = False
        if os.name == "nt":
            import winreg
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\Microsoft\Windows\CurrentVersion\Run", 0,
                                winreg.KEY_SET_VALUE | winreg.KEY_QUERY_VALUE) as k:
                try:
                    winreg.QueryValueEx(k, LEGACY_NAME)
                    winreg.DeleteValue(k, LEGACY_NAME)
                    was_on = True
                except OSError:
                    pass
        else:
            old = _desktop_file().with_name("rapalle-client.desktop")
            if old.exists():
                old.unlink(missing_ok=True)
                was_on = True
        if was_on:
            set_enabled(True)
    except Exception:
        pass
