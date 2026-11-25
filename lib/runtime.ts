'use strict';

/**
 * Battery run-out estimate: how long until the battery reaches its reserve at the recent drain.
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
 * Mean discharge power over a sliding time window. Charging and idle samples are kept out of the
 * mean, so the rate isn't dragged towards 0 W just after the battery starts discharging.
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

  /** Mean of the discharge samples in the window, or null with none. */
  average(): number | null {
    const discharging = this.samples.filter((s) => s.watts > 0);
    if (discharging.length === 0) return null;
    return discharging.reduce((sum, s) => sum + s.watts, 0) / discharging.length;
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

export interface RuntimeInput {
  /** State of charge, %. */
  soc: number;
  /** Battery reserve, %: the inverter stops discharging here in normal use. */
  reserve: number;
  capacityKwh: number | null;
  /** Battery power now, W, positive discharging. */
  currentW: number;
  /** Mean battery power over the window, W, positive discharging. */
  averageW: number | null;
  /** Current time, ms. */
  now: number;
}

export interface Runtime {
  minutes: number;
  /** Rounded to 1 decimal. */
  hours: number;
  emptyAt: Date;
}

/** Time until the battery reaches its reserve, or null when it isn't discharging. */
export function estimateRuntime({
  soc, reserve, capacityKwh: capacity, currentW, averageW, now,
}: RuntimeInput): Runtime | null {
  if (currentW <= 0 || averageW === null || averageW <= 0 || capacity === null) return null;
  const energyWh = (capacity * 1000 * Math.max(0, soc - reserve)) / 100;
  const minutes = Math.round((energyWh / averageW) * 60);
  return {
    minutes,
    hours: Math.round(minutes / 6) / 10,
    emptyAt: new Date(now + minutes * MINUTE_MS),
  };
}

/** Days ahead from which the empty-at text includes the date, not just the weekday. */
const DATE_FROM_DAYS = 6;

/** `Wed 18:42`, or `Tue 1 Dec 02:10` when 6 or more days away, in the given timezone and locale. */
export function formatEmptyAt(date: Date, now: number, timeZone: string, locale: string): string {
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
