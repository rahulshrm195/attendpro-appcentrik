// AttendPro logins, checked by the API instead of on the phone (security fix, step 1).
//
// Every route here answers the app in the browser (CORS) and needs no API key:
//   POST /auth/login       {id, password, bizId?, as?}         → ONE sign-in for everyone (v1.37.0): the
//        Login ID + password says who it is — owner (owner username + password), team member
//        (HR, accountant, manager: their login ID + password), staff (username + 4-digit PIN) or the
//        shop kiosk (company code + kiosk PIN). Login ID "superadmin" + the super admin password →
//        the super admin (the ID is reserved: no owner or team login can take it).
//        If it fits in more than one place (rare), the answer is
//        409 {error:{code:'choose'}, choices:[{bizId, name, as}]}: send again with that bizId and as.
//   (The older /auth/owner, /auth/staff, /auth/kiosk stay for app versions before v1.37.0.)
//   POST /auth/company     {companyCode}                       → the shop's public details
//   POST /auth/owner       {username, password, bizId?}        → owner login
//   POST /auth/staff       {companyCode|bizId, username, pin}  → staff login
//   POST /auth/kiosk       {companyCode, pin}                  → shop kiosk login
//   POST /auth/superadmin  {password}                          → super admin login
//   POST /auth/verify-pin  {staffId, pin}   (kiosk/owner session) → a staff PIN is right
//   POST /auth/kiosk-exit  {pin}            (kiosk session)       → the kiosk PIN is right
//   POST /auth/register    {name, location?, punchInTime?, username, password, companyCode}
//                                                            → a new shop + its owner login
//   POST /auth/set-password  {password}            (owner session) → new owner password (signed in, so
//                                                    the old one isn't asked: an owner who forgot it can reset it)
//   POST /auth/set-kiosk-pin {pin}                 (owner session) → set the kiosk PIN
//   POST /auth/set-staff-pin {staffId, pin}        (owner session) → set a staff member's PIN
//   POST /auth/sa-owner-password {bizId, password} (super admin session) → reset a shop's owner password
//   POST /auth/sa-set-password {password}           (super admin session) → new super admin password (min 8)
//   Forgot it? In the Firebase console put the new one in meta/superadmin_config {password}: the cron's
//   migrateSecrets() hashes it within 5 minutes, deletes the plain text and ends any wrong-try lock.
// Linked shops (one owner, several businesses, e.g. Amar Furniture + SR Shoes): linked once with the
// other shop's owner login, then any sign-in to one of them can switch to the others without a password.
// Stored only where the API reads it: businesses/{biz}/private/links {bizIds: [the other linked shops]}.
//   POST /auth/link    {username, password}  (owner session) → link the shop with that owner login
//   POST /auth/unlink  {bizId}               (owner session) → unlink that shop
//   POST /auth/linked  {}                    (owner session) → {linked: [{id, name, location}]}
//   POST /auth/switch  {bizId}               (owner session) → signed in as the owner of that linked shop
// Owner logins and /auth/switch also answer {linked: [...]}.
// Team logins (HR, accountant, manager…), made by the owner in Settings → Team Logins:
//   businesses/{biz}/team/{tid} {name, username, role, perms, active}, password hash at
//   businesses/{biz}/team_secrets/{tid} {pass}. perms ⊂ TEAM_PERMS; viewing attendance is always allowed.
//   Signed in as {role:'team', biz, tid}; what they may do is read from the team document each time.
//   POST /auth/team-save   {id?, name, username, role, perms, active, password?} (owner) → {id}
//   POST /auth/team-delete {id}                                                  (owner)
// Passwords and PINs are stored only as PBKDF2 hashes (step 3), in documents no phone
// can read: businesses/{biz}/private/secrets {ownerPass, kioskPin, kioskPinLength},
// businesses/{biz}/staff_secrets/{sid} {pin}, meta_private/superadmin {password}.
// migrateSecrets() (every 5 minutes, from the cron) hashes any plain text left behind.
// A login answers {token, session, role, ...}:
//   token   — a Firebase custom token: the app signs in to Firebase with it, and the
//             database rules (step 4) let it reach only its own shop, per role.
//   session — "aps.<payload>.<hmac>", 180 days, for the API's own checks (verify-pin …).
// Passwords and PINs: read from businesses/{biz}/private/secrets and
// businesses/{biz}/staff_secrets/{sid} (hashed, step 3) when there, else from the old
// plain-text fields. Wrong guesses are limited per account (auth_limits/{hash}).

import { createFirestore } from './firestore.js';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Max-Age': '86400',
};
const MAX_FAILS = 10;               // wrong tries per account …
const LOCK_SECS = 15 * 60;          // … then wait this long
const SESSION_SECS = 180 * 24 * 3600; // kiosks stay signed in for months; signing out ends it
const TOKEN_AUD = 'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit';

