"""
app/guacd_manager.py
--------------------
Manages Docker AND the guacd container COMPLETELY from Python - so you
no longer have to run Docker commands by hand.

Can:
  - check whether Docker is installed and the daemon runs
  - install Docker if needed (Linux, official get.docker.com script)
  - pull the guacd image
  - create/start/stop/restart the guacd container
  - report the overall status

All Docker calls run through the Docker CLI (subprocess) - so NO
additional Python library is needed.

IMPORTANT: installing Docker and managing containers requires
root/administrator rights. If the backend runs without these rights, the
errors are reported back cleanly (instead of crashing).
"""

import os
import platform
import shutil
import subprocess
import tempfile
import urllib.request

# Prefer reading GUACD_PORT from the central config; if it has not been updated (yet),
# directly from the environment with a sensible default.
try:
    from app.config import GUACD_PORT
except ImportError:
    GUACD_PORT = int(os.getenv("GUACD_PORT", "4822"))

# guacd image pinned FIXED to 1.6.0. 1.6.0 brings "improved rendering
# performance" and - decisive for RDP - support for the RDP Graphics
# Pipeline Extension (RDPGFX). With it guacd knows real frame boundaries instead of
# GUESSING them with timing heuristics. Exactly this guessing causes, with older
# guacd versions, the "only changed areas are redrawn / old leftovers
# stay" (layering/tearing). Without a tag Docker would take 'latest' and
# never update an old image already present locally.
IMAGE = "guacamole/guacd:1.6.0"
CONTAINER_NAME = "bytera-guacd"
LEGACY_CONTAINER_NAME = "rapalle-guacd"   # name before the rename (RAPALLE.net RMM)
# The published port is deliberately bound to localhost only - guacd has
# no authentication of its own and must not hang openly in the network.
_PUBLISH = f"127.0.0.1:{GUACD_PORT}:4822"

_GET_DOCKER_URL = "https://get.docker.com"


def _run(cmd: list[str], timeout: int = 60) -> tuple[int, str, str]:
    """Runs a command and returns (returncode, stdout, stderr)."""
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        return r.returncode, (r.stdout or "").strip(), (r.stderr or "").strip()
    except FileNotFoundError:
        return 127, "", f"Command not found: {cmd[0]}"
    except subprocess.TimeoutExpired:
        return 124, "", f"Timeout: {' '.join(cmd)}"
    except Exception as e:
        return 1, "", str(e)


# ------------------------------------------------------------------
# State queries
# ------------------------------------------------------------------

def docker_cli_installed() -> bool:
    return shutil.which("docker") is not None


def docker_daemon_running() -> bool:
    if not docker_cli_installed():
        return False
    rc, _, _ = _run(["docker", "info"], timeout=15)
    return rc == 0


def image_present() -> bool:
    rc, out, _ = _run(["docker", "images", "-q", IMAGE], timeout=20)
    return rc == 0 and bool(out.strip())


def _container_state() -> str:
    """Returns: 'running', 'stopped' or 'absent'."""
    rc, out, _ = _run(
        ["docker", "inspect", "-f", "{{.State.Running}}", CONTAINER_NAME], timeout=15
    )
    if rc != 0:
        return "absent"
    return "running" if out.strip() == "true" else "stopped"


def _container_image() -> str:
    """Image the running/existing guacd container was created from."""
    rc, out, _ = _run(
        ["docker", "inspect", "-f", "{{.Config.Image}}", CONTAINER_NAME], timeout=15
    )
    return out.strip() if rc == 0 else ""


def status() -> dict:
    """Overall status for the user interface."""
    cli = docker_cli_installed()
    daemon = docker_daemon_running() if cli else False
    state = _container_state() if daemon else "absent"
    return {
        "os": platform.system(),
        "docker_cli": cli,
        "docker_daemon": daemon,
        "image": image_present() if daemon else False,
        "container": state,                       # running | stopped | absent
        "container_running": state == "running",
    }


# ------------------------------------------------------------------
# Actions
# ------------------------------------------------------------------

