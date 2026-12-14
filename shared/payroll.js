// AttendPro salary calculation — the ONE copy, used by both the app (index.html,
// computePayroll) and the API (worker/src/index.js, staffPayroll). Pure maths: no
// database, no clock, no globals. Each side loads the data and passes it in, so the
// app, the salary slip and the Hermes bot can never show different numbers.
// Change pay rules here only.

export function pad(n) { return n < 10 ? '0' + n : '' + n; }

export function defaultSalaryCfg() {
  return { base: 0, weeklyOff: -1, startTime: '10:00', endTime: '21:00', standardHours: 0, minHours: 1,
    otRateMode: 'none', otRate: 0, lateRule: 'fixed', lateAmount: 50, lateHalfAfter: 3, showWoPay: false };
}

export function calcAutoStdHoursFromCfg(cfg) {
  const s = (cfg.startTime || '10:00').split(':').map(Number);
  const e = (cfg.endTime || '21:00').split(':').map(Number);
  const mins = (e[0] * 60 + e[1]) - (s[0] * 60 + s[1]);
  return Math.max(1, Math.round(mins / 60 * 2) / 2);
}

export function parseTime12(t) {
  if (!t) return [0, 0];
  const p2 = t.match(/(\d+):(\d+)\s*(AM|PM)/i); if (!p2) return [0, 0];
  let h = parseInt(p2[1]), m = parseInt(p2[2]);
  if (p2[3].toUpperCase() === 'PM' && h !== 12) h += 12;
  if (p2[3].toUpperCase() === 'AM' && h === 12) h = 0;
  return [h, m];
}

// ── Salary history ──
// The salary_config doc holds the current settings, plus:
//   from:    'YYYY-MM' — first month the current settings apply (absent = all months)
//   history: [{from:'YYYY-MM'|null, ...settings}] — earlier settings, each used from its month
//            until the next one starts (from:null = from the beginning)
// salaryCfgFor() picks the settings for one month. Paid months use the copy saved with the payment.
export const SAL_KEYS = ['base', 'weeklyOff', 'startTime', 'endTime', 'standardHours', 'minHours', 'otRateMode',
  'otRate', 'showWoPay', 'lateRule', 'lateAmount', 'lateHalfAfter'];
export function salaryOnly(c) { const o = {}; SAL_KEYS.forEach((k) => { if (c && c[k] !== undefined) o[k] = c[k]; }); return o; }
export function salaryCfgFor(raw, mv) {
  raw = raw || defaultSalaryCfg();
  if (!raw.from || !mv || mv >= raw.from) return raw;
  const h = (raw.history || []).filter((e) => !e.from || e.from <= mv).sort((a, b) => (a.from || '').localeCompare(b.from || ''));
  const e = h.length ? h[h.length - 1] : (raw.history || []).slice().sort((a, b) => (a.from || '').localeCompare(b.from || ''))[0];
  return e ? Object.assign(defaultSalaryCfg(), salaryOnly(e)) : raw;
}

/** The settings a month is paid on: the copy saved with its payment, else the ones in force that month. */
export function cfgForMonth(rawCfg, mv, payRec) {
  return payRec && payRec.salaryCfg ? Object.assign(defaultSalaryCfg(), payRec.salaryCfg) : salaryCfgFor(rawCfg, mv);
}

/**
 * Salary for one staff member and one month.
 * @param {object} a
 * @param {string} a.sid
 * @param {object} a.staff        staff doc ({joiningDate})
 * @param {string} a.mv           'YYYY-MM'
 * @param {object} a.cfg          salary settings for this month (cfgForMonth)
 * @param {object|null} a.payRec  the payment doc if the month is paid
 * @param {{y,m,d}} a.today       today's date in the business time zone (m = 1-12)
 * @param {object} a.recs         {"<sid>_<YYYY-MM-DD>": attendance record} (this staff, this month)
 * @param {object} a.marks        {"<date>" | "<date>_<sid>": day mark} (this month)
 * @param {object} a.settings     business settings ({holidayPaid, weeklyOffPaid})
 * @param {number} a.ledgerBalance  current advance ledger balance
 * @param {Array}  a.advances     this staff's advance docs
 * @param {number} a.incentive
 * @param {number|null} a.advRecover  null = default (this month's advances, else all outstanding)
 */
