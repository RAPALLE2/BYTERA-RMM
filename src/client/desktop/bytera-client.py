#!/usr/bin/env python3
# Start file of the BYTERA RMM client (Windows/Linux/macOS). Standard library only.
#   python bytera-client.py            -> window
#   python bytera-client.py --minimized -> start minimized (autostart)
import os
import sys

# Windows .exe (PyInstaller): the DLL search path and the _MEI/_PYI variables of the .exe would be
# inherited by started programs (wireguard.exe, mstsc, PowerShell, ...) - those then report
# "DLL not found". So reset them before anything else. Python itself keeps loading its
# extensions from its own folder (LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR).
if os.name == "nt" and getattr(sys, "frozen", False):
    try:
        import ctypes
        ctypes.windll.kernel32.SetDllDirectoryW(None)
    except Exception:
        pass
    _mei = getattr(sys, "_MEIPASS", "")
    for _k in [k for k in os.environ if k.startswith(("_MEI", "_PYI"))]:
        os.environ.pop(_k, None)
    if _mei and os.environ.get("PATH"):
        os.environ["PATH"] = os.pathsep.join(p for p in os.environ["PATH"].split(os.pathsep) if not p.startswith(_mei))

# macOS: the bundled Python brings no certificates of its own -> those of the system
if sys.platform == "darwin" and os.path.exists("/etc/ssl/cert.pem"):
    os.environ.setdefault("SSL_CERT_FILE", "/etc/ssl/cert.pem")

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from bytera_client.gui import main  # noqa: E402

if __name__ == "__main__":
    main()
