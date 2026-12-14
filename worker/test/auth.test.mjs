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
