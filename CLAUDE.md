# AttendPro — notes for Claude

## Workflow
- The owner wants changes live without manual steps: after committing and
  pushing to the working branch, open the pull request and merge it into
  `main` yourself. Do not ask the owner to click Merge.
- `main` is published to attendpro.appcentrik.in by GitHub Pages.
- Bump the version for every app release: `APP_VERSION`, the two version
  badges and the "What's New" entry in `index.html`, and `CACHE_NAME` in `sw.js`.

## Layout
- `index.html` — the whole app (owner panel, staff app, kiosk, super admin).
  - Owner panel has two layouts: the classic panel (phones, and "Use classic
    view") and the computer layout `#desk` (1100px+, code under "COMPUTER
    LAYOUT"). Both use the same functions: salary = `computePayroll()`,
    payment = `recordPayment()`, edits/approvals = the classic functions.
    Never add payroll math to the desk.
    Desk Settings (v1.40.0): the classic `#owner-settings` page hosted in a two-pane view: section menu
    on the left (`dkSettings`, `dkSetPick`, last section in `ap_set_sel`), only the chosen
    `details.set-group` (open + `.dk-sel`) on the right with its cards in a grid. New settings: add a
    `.card` inside a group's `.sg-body` (or a new `details.set-group`) — both layouts pick it up.
    Phone app (v1.43.0, screens ≤640px only; tablets and computers unchanged), like the orders app:
    bottom tabs (owner `#ph-otabs`: Today · Inbox · Payroll · Staff · More; staff `#ph-stabs`: Home ·
    Requests · History; `phGo`, `phStaffGo`, `phOwnerTab` keeps them in step with `showOwnerTab`), a large
    title in the top bar (`.ph-ttl`, shrinks on scroll: `body.ph-scrolled`), the shop name above it (tap to
    switch linked shops), the More page `#owner-more` (Reports, Fix punches, Settings, switch business,
    Appearance, log out), Appearance + Log out also in the profile sheet; the top-row `#owner-tabs` /
    `#staff-tabs`, theme and Logout buttons are hidden (`.ph-hide`). Team ticks hide tabs and rows via
    `data-perm`. Native touches: system font, 16px inputs, 44px targets, press scale, `haptic()` (Android),
    drag a `.sheet` down to close, Android Back closes the open sheet (one history entry, `phGuard`),
    `theme-color` follows the theme (`phThemeSync`). All phone CSS is in the "Phone app" block at the end
    of the main `<style>`. iPhone: keep `black-translucent` WITHOUT `viewport-fit=cover` (the orders app
    learned that cover leaves an unpaintable strip under the tab bar). `.screen.active` must not animate a
    transform on phones (it would pin the fixed tab bar to the page instead of the screen).
- `shared/payroll.js` — THE salary calculation (`calcPayroll`, `cfgForMonth`,
  `salaryCfgFor`, …), pure maths with no database. The app imports it
  (`computePayroll()` in index.html only loads the data) and so does the Worker
  (`staffPayroll()` in worker/src/index.js), so the app, slips and the Hermes bot
  always agree. Change pay rules here only; tests in `worker/test/payroll.test.mjs`.
  `sw.js` precaches it (the app can't start offline without it).
  - Classic render functions call `deskPing()` so the desk refreshes.
- `sw.js` — service worker (network-first cache).
- `firestore.rules` — the database rules (security step 4); not deployed by any push: the owner
  publishes them in the Firebase console. Tests: `worker/test/rules.test.mjs`.
- `worker/` — Cloudflare Worker API, live at
  https://attendpro-api.rahulshrm195.workers.dev (deployed 2026-10-10;
  every push to `main` redeploys it via Cloudflare's GitHub integration). Its cron (every 5 min) sends the
  owner's push notifications: `worker/src/notify.js` (requests, morning
  "who's in", day-end summary, optional every punch in/out — the app pings
  `/ping/punch` after saving a punch (`pingPunch` in index.html) so it is
  sent within seconds), `worker/src/webpush.js` (VAPID + encryption).
  App side: Settings → Notifications (`renderOwnerPush`, `enableOwnerPush`).
  Tests: `cd worker && npm test` (Firestore emulator).
  Bot logins (email `<name>-<6>@bots.attendpro.appcentrik.in` + password, like the
  LathePro and orders bots; sent as HTTP Basic) are stored only inside the shop, at
  `businesses/{biz}/bots/{sha256(email+"\n"+password)}` `{name, email, kind:'login', active}`:
  the live Firestore rules refuse writes outside `businesses/…` (they are NOT fully open,
  and the emulator tests don't apply them). The Worker finds the shop by looking in each
  one on first sign-in, then remembers it. Older bot keys (`apb.<bizId>.<secret>`, SHA-256 at
  `businesses/{biz}/bots/{hash}`) still work. Both reach only their own business, can't add
  staff or run notifications; edits carry `lastApiEdit.by: "bot:<name>"`. Made in
  Settings → AI Assistant Access (`renderBots`, `createBotLogin`, `toggleBotKey`, `deleteBotKey`).
- Linked businesses (v1.36.0): one owner, several shops (Amar Furniture + SR Shoes). Linked once in
  Settings → Security with the other shop's owner login (`/auth/link`); the links live only at
  `businesses/{biz}/private/links {bizIds}` (every shop in a group lists the others). Owner logins and
  `/auth/switch` answer `linked`; the app keeps it in `ap_linked` and shows "⇄ Switch business" (classic
  top bar `owner-switch-btn`, desk `dk-switch`). Switching = `/auth/switch` with the current owner session →
  new sign-in for the other shop → page reload (`switchBiz`), so no state from the old shop is kept.
  Owner password: a signed-in owner sets a new one without the old (`/auth/set-password {password}`);
  super admin can reset any shop's owner password (`/auth/sa-owner-password`, "🔑 Reset password").
- One sign-in (v1.37.0): the start screen (`screen-landing`) is the only login form, Login ID +
  password → `/auth/login`, which works out who it is: owner (owner username), team login, staff
  (username + 4-digit PIN) or kiosk (company code + kiosk PIN). Same login in two places → 409
  `choose` with `choices` and the form shows "which one?" buttons (`signIn(bizId, as)`).
  `openSignedIn()` opens the right screen. The old /auth/owner|staff|kiosk stay for older app versions.
  Super admin (v1.39.0): Login ID `superadmin` (reserved: no owner or team login may use it) + the super
  admin password on the same form → `openSuperAdmin()`; `?superadmin` still works. A reload in the same
  browser session goes back to the dashboard (`sa_auth` in sessionStorage); Logout → sign-in screen.
  Super admin password (v1.41.0): changed in the dashboard ("🔑 Change super admin password",
  `/auth/sa-set-password`, min 8, no old one). Forgotten: put the new one in the Firebase console at
  `meta/superadmin_config {password}`; the cron's `migrateSecrets` hashes it within 5 minutes, deletes the
  plain text and clears the wrong-try locks. A failed `superadmin` sign-in shows these steps.
- Team logins (v1.37.0): HR, accountant, manager… made by the owner in Settings → Team Logins
  (`renderTeam`, `teamEdit`, `/auth/team-save`, `/auth/team-delete`). Stored at
  `businesses/{biz}/team/{tid} {name, username, role, perms, active}`, password hash at
  `team_secrets/{tid}`; signed in as `{role:'team', biz, tid}`. perms: punches, leave, staff, payroll,
  advances, bank, salary (presets HR / Accountant / Manager fill the ticks); viewing attendance is
  always allowed; everything else is owner-only. They get the owner panel with `TEAM` set: parts
  marked `data-perm="<key>"` are hidden by CSS (keys also owner, money, pay, inbox — see `can()`),
  actions are refused by `guardTeamActions()` (add new owner/permissioned window functions there),
  desk pages by `dkAllowed()`. Ticks are read again at start-up (`checkTeamLogin`); the API reads
  them on every call (`sessionWith`).
- `mcp/` — AttendPro MCP server for Hermes (v1.33.0), like the orders and LathePro ones:
  Node 20+, `@modelcontextprotocol/sdk`, `zod`; `server.js` (tools: today, list_staff,
  attendance, day_record, fix_punch, remove_session, autofix_double_taps, payroll,
  salary_slip, give_advance, requests), `lib/api.js` (calls the Worker with the bot login, `ATTENDPRO_EMAIL` / `ATTENDPRO_PASSWORD`),
  `lib/util.js` (staff by name, "9:30 pm" times), `setup.sh` (installs into Hermes on the
  Mac), `create-bot.sh` (makes a separate Hermes bot `attendpro`: profile, `SOUL.md`,
  bot login, optional Telegram + monthly jobs on the 28th and 1st, gateway), `README.md`. Tests: `npm test`, `npm run test:e2e` (server → Worker → emulator).
  It has no pay maths of its own: payroll comes from the Worker, which uses
  `shared/payroll.js` like the app, the payment for a paid month and the saved payroll
  sheet (`payroll_drafts`: incentive, advance recovery) for an unpaid one.

## Pending requests (do in the next update, then remove from here)
- Security fix (high priority, in progress): live Firestore rules (checked 2026-12-14)
  allow anyone to read AND write everything under `businesses/` and read `meta/`
  (super admin password). Owner passwords, kiosk/staff PINs are plain text; staff bank
  details and emails are exposed. Plan, in order (no shop may get locked out):
  1. ✅ Logins via the API (`worker/src/auth.js`, `/auth/*`): Firebase custom tokens +
     API sessions, wrong-try limit. Old logins still work.
  2. ✅ v1.34.0: the app signs in through `/auth/*` + `signInWithCustomToken`
     (`apiLogin`, `authPost`, `signedInAs`, `appSignOut` in index.html); kiosk staff-PIN
     and exit via `/auth/verify-pin`, `/auth/kiosk-exit`; staff connect via
     `/auth/company`; signed-out devices show the login screen without database reads.
     Old-style sessions sign in once more (owner agreed). Each signed-in device writes
     `businesses/{biz}/devices/{id}`; super admin shows them per shop.
  3. ✅ v1.35.0: passwords/PINs only as PBKDF2 hashes in `businesses/{biz}/private/secrets`
     {ownerPass, kioskPin}, `staff_secrets/{sid}` {pin}, `meta_private/superadmin`; the cron's
     `migrateSecrets` hashed all 42 old ones and removed the plain text (checked 2026-12-14: 0 left).
     The app changes them via `/auth/set-password`, `/auth/set-kiosk-pin`, `/auth/set-staff-pin`;
     new shops via `/auth/register`; `scrubSavedSecrets()` clears old phone caches.
     Until step 4 the hashes are still readable (4-digit PINs crackable) — step 4 closes that.
  4. Rules written and tested (v1.42.0, 2026-12-22): `firestore.rules` at the repo root — owner: own shop
     except private/, staff_secrets, team_secrets (team read-only, API writes it); team: reads the shop
     except staff_bank/bots/push_subs/other team docs, writes per tick (`can()` reads the team doc);
     staff: own staff doc, own attendance (`{sid}_{date}`) and requests, settings/days, own salary_config,
     writes only while switched on; kiosk: staff list, punches for its staff, pending leave requests;
     super admin: shop list, archive flag, staff/attendance/advance_ledger/devices lists; signed out:
     nothing; top level: only push_config readable. Tests: `worker/test/rules.test.mjs` (loads the rules
     into its own emulator project `demo-rules`). The app was changed for them: staff phones load only
     their own staff record (`fetchStaffList`). PUBLISHED BY THE OWNER in the Firebase console
     (Firestore → Rules → paste → Publish) — check the console before assuming they are live; rollback =
     the Oct 10 2026 version in the rules history. Changing what the app reads or writes? Update
     `firestore.rules` and its test in the same change, and tell the owner to publish the new rules.
- Easier AM/PM reading in time lists (e.g. "9:13 pm" vs "9:13 am").
- Optional: advances report per staff per month.
- SR Shoes sent a second email about an issue — owner will forward it.
