// Database rules (../firestore.rules, security step 4) against the Firestore emulator.
// Own emulator project (demo-rules), with the rules loaded into it; each role signs in with an
// unsigned emulator token carrying the same claims the API's custom tokens give.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { toValue } from '../src/firestore.js';

const HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
const PROJECT = 'demo-rules';
const ROOT = `projects/${PROJECT}/databases/(default)/documents`;
const BASE = `http://${HOST}/v1/`;
const RULES = readFileSync(new URL('../../firestore.rules', import.meta.url), 'utf8');

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function token(uid, claims) {
  const now = Math.floor(Date.now() / 1000);
  return b64({ alg: 'none', typ: 'JWT' }) + '.' + b64({
    iss: `https://securetoken.google.com/${PROJECT}`, aud: PROJECT, iat: now, exp: now + 3600, auth_time: now,
    sub: uid, user_id: uid, firebase: { sign_in_provider: 'custom', identities: {} }, ...claims,
  }) + '.';
}
const fields = (data) => Object.fromEntries(Object.entries(data).map(([k, v]) => [k, toValue(v)]));

// A client signed in as someone (null = signed out; 'admin' = the API's service account)
function as(who) {
  const auth = who === 'admin' ? 'Bearer owner' : who ? 'Bearer ' + token(who.uid || who.role, who) : null;
  const call = async (method, url, body) => {
    const r = await fetch(BASE + url, { method, headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: auth } : {}) }, body: body ? JSON.stringify(body) : undefined });
    await r.text();
    return r.status;
  };
  return {
    get: (path) => call('GET', `${ROOT}/${path}`),
    /** set (merge = only these fields) — a create if the document is new */
    set: (path, data, merge = true) => call('PATCH', `${ROOT}/${path}` + (merge ? '?' + Object.keys(data).map((k) => 'updateMask.fieldPaths=' + encodeURIComponent(k)).join('&') : ''), { fields: fields(data) }),
    del: (path) => call('DELETE', `${ROOT}/${path}`),
    list: (col, where = []) => {
      const i = col.lastIndexOf('/');
      const q = { from: [{ collectionId: col.slice(i + 1) }] };
      const f = where.map(([field, value]) => ({ fieldFilter: { field: { fieldPath: field }, op: 'EQUAL', value: toValue(value) } }));
      if (f.length === 1) q.where = f[0];
      if (f.length > 1) q.where = { compositeFilter: { op: 'AND', filters: f } };
      return call('POST', (i < 0 ? ROOT : `${ROOT}/${col.slice(0, i)}`) + ':runQuery', { structuredQuery: q });
    },
  };
}
const ok = async (p, what) => assert.equal(await p, 200, what + ' should be allowed');
const no = async (p, what) => assert.equal(await p, 403, what + ' should be refused');

const OWNER = { uid: 'owner:B1', role: 'owner', biz: 'B1' };
const OWNER2 = { uid: 'owner:B2', role: 'owner', biz: 'B2' };
const SA = { uid: 'superadmin', role: 'superadmin' };
const HR = { uid: 'team:B1:tHR', role: 'team', biz: 'B1', tid: 'tHR' };
const ACC = { uid: 'team:B1:tAcc', role: 'team', biz: 'B1', tid: 'tAcc' };
const OFF = { uid: 'team:B1:tOff', role: 'team', biz: 'B1', tid: 'tOff' };
const GONE = { uid: 'team:B1:tGone', role: 'team', biz: 'B1', tid: 'tGone' };
const S1 = { uid: 'staff:B1:S1', role: 'staff', biz: 'B1', sid: 'S1' };
const S3 = { uid: 'staff:B1:S3', role: 'staff', biz: 'B1', sid: 'S3' };
const KIOSK = { uid: 'kiosk:B1', role: 'kiosk', biz: 'B1' };
const B = 'businesses/B1';

