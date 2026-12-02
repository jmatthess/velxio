#!/usr/bin/env bash
# Stop the backend started by run-backend-wsl.sh, including every process it
# spawned (QEMU workers, compilers). Safe to run when nothing is running.
VX="${VELXIO_HOME:-$HOME/.velxio}"
PIDFILE="$VX/backend.pid"
[ -f "$PIDFILE" ] || exit 0
PID="$(cat "$PIDFILE" 2>/dev/null || true)"
rm -f "$PIDFILE"
case "$PID" in ''|*[!0-9]*) exit 0 ;; esac
kill -0 "$PID" 2>/dev/null || exit 0

# Only touch it if it really is our uvicorn (the PID may have been reused).
grep -q 'uvicorn' "/proc/$PID/cmdline" 2>/dev/null || exit 0

descendants() {
  local p
  for p in $(ps -o pid= --ppid "$1" 2>/dev/null); do
    descendants "$p"
    echo "$p"
  done
}
TREE="$(descendants "$PID") $PID"
# shellcheck disable=SC2086
kill -TERM $TREE 2>/dev/null || true
for _ in 1 2 3 4 5 6; do
  sleep 0.5
  alive=""
  for p in $TREE; do kill -0 "$p" 2>/dev/null && alive="$alive $p"; done
  [ -z "$alive" ] && exit 0
done
# shellcheck disable=SC2086
kill -KILL $alive 2>/dev/null || true
