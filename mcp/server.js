#!/usr/bin/env node
// AttendPro MCP server — lets an AI agent (e.g. Hermes) see who is in, check and fix
// attendance, work out salaries, make salary slips and give advances in AttendPro
// (attendpro.appcentrik.in), through the AttendPro API with a bot key. Runs over stdio.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { config, client, AccessError } from './lib/api.js';
import { findStaff, toHHMM, hhmm12, todayIST, thisMonth, inr, fileSafe } from './lib/util.js';

const VERSION = '1.0.0';
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');
const MONTH = z.string().regex(/^\d{4}-\d{2}$/, 'YYYY-MM');

const ok = (obj, lead) => ({ content: [{ type: 'text', text: (lead ? lead + '\n' : '') + (obj === undefined ? '' : JSON.stringify(obj, null, 2)) }] });
const fail = (e) => ({ isError: true, content: [{ type: 'text', text: (e instanceof AccessError ? 'Access problem: ' : 'Error: ') + (e.message || String(e)) }] });
const wrap = (fn) => async (args) => { try { return await fn(args || {}); } catch (e) { return fail(e); } };

let _api = null;
function api() {
  if (!_api) _api = client(config());
  return _api;
}
async function staffRef(ref) {
  return findStaff(await api().staff(), ref);
}

// Sessions are numbered from 1 for people (the app shows "Session 1"); the API counts from 0.
// App records keep times as "10:15 AM"; API-made ones as "10:15". Show both as "10:15 AM".
const t12 = (x) => (/^\d{2}:\d{2}$/.test(x || '') ? hhmm12(x) : x || '');
function sessionsOut(rec) {
  return (rec.sessions || []).map((s) => ({
    session: s.index + 1, in: t12(s.inTime), out: t12(s.outTime) || 'no punch-out', worked: s.workedDisplay || '',
    ...(s.source === 'bot' ? { by_bot: true } : {}),
  }));
}
const flagsOut = (flags) => (flags || []).map((f) => ({
  problem: f.code.replace(/_/g, ' '), ...(f.session != null ? { session: f.session + 1 } : {}),
  ...(f.message ? { detail: f.message } : {}), severity: f.severity,
}));
const recordOut = (rec, flags) => ({
  staff: rec.staffName, date: rec.date, late: !!rec.late, worked: rec.workedDisplay || '',
  sessions: sessionsOut(rec), problems: flagsOut(flags),
});
const payRow = (s) => ({
  staff: s.staffName, present: s.attendance.present, absent: s.attendance.absent, late: s.attendance.late,
  gross: inr(s.pay.gross), advance_recovered: inr(s.pay.advanceRecovered), net: inr(s.pay.net),
  advance_left_after: inr(s.advances.carryForwardAfter), paid: s.payment.paid,
  ...(s.salaryConfigured ? {} : { warning: 'salary not set up in the app' }),
});

const SLIP_DIR = process.env.ATTENDPRO_SLIP_DIR || join(homedir(), 'attendpro-slips');

const server = new McpServer({ name: 'attendpro', version: VERSION }, {
  instructions:
    'AttendPro: staff attendance and salaries for one shop (India, times in IST). Staff punch in and out on their phones ' +
    'or the shop kiosk; a day can have several sessions (Session 1, 2, …). Use today for who is in now, attendance for a month ' +
    '(problems_only to see what needs fixing before salary), payroll for salaries, salary_slip for a printable slip, ' +
    'requests for pending leave / advance requests. Before fix_punch, remove_session, autofix_double_taps with apply, or ' +
    'give_advance, tell the owner exactly what will change and wait for a yes. Never guess punch times: ask the owner. ' +
    'Amounts are INR. You cannot add or delete staff, approve requests, record salary payments or change salary settings — ' +
    'the owner does those in the app.',
});

server.registerTool('today', {
  title: "Who's in today",
  description: 'Each staff member\'s status today (or on a date): in, out (left for the day), not_in, leave, weekly_off, holiday; with punch times, late and hours worked.',
  inputSchema: { date: DATE.optional().describe('YYYY-MM-DD; leave out for today') },
}, wrap(async ({ date }) => {
  const r = await api().today(date);
  const staff = r.staff.map((s) => ({
    name: s.name, status: s.status, late: s.late, first_in: s.firstIn, last_out: s.lastOut, worked: s.worked,
    sessions: s.sessions.map((x) => x.in + ' → ' + (x.out || 'still in')),
  }));
  return ok({ date: r.date, holiday: r.holiday, counts: r.counts, staff });
}));

server.registerTool('list_staff', {
  title: 'List staff',
  description: 'Staff members with their username, joining date and whether they are active.',
  inputSchema: { include_inactive: z.boolean().default(false) },
}, wrap(async ({ include_inactive }) => {
  const list = (await api().staff()).filter((s) => include_inactive || s.active !== false);
  return ok(list.map((s) => ({ name: s.name, username: s.username, active: s.active !== false, joined: s.joiningDate || '' })),
    `${list.length} staff:`);
}));

