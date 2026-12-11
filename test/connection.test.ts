import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OutageTracker } from '../lib/connection.ts';

const MIN = 60_000;

test('OutageTracker: the first lost of an outage fires, repeats do not', () => {
  const outage = new OutageTracker();
  assert.equal(outage.lost(0), true);
  assert.equal(outage.lost(MIN), false);
});

test('OutageTracker: restored gives the downtime in minutes since the first lost', () => {
  const outage = new OutageTracker();
  outage.lost(0);
  outage.lost(MIN);
  assert.equal(outage.restored(4.2 * MIN), 4.2);
});

test('OutageTracker: downtime is rounded to one decimal', () => {
  const outage = new OutageTracker();
  outage.lost(0);
  assert.equal(outage.restored(100_000), 1.7, '1.666… min');
});

test('OutageTracker: restored with no outage recorded returns null', () => {
  const outage = new OutageTracker();
  assert.equal(outage.restored(MIN), null);
});

test('OutageTracker: restored ends the outage, so the next lost fires again', () => {
  const outage = new OutageTracker();
  outage.lost(0);
  outage.restored(MIN);
  assert.equal(outage.restored(2 * MIN), null, 'a second restored has no outage');
  assert.equal(outage.lost(3 * MIN), true);
  assert.equal(outage.restored(5 * MIN), 2);
});
