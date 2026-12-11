#!/usr/bin/env bash
# =============================================================================
# fix.sh - emergency reinstallation of BYTERA RMM from GitHub
# -----------------------------------------------------------------------------
# What it does (in this order):
#   1. Stop the containers (docker compose down).
#   2. Back up important data: src/backend/data, storage, media, logs,
#      src/frontend/image, src/files  ->  src/debug/backup/<timestamp>/
#   3. Download the newest commit from GitHub (default RAPALLE2/BYTERA-RMM, own
#      URL possible) and unpack it.
#   4. Copy the new code to the right place - the backed-up
#      data folders stay untouched.
#   5. Start the containers again (docker compose up -d --build).
#
# Usage (from any folder):
#   bash src/debug/fix.sh
#
# NOTHING is deleted that was not backed up before. If the
# download fails, the old version stays unchanged.
# =============================================================================
set -euo pipefail

# --- determine project root (this script lives in src/debug/) -------------
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"     # .../  (enthaelt src/, docker-compose.yml)
cd "$ROOT"

echo "=============================================="
echo " BYTERA RMM - emergency reinstallation (fix.sh)"
echo " Project folder: $ROOT"
echo "=============================================="

# Folders to KEEP on update (identical to the built-in updater).
PRESERVE="src/backend/data src/backend/media src/backend/storage src/frontend/image src/backend/logs src/files"

# --- determine the docker compose command ----------------------------------------
DC=""
if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
    DC="docker compose"
elif command -v docker-compose >/dev/null 2>&1; then
    DC="docker-compose"
fi

# --- ask for the GitHub URL -----------------------------------------------------
DEFAULT_URL="https://github.com/RAPALLE2/BYTERA-RMM"
printf "Enter GitHub URL, leave empty for %s: " "$DEFAULT_URL"
read -r URL || true
[ -z "${URL:-}" ] && URL="$DEFAULT_URL"

# extract owner/repo from the URL (accepts .git at the end and paths behind it)
CLEAN="${URL%.git}"
CLEAN="${CLEAN#http://}"; CLEAN="${CLEAN#https://}"; CLEAN="${CLEAN#github.com/}"
OWNER="$(printf '%s' "$CLEAN" | cut -d/ -f1)"
REPO="$(printf '%s' "$CLEAN" | cut -d/ -f2)"
if [ -z "$OWNER" ] || [ -z "$REPO" ]; then
    echo "ERROR: could not read owner/repo from '$URL'." >&2
    exit 1
fi
echo "-> Source: $OWNER/$REPO"

# --- 1) stop containers ----------------------------------------------------
echo
echo "[1/5] Stopping containers ..."
if [ -n "$DC" ] && [ -f "$ROOT/docker-compose.yml" ]; then
    $DC down || echo "   (docker compose down reported an error - continuing)"
else
    echo "   (no docker compose found - step skipped)"
fi
# Also stop neighbour containers that the backend creates itself.
if command -v docker >/dev/null 2>&1; then
    for c in bytera-rmm bytera-rmm-guacd bytera-rmm-db bytera-guacd; do
        docker stop "$c" >/dev/null 2>&1 || true
    done
fi

# --- 2) back up data --------------------------------------------------------
STAMP="$(date +%Y-%m-%d_%H%M%S)"
BACKUP="$ROOT/src/debug/backup/$STAMP"
echo
echo "[2/5] Backing up data to $BACKUP ..."
mkdir -p "$BACKUP"
for rel in $PRESERVE; do
    if [ -e "$ROOT/$rel" ]; then
        mkdir -p "$BACKUP/$(dirname "$rel")"
        cp -a "$ROOT/$rel" "$BACKUP/$rel"
        echo "   backed up: $rel"
    fi
done
echo "   Backup finished."

# --- 3) download + unpack newest commit ------------------------------------
echo
echo "[3/5] Downloading newest version from GitHub ..."
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
ZIP="$TMP/src.zip"
OK=0
for REF in HEAD main master; do
    DL="https://codeload.github.com/$OWNER/$REPO/zip/$REF"
    echo "   trying $DL"
    if command -v curl >/dev/null 2>&1; then
        if curl -fsSL "$DL" -o "$ZIP"; then OK=1; break; fi
    elif command -v wget >/dev/null 2>&1; then
        if wget -q "$DL" -O "$ZIP"; then OK=1; break; fi
    else
        echo "ERROR: neither curl nor wget available." >&2; exit 1
    fi
done
[ "$OK" = "1" ] || { echo "ERROR: download failed." >&2; exit 1; }

if command -v unzip >/dev/null 2>&1; then
    unzip -q "$ZIP" -d "$TMP"
else
    python3 -c "import zipfile,sys; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])" "$ZIP" "$TMP"
fi
# GitHub unpacks to <repo>-<ref>/ - find the only subfolder.
SRCROOT="$(find "$TMP" -mindepth 1 -maxdepth 1 -type d ! -name '*.zip' | head -n1)"
[ -n "$SRCROOT" ] && [ -d "$SRCROOT/src" ] || { echo "ERROR: unpacked folder looks wrong." >&2; exit 1; }
echo "   unpacked: $SRCROOT"

# --- 4) copy the new code to the right place ---------------------------
echo
echo "[4/5] Installing new code (data folders are kept) ..."
# Copy robustly: one attempt per file; a single error must NOT abort
# the installation (hence no pipefail-sensitive while). First collect in
# a temporary directory, then copy in.
copied=0; failed=0
set +e
while IFS= read -r -d '' f; do
    rel="${f#"$SRCROOT"/}"
    skip=0
    for pre in $PRESERVE; do
        case "$rel/" in "$pre/"*) skip=1;; esac
    done
    [ "$skip" = "1" ] && continue
    mkdir -p "$ROOT/$(dirname "$rel")" 2>/dev/null
    if cp -f "$f" "$ROOT/$rel" 2>/dev/null; then
        copied=$((copied+1))
    else
        failed=$((failed+1))
        echo "   WARNING: could not copy: $rel"
    fi
done < <(find "$SRCROOT" -type f -print0)
set -e
echo "   Code installed ($copied files, $failed errors)."

# --- 5) start containers again ---------------------------------------------
echo
echo "[5/5] Starting containers ..."
if [ -n "$DC" ] && [ -f "$ROOT/docker-compose.yml" ]; then
    $DC up -d --build
    echo
    echo "Done. Show logs with:  $DC logs -f rmm"
else
    echo "   (no docker compose found - please start the service by hand)"
fi
echo
echo "Backup is located at: $BACKUP"
echo "If something went wrong, you can copy back from there."