server.registerTool('attendance', {
  title: 'Attendance for a month',
  description: 'Day-by-day punches for a month, for everyone or one staff member, with the problems found (missing punch-out, double tap, overlapping sessions, very short day, late start). Use problems_only to get the list to fix before paying salaries.',
  inputSchema: {
    month: MONTH.optional().describe('YYYY-MM; leave out for this month'),
    staff: z.string().optional().describe('Staff name; leave out for everyone'),
    problems_only: z.boolean().default(false),
  },
}, wrap(async ({ month, staff, problems_only }) => {
  month = month || thisMonth();
  const s = staff ? await staffRef(staff) : null;
  const r = await api().month(month, { staffId: s && s.id, flagged: problems_only });
  const days = r.records.map((x) => recordOut(x, x.flags));
  const lead = `${month}${s ? ' · ' + s.name : ''}: ${r.summary.records} day records, ${r.summary.flagged} with problems.`;
  return ok(days, lead);
}));

server.registerTool('day_record', {
  title: "One staff member's day",
  description: 'The sessions (punch in / out) of one staff member on one date, numbered Session 1, 2, …, with any problems.',
  inputSchema: { staff: z.string(), date: DATE.optional().describe('YYYY-MM-DD; leave out for today') },
}, wrap(async ({ staff, date }) => {
  const s = await staffRef(staff);
  const r = await api().record(date || todayIST(), s.id);
  return ok(recordOut(r.record, r.flags));
}));

server.registerTool('fix_punch', {
  title: 'Fix or add punch times',
  description: 'Change the in / out time of one session, add a missing punch-out, or add a new session (also creates the day if there was no punch). Times like "9:30 am" or "21:30". The change is refused if it would make overlapping sessions. Confirm with the owner first.',
  inputSchema: {
    staff: z.string(),
    date: DATE,
    session: z.union([z.number().int().min(1), z.literal('new')]).describe('Session number (1, 2, …) as day_record shows it, or "new" to add one'),
    in_time: z.string().describe('Punch-in time, e.g. "10:05 am"'),
    out_time: z.string().optional().describe('Punch-out time; leave out if still in'),
  },
}, wrap(async ({ staff, date, session, in_time, out_time }) => {
  const s = await staffRef(staff);
  const body = { session: session === 'new' ? 'new' : session - 1, in: toHHMM(in_time), out: out_time ? toHHMM(out_time) : null };
  const r = await api().editSession(date, s.id, body);
  return ok(recordOut(r.record, r.flags), `Saved ${s.name}, ${date}:`);
}));

server.registerTool('remove_session', {
  title: 'Remove a session',
  description: 'Remove one session from a day (e.g. a double tap). A day\'s only session can\'t be removed. Confirm with the owner first.',
  inputSchema: { staff: z.string(), date: DATE, session: z.number().int().min(1).describe('Session number as day_record shows it') },
}, wrap(async ({ staff, date, session }) => {
  const s = await staffRef(staff);
  const r = await api().deleteSession(date, s.id, session - 1);
  return ok(recordOut(r.record, r.flags), `Removed session ${session} for ${s.name}, ${date}:`);
}));

server.registerTool('autofix_double_taps', {
  title: 'Auto-fix double taps',
  description: 'Remove clear double taps in a month (the same rules as the app\'s ⚡ Auto-fix). With apply false (the default) it only shows what would change. Also lists the days that still need a person.',
  inputSchema: { month: MONTH.optional(), apply: z.boolean().default(false) },
}, wrap(async ({ month, apply }) => {
  month = month || thisMonth();
  const r = await api().autofix(month, { dryRun: !apply });
  const t = (x) => t12(x) || 'no punch-out';
  return ok({
    fixed: r.fixed.map((f) => ({ staff: f.staffName, date: f.date, removed: f.removed.map((x) => t(x.inTime) + ' → ' + t(x.outTime)) })),
    still_need_a_person: r.needsReview.map((n) => ({ staff: n.staffName, date: n.date, problems: flagsOut(n.flags) })),
  }, `${month}: ${apply ? 'fixed' : 'would fix'} ${r.summary.daysFixed} day(s), ${r.summary.sessionsRemoved} session(s)` +
     `${r.summary.failed ? `, ${r.summary.failed} failed` : ''}; ${r.summary.needsReview} day(s) still need a person.` +
     (apply ? '' : ' Nothing changed yet.'));
}));