before(async () => {
  await fetch(`http://${HOST}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`, { method: 'DELETE' });
  const r = await fetch(`http://${HOST}/emulator/v1/projects/${PROJECT}:securityRules`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rules: { files: [{ name: 'firestore.rules', content: RULES }] } }),
  });
  assert.equal(r.status, 200, 'rules load: ' + await r.text());
  const admin = as('admin');
  const seed = {
    [B]: { name: 'Amar Furniture', companyCode: 'AMAR24', ownerUser: 'amar', archived: false },
    'businesses/B2': { name: 'SR Shoes', companyCode: 'SRS', ownerUser: 'srs' },
    [`${B}/settings/main`]: { punchInTime: '10:00' },
    [`${B}/staff/S1`]: { name: 'Ravi', username: 'ravi', active: true },
    [`${B}/staff/S2`]: { name: 'Mohan', username: 'mohan', active: true },
    [`${B}/staff/S3`]: { name: 'Old', username: 'old', active: false },
    [`${B}/staff_bank/S1`]: { account: '123' },
    [`${B}/staff_secrets/S1`]: { pin: 'pbkdf2$x' },
    [`${B}/private/secrets`]: { ownerPass: 'pbkdf2$x' },
    [`${B}/private/links`]: { bizIds: ['B2'] },
    [`${B}/team/tHR`]: { name: 'Priya', username: 'priya', role: 'HR', perms: ['punches', 'leave', 'staff'], active: true },
    [`${B}/team/tAcc`]: { name: 'Ankit', username: 'ankit', role: 'Accountant', perms: ['payroll', 'advances', 'bank'], active: true },
    [`${B}/team/tOff`]: { name: 'Off', username: 'off', role: 'HR', perms: ['punches', 'leave', 'staff'], active: false },
    [`${B}/team_secrets/tHR`]: { pass: 'pbkdf2$x' },
    [`${B}/bots/h1`]: { name: 'Hermes' },
    [`${B}/push_subs/p1`]: { endpoint: 'x' },
    [`${B}/attendance/S1_2026-12-20`]: { staffId: 'S1', date: '2026-12-20' },
    [`${B}/attendance/S2_2026-12-20`]: { staffId: 'S2', date: '2026-12-20' },
    [`${B}/days/2026-12-25`]: { type: 'holiday', date: '2026-12-25' },
    [`${B}/requests/rLeave`]: { type: 'leave', staffId: 'S1', status: 'pending' },
    [`${B}/requests/rAdv`]: { type: 'advance', staffId: 'S2', status: 'pending', amount: 500 },
    [`${B}/salary_config/S1`]: { base: 15000 },
    [`${B}/salary_config/S2`]: { base: 18000 },
    [`${B}/payments/S1_2026-11`]: { net: 15000 },
    [`${B}/advances/a1`]: { staffId: 'S1', amount: 100 },
    [`${B}/advance_ledger/S1`]: { balance: 100 },
    [`${B}/devices/d1`]: { role: 'owner' },
    'businesses/B2/staff/X1': { name: 'Other', username: 'x', active: true },
    'businesses/B2/attendance/X1_2026-12-20': { staffId: 'X1', date: '2026-12-20' },
    'meta/superadmin_config': { note: 'x' },
    'meta_private/superadmin': { password: 'pbkdf2$x' },
    'auth_limits/abc': { fails: 1 },
    'push_config/vapid': { publicKey: 'k' },
  };
  for (const [path, data] of Object.entries(seed)) assert.equal(await admin.set(path, data, false), 200, 'seed ' + path);
});

test('signed out: nothing at all', async () => {
  const c = as(null);
  for (const p of [B, `${B}/settings/main`, `${B}/staff/S1`, `${B}/attendance/S1_2026-12-20`, 'push_config/vapid', 'meta/superadmin_config']) await no(c.get(p), 'read ' + p);
  await no(c.list('businesses'), 'list shops');
  await no(c.set(`${B}/attendance/S1_2026-12-21`, { staffId: 'S1' }), 'punch');
  await no(c.set(B, { name: 'x' }), 'rename shop');
});