def install_docker() -> dict:
    """
    Installs Docker with the official script from get.docker.com (Linux).
    Requires root. Cannot be automated on Windows/macOS -> hint.
    """
    system = platform.system()
    if system != "Linux":
        return {"ok": False, "log": (
            f"Automatic Docker installation is not supported on {system}. "
            "Please install Docker Desktop manually: https://docs.docker.com/get-docker/"
        )}

    if os.geteuid() != 0:
        return {"ok": False, "log": (
            "Root rights are needed for the Docker installation. "
            "Please start the backend with root/sudo or install Docker once manually: "
            "curl -fsSL https://get.docker.com | sh"
        )}

    log_lines = []
    script_path = None
    try:
        # 1) download the installation script (without a curl dependency)
        log_lines.append("Lade Docker-Installationsskript von get.docker.com ...")
        fd, script_path = tempfile.mkstemp(prefix="get-docker-", suffix=".sh")
        os.close(fd)
        with urllib.request.urlopen(_GET_DOCKER_URL, timeout=30) as resp:
            open(script_path, "wb").write(resp.read())

        # 2) run the script (installs Docker Engine for the respective distro)
        log_lines.append("Installing Docker (this can take 1-3 minutes) ...")
        rc, out, err = _run(["sh", script_path], timeout=600)
        log_lines.append(out[-2000:] if out else "")
        if rc != 0:
            log_lines.append("ERROR: " + (err[-1000:] if err else f"script exit code {rc}"))
            return {"ok": False, "log": "\n".join(l for l in log_lines if l)}
    except Exception as e:
        log_lines.append(f"ERROR while downloading/running: {e}")
        log_lines.append("Alternatively manually: curl -fsSL https://get.docker.com | sh")
        return {"ok": False, "log": "\n".join(l for l in log_lines if l)}
    finally:
        if script_path:
            try:
                os.unlink(script_path)
            except Exception:
                pass

    # 3) enable/start the daemon (systemd)
    _run(["systemctl", "enable", "--now", "docker"], timeout=60)
    log_lines.append("Docker installed.")
    return {"ok": docker_daemon_running(), "log": "\n".join(l for l in log_lines if l)}


def pull_image() -> dict:
    if not docker_daemon_running():
        return {"ok": False, "log": "The Docker daemon is not running."}
    rc, out, err = _run(["docker", "pull", IMAGE], timeout=600)
    return {"ok": rc == 0, "log": out or err}


def ensure_running() -> dict:
    """
    Makes sure the guacd container runs: pull the image (if needed),
    create or start the container. Without a Docker daemon -> error.
    """
    if not docker_daemon_running():
        return {"ok": False, "log": "The Docker daemon is not running (Docker installed?)."}

    log = []
    if not image_present():
        log.append(f"Pulling image {IMAGE} ...")
        res = pull_image()
        log.append(res["log"])
        if not res["ok"]:
            return {"ok": False, "log": "\n".join(log)}

    # Rename: remove the old container (occupies the same port) - guacd is stateless
    rc_old, out_old, _ = _run(["docker", "inspect", "-f", "{{.Name}}", LEGACY_CONTAINER_NAME], timeout=15)
    if rc_old == 0 and out_old.strip():
        log.append(f"Removing old container '{LEGACY_CONTAINER_NAME}' (rename) ...")
        _run(["docker", "rm", "-f", LEGACY_CONTAINER_NAME], timeout=60)

    state = _container_state()
    # If a container still runs/exists from ANOTHER (older) image, it has to be
    # set up again - otherwise guacd stays on the old version even though the
    # new 1.6.0 image is already present locally (the container does not "inherit" the update).
    if state != "absent":
        current = _container_image()
        if current and current != IMAGE:
            log.append(f"guacd container runs from the old image '{current}' -> rebuilding on {IMAGE}.")
            _run(["docker", "rm", "-f", CONTAINER_NAME], timeout=60)
            state = "absent"

    if state == "running":
        return {"ok": True, "log": "guacd container is already running (current image)."}
    if state == "stopped":
        rc, out, err = _run(["docker", "start", CONTAINER_NAME], timeout=60)
        log.append("Starting the existing container ...")
        return {"ok": rc == 0, "log": "\n".join(log + [out or err])}

    # Not present -> create it (survives restarts via --restart)
    log.append("Creating and starting the guacd container ...")
    rc, out, err = _run([
        "docker", "run", "-d",
        "--name", CONTAINER_NAME,
        "--restart", "unless-stopped",
        "-p", _PUBLISH,
        IMAGE,
    ], timeout=120)
    return {"ok": rc == 0, "log": "\n".join(log + [out or err])}


def stop() -> dict:
    rc, out, err = _run(["docker", "stop", CONTAINER_NAME], timeout=60)
    return {"ok": rc == 0, "log": out or err}


def restart() -> dict:
    rc, out, err = _run(["docker", "restart", CONTAINER_NAME], timeout=90)
    return {"ok": rc == 0, "log": out or err}


def remove() -> dict:
    _run(["docker", "stop", CONTAINER_NAME], timeout=60)
    rc, out, err = _run(["docker", "rm", CONTAINER_NAME], timeout=60)
    return {"ok": rc == 0, "log": out or err}


def setup() -> dict:
    """
    Complete setup in one go: install Docker (if needed),
    pull the image, start the container. Returns a step-by-step log.
    """
    log = []
    if not docker_cli_installed():
        log.append("Docker not found - starting the installation ...")
        res = install_docker()
        log.append(res["log"])
        if not res["ok"]:
            return {"ok": False, "log": "\n".join(log)}
    elif not docker_daemon_running():
        log.append("Docker installed but the daemon is not active - starting it ...")
        _run(["systemctl", "enable", "--now", "docker"], timeout=60)

    if not docker_daemon_running():
        log.append("The Docker daemon could not be started.")
        return {"ok": False, "log": "\n".join(log)}

    res = ensure_running()
    log.append(res["log"])
    return {"ok": res["ok"], "log": "\n".join(l for l in log if l)}
