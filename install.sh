#!/usr/bin/env bash
# relay-anywhere one-command installer (Linux).
#
# Installs everything the controlled machine needs:
#   - Node.js >= 22 (only when missing or too old)
#   - screen-relay      (desktop session + watch/control engine)
#   - agent-desktop     (accessibility-tree semantic control)
#   - relay-anywhere MCP bridge (this repo's mcp/ package, as a service)
#   - the desktop browser (this repo's browser/ component: a browser
#     with a pinned device identity and a persistent profile, opened
#     inside the session with the `relay-browser` command)
#   - the self-built engine (this repo's engine/ component): the
#     default controlled-host engine. It is built, installed and
#     started by this script, and new sessions point at it.
#     screen-relay stays installed and its session stays startable
#     as the explicit fallback: point a session at the screen-relay
#     address instead to use it.
# then starts the session, runs self-checks, issues the first MCP token
# and prints the watch link, the MCP endpoint, the token and a
# ready-to-paste agent configuration.
#
# Usage:  ./install.sh [--auto-update] [--no-browser] [--no-engine] [--channel <stable|beta>]
#         ./install.sh --update [--auto]
# --no-browser   Skip the desktop browser component.
# --no-engine    Skip the self-built engine (engine/ component, Rust);
#                sessions then use screen-relay, the fallback engine.
# --with-engine  Kept for compatibility: the engine is installed by
#                default, so this flag changes nothing.
# --channel      Update channel this host follows: stable (default)
#                tracks the latest published release; beta also
#                takes pre-releases. Recorded in the state dir's
#                update-channel file, which the bridge's update
#                checker and --update both read. RELAY_UPDATE_CHANNEL
#                in the bridge's environment overrides the file for
#                the checker.
# Re-running is safe: every step is idempotent.
#
# --update       Update an existing install to the latest release tag:
#                rebuilds the bridge, restarts the service, verifies
#                the health endpoint reports the new version, and
#                rolls back to the previous build on any failure.
#                Must run from the git clone the install came from.
# --auto         With --update: the automatic mode the auto-update
#                timer runs. Acts only when a newer release exists
#                AND the desktop is idle (the bridge persists its
#                control state in the state dir; an update never
#                lands in the middle of a session). Busy or already
#                current is a successful no-op; the next timer round
#                retries. Without --auto, --update acts immediately —
#                the mode for a user who just said yes.
# --auto-update  Opt into automatic updates: sets the bridge's
#                auto-update flag and registers a systemd timer that
#                runs `--update --auto` every 10 minutes. Off by
#                default: a tool that can operate a desktop should
#                not silently replace itself; by default the bridge
#                instead tells the connected agent when an update
#                exists, and the agent asks its user.
#
# Platform note: Linux is the verified target. macOS and Windows hosts
# are not yet verified for the fused MCP setup.

set -euo pipefail

# Pinned dependency versions (lock-step with mcp/package.json).
SCREEN_RELAY_VERSION="0.2.0"
# Node is pinned, not "latest 22.x": the npm bundled with some later
# 22.x releases cannot install packages at all (its minizlib breaks
# under that Node build), while 22.12.0 is verified end to end.
NODE_VERSION="v22.12.0"
MCP_PORT="${RELAY_MCP_PORT:-8090}"

REPO_URL="https://github.com/xcbaoer6/relay-anywhere.git"
INSTALL_DIR="${RELAY_INSTALL_DIR:-/opt/relay-anywhere}"
ENGINE_DIR="$INSTALL_DIR/engine"
BRIDGE_DIR="$INSTALL_DIR/mcp-bridge"
STATE_DIR="$HOME/.relay-anywhere-mcp"
BROWSER_HOME="${RELAY_BROWSER_HOME:-$HOME/.relay-anywhere/browser}"
SERVICE_NAME="relay-mcp-bridge"

