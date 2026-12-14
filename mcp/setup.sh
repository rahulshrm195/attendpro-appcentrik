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

# ── 3. Bot login → ~/.hermes/.env ──
say "3/5  Bot login (from AttendPro → Settings → AI Assistant Access → Create Bot Login)"
[ -d "$HERMES_DIR" ] || fail "Can't find $HERMES_DIR. Is Hermes installed for this Mac user? (Set HERMES_HOME if it lives elsewhere.)"
printf 'Bot email (ends with @bots.attendpro.appcentrik.in): '
read -r BOT_EMAIL < /dev/tty || true
BOT_EMAIL="$(printf '%s' "$BOT_EMAIL" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')"
[[ "$BOT_EMAIL" == *@* ]] || fail "That doesn't look like the bot email. Nothing was changed in Hermes."
printf 'Bot password (hidden while you paste): '
stty -echo < /dev/tty; read -r BOT_PASSWORD < /dev/tty || true; stty echo < /dev/tty; echo
BOT_PASSWORD="$(printf '%s' "$BOT_PASSWORD" | tr -d '[:space:]')"
[ -n "$BOT_PASSWORD" ] || fail "No password entered. Nothing was changed in Hermes."

printf '   Checking the login… '
if ! CHECK="$(env -u ATTENDPRO_KEY ATTENDPRO_EMAIL="$BOT_EMAIL" ATTENDPRO_PASSWORD="$BOT_PASSWORD" "$NODE_BIN" "$SERVER" --check 2>/dev/null)"; then
  echo; fail "${CHECK:-Login check failed.} Nothing was changed in Hermes."
fi
echo; ok "$CHECK"

touch "$ENV_FILE"; chmod 600 "$ENV_FILE"
TMP="$(mktemp)"
grep -v -E '^(ATTENDPRO_KEY|ATTENDPRO_EMAIL|ATTENDPRO_PASSWORD)=' "$ENV_FILE" > "$TMP" || true
printf 'ATTENDPRO_EMAIL=%s\nATTENDPRO_PASSWORD=%s\n' "$BOT_EMAIL" "$BOT_PASSWORD" >> "$TMP"
cat "$TMP" > "$ENV_FILE"; rm -f "$TMP"
ok "Saved the login in $ENV_FILE"

# ── 4. Register the server in ~/.hermes/config.yaml ──
say "4/5  Adding the AttendPro server to Hermes ($CONFIG_FILE)"
touch "$CONFIG_FILE"
BLOCK="  attendpro:
    command: \"$NODE_BIN\"
    args: [\"$SERVER\"]
    env:
      ATTENDPRO_EMAIL: \"\${ATTENDPRO_EMAIL}\"
      ATTENDPRO_PASSWORD: \"\${ATTENDPRO_PASSWORD}\""
cp "$CONFIG_FILE" "$CONFIG_FILE.bak-attendpro"
if grep -q -E '^  attendpro:' "$CONFIG_FILE"; then
  # replace the old block (e.g. one set up with a bot key) with the login one
  TMP="$(mktemp)"
  BLOCK="$BLOCK" awk '
    skip && /^(  [^ ]|[^ ])/ { skip=0 }
    /^  attendpro:[[:space:]]*$/ { print ENVIRON["BLOCK"]; skip=1; next }
    !skip { print }' "$CONFIG_FILE" > "$TMP"
  cat "$TMP" > "$CONFIG_FILE"; rm -f "$TMP"
  ok "Updated (backup of the old file: $CONFIG_FILE.bak-attendpro)"
elif grep -q -E '^mcp_servers:[[:space:]]*$' "$CONFIG_FILE"; then
  # insert right under the existing mcp_servers: line
  TMP="$(mktemp)"
  BLOCK="$BLOCK" awk '{print} /^mcp_servers:[[:space:]]*$/ && !done {print ENVIRON["BLOCK"]; done=1}' "$CONFIG_FILE" > "$TMP"
  cat "$TMP" > "$CONFIG_FILE"; rm -f "$TMP"
  ok "Added (backup of the old file: $CONFIG_FILE.bak-attendpro)"
elif grep -q -E '^mcp_servers:' "$CONFIG_FILE"; then
  fail "Your config has 'mcp_servers:' written in a form I can't safely edit. Add the attendpro block by hand (see $APP_DIR/mcp/README.md). Backup: $CONFIG_FILE.bak-attendpro"
else
  printf '\nmcp_servers:\n%s\n' "$BLOCK" >> "$CONFIG_FILE"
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
