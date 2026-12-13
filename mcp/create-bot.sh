#!/bin/bash
# Make a Hermes bot just for AttendPro (attendance + monthly payroll), in the Hermes app
# and, if you want, on Telegram.
# Run in Terminal on the Mac that runs Hermes:
#   curl -fsSL https://raw.githubusercontent.com/rahulshrm195/attendpro-appcentrik/main/mcp/create-bot.sh | bash
# Another name than "attendpro":  BOT_NAME=payroll bash create-bot.sh
# Safe to run again: it keeps what is already set up and fills in what is missing.
set -e

NAME="${BOT_NAME:-attendpro}"
RAW="${ATTENDPRO_RAW:-https://raw.githubusercontent.com/rahulshrm195/attendpro-appcentrik/main/mcp}"
TG_API="${ATTENDPRO_TG_API:-https://api.telegram.org}"
JOB_PRECHECK="AttendPro: punches to fix before month end"
JOB_PAYROLL="AttendPro: monthly payroll"

say()  { printf '\n\033[1m%s\033[0m\n' "$1"; }
fail() { printf '\n\033[31m✗ %s\033[0m\n' "$1"; exit 1; }
ok()   { printf '\033[32m✓\033[0m %s\n' "$1"; }
warn() { printf '\033[33m!\033[0m %s\n' "$1"; }
ask()  { printf '%s' "$1"; read -r REPLY < /dev/tty || true; }

[[ "$NAME" =~ ^[a-z0-9][a-z0-9_-]{0,30}$ ]] || fail "Bot name \"$NAME\": use small letters, numbers, - or _."
command -v hermes >/dev/null || fail "Hermes isn't installed (or not on PATH). Install it first, then run this again."
command -v curl >/dev/null || fail "curl is missing."
BOT_HOME="$(hermes profile show "$NAME" 2>/dev/null | sed -n 's/^ *Path: *//p' | head -1)"
[ -n "$BOT_HOME" ] || BOT_HOME="$HOME/.hermes/profiles/$NAME"
H() { hermes -p "$NAME" "$@"; }

# ── 1. The bot (a separate Hermes agent: its own memory, chats, Telegram bot and jobs) ──
say "1/6  Hermes bot \"$NAME\""
if [ -f "$BOT_HOME/config.yaml" ] || [ -f "$BOT_HOME/SOUL.md" ] || [ -f "$BOT_HOME/.env" ]; then
  ok "Already exists at $BOT_HOME — keeping it"
else
  hermes profile create "$NAME" --description "AttendPro: attendance, punch fixes and monthly payroll for the shop" < /dev/null >/dev/null
  BOT_HOME="$(hermes profile show "$NAME" 2>/dev/null | sed -n 's/^ *Path: *//p' | head -1)"
  [ -n "$BOT_HOME" ] || BOT_HOME="$HOME/.hermes/profiles/$NAME"
  [ -d "$BOT_HOME" ] || fail "Hermes didn't create the bot. Try:  hermes profile create $NAME"
  ok "Created (it uses the same AI model and keys as your main Hermes)"
fi
H config set timezone Asia/Kolkata >/dev/null && ok "Time zone: India (Asia/Kolkata)"

# ── 2. Instructions (SOUL.md) ──
say "2/6  Payroll instructions"
SOUL="$BOT_HOME/SOUL.md"
TMP="$(mktemp)"
curl -fsSL "$RAW/SOUL.md" -o "$TMP" || fail "Couldn't download the instructions. Check the internet connection."
if [ -f "$SOUL" ] && cmp -s "$TMP" "$SOUL"; then
  ok "Already up to date"
else
  [ -s "$SOUL" ] && cp "$SOUL" "$SOUL.bak" && warn "Old instructions kept in $SOUL.bak"
  cat "$TMP" > "$SOUL"
  ok "Saved $SOUL"
fi
rm -f "$TMP"

# ── 3. AttendPro tools (bot login: email + password) ──
say "3/6  AttendPro tools"
if grep -q -E '^  attendpro:' "$BOT_HOME/config.yaml" 2>/dev/null && grep -q -E '^ATTENDPRO_EMAIL=' "$BOT_HOME/.env" 2>/dev/null; then
  ok "Already connected (run  HERMES_HOME=\"$BOT_HOME\" bash ~/attendpro-mcp/mcp/setup.sh  to change the login)"
else
  echo "In AttendPro → Settings → AI Assistant Access, name it $NAME and press Create Bot Login. Keep the email and password ready."
  TMP="$(mktemp)"
  curl -fsSL "$RAW/setup.sh" -o "$TMP" || fail "Couldn't download setup.sh."
  HERMES_HOME="$BOT_HOME" bash "$TMP"
  rm -f "$TMP"
fi

# ── 4. Telegram ──
say "4/6  Telegram"
if grep -q -E '^TELEGRAM_BOT_TOKEN=.+' "$BOT_HOME/.env" 2>/dev/null; then
  ok "Already set up — keeping it"
else
  cat <<EOF
Optional. To use this bot only in the Hermes app on this Mac, just press Enter.
For Telegram it needs its own Telegram bot (not the one your other Hermes bots use):
  1. In Telegram, open @BotFather → /newbot → name it e.g. "AttendPro Payroll".
     Copy the token it gives you (looks like 123456789:ABC…).
  2. Open @userinfobot and copy your user ID (a number).
EOF
  printf 'Bot token (hidden while you paste; Enter to skip Telegram): '
  stty -echo < /dev/tty; read -r TG_TOKEN < /dev/tty || true; stty echo < /dev/tty; echo
  TG_TOKEN="$(printf '%s' "$TG_TOKEN" | tr -d '[:space:]')"