export class AuthError extends Error {
  constructor(status, code, message, extra) { super(message); this.status = status; this.code = code; this.extra = extra; }
}
// What a team login can be allowed to do (besides viewing attendance), in the order the app shows them
export const TEAM_PERMS = ['punches', 'leave', 'staff', 'payroll', 'advances', 'bank', 'salary'];
const reply = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
});
const wrong = (what) => new AuthError(401, 'wrong_login', what);

export async function handleAuth(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  try {
    if (request.method !== 'POST') throw new AuthError(405, 'method_not_allowed', 'POST only');
    const path = new URL(request.url).pathname.replace(/\/+$/, '');
    const fn = ROUTES[path];
    if (!fn) throw new AuthError(404, 'not_found', 'No such endpoint');
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new AuthError(400, 'bad_request', 'Body must be a JSON object');
    const ctx = { env, request, body, db: createFirestore(env) };
    return reply(await fn(ctx));
  } catch (e) {
    if (e instanceof AuthError) return reply({ error: { code: e.code, message: e.message }, ...(e.extra || {}) }, e.status);
    console.error('auth', e);
    return reply({ error: { code: 'internal', message: 'Internal error' } }, 500);
  }
}

const ROUTES = {
  '/auth/login': login,
  '/auth/team-save': teamSave,
  '/auth/team-delete': teamDelete,
  '/auth/company': company,
  '/auth/owner': ownerLogin,
  '/auth/staff': staffLogin,
  '/auth/kiosk': kioskLogin,
  '/auth/superadmin': superadminLogin,
  '/auth/verify-pin': verifyPin,
  '/auth/kiosk-exit': kioskExit,
  '/auth/register': register,
  '/auth/set-password': setPassword,
  '/auth/set-kiosk-pin': setKioskPin,
  '/auth/set-staff-pin': setStaffPin,
  '/auth/sa-owner-password': saOwnerPassword,
  '/auth/sa-set-password': saSetPassword,
  '/auth/link': linkShop,
  '/auth/unlink': unlinkShop,
  '/auth/linked': linkedList,
  '/auth/switch': switchShop,
};

// ── Routes ──

async function company(ctx) {
  const b = await bizByCode(ctx, str(ctx.body.companyCode, 'companyCode'));
  if (!b) throw new AuthError(404, 'not_found', 'Company code not found — check with your employer');
  return { business: publicBiz(b) };
}

// ── One sign-in for everyone ──
async function login(ctx) {
  const lid = str(ctx.body.id, 'Login ID').toLowerCase();
  const password = str(ctx.body.password, 'password', false);
  const onlyBiz = ctx.body.bizId != null ? id(ctx.body.bizId) : null;
  const onlyAs = typeof ctx.body.as === 'string' ? ctx.body.as : null;
  const key = 'login:' + lid;
  await checkLimit(ctx, key);
  if (lid === SUPERADMIN_ID) {
    if (!await superadminMatches(ctx, password)) { await fail(ctx, key); throw wrong('Login ID or password incorrect'); }
    await clearLimit(ctx, key);
    return grant(ctx, { role: 'superadmin' }, {});
  }
  const shops = (await ctx.db.list('businesses')).filter((b) => !onlyBiz || b.id === onlyBiz);
  const found = (await Promise.all(shops.map((b) => matchesIn(ctx, b, lid, password)))).flat()
    .filter((m) => !onlyAs || m.as === onlyAs);
  if (!found.length) {
    await fail(ctx, key);
    throw wrong('Login ID or password incorrect');
  }
  await clearLimit(ctx, key);
  const live = found.filter((m) => !m.b.data.archived);
  if (!live.length) notArchived(found[0].b);
  if (live.length > 1) {
    throw new AuthError(409, 'choose', 'This login works in more than one place — choose one',
      { choices: live.map((m) => ({ bizId: m.b.id, name: m.b.data.name || '', as: m.as })) });
  }
  return grantMatch(ctx, live[0]);
}

// Every way this Login ID + password signs in to shop b
async function matchesIn(ctx, b, lid, password) {
  const out = [];
  const isOwner = low(b.data.ownerUser) === lid, isKiosk = low(b.data.companyCode) === lid;
  if (isOwner || isKiosk) {
    const sec = await privateSecrets(ctx, b.id);
    if (isOwner && await secretMatches(password, sec.ownerPass, b.data.ownerPass)) out.push({ as: 'owner', b });
    if (isKiosk && await secretMatches(password, sec.kioskPin, b.data.kioskPin)) out.push({ as: 'kiosk', b });
  }
  const [team, staff] = await Promise.all([
    ctx.db.list(`businesses/${b.id}/team`, [['username', '==', lid]]),
    ctx.db.list(`businesses/${b.id}/staff`),
  ]);
  for (const t of team) {
    if (t.data.active === false) continue;
    const sec = await ctx.db.get(`businesses/${b.id}/team_secrets/${t.id}`);
    if (await secretMatches(password, sec && sec.data.pass)) out.push({ as: 'team', b, t });
  }
  for (const st of staff) {
    if (low(st.data.username) === lid && st.data.active && await staffPinMatches(ctx, b.id, st, password)) out.push({ as: 'staff', b, s: st });
  }
  return out;
}