say()  { printf '\n== %s ==\n' "$*"; }
info() { printf '  %s\n' "$*"; }
die()  { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

MODE="install"
AUTO_UPDATE=0
UPDATE_AUTO=0
BROWSER=1
ENGINE=1
ENGINE_ADDR="127.0.0.1:8091"
CHANNEL=""
while [ $# -gt 0 ]; do
  case "$1" in
    --update) MODE="update" ;;
    --auto-update) AUTO_UPDATE=1 ;;
    --auto) UPDATE_AUTO=1 ;;
    --no-browser) BROWSER=0 ;;
    --with-engine) ENGINE=1 ;;
    --no-engine) ENGINE=0 ;;
    --channel) shift; [ $# -gt 0 ] || die "--channel needs a value (stable or beta)"; CHANNEL="$1" ;;
    --channel=*) CHANNEL="${1#--channel=}" ;;
    *) die "unknown argument: $1 (expected --update, --auto, --auto-update, --no-browser, --with-engine, --no-engine or --channel)" ;;
  esac
  shift
done
case "$CHANNEL" in
  ""|stable|beta) ;;
  *) die "unknown update channel: $CHANNEL (expected stable or beta)" ;;
esac
# Record an explicitly chosen channel before anything else runs, so
# both the bridge's checker and a later bare --update follow it.
if [ -n "$CHANNEL" ]; then
  mkdir -p "$STATE_DIR"
  printf '%s' "$CHANNEL" > "$STATE_DIR/update-channel"
fi
# The effective channel: explicit flag, else the recorded file, else stable.
EFFECTIVE_CHANNEL="$CHANNEL"
if [ -z "$EFFECTIVE_CHANNEL" ] && [ -f "$STATE_DIR/update-channel" ]; then
  EFFECTIVE_CHANNEL="$(cat "$STATE_DIR/update-channel")"
fi
[ -n "$EFFECTIVE_CHANNEL" ] || EFFECTIVE_CHANNEL="stable"

SUDO=""
if [ "$(id -u)" -ne 0 ]; then
  command -v sudo >/dev/null 2>&1 || die "root or sudo is required"
  SUDO="sudo"
fi

# ---------------------------------------------------------------- OS gate
case "$(uname -s)" in
  Linux) ;;
  Darwin) die "macOS hosts are not yet verified for the fused MCP setup (Linux first)." ;;
  *) die "unsupported OS: $(uname -s) (Linux is the verified target)" ;;
esac
ARCH="$(uname -m)"
case "$ARCH" in
  x86_64) NODE_ARCH="x64" ;;
  aarch64|arm64) NODE_ARCH="arm64" ;;
  *) die "unsupported CPU architecture: $ARCH" ;;
esac

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# ------------------------------------------------------------- Node >= 22
node_major() {
  command -v node >/dev/null 2>&1 || { echo 0; return; }
  node -v | sed 's/^v//; s/\..*//'
}
NODE_BIN_DIR=""
if [ "$(node_major)" -ge 22 ]; then
  NODE_BIN_DIR="$(dirname "$(command -v node)")"
  info "Node $(node -v) already present"
else
  say "Installing Node.js $NODE_VERSION"
  TARBALL="node-${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz"
  curl -fsSL "https://nodejs.org/dist/${NODE_VERSION}/${TARBALL}" -o "/tmp/${TARBALL}"
  $SUDO mkdir -p /opt/node22
  $SUDO tar -xJf "/tmp/${TARBALL}" -C /opt/node22 --strip-components=1
  rm -f "/tmp/${TARBALL}"
  NODE_BIN_DIR="/opt/node22/bin"
fi
export PATH="$NODE_BIN_DIR:$PATH"
info "Using node $(node -v) from $NODE_BIN_DIR"

# Is $1 a newer relay-anywhere version than $2? Versions are x.y.z
# with an optional _N respin suffix that counts as a further
# increment of the same x.y.z; sort -V orders them that way
# (0.3.0_2 > 0.3.0_1 > 0.2.2). Mirrors isNewerVersion in the bridge.
version_newer() {
  [ "$1" != "$2" ] && [ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | tail -1)" = "$1" ]
}

