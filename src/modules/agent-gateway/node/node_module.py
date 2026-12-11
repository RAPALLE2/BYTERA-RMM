# node_module.py (node part of the module "agent-gateway")
# ---------------------------------------------------
# Agents in an INTERNAL network (without a way to the internet/backend) connect to
# this node; the node passes their connection (HTTP + WebSocket/Socket.IO) unchanged
# on to the backend. Everything is processed only in the backend - the node only bundles.
# Parameter: listen_port (default 8765). Agent installation then with
#   BACKEND_URL=http://<node-IP>:<listen_port>
#   "gw-status" {}  -> {listening, port, target, connections, total}
import asyncio
import ssl
from urllib.parse import urlparse

_state = {"server": None, "port": 0, "target": "", "active": 0, "total": 0}


def _target(ctx):
    u = urlparse(ctx.backend_url or "")
    if u.scheme not in ("http", "https") or not u.hostname:
        raise RuntimeError("Backend address of the node unknown")
    return u.hostname, u.port or (443 if u.scheme == "https" else 80), u.scheme == "https", u.hostname


async def _pipe(reader, writer):
    try:
        while True:
            data = await reader.read(65536)
            if not data:
                break
            writer.write(data)
            await writer.drain()
    except Exception:
        pass
    finally:
        try:
            writer.close()
        except Exception:
            pass


async def start(ctx):
    if _state["server"]:
        return {"listening": True, "port": _state["port"]}
    host, port, tls, sni = _target(ctx)
    listen = int(ctx.params.get("listen_port") or 8765)

    async def handle(cr, cw):
        _state["active"] += 1
        _state["total"] += 1
        try:
            sslctx = ssl.create_default_context() if tls else None
            br, bw = await asyncio.wait_for(asyncio.open_connection(host, port, ssl=sslctx,
                                                                    server_hostname=sni if tls else None), 20)
            # Rewriting the host header to the backend is not needed here: Socket.IO/HTTP of the agent
            # work independently of the host name; TLS ends at the backend.
            await asyncio.gather(_pipe(cr, bw), _pipe(br, cw))
        except Exception as e:
            ctx.log(f"forwarding failed: {e}")
            try:
                cw.close()
            except Exception:
                pass
        finally:
            _state["active"] -= 1

    _state["server"] = await asyncio.start_server(handle, "0.0.0.0", listen)
    _state.update(port=listen, target=f"{'https' if tls else 'http'}://{host}:{port}")
    ctx.log(f"agent gateway listens on port {listen} -> {_state['target']}")
    return {"listening": True, "port": listen, "target": _state["target"]}


async def stop(ctx):
    srv = _state.get("server")
    if srv:
        srv.close()
        try:
            await srv.wait_closed()
        except Exception:
            pass
    _state.update(server=None, port=0)
    return {"stopped": True}


def gw_status(ctx, data):
    return {"listening": bool(_state["server"]), "port": _state["port"], "target": _state["target"],
            "connections": _state["active"], "total": _state["total"]}


OPS = {"gw-status": gw_status}
