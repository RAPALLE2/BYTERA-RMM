# secrets_store.py - store the device token securely in the system (standard library only)
# -------------------------------------------------------------------------------
#   Windows  Credential Manager (CredWriteW/CredReadW via ctypes)
#   Linux    keyring via "secret-tool" (libsecret, GNOME/KDE), if present
#   macOS    login keychain via /usr/bin/security
# Return None = not available -> store.py falls back to a file (0600).

from __future__ import annotations

import os
import shutil
import subprocess
import sys

TARGET_PREFIX = "BYTERA RMM Client"
SERVICE = "bytera-client"
# Names before the rename (RAPALLE.net RMM): a stored login is taken over once
LEGACY_TARGET_PREFIX = "RAPALLE.net RMM Client"
LEGACY_SERVICE = "rapalle-client"


# ------------------------------------------------------------------ Windows
def _win():
    import ctypes
    from ctypes import wintypes

    class CREDENTIAL(ctypes.Structure):
        _fields_ = [("Flags", wintypes.DWORD), ("Type", wintypes.DWORD), ("TargetName", wintypes.LPWSTR),
                    ("Comment", wintypes.LPWSTR), ("LastWritten", wintypes.FILETIME),
                    ("CredentialBlobSize", wintypes.DWORD), ("CredentialBlob", ctypes.POINTER(ctypes.c_char)),
                    ("Persist", wintypes.DWORD), ("AttributeCount", wintypes.DWORD), ("Attributes", ctypes.c_void_p),
                    ("TargetAlias", wintypes.LPWSTR), ("UserName", wintypes.LPWSTR)]

    adv = ctypes.WinDLL("advapi32", use_last_error=True)
    adv.CredWriteW.argtypes = [ctypes.POINTER(CREDENTIAL), wintypes.DWORD]
    adv.CredReadW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.POINTER(ctypes.POINTER(CREDENTIAL))]
    adv.CredDeleteW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD]
    adv.CredFree.argtypes = [ctypes.c_void_p]
    return ctypes, CREDENTIAL, adv


def _win_set(account: str, secret: str, prefix: str = TARGET_PREFIX) -> bool:
    ctypes, CREDENTIAL, adv = _win()
    blob = secret.encode("utf-16-le")
    cred = CREDENTIAL()
    cred.Type = 1                      # CRED_TYPE_GENERIC
    cred.TargetName = f"{prefix}/{account}"
    cred.UserName = account.split("|")[-1] or "rmm"
    cred.CredentialBlobSize = len(blob)
    cred.CredentialBlob = ctypes.cast(ctypes.create_string_buffer(blob, len(blob)), ctypes.POINTER(ctypes.c_char))
    cred.Persist = 2                   # CRED_PERSIST_LOCAL_MACHINE (only this user, this device)
    return bool(adv.CredWriteW(ctypes.byref(cred), 0))


def _win_get(account: str, prefix: str = TARGET_PREFIX) -> str | None:
    ctypes, CREDENTIAL, adv = _win()
    p = ctypes.POINTER(CREDENTIAL)()
    if not adv.CredReadW(f"{prefix}/{account}", 1, 0, ctypes.byref(p)):
        return None
    try:
        c = p.contents
        return ctypes.string_at(c.CredentialBlob, c.CredentialBlobSize).decode("utf-16-le")
    finally:
        adv.CredFree(p)


def _win_del(account: str, prefix: str = TARGET_PREFIX) -> None:
    ctypes, _, adv = _win()
    adv.CredDeleteW(f"{prefix}/{account}", 1, 0)


# ------------------------------------------------------------------ Linux (libsecret)
def _st() -> str | None:
    return shutil.which("secret-tool") if os.environ.get("DBUS_SESSION_BUS_ADDRESS") else None


def _run(args, inp=None):
    return subprocess.run(args, input=inp, capture_output=True, text=True, timeout=15)


# ------------------------------------------------------------------ macOS (keychain)
_MAC = sys.platform == "darwin"


def _q(s: str) -> str:
    return '"' + s.replace("\\", "\\\\").replace('"', '\\"') + '"'


def _mac_set(account: str, secret: str) -> bool:
    # Through stdin ("security -i"), so the secret never shows up in the process list.
    r = _run(["/usr/bin/security", "-i"],
             f"add-generic-password -U -s {_q(SERVICE)} -a {_q(account)} -l {_q(TARGET_PREFIX)} -w {_q(secret)}\n")
    return r.returncode == 0 and _mac_get(account) == secret


def _mac_get(account: str) -> str | None:
    r = _run(["/usr/bin/security", "find-generic-password", "-s", SERVICE, "-a", account, "-w"])
    return r.stdout.rstrip("\n") or None if r.returncode == 0 else None


# ------------------------------------------------------------------ interface
def available() -> bool:
    return os.name == "nt" or _MAC or bool(_st())


def set_secret(account: str, secret: str) -> bool:
    try:
        if os.name == "nt":
            return _win_set(account, secret)
        if _MAC:
            return _mac_set(account, secret)
        st = _st()
        if st:
            return _run([st, "store", "--label", TARGET_PREFIX, "service", SERVICE, "account", account],
                        secret).returncode == 0
    except Exception:
        pass
    return False


def get_secret(account: str) -> str | None:
    try:
        if os.name == "nt":
            v = _win_get(account)
            if v is None:
                v = _win_get(account, LEGACY_TARGET_PREFIX)
                if v is not None and _win_set(account, v):         # move once
                    _win_del(account, LEGACY_TARGET_PREFIX)
            return v
        if _MAC:
            return _mac_get(account)
        st = _st()
        if st:
            r = _run([st, "lookup", "service", SERVICE, "account", account])
            if r.returncode == 0 and r.stdout.strip():
                return r.stdout.strip()
            r = _run([st, "lookup", "service", LEGACY_SERVICE, "account", account])
            if r.returncode == 0 and r.stdout.strip():
                v = r.stdout.strip()
                if set_secret(account, v):
                    _run([st, "clear", "service", LEGACY_SERVICE, "account", account])
                return v
    except Exception:
        pass
    return None


def delete_secret(account: str) -> None:
    try:
        if os.name == "nt":
            _win_del(account)
            return
        if _MAC:
            _run(["/usr/bin/security", "delete-generic-password", "-s", SERVICE, "-a", account])
            return
        st = _st()
        if st:
            _run([st, "clear", "service", SERVICE, "account", account])
    except Exception:
        pass
