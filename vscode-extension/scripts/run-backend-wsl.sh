#!/usr/bin/env bash
# Start the Velxio backend inside WSL for the VS Code extension.
#
#   run-backend-wsl.sh <backend-dir> <port> [bind-host]
#
# Sources $VELXIO_HOME/env.sh (written by setup-wsl.sh), records the uvicorn
# PID in $VELXIO_HOME/backend.pid so stop-backend-wsl.sh can kill the whole
# tree (uvicorn + QEMU worker processes), then execs uvicorn in the
# foreground. Any backend left over from a previous VS Code session (crash,
# killed extension host) is stopped first.
set -euo pipefail

BACKEND_DIR="${1:?usage: run-backend-wsl.sh <backend-dir> <port> [bind-host]}"
PORT="${2:?port required}"
HOST="${3:-127.0.0.1}"
VX="${VELXIO_HOME:-$HOME/.velxio}"
HERE="$(cd "$(dirname "$0")" && pwd)"

if [ ! -f "$VX/env.sh" ] || [ ! -x "$VX/venv/bin/python" ]; then
  echo "Velxio WSL backend is not set up: run 'Velxio: Set Up WSL Backend' in VS Code first." >&2
  exit 3
fi

# Stop a stale backend from an earlier session.
if [ -f "$VX/backend.pid" ]; then
  bash "$HERE/stop-backend-wsl.sh" >/dev/null 2>&1 || true
fi

# shellcheck disable=SC1091
. "$VX/env.sh"
# Mirror the image's entrypoint: IDF environment first (if installed), Rust
# tools appended after it so `cc` stays the host compiler.
if [ -f "$IDF_PATH/export.sh" ]; then
  # shellcheck disable=SC1091
  . "$IDF_PATH/export.sh" >/dev/null 2>&1 || echo "[run-backend] ESP-IDF export.sh failed; ESP32 builds may not work" >&2
fi
export PATH="$VX/venv/bin:$PATH:$VELXIO_CARGO_BIN"
export PYTHONUNBUFFERED=1

cd "$BACKEND_DIR"
echo $$ > "$VX/backend.pid"
echo "[run-backend] $(date -Is) pid $$ serving $BACKEND_DIR on $HOST:$PORT"
exec "$VX/venv/bin/python" -m uvicorn app.main:app --host "$HOST" --port "$PORT"
