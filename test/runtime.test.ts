import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PowerAverage, capacityKwh, estimateRuntime, formatEmptyAt,
} from '../lib/runtime.ts';

const MIN = 60_000;

test('PowerAverage is the mean of samples within the window', () => {
  const avg = new PowerAverage(15 * MIN);
  assert.equal(avg.average(), null, 'no samples');
  avg.add(0, 1000);
  avg.add(MIN, 2000);
  avg.add(2 * MIN, 3000);
  assert.equal(avg.average(), 2000);
});

test('PowerAverage drops samples older than the window', () => {
  const avg = new PowerAverage(15 * MIN);
  avg.add(0, 9000);
  avg.add(10 * MIN, 1000);
  avg.add(16 * MIN, 2000);
  assert.equal(avg.average(), 1500, 'the t=0 sample is outside 16min - 15min');
});

test('PowerAverage averages only discharge samples', () => {
  const avg = new PowerAverage(15 * MIN);
  avg.add(0, -3000);
  avg.add(MIN, 0);
  assert.equal(avg.average(), null, 'charging and idle only');
  avg.add(2 * MIN, 500);
  avg.add(3 * MIN, 700);
  assert.equal(avg.average(), 600, 'charging samples do not drag the rate down');
});

test('PowerAverage setWindow keeps samples and applies to the next add', () => {
  const avg = new PowerAverage(15 * MIN);
  avg.add(0, 3000);
  avg.add(10 * MIN, 1000);
  avg.setWindow(5 * MIN);
  avg.add(12 * MIN, 2000);
  assert.equal(avg.average(), 1500, 'the t=0 sample is outside the new 5 min window');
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
const base = {
  soc: 54, reserve: 4, capacityKwh: 10, currentW: 1000, averageW: 1000, now: NOW,
};

test('estimateRuntime: energy above the reserve at the average rate', () => {
  // 10 kWh x 50% = 5000 Wh at 1000 W = 5 h
  const r = estimateRuntime(base);
  assert.deepEqual(r, { minutes: 300, hours: 5, emptyAt: new Date(NOW + 300 * MIN) });
});

test('estimateRuntime: uses the average, not the current power', () => {
  assert.equal(estimateRuntime({ ...base, currentW: 5000, averageW: 2000 })?.minutes, 150);
});

test('estimateRuntime: hours rounded to 1 decimal', () => {
  assert.equal(estimateRuntime({ ...base, averageW: 1234 })?.hours, 4.1);
  assert.equal(estimateRuntime({ ...base, averageW: 1234 })?.minutes, 243);
});

test('estimateRuntime: null when not discharging now', () => {
  assert.equal(estimateRuntime({ ...base, currentW: 0 }), null);
  assert.equal(estimateRuntime({ ...base, currentW: -500 }), null);
});

test('estimateRuntime: null when the average is not a net discharge', () => {
  assert.equal(estimateRuntime({ ...base, averageW: 0 }), null);
  assert.equal(estimateRuntime({ ...base, averageW: -100 }), null);
  assert.equal(estimateRuntime({ ...base, averageW: null }), null);
});

test('estimateRuntime: null when capacity unknown', () => {
  assert.equal(estimateRuntime({ ...base, capacityKwh: null }), null);
});

test('estimateRuntime: zero at or below the reserve (e.g. force discharge)', () => {
  assert.equal(estimateRuntime({ ...base, soc: 4 })?.minutes, 0);
  assert.equal(estimateRuntime({ ...base, soc: 2 })?.minutes, 0);
});

test('formatEmptyAt: weekday and time within 6 days, in the given timezone', () => {
  // 2026-11-25 is a Wednesday; London is UTC in November
  assert.equal(formatEmptyAt(new Date(Date.UTC(2026, 10, 25, 18, 42)), NOW, 'Europe/London', 'en'), 'Wed 18:42');
  assert.equal(formatEmptyAt(new Date(Date.UTC(2026, 10, 25, 18, 42)), NOW, 'Europe/Amsterdam', 'en'), 'Wed 19:42');
});

test('formatEmptyAt: adds the date 6 or more days away', () => {
  assert.equal(formatEmptyAt(new Date(Date.UTC(2026, 11, 2, 2, 10)), NOW, 'Europe/London', 'en'), 'Wed 2 Dec 02:10');
});
