# dns_server.py (module "canary") - tiny DNS server for DNS canary tokens
# --------------------------------------------------------------------------
# Triggers a token as soon as anybody resolves a host name below the token domain
# (e.g. <random>.<token-host>). Answers A queries with a fixed
# IP (default 0.0.0.0) and reports every query as a hit. Pure stdlib UDP
# server in a thread. Port via setting (default 53 - may need rights).
#
# Note: for real use the token domain must be delegated to this server via an NS
# record. Without delegation the DNS canary does nothing;
# URL/e-mail/file/QR work independently of that.

from __future__ import annotations

import socket
import struct
import threading

from . import alert, store

_sock: socket.socket | None = None
_thread: threading.Thread | None = None
_stop = threading.Event()


def _parse_qname(data: bytes, offset: int) -> tuple[str, int]:
    labels = []
    while True:
        length = data[offset]
        if length == 0:
            offset += 1
            break
        if length & 0xC0:                       # compression - not needed for us
            offset += 2
            break
        offset += 1
        labels.append(data[offset:offset + length].decode("latin1"))
        offset += length
    return ".".join(labels), offset


def _build_response(data: bytes, answer_ip: str) -> bytes:
    tid = data[:2]
    flags = b"\x81\x80"                          # answer, no errors
    qd = data[4:6]
    header = tid + flags + qd + b"\x00\x01" + b"\x00\x00" + b"\x00\x00"
    # Take over the question (from byte 12 to the end of the first question)
    _, end = _parse_qname(data, 12)
    end += 4                                     # QTYPE + QCLASS
    question = data[12:end]
    answer = (b"\xc0\x0c"                        # pointer to the name
              + b"\x00\x01" + b"\x00\x01"        # TYPE A, CLASS IN
              + b"\x00\x00\x00\x3c"              # TTL 60
              + b"\x00\x04" + socket.inet_aton(answer_ip))
    return header + question + answer


def _run(port: int, answer_ip: str):
    global _sock
    try:
        _sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        _sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        _sock.bind(("0.0.0.0", port))
        _sock.settimeout(1.0)
    except Exception as e:      # noqa: BLE001
        print(f"[canary-dns] start on port {port} failed: {e}")
        return
    print(f"[canary-dns] DNS canary listens on UDP {port}")
    while not _stop.is_set():
        try:
            data, addr = _sock.recvfrom(512)
        except socket.timeout:
            continue
        except OSError:
            break
        try:
            qname, _ = _parse_qname(data, 12)
            tok = store.find_token_by_host(qname)
            if tok and tok.get("kind") == "dns":
                hit = {"ip": addr[0], "query": qname, "os": "", "browser": "", "device": "DNS",
                       "bot": False, "at": __import__("time").time_ns() // 1_000_000}
                hit = store.record_hit("token", tok["id"], tok.get("name") or qname,
                                       {"ip": addr[0], "query": qname, "via": "DNS"})
                alert.fire_threadsafe("token", tok.get("name") or qname, hit)
            _sock.sendto(_build_response(data, answer_ip), addr)
        except Exception:
            continue
    try:
        _sock.close()
    except Exception:
        pass


def start(port: int = 53, answer_ip: str = "0.0.0.0") -> None:
    global _thread
    if _thread and _thread.is_alive():
        return
    _stop.clear()
    _thread = threading.Thread(target=_run, args=(port, answer_ip), daemon=True, name="canary-dns")
    _thread.start()


def stop() -> None:
    _stop.set()
    global _sock
    if _sock:
        try:
            _sock.close()
        except Exception:
            pass