async function grantMatch(ctx, m) {
  const business = publicBiz(m.b);
  if (m.as === 'owner') return grant(ctx, { role: 'owner', biz: m.b.id }, { business, linked: await linkedShops(ctx, m.b.id) });
  if (m.as === 'team') return grant(ctx, { role: 'team', biz: m.b.id, tid: m.t.id }, { business, team: teamOut(m.t) });
  if (m.as === 'staff') return grant(ctx, { role: 'staff', biz: m.b.id, sid: m.s.id }, { business, staffId: m.s.id });
  const sec = await privateSecrets(ctx, m.b.id);
  return grant(ctx, { role: 'kiosk', biz: m.b.id },
    { business, kioskPinLength: sec.kioskPinLength || String(m.b.data.kioskPin || '').length || 4 });
}
const teamOut = (t) => ({ id: t.id, name: t.data.name || '', username: t.data.username || '', role: t.data.role || '', perms: t.data.perms || [] });

async function ownerLogin(ctx) {
  const username = str(ctx.body.username, 'username').toLowerCase();
  const password = str(ctx.body.password, 'password', false);
  const b = await ownerShop(ctx, username, password, ctx.body.bizId);
  notArchived(b);
  return grant(ctx, { role: 'owner', biz: b.id }, { business: publicBiz(b), linked: await linkedShops(ctx, b.id) });
}

// The shop whose owner login this is (wrong tries counted per username), else 401
async function ownerShop(ctx, username, password, bizId) {
  const key = 'owner:' + username;
  await checkLimit(ctx, key);
  let list;
  if (bizId != null) {
    const b = await ctx.db.get(`businesses/${id(bizId)}`);
    list = b ? [b] : [];
  } else {
    list = await ctx.db.list('businesses'); // a handful of shops: compare without case below
  }
  for (const b of list) {
    if (String(b.data.ownerUser || '').toLowerCase() !== username) continue;
    const secrets = await privateSecrets(ctx, b.id);
    if (await secretMatches(password, secrets.ownerPass, b.data.ownerPass)) {
      await clearLimit(ctx, key);
      return b;
    }
  }
  await fail(ctx, key);
  throw wrong('Username or password incorrect');
}

async function staffLogin(ctx) {
  const username = str(ctx.body.username, 'username').toLowerCase();
  const pin = str(ctx.body.pin, 'pin', false);
  const b = ctx.body.bizId != null ? await ctx.db.get(`businesses/${id(ctx.body.bizId)}`)
    : await bizByCode(ctx, str(ctx.body.companyCode, 'companyCode'));
  if (!b) throw new AuthError(404, 'not_found', 'Company code not found — check with your employer');
  notArchived(b);
  const key = `staff:${b.id}:${username}`;
  await checkLimit(ctx, key);
  const staff = (await ctx.db.list(`businesses/${b.id}/staff`))
    .find((s) => String(s.data.username || '').toLowerCase() === username && s.data.active);
  if (staff && await staffPinMatches(ctx, b.id, staff, pin)) {
    await clearLimit(ctx, key);
    return grant(ctx, { role: 'staff', biz: b.id, sid: staff.id }, { business: publicBiz(b), staffId: staff.id });
  }
  await fail(ctx, key);
  throw wrong(staff ? 'Wrong PIN' : 'Username not found');
}

async function kioskLogin(ctx) {
  const b = await bizByCode(ctx, str(ctx.body.companyCode, 'companyCode'));
  if (!b) throw new AuthError(404, 'not_found', 'Company code not found');
  notArchived(b);
  const pin = str(ctx.body.pin, 'pin', false);
  const key = 'kiosk:' + b.id;
  await checkLimit(ctx, key);
  const secrets = await privateSecrets(ctx, b.id);
  if (!secrets.kioskPin && !b.data.kioskPin) throw new AuthError(409, 'not_set', 'Kiosk PIN not set — ask the owner to set it in Settings');
  if (await secretMatches(pin, secrets.kioskPin, b.data.kioskPin)) {
    await clearLimit(ctx, key);
    // The exit keypad needs the PIN's length (not the PIN)
    const len = secrets.kioskPinLength || String(b.data.kioskPin || '').length || 4;
    return grant(ctx, { role: 'kiosk', biz: b.id }, { business: publicBiz(b), kioskPinLength: len });
  }
  await fail(ctx, key);
  throw wrong('Wrong Kiosk PIN');
}

