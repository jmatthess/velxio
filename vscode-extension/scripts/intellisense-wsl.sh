#!/usr/bin/env bash
# Run intellisense.py with the provisioned toolchain environment (~/.velxio/env.sh).
set -euo pipefail
VX="${VELXIO_HOME:-$HOME/.velxio}"
if [ ! -f "$VX/env.sh" ]; then
  echo '{"error":"Velxio WSL backend is not set up: run Velxio: Set Up WSL Backend"}'
  exit 3
fi
# shellcheck disable=SC1091
. "$VX/env.sh"
exec "$VX/venv/bin/python" "$(dirname "$0")/intellisense.py" "$@"
