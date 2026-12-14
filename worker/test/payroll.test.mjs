// The shared salary calculation (shared/payroll.js), used by both the app and the API.
// Pure maths, no database: run with `node --test test/payroll.test.mjs` (also part of `npm test`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { calcPayroll, cfgForMonth, salaryCfgFor, defaultSalaryCfg } from '../../shared/payroll.js';

const SID = 'S1';
const NOV = '2026-11'; // 30 days; 1 Nov 2026 is a Sunday
const PAST = { y: 2026, m: 12, d: 14 };
const cfg = (o = {}) => ({ ...defaultSalaryCfg(), base: 30000, startTime: '10:00', endTime: '20:00', ...o }); // 10 h standard
const day = (n) => `${NOV}-${String(n).padStart(2, '0')}`;
// recs: {day: minutes worked | {mins, late}}
function recs(spec) {
  const r = {};
  for (const [d, v] of Object.entries(spec)) {
    const mins = typeof v === 'number' ? v : v.mins;
    r[`${SID}_${day(+d)}`] = { staffId: SID, date: day(+d), inTime: '10:00 AM', outTime: '8:00 PM', workedMins: mins, late: !!v.late };
  }
  return r;
}
const allDays = (mins, except = []) => Object.fromEntries([...Array(30)].map((_, i) => i + 1).filter((d) => !except.includes(d)).map((d) => [d, mins]));
const run = (o) => calcPayroll({ sid: SID, mv: NOV, staff: {}, today: PAST, recs: {}, marks: {}, settings: {}, ledgerBalance: 0, advances: [], incentive: 0, advRecover: null, payRec: null, ...o });
const linesSum = (C) => C.basePay + C.otPay + C.incentive + C.weeklyOffBonus + C.woPay + C.paidLeaveAmt + C.holidayPay - C.lateD;

test('full attendance = full salary; absent days and short days pay by hours worked', () => {
  let C = run({ cfg: cfg(), recs: recs(allDays(600)) });
  assert.equal(C.present, 30);
  assert.equal(C.netBeforeAdv, 30000);
  C = run({ cfg: cfg(), recs: recs(allDays(600, [5, 6])) });
  assert.equal(C.absent, 2);
  assert.equal(C.netBeforeAdv, 28000);
  C = run({ cfg: cfg(), recs: recs({ ...allDays(600, [7]), 7: 300 }) }); // half a day
  assert.equal(C.shortDays, 1);
  assert.equal(C.netBeforeAdv, 29500);
  C = run({ cfg: cfg({ minHours: 6 }), recs: recs({ ...allDays(600, [7]), 7: 300 }) }); // under the minimum = absent
  assert.equal(C.absent, 1);
  assert.equal(C.netBeforeAdv, 29000);
});

test('rounded once at the gross; the lines are whole rupees that add up to it', () => {
  // ₹31,000 over 30 days = ₹1,033.33 a day; Sundays (1, 8, 15, 22, 29) are paid weekly offs
  const C = run({ cfg: cfg({ base: 31000, weeklyOff: 0, otRateMode: 'auto' }), recs: recs({ ...allDays(600, [1, 8, 15, 22, 29]), 2: 650, 3: 640 }) });
  assert.equal(C.exactCalc, true);
  assert.equal(C.weeklyOffPaidDays, 5);
  for (const k of ['basePay', 'otPay', 'woPay', 'weeklyOffBonus']) assert.ok(Number.isInteger(C[k]), k + ' is whole rupees');
  assert.equal(linesSum(C), C.netBeforeAdv);
  const exact = 31000 + (90 / 60) * (31000 / 30 / 10); // full pay + 1.5 h OT at the exact hourly rate
  assert.equal(C.netBeforeAdv, Math.round(exact));
});

test('months paid before the round-once rule keep per-line rounding (calcV 1)', () => {
  const paid = { advRecovered: 0, incentive: 0 }; // no calcV = 1
  const C = run({ cfg: cfg({ base: 31000, otRateMode: 'auto' }), payRec: paid, recs: recs(allDays(600)) });
  assert.equal(C.exactCalc, false);
  assert.equal(C.otRatePerHour, Math.round(31000 / 30 / 10));
});

