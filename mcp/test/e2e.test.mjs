// End to end: the real MCP server (over stdio, as Hermes runs it) → the real Worker
// (../worker/src) → the Firestore emulator. Run with `npm run test:e2e`.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import worker from '../../worker/src/index.js';
import { createFirestore } from '../../worker/src/firestore.js';

const env = {
  API_KEY: 'k'.repeat(40),
  FIRESTORE_EMULATOR_HOST: process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080',
  FIREBASE_PROJECT_ID: 'demo-attendpro',
  TZ_OFFSET: '+05:30',
};
const db = createFirestore(env);
const B = 'businesses/B1';
const BOT = 'apb.B1.' + 'Q7'.repeat(20);
const OFF = 'apb.B1.' + 'Z9'.repeat(20);
// The bot login (email + password) the app makes in Settings → AI Assistant Access
const LOGIN = { ATTENDPRO_EMAIL: 'attendpro-q7z9k2@bots.attendpro.appcentrik.in', ATTENDPRO_PASSWORD: 'Pw' + 'k4'.repeat(10) };
const LOGIN_OFF = { ATTENDPRO_EMAIL: 'old-z9z9z9@bots.attendpro.appcentrik.in', ATTENDPRO_PASSWORD: 'Off' + 'z9'.repeat(10) };
const creds = (c) => (typeof c === 'string' ? { ATTENDPRO_KEY: c } : c);
const slipDir = mkdtempSync(join(tmpdir(), 'ap-slips-'));
const sha = async (s) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))]
  .map((x) => x.toString(16).padStart(2, '0')).join('');
const iso = (date, hhmm) => new Date(`${date}T${hhmm}:00+05:30`).toISOString();
const sess = (date, i, o) => {
  const s = { inTime: i, inISO: iso(date, i), outTime: o || '', outISO: o ? iso(date, o) : '' };
  if (o) s.workedMins = Math.round((new Date(s.outISO) - new Date(s.inISO)) / 60000);
  return s;
};
const rec = (sid, name, date, sessions) => ({
  staffId: sid, staffName: name, date, sessions, inTime: sessions[0].inTime, outTime: sessions[sessions.length - 1].outTime,
  workedMins: sessions.reduce((a, s) => a + (s.workedMins || 0), 0),
});

let http, client, apiUrl;

async function mcp(auth) {
  const c = new Client({ name: 'test', version: '1' });
  await c.connect(new StdioClientTransport({
    command: process.execPath, args: [new URL('../server.js', import.meta.url).pathname],
    env: { ...process.env, ATTENDPRO_API: apiUrl, ...creds(auth), ATTENDPRO_SLIP_DIR: slipDir },
  }));
  return c;
}
const call = async (name, args = {}, c = client) => {
  const r = await c.callTool({ name, arguments: args });
  return { error: !!r.isError, text: r.content.map((x) => x.text).join('\n') };
};
const body = (t) => JSON.parse(t.slice(t.search(/[[{]/)));

before(async () => {
  await fetch(`http://${env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/demo-attendpro/databases/(default)/documents`, { method: 'DELETE' });
  const d = (n) => '2026-11-' + String(n).padStart(2, '0');
  await db.commit([
    { set: B, data: { name: 'SR Shoes', companyCode: 'SRS', ownerPass: 'secret' } },
    { set: 'businesses/B2', data: { name: 'Other', companyCode: 'OTH' } },
    { set: `${B}/settings/main`, data: { punchInTime: '10:00' } },
    { set: `${B}/staff/S1`, data: { name: 'Kashish Sharma', username: 'kashish', pin: '1111', active: true, joiningDate: '2026-01-01' } },
    { set: `${B}/staff/S2`, data: { name: 'Mukesh Varma', username: 'mukesh', pin: '2222', active: true, joiningDate: '2026-01-01' } },
    { set: `${B}/salary_config/S1`, data: { base: 15000, weeklyOff: 0, startTime: '10:00', endTime: '19:00', standardHours: 9,
      minHours: 1, otRateMode: 'none', otRate: 0, lateRule: 'fixed', lateAmount: 0 } },
    { set: `${B}/attendance/S1_${d(3)}`, data: rec('S1', 'Kashish Sharma', d(3), [sess(d(3), '10:51', null)]) },
    { set: `${B}/attendance/S1_${d(4)}`, data: rec('S1', 'Kashish Sharma', d(4), [sess(d(4), '10:00', '19:00')]) },
    { set: `${B}/attendance/S2_${d(8)}`, data: rec('S2', 'Mukesh Varma', d(8), [sess(d(8), '09:43', '13:20'), sess(d(8), '13:20', null), sess(d(8), '13:20', '21:00')]) },
    { set: `${B}/requests/R1`, data: { type: 'advance', staffId: 'S2', staffName: 'Mukesh Varma', amount: 1500, reason: 'fees', status: 'pending', ts: 1 } },
    { set: `${B}/bots/${await sha(BOT)}`, data: { name: 'hermes', active: true } },
    { set: `${B}/bots/${await sha(OFF)}`, data: { name: 'old', active: false } },
    { set: `bot_logins/${await sha(LOGIN.ATTENDPRO_EMAIL)}`, data: { biz: 'B1' } },
    { set: `${B}/bots/${await sha(LOGIN.ATTENDPRO_EMAIL + '\n' + LOGIN.ATTENDPRO_PASSWORD)}`, data: { name: 'attendpro', email: LOGIN.ATTENDPRO_EMAIL, active: true } },
    { set: `bot_logins/${await sha(LOGIN_OFF.ATTENDPRO_EMAIL)}`, data: { biz: 'B1' } },
    { set: `${B}/bots/${await sha(LOGIN_OFF.ATTENDPRO_EMAIL + '\n' + LOGIN_OFF.ATTENDPRO_PASSWORD)}`, data: { name: 'old', email: LOGIN_OFF.ATTENDPRO_EMAIL, active: false } },
  ]);
  http = createServer(async (req, res) => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const r = await worker.fetch(new Request('http://x' + req.url, {
      method: req.method, headers: req.headers, body: chunks.length ? Buffer.concat(chunks) : undefined,
    }), env);
    res.writeHead(r.status, Object.fromEntries(r.headers));
    res.end(Buffer.from(await r.arrayBuffer()));
  }).listen(0);
  await new Promise((r) => http.once('listening', r));
  apiUrl = 'http://127.0.0.1:' + http.address().port;
  client = await mcp(LOGIN);
});
after(async () => { await client.close(); http.closeAllConnections(); http.close(); });

test('lists the tools', async () => {
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ['attendance', 'autofix_double_taps', 'day_record', 'fix_punch',
    'give_advance', 'list_staff', 'payroll', 'remove_session', 'requests', 'salary_slip', 'today']);
});

