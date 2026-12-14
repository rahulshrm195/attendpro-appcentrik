// AttendPro API client for the MCP server. Talks to the AttendPro Worker
// (attendpro-api…workers.dev) with a bot login (email + password, like the LathePro and
// orders bots) made in the app: Settings → AI Assistant Access → Create bot login.
// It only reaches its own business. Older bot keys (ATTENDPRO_KEY) still work.

export const DEFAULT_API = 'https://attendpro-api.rahulshrm195.workers.dev';

export class AccessError extends Error {}
export class ApiError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

const KEY_RE = /^apb\.([A-Za-z0-9_-]{1,128})\.([A-Za-z0-9]{32,64})$/;
const WHERE = 'AttendPro → Settings → AI Assistant Access';

export function config(env = process.env) {
  const api = (env.ATTENDPRO_API || DEFAULT_API).replace(/\/+$/, '');
  const email = (env.ATTENDPRO_EMAIL || '').trim().toLowerCase();
  const password = env.ATTENDPRO_PASSWORD || '';
  if (email || password) {
    if (!email || !password) throw new AccessError(`ATTENDPRO_EMAIL and ATTENDPRO_PASSWORD must both be set (the bot login from ${WHERE}).`);
    return { api, email, auth: 'Basic ' + Buffer.from(`${email}:${password}`).toString('base64'), biz: null };
  }
  const key = (env.ATTENDPRO_KEY || '').trim();
  if (!key) throw new AccessError(`ATTENDPRO_EMAIL and ATTENDPRO_PASSWORD are not set. Make a bot login in ${WHERE}.`);
  const m = KEY_RE.exec(key);
  const biz = m ? m[1] : (env.ATTENDPRO_BIZ || '').trim();
  if (!biz) throw new AccessError(`ATTENDPRO_KEY doesn't look like a bot key (it starts with "apb."). Make a bot login in ${WHERE} instead.`);
  return { api, auth: 'Bearer ' + key, biz };
}

export function client(cfg, fetchFn = fetch) {
  async function req(method, path, body, { raw = false } = {}) {
    let res;
    try {
      res = await fetchFn(cfg.api + path, {
        method,
        headers: { Authorization: cfg.auth, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (e) {
      throw new ApiError(0, 'network', `Can't reach the AttendPro server (${e.cause?.code || e.message}). Check the internet connection.`);
    }
    if (raw && res.ok) return res.text();
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* not JSON */ }
    if (!res.ok) {
      const err = data && data.error ? data.error : { code: 'http_' + res.status, message: text.slice(0, 200) || res.statusText };
      if (res.status === 401 || res.status === 403) throw new AccessError(err.message);
      throw new ApiError(res.status, err.code, err.message);
    }
    return data;
  }
  // A bot login doesn't name its business; /me says which one (asked once).
  let bizP = cfg.biz ? Promise.resolve(cfg.biz) : null;
  const biz = () => (bizP ||= req('GET', '/me').then((me) => {
    if (me.role !== 'bot' || !me.business) throw new AccessError(`This login is not a bot login. Make one in ${WHERE}.`);
    return me.business.id;
  }).catch((e) => { bizP = null; throw e; }));
  const reqB = async (method, p, body, opts) => req(method, `/biz/${encodeURIComponent(await biz())}${p}`, body, opts);
  return {
    me: () => req('GET', '/me'),
    staff: () => reqB('GET', '/staff').then((r) => r.staff),
    today: (date) => reqB('GET', '/today' + (date ? '?date=' + date : '')),
    requests: (status) => reqB('GET', '/requests?status=' + encodeURIComponent(status || 'pending')),
    month: (month, { staffId, flagged } = {}) => {
      const q = new URLSearchParams();
      if (staffId) q.set('staffId', staffId);
      if (flagged) q.set('flagged', '1');
      return reqB('GET', `/attendance/${month}${q.size ? '?' + q : ''}`);
    },
    record: (date, staffId) => reqB('GET', `/attendance/${date}/${staffId}`),
    editSession: (date, staffId, body) => reqB('PATCH', `/attendance/${date}/${staffId}`, body),
    deleteSession: (date, staffId, index) => reqB('DELETE', `/attendance/${date}/${staffId}/session/${index}`),
    autofix: (month, body) => reqB('POST', `/attendance/${month}/autofix`, body),
    payrollAll: (month) => reqB('GET', `/payroll/${month}`),
    payroll: (month, staffId, { incentive, advanceRecover } = {}) => {
      const q = new URLSearchParams();
      if (incentive != null) q.set('incentive', String(incentive));
      if (advanceRecover != null) q.set('advanceRecover', String(advanceRecover));
      return reqB('GET', `/payroll/${month}/${staffId}${q.size ? '?' + q : ''}`);
    },
    slip: (month, staffId) => reqB('GET', staffId ? `/payroll/${month}/${staffId}/slip` : `/payroll/${month}/slips`, null, { raw: true }),
    advance: (body) => reqB('POST', '/advance', body),
  };
}