test('owner: everything in the own shop except the API-only vaults; nothing in another shop', async () => {
  const c = as(OWNER);
  for (const p of [B, `${B}/settings/main`, `${B}/staff/S2`, `${B}/staff_bank/S1`, `${B}/bots/h1`, `${B}/push_subs/p1`, `${B}/payments/S1_2026-11`, `${B}/team/tHR`, `${B}/salary_config/S2`]) await ok(c.get(p), 'read ' + p);
  for (const p of [`${B}/private/secrets`, `${B}/private/links`, `${B}/staff_secrets/S1`, `${B}/team_secrets/tHR`]) await no(c.get(p), 'read ' + p);
  await ok(c.list(`${B}/staff`), 'staff list');
  await ok(c.list(`${B}/team`), 'team list');
  await ok(c.set(B, { name: 'Amar Furniture House', location: 'Pune' }), 'rename shop');
  await ok(c.set(B, { archived: false, companyCode: 'AMAR24', ownerUser: 'amar' }), 'same values written back');
  await no(c.set(B, { archived: true }), 'archive itself');
  await no(c.set(B, { companyCode: 'NEW' }), 'change company code');
  await no(c.set(B, { ownerUser: 'someone' }), 'change owner login');
  await no(c.set(B, { ownerPass: 'plain' }), 'write a password into the shop');
  await no(c.set('businesses/B9', { name: 'new' }), 'create a shop');
  await ok(c.set(`${B}/settings/main`, { punchInTime: '09:30' }), 'settings');
  await ok(c.set(`${B}/staff/S9`, { name: 'New', username: 'new', active: true }), 'add staff');
  await ok(c.del(`${B}/staff/S9`), 'delete staff');
  await ok(c.set(`${B}/staff_bank/S1`, { account: '456' }), 'bank details');
  await ok(c.set(`${B}/bots/h2`, { name: 'Bot' }), 'bot login');
  await ok(c.set(`${B}/requests/rLeave`, { status: 'pending' }), 'requests');
  await no(c.set(`${B}/team/tNew`, { name: 'x', perms: ['salary'] }), 'write a team login (API only)');
  await no(c.set(`${B}/private/links`, { bizIds: ['B3'] }), 'write links');
  await no(c.set(`${B}/staff_secrets/S1`, { pin: '1' }), 'write a PIN');
  await no(as(OWNER2).get(B), 'another owner reads this shop');
  await no(as(OWNER2).list(`${B}/staff`), 'another owner lists this shop\'s staff');
  await no(as(OWNER2).set(`${B}/attendance/S1_2026-12-22`, { staffId: 'S1' }), 'another owner punches here');
});

test('super admin: shop list, archive / restore only, the dashboard counts', async () => {
  const c = as(SA);
  await ok(c.list('businesses'), 'list shops');
  await ok(c.set('businesses/B2', { archived: true }), 'archive');
  await ok(c.set('businesses/B2', { archived: false }), 'restore');
  await no(c.set('businesses/B2', { name: 'x' }), 'rename a shop');
  for (const col of ['staff', 'attendance', 'advance_ledger', 'devices']) await ok(c.list(`${B}/${col}`), 'list ' + col);
  for (const p of [`${B}/staff_bank/S1`, `${B}/private/secrets`, `${B}/payments/S1_2026-11`, 'meta_private/superadmin', 'meta/superadmin_config', 'auth_limits/abc']) await no(c.get(p), 'read ' + p);
  await no(c.set(`${B}/attendance/S1_2026-12-22`, { staffId: 'S1' }), 'punch');
});

test('team login (HR: punches, leave, staff): reads the shop, writes only what is ticked', async () => {
  const c = as(HR);
  for (const p of [B, `${B}/attendance/S2_2026-12-20`, `${B}/requests/rAdv`, `${B}/salary_config/S2`, `${B}/staff/S2`, `${B}/team/tHR`, `${B}/days/2026-12-25`]) await ok(c.get(p), 'read ' + p);
  for (const p of [`${B}/staff_bank/S1`, `${B}/bots/h1`, `${B}/push_subs/p1`, `${B}/team/tAcc`, `${B}/team_secrets/tHR`, `${B}/private/secrets`]) await no(c.get(p), 'read ' + p);
  await ok(c.list(`${B}/attendance`), 'list attendance');
  await ok(c.list(`${B}/requests`), 'list requests');
  await no(c.list(`${B}/team`), 'list team logins');
  await ok(c.set(`${B}/attendance/S2_2026-12-21`, { staffId: 'S2', date: '2026-12-21' }), 'fix a punch');
  await ok(c.del(`${B}/attendance/S2_2026-12-21`), 'remove a punch');
  await ok(c.set(`${B}/days/2026-12-31`, { type: 'holiday' }), 'mark a holiday');
  await ok(c.set(`${B}/staff/S2`, { email: 'm@x.in' }), 'edit staff');
  await ok(c.set(`${B}/staff/S8`, { name: 'New', username: 'n8', active: true }), 'add staff');
  await no(c.del(`${B}/staff/S8`), 'delete staff');
  await ok(c.set(`${B}/requests/rLeave`, { status: 'approved' }), 'approve leave');
  await no(c.set(`${B}/requests/rAdv`, { status: 'approved' }), 'approve an advance');
  await no(c.set(`${B}/payments/S2_2026-11`, { net: 1 }), 'mark salary paid');
  await no(c.set(`${B}/advances/a2`, { amount: 1 }), 'give an advance');
  await no(c.set(`${B}/salary_config/S2`, { base: 99999 }), 'change a salary');
  await no(c.set(`${B}/staff_bank/S2`, { account: '1' }), 'bank details');
  await no(c.set(`${B}/settings/main`, { punchInTime: '08:00' }), 'shop settings');
  await no(c.set(B, { name: 'x' }), 'rename the shop');
  await no(c.set(`${B}/team/tHR`, { perms: ['salary'] }), 'give itself more ticks');
  await ok(c.set(`${B}/devices/dHR`, { role: 'team' }), 'note its device');
});