const SUPERADMIN_ID = 'superadmin';
async function superadminMatches(ctx, password) {
  const cfg = await ctx.db.get('meta/superadmin_config');
  const sec = await ctx.db.get('meta_private/superadmin');
  if (!cfg && !sec) throw new AuthError(409, 'not_set', 'Super admin not configured');
  return secretMatches(password, sec && sec.data.password, cfg && cfg.data.password);
}

async function superadminLogin(ctx) {
  const password = str(ctx.body.password, 'password', false);
  const key = 'superadmin';
  await checkLimit(ctx, key);
  if (await superadminMatches(ctx, password)) {
    await clearLimit(ctx, key);
    return grant(ctx, { role: 'superadmin' }, {});
  }
  await fail(ctx, key);
  throw wrong('Wrong password');
}

// The kiosk (or the owner's phone) checks a staff member's PIN before a punch / leave form
async function verifyPin(ctx) {
  const s = await sessionFrom(ctx, ['kiosk', 'owner']);
  const sid = id(ctx.body.staffId);
  const pin = str(ctx.body.pin, 'pin', false);
  const key = `pin:${s.biz}:${sid}`;
  await checkLimit(ctx, key);
  const staff = await ctx.db.get(`businesses/${s.biz}/staff/${sid}`);
  if (staff && staff.data.active !== false && await staffPinMatches(ctx, s.biz, staff, pin)) {
    await clearLimit(ctx, key);
    return { ok: true };
  }
  await fail(ctx, key);
  throw wrong('Wrong PIN. Try again.');
}

// Leaving kiosk mode needs the kiosk PIN
async function kioskExit(ctx) {
  const s = await sessionFrom(ctx, ['kiosk']);
  const pin = str(ctx.body.pin, 'pin', false);
  const key = 'kiosk:' + s.biz;
  await checkLimit(ctx, key);
  const b = await ctx.db.get(`businesses/${s.biz}`);
  const secrets = await privateSecrets(ctx, s.biz);
  if (b && await secretMatches(pin, secrets.kioskPin, b.data.kioskPin)) {
    await clearLimit(ctx, key);
    return { ok: true };
  }
  await fail(ctx, key);
  throw wrong('Wrong PIN');
}

// ── Changes (owner, signed in) ──

async function setPassword(ctx) {
  const s = await sessionFrom(ctx, ['owner']);
  const b = await ctx.db.get(`businesses/${s.biz}`);
  if (!b) throw new AuthError(404, 'not_found', 'Business not found');
  await saveOwnerPassword(ctx, b, str(ctx.body.password, 'password', false));
  return { ok: true };
}

// Super admin: a new password for an owner who forgot theirs (nobody can read the old one)
async function saOwnerPassword(ctx) {
  await sessionFrom(ctx, ['superadmin']);
  const b = await ctx.db.get(`businesses/${id(ctx.body.bizId)}`);
  if (!b) throw new AuthError(404, 'not_found', 'Business not found');
  await saveOwnerPassword(ctx, b, str(ctx.body.password, 'password', false));
  return { ok: true, username: b.data.ownerUser || '' };
}

// Super admin, signed in: a new super admin password (the old one isn't asked)
async function saSetPassword(ctx) {
  await sessionFrom(ctx, ['superadmin']);
  const password = str(ctx.body.password, 'password', false);
  if (password.length < 8) throw new AuthError(400, 'bad_request', 'Super admin password must be at least 8 characters');
  await ctx.db.commit([
    { set: 'meta_private/superadmin', data: { password: await hashSecret(password) }, merge: true },
    { set: 'meta/superadmin_config', data: {}, remove: ['password'] },
  ]);
  await clearSuperadminLocks(ctx);
  return { ok: true };
}
async function clearSuperadminLocks(ctx) {
  await clearLimit(ctx, 'superadmin');
  await clearLimit(ctx, 'login:' + SUPERADMIN_ID);
}

async function saveOwnerPassword(ctx, b, password) {
  if (password.length < 4) throw new AuthError(400, 'bad_request', 'Password must be at least 4 characters');
  await ctx.db.commit([
    { set: `businesses/${b.id}/private/secrets`, data: { ownerPass: await hashSecret(password) }, merge: true },
    { set: `businesses/${b.id}`, data: {}, remove: ['ownerPass'] },
  ]);
  // A lock from wrong tries ends with the new password
  await clearLimit(ctx, 'owner:' + low(b.data.ownerUser));
  await clearLimit(ctx, 'login:' + low(b.data.ownerUser));
}

async function setKioskPin(ctx) {
  const s = await sessionFrom(ctx, ['owner']);
  const pin = str(ctx.body.pin, 'pin', false);
  if (!/^\d{4,6}$/.test(pin)) throw new AuthError(400, 'bad_request', 'Kiosk PIN must be 4–6 digits');
  await ctx.db.commit([
    { set: `businesses/${s.biz}/private/secrets`, data: { kioskPin: await hashSecret(pin), kioskPinLength: pin.length }, merge: true },
    { set: `businesses/${s.biz}`, data: { kioskPinSet: true }, remove: ['kioskPin'] },
  ]);
  return { ok: true };
}

