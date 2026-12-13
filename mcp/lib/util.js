// Helpers for the AttendPro MCP server: staff lookup by name, time and date parsing.

const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();

/** Find one staff member by id, full name, first name or part of the name. */
export function findStaff(list, ref) {
  const r = norm(ref);
  if (!r) throw new Error('Say which staff member (name).');
  const byId = list.find((s) => s.id === ref);
  if (byId) return byId;
  const tiers = [
    (s) => norm(s.name) === r,
    (s) => norm(s.username) === r,
    (s) => norm(s.name).split(' ')[0] === r,
    (s) => norm(s.name).startsWith(r),
    (s) => norm(s.name).includes(r),
  ];
  for (const t of tiers) {
    const hits = list.filter(t);
    const active = hits.filter((s) => s.active !== false);
    const pick = active.length ? active : hits;
    if (pick.length === 1) return pick[0];
    if (pick.length > 1) throw new Error(`"${ref}" matches ${pick.map((s) => s.name).join(', ')}. Use the full name.`);
  }
  throw new Error(`No staff member called "${ref}". Staff: ${list.filter((s) => s.active !== false).map((s) => s.name).join(', ')}.`);
}

/** "9:30 pm", "9.30pm", "21:30", "9 am", "0930" → "21:30" (24-hour HH:MM). */
export function toHHMM(t) {
  const s = String(t || '').trim().toLowerCase().replace(/\s+/g, '')
    .replace(/a\.?m\.?$/, 'am').replace(/p\.?m\.?$/, 'pm');
  const m = /^(\d{1,2})(?:[:.]?(\d{2}))?(am|pm)?$/.exec(s);
  if (!m) throw new Error(`Can't read the time "${t}". Use e.g. "9:30 am" or "21:30".`);
  let h = Number(m[1]);
  const min = m[2] ? Number(m[2]) : 0;
  const ap = m[3] && m[3][0];
  if (min > 59) throw new Error(`Can't read the time "${t}".`);
  if (ap) {
    if (h < 1 || h > 12) throw new Error(`Can't read the time "${t}".`);
    if (ap === 'p' && h !== 12) h += 12;
    if (ap === 'a' && h === 12) h = 0;
  } else if (h > 23) throw new Error(`Can't read the time "${t}".`);
  return String(h).padStart(2, '0') + ':' + String(min).padStart(2, '0');
}

export function hhmm12(hhmm) {
  if (!hhmm) return '';
  const [h, m] = hhmm.split(':').map(Number);
  return (h % 12 || 12) + ':' + String(m).padStart(2, '0') + ' ' + (h >= 12 ? 'PM' : 'AM');
}

export function todayIST(now = new Date()) {
  return new Date(now.getTime() + 330 * 60000).toISOString().slice(0, 10);
}
export const thisMonth = (now) => todayIST(now).slice(0, 7);

export const inr = (n) => '₹' + Math.round(Number(n) || 0).toLocaleString('en-IN');

export function fileSafe(s) {
  return String(s || '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'file';
}
