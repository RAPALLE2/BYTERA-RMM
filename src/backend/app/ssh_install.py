# app/ssh_install.py - install the agent on a device through an SSH login
# ------------------------------------------------------------------------
# Flow ("Add client" -> way 5):
#   1. probe(host, port)          connect WITHOUT login, return the host key fingerprint
#                                 (SHA256, like OpenSSH). The user compares/accepts it.
#   2. start(...)                 connect again, check that the host key is still the
#                                 accepted one, THEN log in (password or private key),
#                                 detect the system (Linux / Windows OpenSSH), and run the
#                                 normal onboarding script of a fresh enrollment token:
#                                   Linux:   download install.sh, run it as root (sudo -S)
#                                   Windows: iwr install.ps1 | iex (needs an admin account)
#   3. status(job)                live log of the run (polled by the dashboard)
#
# Credentials are NEVER stored: they only live in memory while the job runs and are
# masked in the log. Jobs are kept in memory for JOB_KEEP_S and then dropped.

from __future__ import annotations

import base64
import hashlib
import io
import secrets
import shlex
import socket
import threading
import time

CONNECT_TIMEOUT = 15
RUN_TIMEOUT = 900
JOB_KEEP_S = 3600
MAX_LOG_CHARS = 200_000
MAX_JOBS = 50

_jobs: dict[str, dict] = {}
_lock = threading.Lock()


class SshInstallError(Exception):
    pass


def _paramiko():
    try:
        import paramiko
        return paramiko
    except ImportError:
        raise SshInstallError("The Python package 'paramiko' is missing on the server (pip install paramiko).")


def fingerprint(key) -> str:
    """OpenSSH style: SHA256:<base64 without padding>."""
    digest = hashlib.sha256(key.asbytes()).digest()
    return "SHA256:" + base64.b64encode(digest).decode().rstrip("=")


def clean_host(host: str) -> str:
    h = (host or "").strip()
    if not h or len(h) > 253 or any(c.isspace() for c in h) or h.startswith("-"):
        raise SshInstallError("Invalid host")
    else:
        return h


def clean_port(port) -> int:
    try:
        p = int(port or 22)
    except (TypeError, ValueError):
        raise SshInstallError("Invalid port")
    if not 1 <= p <= 65535:
        raise SshInstallError("Invalid port")
    else:
        return p


def _open_transport(host: str, port: int):
    paramiko = _paramiko()
    try:
        sock = socket.create_connection((host, port), timeout=CONNECT_TIMEOUT)
    except OSError as e:
        raise SshInstallError(f"Connection to {host}:{port} failed: {e}")
    try:
        t = paramiko.Transport(sock)
        t.banner_timeout = CONNECT_TIMEOUT
        t.start_client(timeout=CONNECT_TIMEOUT)
        return t
    except Exception as e:
        try:
            sock.close()
        except Exception:
            pass
        raise SshInstallError(f"No SSH server answered on {host}:{port}: {e}")


def probe(host: str, port=22) -> dict:
    """Host key only - no login, nothing secret is sent."""
    host, port = clean_host(host), clean_port(port)
    t = _open_transport(host, port)
    try:
        key = t.get_remote_server_key()
        return {"host": host, "port": port, "key_type": key.get_name(), "fingerprint": fingerprint(key)}
    finally:
        t.close()


def load_private_key(text: str, passphrase: str | None):
    paramiko = _paramiko()
    kinds = [getattr(paramiko, n) for n in ("Ed25519Key", "ECDSAKey", "RSAKey") if hasattr(paramiko, n)]
    last = None
    for kind in kinds:
        try:
            return kind.from_private_key(io.StringIO(text), password=passphrase or None)
        except paramiko.PasswordRequiredException:
            raise SshInstallError("The private key is encrypted - please enter its passphrase.")
        except Exception as e:      # wrong type -> try the next one
            last = e
            continue
    raise SshInstallError(f"The private key could not be read: {last}")


# ------------------------------------------------------------------ install commands
def linux_command(url: str, is_root: bool, has_sudo_pw: bool) -> str:
    q = shlex.quote(url)
    if is_root:
        run = 'bash "$F"'
    elif has_sudo_pw:
        run = "sudo -S -p '' bash \"$F\""
    else:
        run = 'sudo -n bash "$F"'
    return ('F=$(mktemp /tmp/bytera-install.XXXXXX) && '
            f'{{ curl -fsSL {q} -o "$F" || wget -qO "$F" {q}; }} && '
            f'{run}; rc=$?; rm -f "$F"; exit $rc')


def windows_command(url: str) -> str:
    safe = url.replace("'", "''")
    return ('powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command '
            f'"iwr -UseBasicParsing \'{safe}\' | iex"')


# ------------------------------------------------------------------ jobs
def _purge() -> None:
    now = time.time()
    with _lock:
        for jid in [j for j, v in _jobs.items() if v["finished"] and now - v["finished"] > JOB_KEEP_S]:
            _jobs.pop(jid, None)
        while len(_jobs) > MAX_JOBS:
            oldest = min(_jobs, key=lambda j: _jobs[j]["started"])
            _jobs.pop(oldest, None)


def _log(job: dict, text: str) -> None:
    for s in job.get("_mask", []):
        if s:
            text = text.replace(s, "********")
        else:
            pass
    job["log"] = (job["log"] + text)[-MAX_LOG_CHARS:]


def status(job_id: str, username: str, is_admin: bool) -> dict | None:
    job = _jobs.get(job_id)
    if not job or (job["user"] != username and not is_admin):
        return None
    else:
        return {k: v for k, v in job.items() if not k.startswith("_")}