fi
if [ -z "$TG_TOKEN" ] && ! grep -q -E '^TELEGRAM_BOT_TOKEN=.+' "$BOT_HOME/.env" 2>/dev/null; then
  TG_SKIP=1
  ok "No Telegram — use it in the Hermes app (it shows up as $NAME)"
elif [ -n "$TG_TOKEN" ]; then
  [[ "$TG_TOKEN" =~ ^[0-9]+:[A-Za-z0-9_-]+$ ]] || fail "That doesn't look like a bot token. Nothing was changed for Telegram."
  ME="$(curl -fsS "$TG_API/bot$TG_TOKEN/getMe" 2>/dev/null || true)"
  TG_USER="$(printf '%s' "$ME" | sed -n 's/.*"username":"\([^"]*\)".*/\1/p')"
  [ -n "$TG_USER" ] || fail "Telegram didn't accept that token. Copy it again from @BotFather. Nothing was changed for Telegram."
  ok "Telegram bot @$TG_USER"
  ask 'Your Telegram user ID (from @userinfobot): '
  TG_ID="$(printf '%s' "$REPLY" | tr -d '[:space:]')"
  [[ "$TG_ID" =~ ^[0-9]+(,[0-9]+)*$ ]] || fail "The user ID is a number like 123456789. Nothing was changed for Telegram."
  ENV="$BOT_HOME/.env"
  touch "$ENV"; chmod 600 "$ENV"
  TMP="$(mktemp)"
  grep -v -E '^(TELEGRAM_BOT_TOKEN|TELEGRAM_ALLOWED_USERS|TELEGRAM_HOME_CHANNEL)=' "$ENV" > "$TMP" || true
  printf 'TELEGRAM_BOT_TOKEN=%s\nTELEGRAM_ALLOWED_USERS=%s\nTELEGRAM_HOME_CHANNEL=%s\n' "$TG_TOKEN" "$TG_ID" "${TG_ID%%,*}" >> "$TMP"
  cat "$TMP" > "$ENV"; rm -f "$TMP"
  ok "Only you (user $TG_ID) can talk to it; monthly reports come to your chat with it"
fi

# ── 5. Monthly jobs (they report on Telegram) ──
say "5/6  Monthly jobs"
JOBS="$(H cron list 2>/dev/null || true)"
if [ -n "$TG_SKIP" ]; then
  ok "Skipped (they report on Telegram). Ask in the Hermes app instead, e.g. \"punches to fix this month\"."
else
if printf '%s' "$JOBS" | grep -qF "$JOB_PRECHECK"; then ok "Already there: $JOB_PRECHECK"; else
  H cron create "0 19 28 * *" --name "$JOB_PRECHECK" --deliver telegram \
"Use the attendpro tools. For this month: call attendance with problems_only=true, and autofix_double_taps with apply=false (a preview). Send the owner a short message: (1) what auto-fix would clean up, (2) each remaining day that needs the owner: staff, date and the problem in plain words. Do not change anything. End with how to act, e.g. reply \"apply auto-fix for <month>\" or \"Kashish 3 Nov punch-out 7:30 pm\". If there are no problems, just say this month's attendance is clean." >/dev/null
  ok "28th of every month, 7:00 PM: punches to fix before month end"
fi
if printf '%s' "$JOBS" | grep -qF "$JOB_PAYROLL"; then ok "Already there: $JOB_PAYROLL"; else
  H cron create "0 10 1 * *" --name "$JOB_PAYROLL" --deliver telegram \
"Use the attendpro tools for LAST month (the month before today). 1) attendance with problems_only=true. 2) payroll for everyone. 3) requests (pending). Send the owner: the payroll table (staff, present, absent, gross, advance recovered, net) and the total net; staff whose salary isn't set up; any attendance problems still open, with a warning that those salaries may change once fixed; pending requests. Do not change anything. End with: reply \"send all salary slips for <month>\" for the slips." >/dev/null
  ok "1st of every month, 10:00 AM: last month's payroll"
fi
fi

# ── 6. Keep it running ──
say "6/6  Starting the bot"
if H gateway status < /dev/null 2>/dev/null | grep -q -i 'multiplexer'; then
  # The Hermes app runs every bot from one shared gateway; nothing to install.
  hermes gateway restart < /dev/null >/dev/null 2>&1 || true
  ok "Runs in the Hermes app with your other bots"
elif H gateway install < /dev/null >/dev/null 2>&1; then
  ok "Runs in the background and starts with your Mac (service hermes-gateway-$NAME)"
elif H gateway start < /dev/null >/dev/null 2>&1; then
  warn "Started, but not as a background service. If it stops after a restart, run:  $NAME gateway install"
else
  warn "Couldn't start it here. Run:  $NAME gateway install   (or  $NAME gateway start)"
fi

say "Done!"
if [ -n "$TG_SKIP" ]; then WHERE_TO="In the Hermes app, open the bot \"$NAME\""; else WHERE_TO="In Telegram, open your new bot"; fi
cat <<EOF
$WHERE_TO and send:  Who is in today?
Other things to try:
  • "Which punches need fixing this month?"
  • "What is everyone's salary for November?"
  • "Kashish forgot to punch out on 3 Nov, it was 7:30 pm"
  • "Send me all salary slips for November"
$( [ -n "$TG_SKIP" ] || echo "It reports by itself on the 28th (punches to fix) and on the 1st (last month's payroll).")
Chat on this Mac:  $NAME chat      Change its AI model:  $NAME model
EOF
