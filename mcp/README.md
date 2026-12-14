# AttendPro MCP server

Lets an AI agent such as **Hermes** work with AttendPro directly: who is in, punches to
fix, salaries, salary slips and advances. It goes through the AttendPro API (the
Cloudflare Worker in [`../worker`](../worker)), so salaries use exactly the same rules as
the app, and every change it makes is marked with the bot's name. It signs in with a
**bot login** (email and password), the same way as the LathePro and orders bots.

## Tools

| Tool | What it does |
|---|---|
| `today` | Who is in, out, not in yet, on leave or weekly off today (or on a date), with punch times and hours |
| `list_staff` | Staff names, usernames, joining dates |
| `attendance` | A month's punches for everyone or one person, with the problems found; `problems_only` gives the list to fix before paying salaries |
| `day_record` | One person's sessions on one day (Session 1, 2, …) |
| `fix_punch` | Change a session's in / out time, add a missing punch-out, or add a session. Times like "9:30 pm". Refused if it would make overlapping sessions |
| `remove_session` | Remove one session (e.g. a double tap); a day's only session is kept |
| `autofix_double_taps` | The app's ⚡ Auto-fix for a month: preview first, then `apply` |
| `payroll` | Salary for everyone (table) or one person (full breakdown); incentive / advance-recovery what-ifs |
| `salary_slip` | The app's printable slip (HTML), saved on the Hermes machine; returns a `MEDIA:/path` line, which Hermes turns into an attachment |
| `give_advance` | Record an advance; added to the advance balance like one given in the app |
| `requests` | Leave and advance requests from staff (pending by default) |

The bot **can't** add or delete staff, approve requests, record salary payments or change
salary settings; the owner does those in the app. Staff can be named loosely ("mukesh",
"Kashish"); the server asks for the full name when two people match.

## A separate AttendPro bot (recommended)

One command makes a Hermes bot just for AttendPro, separate from your other bots (its own
memory and chats), with payroll instructions. Telegram and the two monthly reports are optional:

```bash
curl -fsSL https://raw.githubusercontent.com/rahulshrm195/attendpro-appcentrik/main/mcp/create-bot.sh | bash
```

Have ready: a bot login (email and password) from AttendPro → Settings → AI Assistant
Access → Create Bot Login. Only for Telegram: a new bot token from @BotFather and your
Telegram user ID from @userinfobot (press Enter at the token to skip Telegram). The script:

1. Creates the Hermes bot `attendpro` (`hermes profile create`; it uses the same AI model and
   keys as your main Hermes) and sets its time zone to India.
2. Gives it [`SOUL.md`](SOUL.md): get every number from the tools, ask before any change,
   never invent punch times, the month-end routine.
3. Connects the AttendPro tools (runs `setup.sh` for this bot: email, then password).
4. Optional: connects its Telegram bot, for your user ID only (checked with Telegram first).
5. Only with Telegram: adds two jobs that report to you on Telegram and change nothing:
   - **28th, 7:00 PM**: punches to fix before month end (and what auto-fix would clean up).
   - **1st, 10:00 AM**: last month's payroll table and total, open problems, pending requests.
6. Starts it: in the Hermes app's shared gateway if that runs your bots, otherwise as a
   background service (`attendpro gateway install`).

Safe to run again: it keeps what is set up and fills in what is missing. `BOT_NAME=payroll`
in front of `bash` picks another name. Afterwards: `attendpro chat` on the Mac,
`attendpro cron list` for the jobs, `attendpro model` to change its AI model.

## Setup in an existing Hermes bot


**1. Create the bot login.** In AttendPro → **Settings → AI Assistant Access**: name
`attendpro`, press **Create Bot Login** and copy the email and password shown (the password
isn't shown again). The login works for that one shop only. **Deactivate** cuts it off at once.

**2. On the Mac (or Linux server) that runs Hermes**, open **Terminal** and run:

```bash
curl -fsSL https://raw.githubusercontent.com/rahulshrm195/attendpro-appcentrik/main/mcp/setup.sh | bash
```

It checks Node.js (20+), downloads this server to `~/attendpro-mcp`, asks for the bot email
and password (hidden), checks the login works, then saves it in `~/.hermes/.env` and adds
`attendpro` to `~/.hermes/config.yaml` (keeping a backup). If the login check fails it
changes nothing.
For a separate Hermes profile put `HERMES_HOME="…"` in front of `bash`.

**3. Restart Hermes** (or type `/reload mcp` in a Hermes chat), then ask e.g.
*"Who is in today?"*, *"Which punches need fixing this month?"* or
*"Send me Kashish's salary slip for November"*.

Salary slips are saved in `~/attendpro-slips` (`ATTENDPRO_SLIP_DIR` changes it).

<details><summary>Manual setup (what the script does)</summary>

```bash
git clone --depth 1 https://github.com/rahulshrm195/attendpro-appcentrik.git ~/attendpro-mcp
cd ~/attendpro-mcp/mcp && npm install --omit=dev
```

`~/.hermes/.env`:

```
ATTENDPRO_EMAIL=attendpro-xxxxxx@bots.attendpro.appcentrik.in
ATTENDPRO_PASSWORD=paste-the-generated-password
```

`~/.hermes/config.yaml` (use the output of `which node` and your real home path):

```yaml
mcp_servers:
  attendpro:
    command: "/opt/homebrew/bin/node"
    args: ["/Users/YOU/attendpro-mcp/mcp/server.js"]
    env:
      ATTENDPRO_EMAIL: "${ATTENDPRO_EMAIL}"
      ATTENDPRO_PASSWORD: "${ATTENDPRO_PASSWORD}"
```

Check the login: `ATTENDPRO_EMAIL=… ATTENDPRO_PASSWORD=… node ~/attendpro-mcp/mcp/server.js --check`
</details>

## Updating

Run the same `curl … | bash` command again (enter the email and password again), then
`/reload mcp` in Hermes.

## How it works

- Bot login: email `<name>-<6 random>@bots.attendpro.appcentrik.in` and a 20-letter
  password, made in the app. The password itself is never stored: the app saves
  `bot_logins/{sha256(email)}` `{biz}` and `businesses/{biz}/bots/{sha256(email + "\n" + password)}`
  `{name, email, active, createdAt}`. The server sends it as HTTP Basic auth.
- The Worker accepts it like the master API key, but only for `/biz/{that business}/…`,
  and refuses adding staff and `/notify/run`. Older bot keys (`ATTENDPRO_KEY=apb.…`)
  still work. Edits it makes carry
  `lastApiEdit.by: "bot:<name>"`; sessions and advances carry `source: "bot"`, `bot: <name>`.
- `ATTENDPRO_API` points the server at another Worker address (default
  `https://attendpro-api.rahulshrm195.workers.dev`).

## Testing

- `npm test`: time parsing, staff-name matching, key handling.
- `npm run test:e2e`: the real server over stdio (as Hermes runs it) → the real Worker →
  the Firestore emulator (needs Java). Covers every tool, a switched-off key and `--check`.