# Is someone operating the desktop through the bridge right now?
# The bridge persists its control state (control-state.json in the
# state dir) on every change. A bridge that does not answer its
# health endpoint cannot be interrupted, so it counts as idle; a
# bridge that answers but has reported no free state is treated as
# busy — unknown never interrupts.
bridge_busy() {
  curl -fsS "http://127.0.0.1:${MCP_PORT}/health" >/dev/null 2>&1 || return 1
  local state=""
  if [ -f "$STATE_DIR/control-state.json" ]; then
    state="$(sed -n 's/.*"state": *"\([a-z]*\)".*/\1/p' "$STATE_DIR/control-state.json" | head -1)"
  fi
  [ "$state" = "free" ] && return 1
  return 0
}

# ------------------------------------------------------------ Update mode
# Rebuild the bridge from the latest release tag, restart the service,
# verify the health endpoint reports the new version; roll back to the
# previous build on any failure. Tokens and state are never touched.
if [ "$MODE" = "update" ]; then
  say "Updating relay-anywhere"
  # Retired with the plan-based auto-update: no longer read anywhere.
  rm -f "$STATE_DIR/update-schedule.json"
  if [ "$UPDATE_AUTO" -eq 1 ] && [ ! -f "$STATE_DIR/auto-update.enabled" ]; then
    info "automatic updates are not enabled on this host; nothing to do"
    exit 0
  fi
  [ -d "$SCRIPT_DIR/.git" ] || die "--update must run from the git clone of the repository (this script's directory is not one)"
  [ -f "$BRIDGE_DIR/package.json" ] || die "no existing bridge install at $BRIDGE_DIR; run ./install.sh first"
  CUR_VER="$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$BRIDGE_DIR/package.json" | head -1)"
  [ -n "$CUR_VER" ] || die "cannot read the installed bridge version from $BRIDGE_DIR/package.json"
  git -C "$SCRIPT_DIR" fetch --tags --quiet origin || die "git fetch failed; cannot learn the latest release"
  if [ "$EFFECTIVE_CHANNEL" = "beta" ]; then
    LATEST_TAG="$(git -C "$SCRIPT_DIR" tag -l 'v*' | sort -V | tail -1)"
  else
    # Stable skips pre-release tags (anything with a -suffix).
    LATEST_TAG="$(git -C "$SCRIPT_DIR" tag -l 'v*' | grep -v -- '-' | sort -V | tail -1)"
  fi
  [ -n "$LATEST_TAG" ] || die "no release tags found in this clone"
  LATEST_VER="${LATEST_TAG#v}"
  info "installed: $CUR_VER — latest release ($EFFECTIVE_CHANNEL channel): $LATEST_VER"
  if [ "$CUR_VER" = "$LATEST_VER" ]; then
    info "already at the latest release; nothing to do"
    exit 0
  fi
  if [ "$UPDATE_AUTO" -eq 1 ]; then
    # Automatic mode: only a strictly newer release counts, and only
    # an idle desktop gets updated. Anything else is a no-op the
    # next timer round retries.
    if ! version_newer "$LATEST_VER" "$CUR_VER"; then
      info "no release newer than the installed $CUR_VER; nothing to do"
      exit 0
    fi
    if bridge_busy; then
      info "update to $LATEST_VER is ready but the desktop is in use; the next timer round will retry"
      exit 0
    fi
    info "desktop is idle; applying the automatic update to $LATEST_VER"
  fi

  PREV_DIR="$INSTALL_DIR/mcp-bridge.prev"
  say "Backing up the current bridge to $PREV_DIR"
  $SUDO rm -rf "$PREV_DIR"
  $SUDO cp -a "$BRIDGE_DIR" "$PREV_DIR"

  restart_bridge() {
    if command -v systemctl >/dev/null 2>&1; then
      $SUDO systemctl restart "$SERVICE_NAME" || true
    else
      pkill -f "$BRIDGE_DIR/dist/server.js" || true
      sleep 1
      RELAY_MCP_PORT="$MCP_PORT" nohup "$NODE_BIN_DIR/node" "$BRIDGE_DIR/dist/server.js" \
        > "$STATE_DIR/bridge.log" 2>&1 &
    fi
  }
  health_version() {
    curl -fsS "http://127.0.0.1:${MCP_PORT}/health" 2>/dev/null \
      | sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' | head -1
  }

  UPDATE_OK=0
  (
    git -C "$SCRIPT_DIR" checkout --quiet "$LATEST_TAG" &&
    $SUDO tar -cf - -C "$SCRIPT_DIR/mcp" --exclude=node_modules --exclude=dist . | $SUDO tar -xf - -C "$BRIDGE_DIR" &&
    cd "$BRIDGE_DIR" &&
    $SUDO env PATH="$PATH" npm install --no-audit --no-fund &&
    $SUDO env PATH="$PATH" npm run build &&
    $SUDO env PATH="$PATH" npm prune --omit=dev --no-audit --no-fund &&
    { node node_modules/agent-browser/bin/agent-browser.js install >/dev/null 2>&1 || true; } &&
    { [ -f "$STATE_DIR/models/icon-detect.onnx" ] || { mkdir -p "$STATE_DIR/models" && curl -fsSL -o "$STATE_DIR/models/icon-detect.onnx" "https://raw.githubusercontent.com/88plug/screen-mcp/main/models/onnx/model.onnx" || true; }; }
  ) && UPDATE_OK=1

  if [ "$UPDATE_OK" -eq 1 ]; then
    restart_bridge
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      [ "$(health_version)" = "$LATEST_VER" ] && break
      sleep 1
    done
    [ "$(health_version)" = "$LATEST_VER" ] || UPDATE_OK=0
  fi

  if [ "$UPDATE_OK" -ne 1 ]; then
    say "Update failed — rolling back to $CUR_VER"
    $SUDO rm -rf "$BRIDGE_DIR"
    $SUDO mv "$PREV_DIR" "$BRIDGE_DIR"
    restart_bridge
    die "update to $LATEST_VER failed and was rolled back; the previous version is running"
  fi

  say "Updated to relay-anywhere $LATEST_VER"
  info "previous build kept at $PREV_DIR"
  exit 0
