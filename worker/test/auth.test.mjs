// Logins checked by the API (src/auth.js), against the Firestore emulator.
// Own emulator project (demo-auth), so it can't disturb the other test files.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createVerify } from 'node:crypto';
import worker from '../src/index.js';
import { createFirestore } from '../src/firestore.js';
import { hashSecret, secretMatches, readSession } from '../src/auth.js';

// A throwaway service-account key, so the Firebase custom tokens are really signed
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const SA = { client_email: 'sa@demo-auth.iam.gserviceaccount.com', project_id: 'demo-auth',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
const env = {
  API_KEY: 'k'.repeat(40),
  FIRESTORE_EMULATOR_HOST: process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080',
  FIREBASE_PROJECT_ID: 'demo-auth',
  FIREBASE_SERVICE_ACCOUNT: JSON.stringify(SA),
  TZ_OFFSET: '+05:30',
};
const db = createFirestore(env);

async function post(path, body, session) {
  const res = await worker.fetch(new Request('https://api.test' + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(session ? { Authorization: 'Bearer ' + session } : {}) },
    body: JSON.stringify(body),
  }), env);
  return { status: res.status, body: await res.json(), cors: res.headers.get('access-control-allow-origin') };
}
const jwt = (t) => t.split('.').slice(0, 2).map((p) => JSON.parse(Buffer.from(p, 'base64url').toString()));

before(async () => {
  await fetch(`http://${env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/demo-auth/databases/(default)/documents`, { method: 'DELETE' });
  await db.commit([
    { set: 'businesses/A1', data: { name: 'SR Shoes', companyCode: 'SRSHOES01', ownerUser: 'rahul', ownerPass: 'shop@123', kioskPin: '4321' } },
    { set: 'businesses/A1/staff/K1', data: { name: 'Kashish', username: 'kashish', pin: '1111', active: true } },
    { set: 'businesses/A1/staff/K2', data: { name: 'Old', username: 'old', pin: '2222', active: false } },
    { set: 'businesses/A2', data: { name: 'Amar Furniture', companyCode: 'AMAR01', ownerUser: 'amar', ownerPass: 'x', archived: true } },
    // hashed (step 3) for shop A3
    { set: 'businesses/A3', data: { name: 'Hashed Shop', companyCode: 'HASH01', ownerUser: 'hashy' } },
    { set: 'businesses/A3/private/secrets', data: { ownerPass: await hashSecret('s3cret!'), kioskPin: await hashSecret('9876') } },
    { set: 'businesses/A3/staff/H1', data: { name: 'Hari', username: 'hari', active: true } },
    { set: 'businesses/A3/staff_secrets/H1', data: { pin: await hashSecret('5555') } },
    { set: 'meta/superadmin_config', data: { password: 'super-pass' } },
  ]);
});

test('hashing: right secret matches, wrong one and empty legacy don’t', async () => {
  const h = await hashSecret('1234');
  assert.match(h, /^pbkdf2\$100000\$/);
  assert.equal(await secretMatches('1234', h), true);
  assert.equal(await secretMatches('1235', h), false);
  assert.equal(await secretMatches('1234', null, '1234'), true);
  assert.equal(await secretMatches('', null, ''), false);
  assert.equal(await secretMatches('x', null, undefined), false);
});

test('company code: public details only, no passwords, PINs or owner username', async () => {
  const r = await post('/auth/company', { companyCode: 'srshoes01' });
  assert.equal(r.status, 200);
  assert.equal(r.cors, '*');
  assert.deepEqual(r.body.business, { id: 'A1', name: 'SR Shoes', companyCode: 'SRSHOES01' });
  assert.equal((await post('/auth/company', { companyCode: 'NOPE' })).status, 404);
});

