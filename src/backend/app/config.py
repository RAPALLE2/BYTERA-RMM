"""
config.py
---------
Reads all settings from the .env file (or environment variables) and provides
them as simple Python constants for the rest of the app.

This way no other part of the code needs to know HOW the configuration is
loaded - it simply imports e.g. "from app.config import AGENT_TOKEN".
"""

import os
from dotenv import load_dotenv

# Loads the file ".env" from backend/data/ (if present)
from app.paths import ENV_FILE
load_dotenv(ENV_FILE)

# Port the server runs on
PORT: int = int(os.getenv("PORT", "4000"))


def _detect_local_ip() -> str:
    """
    Determines the local LAN IP of this machine (the IP via which other devices
    reach the backend). No packet is actually sent - the UDP connect only
    queries the routing. Fallbacks: hostname resolution, lastly 0.0.0.0 (all
    interfaces) if nothing works.
    """
    import socket as _socket
    try:
        s = _socket.socket(_socket.AF_INET, _socket.SOCK_DGRAM)
        try:
            s.connect(("8.8.8.8", 80))
            ip = s.getsockname()[0]
        finally:
            s.close()
        if ip and not ip.startswith("127."):
            return ip
    except Exception:
        pass
    try:
        ip = _socket.gethostbyname(_socket.gethostname())
        if ip and not ip.startswith("127."):
            return ip
    except Exception:
        pass
    return "0.0.0.0"


# Address the backend is bound to. On a fresh install (no HOST variable in the
# .env) the machine's local IP is used automatically - instead of 0.0.0.0 /
# localhost / 127.0.0.1. In the .env, HOST can be set fixed at any time (e.g.
# HOST=0.0.0.0 for all interfaces).
HOST: str = (os.getenv("HOST", "") or "").strip() or _detect_local_ip()

# ------------------------------------------------------------------
# Secrets: on a FRESH installation (no database yet) missing values or the
# example values from .env.example are replaced by RANDOM ones and stored in
# data/.env - no two installations share the same publicly known secret.
# Existing installations are never changed automatically.
# ------------------------------------------------------------------
_DEFAULT_AGENT_TOKEN = "change-me-super-secret"
_DEFAULT_JWT_SECRET = "change-me-jwt-secret"


def _env_set(key: str, value: str) -> None:
    """Writes/replaces KEY=value in data/.env (keeps every other line)."""
    try:
        ENV_FILE.parent.mkdir(parents=True, exist_ok=True)
        lines = ENV_FILE.read_text(encoding="utf-8").splitlines() if ENV_FILE.is_file() else []
        out, done = [], False
        for ln in lines:
            if ln.split("=", 1)[0].strip() == key:
                if not done:
                    out.append(f"{key}={value}")
                    done = True
                continue
            out.append(ln)
        if not done:
            out.append(f"{key}={value}")
        tmp = ENV_FILE.with_suffix(".tmp")
        tmp.write_text("\n".join(out) + "\n", encoding="utf-8")
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        tmp.replace(ENV_FILE)
    except Exception as e:                      # read-only .env: works for this run anyway
        print(f"[config] could not write {key} to {ENV_FILE}: {e}")


def _env_file_value(key: str) -> str:
    try:
        for ln in ENV_FILE.read_text(encoding="utf-8").splitlines():
            k, sep, v = ln.partition("=")
            if sep and k.strip() == key:
                return v.strip().strip('"').strip("'")
    except Exception:
        pass
    return ""


def _db_exists() -> bool:
    """Is this an existing installation (database already there)?"""
    try:
        from app.paths import DB_FILE
        return DB_FILE.is_file() and DB_FILE.stat().st_size > 0
    except Exception:
        return False


# Decided ONCE at import: a fresh installation has no database yet.
_FRESH_INSTALL = not _db_exists()


def _secret(key: str, default: str) -> tuple[str, bool]:
    """Value of a secret. Random values are created ONLY on a fresh
    installation (no database yet) - an existing installation keeps exactly
    what it has (even the example value), so no agent is locked out and no
    stored, encrypted secret becomes unreadable."""
    val = (os.getenv(key) or "").strip()
    if val and val != default:
        return val, False
    # An environment variable (e.g. docker-compose) with the example value must
    # not win over a random value that is already in data/.env.
    filed = _env_file_value(key)
    if filed and filed != default:
        os.environ[key] = filed
        return filed, False
    if not _FRESH_INSTALL:
        if val == default or not val:
            print(f"[config] NOTE: {key} is still the example value of .env.example "
                  f"(existing installation - left unchanged)")
        return default, False
    import secrets as _secrets
    val = _secrets.token_urlsafe(48)
    _env_set(key, val)
    os.environ[key] = val
    print(f"[config] fresh installation: random {key} created (data/.env)")
    return val, True


# Optional, set by hand only: further accepted agent tokens (comma separated),
# e.g. the old one after changing AGENT_TOKEN on an existing installation.
# Accepted only for devices that already exist (app/sockets.py).
AGENT_TOKEN_LEGACY: set[str] = {t.strip() for t in (os.getenv("AGENT_TOKEN_LEGACY") or "").split(",") if t.strip()}

# Token for the FIRST contact of new agents (enrollment); afterwards every
# device logs in with its own, constantly changing key (app/agentkeys.py).
AGENT_TOKEN, _AGENT_TOKEN_NEW = _secret("AGENT_TOKEN", _DEFAULT_AGENT_TOKEN)

# JWT_SECRET: signs the login tokens AND is the base for the encryption of
# stored secrets in several modules (VPN keys, BMC/tenant/browser passwords,
# Cloudflare tokens, ...). Therefore random only on a fresh installation.
JWT_SECRET, _JWT_NEW = _secret("JWT_SECRET", _DEFAULT_JWT_SECRET)

# Base of the login-token signatures (app/auth.py derives an own key per user
# from it). Optional JWT_SIGN_SECRET, otherwise JWT_SECRET as before.
JWT_SIGN_SECRET: str = (os.getenv("JWT_SIGN_SECRET") or "").strip() or _env_file_value("JWT_SIGN_SECRET") or JWT_SECRET

# How long a login token is valid (in hours)
JWT_EXPIRE_HOURS: int = 12

# Allowed origin for browser requests (CORS)
CORS_ORIGIN: str = os.getenv("CORS_ORIGIN", "*")

# Apache Guacamole: address of the guacd daemon (proxy that speaks RDP/VNC/SSH).
# The default suits a locally running guacd (e.g. via Docker on port 4822).
GUACD_HOST: str = os.getenv("GUACD_HOST", "127.0.0.1")
GUACD_PORT: int = int(os.getenv("GUACD_PORT", "4822"))


def agent_token_ok(token: str | None) -> bool:
    """Shared agent token (or an old example token of an existing
    installation) - for HTTP downloads of agents (node package etc.)."""
    import hmac as _hmac
    if not token:
        return False
    if _hmac.compare_digest(str(token), AGENT_TOKEN):
        return True
    return str(token) in AGENT_TOKEN_LEGACY
