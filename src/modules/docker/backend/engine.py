# engine.py (module "docker") - ONE Docker interface for server and nodes
# ---------------------------------------------------------------------------
# Target:
#   "local"           Docker of the RMM server (socket /var/run/docker.sock, like guacd/SQL services)
#   "node:<client>"   Docker on an agent with the node module (node command "docker-api";
#                     bring nodes up to date once with "Update node")
# Always called asynchronously:   data = await call(target, "GET", "/containers/json?all=1")
#   raw=True -> raw data (bytes), e.g. for logs; otherwise JSON (or text)

from __future__ import annotations

import asyncio
import base64
import http.client
import json
import socket
from urllib.parse import quote

DOCKER_SOCKET = "/var/run/docker.sock"
# Without a version in the path Docker takes its OWN (newest) API version. A fixed
# version would be risky: Docker 29 e.g. rejects everything below 1.44, old engines do not know new ones.
API = ""


class DockerError(Exception):
    def __init__(self, message: str, status: int = 500):
        super().__init__(message)
        self.status = status


class _Unix(http.client.HTTPConnection):
    def __init__(self, timeout: float):
        super().__init__("localhost", timeout=timeout)

    def connect(self):
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(self.timeout)
        s.connect(DOCKER_SOCKET)
        self.sock = s


def _local(method: str, path: str, body, timeout: float) -> tuple[int, bytes]:
    conn = _Unix(timeout)
    try:
        payload = json.dumps(body).encode() if body is not None else None
        conn.request(method, path, body=payload, headers={"Content-Type": "application/json"} if payload else {})
        r = conn.getresponse()
        return r.status, r.read()
    except FileNotFoundError:
        raise DockerError("Docker socket not present – mount '/var/run/docker.sock' in docker-compose.yml "
                          "or install Docker on the server", 503)
    except PermissionError:
        raise DockerError("No access to the Docker socket (permissions)", 503)
    except (ConnectionRefusedError, socket.timeout, OSError) as e:
        raise DockerError(f"Docker not reachable: {e}", 503)
    finally:
        conn.close()


def parse_target(target: str) -> tuple[str, str | None]:
    if target == "local":
        return "local", None
    if target.startswith("node:") and len(target) > 5:
        return "node", target[5:]
    raise DockerError("Unknown target (local or node:<client>)", 400)


async def call(target: str, method: str, path: str, body=None, raw: bool = False, timeout: float = 60):
    kind, cid = parse_target(target)
    full = API + path
    if kind == "local":
        status, data = await asyncio.get_running_loop().run_in_executor(None, _local, method, full, body, timeout)
    else:
        from app import node_manager
        try:
            node_manager.require_module(cid, "docker")
            res = await node_manager.command(cid, "docker-api", {"method": method, "path": full, "body": body,
                                                                 "raw": raw, "timeout": timeout}, timeout=timeout + 10)
        except node_manager.NodeError as e:
            raise DockerError(f"Node: {e}", 503)
        status, data = int(res["status"]), base64.b64decode(res["body"] or "")
    if status >= 400:
        try:
            msg = json.loads(data).get("message") or data.decode(errors="replace")
        except Exception:
            msg = data.decode(errors="replace")
        raise DockerError(f"Docker: {msg}", status if status < 500 else 502)
    if raw:
        return data
    if not data:
        return None
    try:
        return json.loads(data)
    except Exception:
        # e.g. an image pull returns several JSON lines
        out = []
        for line in data.decode(errors="replace").splitlines():
            try:
                out.append(json.loads(line))
            except Exception:
                pass
        return out or data.decode(errors="replace")


async def available(target: str) -> dict:
    try:
        v = await call(target, "GET", "/version", timeout=8)
        return {"ok": True, "version": v.get("Version"), "os": v.get("Os"), "arch": v.get("Arch")}
    except DockerError as e:
        return {"ok": False, "error": str(e)}


def demux(raw: bytes) -> str:
    """Convert the Docker log stream (8-byte frame per line, without TTY) into text."""
    out, i = [], 0
    if raw[:1] in (b"\x00", b"\x01", b"\x02") and len(raw) >= 8:
        while i + 8 <= len(raw):
            n = int.from_bytes(raw[i + 4:i + 8], "big")
            out.append(raw[i + 8:i + 8 + n])
            i += 8 + n
        return b"".join(out).decode(errors="replace")
    return raw.decode(errors="replace")


def q(s: str) -> str:
    return quote(str(s), safe="")
