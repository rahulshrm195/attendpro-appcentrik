// AttendPro API client for the MCP server. Talks to the AttendPro Worker
// (attendpro-api…workers.dev) with a bot key made in the app:
// Settings → AI Assistant Access. The key only reaches its own business.

export const DEFAULT_API = 'https://attendpro-api.rahulshrm195.workers.dev';

export class AccessError extends Error {}
export class ApiError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

const KEY_RE = /^apb\.([A-Za-z0-9_-]{1,128})\.([A-Za-z0-9]{32,64})$/;

export function config(env = process.env) {
  const key = (env.ATTENDPRO_KEY || '').trim();
  if (!key) throw new AccessError('ATTENDPRO_KEY is not set. Make a bot key in AttendPro → Settings → AI Assistant Access.');
  const m = KEY_RE.exec(key);
  const biz = m ? m[1] : (env.ATTENDPRO_BIZ || '').trim();
  if (!biz) throw new AccessError('ATTENDPRO_KEY doesn\'t look like a bot key (it starts with "apb."). Copy it again from AttendPro → Settings → AI Assistant Access.');
  return { api: (env.ATTENDPRO_API || DEFAULT_API).replace(/\/+$/, ''), key, biz };
}

export function client(cfg, fetchFn = fetch) {
  async function req(method, path, body, { raw = false } = {}) {
    let res;
    try {
      res = await fetchFn(cfg.api + path, {
        method,
        headers: { Authorization: 'Bearer ' + cfg.key, ...(body ? { 'Content-Type': 'application/json' } : {}) },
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
  const b = (p) => `/biz/${encodeURIComponent(cfg.biz)}${p}`;
  return {
    biz: cfg.biz,
    me: () => req('GET', '/me'),
    staff: () => req('GET', b('/staff')).then((r) => r.staff),
    today: (date) => req('GET', b('/today' + (date ? '?date=' + date : ''))),
    requests: (status) => req('GET', b('/requests?status=' + encodeURIComponent(status || 'pending'))),
    month: (month, { staffId, flagged } = {}) => {
      const q = new URLSearchParams();
      if (staffId) q.set('staffId', staffId);
      if (flagged) q.set('flagged', '1');
      return req('GET', b(`/attendance/${month}${q.size ? '?' + q : ''}`));
    },
    record: (date, staffId) => req('GET', b(`/attendance/${date}/${staffId}`)),
    editSession: (date, staffId, body) => req('PATCH', b(`/attendance/${date}/${staffId}`), body),
    deleteSession: (date, staffId, index) => req('DELETE', b(`/attendance/${date}/${staffId}/session/${index}`)),
    autofix: (month, body) => req('POST', b(`/attendance/${month}/autofix`), body),
    payrollAll: (month) => req('GET', b(`/payroll/${month}`)),
    payroll: (month, staffId, { incentive, advanceRecover } = {}) => {
      const q = new URLSearchParams();
      if (incentive != null) q.set('incentive', String(incentive));
      if (advanceRecover != null) q.set('advanceRecover', String(advanceRecover));
      return req('GET', b(`/payroll/${month}/${staffId}${q.size ? '?' + q : ''}`));
    },
    slip: (month, staffId) => req('GET', b(staffId ? `/payroll/${month}/${staffId}/slip` : `/payroll/${month}/slips`), null, { raw: true }),
    advance: (body) => req('POST', b('/advance'), body),
  };
}
