#!/usr/bin/env bash
# relay-anywhere one-command installer (Linux).
#
# Installs everything the controlled machine needs:
#   - Node.js >= 22 (only when missing or too old)
#   - screen-relay      (desktop session + watch/control engine)
#   - agent-desktop     (accessibility-tree semantic control)
#   - relay-anywhere MCP bridge (this repo's mcp/ package, as a service)
# then starts the session, runs self-checks, issues the first MCP token
# and prints the watch link, the MCP endpoint, the token and a
# ready-to-paste agent configuration.
#
# Usage:  ./install.sh
# Re-running is safe: every step is idempotent.
#
# Platform note: Linux is the verified target. macOS and Windows hosts
# are not yet verified for the fused MCP setup.

set -euo pipefail

# Pinned dependency versions (lock-step with mcp/package.json).
SCREEN_RELAY_VERSION="0.1.6"
AGENT_DESKTOP_VERSION="1.4.0"
# Node is pinned, not "latest 22.x": the npm bundled with some later
# 22.x releases cannot install packages at all (its minizlib breaks
# under that Node build), while 22.12.0 is verified end to end.
NODE_VERSION="v22.12.0"
MCP_PORT="${RELAY_MCP_PORT:-8090}"

REPO_URL="https://github.com/xcbaoer6/relay-anywhere.git"
INSTALL_DIR="${RELAY_INSTALL_DIR:-/opt/relay-anywhere}"
BRIDGE_DIR="$INSTALL_DIR/mcp-bridge"
STATE_DIR="$HOME/.relay-anywhere-mcp"
SERVICE_NAME="relay-mcp-bridge"

say()  { printf '\n== %s ==\n' "$*"; }
info() { printf '  %s\n' "$*"; }
die()  { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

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

# ------------------------------------------------------- Global CLI tools
say "Installing screen-relay@${SCREEN_RELAY_VERSION} and agent-desktop@${AGENT_DESKTOP_VERSION}"
npm install -g "screen-relay@${SCREEN_RELAY_VERSION}" "agent-desktop@${AGENT_DESKTOP_VERSION}"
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
mkdir -p "$STATE_DIR"
chmod 700 "$STATE_DIR" || true

# --------------------------------------------------------- Desktop session
say "Starting the desktop session"
if screen-relay status --json 2>/dev/null | grep -q '"running":true'; then
  info "session already running"
else
  screen-relay up --detach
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
