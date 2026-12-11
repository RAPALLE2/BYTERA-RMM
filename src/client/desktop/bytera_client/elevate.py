"""
elevate.py - administrator rights for the client app (Windows)
==============================================================

On Windows the VPN needs administrator rights (WireGuard tunnels are services). Instead of
asking on every VPN action, the app asks ONCE at start:
  * allowed    -> the app runs as administrator and sets up VPN tunnels without further questions
  * refused    -> the app keeps running normally, VPN is off then (no further questions)

Option "Always start as administrator (without asking)": creates a scheduled task once
with highest rights (ByteraRMM\\ClientAdmin). Every normal start (shortcut, autostart)
then starts this task -> administrator rights without a UAC prompt.

Programs for the user (dashboard window in the browser) are NOT started with admin rights
from an administrator app, but via the Explorer shell as a normal user.
"""
from __future__ import annotations

import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

IS_WINDOWS = os.name == "nt"
TASK = r"ByteraRMM\ClientAdmin"
LEGACY_TASK = r"RapalleRMM\ClientAdmin"      # task before the rename (points to the old .exe)
_NOWIN = 0x08000000


def is_admin() -> bool:
    if not IS_WINDOWS:
        return hasattr(os, "geteuid") and os.geteuid() == 0
    try:
        import ctypes
        return bool(ctypes.windll.shell32.IsUserAnAdmin())
    except Exception:
        return False


def _self_cmd(extra: list[str]) -> tuple[str, str]:
    """(program, parameters) for a restart of this app."""
    if getattr(sys, "frozen", False):
        return sys.executable, subprocess.list2cmdline(extra)
    script = os.path.abspath(sys.argv[0])
    return sys.executable, subprocess.list2cmdline([script, *extra])


def relaunch_elevated(extra: list[str]) -> bool:
    """UAC prompt; True = administrator instance started (this one exits then)."""
    if not IS_WINDOWS:
        return False
    import ctypes
    exe, params = _self_cmd(extra + ["--elevated"])
    r = ctypes.windll.shell32.ShellExecuteW(None, "runas", exe, params, None, 1)
    return int(r) > 32                      # <= 32: refused (5) or error


# ------------------------------------------------------------------ scheduled task (without asking)
def task_exists() -> bool:
    if not IS_WINDOWS:
        return False
    try:
        return subprocess.run(["schtasks", "/query", "/tn", TASK], capture_output=True,
                              timeout=15, creationflags=_NOWIN).returncode == 0
    except Exception:
        return False


def run_task() -> bool:
    try:
        return subprocess.run(["schtasks", "/run", "/tn", TASK], capture_output=True,
                              timeout=15, creationflags=_NOWIN).returncode == 0
    except Exception:
        return False


def create_task() -> tuple[bool, str]:
    """Only possible as administrator. Starts the app with highest rights in the user context."""
    exe, params = _self_cmd(["--elevated", "--from-task"])
    user = os.environ.get("USERDOMAIN", "") + "\\" + os.environ.get("USERNAME", "")
    xml = f"""<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>BYTERA RMM client as administrator (VPN without asking)</Description></RegistrationInfo>
  <Principals><Principal id="Author"><UserId>{user}</UserId><LogonType>InteractiveToken</LogonType>
    <RunLevel>HighestAvailable</RunLevel></Principal></Principals>
  <Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <AllowStartOnDemand>true</AllowStartOnDemand><Priority>5</Priority></Settings>
  <Actions Context="Author"><Exec><Command>{exe}</Command><Arguments>{params.replace('&', '&amp;').replace('<', '&lt;')}</Arguments></Exec></Actions>
</Task>"""
    fd, path = tempfile.mkstemp(suffix=".xml")
    with os.fdopen(fd, "w", encoding="utf-16") as f:
        f.write(xml)
    try:
        r = subprocess.run(["schtasks", "/create", "/tn", TASK, "/xml", path, "/f"], capture_output=True,
                           text=True, timeout=30, creationflags=_NOWIN)
        return r.returncode == 0, (r.stdout or "") + (r.stderr or "")
    finally:
        try:
            os.unlink(path)
        except OSError:
            pass


def delete_task() -> tuple[bool, str]:
    r = subprocess.run(["schtasks", "/delete", "/tn", TASK, "/f"], capture_output=True, text=True,
                       timeout=30, creationflags=_NOWIN)
    return r.returncode == 0, (r.stdout or "") + (r.stderr or "")


def migrate_legacy_task() -> None:
    """Replace the task "always as administrator" under the old name by the new one
    (only possible as administrator - otherwise on the next admin start)."""
    if not IS_WINDOWS:
        return
    try:
        if subprocess.run(["schtasks", "/query", "/tn", LEGACY_TASK], capture_output=True,
                          timeout=15, creationflags=_NOWIN).returncode != 0 or not is_admin():
            return
        subprocess.run(["schtasks", "/delete", "/tn", LEGACY_TASK, "/f"], capture_output=True,
                       timeout=30, creationflags=_NOWIN)
        if not task_exists():
            create_task()
    except Exception:
        pass


