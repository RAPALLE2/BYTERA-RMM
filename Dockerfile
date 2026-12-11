# ─────────────────────────────────────────────────────────────────────────────
# BYTERA RMM - container image
#
# Contains: Python 3.12 + all dependencies from src/backend/data/requirements.txt.
# The actual code (src/) is mounted as a volume from the
# project folder (see docker-compose.yml). That is intended:
#   - the source editor (Settings -> Source) can really save files,
#   - the self-update (Settings -> Update) can swap the code,
#   - database, recordings and .env survive every image update.
#
# Build & start:   docker compose up -d --build
# Show logs:       docker compose logs -f
# ─────────────────────────────────────────────────────────────────────────────

FROM python:3.12-slim

# --- basic settings ----------------------------------------------------------
ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    MALLOC_ARENA_MAX=2 \
    PIP_NO_CACHE_DIR=1 \
    PIP_ROOT_USER_ACTION=ignore \
    TZ=Europe/Berlin

# The container must also be able to run under a FOREIGN UID - e.g. with
# "user:" in docker-compose.yml, with rootless Docker or in an
# unprivileged LXC where bind mounts arrive UID-shifted. For that:
#   HOME=/tmp        writable for every UID (pip/cache need a HOME)
#   PYTHONPATH       finds the package "app" independently of the working directory
#   *_CACHE_DIR      no write attempts into non-writable folders
ENV HOME=/tmp \
    PYTHONPATH=/app/src/backend \
    PIP_CACHE_DIR=/tmp/.cache/pip \
    XDG_CACHE_HOME=/tmp/.cache

# Marks the installation kind. Read by src/backend/app/runtime_env.py
# and shown in the UI as "Installed as a Docker container".
ENV RMM_INSTALL_KIND=docker

# In the container the server MUST bind to all interfaces - otherwise the
# dashboard is not reachable from outside the container.
ENV HOST=0.0.0.0 \
    PORT=4000

# --- system packages ---------------------------------------------------------
# curl        -> health check
# tzdata      -> correct local time in logs/audit
# ca-certs    -> HTTPS (GitHub update, webhooks)
# iputils/net -> network scanner & speed test need ping/traceroute
# git         -> module "spaces": Git repositories in a space
# build-essential + libffi/libssl -> fallback if no matching wheel exists
#                                   for bcrypt/cryptography
RUN apt-get update && apt-get install -y --no-install-recommends \
        curl \
        git \
        ca-certificates \
        tzdata \
        iputils-ping \
        iproute2 \
        net-tools \
        build-essential \
        libffi-dev \
        libssl-dev \
        wireguard-tools \
        iptables \
        procps \
    && rm -rf /var/lib/apt/lists/*

# --- WireGuard in user space -------------------------------------------------
# wireguard-go is the reference implementation of the WireGuard developers. It runs
# completely in user space and needs NO kernel module - decisive on
# NAS systems, because WireGuard only came into the kernel with Linux 5.6, and many
# NAS still run on 4.x.
#
# Deliberately in a step of its OWN and with '|| true': the package is not present in
# every Debian release. If it is missing, the build should still
# finish - the backend then falls back to its own implementation and
# says so in the log too. Aborting the whole image because of an
# optional package would be the wrong trade-off.
RUN apt-get update \
    && (apt-get install -y --no-install-recommends wireguard-go \
        || echo "[build] wireguard-go not available - the VPN uses the built-in implementation") \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# --- Python dependencies -----------------------------------------------------
# Copy ONLY requirements.txt first: as long as this file does not change,
# Docker uses the cache and a rebuild takes seconds instead of minutes.
COPY src/backend/data/requirements.txt /app/src/backend/data/requirements.txt
RUN pip install --upgrade pip && \
    pip install -r /app/src/backend/data/requirements.txt && \
    # Make the packages readable for EVERY UID. Depending on the umask pip creates
    # 0700 rights; if the container then runs under another UID, even the
    # import fails ("ModuleNotFoundError") - although everything is installed.
    chmod -R a+rX "$(python -c 'import sysconfig; print(sysconfig.get_paths()["purelib"])')" /usr/local/bin

# --- project code ------------------------------------------------------------
# Usually overlaid by the volume at start; it is still in the image
# so the image can also run on its own without a bind mount.
COPY src /app/src

# Marker file: a second, independent signal for the Docker detection
# (in case somebody overrides the environment variable).
RUN echo "docker" > /app/.docker-install \
    # Make the project files readable and enterable for every UID too.
    && chmod -R a+rX /app \
    # The backend writes these folders during operation: data/ (database,
    # settings), logs/ and storage/ (ALL files: dist, web, docker,
    # spaces, recordings, attachments ...). If no volume is mounted,
    # they must also be writable for a foreign UID.
    && mkdir -p /app/src/backend/data /app/src/backend/logs /app/src/backend/storage \
    && chmod -R a+rwX /app/src/backend/data /app/src/backend/logs \
                      /app/src/backend/storage /tmp

# Start script: writes an environment report into the log, checks the
# requirements and only then starts main.py. That way there is ALWAYS
# something in "docker compose logs" on a failed start.
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN sed -i 's/\r$//' /usr/local/bin/docker-entrypoint.sh \
    && chmod 0755 /usr/local/bin/docker-entrypoint.sh

WORKDIR /app/src/backend

EXPOSE 4000 4443

# Health check.
#
# Two changes compared to before, both from a real incident:
#   1. /api/health is checked instead of "/". "/" delivers the complete
#      dashboard page - i.e. file accesses that can take longer
#      under load. The endpoint /api/health touches neither the database nor
#      files and answers even when the server is very
#      busy.
#   2. Timeout 5s -> 15s and 3 -> 5 retries. Five seconds are too
#      short: during the mass update of all agents the server was briefly
#      busy, the health check fired, and the container counted as
#      unhealthy - although the backend was completely fine. A
#      health check that raises false alarms under load does more
#      harm than none at all.
HEALTHCHECK --interval=30s --timeout=15s --start-period=90s --retries=5 \
    CMD curl -fsS "http://127.0.0.1:${PORT}/api/health" >/dev/null || exit 1

# Python crash reports (also on hard errors) into the log.
ENV PYTHONFAULTHANDLER=1

# The start script takes over: diagnostics -> checks -> main.py.
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