fi

# ------------------------------------------------------- Global CLI tools
say "Installing screen-relay@${SCREEN_RELAY_VERSION}"
npm install -g "screen-relay@${SCREEN_RELAY_VERSION}"
GLOBAL_BIN_DIR="$(npm prefix -g)/bin"
export PATH="$GLOBAL_BIN_DIR:$PATH"

say "Preparing the desktop engine (system packages + engine build)"
screen-relay install || info "screen-relay install reported issues; doctor output below will show what is missing"

# agent-desktop keeps per-app state under ~/.agent-desktop; it must not
# be group/other readable (it refuses to run otherwise).
mkdir -p "$HOME/.agent-desktop"
chmod 700 "$HOME/.agent-desktop" || true

# On Linux, Chromium-based browsers only publish their accessibility
# tree when the desktop reports assistive technology as enabled.
# Without this, browser windows stay invisible to semantic control.
if command -v gsettings >/dev/null 2>&1; then
  gsettings set org.gnome.desktop.interface toolkit-accessibility true || true
fi

# ------------------------------------------------------------ MCP bridge
say "Installing the MCP bridge"
SRC_DIR="$SCRIPT_DIR"
if [ ! -f "$SRC_DIR/mcp/package.json" ]; then
  info "mcp/ not found next to this script; cloning the repository"
  TMP_CLONE="$(mktemp -d)"
  git clone --depth 1 "$REPO_URL" "$TMP_CLONE/relay-anywhere"
  SRC_DIR="$TMP_CLONE/relay-anywhere"
