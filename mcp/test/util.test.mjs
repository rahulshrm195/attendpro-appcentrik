import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findStaff, toHHMM, todayIST } from '../lib/util.js';
import { config } from '../lib/api.js';

test('times: 12-hour, 24-hour and loose forms', () => {
  const cases = { '9:30 am': '09:30', '9:30 PM': '21:30', '9.30pm': '21:30', '12 am': '00:00', '12:05 pm': '12:05',
    '21:30': '21:30', '0930': '09:30', '930': '09:30', '9 p.m.': '21:00', '7': '07:00' };
  for (const [k, v] of Object.entries(cases)) assert.equal(toHHMM(k), v, k);
  for (const bad of ['13 pm', '25:00', '9:75', 'noon', '']) assert.throws(() => toHHMM(bad), bad);
});

test('staff lookup by name, first name, part; ambiguous and unknown names explained', () => {
  const list = [
    { id: 'a', name: 'Kashish Sharma', username: 'kashish', active: true },
    { id: 'b', name: 'Mukesh Varma', username: 'mukesh', active: true },
    { id: 'c', name: 'Mukesh Old', username: 'mold', active: false },
    { id: 'd', name: 'Ravi Kumar', username: 'ravi', active: true },
    { id: 'e', name: 'Ravi Shankar', username: 'ravis', active: true },
  ];
  assert.equal(findStaff(list, 'kashish sharma').id, 'a');
  assert.equal(findStaff(list, 'Kashish').id, 'a');
  assert.equal(findStaff(list, 'mukesh').id, 'b'); // active one wins
  assert.equal(findStaff(list, 'varma').id, 'b');
  assert.equal(findStaff(list, 'ravis').id, 'e');
  assert.equal(findStaff(list, 'Ravi').id, 'd'); // exact username
  assert.throws(() => findStaff(list, 'Ra'), /Ravi Kumar, Ravi Shankar/);
  assert.throws(() => findStaff(list, 'Zed'), /No staff member called "Zed"/);
});

test('config: business from the bot key; clear message without one', () => {
  const key = 'apb.B1.' + 'x'.repeat(40);
  assert.deepEqual(config({ ATTENDPRO_KEY: key }), { api: 'https://attendpro-api.rahulshrm195.workers.dev', key, biz: 'B1' });
  assert.throws(() => config({}), /Settings → AI Assistant Access/);
  assert.throws(() => config({ ATTENDPRO_KEY: 'master-key-without-biz' }), /starts with "apb\."/);
});

test('today in India', () => {
  assert.equal(todayIST(new Date('2026-12-13T19:00:00Z')), '2026-12-14');
});
