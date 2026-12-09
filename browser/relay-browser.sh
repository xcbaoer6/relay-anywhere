#!/usr/bin/env bash
# relay-browser — open the relay desktop browser (pinned identity,
# persistent profile). Installed by install.sh; see browser/README.md.
set -euo pipefail

BROWSER_HOME="${RELAY_BROWSER_HOME:-$HOME/.relay-anywhere/browser}"
VENV_PY="$BROWSER_HOME/venv/bin/python"
# install.sh symlinks this script into the global bin dir; resolve the
# real location so launch.py (installed next to it) is found either way.
SELF="$(readlink -f "${BASH_SOURCE[0]}")"
LAUNCH="$(dirname "$SELF")/launch.py"

if [ ! -x "$VENV_PY" ]; then
  echo "relay-browser: browser component not installed (missing $VENV_PY)." >&2
  echo "Run install.sh, or install.sh --no-browser was used." >&2
  exit 1
fi

exec "$VENV_PY" "$LAUNCH" --state-dir "$BROWSER_HOME" "$@"