async function setStaffPin(ctx) {
  const s = await sessionWith(ctx, 'staff');
  const sid = id(ctx.body.staffId);
  const pin = str(ctx.body.pin, 'pin', false);
  if (!/^\d{4}$/.test(pin)) throw new AuthError(400, 'bad_request', 'PIN must be 4 digits');
  if (!await ctx.db.get(`businesses/${s.biz}/staff/${sid}`)) throw new AuthError(404, 'not_found', 'Staff member not found');
  await ctx.db.commit([
    { set: `businesses/${s.biz}/staff_secrets/${sid}`, data: { pin: await hashSecret(pin) } },
    { set: `businesses/${s.biz}/staff/${sid}`, data: {}, remove: ['pin'] },
  ]);
  return { ok: true };
}

// ── Team logins (owner only) ──

async function teamSave(ctx) {
  const s = await sessionFrom(ctx, ['owner']);
  const b = ctx.body;
  const tid = b.id != null && b.id !== '' ? id(b.id) : null;
  const existing = tid ? await ctx.db.get(`businesses/${s.biz}/team/${tid}`) : null;
  if (tid && !existing) throw new AuthError(404, 'not_found', 'Team login not found');
  const name = str(b.name, 'Name').slice(0, 60);
  const username = str(b.username, 'Login ID').toLowerCase();
  if (!/^[a-z0-9._-]{2,40}$/.test(username)) throw new AuthError(400, 'bad_request', 'Login ID: 2–40 letters, numbers, . _ or -');
  const password = b.password == null || b.password === '' ? null : str(b.password, 'password', false);
  if (!existing && !password) throw new AuthError(400, 'bad_request', 'Set a password for the new login');
  if (password && password.length < 6) throw new AuthError(400, 'bad_request', 'Password must be at least 6 characters');
  if (!existing || existing.data.username !== username) await loginIdFree(ctx, username, s.biz);
  const tidNew = tid || 'tm_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const data = {
    name, username,
    role: typeof b.role === 'string' ? b.role.trim().slice(0, 30) : '',
    perms: Array.isArray(b.perms) ? TEAM_PERMS.filter((p) => b.perms.includes(p)) : [],
    active: b.active !== false,
    updatedAt: new Date().toISOString(),
  };
  if (!existing) data.createdAt = data.updatedAt;
  const writes = [{ set: `businesses/${s.biz}/team/${tidNew}`, data, merge: true }];
  if (password) writes.push({ set: `businesses/${s.biz}/team_secrets/${tidNew}`, data: { pass: await hashSecret(password) } });
  await ctx.db.commit(writes);
  if (password) await clearLimit(ctx, 'login:' + username);
  return { id: tidNew };
}

async function teamDelete(ctx) {
  const s = await sessionFrom(ctx, ['owner']);
  const tid = id(ctx.body.id);
  await ctx.db.commit([{ delete: `businesses/${s.biz}/team/${tid}` }, { delete: `businesses/${s.biz}/team_secrets/${tid}` }]);
  return { ok: true };
}

// A team Login ID can't be any shop's owner username, company code or team login, nor a staff username here
async function loginIdFree(ctx, username, biz) {
  const taken = new AuthError(409, 'taken', 'That login ID is already used — pick another');
  if (username === SUPERADMIN_ID) throw taken;
  for (const x of await ctx.db.list('businesses')) {
    if (low(x.data.ownerUser) === username || low(x.data.companyCode) === username) throw taken;
    if ((await ctx.db.list(`businesses/${x.id}/team`, [['username', '==', username]])).length) throw taken;
  }
  if ((await ctx.db.list(`businesses/${biz}/staff`)).some((st) => low(st.data.username) === username)) throw taken;
}

// The owner, or a team login that has this permission (read fresh, so a change applies at once)
async function sessionWith(ctx, perm) {
  const s = await sessionFrom(ctx, ['owner', 'team']);
  if (s.role === 'team') {
    const t = await ctx.db.get(`businesses/${s.biz}/team/${s.tid}`);
    if (!t || t.data.active === false) throw new AuthError(401, 'unauthorized', 'Please sign in again');
    if (!(t.data.perms || []).includes(perm)) throw new AuthError(403, 'forbidden', 'Your login is not allowed to do this — ask the owner');
  }
  return s;
}

// ── Linked shops ──