test('team login (accountant: payroll, advances, bank)', async () => {
  const c = as(ACC);
  await ok(c.get(`${B}/staff_bank/S1`), 'read bank details');
  await ok(c.set(`${B}/staff_bank/S2`, { account: '9' }), 'edit bank details');
  await ok(c.set(`${B}/payments/S2_2026-11`, { net: 18000 }), 'mark salary paid');
  await ok(c.set(`${B}/payment_history/h1`, { net: 18000 }), 'payment history');
  await ok(c.set(`${B}/payroll_drafts/S2_2026-12`, { incentive: 500 }), 'payroll sheet');
  await ok(c.set(`${B}/advances/a3`, { amount: 200 }), 'give an advance');
  await ok(c.set(`${B}/advance_ledger/S2`, { balance: 200 }), 'advance ledger');
  await ok(c.set(`${B}/advance_ledger_log/l1`, { amount: 200 }), 'ledger log');
  await ok(c.set(`${B}/requests/rAdv`, { status: 'approved' }), 'approve an advance');
  await no(c.set(`${B}/requests/rLeave`, { status: 'rejected' }), 'approve leave');
  await no(c.set(`${B}/attendance/S2_2026-12-22`, { staffId: 'S2' }), 'fix a punch');
  await no(c.set(`${B}/salary_config/S2`, { base: 1 }), 'change a salary');
  await no(c.set(`${B}/staff/S2`, { name: 'x' }), 'edit staff');
});

test('team login switched off or deleted: nothing', async () => {
  for (const who of [OFF, GONE]) {
    const c = as(who);
    await no(c.get(`${B}/attendance/S1_2026-12-20`), who.tid + ' read attendance');
    await no(c.list(`${B}/staff`), who.tid + ' list staff');
    await no(c.set(`${B}/attendance/S1_2026-12-23`, { staffId: 'S1' }), who.tid + ' punch');
  }
});