fi
$SUDO mkdir -p "$BRIDGE_DIR"
$SUDO tar -cf - -C "$SRC_DIR/mcp" --exclude=node_modules --exclude=dist . | $SUDO tar -xf - -C "$BRIDGE_DIR"
( cd "$BRIDGE_DIR" && $SUDO env PATH="$PATH" npm install --no-audit --no-fund \
    && $SUDO env PATH="$PATH" npm run build \
    && $SUDO env PATH="$PATH" npm prune --omit=dev --no-audit --no-fund )
# Browser element-list tools need a Chrome build; fetch it once.
# Failure is non-fatal: desktop tools still work, browser_* reports it.
# Visual marks model (OmniParser icon_detect, MIT weights, ONNX export).
mkdir -p "$STATE_DIR/models"
if [ ! -f "$STATE_DIR/models/icon-detect.onnx" ]; then
  curl -fsSL -o "$STATE_DIR/models/icon-detect.onnx" \
    "https://raw.githubusercontent.com/88plug/screen-mcp/main/models/onnx/model.onnx" \
    || info "marks model download failed; screen_marks will report it until the file exists"
fi
say "Fetching the browser for element-list tools"
( cd "$BRIDGE_DIR" && node node_modules/agent-browser/bin/agent-browser.js install ) \
  || info "browser download failed; browser_* tools will report it until 'agent-browser install' succeeds"
mkdir -p "$STATE_DIR"
chmod 700 "$STATE_DIR" || true

# --------------------------------------------------------- Desktop session
say "Starting the desktop session"
if screen-relay status --json 2>/dev/null | grep -q '"running":true'; then
  info "session already running"
else
  screen-relay up --detach --audio-output off --mic off
fi

# ------------------------------------------------------------ Bridge service
say "Registering the bridge service"
if command -v systemctl >/dev/null 2>&1; then
  $SUDO tee "/etc/systemd/system/${SERVICE_NAME}.service" >/dev/null <<EOF
[Unit]
Description=relay-anywhere MCP bridge
After=network.target

[Service]
Type=simple
ExecStart=$NODE_BIN_DIR/node $BRIDGE_DIR/dist/server.js
Environment=PATH=$NODE_BIN_DIR:$GLOBAL_BIN_DIR:/usr/local/bin:/usr/bin:/bin
Environment=RELAY_MCP_PORT=$MCP_PORT
Environment=HOME=$HOME
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF
  $SUDO systemctl daemon-reload
  $SUDO systemctl enable --now "$SERVICE_NAME"
else
  info "systemd not found; starting the bridge in the background instead"
  RELAY_MCP_PORT="$MCP_PORT" nohup "$NODE_BIN_DIR/node" "$BRIDGE_DIR/dist/server.js" \
    > "$STATE_DIR/bridge.log" 2>&1 &
fi

# ------------------------------------------------------- Desktop browser
if [ "$BROWSER" -eq 1 ]; then
  say "Installing the desktop browser"
  BROWSER_DIR="$INSTALL_DIR/browser"
  $SUDO mkdir -p "$BROWSER_DIR"
  $SUDO tar -cf - -C "$SRC_DIR/browser" --exclude=__pycache__ . | $SUDO tar -xf - -C "$BROWSER_DIR"
  $SUDO chmod +x "$BROWSER_DIR/relay-browser.sh"
  command -v python3 >/dev/null 2>&1 \
    || die "python3 not found (the desktop browser needs python3 >= 3.10; rerun with --no-browser to skip it)"
  mkdir -p "$BROWSER_HOME"
  if [ ! -x "$BROWSER_HOME/venv/bin/python" ]; then
    python3 -m venv "$BROWSER_HOME/venv" \
      || die "python3 -m venv failed (install the python3-venv package, or rerun with --no-browser)"
  fi
  "$BROWSER_HOME/venv/bin/pip" install --quiet --upgrade pip
  "$BROWSER_HOME/venv/bin/pip" install --quiet -r "$BROWSER_DIR/requirements.txt"
  # Browser build download; fetch is idempotent and skips when present.
  "$BROWSER_HOME/venv/bin/python" -m camoufox fetch
  # Pin the device identity now, so the first session already presents it.
  "$BROWSER_HOME/venv/bin/python" "$BROWSER_DIR/identity.py" "$BROWSER_HOME" >/dev/null
  $SUDO ln -sf "$BROWSER_DIR/relay-browser.sh" "$GLOBAL_BIN_DIR/relay-browser"
  info "desktop browser: relay-browser (identity pinned in $BROWSER_HOME)"