test('owner login: right password gives a signed Firebase token and a session', async () => {
  const r = await post('/auth/owner', { username: 'Rahul', password: 'shop@123' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.role, 'owner');
  assert.equal(r.body.business.id, 'A1');
  assert.equal(r.body.business.ownerPass, undefined);
  const [head, claims] = jwt(r.body.token);
  assert.equal(head.alg, 'RS256');
  assert.equal(claims.uid, 'owner:A1');
  assert.deepEqual(claims.claims, { role: 'owner', biz: 'A1' });
  assert.equal(claims.iss, SA.client_email);
  assert.equal(claims.aud, 'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit');
  const [h, p, sig] = r.body.token.split('.');
  assert.ok(createVerify('RSA-SHA256').update(h + '.' + p).verify(publicKey, Buffer.from(sig, 'base64url')), 'signed with the service account');
  assert.deepEqual({ ...(await readSession(env, r.body.session)), exp: 0 }, { role: 'owner', biz: 'A1', exp: 0 });
  // with the shop already known (device connected)
  assert.equal((await post('/auth/owner', { username: 'rahul', password: 'shop@123', bizId: 'A1' })).status, 200);
});

test('owner login: wrong password refused; archived shop refused; hashed password works', async () => {
  assert.equal((await post('/auth/owner', { username: 'rahul', password: 'nope' })).status, 401);
  assert.equal((await post('/auth/owner', { username: 'amar', password: 'x' })).status, 403);
  assert.equal((await post('/auth/owner', { username: 'hashy', password: 's3cret!' })).status, 200);
  assert.equal((await post('/auth/owner', { username: 'hashy', password: 'S3cret!' })).status, 401);
});

test('staff login: active staff with the right PIN only', async () => {
  const r = await post('/auth/staff', { companyCode: 'SRSHOES01', username: 'KASHISH', pin: '1111' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.staffId, 'K1');
  assert.deepEqual(jwt(r.body.token)[1].claims, { role: 'staff', biz: 'A1', sid: 'K1' });
  assert.equal(jwt(r.body.token)[1].uid, 'staff:A1:K1');
  assert.equal((await post('/auth/staff', { companyCode: 'SRSHOES01', username: 'kashish', pin: '1112' })).status, 401);
  assert.equal((await post('/auth/staff', { companyCode: 'SRSHOES01', username: 'old', pin: '2222' })).status, 401);
  assert.equal((await post('/auth/staff', { bizId: 'A3', username: 'hari', pin: '5555' })).status, 200);
});

test('kiosk login, staff PIN check on the kiosk, kiosk exit', async () => {
  const r = await post('/auth/kiosk', { companyCode: 'SRSHOES01', pin: '4321' });
  assert.equal(r.status, 200);
  assert.deepEqual(jwt(r.body.token)[1].claims, { role: 'kiosk', biz: 'A1' });
  assert.equal(r.body.kioskPinLength, 4);
  const s = r.body.session;
  assert.equal((await post('/auth/verify-pin', { staffId: 'K1', pin: '1111' }, s)).status, 200);
  assert.equal((await post('/auth/verify-pin', { staffId: 'K1', pin: '0000' }, s)).status, 401);
  assert.equal((await post('/auth/verify-pin', { staffId: 'K1', pin: '1111' })).status, 401, 'needs a session');
  assert.equal((await post('/auth/kiosk-exit', { pin: '4321' }, s)).status, 200);
  assert.equal((await post('/auth/kiosk-exit', { pin: '1' }, s)).status, 401);
  // a staff session can't check other people's PINs; a forged session is refused
  const staff = (await post('/auth/staff', { companyCode: 'SRSHOES01', username: 'kashish', pin: '1111' })).body.session;
  assert.equal((await post('/auth/verify-pin', { staffId: 'K1', pin: '1111' }, staff)).status, 401);
  assert.equal((await post('/auth/verify-pin', { staffId: 'K1', pin: '1111' }, s.slice(0, -2) + 'xx')).status, 401);
  assert.equal((await post('/auth/kiosk', { companyCode: 'HASH01', pin: '9876' })).status, 200);
});

test('super admin login', async () => {
  const r = await post('/auth/superadmin', { password: 'super-pass' });
  assert.equal(r.status, 200);
  assert.deepEqual(jwt(r.body.token)[1].claims, { role: 'superadmin' });
  assert.equal((await post('/auth/superadmin', { password: 'nope' })).status, 401);
});

test('10 wrong tries lock that account for 15 minutes, even with the right password', async () => {
  await db.commit([{ set: 'businesses/A9', data: { name: 'Lock', companyCode: 'LOCK01', ownerUser: 'locky', ownerPass: 'right' } }]);
  for (let i = 0; i < 10; i++) assert.equal((await post('/auth/owner', { username: 'locky', password: 'wrong' + i })).status, 401);
  const r = await post('/auth/owner', { username: 'locky', password: 'right' });
  assert.equal(r.status, 429);
  assert.match(r.body.error.message, /Try again in 15 minutes/);
  // other accounts are not affected
  assert.equal((await post('/auth/owner', { username: 'rahul', password: 'shop@123' })).status, 200);
});

test('bad requests and the browser preflight', async () => {
  assert.equal((await post('/auth/owner', { username: 'rahul' })).status, 400);
  assert.equal((await post('/auth/nope', {})).status, 404);
  const pre = await worker.fetch(new Request('https://api.test/auth/owner', { method: 'OPTIONS' }), env);
  assert.equal(pre.status, 204);
  assert.match(pre.headers.get('access-control-allow-headers'), /Authorization/);
});

// ── Step 3: secrets scrambled, changes through the API ──
import { migrateSecrets } from '../src/auth.js';

test('migrateSecrets: plain text becomes hashes in private docs, plain text deleted, logins still work', async () => {
  await db.commit([
    { set: 'businesses/M1', data: { name: 'Migrate', companyCode: 'MIG01', ownerUser: 'migowner', ownerPass: 'plain-pw', kioskPin: '24680' } },
    { set: 'businesses/M1/staff/S1', data: { name: 'Sita', username: 'sita', pin: '1357', active: true } },
    { set: 'meta/superadmin_config', data: { password: 'super-pass', note: 'keep me' } },
  ]);
  const r = await migrateSecrets(db);
  assert.ok(r.owner >= 1 && r.kiosk >= 1 && r.staff >= 1 && r.superadmin === 1, JSON.stringify(r));
  const biz = (await db.get('businesses/M1')).data;
  assert.equal(biz.ownerPass, undefined);
  assert.equal(biz.kioskPin, undefined);
  assert.equal(biz.kioskPinSet, true);
  assert.equal(biz.name, 'Migrate', 'other fields kept');
  assert.equal((await db.get('businesses/M1/staff/S1')).data.pin, undefined);
  assert.equal((await db.get('businesses/M1/staff/S1')).data.name, 'Sita');
  assert.match((await db.get('businesses/M1/private/secrets')).data.ownerPass, /^pbkdf2\$/);
  assert.equal((await db.get('businesses/M1/private/secrets')).data.kioskPinLength, 5);
  assert.match((await db.get('businesses/M1/staff_secrets/S1')).data.pin, /^pbkdf2\$/);
  const meta = (await db.get('meta/superadmin_config')).data;
  assert.equal(meta.password, undefined);
  assert.equal(meta.note, 'keep me');
  // everything still signs in, with the same passwords / PINs
  assert.equal((await post('/auth/owner', { username: 'migowner', password: 'plain-pw' })).status, 200);
  const k = await post('/auth/kiosk', { companyCode: 'MIG01', pin: '24680' });
  assert.equal(k.status, 200);
  assert.equal(k.body.kioskPinLength, 5);
  assert.equal((await post('/auth/verify-pin', { staffId: 'S1', pin: '1357' }, k.body.session)).status, 200);
  assert.equal((await post('/auth/staff', { companyCode: 'MIG01', username: 'sita', pin: '1357' })).status, 200);
  assert.equal((await post('/auth/superadmin', { password: 'super-pass' })).status, 200);
  // running again changes nothing
  const again = await migrateSecrets(db);
  assert.equal(again.owner + again.kiosk + again.staff + again.superadmin, 0);
});

test('owner changes password, kiosk PIN and a staff PIN through the API', async () => {
  await db.commit([
    { set: 'businesses/C1', data: { name: 'Change', companyCode: 'CHG01', ownerUser: 'chowner', ownerPass: 'old-pw', kioskPin: '1111' } },
    { set: 'businesses/C1/staff/T1', data: { name: 'Tara', username: 'tara', pin: '2222', active: true } },
  ]);
  const own = (await post('/auth/owner', { username: 'chowner', password: 'old-pw' })).body.session;
  // signed in, so the old password isn't needed (an owner who forgot it can set a new one)
  assert.equal((await post('/auth/set-password', { password: 'new' }, own)).status, 400);
  assert.equal((await post('/auth/set-password', { password: 'new-pw' })).status, 401);
  assert.equal((await post('/auth/set-password', { password: 'new-pw' }, own)).status, 200);
  assert.equal((await db.get('businesses/C1')).data.ownerPass, undefined);
  assert.equal((await post('/auth/owner', { username: 'chowner', password: 'old-pw' })).status, 401);
  assert.equal((await post('/auth/owner', { username: 'chowner', password: 'new-pw' })).status, 200);
  assert.equal((await post('/auth/set-kiosk-pin', { pin: '12' }, own)).status, 400);
  assert.equal((await post('/auth/set-kiosk-pin', { pin: '987654' }, own)).status, 200);
  const k = await post('/auth/kiosk', { companyCode: 'CHG01', pin: '987654' });
  assert.equal(k.status, 200);
  assert.equal(k.body.kioskPinLength, 6);
  assert.equal((await post('/auth/set-staff-pin', { staffId: 'T1', pin: '4444' }, own)).status, 200);
  assert.equal((await db.get('businesses/C1/staff/T1')).data.pin, undefined);
  assert.equal((await post('/auth/staff', { companyCode: 'CHG01', username: 'tara', pin: '2222' })).status, 401);
  assert.equal((await post('/auth/staff', { companyCode: 'CHG01', username: 'tara', pin: '4444' })).status, 200);
  // only the owner may change things; another shop's staff can't be touched
  assert.equal((await post('/auth/set-staff-pin', { staffId: 'T1', pin: '0000' }, k.body.session)).status, 401);
  assert.equal((await post('/auth/set-staff-pin', { staffId: 'K1', pin: '0000' }, own)).status, 404);
});

test('register: a new shop with a hashed owner password, signed in; codes and usernames unique', async () => {
  const r = await post('/auth/register', { name: 'New Shop', location: 'Nashik', punchInTime: '09:30', username: 'NewOwner', password: 'pw1234', companyCode: 'new 01' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.role, 'owner');
  const id = r.body.business.id;
  assert.equal(r.body.business.companyCode, 'NEW01');
  const biz = (await db.get(`businesses/${id}`)).data;
  assert.equal(biz.ownerPass, undefined);
  assert.equal(biz.ownerUser, 'newowner');
  assert.equal((await db.get(`businesses/${id}/settings/main`)).data.punchInTime, '09:30');
  assert.match((await db.get(`businesses/${id}/private/secrets`)).data.ownerPass, /^pbkdf2\$/);
  assert.equal((await post('/auth/owner', { username: 'newowner', password: 'pw1234' })).status, 200);
  assert.equal((await post('/auth/register', { name: 'X', username: 'other', password: 'pw1234', companyCode: 'NEW01' })).status, 409);
  assert.equal((await post('/auth/register', { name: 'X', username: 'newowner', password: 'pw1234', companyCode: 'NEW02' })).status, 409);
  assert.equal((await post('/auth/register', { name: 'X', username: 'u2', password: 'pw', companyCode: 'NEW03' })).status, 400);
});

test('linked shops: link once with the other owner login, then switch both ways without a password', async () => {
  await db.commit([
    { set: 'businesses/L1', data: { name: 'Amar Furniture', companyCode: 'LAMAR', ownerUser: 'lamar' } },
    { set: 'businesses/L1/private/secrets', data: { ownerPass: await hashSecret('amar-pw') } },
    { set: 'businesses/L2', data: { name: 'SR Shoes', location: 'Bhiwandi', companyCode: 'LSRS', ownerUser: 'lsrs' } },
    { set: 'businesses/L2/private/secrets', data: { ownerPass: await hashSecret('srs-pw') } },
    { set: 'businesses/L3', data: { name: 'Third', companyCode: 'LTHIRD', ownerUser: 'lthird' } },
    { set: 'businesses/L3/private/secrets', data: { ownerPass: await hashSecret('third-pw') } },
  ]);
  const a = (await post('/auth/owner', { username: 'lamar', password: 'amar-pw' })).body;
  assert.deepEqual(a.linked, []);
  // not linked yet: no switching
  assert.equal((await post('/auth/switch', { bizId: 'L2' }, a.session)).status, 403);
  // wrong password, own shop, no session: refused
  assert.equal((await post('/auth/link', { username: 'lsrs', password: 'nope' }, a.session)).status, 401);
  assert.equal((await post('/auth/link', { username: 'lamar', password: 'amar-pw' }, a.session)).status, 400);
  assert.equal((await post('/auth/link', { username: 'lsrs', password: 'srs-pw' })).status, 401);
  const l = await post('/auth/link', { username: 'lsrs', password: 'srs-pw' }, a.session);
  assert.equal(l.status, 200, JSON.stringify(l.body));
  assert.deepEqual(l.body.linked, [{ id: 'L2', name: 'SR Shoes', location: 'Bhiwandi' }]);
  // the links live where no phone reads them, never in the shop's own document
  assert.deepEqual((await db.get('businesses/L2/private/links')).data.bizIds, ['L1']);
  assert.equal((await post('/auth/company', { companyCode: 'LSRS' })).body.business.bizIds, undefined);
  // a new device: one sign-in to SR Shoes lists Amar Furniture
  const b = (await post('/auth/owner', { username: 'lsrs', password: 'srs-pw' })).body;
  assert.deepEqual(b.linked.map((x) => x.id), ['L1']);
  // switch: a new owner sign-in for the other shop
  const sw = await post('/auth/switch', { bizId: 'L1' }, b.session);
  assert.equal(sw.status, 200);
  assert.equal(sw.body.role, 'owner');
  assert.equal(sw.body.business.name, 'Amar Furniture');
  assert.equal(jwt(sw.body.token)[1].claims.biz, 'L1');
  assert.equal((await readSession(env, sw.body.session)).biz, 'L1');
  assert.deepEqual(sw.body.linked.map((x) => x.id), ['L2']);
  // only owners switch; an unlinked shop can't be reached
  assert.equal((await post('/auth/switch', { bizId: 'L3' }, sw.body.session)).status, 403);
  const k = (await post('/auth/kiosk', { companyCode: 'SRSHOES01', pin: '4321' })).body;
  assert.equal((await post('/auth/switch', { bizId: 'L1' }, k.session)).status, 401);
  // a third shop joins the group: everyone lists everyone
  assert.equal((await post('/auth/link', { username: 'lthird', password: 'third-pw' }, b.session)).status, 200);
  assert.deepEqual((await post('/auth/linked', {}, a.session)).body.linked.map((x) => x.id).sort(), ['L2', 'L3']);
  // archived shops aren't offered or reachable
  await db.commit([{ set: 'businesses/L3', data: { archived: true }, merge: true }]);
  assert.deepEqual((await post('/auth/linked', {}, a.session)).body.linked.map((x) => x.id), ['L2']);
  assert.equal((await post('/auth/switch', { bizId: 'L3' }, a.session)).status, 403);
  // unlink: gone both ways
  assert.equal((await post('/auth/unlink', { bizId: 'L1' }, a.session)).status, 404);
  const u = await post('/auth/unlink', { bizId: 'L2' }, a.session);
  assert.equal(u.status, 200);
  assert.deepEqual((await post('/auth/linked', {}, b.session)).body.linked, []);
  assert.equal((await post('/auth/switch', { bizId: 'L1' }, b.session)).status, 403);
  assert.deepEqual((await post('/auth/linked', {}, a.session)).body.linked, []);
});

test('super admin resets an owner password; the wrong-try lock ends with it', async () => {
  await db.commit([
    { set: 'businesses/R1', data: { name: 'Forgot', companyCode: 'FORGOT1', ownerUser: 'forgetful' } },
    { set: 'businesses/R1/private/secrets', data: { ownerPass: await hashSecret('lost-pw') } },
  ]);
  for (let i = 0; i < 10; i++) await post('/auth/owner', { username: 'forgetful', password: 'guess' + i });
  assert.equal((await post('/auth/owner', { username: 'forgetful', password: 'lost-pw' })).status, 429);
  const own = (await post('/auth/owner', { username: 'rahul', password: 'shop@123' })).body.session;
  assert.equal((await post('/auth/sa-owner-password', { bizId: 'R1', password: 'fresh-pw' }, own)).status, 401);
  const sa = (await post('/auth/superadmin', { password: 'super-pass' })).body.session;
  assert.equal((await post('/auth/sa-owner-password', { bizId: 'R1', password: 'x' }, sa)).status, 400);
  assert.equal((await post('/auth/sa-owner-password', { bizId: 'NOPE', password: 'fresh-pw' }, sa)).status, 404);
  const r = await post('/auth/sa-owner-password', { bizId: 'R1', password: 'fresh-pw' }, sa);
  assert.equal(r.status, 200);
  assert.equal(r.body.username, 'forgetful');
  assert.equal((await post('/auth/owner', { username: 'forgetful', password: 'lost-pw' })).status, 401);
  assert.equal((await post('/auth/owner', { username: 'forgetful', password: 'fresh-pw' })).status, 200);
});