async function linkShop(ctx) {
  const s = await sessionFrom(ctx, ['owner']);
  const username = str(ctx.body.username, 'username').toLowerCase();
  const other = await ownerShop(ctx, username, str(ctx.body.password, 'password', false));
  notArchived(other);
  if (other.id === s.biz) throw new AuthError(400, 'same_business', 'That is this business — enter the other business\'s owner login');
  // Both shops' groups become one: every shop in it lists all the others
  const group = [...new Set([s.biz, ...await linksOf(ctx, s.biz), other.id, ...await linksOf(ctx, other.id)])];
  await ctx.db.commit(group.map((x) => ({ set: `businesses/${x}/private/links`, data: { bizIds: group.filter((y) => y !== x) } })));
  return { linked: await linkedShops(ctx, s.biz) };
}

async function unlinkShop(ctx) {
  const s = await sessionFrom(ctx, ['owner']);
  const target = id(ctx.body.bizId);
  const group = [s.biz, ...await linksOf(ctx, s.biz)];
  if (target === s.biz || !group.includes(target)) throw new AuthError(404, 'not_found', 'That business is not linked');
  const rest = group.filter((x) => x !== target);
  await ctx.db.commit([
    ...rest.map((x) => ({ set: `businesses/${x}/private/links`, data: { bizIds: rest.filter((y) => y !== x) } })),
    { set: `businesses/${target}/private/links`, data: { bizIds: [] } },
  ]);
  return { linked: await linkedShops(ctx, s.biz) };
}

async function linkedList(ctx) {
  const s = await sessionFrom(ctx, ['owner']);
  return { linked: await linkedShops(ctx, s.biz) };
}

async function switchShop(ctx) {
  const s = await sessionFrom(ctx, ['owner']);
  const target = id(ctx.body.bizId);
  if (!(await linksOf(ctx, s.biz)).includes(target)) {
    throw new AuthError(403, 'not_linked', 'That business is not linked — sign in to it with its own owner login');
  }
  const b = await ctx.db.get(`businesses/${target}`);
  if (!b) throw new AuthError(404, 'not_found', 'Business not found');
  notArchived(b);
  return grant(ctx, { role: 'owner', biz: b.id }, { business: publicBiz(b), linked: await linkedShops(ctx, b.id) });
}

async function linksOf(ctx, biz) {
  const d = await ctx.db.get(`businesses/${biz}/private/links`);
  return d && Array.isArray(d.data.bizIds) ? d.data.bizIds.filter((x) => x !== biz) : [];
}
// The linked shops' names, for the switcher (archived ones left out)
async function linkedShops(ctx, biz) {
  const out = [];
  for (const x of await linksOf(ctx, biz)) {
    const b = await ctx.db.get(`businesses/${x}`);
    if (b && !b.data.archived) out.push({ id: b.id, name: b.data.name || '', location: b.data.location || '' });
  }
  return out;
}

// A new shop: the business, its settings and the owner's (hashed) password, then signed in
async function register(ctx) {
  const b = ctx.body;
  const name = str(b.name, 'name');
  const username = str(b.username, 'username').toLowerCase();
  const password = str(b.password, 'password', false);
  const code = str(b.companyCode, 'companyCode').toUpperCase().replace(/\s/g, '');
  const location = typeof b.location === 'string' ? b.location.trim().slice(0, 120) : '';
  const punchInTime = typeof b.punchInTime === 'string' && /^\d{2}:\d{2}$/.test(b.punchInTime) ? b.punchInTime : '10:00';
  if (name.length > 80) throw new AuthError(400, 'bad_request', 'Business name is too long');
  if (password.length < 4) throw new AuthError(400, 'bad_request', 'Password must be 4+ characters');
  if (!/^[A-Z0-9]{4,10}$/.test(code)) throw new AuthError(400, 'bad_request', 'Company code must be 4–10 letters or numbers');
  if (!/^[a-z0-9._-]{2,40}$/.test(username)) throw new AuthError(400, 'bad_request', 'Username: 2–40 letters, numbers, . _ or -');
  const all = await ctx.db.list('businesses');
  if (all.some((x) => String(x.data.companyCode || '').toUpperCase() === code)) throw new AuthError(409, 'taken', 'That company code is already used — pick another');
  if (username === SUPERADMIN_ID || all.some((x) => String(x.data.ownerUser || '').toLowerCase() === username)) throw new AuthError(409, 'taken', 'That owner username is already used — pick another');
  const bizId = 'biz_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
  const data = { name, location, ownerUser: username, companyCode: code, createdAt: new Date().toISOString() };
  await ctx.db.commit([
    { set: `businesses/${bizId}`, data, ifMissing: true },
    { set: `businesses/${bizId}/settings/main`, data: { punchInTime } },
    { set: `businesses/${bizId}/private/secrets`, data: { ownerPass: await hashSecret(password) } },
  ]);
  return grant(ctx, { role: 'owner', biz: bizId }, { business: publicBiz({ id: bizId, data }) });
}

