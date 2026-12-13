# AttendPro MCP server

Lets an AI agent such as **Hermes** work with AttendPro directly: who is in, punches to
fix, salaries, salary slips and advances. It goes through the AttendPro API (the
Cloudflare Worker in [`../worker`](../worker)), so salaries use exactly the same rules as
the app, and every change it makes is marked with the bot's name.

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

## A separate AttendPro bot on Telegram (recommended)

One command makes a Hermes bot just for AttendPro, separate from your other bots (its own
memory, chats and Telegram bot), with payroll instructions and two monthly reports:

```bash
curl -fsSL https://raw.githubusercontent.com/rahulshrm195/attendpro-appcentrik/main/mcp/create-bot.sh | bash
```

Have ready: a bot key from AttendPro → Settings → AI Assistant Access, a new Telegram bot
token from @BotFather, and your Telegram user ID from @userinfobot. The script:

1. Creates the Hermes bot `attendpro` (`hermes profile create`; it uses the same AI model and
   keys as your main Hermes) and sets its time zone to India.
2. Gives it [`SOUL.md`](SOUL.md): get every number from the tools, ask before any change,
   never invent punch times, the month-end routine.
3. Connects the AttendPro tools (runs `setup.sh` for this bot).
4. Connects its Telegram bot, for your user ID only (checked with Telegram first).
5. Adds two jobs that report to you on Telegram and change nothing:
   - **28th, 7:00 PM**: punches to fix before month end (and what auto-fix would clean up).
   - **1st, 10:00 AM**: last month's payroll table and total, open problems, pending requests.
6. Starts it as a background service (`attendpro gateway install`).

Safe to run again: it keeps what is set up and fills in what is missing. `BOT_NAME=payroll`
in front of `bash` picks another name. Afterwards: `attendpro chat` on the Mac,
`attendpro cron list` for the jobs, `attendpro model` to change its AI model.

## Setup in an existing Hermes bot


**1. Make a bot key.** In AttendPro → **Settings → AI Assistant Access**: name `hermes`,
press **Create bot key** and copy the key (it starts with `apb.` and isn't shown again).
A key works for that one shop only. **Switch off** stops it at once.

**2. On the Mac (or Linux server) that runs Hermes**, open **Terminal** and run:

```bash
curl -fsSL https://raw.githubusercontent.com/rahulshrm195/attendpro-appcentrik/main/mcp/setup.sh | bash
```

It checks Node.js (20+), downloads this server to `~/attendpro-mcp`, asks for the bot key
(hidden), checks it works, then saves it in `~/.hermes/.env` and adds `attendpro` to
`~/.hermes/config.yaml` (keeping a backup). If the key check fails it changes nothing.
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
ATTENDPRO_KEY=apb.…paste-the-bot-key…
```

`~/.hermes/config.yaml` (use the output of `which node` and your real home path):

```yaml
mcp_servers:
  attendpro:
    command: "/opt/homebrew/bin/node"
    args: ["/Users/YOU/attendpro-mcp/mcp/server.js"]
    env:
      ATTENDPRO_KEY: "${ATTENDPRO_KEY}"
```

Check the key: `ATTENDPRO_KEY=… node ~/attendpro-mcp/mcp/server.js --check`
</details>

## Updating

Run the same `curl … | bash` command again (paste the key again), then `/reload mcp` in Hermes.

## How it works

- Bot key: `apb.<business id>.<40 random letters/digits>`, made in the app. Only its
  SHA-256 is stored, at `businesses/{biz}/bots/{hash}` `{name, active, hint, createdAt}`.
- The Worker accepts it like the master API key, but only for `/biz/{that business}/…`,
  and refuses adding staff and `/notify/run`. Edits it makes carry
  `lastApiEdit.by: "bot:<name>"`; sessions and advances carry `source: "bot"`, `bot: <name>`.
- `ATTENDPRO_API` points the server at another Worker address (default
  `https://attendpro-api.rahulshrm195.workers.dev`).

## Testing

- `npm test`: time parsing, staff-name matching, key handling.
- `npm run test:e2e`: the real server over stdio (as Hermes runs it) → the real Worker →
  the Firestore emulator (needs Java). Covers every tool, a switched-off key and `--check`.
