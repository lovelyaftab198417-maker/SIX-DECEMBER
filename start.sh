#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"

for tool in cargo npm; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "Missing $tool on PATH. Run setup.py and install the required toolchain first." >&2
    exit 1
  fi
done

if [[ ! -f web/package.json ]]; then
  echo "web/package.json is missing." >&2
  exit 1
fi

if [[ ${1:-} == --check ]]; then
  echo "Startup prerequisites found."
  cargo --version
  npm --version
  exit 0
fi

if [[ $# -ne 0 ]]; then
  echo "Usage: bash start.sh [--check]" >&2
  exit 2
fi

backend_pid=''
frontend_pid=''
cleanup() {
  trap - EXIT INT TERM
  [[ -z $frontend_pid ]] || kill "$frontend_pid" 2>/dev/null || true
  [[ -z $backend_pid ]] || kill "$backend_pid" 2>/dev/null || true
  wait 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

echo "Starting Rust API on http://127.0.0.1:8789"
cargo run -p object-engine-service &
backend_pid=$!

echo "Starting Angular app on http://localhost:4200"
npm --prefix web start &
frontend_pid=$!

# Keep this script alive while both services run. Exit if either stops.
while kill -0 "$backend_pid" 2>/dev/null && kill -0 "$frontend_pid" 2>/dev/null; do
  sleep 1
done

echo "A service stopped; shutting down the other service." >&2
exit 1