// ── Scramble every password / PIN still in plain text, and delete the plain text ──
// Plain text written after a hash (an old app version changing a PIN) is the newer one, so it wins.
export async function migrateSecrets(db) {
  const report = { businesses: 0, owner: 0, kiosk: 0, staff: 0, superadmin: 0 };
  const sa = await db.get('meta/superadmin_config');
  if (sa && sa.data.password) {
    await db.commit([
      { set: 'meta_private/superadmin', data: { password: await hashSecret(sa.data.password) }, merge: true },
      { set: 'meta/superadmin_config', data: {}, remove: ['password'] },
    ]);
    await clearSuperadminLocks({ db }); // a new password set in the console ends a wrong-try lock
    report.superadmin++;
  }
  for (const b of await db.list('businesses')) {
    report.businesses++;
    const writes = [];
    const sec = {};
    if (b.data.ownerPass) { sec.ownerPass = await hashSecret(b.data.ownerPass); report.owner++; }
    if (b.data.kioskPin) { sec.kioskPin = await hashSecret(b.data.kioskPin); sec.kioskPinLength = String(b.data.kioskPin).length; report.kiosk++; }
    if (Object.keys(sec).length) {
      writes.push({ set: `businesses/${b.id}/private/secrets`, data: sec, merge: true });
      writes.push({ set: `businesses/${b.id}`, data: sec.kioskPin ? { kioskPinSet: true } : {},
        remove: ['ownerPass', 'kioskPin'].filter((k) => b.data[k] != null) });
    }
    for (const st of await db.list(`businesses/${b.id}/staff`)) {
      if (st.data.pin == null || st.data.pin === '') continue;
      writes.push({ set: `businesses/${b.id}/staff_secrets/${st.id}`, data: { pin: await hashSecret(st.data.pin) } });
      writes.push({ set: `businesses/${b.id}/staff/${st.id}`, data: {}, remove: ['pin'] });
      report.staff++;
    }
    for (let i = 0; i < writes.length; i += 400) await db.commit(writes.slice(i, i + 400));
  }
  return report;
}

// ── Helpers ──

const low = (x) => String(x || '').toLowerCase();
function str(v, name, trim = true) {
  if (typeof v !== 'string' && typeof v !== 'number') throw new AuthError(400, 'bad_request', name + ' is required');
  const s = trim ? String(v).trim() : String(v);
  if (!s || s.length > 200) throw new AuthError(400, 'bad_request', name + ' is required');
  return s;
}
function id(v) {
  const s = String(v == null ? '' : v);
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(s)) throw new AuthError(400, 'bad_request', 'Invalid id');
  return s;
}
function notArchived(b) {
  if (b.data.archived) throw new AuthError(403, 'archived', 'This company account has been deactivated. Contact AppCentrik support.');
}
async function bizByCode(ctx, code) {
  const c = code.toUpperCase();
  return (await ctx.db.list('businesses')).find((b) => String(b.data.companyCode || '').toUpperCase() === c) || null;
}
// What any phone may see about a shop: never passwords, PINs or the owner's username
const SECRET = /pass|pin|secret|token|key/i;
export function publicBiz(b) {
  const out = { id: b.id };
  for (const [k, v] of Object.entries(b.data)) if (!SECRET.test(k) && k !== 'ownerUser') out[k] = v;
  return out;
}
async function privateSecrets(ctx, biz) {
  const d = await ctx.db.get(`businesses/${biz}/private/secrets`);
  return d ? d.data : {};
}
async function staffPinMatches(ctx, biz, staff, pin) {
  const sec = await ctx.db.get(`businesses/${biz}/staff_secrets/${staff.id}`);
  return secretMatches(pin, sec && sec.data.pin, staff.data.pin);
}

// ── Passwords and PINs: hashed (PBKDF2-SHA256) when available, else the old plain text ──
const PBKDF2_ITER = 100000;
export async function hashSecret(plain, saltB64) {
  const salt = saltB64 ? b64d(saltB64) : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(String(plain)), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: PBKDF2_ITER }, key, 256);
  return `pbkdf2$${PBKDF2_ITER}$${b64e(salt)}$${b64e(new Uint8Array(bits))}`;
}
export async function secretMatches(plain, hashed, legacyPlain) {
  if (typeof hashed === 'string' && hashed.startsWith('pbkdf2$')) {
    const [, iter, salt, want] = hashed.split('$');
    if (+iter !== PBKDF2_ITER) {
      const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(String(plain)), 'PBKDF2', false, ['deriveBits']);
      const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: b64d(salt), iterations: +iter }, key, 256);
      return safeEqual(b64e(new Uint8Array(bits)), want);
    }
    return safeEqual((await hashSecret(plain, salt)).split('$')[3], want);
  }
  if (legacyPlain == null || legacyPlain === '') return false;
  return safeEqual(String(plain), String(legacyPlain));
}
async function safeEqual(a, b) {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([a, b].map((s) => crypto.subtle.digest('SHA-256', enc.encode(s))));
  const xa = new Uint8Array(x), ya = new Uint8Array(y);
  let diff = 0;
  for (let i = 0; i < xa.length; i++) diff |= xa[i] ^ ya[i];
  return diff === 0;
}

