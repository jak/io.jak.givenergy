'use strict';

/**
 * Threshold-crossing flow cards.
 *
 * Each flow has one boolean, `above = value > threshold`. "rose above" fires when it flips
 * false -> true and "dropped below" when it flips true -> false, so the two alternate strictly,
 * fire once per crossing, and agree with the "is above" condition.
 *
 * Devices trigger both cards on every change with state { previous, current }; the run
 * listeners registered in app.ts decide per flow (per threshold) whether it crossed.
 */

export interface Crossing {
  previous: number;
  current: number;
}

export interface Metric {
  /** Capability id; card ids are `<id>_rose_above`, `<id>_dropped_below`, `<id>_above`. */
  id: 'grid_voltage' | 'grid_frequency' | 'load_power' | 'grid_power'
    | 'battery_runtime_hours' | 'battery_charge_hours';
  /** Name of the threshold arg in the card JSON. */
  argName: string;
  /** Whether an `<id>_above` condition card exists. */
  hasCondition: boolean;
}

export type MetricId = Metric['id'];

export const METRICS: readonly Metric[] = [
  { id: 'grid_voltage', argName: 'voltage', hasCondition: false },
  { id: 'grid_frequency', argName: 'frequency', hasCondition: false },
  { id: 'load_power', argName: 'power', hasCondition: true },
  { id: 'grid_power', argName: 'power', hasCondition: true },
  { id: 'battery_runtime_hours', argName: 'hours', hasCondition: true },
  { id: 'battery_charge_hours', argName: 'hours', hasCondition: true },
];

export function isAbove(value: number, threshold: number): boolean {
  return value > threshold;
}

export function roseAbove({ previous, current }: Crossing, threshold: number): boolean {
  return !isAbove(previous, threshold) && isAbove(current, threshold);
}

export function droppedBelow({ previous, current }: Crossing, threshold: number): boolean {
  return isAbove(previous, threshold) && !isAbove(current, threshold);
}

export type TriggerFn = (cardId: string, tokens: { value: number }, state: Crossing) => void;

export interface ThresholdTrackerOptions {
  /**
   * Forget a metric's last value once it has been null this long, so the first value after a long
   * gap (e.g. tonight's first charge estimate after last night's) is a fresh start, not a crossing.
   * Without it, null never forgets.
   */
  forgetAfterMs?: number;
}

/**
 * Tracks the last value per metric and fires both crossing cards when it changes. `null` (no value,
 * e.g. no run-out estimate while charging) is skipped like a bad reading, so a crossing across a
 * short gap still fires; see `forgetAfterMs` for long ones.
 */
export class ThresholdTracker {
  private readonly last = new Map<MetricId, number>();
  /** When each metric went null, while it stays null. */
  private readonly nullSince = new Map<MetricId, number>();
  private readonly trigger: TriggerFn;
  private readonly forgetAfterMs: number;

  constructor(trigger: TriggerFn, { forgetAfterMs = Infinity }: ThresholdTrackerOptions = {}) {
    this.trigger = trigger;
    this.forgetAfterMs = forgetAfterMs;
  }

  update(values: Partial<Record<MetricId, number | null>>, now = Date.now()): void {
    for (const [id, current] of Object.entries(values) as [MetricId, number | null | undefined][]) {
      if (current === null) {
        if (!this.nullSince.has(id)) this.nullSince.set(id, now);
        continue;
      }
      if (typeof current !== 'number' || Number.isNaN(current)) continue;
      const since = this.nullSince.get(id);
      this.nullSince.delete(id);
      if (since !== undefined && now - since >= this.forgetAfterMs) this.last.delete(id);

      const previous = this.last.get(id);
      this.last.set(id, current);
      if (previous === undefined || previous === current) continue;
      const state = { previous, current };
      this.trigger(`${id}_rose_above`, { value: current }, state);
      this.trigger(`${id}_dropped_below`, { value: current }, state);
    }
  }
}