def new_job(username: str, host: str, port: int) -> dict:
    _purge()
    jid = secrets.token_hex(8)
    job = {"id": jid, "user": username, "host": host, "port": port, "state": "running", "os": "",
           "log": "", "exit": None, "error": "", "started": time.time(), "finished": None, "_mask": []}
    with _lock:
        _jobs[jid] = job
    return job


def _exec(client, cmd: str, stdin_data: str | None, job: dict, timeout: int) -> int:
    chan = client.get_transport().open_session()
    chan.set_combine_stderr(True)
    chan.settimeout(1.0)
    chan.exec_command(cmd)
    if stdin_data is not None:
        try:
            chan.sendall(stdin_data.encode())
        except Exception:
            pass
    try:
        chan.shutdown_write()
    except Exception:
        pass
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            data = chan.recv(4096)
            if data:
                _log(job, data.decode("utf-8", "replace"))
            elif chan.exit_status_ready():
                break
            else:
                pass
        except socket.timeout:
            if chan.exit_status_ready() and not chan.recv_ready():
                break
            else:
                continue
    else:
        chan.close()
        raise SshInstallError(f"Timeout after {timeout} s")
    rc = chan.recv_exit_status()
    chan.close()
    return rc


def _quick(client, cmd: str, timeout: int = 20) -> tuple[int, str]:
    stdin, stdout, stderr = client.exec_command(cmd, timeout=timeout)
    try:
        stdin.close()
    except Exception:
        pass
    out = stdout.read().decode("utf-8", "replace") + stderr.read().decode("utf-8", "replace")
    return stdout.channel.recv_exit_status(), out.strip()


def detect(client) -> dict:
    """-> {"os": "linux"|"windows", "admin": bool}"""
    rc, out = _quick(client, "uname -s")
    if rc == 0 and out.lower().startswith("linux"):
        rc2, uid = _quick(client, "id -u")
        return {"os": "linux", "admin": rc2 == 0 and uid.strip() == "0"}
    elif rc == 0 and out:
        raise SshInstallError(f"Unsupported system: {out[:60]}")
    else:
        pass
    rc, out = _quick(client, 'powershell -NoProfile -NonInteractive -Command "([Security.Principal.WindowsPrincipal]'
                             '[Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(\'Administrators\')"')
    if rc == 0 and out.splitlines() and out.splitlines()[-1].strip() in ("True", "False"):
        return {"os": "windows", "admin": out.splitlines()[-1].strip() == "True"}
    else:
        raise SshInstallError("System not recognized (neither Linux nor Windows with PowerShell)")


def run_job(job: dict, *, fingerprint_expected: str, username: str, password: str, private_key: str,
            passphrase: str, sudo_password: str, url_sh: str, url_ps1: str) -> None:
    """Runs in a worker thread. Never raises - the outcome goes into the job."""
    paramiko = None
    client = None
    job["_mask"] = [s for s in (password, sudo_password, passphrase) if s and len(s) >= 3]
    try:
        paramiko = _paramiko()
        expected = fingerprint_expected

        class _Pin(paramiko.MissingHostKeyPolicy):
            def missing_host_key(self, _client, hostname, key):
                got = fingerprint(key)
                if got != expected:
                    raise SshInstallError(f"Host key changed ({got}) - expected {expected}. Aborted.")
                else:
                    return

        client = paramiko.SSHClient()
        client.set_missing_host_key_policy(_Pin())
        pkey = load_private_key(private_key, passphrase) if private_key.strip() else None
        _log(job, f"→ Connecting to {job['host']}:{job['port']} as {username} …\n")
        try:
            client.connect(job["host"], port=job["port"], username=username, password=password or None, pkey=pkey,
                           timeout=CONNECT_TIMEOUT, banner_timeout=CONNECT_TIMEOUT, auth_timeout=CONNECT_TIMEOUT,
                           look_for_keys=False, allow_agent=False)
        except paramiko.AuthenticationException:
            raise SshInstallError("Login failed (user, password or key wrong)")
        info = detect(client)
        job["os"] = info["os"]
        _log(job, f"→ System: {info['os']}, {'administrator/root' if info['admin'] else 'normal user'}\n")
        if info["os"] == "linux":
            sudo_pw = sudo_password or password
            cmd = linux_command(url_sh, info["admin"], bool(sudo_pw))
            stdin_data = (sudo_pw + "\n") if (sudo_pw and not info["admin"]) else None
        elif info["admin"]:
            cmd, stdin_data = windows_command(url_ps1), None
        else:
            raise SshInstallError("On Windows the SSH account must be an administrator (no UAC prompt over SSH).")
        _log(job, "→ Running the onboarding script …\n\n")
        rc = _exec(client, cmd, stdin_data, job, RUN_TIMEOUT)
        job["exit"] = rc
        if rc == 0:
            job["state"] = "ok"
            _log(job, "\n✓ Installation finished - the device appears in the list as soon as the agent connects.\n")
        else:
            job["state"] = "error"
            job["error"] = f"Exit code {rc}"
            _log(job, f"\n✗ The script ended with exit code {rc}.\n")
    except SshInstallError as e:
        job["state"], job["error"] = "error", str(e)
        _log(job, f"\n✗ {e}\n")
    except Exception as e:      # noqa: BLE001 - never let the worker thread die silently
        job["state"], job["error"] = "error", f"{type(e).__name__}: {e}"
        _log(job, f"\n✗ {type(e).__name__}: {e}\n")
    finally:
        try:
            if client is not None:
                client.close()
            else:
                pass
        except Exception:
            pass
        job["finished"] = time.time()
        job["_mask"] = []       # drop the secrets as soon as the job is done