else
  info "desktop browser skipped (--no-browser)"
fi

# ------------------------------------------------- Self-built engine
# The default controlled-host engine: builds the engine/ workspace,
# installs the daemon beside the other components, provisions its
# config, and starts it. New sessions point at this engine (address
# $ENGINE_ADDR, token in $ENGINE_DIR/engine-token). screen-relay
# stays installed as the explicit fallback — point a session at the
# screen-relay address instead to use it.
if [ "$ENGINE" -eq 1 ]; then
  say "Building the self-built engine"
  command -v cargo >/dev/null 2>&1 \
    || die "cargo not found (the engine is a Rust workspace; install Rust or rerun with --no-engine)"
  ( cd "$SRC_DIR/engine" && cargo build --release -p relay-engine-server )
  $SUDO mkdir -p "$ENGINE_DIR"
  $SUDO install -m 0755 "$SRC_DIR/engine/target/release/relay-engine" "$ENGINE_DIR/relay-engine"
  $SUDO install -m 0644 "$SRC_DIR/engine/config.example.toml" "$ENGINE_DIR/config.example.toml"
  # Provision the live config once; an existing engine.toml is the
  # operator's and is never overwritten.
  if [ ! -f "$ENGINE_DIR/engine.toml" ]; then
    $SUDO install -m 0644 "$SRC_DIR/engine/config.example.toml" "$ENGINE_DIR/engine.toml"
  fi

  # The engine attaches to the desktop session's display: prefer the
  # display of the live screen-relay session, else the caller's.
  ENGINE_DISPLAY="${DISPLAY:-}"
  SR_DISPLAY="$(screen-relay status --json 2>/dev/null | sed -n 's/.*"display": *"\([^"]*\)".*/\1/p' | head -1)"
  [ -n "$SR_DISPLAY" ] && ENGINE_DISPLAY="$SR_DISPLAY"
  # Same for the display's authority file: without it the engine is
  # refused by the X server even with the right DISPLAY.
  ENGINE_XAUTHORITY="$(screen-relay status --json 2>/dev/null | sed -n 's/.*"xauthority": *"\([^"]*\)".*/\1/p' | head -1)"
  [ -n "$ENGINE_XAUTHORITY" ] || ENGINE_XAUTHORITY="${XAUTHORITY:-$HOME/.Xauthority}"

  say "Starting the self-built engine"
  if curl -fsS "http://${ENGINE_ADDR}/health" >/dev/null 2>&1; then
    info "engine already running at $ENGINE_ADDR"
  elif command -v systemctl >/dev/null 2>&1 && systemctl is-system-running >/dev/null 2>&1; then
    $SUDO tee "/etc/systemd/system/relay-engine.service" >/dev/null <<EOF
[Unit]
Description=relay-anywhere self-built engine
After=network.target

[Service]
Type=simple
WorkingDirectory=$ENGINE_DIR
ExecStart=$ENGINE_DIR/relay-engine --config $ENGINE_DIR/engine.toml
Environment=DISPLAY=$ENGINE_DISPLAY
Environment=XAUTHORITY=$ENGINE_XAUTHORITY
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF
    $SUDO systemctl daemon-reload
    $SUDO systemctl enable --now relay-engine
  else
    info "systemd not available; starting the engine in the background instead"
    ( cd "$ENGINE_DIR" && DISPLAY="$ENGINE_DISPLAY" XAUTHORITY="$ENGINE_XAUTHORITY" nohup "$ENGINE_DIR/relay-engine" \
        --config "$ENGINE_DIR/engine.toml" > "$ENGINE_DIR/engine.log" 2>&1 & )
  fi
  ENGINE_HEALTH=""
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    ENGINE_HEALTH="$(curl -fsS "http://${ENGINE_ADDR}/health" 2>/dev/null || true)"
    [ -n "$ENGINE_HEALTH" ] && break
    sleep 1
  done
  [ -n "$ENGINE_HEALTH" ] \
    || die "self-built engine did not answer on $ENGINE_ADDR (log: journalctl -u relay-engine or $ENGINE_DIR/engine.log)"
  info "engine health: $ENGINE_HEALTH"
fi

# ------------------------------------------- Auto-update timer (opt-in)
if [ "$AUTO_UPDATE" -eq 1 ]; then
  say "Registering the auto-update timer (every 10 minutes)"
  if ! command -v systemctl >/dev/null 2>&1; then
    info "no systemd; auto-update timer skipped (run ./install.sh --update manually)"
  elif [ ! -d "$SCRIPT_DIR/.git" ]; then
    info "this script is not running from a git clone; auto-update timer skipped (it needs a persistent clone to update from)"
  else
    mkdir -p "$STATE_DIR"
    : > "$STATE_DIR/auto-update.enabled"
    rm -f "$STATE_DIR/update-schedule.json"
    $SUDO tee "/etc/systemd/system/relay-anywhere-update.service" >/dev/null <<EOF
[Unit]
Description=relay-anywhere auto-update
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=$SCRIPT_DIR/install.sh --update --auto
EOF
    $SUDO tee "/etc/systemd/system/relay-anywhere-update.timer" >/dev/null <<EOF
[Unit]
Description=relay-anywhere auto-update check (every 10 minutes)

[Timer]
OnBootSec=2min
OnUnitActiveSec=10min

[Install]
WantedBy=timers.target
EOF
    $SUDO systemctl daemon-reload
    $SUDO systemctl enable --now relay-anywhere-update.timer
    info "auto-update on: the timer checks every 10 minutes and installs new releases at the first idle moment, never while the desktop is in use"
    info "turn it off with: systemctl disable --now relay-anywhere-update.timer, and remove $STATE_DIR/auto-update.enabled"
  fi
fi

# --------------------------------------------------------------- Self-check
say "Self-check"
HEALTH=""
for _ in 1 2 3 4 5 6 7 8 9 10; do
  HEALTH="$(curl -fsS "http://127.0.0.1:${MCP_PORT}/health" 2>/dev/null || true)"
  [ -n "$HEALTH" ] && break
  sleep 1
done
[ -n "$HEALTH" ] || die "bridge did not answer on port $MCP_PORT (log: journalctl -u $SERVICE_NAME or $STATE_DIR/bridge.log)"
info "bridge health: $HEALTH"

screen-relay doctor || true

AD_STATUS="$(agent-desktop status 2>/dev/null || true)"
printf '%s' "$AD_STATUS" | grep -q '"granted"' \
  && info "agent-desktop: accessibility granted" \
  || info "agent-desktop: accessibility NOT confirmed yet (the first semantic action may need a headed session; see agent-desktop status)"

SESSION_JSON="$(screen-relay status --json 2>/dev/null || true)"
printf '%s' "$SESSION_JSON" | grep -q '"running":true' \
  || die "desktop session is not running"
info "desktop session: running"

if [ "$BROWSER" -eq 1 ]; then
  [ -f "$BROWSER_HOME/identity.json" ] \
    && info "desktop browser: identity pinned" \
    || info "desktop browser: identity will be pinned on first launch"
fi

if [ "$ENGINE" -eq 1 ]; then
  curl -fsS "http://${ENGINE_ADDR}/health" >/dev/null 2>&1 \
    && info "self-built engine: running at $ENGINE_ADDR (the default for new sessions)" \
    || die "self-built engine is not answering on $ENGINE_ADDR (log: journalctl -u relay-engine or $ENGINE_DIR/engine.log)"
fi

# ------------------------------------------------------------------ Token
say "Issuing the first MCP token"
TOKEN_JSON="$("$NODE_BIN_DIR/node" "$BRIDGE_DIR/dist/server.js" token issue --name default)"
MCP_TOKEN="$(printf '%s' "$TOKEN_JSON" | sed -n 's/.*"token": *"\(ramcp_[A-Za-z0-9_-]*\)".*/\1/p')"
[ -n "$MCP_TOKEN" ] || die "token issue failed: $TOKEN_JSON"

# ----------------------------------------------------------------- Report
SESSION_URL="$(printf '%s' "$SESSION_JSON" | sed -n 's/.*"url": *"\([^"]*\)".*/\1/p' | head -1)"
LOCAL_URL="$(printf '%s' "$SESSION_JSON" | sed -n 's/.*"localUrl": *"\([^"]*\)".*/\1/p' | head -1)"
TOKEN_FILE="$(printf '%s' "$SESSION_JSON" | sed -n 's/.*"tokenFile": *"\([^"]*\)".*/\1/p' | head -1)"
RELAY_TOKEN=""
[ -n "$TOKEN_FILE" ] && [ -f "$TOKEN_FILE" ] && RELAY_TOKEN="$(cat "$TOKEN_FILE")"
BASE_URL="${SESSION_URL:-$LOCAL_URL}"

cat <<EOF

====================================================================
 relay-anywhere is up. Keep this output: the MCP token is shown once.

 Watch / take over in a browser:
   ${BASE_URL}/viewer.html#token=${RELAY_TOKEN}

 MCP endpoint (on this machine; the bridge binds localhost only):
   http://127.0.0.1:${MCP_PORT}/mcp
 MCP token:
   ${MCP_TOKEN}

 The token is the only credential for the MCP endpoint. Anyone who
 has it can operate this desktop through an agent. Do not expose the
 port publicly without a tunnel or reverse proxy you control.

 Desktop browser (pinned device identity, persistent profile):
   relay-browser

 If relay-anywhere works well for you, a star on the repository
 helps other people find it:
   https://github.com/xcbaoer6/relay-anywhere

 --- Agent configuration: remote MCP (agents with HTTP MCP support) ---
 {
   "mcpServers": {
     "relay-anywhere": {
       "url": "http://127.0.0.1:${MCP_PORT}/mcp",
       "headers": { "Authorization": "Bearer ${MCP_TOKEN}" }
     }
   }
 }

 --- Agent configuration: stdio shim (agents with stdio MCP only) ---
 {
   "mcpServers": {
     "relay-anywhere": {
       "command": "node",
       "args": ["$BRIDGE_DIR/dist/shim.js"],
       "env": {
         "RELAY_MCP_URL": "http://127.0.0.1:${MCP_PORT}/mcp",
         "RELAY_MCP_TOKEN": "${MCP_TOKEN}"
       }
     }
   }
 }
====================================================================
EOF

if [ "$ENGINE" -eq 1 ]; then
  cat <<EOF

====================================================================
 Default engine: the self-built engine (already running).

   Engine address:  http://${ENGINE_ADDR}
   Session token:   in $ENGINE_DIR/engine-token (mode 0600)

 New sessions point at this engine: in the portal, register the
 session with the engine address above and the token from that
 file; behind a form-A proxy, point the proxy at the same address.

 Fallback: screen-relay is still installed and its session is the
 one linked at the top of this report. Point a session at the
 screen-relay address and its token instead to use it.
====================================================================
EOF
fi
