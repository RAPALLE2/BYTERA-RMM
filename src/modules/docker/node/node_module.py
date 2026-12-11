# node_module.py (node part of module "docker")
# ---------------------------------------------
# Passes the Docker engine API of this node through to the RMM (stacks, containers,
# logs, statistics, images). Command: "docker-api" {method, path, body, timeout}
# -> {status, body(base64)}. Previously built into node/main.py, since node 0.2.0
# a loadable node module.
import base64
import json
import os
import socket

DOCKER_SOCK = os.environ.get("DOCKER_SOCK", "/var/run/docker.sock")


def docker_api(ctx, data: dict) -> dict:
    import http.client
    method = str(data.get("method") or "GET").upper()
    path = str(data.get("path") or "")
    body = data.get("body")
    timeout = float(data.get("timeout") or 60)

    class _Conn(http.client.HTTPConnection):
        def connect(self):
            s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            s.settimeout(timeout)
            s.connect(DOCKER_SOCK)
            self.sock = s

    if not path.startswith("/") or ".." in path:
        raise RuntimeError("Invalid Docker path")
    conn = _Conn("localhost", timeout=timeout)
    try:
        payload = json.dumps(body).encode() if body is not None else None
        conn.request(method, path, body=payload, headers={"Content-Type": "application/json"} if payload else {})
        r = conn.getresponse()
        return {"status": r.status, "body": base64.b64encode(r.read()).decode()}
    finally:
        conn.close()


OPS = {"docker-api": docker_api}


def start(ctx):
    ok = os.path.exists(DOCKER_SOCK)
    ctx.log("Docker API ready" if ok else f"Docker socket {DOCKER_SOCK} missing - Docker installed?")
    return {"socket": ok}


def stop(ctx):
    return {"stopped": True}
