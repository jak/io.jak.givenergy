'use strict';

/**
 * Battery estimates: how long until the battery reaches its reserve at the recent drain, or is
 * full at the recent charge rate.
 *
 * Battery power follows the library convention: positive is discharging.
 */

/**
 * Nominal LFP cell voltage. GivEnergy low-voltage batteries are 16 cells (51.2 V: HR 55 186 Ah →
 * 9.52 kWh); high-voltage stacks report their cell count. Nominal, not live, voltage keeps the
 * capacity stable as the battery voltage moves with charge and load.
 */
const CELL_NOMINAL_V = 3.2;
const LOW_VOLTAGE_CELLS = 16;

const MINUTE_MS = 60_000;

/**
 * Mean charge or discharge power over a sliding time window. Each direction averages only its own
 * samples, so the rate isn't dragged towards 0 W just after the battery switches direction.
 */
export class PowerAverage {
  private samples: { t: number; watts: number }[] = [];
  private windowMs: number;

  constructor(windowMs: number) {
    this.windowMs = windowMs;
  }

  /** Records a sample at time `t` (ms) and drops those older than the window. */
  add(t: number, watts: number): void {
    this.samples.push({ t, watts });
    const cutoff = t - this.windowMs;
    this.samples = this.samples.filter((s) => s.t >= cutoff);
  }

  /** Mean rate, W, of the window's samples in that direction (always positive); null with none. */
  average(direction: 'charge' | 'discharge'): number | null {
    const sign = direction === 'discharge' ? 1 : -1;
    const rates = this.samples.map((s) => s.watts * sign).filter((w) => w > 0);
    if (rates.length === 0) return null;
    return rates.reduce((sum, w) => sum + w, 0) / rates.length;
  }

  /** Changes the window; samples already outside it are dropped on the next add. */
  setWindow(windowMs: number): void {
    this.windowMs = windowMs;
  }
}

/** The parts of a snapshot the capacity comes from. */
export interface CapacitySource {
  identity: { batteryCapacityAh: number };
  battery: { stacks?: { nominalCapacityAh: number; cellVoltageCount: number }[] };
}

/**
 * Battery capacity, kWh, rounded to 2 decimals: high-voltage stacks add up nominal Ah × nominal
 * stack voltage; low-voltage batteries use HR 55 Ah at 51.2 V. Null when not reported.
 */
export function capacityKwh({ identity, battery }: CapacitySource): number | null {
  const wh = battery.stacks?.length
    ? battery.stacks.reduce((sum, s) => sum + s.nominalCapacityAh * s.cellVoltageCount * CELL_NOMINAL_V, 0)
    : identity.batteryCapacityAh * LOW_VOLTAGE_CELLS * CELL_NOMINAL_V;
  return wh > 0 ? Math.round(wh / 10) / 100 : null;
}

interface EstimateInput {
  /** State of charge, %. */
  soc: number;
  capacityKwh: number | null;
  /** Battery power now, W, positive discharging (library convention). */
  currentW: number;
  /** Mean power over the window in the estimate's direction, W, positive (see PowerAverage). */
  averageW: number | null;
  /** Current time, ms. */
  now: number;
}

export interface Estimate {
  /** Rounded to 1 decimal. */
  hours: number;
  /** When it gets there, to the minute. */
  at: Date;
}

function estimate(energyWh: number, averageW: number, now: number): Estimate {
  const hours = energyWh / averageW;
  return {
    hours: Math.round(hours * 10) / 10,
    at: new Date(now + Math.round(hours * 60) * MINUTE_MS),
  };
}

/** Time until the battery reaches its reserve, or null when it isn't discharging. */
export function timeToEmpty({
  soc, reserve, capacityKwh: capacity, currentW, averageW, now,
}: EstimateInput & { /** Battery reserve, %: the inverter stops discharging here in normal use. */ reserve: number }): Estimate | null {
  if (currentW <= 0 || averageW === null || averageW <= 0 || capacity === null) return null;
  return estimate((capacity * 1000 * Math.max(0, soc - reserve)) / 100, averageW, now);
}

/**
 * Time until the battery is full (100%), or null when it isn't charging. Linear, so it runs a
 * little early: charging tapers off over the last few percent.
 */
export function timeToFull({
  soc, capacityKwh: capacity, currentW, averageW, now,
}: EstimateInput): Estimate | null {
  if (currentW >= 0 || averageW === null || averageW <= 0 || capacity === null) return null;
  return estimate((capacity * 1000 * Math.max(0, 100 - soc)) / 100, averageW, now);
}

/** Days ahead from which the formatted time includes the date, not just the weekday. */
const DATE_FROM_DAYS = 6;

/** `Wed 18:42`, or `Tue 1 Dec 02:10` when 6 or more days away, in the given timezone and locale. */
export function formatAt(date: Date, now: number, timeZone: string, locale: string): string {
  const withDate = date.getTime() - now >= DATE_FROM_DAYS * 24 * 60 * MINUTE_MS;
  const parts = new Intl.DateTimeFormat(locale, {
    timeZone,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? '';
  const time = `${part('hour')}:${part('minute')}`;
  return withDate
    ? `${part('weekday')} ${part('day')} ${part('month')} ${time}`
    : `${part('weekday')} ${time}`;
}