test('switched-off login or key: tools explain the access problem', async () => {
  for (const auth of [LOGIN_OFF, OFF, { ...LOGIN, ATTENDPRO_PASSWORD: 'wrong-password' }]) {
    const c = await mcp(auth);
    const r = await call('list_staff', {}, c);
    assert.equal(r.error, true);
    assert.match(r.text, /^Access problem: .*(switched off|wrong)/);
    await c.close();
  }
});

test('an older bot key still works', async () => {
  const c = await mcp(BOT);
  const r = await call('list_staff', {}, c);
  assert.equal(r.error, false, r.text);
  await c.close();
});

test('staff, attendance problems, one day', async () => {
  const staff = body((await call('list_staff')).text);
  assert.deepEqual(staff.map((s) => s.name), ['Kashish Sharma', 'Mukesh Varma']);
  assert.equal(JSON.stringify(staff).includes('1111'), false); // no PINs

  const probs = await call('attendance', { month: '2026-11', problems_only: true });
  assert.match(probs.text, /^2026-11: 3 day records, 2 with problems\./);
  const days = body(probs.text);
  assert.deepEqual(days.map((x) => x.staff + ' ' + x.date), ['Kashish Sharma 2026-11-03', 'Mukesh Varma 2026-11-08']);
  assert.ok(days[0].problems.some((p) => p.problem === 'missing punch out' && p.session === 1));

  const day = body((await call('day_record', { staff: 'mukesh', date: '2026-11-08' })).text);
  assert.deepEqual(day.sessions.map((s) => `${s.session}: ${s.in} → ${s.out}`),
    ['1: 9:43 AM → 1:20 PM', '2: 1:20 PM → no punch-out', '3: 1:20 PM → 9:00 PM']);
});

test('auto-fix preview, then apply', async () => {
  const pre = await call('autofix_double_taps', { month: '2026-11' });
  assert.match(pre.text, /would fix 1 day\(s\), 1 session\(s\); 2 day\(s\) still need a person\. Nothing changed yet\./);
  assert.equal((await db.get(`${B}/attendance/S2_2026-11-08`)).data.sessions.length, 3);
  const done = await call('autofix_double_taps', { month: '2026-11', apply: true });
  assert.match(done.text, /fixed 1 day/);
  const saved = (await db.get(`${B}/attendance/S2_2026-11-08`)).data;
  assert.equal(saved.sessions.length, 2);
  assert.equal(saved.lastApiEdit.by, 'bot:attendpro');
});