// ── Wrong-guess limit (per account), kept where only the API can see it ──
async function limitPath(key) { return 'auth_limits/' + await sha256Hex(key); }
async function checkLimit(ctx, key) {
  const d = await ctx.db.get(await limitPath(key));
  const now = Math.floor(Date.now() / 1000);
  if (d && d.data.until && d.data.until > now) {
    const mins = Math.ceil((d.data.until - now) / 60);
    throw new AuthError(429, 'too_many_tries', `Too many wrong tries. Try again in ${mins} minute${mins > 1 ? 's' : ''}.`);
  }
}
async function fail(ctx, key) {
  const path = await limitPath(key);
  const d = await ctx.db.get(path);
  const now = Math.floor(Date.now() / 1000);
  let fails = d && d.data.until && d.data.until <= now ? 0 : (d ? d.data.fails || 0 : 0);
  fails++;
  const data = { fails, last: now };
  if (fails >= MAX_FAILS) { data.until = now + LOCK_SECS; data.fails = 0; }
  await ctx.db.commit([{ set: path, data }]);
}
async function clearLimit(ctx, key) {
  const path = await limitPath(key);
  if (await ctx.db.get(path)) await ctx.db.commit([{ delete: path }]);
}

// ── What a login gives back: a Firebase custom token + an API session ──
async function grant(ctx, claims, extra) {
  const uid = claims.role === 'superadmin' ? 'superadmin'
    : claims.role === 'staff' ? `staff:${claims.biz}:${claims.sid}`
    : claims.role === 'team' ? `team:${claims.biz}:${claims.tid}` : `${claims.role}:${claims.biz}`;
  return {
    role: claims.role,
    token: await customToken(ctx.env, uid, claims),
    session: await makeSession(ctx.env, claims),
    ...extra,
  };
}

/** Firebase custom token (RS256, signed with the service account). */
export async function customToken(env, uid, claims) {
  const now = Math.floor(Date.now() / 1000);
  const enc = (o) => b64e(new TextEncoder().encode(JSON.stringify(o)));
  if (!env.FIREBASE_SERVICE_ACCOUNT) {
    // Local tests against the Firebase Auth emulator accept an unsigned token
    if (env.FIRESTORE_EMULATOR_HOST) {
      return enc({ alg: 'none', typ: 'JWT' }) + '.' + enc({ iss: 'emulator', sub: 'emulator', aud: TOKEN_AUD, iat: now, exp: now + 3600, uid, claims }) + '.';
    }
    throw new Error('FIREBASE_SERVICE_ACCOUNT secret is not set');
  }
  const sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT);
  const unsigned = enc({ alg: 'RS256', typ: 'JWT' }) + '.' +
    enc({ iss: sa.client_email, sub: sa.client_email, aud: TOKEN_AUD, iat: now, exp: now + 3600, uid, claims });
  const key = await crypto.subtle.importKey('pkcs8', pemToDer(sa.private_key), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned));
  return unsigned + '.' + b64e(new Uint8Array(sig));
}

// ── API session: aps.<payload>.<HMAC-SHA256 with the API_KEY secret> ──
async function hmacKey(env) {
  if (!env.API_KEY || env.API_KEY.length < 32) throw new Error('API_KEY secret is missing or shorter than 32 characters');
  return crypto.subtle.importKey('raw', new TextEncoder().encode('session:' + env.API_KEY), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
export async function makeSession(env, claims) {
  const payload = b64e(new TextEncoder().encode(JSON.stringify({ ...claims, exp: Math.floor(Date.now() / 1000) + SESSION_SECS })));
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(env), new TextEncoder().encode(payload));
  return `aps.${payload}.${b64e(new Uint8Array(sig))}`;
}
export async function readSession(env, token) {
  const m = /^aps\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(token || '');
  if (!m) return null;
  const ok = await crypto.subtle.verify('HMAC', await hmacKey(env), b64d(m[2]), new TextEncoder().encode(m[1]));
  if (!ok) return null;
  const s = JSON.parse(new TextDecoder().decode(b64d(m[1])));
  return s.exp > Math.floor(Date.now() / 1000) ? s : null;
}
async function sessionFrom(ctx, roles) {
  const m = /^Bearer (.+)$/.exec(ctx.request.headers.get('Authorization') || '');
  const s = m ? await readSession(ctx.env, m[1].trim()) : null;
  if (!s || !roles.includes(s.role)) throw new AuthError(401, 'unauthorized', 'Please sign in again');
  return s;
}

// ── Encoding ──
async function sha256Hex(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, '0')).join('');
}
function b64e(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64d(s) {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
function pemToDer(pem) {
  return b64d(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '').replace(/\+/g, '-').replace(/\//g, '_')).buffer;
}