export function calcPayroll(a) {
  const { sid, mv, recs, marks, today } = a;
  const staff = a.staff || {};
  const settings = a.settings || {};
  const payRec = a.payRec || null;
  const cfg = a.cfg || defaultSalaryCfg();
  const year = parseInt(mv.split('-')[0]), month = parseInt(mv.split('-')[1]) - 1; // month 0-11
  const joiningDate = staff.joiningDate || null;
  const prefix = year + '-' + pad(month + 1);
  const dim = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const isCur = year === today.y && month === today.m - 1;
  const isFuture = year > today.y || (year === today.y && month > today.m - 1);
  const upto = isFuture ? 0 : isCur ? today.d : dim;
  // Standard hours — owner can override, default = full shift
  const stdHours = cfg.standardHours || calcAutoStdHoursFromCfg(cfg);
  const stdMins = Math.round(stdHours * 60);
  const minMins = Math.round((cfg.minHours || 1) * 60); // min to count as present
  // Rounding: amounts are worked out exactly and rounded once, at the gross (lines are split so they
  // still add up to it). Months paid before this rule keep the old per-line rounding (calcV 1).
  const exactCalc = !payRec || (payRec.calcV || 1) >= 2;
  const RND = exactCalc ? (x) => x : Math.round;
  let otRatePerHour = 0;
  if (cfg.otRateMode === 'auto') otRatePerHour = stdMins > 0 ? RND(cfg.base / dim / stdHours) : 0;
  else otRatePerHour = cfg.otRate || 0; // manual / legacy / none

  let workDays = 0, present = 0, absent = 0, late = 0, offDays = 0;
  let totalWorkedMins = 0, shortMins = 0, shortDays = 0, otMins = 0;
  let weeklyOffWorkedMins = 0, weeklyOffWorked = 0, weeklyOffPaidDays = 0, paidLeaveDays = 0, holidayDays = 0;
  const holidayPaid = settings.holidayPaid !== false;
  // Day-by-day record of what was counted (for the salary statement); does not affect the totals
  const dayLog = [];
  const punchMins = (r) => {
    if (!r) return 0;
    const ss = r.sessions && r.sessions.length ? r.sessions : [r];
    return ss.reduce((t, x) => {
      if (!x.outTime) return t;
      const p = x.inISO ? new Date(x.inISO) : null, q = x.outISO ? new Date(x.outISO) : null;
      if (p && q && !isNaN(p) && !isNaN(q)) return t + Math.max(0, Math.round((q - p) / 60000));
      const [i1, i2] = parseTime12(x.inTime); const [o1, o2] = parseTime12(x.outTime);
      return t + Math.max(0, (o1 * 60 + o2) - (i1 * 60 + i2));
    }, 0);
  };

  for (let i = 1; i <= upto; i++) {
    const ds = prefix + '-' + pad(i);
    if (joiningDate && ds < joiningDate) continue;
    const dow = new Date(Date.UTC(year, month, i)).getUTCDay();
    const mark = marks[ds] || marks[ds + '_' + sid];
    const rec = recs[sid + '_' + ds];
    // Today, still in progress: don't count it yet (not absent, not short)
    if (isCur && i === today.d) {
      const openNow = rec && (rec.sessions && rec.sessions.length ? rec.sessions.some((x) => !x.outTime) : !rec.outTime);
      if (!rec || openNow) { dayLog.push({ ds, dow, kind: 'today', rec }); continue; }
    }
    // Weekly off
    // eslint-disable-next-line eqeqeq
    if (cfg.weeklyOff >= 0 && dow == cfg.weeklyOff) {
      offDays++;
      weeklyOffPaidDays++; // every weekly off day counts (paid)
      let wMins = 0;
      if (rec && rec.inTime) {
        weeklyOffWorked++;
        wMins = rec.workedMins || 0;
        if (!wMins && rec.outTime) {
          const [wo, wom] = parseTime12(rec.outTime); const [wi, wim] = parseTime12(rec.inTime);
          wMins = Math.max(0, (wo * 60 + wom) - (wi * 60 + wim));
        }
        weeklyOffWorkedMins += wMins;
      }
      dayLog.push({ ds, dow, kind: 'wo', rec, mins: rec && rec.inTime ? wMins : 0, punch: punchMins(rec) });
      continue;
    }
    if (mark && (mark.type === 'holiday' || mark.type === 'leave')) {
      // Half-day / custom-hours leave on a day they also worked: the worked
      // hours still count (falls through below); paid half-day adds ½ day.
      const partLeave = mark.type === 'leave' && (mark.leaveType === 'half' || mark.leaveType === 'custom');
      if (!(partLeave && rec && rec.inTime)) {
        offDays++;
        // Paid leave — counted separately, NOT added to totalWorkedMins (added to pay directly)
        if (mark.type === 'leave' && mark.paidLeave) paidLeaveDays++;
        if (mark.type === 'holiday') holidayDays++;
        dayLog.push({ ds, dow, kind: mark.type === 'holiday' ? 'hol' : 'leave',
          paid: mark.type === 'holiday' ? holidayPaid : !!mark.paidLeave, note: mark.note || '', rec, punch: punchMins(rec) });
        continue;
      }
      if (mark.paidLeave && mark.leaveType === 'half') paidLeaveDays += 0.5;
    }
    workDays++;
    if (rec && rec.inTime) {
      let dayMins = rec.workedMins || 0;
      if (!dayMins) {
        if (rec.sessions && rec.sessions.length) {
          dayMins = rec.sessions.reduce((s, ss) => s + (ss.workedMins || 0), 0);
        } else if (rec.outTime) {
          const [oh, om] = parseTime12(rec.outTime); const [ih, im] = parseTime12(rec.inTime);
          dayMins = Math.max(0, (oh * 60 + om) - (ih * 60 + im));
        }
      }
      const partL = !!(mark && mark.type === 'leave');
      if (dayMins < minMins) {
        // Worked less than minimum — counts as absent
        absent++;
        dayLog.push({ ds, dow, kind: 'tooShort', rec, mins: dayMins, punch: punchMins(rec), minMins });
      } else {
        dayLog.push({ ds, dow, kind: 'work', rec, mins: dayMins, punch: punchMins(rec), base: Math.min(dayMins, stdMins),
          ot: Math.max(0, dayMins - stdMins), late: !!rec.late, partLeave: partL ? mark : null });
        present++;
        if (rec.late) late++;
        totalWorkedMins += Math.min(dayMins, stdMins); // base hours capped at standard; OT is separate
        if (dayMins < stdMins) { shortDays++; shortMins += (stdMins - dayMins); } // informational
        if (dayMins > stdMins) otMins += (dayMins - stdMins);
      }
    } else {
      absent++;
      dayLog.push({ ds, dow, kind: 'absent', rec });
    }
  }

  // ── Pay ──
  // Daily rate = salary ÷ days in this month (full attendance = full salary in every month)
  const perDay = cfg.base / dim;
  // Base pay = hours worked (capped at standard per day) ÷ standard hours × daily rate.
  // Absent and short days already contribute fewer hours — no separate deduction.
  let eligibleDays = upto;
  if (joiningDate && joiningDate.startsWith(prefix)) {
    const joinDay = parseInt(joiningDate.split('-')[2]) || 1;
    eligibleDays = upto - joinDay + 1;
  }
  let basePay = stdMins > 0 ? RND((totalWorkedMins / stdMins) * perDay) : 0;
  const maxPay = eligibleDays < upto ? RND(perDay * eligibleDays) : cfg.base; // cap at eligible days
  basePay = Math.min(basePay, maxPay);
  let otPay = RND((otMins / 60) * otRatePerHour);
  let weeklyOffBonus = stdMins > 0 ? RND((weeklyOffWorkedMins / stdMins) * perDay) : 0; // worked on the off day
  const woPaid = settings.weeklyOffPaid !== false; // business rule (Settings → Pay Rules); paid unless off
  let woPay = woPaid ? RND(weeklyOffPaidDays * perDay) : 0;
  let lateD = 0;
  if (cfg.lateRule === 'fixed') lateD = late * (cfg.lateAmount || 0);
  else if (cfg.lateRule === 'halfday') lateD = Math.floor(late / (cfg.lateHalfAfter || 3)) * RND(perDay / 2);
  const incentive = a.incentive || 0;

  // ── Advances — the ledger balance is the single source of truth ──
  const curBalance = a.ledgerBalance > 0 ? a.ledgerBalance : 0;
  // For a paid month, add back what that payment recovered: the balance before it
  const totalOutstanding = curBalance + (payRec ? (payRec.advRecovered || 0) : 0);
  const thisMonthAdvs = (a.advances || []).filter((x) => !x.opening && x.date && x.date.startsWith(prefix));
  const thisMonthTotal = thisMonthAdvs.reduce((s, x) => s + (x.amount || 0), 0);
  const carryFwdAmt = Math.max(0, totalOutstanding - thisMonthTotal);
  // Recover this month: what the owner typed, else this month's advances, else the whole balance
  const defaultRecover = totalOutstanding > 0 ? (thisMonthTotal > 0 ? thisMonthTotal : totalOutstanding) : 0;
  const advRecover = Math.min(a.advRecover != null ? a.advRecover : defaultRecover, totalOutstanding);
  let paidLeaveAmt = RND(paidLeaveDays * perDay);
  let holidayPay = holidayPaid ? RND(holidayDays * perDay) : 0;
  if (exactCalc) {
    // Round once: gross = exact total rounded; each line gets whole rupees that add up to it
    // (floor every line, then give the leftover rupees to the lines with the largest fractions)
    lateD = Math.round(lateD);
    const X = [basePay, otPay, weeklyOffBonus, woPay, paidLeaveAmt, holidayPay];
    const target = Math.round(X.reduce((p, q) => p + q, 0) + incentive - lateD) - incentive + lateD;
    const F = X.map(Math.floor); let left = target - F.reduce((p, q) => p + q, 0);
    const ord = X.map((x, i) => [x - F[i], i]).sort((p, q) => q[0] - p[0]);
    for (let k = 0; left > 0 && k < ord.length; k++, left--) if (X[ord[k][1]] > 0) F[ord[k][1]]++; else left++;
    [basePay, otPay, weeklyOffBonus, woPay, paidLeaveAmt, holidayPay] = F;
  }
  const netBeforeAdv = Math.max(0, basePay + otPay + incentive + weeklyOffBonus + woPay + paidLeaveAmt + holidayPay - lateD);
  const advActual = Math.min(advRecover, netBeforeAdv);
  const net = Math.max(0, netBeforeAdv - advActual);
  const advCarryFwd = totalOutstanding - advActual;

  return { cfg, payRec, year, month, prefix, dim, upto, joiningDate, stdHours, stdMins, otRatePerHour,
    workDays, present, absent, late, offDays, totalWorkedMins, shortMins, shortDays, otMins,
    weeklyOffWorkedMins, weeklyOffWorked, weeklyOffPaidDays, paidLeaveDays, holidayDays, holidayPaid,
    perDay, eligibleDays, basePay, otPay, weeklyOffBonus, woPaid, woPay, lateD, incentive,
    totalOutstanding, thisMonthAdvs, thisMonthTotal, carryFwdAmt, defaultRecover, advRecover,
    paidLeaveAmt, holidayPay, netBeforeAdv, advActual, net, advCarryFwd, dayLog, minMins, maxPay, exactCalc };
}