test('fix a missing punch-out with a 12-hour time; overlap refused', async () => {
  const r = await call('fix_punch', { staff: 'Kashish', date: '2026-11-03', session: 1, in_time: '10:51 am', out_time: '7:30 pm' });
  assert.equal(r.error, false, r.text);
  const day = body(r.text);
  assert.equal(day.sessions[0].out, '7:30 PM');
  assert.deepEqual(day.problems, []);
  const bad = await call('fix_punch', { staff: 'Kashish', date: '2026-11-03', session: 'new', in_time: '6 pm', out_time: '8 pm' });
  assert.equal(bad.error, true);
  assert.match(bad.text, /overlapping sessions/);
  const unclear = await call('fix_punch', { staff: 'Kashish', date: '2026-11-03', session: 1, in_time: 'morning' });
  assert.match(unclear.text, /Can't read the time "morning"/);
});

test('remove a session; the only session is kept', async () => {
  const r = await call('remove_session', { staff: 'Mukesh Varma', date: '2026-11-08', session: 2 });
  assert.equal(r.error, false, r.text);
  assert.equal(body(r.text).sessions.length, 1);
  const last = await call('remove_session', { staff: 'Mukesh Varma', date: '2026-11-08', session: 1 });
  assert.equal(last.error, true);
});

test('today', async () => {
  const r = body((await call('today', { date: '2026-11-04' })).text);
  const by = Object.fromEntries(r.staff.map((s) => [s.name, s]));
  assert.equal(by['Kashish Sharma'].status, 'out');
  assert.equal(by['Kashish Sharma'].last_out, '7:00 PM');
  assert.equal(by['Mukesh Varma'].status, 'not_in');
});

test('payroll for everyone and one person; slip saved with a MEDIA line', async () => {
  const all = await call('payroll', { month: '2026-11' });
  assert.match(all.text, /^2026-11: total net ₹/);
  const rows = body(all.text);
  assert.equal(rows.find((x) => x.staff === 'Mukesh Varma').warning, 'salary not set up in the app');
  const one = body((await call('payroll', { month: '2026-11', staff: 'kashish', incentive: 500 })).text);
  assert.equal(one.pay.incentive, '₹500');
  assert.equal(one.rates.monthly, '₹15,000');

  const slip = await call('salary_slip', { month: '2026-11', staff: 'Kashish' });
  const file = /MEDIA:(.+)$/m.exec(slip.text)[1];
  assert.match(file, /salary-slip-2026-11-Kashish-Sharma\.html$/);
  assert.match(readFileSync(file, 'utf8'), /Kashish Sharma/);
});

test('give an advance; requests', async () => {
  const r = await call('give_advance', { staff: 'Mukesh', amount: 1500, date: '2026-11-10', note: 'fees' });
  assert.equal(r.text, 'Advance of ₹1,500 recorded for Mukesh Varma on 2026-11-10. Advance balance: ₹0 → ₹1,500.\n');
  const reqs = await call('requests');
  assert.match(reqs.text, /^1 pending request/);
  assert.equal(body(reqs.text)[0].amount, '₹1,500');
});

test('unknown staff name lists the staff', async () => {
  const r = await call('day_record', { staff: 'Zed', date: '2026-11-03' });
  assert.match(r.text, /No staff member called "Zed"\. Staff: Kashish Sharma, Mukesh Varma\./);
});

test('--check prints the shop for a bot login (or key) and refuses others', async () => {
  const { execFile } = await import('node:child_process');
  const run = (auth) => new Promise((resolve) => {
    execFile(process.execPath, [new URL('../server.js', import.meta.url).pathname, '--check'],
      { env: { ...process.env, ATTENDPRO_API: apiUrl, ...creds(auth) }, encoding: 'utf8' },
      (err, out) => resolve({ code: err ? err.code : 0, out }));
  });
  assert.deepEqual(await run(LOGIN), { code: 0, out: 'Bot "attendpro" can use AttendPro for SR Shoes (SRS).\n' });
  assert.deepEqual(await run(BOT), { code: 0, out: 'Bot "hermes" can use AttendPro for SR Shoes (SRS).\n' });
  const wrong = await run({ ...LOGIN, ATTENDPRO_PASSWORD: 'nope' });
  assert.equal(wrong.code, 1);
  assert.match(wrong.out, /email or password is wrong/);
  const off = await run(OFF);
  assert.equal(off.code, 1);
  assert.match(off.out, /switched off/);
});
