import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PowerAverage, capacityKwh, timeToEmpty, timeToFull, formatAt,
} from '../lib/runtime.ts';

const MIN = 60_000;

test('PowerAverage: mean discharge of the samples within the window', () => {
  const avg = new PowerAverage(15 * MIN);
  assert.equal(avg.average('discharge'), null, 'no samples');
  avg.add(0, 1000);
  avg.add(MIN, 2000);
  avg.add(2 * MIN, 3000);
  assert.equal(avg.average('discharge'), 2000);
});

test('PowerAverage: drops samples older than the window', () => {
  const avg = new PowerAverage(15 * MIN);
  avg.add(0, 9000);
  avg.add(10 * MIN, 1000);
  avg.add(16 * MIN, 2000);
  assert.equal(avg.average('discharge'), 1500, 'the t=0 sample is outside 16min - 15min');
});

test('PowerAverage: each direction averages only its own samples, as a positive rate', () => {
  const avg = new PowerAverage(15 * MIN);
  avg.add(0, -3000);
  avg.add(MIN, 0);
  assert.equal(avg.average('discharge'), null, 'charging and idle only');
  assert.equal(avg.average('charge'), 3000);
  avg.add(2 * MIN, 500);
  avg.add(3 * MIN, 700);
  assert.equal(avg.average('discharge'), 600, 'charging samples do not drag the discharge rate down');
  assert.equal(avg.average('charge'), 3000, 'discharge samples do not drag the charge rate down');
});

test('PowerAverage: setWindow keeps samples and applies to the next add', () => {
  const avg = new PowerAverage(15 * MIN);
  avg.add(0, 3000);
  avg.add(10 * MIN, 1000);
  avg.setWindow(5 * MIN);
  avg.add(12 * MIN, 2000);
  assert.equal(avg.average('discharge'), 1500, 'the t=0 sample is outside the new 5 min window');
});

test('capacityKwh: low-voltage is HR 55 Ah at 51.2 V (16 LFP cells)', () => {
  assert.equal(capacityKwh({ identity: { batteryCapacityAh: 186 }, battery: {} }), 9.52);
  assert.equal(capacityKwh({ identity: { batteryCapacityAh: 186 }, battery: { stacks: [] } }), 9.52);
});

test('capacityKwh: high-voltage sums each stack nominal Ah x nominal voltage (cells x 3.2 V)', () => {
  const battery = { stacks: [{ nominalCapacityAh: 50, cellVoltageCount: 96 }, { nominalCapacityAh: 50, cellVoltageCount: 96 }] };
  // 2 x 50 Ah x 307.2 V
  assert.equal(capacityKwh({ identity: { batteryCapacityAh: 0 }, battery }), 30.72);
});

test('capacityKwh: does not use live voltage, so it is stable between polls', () => {
  const stack = { nominalCapacityAh: 50, cellVoltageCount: 96, voltage: 305.1 };
  const sagged = { ...stack, voltage: 290 };
  const a = capacityKwh({ identity: { batteryCapacityAh: 0 }, battery: { stacks: [stack] } });
  const b = capacityKwh({ identity: { batteryCapacityAh: 0 }, battery: { stacks: [sagged] } });
  assert.equal(a, b);
});

test('capacityKwh: unknown is null', () => {
  assert.equal(capacityKwh({ identity: { batteryCapacityAh: 0 }, battery: {} }), null);
});

const NOW = Date.UTC(2026, 10, 25, 12, 0);
const draining = {
  soc: 54, reserve: 4, capacityKwh: 10, currentW: 1000, averageW: 1000, now: NOW,
};

test('timeToEmpty: energy above the reserve at the average discharge', () => {
  // 10 kWh x 50% = 5000 Wh at 1000 W = 5 h
  assert.deepEqual(timeToEmpty(draining), { hours: 5, at: new Date(NOW + 300 * MIN) });
});

test('timeToEmpty: uses the average, not the current power', () => {
  assert.equal(timeToEmpty({ ...draining, currentW: 5000, averageW: 2000 })?.hours, 2.5);
});

test('timeToEmpty: hours to 1 decimal, time to the minute', () => {
  // 5000 Wh / 1234 W = 4.052 h = 243.1 min
  assert.deepEqual(timeToEmpty({ ...draining, averageW: 1234 }), { hours: 4.1, at: new Date(NOW + 243 * MIN) });
});

test('timeToEmpty: null when not discharging now', () => {
  assert.equal(timeToEmpty({ ...draining, currentW: 0 }), null);
  assert.equal(timeToEmpty({ ...draining, currentW: -500 }), null);
});

test('timeToEmpty: null without an average discharge or capacity', () => {
  assert.equal(timeToEmpty({ ...draining, averageW: null }), null);
  assert.equal(timeToEmpty({ ...draining, capacityKwh: null }), null);
});

test('timeToEmpty: zero at or below the reserve (e.g. force discharge)', () => {
  assert.equal(timeToEmpty({ ...draining, soc: 4 })?.hours, 0);
  assert.equal(timeToEmpty({ ...draining, soc: 2 })?.hours, 0);
});

const charging = {
  soc: 66, capacityKwh: 10, currentW: -3400, averageW: 3400, now: NOW,
};

test('timeToFull: energy up to 100% at the average charge', () => {
  // 10 kWh x 34% = 3400 Wh at 3400 W = 1 h
  assert.deepEqual(timeToFull(charging), { hours: 1, at: new Date(NOW + 60 * MIN) });
});

test('timeToFull: null when not charging now', () => {
  assert.equal(timeToFull({ ...charging, currentW: 0 }), null);
  assert.equal(timeToFull({ ...charging, currentW: 800 }), null);
});

test('timeToFull: null without an average charge or capacity', () => {
  assert.equal(timeToFull({ ...charging, averageW: null }), null);
  assert.equal(timeToFull({ ...charging, capacityKwh: null }), null);
});

test('timeToFull: zero when full', () => {
  assert.equal(timeToFull({ ...charging, soc: 100 })?.hours, 0);
});

test('formatAt: weekday and time within 6 days, in the given timezone', () => {
  // 2026-11-25 is a Wednesday; London is UTC in November
  assert.equal(formatAt(new Date(Date.UTC(2026, 10, 25, 18, 42)), NOW, 'Europe/London', 'en'), 'Wed 18:42');
  assert.equal(formatAt(new Date(Date.UTC(2026, 10, 25, 18, 42)), NOW, 'Europe/Amsterdam', 'en'), 'Wed 19:42');
});

test('formatAt: adds the date 6 or more days away', () => {
  assert.equal(formatAt(new Date(Date.UTC(2026, 11, 2, 2, 10)), NOW, 'Europe/London', 'en'), 'Wed 2 Dec 02:10');
});