# ------------------------------------------------------------------ start as a normal user
def run_unelevated(cmd: list[str]) -> bool:
    """Start a program as a normal user from an administrator app (via the Explorer shell)."""
    if not (IS_WINDOWS and is_admin()):
        return False
    fd, path = tempfile.mkstemp(suffix=".cmd", prefix="rmm-start-")
    with os.fdopen(fd, "w", encoding="mbcs" if IS_WINDOWS else "utf-8") as f:
        f.write("@echo off\r\nstart \"\" " + subprocess.list2cmdline(cmd) + "\r\n(goto) 2>nul & del \"%~f0\"\r\n")
    subprocess.Popen(["explorer.exe", path], creationflags=_NOWIN)
    return True


def install_mode() -> str | None:
    """Choice from the MSI setup wizard: '1' = with administrator rights, '0' = without, None = unknown."""
    if not IS_WINDOWS:
        return None
    try:
        import winreg
        for view, key in ((v, k) for k in (r"Software\BYTERA\RMMClient", r"Software\RAPALLE.net\RMMClient")
                          for v in (winreg.KEY_WOW64_64KEY, winreg.KEY_WOW64_32KEY)):
            try:
                with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, key, 0,
                                    winreg.KEY_READ | view) as k:
                    v, _ = winreg.QueryValueEx(k, "AdminMode")
                    v = str(v).strip()
                    if v in ("0", "1"):
                        return v
            except OSError:
                continue
    except Exception:
        pass
    return None


def ensure_desktop_shortcut(store) -> None:
    """The .exe (without installation) creates a desktop shortcut on its first start.
    With the MSI installation the installer does that (then nothing here)."""
    if not (IS_WINDOWS and getattr(sys, "frozen", False)) or store.get("desktop_lnk_done"):
        return
    exe = sys.executable
    pf = [os.environ.get(k, "") for k in ("ProgramFiles", "ProgramFiles(x86)", "ProgramW6432")]
    store.set(desktop_lnk_done=True)
    if any(p and exe.lower().startswith(p.lower()) for p in pf):
        return                                         # installed via MSI -> the installer made the shortcut
    ps = ("$s = (New-Object -ComObject WScript.Shell).CreateShortcut("
          "(Join-Path ([Environment]::GetFolderPath('Desktop')) 'BYTERA RMM.lnk')); "
          f"$s.TargetPath = '{exe}'; $s.WorkingDirectory = '{os.path.dirname(exe)}'; "
          f"$s.IconLocation = '{exe},0'; $s.Save()")
    try:
        subprocess.run(["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps],
                       capture_output=True, timeout=30, creationflags=_NOWIN)
    except Exception:
        pass


def _apply_install_mode(argv: list[str], store, extra: list[str]) -> bool:
    """Apply the choice from the installer once. True = admin instance started (exit this one)."""
    mode = install_mode()
    if mode is None or store.get("install_mode_applied") == mode:
        return False
    if mode == "0":                                    # "without administrator rights": never ask
        store.set(admin_prompt=False, install_mode_applied="0")
        return False
    if task_exists():
        store.set(install_mode_applied="1")
        return False
    if is_admin():                                     # "with administrator rights": create the task
        ok, _ = create_task()
        if ok:
            store.set(install_mode_applied="1", admin_prompt=True)
        return False
    if "--elevated" in argv:
        return False
    return relaunch_elevated(extra)                    # one-time prompt for the setup


def startup(argv: list[str], store) -> bool:
    """Call at start. Returns True = this instance should exit (the admin instance runs).
    Sets the result in os.environ["RMM_ADMIN"] ("1"/"0") independently of the store."""
    if not IS_WINDOWS:
        return False
    extra0 = [a for a in argv if a not in ("--elevated", "--from-task", "--setup-admin", "--remove-admin")]
    try:
        ensure_desktop_shortcut(store)
        if _apply_install_mode(argv, store, extra0):
            return True
    except Exception:
        pass
    if is_admin():
        os.environ["RMM_ADMIN"] = "1"
        return False
    os.environ["RMM_ADMIN"] = "0"
    if "--elevated" in argv:                 # an admin start was attempted but is not admin -> not again
        return False
    extra = [a for a in argv if a not in ("--elevated", "--from-task", "--setup-admin", "--remove-admin")]
    if task_exists() and run_task():         # "always as administrator": without asking
        time.sleep(0.5)
        return True
    if store.get("admin_prompt", True):
        if relaunch_elevated(extra):
            return True
        store.set(admin_denied_ts=time.time())
    return False