test('staff phone: its own records and requests only', async () => {
  const c = as(S1);
  for (const p of [B, `${B}/settings/main`, `${B}/staff/S1`, `${B}/attendance/S1_2026-12-20`, `${B}/attendance/S1_2026-12-29`, `${B}/days/2026-12-25`, `${B}/salary_config/S1`, 'push_config/vapid']) {
    assert.ok([200, 404].includes(await c.get(p)), 'read ' + p + ' should be allowed');
  }
  for (const p of [`${B}/staff/S2`, `${B}/attendance/S2_2026-12-20`, `${B}/salary_config/S2`, `${B}/staff_bank/S1`, `${B}/payments/S1_2026-11`, `${B}/advance_ledger/S1`, `${B}/team/tHR`]) await no(c.get(p), 'read ' + p);
  await no(c.list(`${B}/staff`), 'staff list');
  await ok(c.list(`${B}/attendance`, [['staffId', 'S1']]), 'own history');
  await no(c.list(`${B}/attendance`), 'everyone\'s attendance');
  await ok(c.list(`${B}/requests`, [['staffId', 'S1']]), 'own requests');
  await ok(c.list(`${B}/requests`, [['staffId', 'S1'], ['status', 'pending']]), 'own pending requests');
  await no(c.list(`${B}/requests`), 'everyone\'s requests');
  await ok(c.set(`${B}/attendance/S1_2026-12-21`, { staffId: 'S1', date: '2026-12-21' }), 'punch in');
  await ok(c.set(`${B}/attendance/S1_2026-12-21`, { outTime: '7:00 pm' }), 'punch out');
  await no(c.set(`${B}/attendance/S2_2026-12-21`, { staffId: 'S2' }), 'punch for someone else');
  await no(c.set(`${B}/attendance/S1_2026-12-24`, { staffId: 'S2' }), 'own record id with someone else\'s id inside');
  await no(c.del(`${B}/attendance/S1_2026-12-21`), 'delete a punch');
  await ok(c.set(`${B}/requests/rS1`, { type: 'leave', staffId: 'S1', status: 'pending' }), 'ask for leave');
  await no(c.set(`${B}/requests/rS1b`, { type: 'leave', staffId: 'S2', status: 'pending' }), 'ask for someone else');
  await no(c.set(`${B}/requests/rS1c`, { type: 'advance', staffId: 'S1', status: 'approved' }), 'an already approved request');
  await no(c.set(`${B}/requests/rLeave`, { status: 'approved' }), 'approve own request');
  await no(c.set(`${B}/staff/S1`, { name: 'Boss' }), 'edit own staff record');
  await no(c.set(`${B}/salary_config/S1`, { base: 99999 }), 'raise own salary');
  await no(c.set(`${B}/days/2026-12-26`, { type: 'holiday' }), 'mark a holiday');
  await ok(c.set(`${B}/devices/dS1`, { role: 'staff', staffId: 'S1' }), 'note its device');
  // switched off by the owner: no more punches or requests
  const off = as(S3);
  await no(off.set(`${B}/attendance/S3_2026-12-21`, { staffId: 'S3' }), 'switched-off staff punches');
  await no(off.set(`${B}/requests/rS3`, { type: 'leave', staffId: 'S3', status: 'pending' }), 'switched-off staff asks');
});

test('shop kiosk: staff list, punches for its own staff, leave requests', async () => {
  const c = as(KIOSK);
  await ok(c.list(`${B}/staff`), 'staff list');
  await ok(c.list(`${B}/attendance`, [['date', '2026-12-20']]), 'today\'s punches');
  await ok(c.list(`${B}/requests`, [['staffId', 'S2']]), 'a staff member\'s leave history');
  await ok(c.get(`${B}/settings/main`), 'settings');
  await ok(c.set(`${B}/attendance/S2_2026-12-21`, { staffId: 'S2', date: '2026-12-21', source: 'kiosk' }), 'punch for Mohan');
  await no(c.set(`${B}/attendance/S2_2026-12-22`, { staffId: 'S1' }), 'record id and staff don\'t match');
  await ok(c.set(`${B}/requests/kS2_1`, { type: 'leave', staffId: 'S2', status: 'pending', source: 'kiosk' }), 'leave request');
  await ok(c.set(`${B}/requests/kS2_1`, { reason: 'retry' }), 'retry overwrites its pending request');
  await no(c.set(`${B}/requests/kS2_1`, { status: 'approved' }), 'approve it');
  for (const p of [`${B}/salary_config/S1`, `${B}/payments/S1_2026-11`, `${B}/staff_bank/S1`, `${B}/advance_ledger/S1`]) await no(c.get(p), 'read ' + p);
  await no(c.set(`${B}/settings/main`, { punchInTime: '08:00' }), 'shop settings');
  await no(c.set(`${B}/staff/S2`, { active: false }), 'switch staff off');
  await no(c.get('businesses/B2'), 'another shop');
  await no(c.set('businesses/B2/attendance/X1_2026-12-21', { staffId: 'X1' }), 'punch in another shop');
});

test('top level: only the push public key, for anyone signed in', async () => {
  for (const who of [OWNER, SA, S1, KIOSK, HR]) {
    const c = as(who);
    await ok(c.get('push_config/vapid'), who.uid + ' push key');
    for (const p of ['meta/superadmin_config', 'meta_private/superadmin', 'auth_limits/abc']) await no(c.get(p), who.uid + ' read ' + p);
    await no(c.set('meta/superadmin_config', { password: 'x' }), who.uid + ' set the super admin password');
  }
});
