"""
main.py (Backend-Einstiegspunkt, frueher run.py)
-----------------------------------------------
Starts the complete backend (API + real-time connections + frontend delivery).

Usage:
    python main.py        (in the folder src/backend)

For development with automatic restart on code changes:
    uvicorn app.main:socket_app --reload --port 4000
"""

# ─────────────────────────────────────────────────────────────────────────────
# VERY FIRST (still BEFORE any import of a third-party library): make sure
# that ALL required Python packages are present.
#
# We try to import the core libraries. If even ONE fails,
# we install ALL dependencies from requirements.txt
# automatically (pip) and check again. After that, the optional packages
# (ldap3, Pillow, …) are covered through requirements.txt as well, to be safe.
# So nobody has to run "pip install -r requirements.txt" by hand.
#
# Important: bootstrap_deps uses ONLY the standard library and app/__init__.py
# is empty - so this import cannot fail on a missing third-party lib.
# ─────────────────────────────────────────────────────────────────────────────
import importlib
import os
import sys

# Memory: limit glibc arenas BEFORE any thread exists (see app/memtrim.py)
try:
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from app import memtrim as _memtrim
    _memtrim.limit_arenas()
except Exception:
    pass

# ALWAYS put our own directory (src/backend/) into the search path. If main.py is
# started from another working directory - in the container e.g. through
# a different WORKDIR -, Python would not find the package "app" otherwise.
_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)
# Personal package folder (~/.local/lib/...): if it only exists since the
# last pip run, this process does not know it yet.
try:
    import site as _site
    _us = _site.getusersitepackages()
    if _us and os.path.isdir(_us) and _us not in sys.path:
        sys.path.append(_us)
except Exception:
    pass

try:
    from app.bootstrap_deps import ensure_dependencies
except ImportError as _err:
    # This is NOT a missing third-party package - our own code already fails here.
    # In unprivileged containers this is almost always caused by file permissions.
    print(f"[run] own modules cannot be imported: {_err}")
    print(f"[run] Verzeichnis: {_HERE}")
    try:
        print(f"[run] process runs as uid={os.getuid()}, gid={os.getgid()}")
        app_dir = os.path.join(_HERE, "app")
        print(f"[run] {app_dir}: "
              f"{'lesbar' if os.access(app_dir, os.R_OK | os.X_OK) else 'NICHT LESBAR'}")
    except Exception:
        pass
    print("[run] Fix: chmod -R a+rX on the project folder, or start the "
          "container as root. In an unprivileged LXC the "
          "UIDs of the bind mounts are shifted - the files then have to be "
          "readable and enterable for 'others'.")
    raise

# 1) Import the core libs as a test; on error install everything at once.
# ATTENTION: these are IMPORT names, not the package names on PyPI.
# "python-multipart" is imported as "multipart" - when the package name
# stood here before, the check failed on EVERY start and so hid whether
# something was really missing.
_CORE_LIBS = (
    "fastapi", "uvicorn", "socketio", "dotenv", "jwt",
    "bcrypt", "pydantic", "psutil", "cryptography", "multipart"
)
try:
    for _lib in _CORE_LIBS:
        importlib.import_module(_lib)
except Exception as _e:
    print(f"[run] Missing library ({_e}) - installing all dependencies…")
    ensure_dependencies()
    importlib.invalidate_caches()

# 2) In any case secure all (also optional) dependencies from requirements.txt
#    - only installs what is really missing (fast when everything is there).
ensure_dependencies()

# ─────────────────────────────────────────────────────────────────────────────
# From here on all libraries are guaranteed to be present.
# ─────────────────────────────────────────────────────────────────────────────
import uvicorn

# Capture the console output of the backend (for the source tab "Backend output").
# Must happen BEFORE uvicorn.run so that the uvicorn logs are captured too.
from app import loghub
loghub.install()

from app.config import PORT, HOST


def _report_backend_crash(exc: BaseException) -> None:
    """Writes a crash report into the audit log (just like agents report their
    errors) and remembers the crash so that 'backend.restarted' can be logged
    after the restart. Errors here must NOT prevent the restart."""
    import traceback
    tb = "".join(traceback.format_exception(type(exc), exc, exc.__traceback__))
    report = f"{type(exc).__name__}: {exc}\n{tb}"[:1500]
    print("[run] Backend crashed:\n" + report)
    try:
        from app import db
        db.add_audit_entry("system", "backend.crash", details=report)
        db.set_setting("backend_crash_pending", "1")
    except Exception as e:
        # If the import of app.main fails, the tables do not exist yet.
        # That is a CONSEQUENCE of the actual error - do not repeat it loudly.
        if "no such table" in str(e):
            print("[run] (audit log not available yet - the database was "
                  "never set up because of the start error.)")
        else:
            print(f"[run] Crash could not be written to the audit log: {e}")


