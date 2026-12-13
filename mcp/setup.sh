#!/bin/bash
# AttendPro MCP — one-time setup for Hermes on a Mac (also works on Linux).
# Run in Terminal:
#   curl -fsSL https://raw.githubusercontent.com/rahulshrm195/attendpro-appcentrik/main/mcp/setup.sh | bash
# For a separate Hermes bot (profile), put its folder in front:  HERMES_HOME="…" bash ~/attendpro-mcp/mcp/setup.sh
# Safe to run again (e.g. to update, or to change the bot key).
set -e

REPO_URL="https://github.com/rahulshrm195/attendpro-appcentrik.git"
APP_DIR="$HOME/attendpro-mcp"
HERMES_DIR="${HERMES_HOME:-$HOME/.hermes}"
ENV_FILE="$HERMES_DIR/.env"
CONFIG_FILE="$HERMES_DIR/config.yaml"

say()  { printf '\n\033[1m%s\033[0m\n' "$1"; }
fail() { printf '\n\033[31m✗ %s\033[0m\n' "$1"; exit 1; }
ok()   { printf '\033[32m✓\033[0m %s\n' "$1"; }

# ── 1. Node.js 20+ ──
say "1/5  Checking Node.js"
NODE_BIN="$(command -v node || true)"
[ -n "$NODE_BIN" ] || fail "Node.js is not installed. Install the LTS version from https://nodejs.org (the .pkg installer), then run this again."
NODE_MAJOR="$("$NODE_BIN" -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 20 ] || fail "Node.js $("$NODE_BIN" --version) is too old; install the LTS version from https://nodejs.org, then run this again."
ok "Node.js $("$NODE_BIN" --version) at $NODE_BIN"
command -v git >/dev/null || fail "git is not installed. On a Mac run:  xcode-select --install   then run this again."

# ── 2. Download / update the server ──
say "2/5  Downloading the AttendPro MCP server to $APP_DIR"
if [ -d "$APP_DIR/.git" ]; then
  git -C "$APP_DIR" pull --ff-only --quiet
  ok "Updated"
else
  [ ! -e "$APP_DIR" ] || fail "$APP_DIR already exists and isn't this download. Move it away and run this again."
  git clone --quiet --depth 1 "$REPO_URL" "$APP_DIR"
  ok "Downloaded"
fi
(cd "$APP_DIR/mcp" && npm install --omit=dev --no-audit --no-fund --loglevel=error >/dev/null)
ok "Installed packages"
SERVER="$APP_DIR/mcp/server.js"

# ── 3. Bot key → ~/.hermes/.env ──
say "3/5  Bot key (from AttendPro → Settings → AI Assistant Access)"
[ -d "$HERMES_DIR" ] || fail "Can't find $HERMES_DIR. Is Hermes installed for this Mac user? (Set HERMES_HOME if it lives elsewhere.)"
printf 'Bot key, starts with apb. (hidden while you paste): '
stty -echo < /dev/tty; read -r BOT_KEY < /dev/tty || true; stty echo < /dev/tty; echo
BOT_KEY="$(printf '%s' "$BOT_KEY" | tr -d '[:space:]')"
[ -n "$BOT_KEY" ] || fail "No key entered."

printf '   Checking the key… '
if ! CHECK="$(ATTENDPRO_KEY="$BOT_KEY" "$NODE_BIN" "$SERVER" --check 2>/dev/null)"; then
  echo; fail "${CHECK:-Key check failed.} Nothing was changed in Hermes."
fi
echo; ok "$CHECK"

touch "$ENV_FILE"; chmod 600 "$ENV_FILE"
TMP="$(mktemp)"
grep -v -E '^ATTENDPRO_KEY=' "$ENV_FILE" > "$TMP" || true
printf 'ATTENDPRO_KEY=%s\n' "$BOT_KEY" >> "$TMP"
cat "$TMP" > "$ENV_FILE"; rm -f "$TMP"
ok "Saved the key in $ENV_FILE"

# ── 4. Register the server in ~/.hermes/config.yaml ──
say "4/5  Adding the AttendPro server to Hermes ($CONFIG_FILE)"
touch "$CONFIG_FILE"
BLOCK="  attendpro:
    command: \"$NODE_BIN\"
    args: [\"$SERVER\"]
    env:
      ATTENDPRO_KEY: \"\${ATTENDPRO_KEY}\""
if grep -q -E '^  attendpro:' "$CONFIG_FILE"; then
  ok "Already there — left as is"
else
  cp "$CONFIG_FILE" "$CONFIG_FILE.bak-attendpro"
  if grep -q -E '^mcp_servers:[[:space:]]*$' "$CONFIG_FILE"; then
    # insert right under the existing mcp_servers: line
    TMP="$(mktemp)"
    awk -v block="$BLOCK" '{print} /^mcp_servers:[[:space:]]*$/ && !done {print block; done=1}' "$CONFIG_FILE" > "$TMP"
    cat "$TMP" > "$CONFIG_FILE"; rm -f "$TMP"
  elif grep -q -E '^mcp_servers:' "$CONFIG_FILE"; then
    fail "Your config has 'mcp_servers:' written in a form I can't safely edit. Add the attendpro block by hand (see $APP_DIR/mcp/README.md). Backup: $CONFIG_FILE.bak-attendpro"
  else
    printf '\nmcp_servers:\n%s\n' "$BLOCK" >> "$CONFIG_FILE"
  fi
  ok "Added (backup of the old file: $CONFIG_FILE.bak-attendpro)"
fi

# ── 5. Done ──
say "5/5  Done!"
cat <<EOF
Next:
  • Restart Hermes (or type /reload mcp in a Hermes chat).
  • Then ask it:  "Who is in today?"  or  "Which punches need fixing this month?"
To update later:  bash ~/attendpro-mcp/mcp/setup.sh
EOF
if command -v hermes >/dev/null 2>&1; then
  printf '\nTesting with Hermes…\n'
  hermes mcp test attendpro < /dev/null || true
fi