test('salary history: each month is paid on the settings in force then; a paid month on its saved copy', () => {
  const raw = { ...cfg({ base: 40000 }), from: '2026-11', history: [{ from: null, base: 30000 }] };
  assert.equal(salaryCfgFor(raw, '2026-10').base, 30000);
  assert.equal(salaryCfgFor(raw, '2026-11').base, 40000);
  assert.equal(cfgForMonth(raw, NOV, { salaryCfg: { base: 35000 } }).base, 35000);
  assert.equal(run({ cfg: cfgForMonth(raw, NOV, null), recs: recs(allDays(600)) }).netBeforeAdv, 40000);
});

test('holidays, paid / unpaid leave and half-day leave', () => {
  const marks = {
    [day(10)]: { date: day(10), type: 'holiday' },
    [`${day(11)}_${SID}`]: { date: day(11), staffId: SID, type: 'leave', paidLeave: true, leaveType: 'full' },
    [`${day(12)}_${SID}`]: { date: day(12), staffId: SID, type: 'leave', paidLeave: false, leaveType: 'full' },
    [`${day(13)}_${SID}`]: { date: day(13), staffId: SID, type: 'leave', paidLeave: true, leaveType: 'half' },
  };
  const r = recs({ ...allDays(600, [10, 11, 12, 13]), 13: 300 });
  let C = run({ cfg: cfg(), recs: r, marks });
  assert.equal(C.holidayDays, 1);
  assert.equal(C.paidLeaveDays, 1.5);
  // 26 full days + half day worked + holiday + 1.5 paid leave = 29 days of pay; the unpaid leave day isn't paid
  assert.equal(C.netBeforeAdv, 29000);
  C = run({ cfg: cfg(), recs: r, marks, settings: { holidayPaid: false } });
  assert.equal(C.netBeforeAdv, 28000);
});

test('late cuts: fixed amount, or half a day per N late days', () => {
  const r = recs(Object.fromEntries(Object.entries(allDays(600)).map(([d, m]) => [d, { mins: m, late: +d <= 6 }])));
  assert.equal(run({ cfg: cfg({ lateRule: 'fixed', lateAmount: 50 }), recs: r }).lateD, 300);
  const C = run({ cfg: cfg({ lateRule: 'halfday', lateHalfAfter: 3 }), recs: r });
  assert.equal(C.lateD, 1000); // 6 late days → 2 half days of ₹1,000 a day
  assert.equal(C.netBeforeAdv, 29000);
});

test('joining mid-month: days before joining are not counted or paid', () => {
  const C = run({ cfg: cfg(), staff: { joiningDate: day(16) }, recs: recs(allDays(600)) });
  assert.equal(C.present, 15);
  assert.equal(C.netBeforeAdv, 15000);
});

test('advances: recover this month’s advances by default, the owner’s amount if set, never more than pay', () => {
  const advances = [{ amount: 2000, date: day(5) }, { amount: 9000, date: '2026-01-10', opening: true }];
  let C = run({ cfg: cfg(), recs: recs(allDays(600)), ledgerBalance: 11000, advances });
  assert.equal(C.advRecover, 2000);
  assert.equal(C.net, 28000);
  assert.equal(C.advCarryFwd, 9000);
  C = run({ cfg: cfg(), recs: recs(allDays(600)), ledgerBalance: 11000, advances, advRecover: 5000 });
  assert.equal(C.net, 25000);
  C = run({ cfg: cfg(), recs: recs(allDays(600, [...Array(25)].map((_, i) => i + 1))), ledgerBalance: 11000, advances: [], advRecover: 11000 });
  assert.equal(C.advActual, C.netBeforeAdv); // only 5 days of pay: recovery stops at the pay
  assert.equal(C.net, 0);
});

test('this month: today is not counted while still punched in; future months pay nothing', () => {
  const today = { y: 2026, m: 11, d: 20 };
  const open = recs(allDays(600));
  open[`${SID}_${day(20)}`].outTime = '';
  const C = run({ cfg: cfg(), today, recs: open });
  assert.equal(C.upto, 20);
  assert.equal(C.present, 19);
  assert.equal(run({ cfg: cfg(), today: { y: 2026, m: 10, d: 1 }, recs: recs(allDays(600)) }).netBeforeAdv, 0);
});