server.registerTool('payroll', {
  title: 'Salary for a month',
  description: 'Salary worked out with the app\'s own rules. For everyone: a table with gross, advance recovered and net. For one staff member: the full breakdown (days, overtime, late deduction, advances). incentive / advance_recover only preview a what-if; nothing is saved.',
  inputSchema: {
    month: MONTH.optional(),
    staff: z.string().optional().describe('Leave out for everyone'),
    incentive: z.number().int().min(0).optional().describe('One staff only: incentive ₹ to add'),
    advance_recover: z.number().int().min(0).optional().describe('One staff only: advance ₹ to recover this month'),
  },
}, wrap(async ({ month, staff, incentive, advance_recover }) => {
  month = month || thisMonth();
  if (!staff) {
    const r = await api().payrollAll(month);
    return ok(r.staff.map(payRow), `${month}: total net ${inr(r.total.net)} (gross ${inr(r.total.gross)}, advances recovered ${inr(r.total.advanceRecovered)}). Counted up to today for the current month.`);
  }
  const s = await staffRef(staff);
  const r = await api().payroll(month, s.id, { incentive, advanceRecover: advance_recover });
  return ok({
    ...payRow(r), days_counted: r.daysCounted, attendance: r.attendance,
    rates: { monthly: inr(r.rates.base), per_day: inr(r.rates.perDay), standard_hours: r.rates.standardHours, ot_per_hour: r.rates.otRatePerHour },
    pay: Object.fromEntries(Object.entries(r.pay).map(([k, v]) => [k, inr(v)])),
    advances: Object.fromEntries(Object.entries(r.advances).map(([k, v]) => [k, inr(v)])),
    payment: r.payment,
  });
}));

server.registerTool('salary_slip', {
  title: 'Salary slip',
  description: 'The printable salary slip (HTML, same as the app) for one staff member, or all slips for the month in one file. Saved on this computer; the reply has a MEDIA: line that attaches it.',
  inputSchema: { month: MONTH.optional(), staff: z.string().optional().describe('Leave out for everyone') },
}, wrap(async ({ month, staff }) => {
  month = month || thisMonth();
  const s = staff ? await staffRef(staff) : null;
  const html = await api().slip(month, s && s.id);
  mkdirSync(SLIP_DIR, { recursive: true });
  const file = join(SLIP_DIR, `salary-slip-${month}-${fileSafe(s ? s.name : 'all-staff')}.html`);
  writeFileSync(file, html);
  return ok(undefined, `Salary slip${s ? ' for ' + s.name : 's for all staff'}, ${month}. Open it in a browser to print or save as PDF.\nMEDIA:${file}`);
}));

server.registerTool('give_advance', {
  title: 'Give an advance',
  description: 'Record an advance (₹) given to a staff member; it is added to their advance balance and recovered from salary like one given in the app. Confirm the name and amount with the owner first.',
  inputSchema: {
    staff: z.string(),
    amount: z.number().int().positive().describe('Whole rupees'),
    date: DATE.optional().describe('Leave out for today'),
    note: z.string().max(200).optional(),
  },
}, wrap(async ({ staff, amount, date, note }) => {
  const s = await staffRef(staff);
  const r = await api().advance({ staffId: s.id, amount, date: date || todayIST(), note: note || '' });
  return ok(undefined, `Advance of ${inr(amount)} recorded for ${s.name} on ${r.advance.date}. Advance balance: ${inr(r.ledger.balanceBefore)} → ${inr(r.ledger.balanceAfter)}.`);
}));

server.registerTool('requests', {
  title: 'Leave and advance requests',
  description: 'Requests staff sent from their phones (pending by default). Approving or rejecting is done by the owner in the app.',
  inputSchema: { status: z.enum(['pending', 'approved', 'rejected', 'all']).default('pending') },
}, wrap(async ({ status }) => {
  const r = await api().requests(status);
  return ok(r.requests.map((q) => ({
    staff: q.staffName, type: q.type, status: q.status,
    ...(q.type === 'advance' ? { amount: inr(q.amount) } : {}),
    ...(q.type === 'leave' ? { from: q.from, to: q.to, kind: q.leaveType === 'custom' && q.timeFrom ? `${q.timeFrom}–${q.timeTo}` : q.leaveType } : {}),
    reason: q.reason || '', sent: q.ts ? new Date(q.ts).toISOString().slice(0, 10) : '',
  })), `${r.requests.length} ${status} request(s):`);
}));

// `node server.js --check` → checks the bot login (or key) and prints which shop it is for (used by setup.sh)
if (process.argv.includes('--check')) {
  try {
    const me = await api().me();
    if (me.role !== 'bot') throw new AccessError('This is the master API key. Use a bot login from AttendPro → Settings → AI Assistant Access.');
    console.log(`Bot "${me.bot}" can use AttendPro for ${me.business.name}${me.business.companyCode ? ' (' + me.business.companyCode + ')' : ''}.`);
    process.exit(0);
  } catch (e) {
    console.log(e.message);
    process.exit(1);
  }
} else {
  await server.connect(new StdioServerTransport());
}