if __name__ == "__main__":
    print(f"BYTERA RMM backend starting on http://{HOST}:{PORT}")
    # Self-healing: if the server process crashes unexpectedly, it is
    # restarted automatically. A clean stop (Ctrl+C) ends normally.
    # Self-healing with a limit: a temporary error must not paralyse the server
    # for good - but a PERMANENT one must not cause an endless loop either.
    # Exactly that happened before: a missing library made the start fail
    # again and again, the log filled up with the same traceback
    # and the fallback levels of the start script were never reached.
    # The backend NEVER gives up. There used to be a limit of 5
    # failed attempts here - after that the process ended. For an RMM that
    # is exactly the wrong way round: if the server is gone, so is the way
    # to bring it back up remotely. Instead of a limit there is now
    # a growing waiting time. A permanently broken start then runs
    # in a calm 5-minute rhythm and clutters neither log nor CPU, a
    # temporary error is gone again after seconds.
    _tries = 0
    _RESTART_WAIT_MAX = 300.0
    while True:
        import time as _time
        _started_at = _time.time()
        try:
            # --- FTP access at the relay: shares the port with the dashboard ---
            # If it is switched on, the dashboard listens INTERNALLY on PORT+1 and
            # in front of it sits a switch that separates HTTP and FTP.
            # Switched off nothing changes at all - uvicorn then binds directly
            # to PORT as usual.
            _ftp = False
            _mode = "off"
            try:
                # IMPORTANT: the setting lives in the database. Otherwise the tables
                # are only created by app.main on import - i.e. AFTER this
                # query. On a fresh installation get_setting() therefore failed,
                # the mode counted as "off" and FTP/SFTP never started
                # (silently). So set it up once here ourselves -
                # init_db() is idempotent (CREATE TABLE IF NOT EXISTS).
                from app import db as _db
                _db.init_db()
                from app import ftp_relay
                _mode = ftp_relay.mode()
                _ftp = _mode in ("ftp", "sftp")
            except Exception as _e:
                print(f"[run] File access not readable ({_e}) - stays off.")

            if _mode == "sftp":
                # Without paramiko there is no SSH part - then rather be loud
                # instead of leaving the port silently without a service.
                try:
                    from app import sftp_relay as _sr
                    _ok, _why = _sr.available()
                    if not _ok:
                        print(f"[run] SFTP selected but not usable: {_why}")
                        _ftp = False
                except Exception as _e:
                    print(f"[run] SFTP not checkable ({_e}) - stays off.")
            print(f"[run] File access at the relay: {_mode}"
                  + ("" if _ftp else " (not active)"))

            if _ftp:
                import threading
                import asyncio as _aio
                from app import front_door
                _inner = PORT + 1
                print(f"[run] FTP relay active: switch on {HOST}:{PORT}, "
                      f"dashboard internally on 127.0.0.1:{_inner}")

                def _door():
                    # Own event loop: uvicorn.run() takes the one of the
                    # Hauptthreads komplett.
                    try:
                        async def _boot():
                            # SFTP runs in threads and needs a loop
                            # through which it can schedule the agent calls.
                            try:
                                from app import sftp_relay
                                sftp_relay.set_loop(_aio.get_running_loop())
                            except Exception:
                                pass
                            await front_door.serve_forever(
                                HOST, PORT, "127.0.0.1", _inner, advertise_host=HOST)
                        _aio.run(_boot())
                    except Exception as e:
                        try:
                            front_door.STATUS["active"] = False
                            front_door.STATUS["error"] = str(e)
                        except Exception:
                            pass
                        print(f"[run] Weiche beendet: {e}")

                threading.Thread(target=_door, daemon=True).start()
                uvicorn.run("app.main:socket_app", host="127.0.0.1", port=_inner,
                            proxy_headers=True, forwarded_allow_ips="127.0.0.1")
            else:
                uvicorn.run("app.main:socket_app", host=HOST, port=PORT)
            # Normal, clean return (e.g. shutdown) -> do not restart.
            break
        except KeyboardInterrupt:
            print("[run] Beendet (KeyboardInterrupt).")
            break
        except SystemExit:
            # os.execv restart (update) or similar -> process is replaced anyway.
            raise
        except Exception as _exc:
            _report_backend_crash(_exc)
            _tries += 1
            import time as _time
            # If the server ran longer than two minutes before, it was
            # probably a one-off - then come back up at once. If it
            # keeps dying right away, the waiting time grows up to 5 minutes.
            if (_time.time() - _started_at) > 120:
                _tries = 1
            _wait = min(2.0 * (2 ** min(_tries - 1, 8)), _RESTART_WAIT_MAX)
            print(f"[run] Restarting backend after crash in {_wait:.0f}s "
                  f"(failed attempt {_tries} in a row - it does NOT give up)")
            _time.sleep(_wait)
            # Schleife startet uvicorn erneut.